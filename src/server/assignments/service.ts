import { Prisma, VehicleStatus, DriverStatus, BookingStatus } from '@prisma/client';
import { prisma } from '@/lib/prisma';
import { ApiError } from '@/lib/errors';
import { invalidateCachePrefix } from '@/lib/server-cache';
import { logAuditEvent } from '@/server/audit';

export interface AssignmentContext {
  actorUserId?: string | null;
  ip?: string | null;
  userAgent?: string | null;
}

export interface SerializedAssignment {
  id: string;
  vehicleId: string;
  driverId: string;
  assignedAt: Date;
  unassignedAt: Date | null;
  reason: string | null;
}

const TX_OPTIONS = {
  maxWait: 15000,
  timeout: 20000,
} as const;

const ACTIVE_BOOKING_STATUSES: BookingStatus[] = [
  BookingStatus.APPROVED,
  BookingStatus.SEARCHING_DRIVER,
  BookingStatus.DRIVER_NOTIFIED,
  BookingStatus.DRIVER_ASSIGNED,
  BookingStatus.DRIVER_EN_ROUTE,
  BookingStatus.ARRIVED,
  BookingStatus.IN_PROGRESS,
  BookingStatus.ADMIN_INTERVENTION,
];

const UNAVAILABLE_VEHICLE_STATUSES = new Set<VehicleStatus>([
  VehicleStatus.MAINTENANCE,
  VehicleStatus.INACTIVE,
  VehicleStatus.IN_USE,
]);

function serializeAssignment(row: {
  id: bigint;
  vehicleId: string;
  driverId: string;
  assignedAt: Date;
  unassignedAt: Date | null;
  reason: string | null;
}): SerializedAssignment {
  return {
    id: row.id.toString(),
    vehicleId: row.vehicleId,
    driverId: row.driverId,
    assignedAt: row.assignedAt,
    unassignedAt: row.unassignedAt,
    reason: row.reason,
  };
}

// Keep vehicle-first lock ordering aligned with the trip lifecycle to prevent deadlocks.
async function lockVehicleAndDriver(
  tx: Prisma.TransactionClient,
  vehicleId: string,
  driverId: string
): Promise<void> {
  await tx.$queryRawUnsafe('SELECT id FROM vehicles WHERE id = $1 FOR UPDATE', vehicleId);
  await tx.$queryRawUnsafe('SELECT id FROM drivers WHERE id = $1 FOR UPDATE', driverId);
}

async function assertNoActiveTrip(
  tx: Prisma.TransactionClient,
  driverId: string,
  vehicleId: string,
  message: string
): Promise<void> {
  const activeTrip = await tx.trip.findFirst({
    where: { status: 'ACTIVE', OR: [{ driverId }, { vehicleId }] },
  });
  if (activeTrip) {
    throw new ApiError(409, 'ACTIVE_TRIP', message);
  }
}

// Call only while holding the vehicle and driver locks, in that order.
export async function ensureVehicleAssignment(tx: Prisma.TransactionClient, driverId: string, vehicleId: string) {
  const exact = await tx.vehicleAssignment.findFirst({
    where: { driverId, vehicleId, unassignedAt: null },
  });
  if (exact) return exact;

  const now = new Date();
  // In a shared vehicle pool, close any prior active assignment for this driver or vehicle.
  await tx.vehicleAssignment.updateMany({
    where: {
      unassignedAt: null,
      OR: [{ driverId }, { vehicleId }],
    },
    data: { unassignedAt: now, reason: 'Reassigned from vehicle pool' },
  });

  return tx.vehicleAssignment.create({ data: { driverId, vehicleId, assignedAt: now } });
}

