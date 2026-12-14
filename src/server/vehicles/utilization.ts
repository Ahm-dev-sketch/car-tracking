import { BookingStatus, Prisma, TripStatus, VehicleStatus } from '@prisma/client';
import { prisma } from '@/lib/prisma';
import {
  enumerateWibDateKeys,
  getWibDayNameId,
  getWibWeekdayIndex,
  resolveWibDateRange,
  wibDateKeyToEndTimestamp,
  wibDateKeyToStartTimestamp,
} from '@/lib/jakarta-time';
import { getOrSetCached } from '@/lib/server-cache';

export interface UtilizationTripInterval {
  id: string;
  vehicleId: string;
  startedAt: Date;
  endedAt: Date | null;
}

export interface UtilizationBookingInterval {
  id: string;
  vehicleId: string | null;
  status: BookingStatus;
  departureAt: Date;
  expectedReturnAt: Date;
}

export interface HourlyLoadPoint {
  hour: number;
  label: string;
  avgUsedUnits: number;
  peakUsedUnits: number;
  occupancyPct: number;
  totalRequests: number;
  unmetRequests: number;
  avgRequestsPerDay: number;
}

export interface HeatmapDayRow {
  weekday: number;
  dayName: string;
  hours: Array<{
    hour: number;
    avgUsedUnits: number;
    occupancyPct: number;
    tripCount: number;
  }>;
}

export interface FleetUtilizationResult {
  range: {
    startDate: string;
    endDate: string;
    preset: string;
    dayCount: number;
  };
  capacity: {
    activeFleet: number;
    totalFleet: number;
  };
  summary: {
    peakWindow: {
      hour: number;
      label: string;
      avgUsedUnits: number;
      occupancyPct: number;
    };
    operationalAvgUtilizationPct: number;
    demandVsCapacity: {
      totalBookings: number;
      fulfilledBookings: number;
      unmetOrCancelledBookings: number;
      activeCapacity: number;
      demandToCapacityRatio: number;
      fulfillmentRatePct: number;
    };
  };
  hourly: HourlyLoadPoint[];
  heatmap: HeatmapDayRow[];
}

const COMMITTED_BOOKING_STATUSES = new Set<BookingStatus>([
  BookingStatus.APPROVED,
  BookingStatus.DRIVER_ASSIGNED,
  BookingStatus.DRIVER_EN_ROUTE,
  BookingStatus.ARRIVED,
  BookingStatus.IN_PROGRESS,
  BookingStatus.PENDING_COMPLETION,
  BookingStatus.COMPLETED,
]);

const UNMET_OR_CANCELLED_STATUSES = new Set<BookingStatus>([
  BookingStatus.CANCELLED,
  BookingStatus.REJECTED,
  BookingStatus.NO_DRIVER_AVAILABLE,
]);

const OPERATIONAL_START_HOUR = 7;
const OPERATIONAL_END_HOUR_EXCLUSIVE = 19; // 07:00 - 19:00 WIB

function padHour(h: number): string {
  return `${String(h).padStart(2, '0')}:00`;
}

function getWibHour(date: Date): number {
  return new Date(date.getTime() + 7 * 3600_000).getUTCHours();
}

