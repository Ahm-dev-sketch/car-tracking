import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TRACKING_CONFIG } from '@/server/tracking/config';
import {
  MAX_TRAIL_POINTS,
  appendLiveTrailPoint,
  appendRealtimeTrails,
  easeOutCubic,
  interpolateLatLng,
  mergeRestTrails,
  normalizeHeadingDeg,
  normalizeTrailPoints,
  shouldAnimateMarkerMove,
} from '@/lib/tracking-trail';

describe('Life360 tracking config stale vs heartbeat alignment', () => {
  it('keeps trip and idle heartbeat intervals safely below server stale cutoffs', () => {
    const tripStaleSec = TRACKING_CONFIG.tripIntervalSec * TRACKING_CONFIG.maxStaleMultiplier;
    const idleStaleSec = TRACKING_CONFIG.idleIntervalSec * TRACKING_CONFIG.maxStaleMultiplier;

    expect(tripStaleSec).toBeGreaterThanOrEqual(TRACKING_CONFIG.tripHeartbeatSec * 2);
    expect(idleStaleSec).toBeGreaterThanOrEqual(TRACKING_CONFIG.idleHeartbeatSec * 2);
  });
});

describe('Trail normalization, realtime breadcrumb accumulation & marker interpolation', () => {
  it('sorts out-of-order coordinates, filters stationary duplicates, and caps at 200 points', () => {
    const baseTime = Date.parse('2026-12-14T02:00:00.000Z');
    const raw = [];
    for (let i = 219; i >= 0; i--) {
      raw.push({
        lat: -6.246 + i * 0.0005, // ~55m apart per step
        lng: 106.885 + i * 0.0005,
        recordedAt: new Date(baseTime + i * 5000).toISOString(),
      });
      // Inject a stationary duplicate heartbeat (< 1m apart)
      raw.push({
        lat: -6.246 + i * 0.0005,
        lng: 106.885 + i * 0.0005,
        recordedAt: new Date(baseTime + i * 5000 + 2000).toISOString(),
      });
    }

    const normalized = normalizeTrailPoints(raw);
    expect(normalized).toHaveLength(MAX_TRAIL_POINTS);
    // Oldest 20 of the 220 steps were trimmed; index 20 -> index 219 remain in ascending order
    expect(Date.parse(normalized[0].recordedAt!)).toBeLessThan(
      Date.parse(normalized[normalized.length - 1].recordedAt!)
    );
    expect(normalized[0].lat).toBeCloseTo(-6.246 + 20 * 0.0005, 6);
    expect(normalized[normalized.length - 1].lat).toBeCloseTo(-6.246 + 219 * 0.0005, 6);
  });

  it('appends moving live points while ignoring stationary or older points', () => {
    const start = [
      { lat: -6.246, lng: 106.885, recordedAt: '2026-12-14T02:00:00.000Z' },
    ];
    // Stationary duplicate (~0.2m away) -> ignored
    const stationary = appendLiveTrailPoint(start, {
      lat: -6.246001,
      lng: 106.885001,
      recordedAt: '2026-12-14T02:00:15.000Z',
    });
    expect(stationary).toBe(start);

    // Out-of-order older point -> ignored
    const stale = appendLiveTrailPoint(start, {
      lat: -6.25,
      lng: 106.89,
      recordedAt: '2026-12-14T01:59:50.000Z',
    });
    expect(stale).toBe(start);

    // Real movement (~55m) -> appended
    const moved = appendLiveTrailPoint(start, {
      lat: -6.2465,
      lng: 106.8855,
      recordedAt: '2026-12-14T02:00:20.000Z',
    });
    expect(moved).toHaveLength(2);
    expect(moved[1].lat).toBeCloseTo(-6.2465, 6);
  });

  it('reconciles REST trails with live realtime breadcrumbs per active tripId', () => {
    const initial = mergeRestTrails(
      {},
      [
        {
          vehicleId: 'veh-1',
          activeTripId: 'trip-1',
          trail: [
            { lat: -6.246, lng: 106.885, recordedAt: '2026-12-14T02:00:00.000Z' },
            { lat: -6.247, lng: 106.886, recordedAt: '2026-12-14T02:00:10.000Z' },
          ],
        },
      ]
    );

    const rtMap = new Map([
      [
        'veh-1',
        {
          vehicleId: 'veh-1',
          lat: -6.248,
          lng: 106.887,
          recordedAt: '2026-12-14T02:00:15.000Z',
          movement: 'MOVING',
        },
      ],
    ]);

    const afterRealtime = appendRealtimeTrails(initial, rtMap, [
      { vehicleId: 'veh-1', activeTripId: 'trip-1', status: 'IN_USE' },
    ]);
    expect(afterRealtime['veh-1'].points).toHaveLength(3);

    // Polling stale REST snapshot before it catches up preserves newer realtime point
    const afterPoll = mergeRestTrails(afterRealtime, [
      {
        vehicleId: 'veh-1',
        activeTripId: 'trip-1',
        trail: [
          { lat: -6.246, lng: 106.885, recordedAt: '2026-12-14T02:00:00.000Z' },
          { lat: -6.247, lng: 106.886, recordedAt: '2026-12-14T02:00:10.000Z' },
        ],
      },
    ]);
    expect(afterPoll['veh-1'].points).toHaveLength(3);

    // Switching tripId resets the old breadcrumb trail cleanly
    const nextTrip = mergeRestTrails(afterPoll, [
      {
        vehicleId: 'veh-1',
        activeTripId: 'trip-2',
        trail: [{ lat: -6.9, lng: 107.6, recordedAt: '2026-12-14T03:00:00.000Z' }],
      },
    ]);
    expect(nextTrip['veh-1'].tripId).toBe('trip-2');
    expect(nextTrip['veh-1'].points).toHaveLength(1);
  });

  it('interpolates coordinates smoothly, guards huge teleports, and normalizes headingDeg', () => {
    expect(easeOutCubic(0)).toBe(0);
    expect(easeOutCubic(1)).toBe(1);
    expect(easeOutCubic(0.5)).toBeCloseTo(0.875, 5);

    const mid = interpolateLatLng([-6.2, 106.8], [-6.3, 106.9], 0.5);
    expect(mid[0]).toBeCloseTo(-6.25, 6);
    expect(mid[1]).toBeCloseTo(106.85, 6);

    expect(shouldAnimateMarkerMove([-6.246, 106.885], [-6.2465, 106.8855])).toBe(true);
    // Tiny GPS jitter (< 0.5m) snaps instead of animating
    expect(shouldAnimateMarkerMove([-6.246, 106.885], [-6.246001, 106.885001])).toBe(false);
    // Cross-city teleport (> 10km, e.g. Jakarta -> Bandung) snaps immediately
    expect(shouldAnimateMarkerMove([-6.246, 106.885], [-6.957, 107.716])).toBe(false);

    expect(normalizeHeadingDeg(0)).toBe(0);
    expect(normalizeHeadingDeg(405)).toBe(45);
    expect(normalizeHeadingDeg(-90)).toBe(270);
    expect(normalizeHeadingDeg(null)).toBeNull();
  });
});

