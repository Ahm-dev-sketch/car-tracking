import crypto from 'crypto';
import { Prisma, BookingStatus, VehicleStatus, DriverStatus, OfferStatus, DriverSessionStatus, TripStatus } from '@prisma/client';
import { prisma } from '@/lib/prisma';
import { ApiError } from '@/lib/errors';
import { invalidateCachePrefix } from '@/lib/server-cache';
import { logAuditEvent } from '@/server/audit';
import { notify, notifyAdmins } from '@/server/notifications/service';
import { AuthenticatedUser } from '@/lib/auth-guard';
import { publishEvent } from '@/server/realtime/hub';
import { broadcastRealtimeEvent } from '@/server/realtime/supabase-broadcast';
import { endTrip } from '@/server/trips/service';
import { assertDriverAttendanceAvailable } from '@/server/attendance/service';
import { findNearestHub } from '@/lib/operational-locations';

export interface BookingMutationContext {
  actorUserId?: string | null;
  ip?: string | null;
  userAgent?: string | null;
}

export interface BookingUnitInput {
  vehiclePreferenceId?: string | null;
  passengerCount?: number;
  passengerName?: string | null;
  passengerPhone?: string | null;
}

export interface CreateBookingInput {
  vehicleId?: string | null;
  operationalLocationId?: string;
  vehiclePreferenceId?: string | null;
  unitCount?: number;
  vehicleUnits?: BookingUnitInput[];
  pickupLat?: number | null;
  pickupLng?: number | null;
  destinationLat?: number | null;
  destinationLng?: number | null;
  pickupLocation: string;
  destination: string;
  departureAt: Date;
  expectedReturnAt: Date;
  passengerCount: number;
  passengerName?: string | null;
  passengerPhone?: string | null;
  purpose: string;
  notes?: string | null;
  serviceType?: 'DROP_OFF' | 'STANDBY';
  status?: BookingStatus;
}

export interface BookingQueryFilters {
  driverWorkflow?: boolean;
  page?: number;
  limit?: number;
  userId?: string;
  vehicleId?: string;
  locationId?: string;
  status?: BookingStatus;
  statuses?: BookingStatus[];
  active?: boolean;
  startDate?: Date;
  endDate?: Date;
}

// Row lock and overlap prevention helper per ARCHITECTURE.md §5 decision 1
export async function assertVehicleAvailableForWindow(
  tx: Prisma.TransactionClient,
  vehicleId: string,
  departureAt: Date,
  expectedReturnAt: Date,
  excludeBookingId?: string,
  includePending: boolean = false
) {
  // 1. Transactional row lock: serialize concurrent requests for this vehicle
  const locked = await tx.$queryRawUnsafe<Array<{ id: string; status: VehicleStatus }>>(
    'SELECT id, status FROM vehicles WHERE id = $1 FOR UPDATE',
    vehicleId
  );

  if (!locked || locked.length === 0) {
    throw new ApiError(404, 'VEHICLE_NOT_FOUND', 'Vehicle not found');
  }

  const vehicle = locked[0];

  // 2. Reject if vehicle is physically unavailable
  if (
    vehicle.status === VehicleStatus.MAINTENANCE ||
    vehicle.status === VehicleStatus.INACTIVE ||
    vehicle.status === VehicleStatus.IN_USE
  ) {
    throw new ApiError(
      409,
      'VEHICLE_UNAVAILABLE',
      `Vehicle cannot be booked in status ${vehicle.status}`
    );
  }

  if (tx.vehicleRelocation?.findFirst) {
    const inTransitReloc = await tx.vehicleRelocation.findFirst({
      where: { vehicleId, status: 'IN_TRANSIT' },
      select: { id: true, relocationCode: true },
    });
    if (inTransitReloc) {
      throw new ApiError(
        409,
        'VEHICLE_IN_RELOCATION',
        `Vehicle is currently in relocation transit (${inTransitReloc.relocationCode})`
      );
    }
  }

  // 3. Time-window intersection check: departure_at < other.expected_return AND expected_return_at > other.departure
  const conflictingStatuses: BookingStatus[] = includePending
    ? [
        BookingStatus.PENDING,
        BookingStatus.APPROVED,
        BookingStatus.DRIVER_ASSIGNED,
        BookingStatus.DRIVER_EN_ROUTE,
        BookingStatus.ARRIVED,
        BookingStatus.IN_PROGRESS,
      ]
    : [
        BookingStatus.APPROVED,
        BookingStatus.DRIVER_ASSIGNED,
        BookingStatus.DRIVER_EN_ROUTE,
        BookingStatus.ARRIVED,
        BookingStatus.IN_PROGRESS,
      ];

  const conflict = await tx.booking.findFirst({
    where: {
      vehicleId,
      ...(excludeBookingId ? { id: { not: excludeBookingId } } : {}),
      status: { in: conflictingStatuses },
      departureAt: { lt: expectedReturnAt },
      expectedReturnAt: { gt: departureAt },
    },
    select: { id: true, bookingNumber: true },
  });

  if (conflict) {
    throw new ApiError(
      409,
      'BOOKING_CONFLICT',
      `Vehicle is already reserved for an overlapping time window by booking ${conflict.bookingNumber}`
    );
  }
}

export async function lockAssignmentDriver(
  tx: Prisma.TransactionClient,
  driverId: string,
  requestedVehicleId?: string | null
) {
  const include = { user: true, sessions: { where: { status: DriverSessionStatus.ACTIVE }, take: 1 } } as const;
  const snapshot = await tx.driver.findUnique({ where: { id: driverId }, include });
  if (!snapshot) throw new ApiError(404, 'DRIVER_NOT_FOUND', 'Driver not found');
  const vehicleId = requestedVehicleId ?? snapshot.sessions[0]?.vehicleId ?? snapshot.currentVehicleId;
  // Match the vehicle-first lock order used by assignments and trips.
  if (vehicleId) {
    await tx.$queryRawUnsafe('SELECT id FROM vehicles WHERE id = $1 FOR UPDATE', vehicleId);
  }
  await tx.$queryRawUnsafe('SELECT id FROM drivers WHERE id = $1 FOR UPDATE', driverId);
  const driver = await tx.driver.findUniqueOrThrow({ where: { id: driverId }, include });
  if (requestedVehicleId && driver.currentVehicleId && driver.currentVehicleId !== requestedVehicleId) {
    if (driver.status === DriverStatus.ON_TRIP) {
      throw new ApiError(409, 'DRIVER_BUSY', 'Driver is currently on an active trip with another vehicle');
    }
  }
  const currentVehicleId = requestedVehicleId ?? driver.sessions[0]?.vehicleId ?? driver.currentVehicleId;
  if (currentVehicleId !== vehicleId) {
    throw new ApiError(409, 'ASSIGNMENT_CHANGED', 'Driver vehicle changed during assignment; please retry');
  }
  return { driver, vehicleId };
}

// Generates human-readable booking numbers: BK-{YYYY}-{0001} using atomic Postgres sequence
async function generateBookingNumber(
  tx: Prisma.TransactionClient,
  year: number
): Promise<string> {
  const prefix = `BK-${year}-`;
  if (typeof tx.$queryRawUnsafe === 'function') {
    const rows = await Promise.resolve(
      tx.$queryRawUnsafe<Array<{ seq: bigint | number | string }>>(
        "SELECT nextval('booking_number_seq') AS seq"
      )
    ).catch(() => null);
    if (Array.isArray(rows) && rows[0]?.seq != null) {
      const seqNum = Number(rows[0].seq);
      if (Number.isFinite(seqNum) && seqNum > 0) {
        return `${prefix}${String(seqNum).padStart(4, '0')}`;
      }
    }
  }

  const count = await tx.booking.count({
    where: {
      bookingNumber: { startsWith: prefix },
    },
  });

  const nextSeq = String(count + 1).padStart(4, '0');
  return `${prefix}${nextSeq}`;
}

