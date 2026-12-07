import { NextRequest, NextResponse } from 'next/server';
import { withErrorHandling } from '@/lib/errors';
import { getSessionUser, requireRole } from '@/lib/auth-guard';
import { getFleetUtilizationAnalytics } from '@/server/vehicles/utilization';

export const dynamic = 'force-dynamic';

export const GET = withErrorHandling(async (req: NextRequest) => {
  const user = await getSessionUser();
  requireRole(user, 'ADMIN');

  const { searchParams } = new URL(req.url);
  const result = await getFleetUtilizationAnalytics({
    preset: searchParams.get('preset'),
    startDate: searchParams.get('startDate'),
    endDate: searchParams.get('endDate'),
    locationId: searchParams.get('locationId'),
  });

  return NextResponse.json({ data: result });
});
