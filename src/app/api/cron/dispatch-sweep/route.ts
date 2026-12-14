import { NextRequest, NextResponse } from 'next/server';
import { timingSafeEqual } from 'node:crypto';
import { withErrorHandling } from '@/lib/errors';
import { dispatchSweep } from '@/server/dispatch/service';
import { markStale } from '@/server/tracking/service';

export const dynamic = 'force-dynamic';

function verifyCronSecret(authHeader: string | null, secret: string | undefined): boolean {
  if (!authHeader || !secret) return false;
  const expected = `Bearer ${secret}`;
  const a = Buffer.from(authHeader);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * Scheduled maintenance endpoint for Vercel Cron or external scheduler.
 * Advances expired dispatch offers / stuck bookings and marks stale GPS positions.
 */
export const GET = withErrorHandling(async (req: NextRequest) => {
  const secret = process.env.CRON_SECRET?.trim();
  if (!secret) {
    return NextResponse.json(
      { error: { code: 'CRON_NOT_CONFIGURED', message: 'CRON_SECRET is not configured' } },
      { status: 503 }
    );
  }

  if (!verifyCronSecret(req.headers.get('authorization'), secret)) {
    return NextResponse.json(
      { error: { code: 'UNAUTHORIZED', message: 'Invalid cron authorization token' } },
      { status: 401 }
    );
  }

  const [sweepResult, staleMarked] = await Promise.all([
    dispatchSweep(),
    markStale(),
  ]);

  return NextResponse.json({
    ok: true,
    sweptAt: sweepResult.sweptAt,
    staleMarked,
  });
});
