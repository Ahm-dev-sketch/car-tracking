import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BookingStatus, DriverStatus, VehicleStatus } from '@prisma/client';

const db = vi.hoisted(() => ({
  user: { findUnique: vi.fn() },
  booking: {
    findUnique: vi.fn(),
    findMany: vi.fn(),
  },
  driver: {
    count: vi.fn(),
    findMany: vi.fn(),
  },
  driverSession: {
    findMany: vi.fn(),
  },
  driverAttendance: {
    findMany: vi.fn(),
  },
  vehicle: {
    findMany: vi.fn(),
  },
  bookingOffer: {
    findMany: vi.fn(),
  },
  vehicleLocation: {
    findMany: vi.fn(),
  },
}));

vi.mock('@/lib/prisma', () => ({ prisma: db }));
vi.mock('@/server/audit', () => ({ logAuditEvent: vi.fn() }));
vi.mock('@/server/notifications/service', () => ({ notify: vi.fn(), notifyAdmins: vi.fn() }));
vi.mock('@/server/realtime/hub', () => ({ publishEvent: vi.fn() }));

import { createDriverSchema, updateDriverSchema } from '@/lib/validation';
import { listDrivers } from '@/server/drivers/service';
import { getManualAssignmentOptions } from '@/server/dispatch/service';

describe('Booking-hub auto-filter support for Drivers & Vehicles', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('accepts homeLocationId in createDriverSchema and updateDriverSchema', () => {
    const created = createDriverSchema.parse({
      email: 'driver.halim@kcic.co.id',
      name: 'Driver Halim',
      phone: '081234567890',
      password: 'Password123!',
      licenseNumber: 'SIM-HLM-01',
      homeLocationId: 'loc-halim',
    });
    expect(created.homeLocationId).toBe('loc-halim');

    const updated = updateDriverSchema.parse({
      homeLocationId: 'loc-karawang',
      status: 'AVAILABLE',
    });
    expect(updated.homeLocationId).toBe('loc-karawang');
  });

  it('filters drivers by homeLocationId or currentVehicle location in listDrivers', async () => {
    db.driver.count.mockResolvedValueOnce(1);
    db.driver.findMany.mockResolvedValueOnce([]);

    await listDrivers({ locationId: 'loc-halim', search: 'Budi' });

    expect(db.driver.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          AND: expect.arrayContaining([
            {
              OR: [
                { homeLocationId: 'loc-halim' },
                { currentVehicle: { is: { homeLocationId: 'loc-halim' } } },
                { currentVehicle: { is: { currentLocationId: 'loc-halim' } } },
              ],
            },
          ]),
        }),
      })
    );
  });

  it('returns effectiveLocation on availableDrivers and hub locations on availableVehicles for assign modal filtering', async () => {
    const halimHub = { id: 'loc-halim', name: 'Halim', code: '102' };
    const karawangHub = { id: 'loc-karawang', name: 'Karawang', code: '202' };

    db.user.findUnique.mockResolvedValueOnce({
      id: 'admin-1',
      role: { code: 'ADMIN' },
    });
    db.booking.findUnique.mockResolvedValue({
      id: 'bk-halim-1',
      operationalLocationId: halimHub.id,
      operationalLocation: halimHub,
      departureAt: new Date('2026-12-10T08:00:00Z'),
      expectedReturnAt: new Date('2026-12-10T11:00:00Z'),
      vehicleId: null,
      vehiclePreferenceId: null,
      passengerCount: 3,
      pickupLat: -6.2494,
      pickupLng: 106.8914,
      status: BookingStatus.PENDING,
    });
    db.bookingOffer.findMany.mockResolvedValue([]);
    db.driverSession.findMany.mockResolvedValue([]);
    db.booking.findMany.mockResolvedValue([]);
    db.driverAttendance.findMany.mockResolvedValue([]);

    db.driver.findMany.mockResolvedValueOnce([
      {
        id: 'drv-halim',
        userId: 'u-halim',
        licenseNumber: 'SIM-01',
        status: DriverStatus.AVAILABLE,
        homeLocation: halimHub,
        user: { id: 'u-halim', name: 'Budi Halim', phone: '0811' },
        sessions: [],
        currentVehicle: null,
      },
      {
        id: 'drv-krw',
        userId: 'u-krw',
        licenseNumber: 'SIM-02',
        status: DriverStatus.AVAILABLE,
        homeLocation: null,
        user: { id: 'u-krw', name: 'Agus Karawang', phone: '0822' },
        sessions: [],
        currentVehicle: {
          id: 'veh-krw',
          plateNumber: 'T 2021 KCF',
          brand: 'Mitsubishi',
          model: 'Xpander',
          status: VehicleStatus.AVAILABLE,
          homeLocation: karawangHub,
          currentOperationalLocation: karawangHub,
        },
      },
    ]);

    db.vehicle.findMany.mockResolvedValueOnce([
      {
        id: 'veh-halim',
        plateNumber: 'B 1021 KCF',
        brand: 'Toyota',
        model: 'Innova Zenix',
        vehicleType: 'MPV',
        seatingCapacity: 7,
        status: VehicleStatus.AVAILABLE,
        homeLocation: halimHub,
        currentOperationalLocation: halimHub,
      },
      {
        id: 'veh-krw',
        plateNumber: 'T 2021 KCF',
        brand: 'Mitsubishi',
        model: 'Xpander',
        vehicleType: 'MPV',
        seatingCapacity: 7,
        status: VehicleStatus.AVAILABLE,
        homeLocation: karawangHub,
        currentOperationalLocation: karawangHub,
      },
    ]);

    const options = await getManualAssignmentOptions('admin-1', 'bk-halim-1');

    expect(options.availableDrivers).toHaveLength(2);
    expect(options.availableDrivers[0].effectiveLocation).toEqual(halimHub);
    expect(options.availableDrivers[1].effectiveLocation).toEqual(karawangHub);
    expect(options.availableVehicles).toHaveLength(2);
    expect(options.availableVehicles[0].currentOperationalLocation).toEqual(halimHub);
  });
});
