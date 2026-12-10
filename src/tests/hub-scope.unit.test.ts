import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { DriverStatus } from '@prisma/client';
import { ApiError } from '@/lib/errors';

const mocks = vi.hoisted(() => ({
  getSessionUser: vi.fn(),
  requireRole: vi.fn((user: { role?: string }, ...roles: string[]) => {
    if (!user || !roles.includes(user.role ?? '')) {
      throw new ApiError(403, 'FORBIDDEN', 'Forbidden');
    }
  }),
  invalidateCachePrefix: vi.fn(),
  db: {
    driver: {
      findUnique: vi.fn(),
      update: vi.fn(),
    },
    location: {
      findMany: vi.fn(),
    },
    trip: {
      findFirst: vi.fn(),
    },
    vehicleLocation: {
      upsert: vi.fn(),
    },
    driverLocation: {
      create: vi.fn(),
    },
  },
}));

vi.mock('@/lib/auth-guard', () => ({
  getSessionUser: mocks.getSessionUser,
  requireRole: mocks.requireRole,
}));

vi.mock('@/lib/prisma', () => ({
  prisma: mocks.db,
}));

vi.mock('@/lib/server-cache', () => ({
  invalidateCachePrefix: mocks.invalidateCachePrefix,
}));

vi.mock('@/server/audit', () => ({
  logAuditEvent: vi.fn(),
}));

import { resolveHubWithinScope } from '@/lib/hub-scope';
import { syncDriverHubScopeFromGps } from '@/server/drivers/service';
import { POST as postDriverLocation } from '@/app/api/driver/location/route';

const SIX_HUBS = [
  { id: 'loc-halim', name: 'Halim', code: '102', latitude: -6.2443, longitude: 106.8863, isActive: true },
  { id: 'loc-karawang-202', name: 'Karawang', code: '202', latitude: -6.3712, longitude: 107.2885, isActive: true },
  { id: 'loc-karawang-204', name: 'Karawang', code: '204', latitude: -6.375, longitude: 107.291, isActive: true },
  { id: 'loc-padalarang', name: 'Padalarang', code: '802', latitude: -6.8407, longitude: 107.4988, isActive: true },
  { id: 'loc-tegalluar-st', name: 'Tegalluar Station', code: '402', latitude: -6.9644, longitude: 107.7126, isActive: true },
  { id: 'loc-tegalluar-depo', name: 'Tegalluar Depo', code: '502', latitude: -6.9715, longitude: 107.7289, isActive: true },
];

