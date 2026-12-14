import { NextRequest, NextResponse } from 'next/server';
import { withErrorHandling } from '@/lib/errors';
import { getSessionUser } from '@/lib/auth-guard';
import { getClientContext } from '@/lib/request-context';
import { withRateLimit, RATE_LIMIT_CONFIG } from '@/lib/rate-limit';
import { extractIdempotencyKey, executeWithIdempotency } from '@/lib/idempotency';
import { updateBookingStatusSchema } from '@/lib/validation';
import { transitionBooking } from '@/server/bookings/service';
import { BookingStatus } from '@prisma/client';

export const PATCH = withRateLimit(
  withErrorHandling(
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

      const body = await req.json();
      const validated = updateBookingStatusSchema.parse(body);
      const idempotencyKey = extractIdempotencyKey(req);

      const outcome = await executeWithIdempotency({
        key: idempotencyKey,
        scope: 'BOOKING_STATUS_UPDATE',
        userId: user.id,
        payload: { bookingId: id, status: validated.status },
        execute: async () => {
          const ctx = getClientContext(req, user.id);
          const updated = await transitionBooking(
            id,
            validated.status as BookingStatus,
            user,
            ctx
          );
          return { status: 200, body: { data: updated } };
        },
      });

      return NextResponse.json(outcome.body, {
        status: outcome.status,
        headers: outcome.replayed ? { 'X-Idempotent-Replay': 'true' } : undefined,
      });
    }
  ),
  RATE_LIMIT_CONFIG.TRIP_MUTATION
);
