import { describe, expect, it } from 'vitest';
import { BookingStatus } from '@prisma/client';
import { computeFleetUtilizationMetrics } from '@/server/vehicles/utilization';

describe('computeFleetUtilizationMetrics (Asia/Jakarta WIB)', () => {
  it('aggregates 00:00–23:00 WIB hourly load, deduplicates trip+booking, and computes peak & demand ratio', () => {
    // 2026-12-07 (Monday) in WIB
    // 09:00-11:00 WIB = 02:00Z-04:00Z
    // 10:00-12:00 WIB = 03:00Z-05:00Z
    const result = computeFleetUtilizationMetrics({
      startDate: '2026-12-07',
      endDate: '2026-12-07',
      preset: 'custom',
      activeCapacity: 4,
      totalFleet: 5,
      now: new Date('2026-12-07T16:00:00Z'),
      trips: [
        {
          id: 'tr-1',
          vehicleId: 'veh-1',
          startedAt: new Date('2026-12-07T02:00:00.000Z'), // 09:00 WIB
          endedAt: new Date('2026-12-07T04:00:00.000Z'), // 11:00 WIB
        },
      ],
      bookings: [
        // Same vehicle & overlapping window as tr-1: must NOT double count veh-1
        {
          id: 'bk-1',
          vehicleId: 'veh-1',
          status: BookingStatus.COMPLETED,
          departureAt: new Date('2026-12-07T02:00:00.000Z'), // 09:00 WIB
          expectedReturnAt: new Date('2026-12-07T04:00:00.000Z'), // 11:00 WIB
        },
        // Second vehicle busy 10:00-11:00 WIB -> makes 10:00 WIB have 2/4 units (50%)
        {
          id: 'bk-2',
          vehicleId: 'veh-2',
          status: BookingStatus.IN_PROGRESS,
          departureAt: new Date('2026-12-07T03:00:00.000Z'), // 10:00 WIB
          expectedReturnAt: new Date('2026-12-07T04:00:00.000Z'), // 11:00 WIB
        },
        // Cancelled / no-driver booking in period
        {
          id: 'bk-3',
          vehicleId: null,
          status: BookingStatus.NO_DRIVER_AVAILABLE,
          departureAt: new Date('2026-12-07T05:00:00.000Z'), // 12:00 WIB
          expectedReturnAt: new Date('2026-12-07T06:00:00.000Z'),
        },
      ],
    });

    expect(result.hourly).toHaveLength(24);
    expect(result.hourly[9]).toMatchObject({
      hour: 9,
      label: '09:00',
      avgUsedUnits: 1,
      occupancyPct: 25,
      totalRequests: 1,
      unmetRequests: 0,
    });
    expect(result.hourly[10]).toMatchObject({
      hour: 10,
      label: '10:00',
      avgUsedUnits: 2,
      occupancyPct: 50,
      totalRequests: 1,
      unmetRequests: 0,
    });
    expect(result.hourly[12]).toMatchObject({
      hour: 12,
      label: '12:00',
      totalRequests: 1,
      unmetRequests: 1,
    });
    expect(result.hourly[11]).toMatchObject({ hour: 11, label: '11:00', avgUsedUnits: 0, occupancyPct: 0 });

    expect(result.summary.peakWindow).toEqual({
      hour: 10,
      label: '10:00 – 11:00 WIB',
      avgUsedUnits: 2,
      occupancyPct: 50,
    });

    // Operational hours 07:00..19:00 (12 slots): slot 9 = 25%, slot 10 = 50% -> avg = 75/12 = 6.25 -> 6.3%
    expect(result.summary.operationalAvgUtilizationPct).toBe(6.3);

    expect(result.summary.demandVsCapacity).toEqual({
      totalBookings: 3,
      fulfilledBookings: 2,
      unmetOrCancelledBookings: 1,
      activeCapacity: 4,
      demandToCapacityRatio: 0.75,
      fulfillmentRatePct: 66.7,
    });

    // Heatmap Monday (index 0) at hour 10
    expect(result.heatmap).toHaveLength(7);
    expect(result.heatmap[0].dayName).toBe('Senin');
    expect(result.heatmap[0].hours[10]).toMatchObject({
      hour: 10,
      avgUsedUnits: 2,
      occupancyPct: 50,
      tripCount: 1,
    });
  });
});
