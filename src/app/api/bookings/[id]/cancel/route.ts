import { NextRequest, NextResponse } from 'next/server';
import { withErrorHandling, ApiError } from '@/lib/errors';
import { getSessionUser } from '@/lib/auth-guard';
import { getClientContext } from '@/lib/request-context';
import { cancelBookingSchema } from '@/lib/validation';
import { transitionBooking } from '@/server/bookings/service';
import { prisma } from '@/lib/prisma';
import { BookingStatus } from '@prisma/client';

export const POST = withErrorHandling(
  async (req: NextRequest, context: { params: Promise<{ id: string }> }) => {
    const user = await getSessionUser();

    const params = await context?.params;
    const id = params?.id;
    if (!id) {
      return NextResponse.json(
        { error: { code: 'INVALID_ID', message: 'Missing booking id' } },
        { status: 400 }
      );
    }

    const booking = await prisma.booking.findUnique({
      where: { id },
      select: { id: true, status: true, userId: true },
    });
    if (!booking) {
      throw new ApiError(404, 'NOT_FOUND', 'Booking not found');
    }

    if (booking.userId !== undefined && user.role !== 'ADMIN' && booking.userId !== user.id) {
      throw new ApiError(403, 'FORBIDDEN', 'You do not have permission to cancel this booking');
    }

    const nonCancellable: BookingStatus[] = [
      BookingStatus.DRIVER_EN_ROUTE,
      BookingStatus.ARRIVED,
      BookingStatus.IN_PROGRESS,
      BookingStatus.PENDING_COMPLETION,
      BookingStatus.COMPLETED,
      BookingStatus.CANCELLED,
      BookingStatus.REJECTED,
    ];

    if (nonCancellable.includes(booking.status)) {
      throw new ApiError(
        400,
        'CANNOT_CANCEL',
        'Booking tidak dapat dibatalkan karena driver sudah dalam perjalanan atau booking sedang/telah selesai'
      );
    }

    const rawBody = await req.json().catch(() => ({}));
    const validated = cancelBookingSchema.parse(rawBody ?? {});
    const reason = validated.reason;

    const ctx = getClientContext(req, user.id);
    const updated = await transitionBooking(
      id,
      BookingStatus.CANCELLED,
      user,
      ctx,
      { reason }
    );

    return NextResponse.json({ data: updated });
  }
);
