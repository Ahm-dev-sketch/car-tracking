import { describe, expect, it, vi } from 'vitest';
import type { Prisma } from '@prisma/client';
import { KCIC_DEPARTMENTS } from '@/lib/departments';
import {
  OPERATIONAL_ADMIN,
  OPERATIONAL_DEPARTMENT_PICS,
  generateStrongPassword,
  validateOperationalPassword,
  resolveOperationalPassword,
  isLegacyEmail,
  loadOperationalData,
  cleanupLegacyAccounts,
  buildSeedPoolConfig,
} from '../../../prisma/operational-accounts.mjs';

describe('operational accounts catalog', () => {
  it('aligns 1-to-1 with every official KCIC department PIC and 51 OMC drivers (61 accounts total)', () => {
    const data = loadOperationalData();

    expect(OPERATIONAL_ADMIN.roleCode).toBe('ADMIN');
    expect(OPERATIONAL_ADMIN.email).toBe('admin.ops@kcic.co.id');
    expect(OPERATIONAL_ADMIN.department).toBeNull();

    const picDepts = OPERATIONAL_DEPARTMENT_PICS.map((p) => p.department);
    expect(picDepts).toHaveLength(KCIC_DEPARTMENTS.length);
    expect(new Set(picDepts)).toEqual(new Set(KCIC_DEPARTMENTS));

    expect(data.drivers).toHaveLength(51);

    const allAccounts = [
      OPERATIONAL_ADMIN,
      ...OPERATIONAL_DEPARTMENT_PICS,
      ...data.drivers,
    ];
    expect(allAccounts).toHaveLength(61);

    const emails = allAccounts.map((a) => a.email.toLowerCase());
    const phones = allAccounts.map((a) => a.phone);

    expect(new Set(emails).size).toBe(61);
    expect(new Set(phones).size).toBe(61);
    for (const email of emails) {
      expect(email.endsWith('@kcic.co.id')).toBe(true);
      expect(isLegacyEmail(email)).toBe(false);
    }
  });

  it('detects legacy demo and retired operational emails', () => {
    expect(isLegacyEmail('admin@demo.test')).toBe(true);
    expect(isLegacyEmail('admin@integration.test')).toBe(true);
    expect(isLegacyEmail('pic.hc@demo.test')).toBe(true);
    expect(isLegacyEmail('user@test.com')).toBe(true);
    expect(isLegacyEmail('operasional@kcic.co.id')).toBe(true);
    expect(isLegacyEmail('admin.ops@kcic.co.id')).toBe(false);
    expect(isLegacyEmail('pic.hc@kcic.co.id')).toBe(false);
    expect(isLegacyEmail('driver.halim.01@kcic.co.id')).toBe(false);
  });

  it('validates and generates strong non-demo operational passwords', () => {
    for (let i = 0; i < 10; i++) {
      const pw = generateStrongPassword(16);
      expect(pw.length).toBeGreaterThanOrEqual(16);
      expect(pw.toLowerCase()).not.toContain('demo');
      expect(() => validateOperationalPassword(pw)).not.toThrow();
    }

    expect(() => validateOperationalPassword('short1A')).toThrow();
    expect(() => validateOperationalPassword('Demo12345678A')).toThrow();
    expect(() => validateOperationalPassword('lowercaseonly123')).toThrow();

    expect(resolveOperationalPassword('StrongPass!2026', 'SEED_ADMIN_PASSWORD')).toBe('StrongPass!2026');
    const auto = resolveOperationalPassword('', 'SEED_USER_PASSWORD');
    expect(() => validateOperationalPassword(auto)).not.toThrow();
  });

  it('uses valid Prisma UserSelect fields and deletes or deactivates legacy accounts properly', async () => {
    const selectContract: Prisma.UserSelect = {
      id: true,
      email: true,
      driver: { select: { id: true } },
      _count: {
        select: {
          bookings: true,
          notifications: true,
          auditLogs: true,
          relocations: true,
          recordedAttendances: true,
        },
      },
    };
    expect(selectContract.driver).toBeDefined();

    const mockPrisma = {
      user: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: 'u-clean',
            email: 'admin@demo.test',
            driver: null,
            _count: { bookings: 0, notifications: 0, auditLogs: 0, relocations: 0, recordedAttendances: 0 },
          },
          {
            id: 'u-hist',
            email: 'pic.hc@demo.test',
            driver: { id: 'drv-1' },
            _count: { bookings: 2, notifications: 0, auditLogs: 0, relocations: 0, recordedAttendances: 0 },
          },
        ]),
        delete: vi.fn().mockResolvedValue({}),
        update: vi.fn().mockResolvedValue({}),
      },
      trip: { count: vi.fn().mockResolvedValue(0) },
      vehicleAssignment: { count: vi.fn().mockResolvedValue(0) },
      driverAttendance: { count: vi.fn().mockResolvedValue(0) },
      booking: { count: vi.fn().mockResolvedValue(0) },
      vehicleRelocation: { count: vi.fn().mockResolvedValue(0) },
      fleetChatMessage: { count: vi.fn().mockResolvedValue(0) },
      vehicle: { updateMany: vi.fn().mockResolvedValue({}) },
      driverSession: { deleteMany: vi.fn().mockResolvedValue({}) },
      bookingOffer: { deleteMany: vi.fn().mockResolvedValue({}) },
      vehicleLocation: { deleteMany: vi.fn().mockResolvedValue({}) },
      driverLocation: { deleteMany: vi.fn().mockResolvedValue({}) },
      driver: {
        delete: vi.fn().mockResolvedValue({}),
        update: vi.fn().mockResolvedValue({}),
      },
    };

    const result = await cleanupLegacyAccounts(mockPrisma);

    expect(mockPrisma.user.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ select: selectContract })
    );
    expect(result).toEqual([
      { email: 'admin@demo.test', action: 'DELETED' },
      { email: 'pic.hc@demo.test', action: 'DEACTIVATED_WITH_HISTORY' },
    ]);
    expect(mockPrisma.user.delete).toHaveBeenCalledWith({ where: { id: 'u-clean' } });
    expect(mockPrisma.user.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'u-hist' },
        data: expect.objectContaining({ isActive: false, department: null }),
      })
    );
    expect(mockPrisma.driver.update).toHaveBeenCalledWith({
      where: { id: 'drv-1' },
      data: { status: 'OFFLINE', currentVehicleId: null },
    });
  });

  it('builds pool config stripping sslmode override on remote URLs while keeping pgbouncer and local settings', () => {
    const localCfg = buildSeedPoolConfig('postgresql://postgres:postgres@localhost:5432/car_tracking?schema=public', 5);
    expect(localCfg).toEqual({
      connectionString: 'postgresql://postgres:postgres@localhost:5432/car_tracking?schema=public',
      max: 5,
    });

    const remoteCfg = buildSeedPoolConfig(
      'postgresql://postgres.ref:pw@aws-0-ap-southeast-1.pooler.supabase.com:6543/postgres?pgbouncer=true&sslmode=require',
      3
    );
    expect(remoteCfg.max).toBe(3);
    expect(remoteCfg.ssl).toEqual({ rejectUnauthorized: false });
    expect(remoteCfg.connectionString).toContain('pgbouncer=true');
    expect(remoteCfg.connectionString).not.toContain('sslmode=');
  });
});
