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
  transaction: vi.fn(),
  audit: vi.fn(),
  invalidateCachePrefix: vi.fn(),
  db: {
    driver: {
      findUnique: vi.fn(),
      update: vi.fn(),
      count: vi.fn(),
    },
    trip: {
      findFirst: vi.fn(),
    },
    location: {
      findMany: vi.fn(),
    },
    vehicle: {
      count: vi.fn(),
    },
    vehicleLocation: {
      upsert: vi.fn(),
      updateMany: vi.fn(),
    },
    driverLocation: {
      create: vi.fn(),
    },
    driverSession: {
      findFirst: vi.fn(),
      create: vi.fn(),
      updateMany: vi.fn(),
    },
    $queryRawUnsafe: vi.fn(),
  },
}));

vi.mock('@/lib/auth-guard', () => ({
  getSessionUser: mocks.getSessionUser,
  requireRole: mocks.requireRole,
}));

vi.mock('@/lib/prisma', () => ({
  prisma: { ...mocks.db, $transaction: mocks.transaction },
}));

vi.mock('@/server/audit', () => ({
  logAuditEvent: mocks.audit,
}));

vi.mock('@/lib/server-cache', () => ({
  invalidateCachePrefix: mocks.invalidateCachePrefix,
}));

import { GET as getDriverStatusRoute, POST as postDriverStatusRoute, PATCH as patchDriverStatusRoute } from '@/app/api/driver/status/route';
import { GET as getLocationAvailabilityRoute } from '@/app/api/locations/availability/route';
import { updateDriver } from '@/server/drivers/service';
import { findNearestHub, formatHubDistance } from '@/lib/operational-locations';

const FOUR_HUBS = [
  { id: 'loc-halim', name: 'Halim', code: 'Halim', latitude: -6.2443, longitude: 106.8863 },
  { id: 'loc-karawang', name: 'Karawang', code: 'Karawang', latitude: -6.3712, longitude: 107.2885 },
  { id: 'loc-padalarang', name: 'Padalarang', code: 'Padalarang', latitude: -6.8407, longitude: 107.4988 },
  { id: 'loc-tegalluar-st', name: 'Tegalluar Station', code: 'Tegalluar Station', latitude: -6.9644, longitude: 107.7126 },
];