describe('GPS Hub Scope Geofencing (resolveHubWithinScope & auto-sync)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.db.location.findMany.mockResolvedValue(SIX_HUBS);
    mocks.db.trip.findFirst.mockResolvedValue(null);
    mocks.invalidateCachePrefix.mockResolvedValue(undefined);
  });

  it('resolves hub within 25 km radius for Jakarta/Halim, Karawang, Padalarang, and Bandung Timur/Tegalluar', () => {
    const halim = resolveHubWithinScope(-6.245, 106.887, SIX_HUBS);
    expect(halim.inScope).toBe(true);
    expect(halim.hub?.code).toBe('102');
    expect(halim.distanceMeters).toBeLessThan(25_000);

    const karawang = resolveHubWithinScope(-6.372, 107.289, SIX_HUBS);
    expect(karawang.inScope).toBe(true);
    expect(karawang.hub?.code).toBe('202');

    const padalarang = resolveHubWithinScope(-6.841, 107.499, SIX_HUBS);
    expect(padalarang.inScope).toBe(true);
    expect(padalarang.hub?.code).toBe('802');

    // Bandung Timur / Cileunyi-Tegalluar corridor (~2 km from Tegalluar Depo 502)
    const bandungTimur = resolveHubWithinScope(-6.9702, 107.7271, SIX_HUBS);
    expect(bandungTimur.inScope).toBe(true);
    expect(bandungTimur.hub?.code).toBe('502');
    expect(bandungTimur.distanceMeters).toBeLessThan(25_000);
  });

  it('returns { hub: null, inScope: false } when coordinates exceed 25 km maxRadiusMeters', () => {
    // Cirebon (~100+ km from any KCIC hub)
    const outsideScope = resolveHubWithinScope(-6.732, 108.5523, SIX_HUBS, 25_000);
    expect(outsideScope.inScope).toBe(false);
    expect(outsideScope.hub).toBeNull();
    expect(outsideScope.nearestHub).not.toBeNull();
    expect(outsideScope.distanceMeters).toBeGreaterThan(25_000);
  });

  it('auto-syncs driver.homeLocationId via syncDriverHubScopeFromGps and POST /api/driver/location when in scope', async () => {
    mocks.getSessionUser.mockResolvedValue({ id: 'u-drv-1', role: 'DRIVER' });
    mocks.db.driver.findUnique.mockResolvedValue({
      id: 'drv-1',
      userId: 'u-drv-1',
      status: DriverStatus.AVAILABLE,
      homeLocationId: 'loc-halim',
      currentVehicleId: null,
      user: { isActive: true },
      homeLocation: SIX_HUBS[0],
    });
    mocks.db.driver.update.mockResolvedValue({
      homeLocationId: 'loc-tegalluar-depo',
      homeLocation: SIX_HUBS[5],
    });

    const req = new NextRequest('https://example.test/api/driver/location', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ lat: -6.9715, lng: 107.7289, accuracyM: 15 }),
    });

    const res = await postDriverLocation(req, undefined as never);
    expect(res.status).toBe(200);
    const json = await res.json();

    expect(json.success).toBe(true);
    expect(json.data.inScope).toBe(true);
    expect(json.data.hubUpdated).toBe(true);
    expect(json.data.homeLocationId).toBe('loc-tegalluar-depo');
    expect(mocks.db.driver.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'drv-1' },
        data: { homeLocation: { connect: { id: 'loc-tegalluar-depo' } } },
      })
    );
    expect(mocks.invalidateCachePrefix).toHaveBeenCalledWith('drivers');
  });

  it('does NOT overwrite homeLocationId when driver is outside 25 km radius or ON_TRIP', async () => {
    // Case 1: outside 25 km
    mocks.db.driver.findUnique.mockResolvedValueOnce({
      id: 'drv-far',
      userId: 'u-drv-far',
      status: DriverStatus.AVAILABLE,
      homeLocationId: 'loc-halim',
      currentVehicleId: null,
      user: { isActive: true },
      homeLocation: SIX_HUBS[0],
    });

    const farResult = await syncDriverHubScopeFromGps({
      driverId: 'drv-far',
      lat: -6.732,
      lng: 108.5523,
    });
    expect(farResult.inScope).toBe(false);
    expect(farResult.hub).toBeNull();
    expect(farResult.hubUpdated).toBe(false);
    expect(farResult.homeLocationId).toBe('loc-halim');
    expect(mocks.db.driver.update).not.toHaveBeenCalled();

    // Case 2: ON_TRIP even when inside Bandung radius
    mocks.db.driver.findUnique.mockResolvedValueOnce({
      id: 'drv-trip',
      userId: 'u-drv-trip',
      status: DriverStatus.ON_TRIP,
      homeLocationId: 'loc-halim',
      currentVehicleId: 'veh-1',
      user: { isActive: true },
      homeLocation: SIX_HUBS[0],
    });

    const tripResult = await syncDriverHubScopeFromGps({
      driverId: 'drv-trip',
      lat: -6.9715,
      lng: 107.7289,
      updateVehicleTelemetry: true,
    });
    expect(tripResult.lockedByActiveTrip).toBe(true);
    expect(tripResult.hubUpdated).toBe(false);
    expect(tripResult.homeLocationId).toBe('loc-halim');
    expect(mocks.db.driver.update).not.toHaveBeenCalled();
  });
});