export async function assignVehicle(
  driverId: string,
  vehicleId: string,
  ctx?: AssignmentContext
): Promise<SerializedAssignment> {
  try {
    const result = await prisma.$transaction(async (tx) => {
      await lockVehicleAndDriver(tx, vehicleId, driverId);

      const vehicle = await tx.vehicle.findUnique({ where: { id: vehicleId } });
      const driver = await tx.driver.findUnique({ where: { id: driverId }, include: { user: true } });

      if (!vehicle) {
        throw new ApiError(404, 'VEHICLE_NOT_FOUND', 'Vehicle not found');
      }
      if (!driver) {
        throw new ApiError(404, 'DRIVER_NOT_FOUND', 'Driver not found');
      }
      if (UNAVAILABLE_VEHICLE_STATUSES.has(vehicle.status)) {
        throw new ApiError(
          409,
          'VEHICLE_UNAVAILABLE',
          `Vehicle cannot be assigned in status ${vehicle.status}`
        );
      }
      if (!driver.user.isActive) {
        throw new ApiError(409, 'DRIVER_INACTIVE', 'Cannot assign a vehicle to an inactive driver');
      }
      if (driver.status === DriverStatus.ON_TRIP) {
        throw new ApiError(409, 'DRIVER_BUSY', 'Cannot change assignment during an active trip');
      }

      const activeVehicleAssignment = await tx.vehicleAssignment.findFirst({
        where: { vehicleId, unassignedAt: null },
      });
      const activeDriverAssignment = await tx.vehicleAssignment.findFirst({
        where: { driverId, unassignedAt: null },
      });

      if (activeVehicleAssignment || vehicle.currentDriverId) {
        throw new ApiError(409, 'VEHICLE_ALREADY_ASSIGNED', 'Vehicle already has an active assignment');
      }
      if (activeDriverAssignment || driver.currentVehicleId) {
        throw new ApiError(409, 'DRIVER_ALREADY_ASSIGNED', 'Driver already has an active assignment');
      }

      await assertNoActiveTrip(tx, driverId, vehicleId, 'Cannot change assignment during an active trip');

      const activeSession = await tx.driverSession.findFirst({
        where: { status: 'ACTIVE', OR: [{ driverId }, { vehicleId }] },
      });
      if (activeSession) {
        throw new ApiError(409, 'ACTIVE_SESSION', 'End the online session before changing assignment');
      }

      const booking = await tx.booking.findFirst({
        where: {
          OR: [{ driverId }, { vehicleId }],
          NOT: { AND: [{ driverId }, { vehicleId }] },
          status: { in: ACTIVE_BOOKING_STATUSES },
        },
      });
      if (booking) {
        throw new ApiError(409, 'ACTIVE_BOOKING', 'Resolve assigned bookings before changing assignment');
      }

      const assignment = await tx.vehicleAssignment.create({
        data: {
          vehicleId,
          driverId,
          assignedAt: new Date(),
        },
      });

      await tx.vehicle.update({
        where: { id: vehicleId },
        data: {
          status: VehicleStatus.RESERVED,
          currentDriverId: driverId,
        },
      });

      await tx.driver.update({
        where: { id: driverId },
        data: {
          status: DriverStatus.AVAILABLE,
          currentVehicleId: vehicleId,
        },
      });

      return assignment;
    }, TX_OPTIONS);

    await logAuditEvent({
      actorUserId: ctx?.actorUserId,
      action: 'ASSIGN_VEHICLE',
      entityType: 'VehicleAssignment',
      entityId: result.id.toString(),
      newValue: {
        vehicleId,
        driverId,
        assignedAt: result.assignedAt.toISOString(),
      },
      ip: ctx?.ip,
      userAgent: ctx?.userAgent,
    });

    await Promise.all([
      invalidateCachePrefix('vehicles'),
      invalidateCachePrefix('drivers'),
    ]);

    return serializeAssignment(result);
  } catch (err: unknown) {
    if (
      err instanceof Prisma.PrismaClientKnownRequestError &&
      err.code === 'P2002'
    ) {
      throw new ApiError(
        409,
        'ASSIGNMENT_CONFLICT',
        'Assignment conflict: vehicle or driver is already actively assigned'
      );
    }
    throw err;
  }
}