export async function createBooking(
  userId: string,
  input: CreateBookingInput,
  ctx?: BookingMutationContext
) {
  if (input.expectedReturnAt <= input.departureAt) {
    throw new ApiError(
      400,
      'INVALID_DATES',
      'Expected return time must be strictly after departure time'
    );
  }

  // Ensure operationalLocationId fallback: nearest active hub from pickup coords,
  // and only create a 'DEF' placeholder when no active location exists or coords are null.
  let operationalLocationId = input.operationalLocationId;
  if (!operationalLocationId) {
    const activeLocations = await prisma.location.findMany({ where: { isActive: true } });
    const nearest =
      input.pickupLat != null && input.pickupLng != null
        ? findNearestHub(input.pickupLat, input.pickupLng, activeLocations)
        : null;
    if (nearest) {
      operationalLocationId = nearest.location.id;
    } else if (typeof prisma.location.upsert === 'function') {
      const defLoc = await prisma.location.upsert({
        where: { code: 'DEF' },
        update: {},
        create: { name: 'Default Location', code: 'DEF' },
        select: { id: true },
      });
      operationalLocationId = defLoc.id;
    } else {
      const createdLoc = await prisma.location.create({
        data: { name: 'Default Location', code: 'DEF' },
        select: { id: true },
      });
      operationalLocationId = createdLoc.id;
    }
  }

  const actorInfo =
    typeof prisma.user?.findUnique === 'function' &&
    (!input.passengerName?.trim() || !input.passengerPhone?.trim())
      ? await prisma.user.findUnique({
          where: { id: userId },
          select: { name: true, phone: true },
        })
      : null;

  const resolvedPassengerName = input.passengerName?.trim() || actorInfo?.name || null;
  const resolvedPassengerPhone = input.passengerPhone?.trim() || actorInfo?.phone || null;

  const requestedUnits: BookingUnitInput[] =
    input.vehicleUnits && input.vehicleUnits.length > 0
      ? input.vehicleUnits
      : Array.from({ length: Math.max(1, input.unitCount ?? 1) }, (_, idx) => ({
          vehiclePreferenceId: idx === 0 ? input.vehiclePreferenceId ?? null : null,
          passengerCount: input.passengerCount,
          passengerName: resolvedPassengerName,
          passengerPhone: resolvedPassengerPhone,
        }));

  const isMultiUnit = requestedUnits.length > 1;
  const year = input.departureAt.getFullYear();
  let retries = 3;
  type CreatedBookingPayload = Prisma.BookingGetPayload<{
    include: {
      user: { select: { id: true; name: true; email: true; phone: true; department: true } };
      vehicle: true;
      operationalLocation: true;
    };
  }> & { units?: unknown[] };
  let created: CreatedBookingPayload | null = null;

  while (retries > 0) {
    try {
      created = await prisma.$transaction(
        async (tx) => {
          if (input.vehicleId) {
            await assertVehicleAvailableForWindow(
              tx,
              input.vehicleId,
              input.departureAt,
              input.expectedReturnAt,
              undefined,
              true // include pending to prevent concurrent overlapping submissions
            );
          }

          if (!isMultiUnit) {
            const bookingNumber = await generateBookingNumber(tx, year);
            const singleUnit = requestedUnits[0];
            return tx.booking.create({
              data: {
                bookingNumber,
                userId,
                vehicleId: input.vehicleId ?? null,
                operationalLocationId: operationalLocationId!,
                vehiclePreferenceId: singleUnit?.vehiclePreferenceId ?? input.vehiclePreferenceId ?? null,
                pickupLat: input.pickupLat ?? null,
                pickupLng: input.pickupLng ?? null,
                destinationLat: input.destinationLat ?? null,
                destinationLng: input.destinationLng ?? null,
                pickupLocation: input.pickupLocation,
                destination: input.destination,
                departureAt: input.departureAt,
                expectedReturnAt: input.expectedReturnAt,
                passengerCount: singleUnit?.passengerCount ?? input.passengerCount,
                passengerName: singleUnit?.passengerName?.trim() || resolvedPassengerName,
                passengerPhone: singleUnit?.passengerPhone?.trim() || resolvedPassengerPhone,
                purpose: input.purpose,
                notes: input.notes ?? null,
                serviceType: input.serviceType ?? 'DROP_OFF',
                status: input.status ?? BookingStatus.PENDING,
              },
              include: {
                user: { select: { id: true, name: true, email: true, phone: true, department: true } },
                vehicle: true,
                operationalLocation: true,
              },
            });
          }

          const baseCode = await generateBookingNumber(tx, year);
          const groupId = crypto.randomUUID();
          const createdUnits = [];

          for (let idx = 0; idx < requestedUnits.length; idx++) {
            const unitSpec = requestedUnits[idx];
            const unitBookingNumber = `${baseCode}-${idx + 1}`;
            const row = await tx.booking.create({
              data: {
                bookingNumber: unitBookingNumber,
                bookingGroupId: groupId,
                groupCode: baseCode,
                unitIndex: idx + 1,
                totalUnits: requestedUnits.length,
                userId,
                vehicleId: idx === 0 ? (input.vehicleId ?? null) : null,
                operationalLocationId: operationalLocationId!,
                vehiclePreferenceId: unitSpec.vehiclePreferenceId ?? null,
                pickupLat: input.pickupLat ?? null,
                pickupLng: input.pickupLng ?? null,
                destinationLat: input.destinationLat ?? null,
                destinationLng: input.destinationLng ?? null,
                pickupLocation: input.pickupLocation,
                destination: input.destination,
                departureAt: input.departureAt,
                expectedReturnAt: input.expectedReturnAt,
                passengerCount: unitSpec.passengerCount ?? input.passengerCount,
                passengerName: unitSpec.passengerName?.trim() || resolvedPassengerName,
                passengerPhone: unitSpec.passengerPhone?.trim() || resolvedPassengerPhone,
                purpose: input.purpose,
                notes: input.notes ?? null,
                serviceType: input.serviceType ?? 'DROP_OFF',
                status: input.status ?? BookingStatus.PENDING,
              },
              include: {
                user: { select: { id: true, name: true, email: true, phone: true, department: true } },
                vehicle: true,
                operationalLocation: true,
              },
            });
            createdUnits.push(row);
          }

          return {
            ...createdUnits[0],
            units: createdUnits,
          };
        },
        {
          maxWait: 15000,
          timeout: 60000,
        }
      );
      break;
    } catch (err: unknown) {
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2002'
      ) {
        retries--;
        if (retries === 0) {
          throw new ApiError(
            409,
            'BOOKING_NUMBER_COLLISION',
            'Failed to generate unique booking number. Please retry.'
          );
        }
        continue;
      }
      throw err;
    }
  }

  if (!created) {
    throw new ApiError(500, 'INTERNAL_ERROR', 'Failed to create booking');
  }

  await logAuditEvent({
    actorUserId: ctx?.actorUserId ?? userId,
    action: 'booking.created',
    entityType: 'Booking',
    entityId: created.id,
    newValue: {
      bookingNumber: created.bookingNumber,
      ...(created.bookingGroupId
        ? {
            bookingGroupId: created.bookingGroupId,
            groupCode: created.groupCode,
            totalUnits: created.totalUnits,
          }
        : {}),
      departureAt: created.departureAt.toISOString(),
      expectedReturnAt: created.expectedReturnAt.toISOString(),
      status: created.status,
    },
    ip: ctx?.ip,
    userAgent: ctx?.userAgent,
  });

  // In-app notification to admins
  await notifyAdmins({
    type: 'BOOKING_CREATED',
    title: isMultiUnit ? `New Multi-Unit Booking (${requestedUnits.length} Mobil)` : 'New Booking Request',
    body: isMultiUnit
      ? `Booking paket ${created.groupCode ?? created.bookingNumber} (${requestedUnits.length} mobil) created by ${created.user.name}`
      : `Booking ${created.bookingNumber} created by ${created.user.name}`,
    data: {
      bookingId: created.id,
      bookingNumber: created.bookingNumber,
      ...(created.bookingGroupId ? { bookingGroupId: created.bookingGroupId, totalUnits: created.totalUnits } : {}),
    },
  });

  return created;
}

