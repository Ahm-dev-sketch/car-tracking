import { NextRequest, NextResponse } from 'next/server';
import { withErrorHandling } from '@/lib/errors';
import { getSessionUser, requireRole } from '@/lib/auth-guard';
import { driverGpsSyncSchema } from '@/lib/validation';
import { syncDriverHubScopeFromGps } from '@/server/drivers/service';

export const dynamic = 'force-dynamic';

export const POST = withErrorHandling(async (req: NextRequest) => {
  const user = await getSessionUser();
  requireRole(user, 'DRIVER');

  const body = await req.json();
  const validated = driverGpsSyncSchema.parse(body);

  const data = await syncDriverHubScopeFromGps({
    userId: user.id,
    lat: validated.lat,
    lng: validated.lng,
    accuracyM: validated.accuracyM,
    updateVehicleTelemetry: true,
  });

  return NextResponse.json({ success: true, data });
});