export async function unassignVehicle(
  driverId: string,
  reason?: string,
  ctx?: AssignmentContext
): Promise<SerializedAssignment> {
  const driver = await prisma.driver.findUnique({
    where: { id: driverId },
  });
  if (!driver) {
    throw new ApiError(404, 'DRIVER_NOT_FOUND', 'Driver not found');
  }

  const activeAssignment = await prisma.vehicleAssignment.findFirst({
    where: {
      driverId,
      unassignedAt: null,
    },
  });

  const vehicleId = activeAssignment?.vehicleId ?? driver.currentVehicleId;
  if (!vehicleId) {
    throw new ApiError(404, 'NO_ACTIVE_ASSIGNMENT', 'Driver has no active vehicle assignment');
  }

  const result = await prisma.$transaction(async (tx) => {
    await lockVehicleAndDriver(tx, vehicleId, driverId);

    const currentAssignment = activeAssignment
      ? await tx.vehicleAssignment.findUnique({ where: { id: activeAssignment.id } })
      : await tx.vehicleAssignment.findFirst({ where: { unassignedAt: null, OR: [{ driverId }, { vehicleId }] } });

    const assignmentClosed = Boolean(activeAssignment && (!currentAssignment || currentAssignment.unassignedAt));
    const assignmentChanged = Boolean(
      currentAssignment && (currentAssignment.driverId !== driverId || currentAssignment.vehicleId !== vehicleId)
    );
    if (assignmentClosed || assignmentChanged) {
      throw new ApiError(409, 'ASSIGNMENT_CONFLICT', 'Assignment has already been closed');
    }

    await assertNoActiveTrip(tx, driverId, vehicleId, 'Cannot unassign a vehicle during an active trip');

    const booking = await tx.booking.findFirst({
      where: {
        OR: [{ driverId }, { vehicleId }],
        status: { in: ACTIVE_BOOKING_STATUSES },
      },
    });
    if (booking) {
      throw new ApiError(409, 'ACTIVE_BOOKING', 'Resolve assigned bookings before unassigning the vehicle');
    }

    const currentDriver = await tx.driver.findUnique({ where: { id: driverId } });
    const vehicle = await tx.vehicle.findUnique({ where: { id: vehicleId } });
    if (currentDriver?.status === DriverStatus.ON_TRIP || vehicle?.status === VehicleStatus.IN_USE) {
      throw new ApiError(409, 'ACTIVE_TRIP', 'Cannot unassign a vehicle currently in use');
    }
    if (currentDriver?.currentVehicleId !== vehicleId || vehicle?.currentDriverId !== driverId) {
      throw new ApiError(409, 'ASSIGNMENT_CONFLICT', 'Assignment no longer matches the current driver and vehicle');
    }

    const releasedAt = new Date();
    const closed = currentAssignment
      ? await tx.vehicleAssignment.update({
          where: { id: currentAssignment.id },
          data: { unassignedAt: releasedAt, reason: reason ?? null },
        })
      : await tx.vehicleAssignment.create({
          // The old start time is unknown; this zero-duration row records reconciliation,
          // not a fabricated historical assignment interval.
          data: {
            driverId,
            vehicleId,
            assignedAt: releasedAt,
            unassignedAt: releasedAt,
            reason: reason ?? 'Reconciled legacy assignment mirrors',
          },
        });

    const newVehicleStatus =
      vehicle.status === VehicleStatus.RESERVED
        ? VehicleStatus.AVAILABLE
        : vehicle.status;

    await tx.driverSession.updateMany({
      where: { driverId, status: 'ACTIVE' },
      data: { status: 'ENDED', endedAt: releasedAt },
    });
    await tx.vehicleLocation.updateMany({
      where: { OR: [{ driverId }, { vehicleId }] },
      data: { movement: 'OFFLINE' },
    });

    await tx.vehicle.update({
      where: { id: vehicleId },
      data: {
        currentDriverId: null,
        status: newVehicleStatus,
      },
    });

    await tx.driver.update({
      where: { id: driverId },
      data: {
        currentVehicleId: null,
        status: DriverStatus.OFFLINE,
      },
    });

    return closed;
  }, TX_OPTIONS);

  await logAuditEvent({
    actorUserId: ctx?.actorUserId,
    action: 'UNASSIGN_VEHICLE',
    entityType: 'VehicleAssignment',
    entityId: result.id.toString(),
    oldValue: {
      vehicleId: result.vehicleId,
      driverId,
    },
    newValue: {
      unassignedAt: result.unassignedAt?.toISOString(),
      reason: result.reason,
    },
    ip: ctx?.ip,
    userAgent: ctx?.userAgent,
  });

  await Promise.all([
    invalidateCachePrefix('vehicles'),
    invalidateCachePrefix('drivers'),
  ]);

  return serializeAssignment(result);
}
