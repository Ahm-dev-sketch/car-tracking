import { prisma } from '@/lib/prisma';
import { ApiError } from '@/lib/errors';
import { TRACKING_CONFIG } from './config';
import { MovementStatus, TripStatus, BookingStatus, DriverSessionStatus, RelocationStatus } from '@prisma/client';
import { AuthenticatedUser } from '@/lib/auth-guard';
import { publishEvent } from '@/server/realtime/hub';
import { resolveHubWithinScope } from '@/lib/operational-locations';
import { invalidateCachePrefix, tryAcquireDistributedLock } from '@/lib/server-cache';
import { MAX_TRAIL_POINTS, normalizeTrailPoints, type TrailPoint } from '@/lib/tracking-trail';

export interface LocationPointInput {
  lat: number;
  lng: number;
  accuracyM: number;
  speedMps?: number | null;
  headingDeg?: number | null;
  recordedAt: Date;
}

export interface IngestResult {
  accepted: number;
  rejected: Array<{ index: number; reason: string }>;
}

export function haversineDistanceMeters(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number
): number {
  const R = 6371000; // meters
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLng = ((lng2 - lng1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLng / 2) *
      Math.sin(dLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

export function classifyMovement(
  prev: { lat: number; lng: number } | null,
  cur: { lat: number; lng: number; speedMps?: number | null }
): MovementStatus {
  if (cur.speedMps !== null && cur.speedMps !== undefined && cur.speedMps > 2) {
    return MovementStatus.MOVING;
  }
  if (prev) {
    const delta = haversineDistanceMeters(prev.lat, prev.lng, cur.lat, cur.lng);
    if (delta > 50) {
      return MovementStatus.MOVING;
    }
  }
  return MovementStatus.STOPPED;
}

export async function markStale(
  staleThresholdSec?: number
): Promise<number> {
  const now = Date.now();
  const tripCutoff = new Date(now - (staleThresholdSec ?? TRACKING_CONFIG.tripIntervalSec * TRACKING_CONFIG.maxStaleMultiplier) * 1000);
  const idleCutoff = new Date(now - (staleThresholdSec ?? TRACKING_CONFIG.idleIntervalSec * TRACKING_CONFIG.maxStaleMultiplier) * 1000);
  const updated = await prisma.vehicleLocation.updateMany({
    where: {
      movement: { notIn: [MovementStatus.OFFLINE, MovementStatus.GPS_LOST] },
      OR: [
        { trip: { is: { status: TripStatus.ACTIVE } }, receivedAt: { lt: tripCutoff } },
        { trip: { is: null }, receivedAt: { lt: idleCutoff } },
        { trip: { is: { status: { not: TripStatus.ACTIVE } } }, receivedAt: { lt: idleCutoff } },
      ],
    },
    data: {
      movement: MovementStatus.GPS_LOST,
    },
  });
  return updated.count;
}

const TRACKING_STALE_LOCK_KEY = 'tracking:stale:lock';
const TRACKING_STALE_COOLDOWN_MS = 15_000;

async function markStaleIfDue(): Promise<number> {
  if (process.env.VITEST === 'true') {
    return markStale();
  }
  const acquired = await tryAcquireDistributedLock(TRACKING_STALE_LOCK_KEY, TRACKING_STALE_COOLDOWN_MS);
  if (!acquired) return 0;
  return markStale();
}

export async function ingestLocations(
  driverId: string,
  rawPoints: LocationPointInput[]
): Promise<IngestResult> {
  const activeTrip = await prisma.trip.findFirst({
    where: { driverId, status: TripStatus.ACTIVE },
    include: {
      driver: { include: { user: true } },
      vehicle: true,
      booking: true,
    },
  });

  const activeSession = await prisma.driverSession.findFirst({
    where: { driverId, status: DriverSessionStatus.ACTIVE },
    include: {
      driver: { include: { user: true } },
      vehicle: true,
    },
  });

  if (!activeTrip && !activeSession) {
    throw new ApiError(
      403,
      'TRACKING_SESSION_REQUIRED',
      'No active tracking session / trip found for driver'
    );
  }

  const isTrip = Boolean(activeTrip);
  const targetVehicleId =
    activeTrip?.vehicleId ??
    activeSession?.vehicleId ??
    activeSession?.driver.currentVehicleId;

  if (!targetVehicleId) {
    throw new ApiError(
      400,
      'VEHICLE_REQUIRED_FOR_TRACKING',
      'No vehicle associated with active session or driver'
    );
  }

  const now = Date.now();
  const maxFutureSkewMs = TRACKING_CONFIG.maxFutureSkewSec * 1000;
  const intervalSec = isTrip
    ? TRACKING_CONFIG.tripIntervalSec
    : TRACKING_CONFIG.idleIntervalSec;
  const maxStaleMs =
    intervalSec * TRACKING_CONFIG.maxStaleMultiplier * 1000;
  const accuracyCap = isTrip
    ? TRACKING_CONFIG.accuracyCapTripM
    : TRACKING_CONFIG.accuracyCapIdleM;

  const accepted: LocationPointInput[] = [];
  const rejected: Array<{ index: number; reason: string }> = [];

  for (let i = 0; i < rawPoints.length; i++) {
    const p = rawPoints[i];

    if (!Number.isFinite(p.lat) || !Number.isFinite(p.lng) || p.lat < -90 || p.lat > 90 || p.lng < -180 || p.lng > 180) {
      rejected.push({ index: i, reason: 'Invalid latitude or longitude coordinate' });
      continue;
    }

    if (!Number.isFinite(p.accuracyM) || p.accuracyM < 0 || p.accuracyM > 5000) {
      rejected.push({ index: i, reason: 'Accuracy out of range (0-5000m)' });
      continue;
    }

    if (p.accuracyM > accuracyCap) {
      rejected.push({
        index: i,
        reason: `Accuracy ${p.accuracyM}m exceeds trip cap ${accuracyCap}m`,
      });
      continue;
    }

    if (
      p.speedMps !== null &&
      p.speedMps !== undefined &&
      (!Number.isFinite(p.speedMps) || p.speedMps < 0 || p.speedMps > TRACKING_CONFIG.maxSpeedMps)
    ) {
      rejected.push({ index: i, reason: `Speed out of bounds (0-${TRACKING_CONFIG.maxSpeedMps} m/s)` });
      continue;
    }

    if (
      p.headingDeg !== null &&
      p.headingDeg !== undefined &&
      (!Number.isFinite(p.headingDeg) || p.headingDeg < 0 || p.headingDeg > 360)
    ) {
      rejected.push({ index: i, reason: 'Heading out of bounds (0-360 degrees)' });
      continue;
    }

    const recordedMs = p.recordedAt.getTime();
    if (!Number.isFinite(recordedMs)) {
      rejected.push({ index: i, reason: 'Invalid recorded timestamp' });
      continue;
    }
    if (recordedMs > now + maxFutureSkewMs) {
      rejected.push({ index: i, reason: 'Recorded timestamp is in the future' });
      continue;
    }

    if (recordedMs < now - maxStaleMs) {
      rejected.push({ index: i, reason: 'Recorded timestamp is stale' });
      continue;
    }

    accepted.push(p);
  }

  if (accepted.length > 0) {
    accepted.sort((a, b) => a.recordedAt.getTime() - b.recordedAt.getTime());

    // Validate the live session under locks before writing either history or snapshot.
    const latestPoint = accepted[accepted.length - 1];
    const movement = await prisma.$transaction(async (tx) => {
      // Serialize snapshot updates so delayed batches cannot rewind live telemetry.
      await tx.$queryRaw`SELECT id FROM vehicles WHERE id = ${targetVehicleId} FOR UPDATE`;
      await tx.$queryRaw`SELECT id FROM drivers WHERE id = ${driverId} FOR UPDATE`;
      // Session/trip shutdown uses the same driver lock. An in-flight upload must
      // never revive an OFFLINE snapshot or attach old points to a new journey.
      const currentTrip = await tx.trip.findFirst({ where: { driverId, status: TripStatus.ACTIVE } });
      const currentSession = currentTrip ? null : await tx.driverSession.findFirst({
        where: { driverId, status: DriverSessionStatus.ACTIVE },
        include: { driver: { select: { currentVehicleId: true } } },
      });
      const currentVehicleId = currentTrip?.vehicleId ?? currentSession?.vehicleId ?? currentSession?.driver.currentVehicleId;
      if ((!currentTrip && !currentSession) || currentTrip?.id !== activeTrip?.id || currentVehicleId !== targetVehicleId || (!currentTrip && currentSession?.id !== activeSession?.id)) {
        throw new ApiError(409, 'TRACKING_SESSION_CHANGED', 'Tracking session changed during upload. Refresh the driver dashboard.');
      }
      const batchReceivedAt = new Date();
      await tx.driverLocation.createMany({
        data: accepted.map((p) => ({
          driverId,
          vehicleId: targetVehicleId,
          tripId: activeTrip?.id ?? null,
          lat: p.lat,
          lng: p.lng,
          accuracyM: p.accuracyM,
          speedMps: p.speedMps ?? null,
          headingDeg: p.headingDeg ?? null,
          recordedAt: p.recordedAt,
          receivedAt: batchReceivedAt,
        })),
      });
      const prevLocation = await tx.vehicleLocation.findUnique({
        where: { vehicleId: targetVehicleId },
      });

      if (prevLocation && prevLocation.recordedAt >= latestPoint.recordedAt) {
        return null;
      }
      const movement = classifyMovement(
        prevLocation ? { lat: prevLocation.lat, lng: prevLocation.lng } : null,
        latestPoint
      );

      await tx.vehicleLocation.upsert({
        where: { vehicleId: targetVehicleId },
        create: {
          vehicleId: targetVehicleId,
          driverId,
          tripId: activeTrip?.id ?? null,
          lat: latestPoint.lat,
          lng: latestPoint.lng,
          accuracyM: latestPoint.accuracyM,
          speedMps: latestPoint.speedMps ?? null,
          headingDeg: latestPoint.headingDeg ?? null,
          recordedAt: latestPoint.recordedAt,
          receivedAt: new Date(),
          movement,
        },
        update: {
          driverId,
          tripId: activeTrip?.id ?? null,
          lat: latestPoint.lat,
          lng: latestPoint.lng,
          accuracyM: latestPoint.accuracyM,
          speedMps: latestPoint.speedMps ?? null,
          headingDeg: latestPoint.headingDeg ?? null,
          recordedAt: latestPoint.recordedAt,
          receivedAt: new Date(),
          movement,
        },
      });

      return movement;
    }, { maxWait: 15000, timeout: 20000 });

    if (movement !== null) {
      let tripOrigin = activeTrip?.booking?.pickupLocation ?? null;
      let tripDestination = activeTrip?.booking?.destination ?? null;
      if (!tripOrigin && !tripDestination) {
        const activeReloc = await prisma.vehicleRelocation?.findFirst?.({
          where: { vehicleId: targetVehicleId, status: RelocationStatus.IN_TRANSIT },
          include: {
            fromLocation: { select: { name: true, code: true } },
            toLocation: { select: { name: true, code: true } },
          },
        });
        if (activeReloc) {
          tripOrigin = `${activeReloc.fromLocation.name} (${activeReloc.fromLocation.code})`;
          tripDestination = `${activeReloc.toLocation.name} (${activeReloc.toLocation.code})`;
        }
      }

      await Promise.resolve(
        publishEvent({
          type: 'location:update',
          data: {
            vehicleId: targetVehicleId,
            lat: latestPoint.lat,
            lng: latestPoint.lng,
            accuracyM: latestPoint.accuracyM,
            speedMps: latestPoint.speedMps ?? null,
            headingDeg: latestPoint.headingDeg ?? null,
            recordedAt: latestPoint.recordedAt.toISOString(),
            receivedAt: new Date().toISOString(),
            movement,
            driverName: activeTrip?.driver?.user?.name ?? activeSession?.driver?.user?.name ?? null,
            driverPhone: activeTrip?.driver?.user?.phone ?? activeSession?.driver?.user?.phone ?? null,
            plateNumber: activeTrip?.vehicle?.plateNumber ?? activeSession?.vehicle?.plateNumber ?? null,
            tripOrigin,
            tripDestination,
          },
        })
      ).catch((err) => console.warn('[Publish Event Warning]:', err));
    }

    if (!isTrip && prisma.location?.findMany && prisma.driver?.findUnique && prisma.driver?.update) {
      try {
        const [activeLocs, driverRow] = await Promise.all([
          prisma.location.findMany({
            where: { isActive: true },
            select: { id: true, name: true, code: true, latitude: true, longitude: true, isActive: true },
          }),
          prisma.driver.findUnique({
            where: { id: driverId },
            select: { id: true, status: true, homeLocationId: true },
          }),
        ]);
        if (driverRow && driverRow.status !== 'ON_TRIP') {
          const scope = resolveHubWithinScope(latestPoint.lat, latestPoint.lng, activeLocs);
          if (scope.inScope && scope.hub && driverRow.homeLocationId !== scope.hub.id) {
            await prisma.driver.update({
              where: { id: driverId },
              data: { homeLocationId: scope.hub.id },
            });
            await invalidateCachePrefix('drivers');
          }
        }
      } catch (scopeErr) {
        console.warn('[ingestLocations] Non-blocking hub scope sync skipped:', scopeErr);
      }
    }
  }

  return {
    accepted: accepted.length,
    rejected,
  };
}

async function fetchActiveTripTrails(
  tripIds: string[],
  maxPoints: number = MAX_TRAIL_POINTS
): Promise<Map<string, TrailPoint[]>> {
  const result = new Map<string, TrailPoint[]>();
  const uniqueIds = Array.from(new Set(tripIds.filter(Boolean)));
  if (uniqueIds.length === 0) {
    return result;
  }

  // Batch window query when fetching trails for multiple active trips in production
  if (uniqueIds.length > 1 && typeof prisma.$queryRawUnsafe === 'function') {
    const rawRows = await Promise.resolve(
      prisma.$queryRawUnsafe<
        Array<{ tripId: string; lat: number; lng: number; recordedAt: Date | string }>
      >(
        `SELECT trip_id AS "tripId", lat, lng, recorded_at AS "recordedAt"
         FROM (
           SELECT trip_id, lat, lng, recorded_at,
                  ROW_NUMBER() OVER (PARTITION BY trip_id ORDER BY recorded_at DESC) AS rn
           FROM driver_locations
           WHERE trip_id = ANY($1::text[])
         ) ranked
         WHERE rn <= $2
         ORDER BY trip_id, recorded_at DESC`,
        uniqueIds,
        maxPoints
      )
    ).catch(() => null);

    if (Array.isArray(rawRows)) {
      const grouped = new Map<string, Array<{ lat: number; lng: number; recordedAt: string }>>();
      for (const row of rawRows) {
        if (!row?.tripId) continue;
        const list = grouped.get(row.tripId) ?? [];
        list.push({
          lat: Number(row.lat),
          lng: Number(row.lng),
          recordedAt:
            row.recordedAt instanceof Date ? row.recordedAt.toISOString() : String(row.recordedAt),
        });
        grouped.set(row.tripId, list);
      }
      for (const id of uniqueIds) {
        result.set(id, normalizeTrailPoints(grouped.get(id) ?? [], maxPoints));
      }
      return result;
    }
  }

  if (typeof prisma.driverLocation?.findMany !== 'function') {
    return result;
  }

  const rows = await Promise.all(
    uniqueIds.map(async (tripId) => {
      const points = await prisma.driverLocation.findMany({
        where: { tripId },
        orderBy: { recordedAt: 'desc' },
        take: maxPoints,
        select: { lat: true, lng: true, recordedAt: true },
      });
      return [
        tripId,
        normalizeTrailPoints(
          points.map((p) => ({
            lat: p.lat,
            lng: p.lng,
            recordedAt: p.recordedAt instanceof Date ? p.recordedAt.toISOString() : String(p.recordedAt),
          })),
          maxPoints
        ),
      ] as const;
    })
  );

  for (const [tripId, trail] of rows) {
    result.set(tripId, trail);
  }
  return result;
}

export async function getVehicleTracking(
  vehicleId: string,
  actor: AuthenticatedUser
) {
  await markStaleIfDue();

  const vehicle = await prisma.vehicle.findUnique({
    where: { id: vehicleId },
    include: {
      currentLocation: true,
      currentDriver: {
        include: { user: { select: { id: true, name: true, phone: true } } },
      },
    },
  });

  if (!vehicle) {
    throw new ApiError(404, 'VEHICLE_NOT_FOUND', 'Vehicle not found');
  }

  const isAdmin = actor.role === 'ADMIN';

  // Check if user has an active booking on this vehicle
  let isOwnerActive = false;
  if (!isAdmin) {
    const activeBooking = await prisma.booking.findFirst({
      where: {
        userId: actor.id,
        vehicleId,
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
    if (activeBooking) {
      isOwnerActive = true;
    }
  }

  if (!isAdmin && !isOwnerActive) {
    throw new ApiError(403, 'FORBIDDEN', 'Access denied to vehicle tracking');
  }

  // Active trip origin/destination
  const activeTrip = await prisma.trip.findFirst({
    where: { vehicleId, status: TripStatus.ACTIVE },
    include: {
      driver: { include: { user: { select: { id: true, name: true, phone: true } } } },
      booking: {
        select: {
          pickupLocation: true,
          destination: true,
          bookingNumber: true,
        },
      },
    },
  });

  const canSeePhone = isAdmin || isOwnerActive;
  const driver = activeTrip?.driver ?? vehicle.currentDriver;
  const trailsByTrip = activeTrip ? await fetchActiveTripTrails([activeTrip.id]) : new Map<string, TrailPoint[]>();

  return {
    vehicle: {
      id: vehicle.id,
      plateNumber: vehicle.plateNumber,
      brand: vehicle.brand,
      model: vehicle.model,
      status: vehicle.status,
    },
    location: vehicle.currentLocation,
    trail: activeTrip ? (trailsByTrip.get(activeTrip.id) ?? []) : [],
    driver: driver?.user
      ? {
          id: driver.id,
          name: driver.user.name,
          phone: canSeePhone ? driver.user.phone : 'REDACTED',
        }
      : null,
    activeTrip: activeTrip
      ? {
          id: activeTrip.id,
          startedAt: activeTrip.startedAt,
          startLat: activeTrip.startLat,
          startLng: activeTrip.startLng,
          origin: activeTrip.booking?.pickupLocation ?? null,
          destination: activeTrip.booking?.destination ?? null,
          bookingNumber: activeTrip.booking?.bookingNumber ?? null,
        }
      : null,
  };
}

export async function getLiveTracking(
  actor: AuthenticatedUser,
  locationId?: string
) {
  try {
    await markStaleIfDue();
  } catch (staleErr) {
    console.warn('[getLiveTracking] markStale non-blocking error:', staleErr);
  }

  const isAdmin = actor.role === 'ADMIN';

  let vehicleIds: string[] | null = null;

  if (!isAdmin) {
    const userBookings = await prisma.booking.findMany({
      where: {
        userId: actor.id,
        vehicleId: { not: null },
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
      select: { vehicleId: true },
    });
    vehicleIds = userBookings
      .map((b) => b.vehicleId)
      .filter((id): id is string => Boolean(id));
  }

  const vehicles = await prisma.vehicle.findMany({
    where: {
      ...(vehicleIds !== null ? { id: { in: vehicleIds } } : {}),
      ...(locationId
        ? {
            OR: [
              { homeLocationId: locationId },
              { currentLocationId: locationId },
            ],
          }
        : {}),
      currentLocation: { isNot: null },
    },
    include: {
      currentLocation: true,
      homeLocation: { select: { id: true, name: true, code: true } },
      currentOperationalLocation: { select: { id: true, name: true, code: true } },
      trips: {
        where: { status: TripStatus.ACTIVE },
        take: 1,
        include: { driver: { include: { user: { select: { id: true, name: true, phone: true } } } } },
      },
      relocations: {
        where: { status: RelocationStatus.IN_TRANSIT },
        take: 1,
        include: {
          fromLocation: { select: { id: true, name: true, code: true } },
          toLocation: { select: { id: true, name: true, code: true } },
          driver: { include: { user: { select: { id: true, name: true, phone: true } } } },
        },
      },
      currentDriver: {
        include: { user: { select: { id: true, name: true, phone: true } } },
      },
    },
  });

  const activeTripIds = vehicles
    .map((v) => v.trips?.[0]?.id)
    .filter((id): id is string => Boolean(id));
  const trailsByTrip = await fetchActiveTripTrails(activeTripIds);

  return vehicles.map((v) => {
    const isOwner = Boolean(vehicleIds && vehicleIds.includes(v.id));
    const canSeePhone = isAdmin || isOwner;
    const activeTripId = v.trips?.[0]?.id ?? null;
    const activeReloc = v.relocations?.[0] ?? null;
    const driver = v.trips[0]?.driver ?? activeReloc?.driver ?? v.currentDriver;

    return {
      vehicleId: v.id,
      plateNumber: v.plateNumber,
      brand: v.brand,
      model: v.model,
      status: v.status,
      activeTripId,
      trail: activeTripId ? (trailsByTrip.get(activeTripId) ?? []) : [],
      homeLocation: v.homeLocation,
      currentLocationInfo: v.currentOperationalLocation,
      location: v.currentLocation,
      activeRelocation: activeReloc
        ? {
            id: activeReloc.id,
            relocationCode: activeReloc.relocationCode,
            fromLocation: activeReloc.fromLocation,
            toLocation: activeReloc.toLocation,
          }
        : null,
      driver: driver?.user
        ? {
            id: driver.id,
            name: driver.user.name,
            phone: canSeePhone ? driver.user.phone : 'REDACTED',
          }
        : null,
    };
  });
}