const bookingMutationInclude = {
  user: { select: { id: true, name: true, email: true, phone: true, department: true } },
  vehicle: true,
  driver: { include: { user: { select: { id: true, name: true, email: true, phone: true } } } },
  operationalLocation: true,
} satisfies Prisma.BookingInclude;

export async function transitionBooking(
  bookingId: string,
  to: BookingStatus,
  actor: AuthenticatedUser,
  ctx?: BookingMutationContext,
  payload?: { reason?: string; driverId?: string; vehicleId?: string }
) {
  const booking = await prisma.booking.findUnique({
    where: { id: bookingId },
    include: {
      user: { select: { id: true, name: true, email: true } },
      driver: { include: { user: { select: { id: true, name: true } } } },
      vehicle: true,
      operationalLocation: true,
    },
  });

  if (!booking) {
    throw new ApiError(404, 'NOT_FOUND', 'Booking not found');
  }

  // 1. Status Machine validation
  const from = booking.status;
  const isValidTransition =
    (from === BookingStatus.PENDING &&
      (to === BookingStatus.APPROVED ||
        to === BookingStatus.REJECTED ||
        to === BookingStatus.CANCELLED ||
        to === BookingStatus.DRIVER_ASSIGNED ||
        to === BookingStatus.SEARCHING_DRIVER)) ||
    (from === BookingStatus.APPROVED &&
      (to === BookingStatus.DRIVER_ASSIGNED || to === BookingStatus.CANCELLED)) ||
    (from === BookingStatus.SEARCHING_DRIVER &&
      (to === BookingStatus.DRIVER_NOTIFIED ||
        to === BookingStatus.NO_DRIVER_AVAILABLE ||
        to === BookingStatus.ADMIN_INTERVENTION ||
        to === BookingStatus.DRIVER_ASSIGNED ||
        to === BookingStatus.CANCELLED)) ||
    (from === BookingStatus.DRIVER_NOTIFIED &&
      (to === BookingStatus.DRIVER_ASSIGNED ||
        to === BookingStatus.SEARCHING_DRIVER ||
        to === BookingStatus.ADMIN_INTERVENTION ||
        to === BookingStatus.CANCELLED)) ||
    (from === BookingStatus.DRIVER_ASSIGNED &&
      (to === BookingStatus.DRIVER_EN_ROUTE ||
        to === BookingStatus.CANCELLED)) ||
    (from === BookingStatus.DRIVER_EN_ROUTE &&
      (to === BookingStatus.ARRIVED ||
        to === BookingStatus.CANCELLED)) ||
    (from === BookingStatus.ARRIVED &&
      (to === BookingStatus.IN_PROGRESS || to === BookingStatus.CANCELLED)) ||
    (from === BookingStatus.IN_PROGRESS &&
      (to === BookingStatus.PENDING_COMPLETION || to === BookingStatus.COMPLETED)) ||
    (from === BookingStatus.PENDING_COMPLETION && to === BookingStatus.COMPLETED) ||
    (from === BookingStatus.ADMIN_INTERVENTION &&
      (to === BookingStatus.DRIVER_ASSIGNED || to === BookingStatus.CANCELLED)) ||
    (from === BookingStatus.NO_DRIVER_AVAILABLE &&
      (to === BookingStatus.ADMIN_INTERVENTION || to === BookingStatus.CANCELLED));

  if (!isValidTransition) {
    throw new ApiError(
      409,
      'INVALID_TRANSITION',
      to === BookingStatus.CANCELLED && from === BookingStatus.IN_PROGRESS
        ? 'Cannot cancel an in-progress booking; abort or end its trip first'
        : `Cannot transition booking from ${from} to ${to}`
    );
  }

  // 2. Actor permissions
  if (to === BookingStatus.APPROVED || to === BookingStatus.REJECTED) {
    if (actor.role !== 'ADMIN') {
      throw new ApiError(403, 'FORBIDDEN', 'Only administrators can approve or reject bookings');
    }
  } else if (to === BookingStatus.DRIVER_ASSIGNED) {
    if (actor.role !== 'ADMIN') {
      throw new ApiError(403, 'FORBIDDEN', 'Only administrators can assign drivers');
    }
  } else if (to === BookingStatus.CANCELLED) {
    const isOwner = actor.id === booking.userId;
    const isAdmin = actor.role === 'ADMIN';
    if (!isOwner && !isAdmin) {
      throw new ApiError(403, 'FORBIDDEN', 'Only the booking owner or an administrator can cancel this booking');
    }
  } else if (
    to === BookingStatus.SEARCHING_DRIVER ||
    to === BookingStatus.DRIVER_NOTIFIED ||
    to === BookingStatus.NO_DRIVER_AVAILABLE ||
    to === BookingStatus.ADMIN_INTERVENTION
  ) {
    if (actor.role !== 'ADMIN') {
      throw new ApiError(403, 'FORBIDDEN', 'Only administrators can update dispatch status');
    }
  } else if (
    to === BookingStatus.DRIVER_EN_ROUTE ||
    to === BookingStatus.ARRIVED ||
    to === BookingStatus.IN_PROGRESS
  ) {
    if (!booking.driverId) {
      throw new ApiError(409, 'ACTIVE_TRIP_REQUIRED', 'Start the matching trip before updating booking progress');
    }
    const isAssignedDriver = actor.role === 'DRIVER' && booking.driver?.userId === actor.id;
    if (!isAssignedDriver && actor.role !== 'ADMIN') {
      throw new ApiError(403, 'FORBIDDEN', 'Only the assigned driver can update trip progress');
    }
  } else if (to === BookingStatus.PENDING_COMPLETION) {
    const isAssignedDriver = actor.role === 'DRIVER' && booking.driver?.userId === actor.id;
    if (!isAssignedDriver && actor.role !== 'ADMIN') {
      throw new ApiError(403, 'FORBIDDEN', 'Only the assigned driver or administrator can mark trip complete');
    }
  } else if (to === BookingStatus.COMPLETED) {
    if (from === BookingStatus.PENDING_COMPLETION) {
      if (actor.role !== 'ADMIN') {
        throw new ApiError(403, 'FORBIDDEN', 'Only administrators can approve completion of bookings');
      }
    } else {
      if (!booking.driverId) {
        throw new ApiError(409, 'ACTIVE_TRIP_REQUIRED', 'Start the matching trip before updating booking progress');
      }
      const isAssignedDriver = actor.role === 'DRIVER' && booking.driver?.userId === actor.id;
      if (!isAssignedDriver && actor.role !== 'ADMIN') {
        throw new ApiError(403, 'FORBIDDEN', 'Only the assigned driver can update trip progress');
      }
    }
  }

  if (to === BookingStatus.COMPLETED) {
    if (from === BookingStatus.PENDING_COMPLETION) {
      const completed = await prisma.$transaction(async (tx) => {
        const lockedBookings =
          typeof tx.$queryRawUnsafe === 'function'
            ? await tx.$queryRawUnsafe<
                Array<{
                  id: string;
                  status: BookingStatus;
                  nota_dinas_url?: string | null;
                  rejected_reason?: string | null;
                  driver_id?: string | null;
                }>
              >(
                'SELECT id, status, nota_dinas_url, rejected_reason, driver_id FROM bookings WHERE id = $1 FOR UPDATE',
                bookingId
              )
            : [{ id: bookingId, status: booking.status }];

        const locked = lockedBookings?.[0];
        if (locked && locked.status !== BookingStatus.PENDING_COMPLETION) {
          throw new ApiError(
            409,
            'INVALID_TRANSITION',
            `Cannot transition booking from ${locked.status} to ${to}`
          );
        }

        const effectiveNota =
          locked?.nota_dinas_url !== undefined ? locked.nota_dinas_url : booking.notaDinasUrl;
        const effectiveRejected =
          locked?.rejected_reason !== undefined ? locked.rejected_reason : booking.rejectedReason;

        if (!effectiveNota || !effectiveNota.trim()) {
          throw new ApiError(
            400,
            'NOTA_DINAS_REQUIRED',
            'Dokumen Nota Dinas belum diunggah. Dokumen Nota Dinas wajib diunggah oleh pemesan sebelum pesanan dapat disetujui / diselesaikan.'
          );
        }

        if (effectiveRejected && effectiveRejected.trim()) {
          throw new ApiError(
            409,
            'NOTA_DINAS_REJECTED',
            'Nota Dinas sedang berstatus ditolak dan menunggu unggahan ulang dokumen yang valid.'
          );
        }

        return tx.booking.update({
          where: { id: bookingId },
          data: { status: BookingStatus.COMPLETED, rejectedReason: null },
          include: bookingMutationInclude,
        });
      });

      await logAuditEvent({
        actorUserId: ctx?.actorUserId ?? actor.id,
        action: 'booking.completed',
        entityType: 'Booking',
        entityId: bookingId,
        oldValue: { status: from },
        newValue: { status: BookingStatus.COMPLETED, driverId: completed.driverId },
        ip: ctx?.ip,
        userAgent: ctx?.userAgent,
      });
      await publishEvent({ type: 'booking:update', data: { bookingId, status: completed.status, userId: completed.userId } });
      await notify(completed.userId, {
        type: 'BOOKING_COMPLETED',
        title: 'Booking Selesai & Disetujui',
        body: `Nota dinas dan penyelesaian booking ${completed.bookingNumber} telah disetujui admin.`,
        data: { bookingId: completed.id },
      });
      return completed;
    }

    const trip = booking.driverId && booking.vehicleId
      ? await prisma.trip.findFirst({
          where: { bookingId, driverId: booking.driverId, vehicleId: booking.vehicleId, status: TripStatus.ACTIVE },
        })
      : null;
    if (!trip) {
      throw new ApiError(409, 'ACTIVE_TRIP_REQUIRED', 'Booking has no matching active trip to complete');
    }
    // endTrip owns the booking/vehicle/driver/trip locks and lifecycle side effects;
    // closeTrip internally transitions the booking to PENDING_COMPLETION.
    await endTrip(trip.driverId, trip.id, {}, { ...ctx, actorUserId: ctx?.actorUserId ?? actor.id });
    const completed = await prisma.booking.findUniqueOrThrow({ where: { id: bookingId }, include: bookingMutationInclude });
    await logAuditEvent({
      actorUserId: ctx?.actorUserId ?? actor.id, action: 'booking.pending_completion',
      entityType: 'Booking', entityId: bookingId, oldValue: { status: from },
      newValue: { status: completed.status, driverId: completed.driverId },
      ip: ctx?.ip, userAgent: ctx?.userAgent,
    });
    await publishEvent({ type: 'booking:update', data: { bookingId, status: completed.status, userId: completed.userId } });
    return completed;
  }

  if (to === BookingStatus.PENDING_COMPLETION) {
    const trip = booking.driverId && booking.vehicleId
      ? await prisma.trip.findFirst({
          where: { bookingId, driverId: booking.driverId, vehicleId: booking.vehicleId, status: TripStatus.ACTIVE },
        })
      : null;
    if (trip) {
      await endTrip(trip.driverId, trip.id, {}, { ...ctx, actorUserId: ctx?.actorUserId ?? actor.id });
      const completed = await prisma.booking.findUniqueOrThrow({ where: { id: bookingId }, include: bookingMutationInclude });
      await logAuditEvent({
        actorUserId: ctx?.actorUserId ?? actor.id, action: 'booking.pending_completion',
        entityType: 'Booking', entityId: bookingId, oldValue: { status: from },
        newValue: { status: completed.status, driverId: completed.driverId },
        ip: ctx?.ip, userAgent: ctx?.userAgent,
      });
      await publishEvent({ type: 'booking:update', data: { bookingId, status: completed.status, userId: completed.userId } });
      return completed;
    }
    const updated = await prisma.$transaction(async (tx) => {
      const lockedBookings =
        typeof tx.$queryRawUnsafe === 'function'
          ? await tx.$queryRawUnsafe<Array<{ id: string; status: BookingStatus }>>(
              'SELECT id, status FROM bookings WHERE id = $1 FOR UPDATE',
              bookingId
            )
          : [{ id: bookingId, status: booking.status }];

      if (!lockedBookings || lockedBookings.length === 0) {
        throw new ApiError(404, 'NOT_FOUND', 'Booking not found');
      }
      if (lockedBookings[0].status !== from) {
        throw new ApiError(
          409,
          'INVALID_TRANSITION',
          `Cannot transition booking from ${lockedBookings[0].status} to ${to}`
        );
      }
      return tx.booking.update({
        where: { id: bookingId },
        data: { status: BookingStatus.PENDING_COMPLETION },
        include: bookingMutationInclude,
      });
    });
    await logAuditEvent({
      actorUserId: ctx?.actorUserId ?? actor.id,
      action: 'booking.pending_completion',
      entityType: 'Booking',
      entityId: bookingId,
      oldValue: { status: from },
      newValue: { status: BookingStatus.PENDING_COMPLETION },
      ip: ctx?.ip,
      userAgent: ctx?.userAgent,
    });
    await publishEvent({ type: 'booking:update', data: { bookingId, status: updated.status, userId: updated.userId } });
    return updated;
  }

  // 3. Execute transition in transaction
  const updated = await prisma.$transaction(async (tx) => {
    // Row lock booking to serialize concurrent transitions and read authoritative vehicle_id / driver_id
    const lockedBookings = await tx.$queryRawUnsafe<
      Array<{
        id: string;
        status: BookingStatus;
        vehicle_id?: string | null;
        driver_id?: string | null;
      }>
    >('SELECT id, status, vehicle_id, driver_id FROM bookings WHERE id = $1 FOR UPDATE', bookingId);

    if (!lockedBookings || lockedBookings.length === 0) {
      throw new ApiError(404, 'NOT_FOUND', 'Booking not found');
    }

    const currentStatus = lockedBookings[0].status;
    if (currentStatus !== from) {
      throw new ApiError(
        409,
        'INVALID_TRANSITION',
        `Cannot transition booking from ${currentStatus} to ${to}`
      );
    }

    const lockedVehicleId =
      lockedBookings[0].vehicle_id !== undefined ? lockedBookings[0].vehicle_id : booking.vehicleId;
    const lockedDriverId =
      lockedBookings[0].driver_id !== undefined ? lockedBookings[0].driver_id : booking.driverId;

    if (
      to === BookingStatus.DRIVER_EN_ROUTE ||
      to === BookingStatus.ARRIVED ||
      to === BookingStatus.IN_PROGRESS
    ) {
      if (!lockedVehicleId || !lockedDriverId) {
        throw new ApiError(409, 'ACTIVE_TRIP_REQUIRED', 'Start the matching trip before updating booking progress');
      }
      await tx.$queryRawUnsafe('SELECT id FROM vehicles WHERE id = $1 FOR UPDATE', lockedVehicleId);
      await tx.$queryRawUnsafe('SELECT id FROM drivers WHERE id = $1 FOR UPDATE', lockedDriverId);
      const trips = await tx.$queryRawUnsafe<Array<{ id: string }>>(
        "SELECT id FROM trips WHERE booking_id = $1 AND vehicle_id = $2 AND driver_id = $3 AND status = 'ACTIVE' FOR UPDATE",
        bookingId, lockedVehicleId, lockedDriverId
      );
      if (!trips.length) {
        throw new ApiError(409, 'ACTIVE_TRIP_REQUIRED', 'Start the matching trip before updating booking progress');
      }
    }

    if (to === BookingStatus.APPROVED) {
      if (lockedVehicleId) {
        await assertVehicleAvailableForWindow(
          tx,
          lockedVehicleId,
          booking.departureAt,
          booking.expectedReturnAt,
          booking.id,
          false
        );
        await tx.vehicle.update({
          where: { id: lockedVehicleId },
          data: { status: VehicleStatus.RESERVED },
        });
      }

      return tx.booking.update({
        where: { id: bookingId },
        data: { status: BookingStatus.APPROVED },
        include: bookingMutationInclude,
      });
    }

    if (to === BookingStatus.REJECTED) {
      return tx.booking.update({
        where: { id: bookingId },
        data: {
          status: BookingStatus.REJECTED,
          rejectedReason: payload?.reason ?? null,
        },
        include: bookingMutationInclude,
      });
    }

    const simpleTransitions = new Set<BookingStatus>([
      BookingStatus.SEARCHING_DRIVER,
      BookingStatus.DRIVER_NOTIFIED,
      BookingStatus.DRIVER_EN_ROUTE,
      BookingStatus.ARRIVED,
      BookingStatus.NO_DRIVER_AVAILABLE,
      BookingStatus.ADMIN_INTERVENTION,
    ]);

    if (simpleTransitions.has(to)) {
      return tx.booking.update({
        where: { id: bookingId },
        data: { status: to },
        include: bookingMutationInclude,
      });
    }

    if (to === BookingStatus.DRIVER_ASSIGNED) {
      if (!payload?.driverId) {
        throw new ApiError(400, 'DRIVER_REQUIRED', 'driverId is required for driver assignment');
      }

      const { driver, vehicleId: targetVehicleId } = await lockAssignmentDriver(
        tx, payload.driverId, payload.vehicleId ?? booking.vehicleId ?? booking.vehiclePreferenceId
      );

      const driverActiveTrip = await tx.trip.findFirst({
        where: { driverId: payload.driverId, status: TripStatus.ACTIVE },
        select: { id: true },
      });

      if (!driver.user.isActive || driver.status === DriverStatus.ON_TRIP || driver.status === DriverStatus.OFFLINE || driverActiveTrip) {
        throw new ApiError(
          409,
          'DRIVER_UNAVAILABLE',
          `Driver cannot be assigned in status ${driver.status}`
        );
      }

      await assertDriverAttendanceAvailable(tx, payload.driverId, booking.departureAt);

      // Check overlapping driver assignments
      const driverConflict = await tx.booking.findFirst({
        where: {
          driverId: payload.driverId,
          id: { not: booking.id },
          status: {
            in: [
              BookingStatus.APPROVED,
              BookingStatus.DRIVER_ASSIGNED,
              BookingStatus.DRIVER_EN_ROUTE,
              BookingStatus.ARRIVED,
              BookingStatus.IN_PROGRESS,
            ],
          },
          departureAt: { lt: booking.expectedReturnAt },
          expectedReturnAt: { gt: booking.departureAt },
        },
        select: { id: true, bookingNumber: true },
      });

      if (driverConflict) {
        throw new ApiError(
          409,
          'DRIVER_CONFLICT',
          `Driver already assigned to an overlapping booking (${driverConflict.bookingNumber})`
        );
      }

      if (!targetVehicleId) {
        throw new ApiError(409, 'NO_VEHICLE_ASSIGNED', 'No vehicle assigned to driver or booking');
      }

      await assertVehicleAvailableForWindow(
        tx,
        targetVehicleId,
        booking.departureAt,
        booking.expectedReturnAt,
        booking.id,
        false
      );

      const vehicle = await tx.vehicle.findUniqueOrThrow({ where: { id: targetVehicleId } });
      if (vehicle.seatingCapacity < booking.passengerCount) {
        throw new ApiError(409, 'INSUFFICIENT_CAPACITY', 'Vehicle has insufficient passenger capacity');
      }
      if (vehicle.currentDriverId && vehicle.currentDriverId !== driver.id) {
        throw new ApiError(409, 'VEHICLE_ALREADY_ASSIGNED', 'Vehicle is assigned to another driver');
      }
      const openVehicleAssignment = await tx.vehicleAssignment.findFirst({
        where: { vehicleId: targetVehicleId, unassignedAt: null },
      });

      if (
        openVehicleAssignment &&
        openVehicleAssignment.driverId !== payload.driverId
      ) {
        throw new ApiError(
          409,
          'VEHICLE_ALREADY_ASSIGNED',
          'Vehicle already actively assigned to another driver'
        );
      }

      await tx.vehicle.update({
        where: { id: targetVehicleId },
        data: { status: VehicleStatus.RESERVED },
      });

      await tx.bookingOffer.updateMany({
        where: { bookingId, status: OfferStatus.SENT },
        data: { status: OfferStatus.CANCELLED, respondedAt: new Date() },
      });
      return tx.booking.update({
        where: { id: bookingId },
        data: {
          status: BookingStatus.DRIVER_ASSIGNED,
          driverId: payload.driverId,
          vehicleId: targetVehicleId,
        },
        include: bookingMutationInclude,
      });
    }

    if (to === BookingStatus.IN_PROGRESS) {

      return tx.booking.update({
        where: { id: bookingId },
        data: { status: BookingStatus.IN_PROGRESS },
        include: bookingMutationInclude,
      });
    }


    if (to === BookingStatus.CANCELLED) {
      if (booking.vehicleId) {
        await tx.$queryRawUnsafe('SELECT id FROM vehicles WHERE id = $1 FOR UPDATE', booking.vehicleId);
      }
      const activeTrip = await tx.trip.findFirst({ where: { bookingId, status: TripStatus.ACTIVE } });
      if (activeTrip) {
        throw new ApiError(409, 'ACTIVE_TRIP_EXISTS', 'Abort or end the active trip before cancelling this booking');
      }
      if (booking.vehicleId) {
        const vehicle = await tx.vehicle.findUniqueOrThrow({ where: { id: booking.vehicleId } });
        const standingAssignment = await tx.vehicleAssignment.findFirst({
          where: { vehicleId: booking.vehicleId, unassignedAt: null },
        });
        const committedBooking = await tx.booking.findFirst({
          where: {
            vehicleId: booking.vehicleId, id: { not: bookingId },
            status: { in: [BookingStatus.APPROVED, BookingStatus.DRIVER_ASSIGNED, BookingStatus.DRIVER_EN_ROUTE, BookingStatus.ARRIVED, BookingStatus.IN_PROGRESS] },
          },
        });
        const vehicleTrip = await tx.trip.findFirst({ where: { vehicleId: booking.vehicleId, status: TripStatus.ACTIVE } });
        if (
          vehicle.status === VehicleStatus.RESERVED &&
          (!vehicle.currentDriverId || vehicle.currentDriverId === booking.driverId) &&
          !standingAssignment && !committedBooking && !vehicleTrip
        ) {
          await tx.vehicle.updateMany({
            where: { id: booking.vehicleId, status: VehicleStatus.RESERVED },
            data: { status: VehicleStatus.AVAILABLE },
          });
        }
      }
      await tx.bookingOffer.updateMany({
        where: { bookingId, status: OfferStatus.SENT },
        data: { status: OfferStatus.CANCELLED, respondedAt: new Date() },
      });
      return tx.booking.update({
        where: { id: bookingId },
        data: {
          status: BookingStatus.CANCELLED,
          cancelledReason: payload?.reason ?? null,
        },
        include: bookingMutationInclude,
      });
    }

    throw new ApiError(400, 'UNHANDLED_TRANSITION', 'Unhandled status transition');
  }, {
    maxWait: 15000,
    timeout: 20000,
  });

  // 4. Audit logging (non-blocking)
  await Promise.all([
    invalidateCachePrefix('vehicles'),
    invalidateCachePrefix('drivers'),
  ]);

  void Promise.resolve(
    logAuditEvent({
      actorUserId: ctx?.actorUserId ?? actor.id,
      action: `booking.${to.toLowerCase()}`,
      entityType: 'Booking',
      entityId: updated.id,
      oldValue: { status: from },
      newValue: {
        status: to,
        driverId: updated.driverId,
        reason: payload?.reason,
      },
      ip: ctx?.ip,
      userAgent: ctx?.userAgent,
    })
  ).catch((err) => console.warn('[Audit Log Warning]:', err));

  // 5. In-app notifications & realtime (non-blocking)
  const dispatchAsyncSideEffects = async () => {
    if (to === BookingStatus.APPROVED) {
      await notify(updated.userId, {
        type: 'BOOKING_APPROVED',
        title: 'Booking Approved',
        body: `Your booking ${updated.bookingNumber} has been approved`,
        data: { bookingId: updated.id },
      });
    } else if (to === BookingStatus.REJECTED) {
      await notify(updated.userId, {
        type: 'BOOKING_REJECTED',
        title: 'Booking Rejected',
        body: `Your booking ${updated.bookingNumber} was rejected: ${payload?.reason ?? 'No reason provided'}`,
        data: { bookingId: updated.id, reason: payload?.reason },
      });
    } else if (to === BookingStatus.DRIVER_ASSIGNED) {
      await notify(updated.userId, {
        type: 'DRIVER_ASSIGNED',
        title: 'Driver Assigned',
        body: `A driver has been assigned to your booking ${updated.bookingNumber}`,
        data: { bookingId: updated.id, driverId: updated.driverId },
      });
      if (updated.driver?.userId) {
        await notify(updated.driver.userId, {
          type: 'TRIP_ASSIGNED',
          title: 'New Trip Assigned',
          body: `You have been assigned to booking ${updated.bookingNumber}`,
          data: { bookingId: updated.id },
        });
        await broadcastRealtimeEvent(`driver-tasks:${updated.driver.userId}`, 'assignment-updated', {
          bookingId: updated.id,
          bookingNumber: updated.bookingNumber,
          status: updated.status,
          vehicleId: updated.vehicleId,
        });
      }
    } else if (to === BookingStatus.CANCELLED) {
      if (actor.id !== updated.userId) {
        await notify(updated.userId, {
          type: 'BOOKING_CANCELLED',
          title: 'Booking Cancelled',
          body: `Your booking ${updated.bookingNumber} was cancelled by administrator: ${payload?.reason ?? 'No reason provided'}`,
          data: { bookingId: updated.id },
        });
      } else {
        await notifyAdmins({
          type: 'BOOKING_CANCELLED',
          title: 'Booking Cancelled by User',
          body: `Booking ${updated.bookingNumber} was cancelled by user`,
          data: { bookingId: updated.id },
        });
      }
    } else if (to === BookingStatus.DRIVER_EN_ROUTE) {
      await notify(updated.userId, {
        type: 'DRIVER_EN_ROUTE',
        title: 'Driver En Route',
        body: `Driver is on the way to pick you up for booking ${updated.bookingNumber}`,
        data: { bookingId: updated.id },
      });
    } else if (to === BookingStatus.ARRIVED) {
      await notify(updated.userId, {
        type: 'DRIVER_ARRIVED',
        title: 'Driver Arrived',
        body: `Your driver has arrived at the pickup location for booking ${updated.bookingNumber}`,
        data: { bookingId: updated.id },
      });
    } else if (to === BookingStatus.NO_DRIVER_AVAILABLE) {
      await notify(updated.userId, {
        type: 'NO_DRIVER_AVAILABLE',
        title: 'No Driver Available',
        body: `We could not find an available driver for booking ${updated.bookingNumber}`,
        data: { bookingId: updated.id },
      });
    } else if (to === BookingStatus.ADMIN_INTERVENTION) {
      await notifyAdmins({
        type: 'ADMIN_INTERVENTION',
        title: 'Admin Intervention Required',
        body: `Booking ${updated.bookingNumber} needs manual driver assignment`,
        data: { bookingId: updated.id },
      });
    } else if (to === BookingStatus.IN_PROGRESS) {
      await notify(updated.userId, {
        type: 'BOOKING_IN_PROGRESS',
        title: 'Trip Started',
        body: `Your trip for booking ${updated.bookingNumber} has started`,
        data: { bookingId: updated.id },
      });
      await notifyAdmins({
        type: 'BOOKING_IN_PROGRESS',
        title: 'Trip In Progress',
        body: `Booking ${updated.bookingNumber} is now in progress`,
        data: { bookingId: updated.id },
      });
    }

    await publishEvent({
      type: 'booking:update',
      data: {
        bookingId: updated.id,
        status: updated.status,
        userId: updated.userId,
      },
    });
  };

  dispatchAsyncSideEffects().catch((err) => console.warn('[Async Side Effect Warning]:', err));

  return updated;
}

