import { BookingStatus, OfferStatus, TripStatus, VehicleStatus, WaitStatus } from '@prisma/client';
import { prisma } from '@/lib/prisma';
import { ApiError } from '@/lib/errors';
import { AuthenticatedUser } from '@/lib/auth-guard';
import { logAuditEvent } from '@/server/audit';
import { notify, notifyAdmins } from '@/server/notifications/service';
import { publishEvent } from '@/server/realtime/hub';
import { broadcastRealtimeEvent } from '@/server/realtime/supabase-broadcast';

export type WaitStatusAction = 'ASK' | 'WILL_WAIT' | 'DECLINE';

export interface WaitStatusMutationContext {
  actorUserId?: string | null;
  ip?: string | null;
  userAgent?: string | null;
}

const TERMINAL_BOOKING_STATUSES = new Set<BookingStatus>([
  BookingStatus.COMPLETED,
  BookingStatus.CANCELLED,
  BookingStatus.REJECTED,
]);

export async function updateBookingWaitStatus(
  bookingId: string,
  actor: AuthenticatedUser,
  action: WaitStatusAction,
  customMessage?: string,
  ctx?: WaitStatusMutationContext
) {
  const existing = await prisma.booking.findUnique({
    where: { id: bookingId },
    include: {
      user: { select: { id: true, name: true, email: true, phone: true, department: true } },
    },
  });

  if (!existing) {
    throw new ApiError(404, 'NOT_FOUND', 'Booking not found');
  }

  if (action === 'ASK' && actor.role !== 'ADMIN') {
    throw new ApiError(403, 'FORBIDDEN', 'Hanya Admin yang dapat mengirim konfirmasi kesediaan menunggu');
  }

  if ((action === 'WILL_WAIT' || action === 'DECLINE') && existing.userId !== actor.id && actor.role !== 'ADMIN') {
    throw new ApiError(403, 'FORBIDDEN', 'Hanya pemesan / PIC terkait yang dapat merespons konfirmasi ini');
  }

  if (TERMINAL_BOOKING_STATUSES.has(existing.status)) {
    throw new ApiError(409, 'INVALID_STATUS', `Pesanan sudah berstatus ${existing.status}`);
  }

  if (action === 'DECLINE' && existing.status === BookingStatus.IN_PROGRESS) {
    throw new ApiError(409, 'ACTIVE_TRIP_EXISTS', 'Tidak dapat membatalkan pesanan yang perjalanannya sedang berlangsung');
  }

  const defaultMessage =
    action === 'ASK'
      ? `Halo, armada saat ini sedang padat/antre untuk pesanan ${existing.bookingNumber}. Apakah Anda bersedia menunggu ketersediaan unit berikutnya, atau ingin membatalkan pesanan ini?`
      : action === 'WILL_WAIT'
      ? `Konfirmasi PIC (${actor.name || 'Pemesan'}): Saya BERSEDIA MENUNGGU ketersediaan unit untuk pesanan ${existing.bookingNumber}.`
      : `Konfirmasi PIC (${actor.name || 'Pemesan'}): Saya TIDAK BERSEDIA MENUNGGU — pesanan ${existing.bookingNumber} dibatalkan otomatis.`;

  const chatText = customMessage?.trim() || defaultMessage;
  const nextWaitStatus =
    action === 'ASK'
      ? WaitStatus.ASKED
      : action === 'WILL_WAIT'
      ? WaitStatus.WILL_WAIT
      : WaitStatus.DECLINED;

  const result = await prisma.$transaction(
    async (tx) => {
      let lockedStatus: BookingStatus = existing.status;
      let lockedVehicleId: string | null = existing.vehicleId;
      let lockedDriverId: string | null = existing.driverId;

      if (typeof tx.$queryRawUnsafe === 'function') {
        const lockedRows = await tx.$queryRawUnsafe<
          Array<{
            id: string;
            status?: BookingStatus;
            vehicle_id?: string | null;
            driver_id?: string | null;
          }>
        >(
          'SELECT id, status, vehicle_id, driver_id FROM bookings WHERE id = $1 FOR UPDATE',
          bookingId
        );
        if (Array.isArray(lockedRows) && lockedRows[0]) {
          if (lockedRows[0].status !== undefined) lockedStatus = lockedRows[0].status;
          if (lockedRows[0].vehicle_id !== undefined) lockedVehicleId = lockedRows[0].vehicle_id;
          if (lockedRows[0].driver_id !== undefined) lockedDriverId = lockedRows[0].driver_id;
        }
      }

      if (TERMINAL_BOOKING_STATUSES.has(lockedStatus)) {
        throw new ApiError(409, 'INVALID_STATUS', `Pesanan sudah berstatus ${lockedStatus}`);
      }
      if (action === 'DECLINE' && lockedStatus === BookingStatus.IN_PROGRESS) {
        throw new ApiError(
          409,
          'ACTIVE_TRIP_EXISTS',
          'Tidak dapat membatalkan pesanan yang perjalanannya sedang berlangsung'
        );
      }

      if (action === 'DECLINE') {
        const activeTrip = await tx.trip.findFirst({
          where: { bookingId, status: TripStatus.ACTIVE },
          select: { id: true },
        });
        if (activeTrip) {
          throw new ApiError(409, 'ACTIVE_TRIP_EXISTS', 'Hentikan perjalanan aktif sebelum membatalkan pesanan');
        }

        if (lockedVehicleId) {
          if (typeof tx.$queryRawUnsafe === 'function') {
            await tx.$queryRawUnsafe('SELECT id FROM vehicles WHERE id = $1 FOR UPDATE', lockedVehicleId);
          }
          const vehicle = await tx.vehicle.findUnique({ where: { id: lockedVehicleId } });
          const standingAssignment = await tx.vehicleAssignment.findFirst({
            where: { vehicleId: lockedVehicleId, unassignedAt: null },
          });
          const committedBooking = await tx.booking.findFirst({
            where: {
              vehicleId: lockedVehicleId,
              id: { not: bookingId },
              status: {
                in: [
                  BookingStatus.APPROVED,
                  BookingStatus.DRIVER_ASSIGNED,
                  BookingStatus.DRIVER_EN_ROUTE,
                  BookingStatus.ARRIVED,
                  BookingStatus.IN_PROGRESS,
                ],
              },
            },
          });
          const vehicleTrip = await tx.trip.findFirst({
            where: { vehicleId: lockedVehicleId, status: TripStatus.ACTIVE },
          });

          if (
            vehicle &&
            vehicle.status === VehicleStatus.RESERVED &&
            (!vehicle.currentDriverId || vehicle.currentDriverId === lockedDriverId) &&
            !standingAssignment &&
            !committedBooking &&
            !vehicleTrip
          ) {
            await tx.vehicle.updateMany({
              where: { id: lockedVehicleId, status: VehicleStatus.RESERVED },
              data: { status: VehicleStatus.AVAILABLE },
            });
          }
        }

        await tx.bookingOffer.updateMany({
          where: { bookingId, status: OfferStatus.SENT },
          data: { status: OfferStatus.CANCELLED, respondedAt: new Date() },
        });
      }

      const updatedBooking = await tx.booking.update({
        where: { id: bookingId },
        data: {
          waitStatus: nextWaitStatus,
          ...(action === 'DECLINE'
            ? {
                status: BookingStatus.CANCELLED,
                cancelledReason: 'Pemesan tidak bersedia menunggu ketersediaan unit',
              }
            : {}),
        },
        include: {
          user: { select: { id: true, name: true, email: true, phone: true, department: true } },
          vehicle: true,
          driver: { include: { user: { select: { id: true, name: true, phone: true } } } },
          operationalLocation: { select: { id: true, name: true, code: true } },
        },
      });

      const chatMessage = await tx.fleetChatMessage.create({
        data: {
          bookingId,
          tripId: null,
          senderId: actor.id,
          senderName: actor.name || (actor.role === 'ADMIN' ? 'Admin Dispatch' : 'PIC / Pemesan'),
          senderRole: actor.role,
          receiverId: action === 'ASK' ? existing.userId : null,
          scope: 'ADMIN_USER',
          message: chatText,
          isRead: false,
        },
      });

      return { updatedBooking, chatMessage };
    },
    { maxWait: 15000, timeout: 20000 }
  );

  await logAuditEvent({
    actorUserId: ctx?.actorUserId ?? actor.id,
    action: `booking.wait_status_${action.toLowerCase()}`,
    entityType: 'Booking',
    entityId: bookingId,
    oldValue: { waitStatus: existing.waitStatus, status: existing.status },
    newValue: {
      waitStatus: result.updatedBooking.waitStatus,
      status: result.updatedBooking.status,
    },
    ip: ctx?.ip,
    userAgent: ctx?.userAgent,
  });

  if (action === 'ASK') {
    await notify(existing.userId, {
      type: 'BOOKING_WAIT_CONFIRMATION',
      title: 'Konfirmasi Kesediaan Menunggu',
      body: `Admin menanyakan kesediaan menunggu untuk pesanan ${existing.bookingNumber}.`,
      data: { bookingId, waitStatus: result.updatedBooking.waitStatus },
    });
  } else if (action === 'WILL_WAIT') {
    await notifyAdmins({
      type: 'BOOKING_WAIT_CONFIRMED',
      title: 'Pemesan Bersedia Menunggu',
      body: `${existing.user.name} bersedia menunggu untuk pesanan ${existing.bookingNumber}.`,
      data: { bookingId, waitStatus: result.updatedBooking.waitStatus },
    });
  } else {
    await notifyAdmins({
      type: 'BOOKING_CANCELLED',
      title: 'Pesanan Dibatalkan Pemesan (Tidak Menunggu)',
      body: `${existing.user.name} memilih tidak menunggu sehingga pesanan ${existing.bookingNumber} dibatalkan otomatis.`,
      data: { bookingId, waitStatus: result.updatedBooking.waitStatus },
    });
  }

  const chatChannel = `chat:booking-${bookingId}:ADMIN_USER`;
  await broadcastRealtimeEvent(chatChannel, 'new-message', result.chatMessage);
  await broadcastRealtimeEvent(chatChannel, 'wait-status-updated', {
    bookingId,
    waitStatus: result.updatedBooking.waitStatus,
    status: result.updatedBooking.status,
  });
  await broadcastRealtimeEvent('fleet-bookings:updates', 'booking-wait-status', {
    bookingId,
    waitStatus: result.updatedBooking.waitStatus,
    status: result.updatedBooking.status,
  });
  await publishEvent({
    type: 'booking:update',
    data: {
      bookingId,
      status: result.updatedBooking.status,
      waitStatus: result.updatedBooking.waitStatus,
      userId: existing.userId,
    },
  });

  return result;
}