export function computeFleetUtilizationMetrics(input: {
  startDate: string;
  endDate: string;
  preset: string;
  activeCapacity: number;
  totalFleet: number;
  trips: UtilizationTripInterval[];
  bookings: UtilizationBookingInterval[];
  now?: Date;
}): FleetUtilizationResult {
  const now = input.now ?? new Date();
  const dayKeys = enumerateWibDateKeys(input.startDate, input.endDate);
  const dayCount = Math.max(1, dayKeys.length);

  // Per-hour totals across all days in range
  const hourUsedTotals = new Array<number>(24).fill(0);
  const hourPeaks = new Array<number>(24).fill(0);

  // Weekday (0=Mon..6=Sun) x 24 hours accumulators
  const weekdayDayCounts = new Array<number>(7).fill(0);
  const weekdayHourTotals = Array.from({ length: 7 }, () => new Array<number>(24).fill(0));

  for (const dayKey of dayKeys) {
    const dayStartMs = wibDateKeyToStartTimestamp(dayKey).getTime();
    const weekday = getWibWeekdayIndex(dayKey);
    weekdayDayCounts[weekday] += 1;

    for (let hour = 0; hour < 24; hour++) {
      const slotStartMs = dayStartMs + hour * 3600_000;
      const slotEndMs = slotStartMs + 3600_000;
      const occupiedVehicles = new Set<string>();

      for (const trip of input.trips) {
        const startMs = trip.startedAt.getTime();
        const endMs = trip.endedAt ? trip.endedAt.getTime() : Math.min(now.getTime(), slotEndMs);
        if (startMs < slotEndMs && endMs > slotStartMs) {
          occupiedVehicles.add(trip.vehicleId);
        }
      }

      for (const b of input.bookings) {
        if (!b.vehicleId || !COMMITTED_BOOKING_STATUSES.has(b.status)) continue;
        const startMs = b.departureAt.getTime();
        const endMs = b.expectedReturnAt.getTime();
        if (startMs < slotEndMs && endMs > slotStartMs) {
          occupiedVehicles.add(b.vehicleId);
        }
      }

      const used = occupiedVehicles.size;
      hourUsedTotals[hour] += used;
      if (used > hourPeaks[hour]) hourPeaks[hour] = used;
      weekdayHourTotals[weekday][hour] += used;
    }
  }

  // Demand vs capacity for bookings scheduled inside the period
  const rangeStartMs = wibDateKeyToStartTimestamp(input.startDate).getTime();
  const rangeEndMs = wibDateKeyToEndTimestamp(input.endDate).getTime();
  const periodBookings = input.bookings.filter((b) => {
    const dep = b.departureAt.getTime();
    return dep >= rangeStartMs && dep <= rangeEndMs;
  });

  const hourTotalRequests = new Array<number>(24).fill(0);
  const hourUnmetRequests = new Array<number>(24).fill(0);
  const weekdayHourTripCounts = Array.from({ length: 7 }, () => new Array<number>(24).fill(0));

  for (const b of periodBookings) {
    const depHour = getWibHour(b.departureAt);
    const depDayKey = new Date(b.departureAt.getTime() + 7 * 3600_000).toISOString().slice(0, 10);
    const depWeekday = getWibWeekdayIndex(depDayKey);
    hourTotalRequests[depHour] += 1;
    weekdayHourTripCounts[depWeekday][depHour] += 1;
    if (UNMET_OR_CANCELLED_STATUSES.has(b.status)) {
      hourUnmetRequests[depHour] += 1;
    }
  }

  const cap = Math.max(0, input.activeCapacity);

  const hourly: HourlyLoadPoint[] = hourUsedTotals.map((sum, hour) => {
    const avgUsedUnits = Math.round((sum / dayCount) * 100) / 100;
    const occupancyPct = cap > 0 ? Math.round((avgUsedUnits / cap) * 1000) / 10 : 0;
    const totalRequests = hourTotalRequests[hour];
    const unmetRequests = hourUnmetRequests[hour];
    const avgRequestsPerDay = Math.round((totalRequests / dayCount) * 100) / 100;
    return {
      hour,
      label: padHour(hour),
      avgUsedUnits,
      peakUsedUnits: hourPeaks[hour],
      occupancyPct,
      totalRequests,
      unmetRequests,
      avgRequestsPerDay,
    };
  });

  // Peak hour across 00:00..23:00 WIB
  let peakPoint = hourly[0];
  for (const point of hourly) {
    if (point.avgUsedUnits > peakPoint.avgUsedUnits) {
      peakPoint = point;
    }
  }

  // Operational window average utilization (07:00 - 19:00 WIB)
  const opSlots = hourly.slice(OPERATIONAL_START_HOUR, OPERATIONAL_END_HOUR_EXCLUSIVE);
  const opAvgPct =
    opSlots.length > 0
      ? Math.round((opSlots.reduce((acc, s) => acc + s.occupancyPct, 0) / opSlots.length) * 10) / 10
      : 0;

  const totalBookings = periodBookings.length;
  const unmetOrCancelledBookings = periodBookings.filter((b) =>
    UNMET_OR_CANCELLED_STATUSES.has(b.status)
  ).length;
  const fulfilledBookings = totalBookings - unmetOrCancelledBookings;
  const demandToCapacityRatio = cap > 0 ? Math.round((totalBookings / cap) * 100) / 100 : 0;
  const fulfillmentRatePct =
    totalBookings > 0 ? Math.round((fulfilledBookings / totalBookings) * 1000) / 10 : 100;

  const heatmap: HeatmapDayRow[] = weekdayHourTotals.map((hourSums, weekday) => {
    const countForWeekday = weekdayDayCounts[weekday];
    return {
      weekday,
      dayName: getWibDayNameId(`${enumerateRepresentativeDate(weekday)}`),
      hours: hourSums.map((sum, hour) => {
        const avgUsedUnits = countForWeekday > 0 ? Math.round((sum / countForWeekday) * 100) / 100 : 0;
        const occupancyPct = cap > 0 ? Math.round((avgUsedUnits / cap) * 1000) / 10 : 0;
        const tripCount = weekdayHourTripCounts[weekday][hour];
        return { hour, avgUsedUnits, occupancyPct, tripCount };
      }),
    };
  });

  const nextHour = (peakPoint.hour + 1) % 24;
  return {
    range: {
      startDate: input.startDate,
      endDate: input.endDate,
      preset: input.preset,
      dayCount: dayKeys.length,
    },
    capacity: {
      activeFleet: cap,
      totalFleet: input.totalFleet,
    },
    summary: {
      peakWindow: {
        hour: peakPoint.hour,
        label: `${padHour(peakPoint.hour)} – ${padHour(nextHour)} WIB`,
        avgUsedUnits: peakPoint.avgUsedUnits,
        occupancyPct: peakPoint.occupancyPct,
      },
      operationalAvgUtilizationPct: opAvgPct,
      demandVsCapacity: {
        totalBookings,
        fulfilledBookings,
        unmetOrCancelledBookings,
        activeCapacity: cap,
        demandToCapacityRatio,
        fulfillmentRatePct,
      },
    },
    hourly,
    heatmap,
  };
}