/**
 * Atomically approves completion (PENDING_COMPLETION -> COMPLETED) for an anchor
 * booking and, when `approveGroup` is true, all ready siblings in the same
 * `bookingGroupId` inside one database transaction.
 */
export async function completeBookingGroup(
  bookingId: string,
  approveGroup: boolean,
  actor: AuthenticatedUser,
  ctx?: BookingMutationContext
) {
  if (actor.role !== 'ADMIN') {
    throw new ApiError(403, 'FORBIDDEN', 'Only administrators can approve booking completion');
  }

  const completedList = await prisma.$transaction(
    async (tx) => {
      if (typeof tx.$queryRawUnsafe === 'function') {
        await tx.$queryRawUnsafe('SELECT id FROM bookings WHERE id = $1 FOR UPDATE', bookingId);
      }

      const anchor = await tx.booking.findUnique({
        where: { id: bookingId },
        include: bookingMutationInclude,
      });

      if (!anchor) {
        throw new ApiError(404, 'BOOKING_NOT_FOUND', 'Booking not found');
      }

      if (anchor.status !== BookingStatus.PENDING_COMPLETION) {
        throw new ApiError(
          409,
          'INVALID_TRANSITION',
          `Cannot transition booking from ${anchor.status} to ${BookingStatus.COMPLETED}`
        );
      }

      if (!anchor.notaDinasUrl || !anchor.notaDinasUrl.trim()) {
        throw new ApiError(
          400,
          'NOTA_DINAS_REQUIRED',
          'Dokumen Nota Dinas belum diunggah. Dokumen Nota Dinas wajib diunggah oleh pemesan sebelum pesanan dapat disetujui / diselesaikan.'
        );
      }

      if (anchor.rejectedReason && anchor.rejectedReason.trim()) {
        throw new ApiError(
          409,
          'NOTA_DINAS_REJECTED',
          'Nota Dinas sedang berstatus ditolak dan menunggu unggahan ulang dokumen yang valid.'
        );
      }

      const anchorGroupId = (anchor as { bookingGroupId?: string | null }).bookingGroupId;
      let siblingIds: string[] = [];
      if (approveGroup && anchorGroupId && typeof tx.booking.findMany === 'function') {
        const siblings = await tx.booking.findMany({
          where: {
            bookingGroupId: anchorGroupId,
            id: { not: bookingId },
            status: BookingStatus.PENDING_COMPLETION,
            notaDinasUrl: { not: null },
            rejectedReason: null,
          },
          select: { id: true },
          orderBy: { id: 'asc' },
        });
        siblingIds = siblings.map((s) => s.id);
      }

      const targetIds = [bookingId, ...siblingIds];
      if (siblingIds.length > 0 && typeof tx.$queryRawUnsafe === 'function') {
        for (const sid of siblingIds) {
          await tx.$queryRawUnsafe('SELECT id FROM bookings WHERE id = $1 FOR UPDATE', sid);
        }
      }

      const updatedUnits = [];
      for (const targetId of targetIds) {
        if (targetId !== bookingId) {
          const siblingRow = await tx.booking.findUnique({
            where: { id: targetId },
            select: { status: true, notaDinasUrl: true, rejectedReason: true },
          });
          if (
            !siblingRow ||
            siblingRow.status !== BookingStatus.PENDING_COMPLETION ||
            !siblingRow.notaDinasUrl?.trim() ||
            siblingRow.rejectedReason?.trim()
          ) {
            throw new ApiError(
              409,
              'INVALID_TRANSITION',
              `Unit paket ${targetId} tidak siap disetujui`
            );
          }
        }
        const completed = await tx.booking.update({
          where: { id: targetId },
          data: { status: BookingStatus.COMPLETED, rejectedReason: null },
          include: bookingMutationInclude,
        });
        updatedUnits.push(completed);
      }

      return updatedUnits;
    },
    { maxWait: 15000, timeout: 25000 }
  );

  for (const completed of completedList) {
    try {
      await logAuditEvent({
        actorUserId: ctx?.actorUserId ?? actor.id,
        action: 'booking.completed',
        entityType: 'Booking',
        entityId: completed.id,
        oldValue: { status: BookingStatus.PENDING_COMPLETION },
        newValue: { status: BookingStatus.COMPLETED, driverId: completed.driverId },
        ip: ctx?.ip,
        userAgent: ctx?.userAgent,
      });
    } catch {
      // non-fatal audit logging
    }
    try {
      await publishEvent({
        type: 'booking:update',
        data: { bookingId: completed.id, status: completed.status, userId: completed.userId },
      });
    } catch {
      // non-fatal realtime publish
    }
  }

  const anchorCompleted = completedList[0];
  try {
    const isGroup = completedList.length > 1;
    const anchorGroupCode =
      (anchorCompleted as { groupCode?: string | null }).groupCode ||
      anchorCompleted.bookingNumber;
    await notify(anchorCompleted.userId, {
      type: 'BOOKING_COMPLETED',
      title: 'Booking Selesai & Disetujui',
      body: isGroup
        ? `Nota dinas dan penyelesaian paket ${anchorGroupCode} (${completedList.length} unit) telah disetujui admin.`
        : `Nota dinas dan penyelesaian booking ${anchorCompleted.bookingNumber} telah disetujui admin.`,
      data: { bookingId: anchorCompleted.id },
    });
  } catch {
    // non-fatal notification
  }

  return {
    data: anchorCompleted,
    approvedGroupCount: completedList.length,
  };
}