describe('Supabase Realtime location fan-out & tracking trail service integration', () => {
  afterEach(() => {
    vi.resetModules();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  beforeEach(() => {
    vi.resetModules();
  });

  it('broadcasts sanitized location:update over Supabase channels without driverPhone', async () => {
    const broadcastMock = vi.fn().mockResolvedValue(undefined);
    vi.doMock('@/lib/supabase', () => ({
      isSupabaseConfigured: true,
      supabase: { channel: vi.fn(), removeChannel: vi.fn() },
    }));
    vi.doMock('@/server/realtime/supabase-broadcast', () => ({
      broadcastRealtimeEvent: broadcastMock,
    }));
    vi.doMock('@/lib/logger', () => ({
      logger: { warn: vi.fn(), debug: vi.fn() },
    }));

    vi.stubEnv('REALTIME_MODE', 'cloudflare');

    const { publishEvent } = await import('@/server/realtime/hub');
    await publishEvent({
      type: 'location:update',
      data: {
        vehicleId: 'veh-abc',
        lat: -6.246,
        lng: 106.885,
        accuracyM: 12,
        speedMps: 14.5,
        headingDeg: 135,
        recordedAt: '2026-12-14T02:00:00.000Z',
        receivedAt: '2026-12-14T02:00:01.000Z',
        movement: 'MOVING',
        driverName: 'Budi Santoso',
        driverPhone: '081200000001',
        plateNumber: 'B 1021 KCF',
        tripOrigin: 'Halim',
        tripDestination: 'SCBD',
      },
    });

    expect(broadcastMock).toHaveBeenCalledTimes(2);
    expect(broadcastMock).toHaveBeenCalledWith(
      'tracking:vehicle-veh-abc',
      'location:update',
      expect.not.objectContaining({ driverPhone: expect.anything() })
    );
    expect(broadcastMock).toHaveBeenCalledWith(
      'tracking:fleet-live',
      'location:update',
      expect.objectContaining({
        vehicleId: 'veh-abc',
        headingDeg: 135,
        movement: 'MOVING',
      })
    );
  });

  it('returns activeTripId and chronological trail points from getLiveTracking & getVehicleTracking', async () => {
    const mockDb = {
      vehicleLocation: { updateMany: vi.fn().mockResolvedValue({ count: 0 }) },
      vehicle: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: 'veh-1',
            plateNumber: 'B 1021 KCF',
            brand: 'Toyota',
            model: 'Innova Zenix',
            status: 'IN_USE',
            homeLocation: null,
            currentOperationalLocation: null,
            currentLocation: {
              lat: -6.247,
              lng: 106.886,
              accuracyM: 10,
              speedMps: 12,
              headingDeg: 90,
              recordedAt: new Date('2026-12-14T02:00:10.000Z'),
              movement: 'MOVING',
            },
            trips: [
              {
                id: 'trip-1',
                driver: { id: 'drv-1', user: { id: 'usr-1', name: 'Budi', phone: '0812' } },
              },
            ],
            relocations: [],
            currentDriver: null,
          },
        ]),
        findUnique: vi.fn().mockResolvedValue({
          id: 'veh-1',
          plateNumber: 'B 1021 KCF',
          brand: 'Toyota',
          model: 'Innova Zenix',
          status: 'IN_USE',
          currentLocation: { lat: -6.247, lng: 106.886 },
          currentDriver: null,
        }),
      },
      trip: {
        findFirst: vi.fn().mockResolvedValue({
          id: 'trip-1',
          startedAt: new Date('2026-12-14T02:00:00.000Z'),
          startLat: -6.246,
          startLng: 106.885,
          driver: { id: 'drv-1', user: { id: 'usr-1', name: 'Budi', phone: '0812' } },
          booking: { pickupLocation: 'Halim', destination: 'SCBD', bookingNumber: 'BK-1' },
        }),
      },
      driverLocation: {
        findMany: vi.fn().mockResolvedValue([
          // Returned DESC from DB
          { lat: -6.247, lng: 106.886, recordedAt: new Date('2026-12-14T02:00:10.000Z') },
          { lat: -6.246, lng: 106.885, recordedAt: new Date('2026-12-14T02:00:00.000Z') },
        ]),
      },
    };

    vi.doMock('@/lib/prisma', () => ({ prisma: mockDb }));
    vi.doMock('@/server/realtime/hub', () => ({ publishEvent: vi.fn() }));

    const { getLiveTracking, getVehicleTracking } = await import('@/server/tracking/service');
    const adminActor = { id: 'admin-1', role: 'ADMIN' } as const;

    const live = await getLiveTracking(adminActor);
    expect(live).toHaveLength(1);
    expect(live[0].activeTripId).toBe('trip-1');
    expect(live[0].trail).toEqual([
      { lat: -6.246, lng: 106.885, recordedAt: '2026-12-14T02:00:00.000Z' },
      { lat: -6.247, lng: 106.886, recordedAt: '2026-12-14T02:00:10.000Z' },
    ]);

    const detail = await getVehicleTracking('veh-1', adminActor);
    expect(detail.trail).toEqual([
      { lat: -6.246, lng: 106.885, recordedAt: '2026-12-14T02:00:00.000Z' },
      { lat: -6.247, lng: 106.886, recordedAt: '2026-12-14T02:00:10.000Z' },
    ]);
  });

  it('subscribes useRealtime to Supabase Realtime location channels on Vercel without raw WS', async () => {
    const effects: Array<() => void | (() => void)> = [];
    const values: unknown[] = [];
    const broadcastHandlers = new Map<string, (msg: { payload?: unknown }) => void>();
    const channels: Array<{ topic: string }> = [];
    const removeChannelMock = vi.fn();

    vi.doMock('react', () => ({
      useRef: (current: unknown) => ({ current }),
      useCallback: (cb: unknown) => cb,
      useEffect: (effect: () => void | (() => void)) => effects.push(effect),
      useState: (initial: unknown) => {
        const idx = values.length;
        values.push(typeof initial === 'function' ? initial() : initial);
        return [
          values[idx],
          (next: unknown) => {
            values[idx] = typeof next === 'function' ? next(values[idx]) : next;
          },
        ];
      },
    }));
    vi.doMock('next-auth/react', () => ({
      useSession: () => ({ data: { user: { id: 'admin-1', role: 'ADMIN' } } }),
    }));
    vi.doMock('@/lib/supabase', () => ({
      isSupabaseConfigured: true,
      supabase: {
        getChannels: () => channels,
        removeChannel: removeChannelMock,
        channel: (name: string) => {
          const ch = {
            topic: `realtime:${name}`,
            on: (
              _type: string,
              _filter: { event: string },
              cb: (msg: { payload?: unknown }) => void
            ) => {
              broadcastHandlers.set(name, cb);
              return ch;
            },
            subscribe: (statusCb?: (status: string) => void) => {
              channels.push(ch);
              statusCb?.('SUBSCRIBED');
              return ch;
            },
          };
          return ch;
        },
      },
    }));

    const { useRealtime } = await import('@/hooks/useRealtime');
    useRealtime();
    const cleanups: Array<() => void> = [];
    for (const setup of effects) {
      const cleanup = setup();
      if (cleanup) cleanups.push(cleanup);
    }

    expect(values[5]).toBe('open');
    expect(broadcastHandlers.has('tracking:fleet-live')).toBe(true);

    broadcastHandlers.get('tracking:fleet-live')?.({
      payload: {
        vehicleId: 'veh-99',
        lat: -6.957,
        lng: 107.716,
        accuracyM: 8,
        speedMps: 11,
        headingDeg: 45,
        recordedAt: '2026-12-14T02:05:00.000Z',
        receivedAt: '2026-12-14T02:05:01.000Z',
        movement: 'MOVING',
      },
    });

    const vehiclesMap = values[0] as Map<string, { lat: number; headingDeg?: number }>;
    expect(vehiclesMap.get('veh-99')).toMatchObject({
      lat: -6.957,
      headingDeg: 45,
    });

    cleanups.forEach((c) => c());
    expect(removeChannelMock).toHaveBeenCalled();
  });
});
