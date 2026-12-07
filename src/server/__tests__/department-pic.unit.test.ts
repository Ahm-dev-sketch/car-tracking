import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { BookingStatus } from '@prisma/client';

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  userFindUnique: vi.fn(),
  userFindFirst: vi.fn(),
  userCreate: vi.fn(),
  roleFindUnique: vi.fn(),
  bookingCreate: vi.fn(),
  bookingCount: vi.fn(),
  locationFindFirst: vi.fn(),
  auditCreate: vi.fn().mockResolvedValue({}),
}));

vi.mock('@/auth', () => ({ auth: mocks.auth }));
vi.mock('@/server/notifications/service', () => ({
  notify: vi.fn(),
  notifyAdmins: vi.fn(),
}));
vi.mock('@/lib/prisma', () => {
  const db = {
    user: {
      findUnique: mocks.userFindUnique,
      findFirst: mocks.userFindFirst,
      create: mocks.userCreate,
    },
    role: { findUnique: mocks.roleFindUnique },
    booking: {
      create: mocks.bookingCreate,
      count: mocks.bookingCount,
    },
    location: { findFirst: mocks.locationFindFirst },
    auditLog: { create: mocks.auditCreate },
  };
  return {
    prisma: {
      ...db,
      $transaction: (fn: (tx: typeof db) => unknown) => fn(db),
    },
  };
});

import { createUser } from '@/server/users/service';
import { POST as createBookingRoute } from '@/app/api/bookings/route';

describe('Department PIC (One-Door) User & Booking Workflow', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('rejects duplicate active PIC for the same department unless override flag is passed', async () => {
    mocks.userFindUnique.mockResolvedValue(null);
    mocks.roleFindUnique.mockResolvedValue({ id: 'role-user', code: 'USER', name: 'User' });
    mocks.userFindFirst.mockResolvedValue({
      id: 'existing-pic',
      name: 'PIC Human Capital',
      email: 'pic.hc@demo.test',
      department: 'Human Capital',
    });

    await expect(
      createUser({
        email: 'pic.hc2@kcic.co.id',
        name: 'PIC HC Cadangan',
        phone: '0811111111',
        password: 'Password123',
        roleId: 'role-user',
        department: 'Human Capital',
      })
    ).rejects.toMatchObject({
      status: 409,
      code: 'DEPARTMENT_PIC_EXISTS',
    });

    mocks.userCreate.mockResolvedValue({
      id: 'pic-2',
      email: 'pic.hc2@kcic.co.id',
      name: 'PIC HC Cadangan',
      phone: '0811111111',
      department: 'Human Capital',
      isActive: true,
      role: { id: 'role-user', code: 'USER', name: 'User' },
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const created = await createUser({
      email: 'pic.hc2@kcic.co.id',
      name: 'PIC HC Cadangan',
      phone: '0811111111',
      password: 'Password123',
      roleId: 'role-user',
      department: 'Human Capital',
      allowDuplicateDepartment: true,
    });
    expect(created.department).toBe('Human Capital');
  });

  it('saves actual passengerName, passengerPhone, and user.department when Department PIC creates booking', async () => {
    mocks.auth.mockResolvedValue({ user: { id: 'pic-1' } });
    mocks.userFindUnique.mockResolvedValue({
      id: 'pic-1',
      name: 'PIC Operation & Maintenance',
      email: 'user@demo.test',
      phone: '081100000002',
      department: 'Operation & Maintenance',
      isActive: true,
      role: { code: 'USER' },
    });
    mocks.locationFindFirst.mockResolvedValue({ id: 'loc-1' });
    mocks.bookingCount.mockResolvedValue(10);

    mocks.bookingCreate.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
      id: 'bk-pic-1',
      bookingNumber: data.bookingNumber,
      userId: data.userId,
      status: BookingStatus.PENDING,
      departureAt: data.departureAt,
      expectedReturnAt: data.expectedReturnAt,
      pickupLocation: data.pickupLocation,
      destination: data.destination,
      passengerCount: data.passengerCount,
      passengerName: data.passengerName,
      passengerPhone: data.passengerPhone,
      purpose: data.purpose,
      serviceType: data.serviceType,
      user: {
        id: 'pic-1',
        name: 'PIC Operation & Maintenance',
        email: 'user@demo.test',
        phone: '081100000002',
        department: 'Operation & Maintenance',
      },
      vehicle: null,
      operationalLocation: { id: 'loc-1', name: 'Halim', code: '102' },
    }));

    const req = new NextRequest('http://localhost:3000/api/bookings', {
      method: 'POST',
      body: JSON.stringify({
        operationalLocationId: 'loc-1',
        pickupLocation: 'Stasiun Halim',
        destination: 'Depo Tegalluar',
        departureAt: new Date(Date.now() + 86400000).toISOString(),
        expectedReturnAt: new Date(Date.now() + 90000000).toISOString(),
        passengerCount: 3,
        passengerName: 'Ir. Hendrawan (Kabag Sinyal)',
        passengerPhone: '081399887766',
        purpose: 'Inspeksi persinyalan lintas',
        serviceType: 'DROP_OFF',
      }),
    });

    const res = await createBookingRoute(req, { params: Promise.resolve({}) });
    expect(res.status).toBe(201);
    const json = await res.json();
    expect(json.data.passengerName).toBe('Ir. Hendrawan (Kabag Sinyal)');
    expect(json.data.passengerPhone).toBe('081399887766');
    expect(json.data.user.department).toBe('Operation & Maintenance');
  });
});