const DRIVER_PHONE_VISIBLE_STATUSES = new Set<BookingStatus>([
  BookingStatus.APPROVED,
  BookingStatus.DRIVER_ASSIGNED,
  BookingStatus.DRIVER_EN_ROUTE,
  BookingStatus.ARRIVED,
  BookingStatus.IN_PROGRESS,
]);

function redactBookingDriverPhone<
  T extends {
    userId: string;
    status: BookingStatus;
    driver?: { user?: { phone: string | null } | null } | null;
  }
>(booking: T, actor: AuthenticatedUser): T {
  const isOwnerActive = booking.userId === actor.id && DRIVER_PHONE_VISIBLE_STATUSES.has(booking.status);
  const canSeeDriverPhone = actor.role === 'ADMIN' || isOwnerActive;

  if (booking.driver?.user && !canSeeDriverPhone) {
    return {
      ...booking,
      driver: {
        ...booking.driver,
        user: {
          ...booking.driver.user,
          phone: 'REDACTED',
        },
      },
    };
  }

  return booking;
}

export async function listBookings(
  actor: AuthenticatedUser,
  filters: BookingQueryFilters
) {
  const page = Math.max(1, filters.page ?? 1);
  const limit = Math.max(1, Math.min(100, filters.limit ?? 10));
  const skip = (page - 1) * limit;

  const where: Prisma.BookingWhereInput = {};

  // Role gating: regular users only see their own bookings
  if (actor.role === 'USER') {
    where.userId = actor.id;
  } else if (actor.role === 'DRIVER') {
    where.OR = [{ userId: actor.id }, { driver: { userId: actor.id } }];
    if (filters.userId) where.userId = filters.userId;
  } else if (filters.userId) {
    where.userId = filters.userId;
  }

  if (filters.vehicleId) {
    where.vehicleId = filters.vehicleId;
  }

  if (filters.driverWorkflow && actor.role === 'DRIVER') {
    where.driver = { userId: actor.id };
    where.status = { in: [BookingStatus.APPROVED, BookingStatus.DRIVER_ASSIGNED, BookingStatus.DRIVER_EN_ROUTE, BookingStatus.ARRIVED, BookingStatus.IN_PROGRESS] };
  } else if (filters.status) {
    where.status = filters.status;
  } else if (filters.statuses && filters.statuses.length > 0) {
    where.status = { in: filters.statuses };
  } else if (filters.active) {
    where.status = {
      in: [
        BookingStatus.APPROVED,
        BookingStatus.SEARCHING_DRIVER,
        BookingStatus.DRIVER_NOTIFIED,
        BookingStatus.DRIVER_ASSIGNED,
        BookingStatus.DRIVER_EN_ROUTE,
        BookingStatus.ARRIVED,
        BookingStatus.IN_PROGRESS,
      ],
    };
  }

  if (filters.locationId) {
    where.operationalLocationId = filters.locationId;
  }

  if (filters.startDate || filters.endDate) {
    where.departureAt = {
      ...(filters.startDate ? { gte: filters.startDate } : {}),
      ...(filters.endDate ? { lte: filters.endDate } : {}),
    };
  }

  // Global KPI scope mirrors role, location, vehicle, and date filters independent of tab status slice
  const summaryWhere: Prisma.BookingWhereInput = { ...where };
  delete summaryWhere.status;

  const [total, rows, statusGroups, completionReadyCount, awaitingUploadCount] = await Promise.all([
    prisma.booking.count({ where }),
    prisma.booking.findMany({
      where,
      skip,
      take: limit,
      orderBy: { createdAt: 'desc' },
      include: {
        user: { select: { id: true, name: true, email: true, phone: true, department: true } },
        vehicle: true,
        operationalLocation: { select: { id: true, name: true, code: true } },
        driver: {
          include: {
            user: { select: { id: true, name: true, phone: true } },
          },
        },
        trips: {
          orderBy: { startedAt: 'desc' },
          take: 1,
          select: {
            id: true,
            status: true,
            startedAt: true,
            endedAt: true,
            distanceMeters: true,
            startOdometerKm: true,
            startFuelLevel: true,
            startDashboardPhotoUrl: true,
            startPhotoCapturedAt: true,
            startPhotoLat: true,
            startPhotoLng: true,
            endOdometerKm: true,
            endFuelLevel: true,
            endDashboardPhotoUrl: true,
            endPhotoCapturedAt: true,
            endPhotoLat: true,
            endPhotoLng: true,
          },
        },
      },
    }),
    typeof prisma.booking?.groupBy === 'function'
      ? prisma.booking.groupBy({ by: ['status'], where: summaryWhere, _count: { _all: true } })
      : Promise.resolve([]),
    typeof prisma.booking?.count === 'function'
      ? prisma.booking.count({
          where: {
            ...summaryWhere,
            status: BookingStatus.PENDING_COMPLETION,
            notaDinasUrl: { not: null },
            rejectedReason: null,
          },
        })
      : Promise.resolve(0),
    typeof prisma.booking?.count === 'function'
      ? prisma.booking.count({
          where: { ...summaryWhere, status: BookingStatus.PENDING_COMPLETION, notaDinasUrl: null },
        })
      : Promise.resolve(0),
  ]);

  const bookingIds = rows.map((r) => r.id);
  const unreadByBooking = new Map<string, number>();
  if (
    bookingIds.length > 0 &&
    typeof (prisma as { fleetChatMessage?: { groupBy?: unknown } }).fleetChatMessage?.groupBy === 'function'
  ) {
    const groups = await prisma.fleetChatMessage.groupBy({
      by: ['bookingId'],
      where: {
        bookingId: { in: bookingIds },
        isRead: false,
        senderId: { not: actor.id },
        ...(actor.role === 'ADMIN'
          ? { scope: 'ADMIN_USER' }
          : actor.role === 'DRIVER'
            ? { scope: 'DRIVER_USER' }
            : {}),
      },
      _count: { _all: true },
    });
    for (const g of groups) {
      if (g.bookingId) {
        unreadByBooking.set(g.bookingId, g._count._all);
      }
    }
  }

  const groupIds = Array.from(
    new Set(
      rows
        .map((r) => (r as { bookingGroupId?: string | null }).bookingGroupId)
        .filter((gid): gid is string => Boolean(gid))
    )
  );
  const siblingsByGroup = new Map<string, unknown[]>();
  if (groupIds.length > 0 && typeof prisma.booking.findMany === 'function') {
    const siblingRows = await prisma.booking.findMany({
      where: { bookingGroupId: { in: groupIds } },
      orderBy: [{ unitIndex: 'asc' }, { createdAt: 'asc' }],
      include: {
        vehicle: true,
        driver: {
          include: {
            user: { select: { id: true, name: true, phone: true } },
          },
        },
        trips: {
          orderBy: { startedAt: 'desc' },
          take: 1,
          select: {
            id: true,
            status: true,
            startedAt: true,
            endedAt: true,
            distanceMeters: true,
          },
        },
      },
    });
    for (const s of siblingRows) {
      const gid = (s as { bookingGroupId?: string | null }).bookingGroupId;
      if (!gid) continue;
      const safeSibling = redactBookingDriverPhone(s, actor);
      const list = siblingsByGroup.get(gid) ?? [];
      list.push(safeSibling);
      siblingsByGroup.set(gid, list);
    }
  }

  const data = rows.map((b) => {
    const gid = (b as { bookingGroupId?: string | null }).bookingGroupId;
    return {
      ...redactBookingDriverPhone(b, actor),
      unreadChatCount: unreadByBooking.get(b.id) ?? 0,
      groupUnits: gid ? siblingsByGroup.get(gid) ?? undefined : undefined,
    };
  });

  const byStatus = new Map<string, number>();
  let totalAll = 0;
  if (Array.isArray(statusGroups)) {
    for (const g of statusGroups) {
      byStatus.set(g.status, g._count._all);
      totalAll += g._count._all;
    }
  }
  const countOf = (st: BookingStatus) => byStatus.get(st) ?? 0;
  const pendingCompletionTotal = countOf(BookingStatus.PENDING_COMPLETION);
  const summary = Array.isArray(statusGroups) && statusGroups.length > 0
    ? {
        totalAll,
        awaitingAdmin: countOf(BookingStatus.PENDING),
        adminPendingAction: countOf(BookingStatus.PENDING) + countOf(BookingStatus.ADMIN_INTERVENTION),
        userSearching:
          countOf(BookingStatus.PENDING) +
          countOf(BookingStatus.SEARCHING_DRIVER) +
          countOf(BookingStatus.DRIVER_NOTIFIED),
        adminActiveFleet:
          countOf(BookingStatus.SEARCHING_DRIVER) +
          countOf(BookingStatus.DRIVER_NOTIFIED) +
          countOf(BookingStatus.DRIVER_ASSIGNED) +
          countOf(BookingStatus.DRIVER_EN_ROUTE) +
          countOf(BookingStatus.ARRIVED) +
          countOf(BookingStatus.IN_PROGRESS),
        userActive:
          countOf(BookingStatus.DRIVER_ASSIGNED) +
          countOf(BookingStatus.DRIVER_EN_ROUTE) +
          countOf(BookingStatus.ARRIVED) +
          countOf(BookingStatus.IN_PROGRESS),
        completionReady: completionReadyCount,
        completionAwaitingUpload: awaitingUploadCount,
        needUpload: Math.max(0, pendingCompletionTotal - completionReadyCount),
      }
    : {
        totalAll: total,
        awaitingAdmin: data.filter((b) => b.status === BookingStatus.PENDING).length,
        adminPendingAction: data.filter(
          (b) => b.status === BookingStatus.PENDING || b.status === BookingStatus.ADMIN_INTERVENTION
        ).length,
        userSearching: data.filter((b) =>
          ['PENDING', 'SEARCHING_DRIVER', 'DRIVER_NOTIFIED'].includes(b.status)
        ).length,
        adminActiveFleet: data.filter((b) =>
          ['SEARCHING_DRIVER', 'DRIVER_NOTIFIED', 'DRIVER_ASSIGNED', 'DRIVER_EN_ROUTE', 'ARRIVED', 'IN_PROGRESS'].includes(b.status)
        ).length,
        userActive: data.filter((b) =>
          ['DRIVER_ASSIGNED', 'DRIVER_EN_ROUTE', 'ARRIVED', 'IN_PROGRESS'].includes(b.status)
        ).length,
        completionReady: data.filter(
          (b) => b.status === BookingStatus.PENDING_COMPLETION && Boolean(b.notaDinasUrl) && !b.rejectedReason
        ).length,
        completionAwaitingUpload: data.filter(
          (b) => b.status === BookingStatus.PENDING_COMPLETION && !b.notaDinasUrl
        ).length,
        needUpload: data.filter(
          (b) => b.status === BookingStatus.PENDING_COMPLETION && (!b.notaDinasUrl || b.rejectedReason)
        ).length,
      };

  return {
    data,
    summary,
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit),
    },
  };
}

