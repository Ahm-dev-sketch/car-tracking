import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { withErrorHandling } from '@/lib/errors';
import { withRateLimit, RATE_LIMIT_CONFIG } from '@/lib/rate-limit';
import { getSessionUser } from '@/lib/auth-guard';
import { getClientContext } from '@/lib/request-context';
import { updateBookingWaitStatus } from '@/server/bookings/wait-status';

export const dynamic = 'force-dynamic';

const waitStatusSchema = z.object({
  action: z.enum(['ASK', 'WILL_WAIT', 'DECLINE']),
  message: z.string().trim().max(1000).optional(),
});

export const POST = withRateLimit(
  withErrorHandling(
    async (req: NextRequest, context: { params: Promise<{ id: string }> }) => {
      const user = await getSessionUser();
      const { id } = await context.params;
      const body = await req.json();
      const validated = waitStatusSchema.parse(body);
      const ctx = getClientContext(req, user.id);

      const result = await updateBookingWaitStatus(
        id,
        user,
        validated.action,
        validated.message,
        ctx
      );

      return NextResponse.json({
        data: result.updatedBooking,
        chatMessage: result.chatMessage,
      });
    }
  ),
  RATE_LIMIT_CONFIG.BOOKING_CREATE
);
