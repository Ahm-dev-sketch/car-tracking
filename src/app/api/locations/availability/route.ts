import { NextRequest, NextResponse } from 'next/server';
import { DriverStatus, VehicleStatus } from '@prisma/client';
import { withErrorHandling, ApiError } from '@/lib/errors';
import { getSessionUser } from '@/lib/auth-guard';
import { prisma } from '@/lib/prisma';
import { NON_WORKING_ATTENDANCE_STATUSES } from '@/server/attendance/service';
import { formatWibDateKey, wibDateKeyToUtcDateColumn } from '@/lib/jakarta-time';

export const dynamic = 'force-dynamic';

export const GET = withErrorHandling(async (req: NextRequest) => {
  await getSessionUser();

  const locationId = new URL(req.url).searchParams.get('locationId')?.trim();
  if (!locationId) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'locationId query parameter is required');
  }

  const [availableVehiclesCount, totalVehiclesCount, onlineDriversCount] = await Promise.all([
    prisma.vehicle.count({
      where: {
        status: VehicleStatus.AVAILABLE,
        OR: [{ currentLocationId: locationId }, { homeLocationId: locationId }],
      },
    }),
    prisma.vehicle.count({
      where: {
        status: { not: VehicleStatus.INACTIVE },
        OR: [{ currentLocationId: locationId }, { homeLocationId: locationId }],
      },
    }),
    prisma.driver.count({
      where: {
        status: DriverStatus.AVAILABLE,
        user: { isActive: true },
        attendances: {
          none: {
            date: wibDateKeyToUtcDateColumn(formatWibDateKey(new Date())),
            status: { in: Array.from(NON_WORKING_ATTENDANCE_STATUSES) },
          },
        },
        OR: [
          { homeLocationId: locationId },
          {
            currentVehicle: {
              is: {
                OR: [{ currentLocationId: locationId }, { homeLocationId: locationId }],
              },
            },
          },
        ],
      },
    }),
  ]);

  return NextResponse.json({
    success: true,
    data: {
      locationId,
      availableVehiclesCount,
      totalVehiclesCount,
      onlineDriversCount,
    },
  });
});