export async function getBookingById(
  id: string,
  actor: AuthenticatedUser
) {
  const booking = await prisma.booking.findUnique({
    where: { id },
    include: {
      user: { select: { id: true, name: true, email: true, phone: true, department: true } },
      vehicle: true,
      operationalLocation: { select: { id: true, name: true, code: true } },
      offers: { orderBy: { attemptNo: 'desc' } },
      trips: {
        orderBy: { startedAt: 'desc' },
        take: 1,
        select: {
          id: true,
          status: true,
          startedAt: true,
          endedAt: true,
          distanceMeters: true,
          startOdometerKm: true,
          startFuelLevel: true,
          startDashboardPhotoUrl: true,
          startPhotoCapturedAt: true,
          startPhotoLat: true,
          startPhotoLng: true,
          endOdometerKm: true,
          endFuelLevel: true,
          endDashboardPhotoUrl: true,
          endPhotoCapturedAt: true,
          endPhotoLat: true,
          endPhotoLng: true,
        },
      },
      driver: {
        include: {
          user: { select: { id: true, name: true, phone: true } },
        },
      },
    },
  });

  if (!booking) {
    throw new ApiError(404, 'NOT_FOUND', 'Booking not found');
  }

  const isOwner = booking.userId === actor.id;
  const isAdmin = actor.role === 'ADMIN';
  const isDriver = booking.driver?.userId === actor.id;

  if (!isOwner && !isAdmin && !isDriver) {
    throw new ApiError(403, 'FORBIDDEN', 'Access denied to this booking');
  }

  const gid = (booking as { bookingGroupId?: string | null }).bookingGroupId;
  let groupUnits: unknown[] | undefined;
  if (gid && typeof prisma.booking.findMany === 'function') {
    const siblings = await prisma.booking.findMany({
      where: { bookingGroupId: gid },
      orderBy: [{ unitIndex: 'asc' }, { createdAt: 'asc' }],
      include: {
        vehicle: true,
        driver: {
          include: {
            user: { select: { id: true, name: true, phone: true } },
          },
        },
      },
    });
    groupUnits = siblings.map((s) => redactBookingDriverPhone(s, actor));
  }

  return {
    ...redactBookingDriverPhone(booking, actor),
    ...(groupUnits ? { groupUnits } : {}),
  };
}