function enumerateRepresentativeDate(weekday: number): string {
  // 2026-12-07 is a Monday (weekday=0)
  const day = 7 + weekday;
  return `2026-12-${String(day).padStart(2, '0')}`;
}

export async function getFleetUtilizationAnalytics(filters: {
  preset?: string | null;
  startDate?: string | null;
  endDate?: string | null;
  locationId?: string | null;
}): Promise<FleetUtilizationResult> {
  const { startKey, endKey, preset } = resolveWibDateRange({
    preset: filters.preset,
    startDate: filters.startDate,
    endDate: filters.endDate,
  });

  // Cap custom date spans to 90 days to protect database & serverless memory
  const allDays = enumerateWibDateKeys(startKey, endKey);
  const clampedStartKey =
    allDays.length > 90 ? allDays[allDays.length - 90] : startKey;

  const rangeStart = wibDateKeyToStartTimestamp(clampedStartKey);
  const rangeEnd = wibDateKeyToEndTimestamp(endKey);

  const locationId =
    filters.locationId && filters.locationId !== 'ALL' ? filters.locationId : undefined;

  const vehicleWhere: Prisma.VehicleWhereInput = locationId
    ? { OR: [{ currentLocationId: locationId }, { homeLocationId: locationId }] }
    : {};

  const vehicles = await prisma.vehicle.findMany({
    where: vehicleWhere,
    select: { id: true, status: true },
  });

  const totalFleet = vehicles.length;
  const activeCapacity = vehicles.filter((v) => v.status !== VehicleStatus.INACTIVE).length;

  const tripWhere: Prisma.TripWhereInput = {
    status: { not: TripStatus.ABORTED },
    startedAt: { lte: rangeEnd },
    OR: [{ endedAt: null }, { endedAt: { gte: rangeStart } }],
    ...(locationId
      ? {
          vehicle: {
            OR: [{ currentLocationId: locationId }, { homeLocationId: locationId }],
          },
        }
      : {}),
  };

  const bookingWhere: Prisma.BookingWhereInput = {
    departureAt: { lte: rangeEnd },
    expectedReturnAt: { gte: rangeStart },
    ...(locationId ? { operationalLocationId: locationId } : {}),
  };

  const load = async (): Promise<FleetUtilizationResult> => {
    const [trips, bookings] = await Promise.all([
      prisma.trip.findMany({
        where: tripWhere,
        select: { id: true, vehicleId: true, startedAt: true, endedAt: true },
      }),
      prisma.booking.findMany({
        where: bookingWhere,
        select: {
          id: true,
          vehicleId: true,
          status: true,
          departureAt: true,
          expectedReturnAt: true,
        },
      }),
    ]);

    return computeFleetUtilizationMetrics({
      startDate: clampedStartKey,
      endDate: endKey,
      preset,
      activeCapacity,
      totalFleet,
      trips,
      bookings,
    });
  };

  if (process.env.VITEST === 'true') {
    return load();
  }

  const cacheKey = `${preset}:${clampedStartKey}:${endKey}:${locationId ?? 'ALL'}`;
  return getOrSetCached('utilization', cacheKey, 30_000, load);
}
