import { NextRequest, NextResponse } from 'next/server';
import { withErrorHandling, ApiError } from '@/lib/errors';
import { getSessionUser } from '@/lib/auth-guard';
import { withRateLimit, RATE_LIMIT_CONFIG } from '@/lib/rate-limit';
import { getClientContext } from '@/lib/request-context';
import { extractIdempotencyKey, executeWithIdempotency } from '@/lib/idempotency';
import { createBookingSchema, bookingQuerySchema } from '@/lib/validation';
import { createBooking, listBookings } from '@/server/bookings/service';
import { dispatchSweep } from '@/server/dispatch/service';
import { logger } from '@/lib/logger';
import { BookingStatus } from '@prisma/client';

export const dynamic = 'force-dynamic';

export const GET = withErrorHandling(async (req: NextRequest) => {
  const { searchParams } = new URL(req.url);
  const query = bookingQuerySchema.parse({
    page: searchParams.get('page') ?? undefined,
    limit: searchParams.get('limit') ?? undefined,
    status: searchParams.get('status') ?? undefined,
    statuses: searchParams.get('statuses') ?? undefined,
    active: searchParams.get('active') ?? undefined,
    vehicleId: searchParams.get('vehicle_id') ?? searchParams.get('vehicleId') ?? undefined,
    locationId: searchParams.get('location_id') ?? searchParams.get('locationId') ?? undefined,
    startDate: searchParams.get('start_date') ?? searchParams.get('startDate') ?? undefined,
    endDate: searchParams.get('end_date') ?? searchParams.get('endDate') ?? undefined,
  });

  let user = null;
  try {
    user = await getSessionUser();
  } catch (authErr: unknown) {
    if (authErr instanceof ApiError && authErr.status < 500) throw authErr;
    console.error('[Bookings API] auth lookup:', authErr);
    return NextResponse.json({
      data: [],
      pagination: {
        page: query.page ?? 1,
        limit: query.limit ?? 10,
        total: 0,
        totalPages: 1,
      },
    });
  }

  // Lazy sweep on read: throttled cooldown + quick check before running full dispatch sweep
  try {
    await dispatchSweep({ throttled: true });
  } catch (err: unknown) {
    console.error('[Bookings API] lazy dispatch sweep:', err);
    logger.warn({
      msg: 'Lazy dispatch sweep failed in bookings read',
      error: err instanceof Error ? err.message : String(err),
    });
  }

  const isDriverWorkflow = searchParams.get('workflow') === 'driver';
  try {
    const result = await listBookings(user, { ...query, driverWorkflow: isDriverWorkflow });
    return NextResponse.json(result);
  } catch (err: unknown) {
    if (err instanceof ApiError && err.status < 500) throw err;
    console.error('[Bookings API] listBookings:', err);
    return NextResponse.json({
      data: [],
      pagination: {
        page: query.page ?? 1,
        limit: query.limit ?? 10,
        total: 0,
        totalPages: 1,
      },
    });
  }
});

export const POST = withRateLimit(
  withErrorHandling(async (req: NextRequest) => {
    const user = await getSessionUser();

    const body = await req.json();
    const validated = createBookingSchema.parse(body);

    const ctx = getClientContext(req, user.id);
    const idempotencyKey = extractIdempotencyKey(req);

    const outcome = await executeWithIdempotency({
      key: idempotencyKey,
      scope: 'BOOKING_CREATE',
      userId: user.id,
      payload: body,
      execute: async () => {
        const booking = await createBooking(
          user.id,
          {
            ...validated,
            status: BookingStatus.PENDING,
          },
          ctx
        );
        return { status: 201, body: { data: booking } };
      },
    });

    return NextResponse.json(outcome.body, {
      status: outcome.status,
      headers: outcome.replayed ? { 'X-Idempotent-Replay': 'true' } : undefined,
    });
  }),
  RATE_LIMIT_CONFIG.BOOKING_CREATE
);
