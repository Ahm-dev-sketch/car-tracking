import { NextRequest, NextResponse } from 'next/server';
import { withErrorHandling } from '@/lib/errors';
import { withRateLimit, RATE_LIMIT_CONFIG } from '@/lib/rate-limit';
import { getSessionUser, requireRole } from '@/lib/auth-guard';
import { getClientContext } from '@/lib/request-context';
import { driverSelfStatusSchema } from '@/lib/validation';
import { getOwnDriverDutyStatus, updateOwnDriverStatus } from '@/server/drivers/service';

export const dynamic = 'force-dynamic';

export const GET = withErrorHandling(async () => {
  const user = await getSessionUser();
  requireRole(user, 'DRIVER');

  const data = await getOwnDriverDutyStatus(user.id);
  return NextResponse.json({ success: true, data });
});

async function handleStatusUpdate(req: NextRequest): Promise<Response> {
  const user = await getSessionUser();
  requireRole(user, 'DRIVER');

  const body = await req.json();
  const validated = driverSelfStatusSchema.parse(body);
  const ctx = getClientContext(req, user.id);

  const data = await updateOwnDriverStatus(user.id, validated, ctx);
  return NextResponse.json({ success: true, data });
}

export const POST = withRateLimit(
  withErrorHandling(handleStatusUpdate),
  RATE_LIMIT_CONFIG.DRIVER_STATUS
);
export const PATCH = withRateLimit(
  withErrorHandling(handleStatusUpdate),
  RATE_LIMIT_CONFIG.DRIVER_STATUS
);