describe('Multi-hub driver Online/Offline toggle & nearest-hub detection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.transaction.mockImplementation(async (callback: (tx: typeof mocks.db) => Promise<unknown>) =>
      callback(mocks.db)
    );
    mocks.db.$queryRawUnsafe.mockResolvedValue([]);
    mocks.db.location.findMany.mockResolvedValue(FOUR_HUBS);
    mocks.db.trip.findFirst.mockResolvedValue(null);
    mocks.invalidateCachePrefix.mockResolvedValue(undefined);
    mocks.audit.mockResolvedValue(undefined);
  });

  it('toggles driver Online via POST /api/driver/status and updates hub & telemetry from GPS', async () => {
    mocks.getSessionUser.mockResolvedValue({
      id: 'user-drv-bandung',
      role: 'DRIVER',
    });

    const baseDriver = {
      id: 'drv-bandung',
      userId: 'user-drv-bandung',
      status: DriverStatus.OFFLINE,
      homeLocationId: 'loc-halim',
      currentVehicleId: 'veh-502',
      user: { id: 'user-drv-bandung', name: 'Hendra Kurniawan', isActive: true },
      homeLocation: FOUR_HUBS[0],
      currentVehicle: { id: 'veh-502', plateNumber: 'D 5021 KCF', status: 'AVAILABLE' },
    };

    mocks.db.driver.findUnique
      .mockResolvedValueOnce({ id: baseDriver.id })
      .mockResolvedValueOnce(baseDriver);
    mocks.db.driverSession.findFirst.mockResolvedValueOnce(null);
    mocks.db.driverSession.create.mockResolvedValueOnce({ id: 'sess-502', status: 'ACTIVE' });

    mocks.db.driver.update.mockResolvedValue({
      id: baseDriver.id,
      status: DriverStatus.AVAILABLE,
      homeLocationId: 'loc-tegalluar-st',
      homeLocation: FOUR_HUBS[3],
      currentVehicleId: 'veh-502',
      currentVehicle: {
        id: 'veh-502',
        plateNumber: 'D 5021 KCF',
        brand: 'Toyota',
        model: 'Hilux',
        status: 'AVAILABLE',
      },
    });

    const req = new NextRequest('https://example.test/api/driver/status', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        status: 'AVAILABLE',
        lat: -6.9712,
        lng: 107.7285,
        accuracyM: 12,
      }),
    });

    const res = await postDriverStatusRoute(req, undefined as never);
    expect(res.status).toBe(200);
    const json = await res.json();

    expect(json.success).toBe(true);
    expect(json.data.status).toBe('AVAILABLE');
    expect(json.data.detectedHub).toMatchObject({
      id: 'loc-tegalluar-st',
      code: 'Tegalluar Station',
      name: 'Tegalluar Station',
    });
    expect(mocks.db.driver.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'drv-bandung' },
        data: expect.objectContaining({
          status: DriverStatus.AVAILABLE,
          homeLocation: { connect: { id: 'loc-tegalluar-st' } },
        }),
      })
    );
    expect(mocks.db.vehicleLocation.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { vehicleId: 'veh-502' },
        update: expect.objectContaining({ lat: -6.9712, lng: 107.7285, accuracyM: 12 }),
      })
    );
    expect(mocks.db.driverLocation.create).toHaveBeenCalledOnce();
    expect(mocks.db.driverSession.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          driverId: 'drv-bandung',
          vehicleId: 'veh-502',
          status: 'ACTIVE',
        }),
      })
    );
    expect(mocks.invalidateCachePrefix).toHaveBeenCalledWith('drivers');
  });

  it('toggles driver Offline via PATCH /api/driver/status and ends active sessions', async () => {
    mocks.getSessionUser.mockResolvedValue({
      id: 'user-drv-1',
      role: 'DRIVER',
    });

    const onlineDriver = {
      id: 'drv-1',
      userId: 'user-drv-1',
      status: DriverStatus.AVAILABLE,
      homeLocationId: 'loc-halim',
      currentVehicleId: null,
      user: { id: 'user-drv-1', name: 'Budi Santoso', isActive: true },
      homeLocation: FOUR_HUBS[0],
      currentVehicle: null,
    };

    mocks.db.driver.findUnique
      .mockResolvedValueOnce({ id: onlineDriver.id })
      .mockResolvedValueOnce(onlineDriver);

    mocks.db.driver.update.mockResolvedValue({
      ...onlineDriver,
      status: DriverStatus.OFFLINE,
    });

    const req = new NextRequest('https://example.test/api/driver/status', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'OFFLINE' }),
    });

    const res = await patchDriverStatusRoute(req, undefined as never);
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.data.status).toBe('OFFLINE');
    expect(mocks.db.driverSession.updateMany).toHaveBeenCalledWith({
      where: { driverId: 'drv-1', status: 'ACTIVE' },
      data: { status: 'ENDED', endedAt: expect.any(Date) },
    });
    expect(mocks.db.vehicleLocation.updateMany).toHaveBeenCalledWith({
      where: { driverId: 'drv-1' },
      data: { movement: 'OFFLINE' },
    });
  });

  it('locks status changes with 409 DRIVER_BUSY when driver has an active trip', async () => {
    mocks.getSessionUser.mockResolvedValue({ id: 'user-drv-busy', role: 'DRIVER' });

    const busyDriver = {
      id: 'drv-busy',
      userId: 'user-drv-busy',
      status: DriverStatus.ON_TRIP,
      homeLocationId: 'loc-halim',
      currentVehicleId: 'veh-1',
      user: { id: 'user-drv-busy', name: 'Busy Driver', isActive: true },
      homeLocation: FOUR_HUBS[0],
      currentVehicle: null,
    };

    mocks.db.driver.findUnique
      .mockResolvedValueOnce({ id: busyDriver.id })
      .mockResolvedValueOnce(busyDriver);
    mocks.db.trip.findFirst.mockResolvedValue({ id: 'trip-active-1' });

    const req = new NextRequest('https://example.test/api/driver/status', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'OFFLINE' }),
    });

    const res = await postDriverStatusRoute(req, undefined as never);
    expect(res.status).toBe(409);
    const json = await res.json();
    expect(json.error.code).toBe('DRIVER_BUSY');
    expect(mocks.db.driver.update).not.toHaveBeenCalled();
  });

  it('allows GET /api/driver/status and blocks non-DRIVER accounts', async () => {
    mocks.getSessionUser.mockResolvedValueOnce({ id: 'pic-user', role: 'USER' });
    const forbiddenRes = await getDriverStatusRoute(
      new NextRequest('https://example.test/api/driver/status'),
      undefined as never
    );
    expect(forbiddenRes.status).toBe(403);

    mocks.getSessionUser.mockResolvedValueOnce({ id: 'drv-u', role: 'DRIVER' });
    mocks.db.driver.findUnique.mockResolvedValueOnce({
      id: 'drv-1',
      status: DriverStatus.AVAILABLE,
      homeLocationId: 'loc-padalarang',
      homeLocation: FOUR_HUBS[2],
      currentVehicleId: null,
      currentVehicle: null,
    });

    const okRes = await getDriverStatusRoute(
      new NextRequest('https://example.test/api/driver/status'),
      undefined as never
    );
    expect(okRes.status).toBe(200);
    const okJson = await okRes.json();
    expect(okJson.data.status).toBe('AVAILABLE');
    expect(okJson.data.homeLocation.code).toBe('Padalarang');
  });

  it('allows Admin to quick-toggle an unassigned pool driver between OFFLINE and AVAILABLE', async () => {
    const poolDriver = {
      id: 'drv-pool',
      userId: 'user-pool',
      licenseNumber: 'SIM-PDL-01',
      status: DriverStatus.OFFLINE,
      currentVehicleId: null,
      currentVehicle: null,
      user: { id: 'user-pool', isActive: true },
    };

    mocks.db.driver.findUnique.mockResolvedValueOnce(poolDriver);
    mocks.db.driver.update.mockResolvedValueOnce({
      ...poolDriver,
      status: DriverStatus.AVAILABLE,
      homeLocation: FOUR_HUBS[2],
    });

    const updated = await updateDriver('drv-pool', { status: DriverStatus.AVAILABLE });
    expect(updated.status).toBe(DriverStatus.AVAILABLE);
    expect(mocks.db.driver.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'drv-pool' },
        data: expect.objectContaining({ status: DriverStatus.AVAILABLE }),
      })
    );
  });

  it('detects exact nearest hub across Jakarta (Halim), Karawang, Padalarang, and Bandung (Tegalluar)', () => {
    const nearHalim = findNearestHub(-6.2461, 106.8856, FOUR_HUBS);
    expect(nearHalim?.location.code).toBe('Halim');
    expect(nearHalim!.distanceMeters).toBeLessThan(1000);
    expect(formatHubDistance(nearHalim!.distanceMeters)).toMatch(/m$/);

    const nearKarawang = findNearestHub(-6.374, 107.29, FOUR_HUBS);
    expect(nearKarawang?.location.code).toBe('Karawang');

    const nearPadalarang = findNearestHub(-6.842, 107.497, FOUR_HUBS);
    expect(nearPadalarang?.location.code).toBe('Padalarang');

    const nearTegalluar = findNearestHub(-6.965, 107.715, FOUR_HUBS);
    expect(nearTegalluar?.location.code).toBe('Tegalluar Station');
    expect(nearTegalluar!.distanceMeters).toBeLessThan(1000);

    // Resolves by name when a location lacks DB lat/lng and its code is a legacy/numeric one
    const withLegacyCode = findNearestHub(-6.8407, 107.4988, [
      { id: 'h-1', name: 'Halim', code: '102' },
      { id: 'p-302', name: 'Padalarang', code: '302' },
    ]);
    expect(withLegacyCode?.location.id).toBe('p-302');
  });

  it('returns hub availability counts for empty-hub booking banner in GET /api/locations/availability', async () => {
    mocks.getSessionUser.mockResolvedValue({ id: 'pic-1', role: 'USER' });
    mocks.db.vehicle.count.mockResolvedValueOnce(0).mockResolvedValueOnce(2);
    mocks.db.driver.count.mockResolvedValueOnce(0);

    const req = new NextRequest('https://example.test/api/locations/availability?locationId=loc-tegalluar-st');
    const res = await getLocationAvailabilityRoute(req, undefined as never);
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.data).toEqual({
      locationId: 'loc-tegalluar-st',
      availableVehiclesCount: 0,
      totalVehiclesCount: 2,
      onlineDriversCount: 0,
    });
  });
});
