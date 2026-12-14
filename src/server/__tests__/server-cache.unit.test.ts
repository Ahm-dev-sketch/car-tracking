import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getSessionUser: vi.fn(),
  locationFindMany: vi.fn(),
  vehicleCount: vi.fn(),
  vehicleFindMany: vi.fn(),
  vehicleFindUnique: vi.fn(),
  vehicleUpdate: vi.fn(),
  driverCount: vi.fn(),
  driverFindMany: vi.fn(),
  bookingFindMany: vi.fn(),
  tripFindFirst: vi.fn(),
  queryRawUnsafe: vi.fn(),
  transaction: vi.fn(),
}));

vi.mock('@/lib/prisma', () => ({
  prisma: {
    $transaction: mocks.transaction,
    $queryRawUnsafe: mocks.queryRawUnsafe,
    location: { findMany: mocks.locationFindMany },
    vehicle: {
      count: mocks.vehicleCount,
      findMany: mocks.vehicleFindMany,
      findUnique: mocks.vehicleFindUnique,
      update: mocks.vehicleUpdate,
    },
    driver: {
      count: mocks.driverCount,
      findMany: mocks.driverFindMany,
    },
    booking: {
      findMany: mocks.bookingFindMany,
      findFirst: vi.fn().mockResolvedValue(null),
    },
    trip: {
      findFirst: mocks.tripFindFirst,
    },
  },
}));

vi.mock('@/lib/auth-guard', () => ({
  getSessionUser: mocks.getSessionUser,
  requireRole: (user: { role: string }, role: string) => {
    if (user.role !== role) {
      throw new Error('FORBIDDEN');
    }
  },
}));

vi.mock('@/server/audit', () => ({ logAuditEvent: vi.fn() }));

import {
  clearServerCache,
  getCached,
  getOrSetCached,
  invalidateCache,
  invalidateCachePrefix,
  isRedisConfigured,
  setCached,
} from '@/lib/server-cache';
import { GET as getLocations } from '@/app/api/locations/route';
import { GET as getVehicles } from '@/app/api/vehicles/route';
import { GET as getDrivers } from '@/app/api/drivers/route';
import { updateVehicle } from '@/server/vehicles/service';

describe('server-cache (L1 in-memory + L2 Upstash Redis + route invalidation)', () => {
  const originalEnv = { ...process.env };
  const originalFetch = global.fetch;

  beforeEach(() => {
    vi.clearAllMocks();
    clearServerCache();
    delete process.env.UPSTASH_REDIS_REST_URL;
    delete process.env.UPSTASH_REDIS_REST_TOKEN;
    mocks.transaction.mockImplementation(async (fn: (tx: unknown) => unknown) =>
      fn({
        $queryRawUnsafe: mocks.queryRawUnsafe,
        vehicle: {
          findUnique: mocks.vehicleFindUnique,
          update: mocks.vehicleUpdate,
        },
        trip: { findFirst: mocks.tripFindFirst },
        vehicleAssignment: { findFirst: vi.fn().mockResolvedValue(null) },
        driver: { findFirst: vi.fn().mockResolvedValue(null) },
        booking: { findFirst: vi.fn().mockResolvedValue(null) },
        driverSession: { findFirst: vi.fn().mockResolvedValue(null) },
      })
    );
    mocks.queryRawUnsafe.mockResolvedValue([]);
    mocks.tripFindFirst.mockResolvedValue(null);
    mocks.bookingFindMany.mockResolvedValue([]);
  });

  afterEach(() => {
    vi.useRealTimers();
    process.env = { ...originalEnv };
    global.fetch = originalFetch;
    clearServerCache();
  });

  it('handles sync cache hits and TTL expiration accurately', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-08T09:00:00Z'));

    setCached('test:key', { plate: 'B 1021 KCF' }, 5_000);
    expect(getCached<{ plate: string }>('test:key')).toEqual({ plate: 'B 1021 KCF' });

    vi.advanceTimersByTime(4_999);
    expect(getCached<{ plate: string }>('test:key')).toEqual({ plate: 'B 1021 KCF' });

    vi.advanceTimersByTime(2);
    expect(getCached('test:key')).toBeUndefined();
  });

  it('coalesces concurrent reads, supports exact key & prefix invalidation without affecting other namespaces', async () => {
    let vehicleLoads = 0;
    const loader = async () => {
      vehicleLoads += 1;
      await Promise.resolve();
      return [{ id: `veh-${vehicleLoads}` }];
    };

    const [a, b] = await Promise.all([
      getOrSetCached('vehicles', 'admin:1:10', 45_000, loader),
      getOrSetCached('vehicles', 'admin:1:10', 45_000, loader),
    ]);
    expect(vehicleLoads).toBe(1);
    expect(a).toEqual([{ id: 'veh-1' }]);
    expect(b).toEqual([{ id: 'veh-1' }]);

    await getOrSetCached('drivers', 'admin:1:10', 45_000, async () => [{ id: 'drv-1' }]);

    // Exact key deletion
    setCached('exact:item', 'v1', 30_000);
    expect(getCached('exact:item')).toBe('v1');
    await invalidateCache('exact:item');
    expect(getCached('exact:item')).toBeUndefined();

    // Prefix invalidation bumps only 'vehicles', leaving 'drivers' warm
    await invalidateCachePrefix('vehicles');

    const reloadedVehicles = await getOrSetCached('vehicles', 'admin:1:10', 45_000, loader);
    expect(vehicleLoads).toBe(2);
    expect(reloadedVehicles).toEqual([{ id: 'veh-2' }]);

    let driverLoaderCalled = false;
    const cachedDrivers = await getOrSetCached('drivers', 'admin:1:10', 45_000, async () => {
      driverLoaderCalled = true;
      return [{ id: 'drv-2' }];
    });
    expect(driverLoaderCalled).toBe(false);
    expect(cachedDrivers).toEqual([{ id: 'drv-1' }]);
  });

  it('uses Upstash Redis REST when env vars exist and falls back cleanly on Redis outage', async () => {
    expect(isRedisConfigured()).toBe(false);
    process.env.UPSTASH_REDIS_REST_URL = 'https://test-redis.upstash.io';
    process.env.UPSTASH_REDIS_REST_TOKEN = 'secret-token';
    expect(isRedisConfigured()).toBe(true);

    const redisKv = new Map<string, string>();
    const redisCommands: string[][] = [];

    global.fetch = vi.fn(async (_url, init) => {
      const cmd = JSON.parse(String(init?.body ?? '[]')) as string[];
      redisCommands.push(cmd);
      const op = cmd[0];
      if (op === 'GET') {
        return new Response(JSON.stringify({ result: redisKv.get(cmd[1]) ?? null }), { status: 200 });
      }
      if (op === 'SET') {
        redisKv.set(cmd[1], cmd[2]);
        return new Response(JSON.stringify({ result: 'OK' }), { status: 200 });
      }
      if (op === 'INCR') {
        const next = Number(redisKv.get(cmd[1]) ?? '0') + 1;
        redisKv.set(cmd[1], String(next));
        return new Response(JSON.stringify({ result: next }), { status: 200 });
      }
      return new Response(JSON.stringify({ result: 1 }), { status: 200 });
    }) as typeof fetch;

    let count = 0;
    const first = await getOrSetCached('locations', 'active', 300_000, async () => {
      count += 1;
      return [{ id: 'loc-halim', name: 'Halim', code: '102', version: count }];
    });
    const second = await getOrSetCached('locations', 'active', 300_000, async () => {
      count += 1;
      return [{ id: 'loc-halim', name: 'Halim', code: '102', version: count }];
    });

    expect(count).toBe(1);
    expect(first).toEqual(second);
    expect(redisCommands.some((c) => c[0] === 'SET' && c[3] === 'EX' && c[4] === '300')).toBe(true);

    // Atomic namespace invalidation via Redis INCR
    await invalidateCachePrefix('locations');
    expect(redisCommands.some((c) => c[0] === 'INCR' && c[1] === 'cache:ver:locations')).toBe(true);

    const third = await getOrSetCached('locations', 'active', 300_000, async () => {
      count += 1;
      return [{ id: 'loc-halim', name: 'Halim', code: '102', version: count }];
    });
    expect(count).toBe(2);
    expect(third[0].version).toBe(2);

    // Simulate Redis network failure -> falls back cleanly to L1 memory without throwing
    global.fetch = vi.fn(async () => {
      throw new Error('Redis unreachable');
    }) as typeof fetch;

    const fallbackValue = await getOrSetCached('locations', 'active', 300_000, async () => {
      count += 1;
      return [{ id: 'loc-halim', name: 'Halim', code: '102', version: count }];
    });
    expect(fallbackValue[0].version).toBe(2);
    expect(count).toBe(2);
  });

  it('caches /api/locations, /api/vehicles, and /api/drivers and invalidates on updateVehicle', async () => {
    mocks.getSessionUser.mockResolvedValue({ id: 'admin-1', role: 'ADMIN' });
    mocks.locationFindMany.mockResolvedValue([
      { id: 'loc-halim', name: 'Halim', code: '102', isActive: true },
    ]);
    mocks.vehicleCount.mockResolvedValue(1);
    mocks.vehicleFindMany.mockResolvedValue([
      {
        id: 'veh-1',
        plateNumber: 'B 1021 KCF',
        brand: 'Toyota',
        model: 'Innova',
        status: 'AVAILABLE',
        homeLocation: { id: 'loc-halim', name: 'Halim', code: '102' },
        currentOperationalLocation: { id: 'loc-halim', name: 'Halim', code: '102' },
        currentDriver: null,
        assignments: [],
      },
    ]);
    mocks.driverCount.mockResolvedValue(1);
    mocks.driverFindMany.mockResolvedValue([
      {
        id: 'drv-1',
        licenseNumber: 'SIM-01',
        status: 'AVAILABLE',
        user: { id: 'u-drv-1', email: 'drv@kcic.co.id', name: 'Budi', phone: '081', isActive: true },
        homeLocation: { id: 'loc-halim', name: 'Halim', code: '102' },
        currentVehicle: null,
        assignments: [],
      },
    ]);

    // 1. Locations: cached on second call
    const locReq = () => new NextRequest('http://localhost/api/locations');
    const routeCtx = { params: Promise.resolve({}) } as never;
    await getLocations(locReq(), routeCtx);
    await getLocations(locReq(), routeCtx);
    expect(mocks.locationFindMany).toHaveBeenCalledTimes(1);

    // 2. Vehicles: cached on second call for ADMIN, but USER scope does not reuse ADMIN cache
    const vehReq = () => new NextRequest('http://localhost/api/vehicles?page=1&limit=10');
    const adminRes1 = await getVehicles(vehReq(), routeCtx);
    const adminRes2 = await getVehicles(vehReq(), routeCtx);
    expect((await adminRes1.json()).data).toHaveLength(1);
    expect((await adminRes2.json()).data).toHaveLength(1);
    expect(mocks.vehicleFindMany).toHaveBeenCalledTimes(1);

    mocks.getSessionUser.mockResolvedValueOnce({ id: 'pic-1', role: 'USER' });
    await getVehicles(vehReq(), routeCtx);
    expect(mocks.vehicleFindMany).toHaveBeenCalledTimes(2);

    // 3. Mutating a vehicle invalidates 'vehicles' cache immediately
    mocks.getSessionUser.mockResolvedValue({ id: 'admin-1', role: 'ADMIN' });
    mocks.vehicleFindUnique.mockResolvedValue({
      id: 'veh-1',
      plateNumber: 'B 1021 KCF',
      status: 'AVAILABLE',
      currentLocationId: 'loc-halim',
    });
    mocks.vehicleUpdate.mockResolvedValue({
      id: 'veh-1',
      plateNumber: 'B 1021 KCF',
      status: 'MAINTENANCE',
    });

    await updateVehicle('veh-1', { status: 'MAINTENANCE' }, { actorUserId: 'admin-1' });
    await getVehicles(vehReq(), routeCtx);
    expect(mocks.vehicleFindMany).toHaveBeenCalledTimes(3);

    // 4. Drivers: cached across identical admin requests
    const drvReq = () => new NextRequest('http://localhost/api/drivers?page=1&limit=10');
    await getDrivers(drvReq(), routeCtx);
    await getDrivers(drvReq(), routeCtx);
    expect(mocks.driverFindMany).toHaveBeenCalledTimes(1);
  });
});
