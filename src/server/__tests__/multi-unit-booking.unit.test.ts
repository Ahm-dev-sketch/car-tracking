import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BookingStatus } from '@prisma/client';
import type { AuthenticatedUser } from '@/lib/auth-guard';

const mockGetSessionUser = vi.hoisted(() => vi.fn());
const mockUploadFileToStorage = vi.hoisted(() => vi.fn());
const mockNotify = vi.hoisted(() => vi.fn());
const mockNotifyAdmins = vi.hoisted(() => vi.fn());
const mockPublishEvent = vi.hoisted(() => vi.fn());
const mockManualAssignBooking = vi.hoisted(() => vi.fn());

const db = vi.hoisted(() => ({
  $transaction: vi.fn(),
  $queryRawUnsafe: vi.fn(),
  location: {
    findFirst: vi.fn(),
    findMany: vi.fn(),
    create: vi.fn(),
  },
  user: {
    findUnique: vi.fn(),
  },
  booking: {
    count: vi.fn(),
    create: vi.fn(),
    findUnique: vi.fn(),
    findUniqueOrThrow: vi.fn(),
    findMany: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
  },
  trip: {
    findFirst: vi.fn(),
  },
}));

vi.mock('@/lib/prisma', () => ({ prisma: db }));
vi.mock('@/lib/auth-guard', () => ({
  getSessionUser: mockGetSessionUser,
  requireRole: (user: { role: string }, role: string) => {
    if (user.role !== role) {
      throw new Error('FORBIDDEN');
    }
  },
}));
vi.mock('@/lib/rate-limit', () => ({
  RATE_LIMIT_CONFIG: { UPLOAD: {}, BOOKING_CREATE: {} },
  withRateLimit: (handler: unknown) => handler,
  getClientIp: () => '127.0.0.1',
}));
vi.mock('@/server/audit', () => ({ logAuditEvent: vi.fn() }));
vi.mock('@/server/notifications/service', () => ({
  notify: mockNotify,
  notifyAdmins: mockNotifyAdmins,
}));
vi.mock('@/server/realtime/hub', () => ({ publishEvent: mockPublishEvent }));
vi.mock('@/server/storage/service', () => ({
  uploadFileToStorage: mockUploadFileToStorage,
}));
vi.mock('@/server/trips/service', () => ({
  endTrip: vi.fn(),
}));
vi.mock('@/server/dispatch/service', () => ({
  manualAssignBooking: mockManualAssignBooking,
}));

import { createBookingSchema, manualAssignBookingSchema } from '@/lib/validation';
import { createBooking } from '@/server/bookings/service';
import { getUserActionRequiredCount } from '@/server/bookings/user-badge';
import { POST as uploadNotaDinas } from '@/app/api/bookings/[id]/nota-dinas/route';
import { POST as approveCompletion } from '@/app/api/bookings/[id]/approve-completion/route';
import { POST as manualAssignRoute } from '@/app/api/admin/bookings/[id]/manual-assign/route';

const picUser: AuthenticatedUser = {
  id: 'pic-user-1',
  name: 'PIC Umum',
  email: 'pic@kcic.co.id',
  role: 'USER',
};

const adminUser: AuthenticatedUser = {
  id: 'admin-1',
  name: 'Admin Dispatch',
  email: 'admin@kcic.co.id',
  role: 'ADMIN',
};

describe('Multi-unit booking packages & single shared Nota Dinas', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    db.booking.findMany.mockReset();
    db.booking.findUnique.mockReset();
    db.booking.update.mockReset();
    db.$transaction.mockImplementation(async (fn: (tx: typeof db) => unknown) => fn(db));
    db.location.findFirst.mockResolvedValue({ id: 'loc-hlm' });
    db.user.findUnique.mockResolvedValue({ name: picUser.name, phone: '08123456789' });
    db.$queryRawUnsafe.mockResolvedValue([]);
    db.trip.findFirst.mockResolvedValue(null);
  });

  it('validates multi-unit schema and rejects duplicate vehicle selections in the same package', () => {
    const valid = createBookingSchema.parse({
      operationalLocationId: 'loc-hlm',
      pickupLocation: 'Stasiun Halim',
      destination: 'Stasiun Tegalluar',
      departureAt: '2026-12-10T08:00:00Z',
      expectedReturnAt: '2026-12-10T11:00:00Z',
      passengerCount: 8,
      vehicleUnits: [
        { vehiclePreferenceId: 'veh-1' },
        { vehiclePreferenceId: 'veh-2' },
        { vehiclePreferenceId: null },
      ],
    });

    expect(valid.unitCount).toBe(3);
    expect(valid.vehicleUnits).toHaveLength(3);
    expect(valid.vehicleUnits[0].vehiclePreferenceId).toBe('veh-1');
    expect(valid.vehicleUnits[1].vehiclePreferenceId).toBe('veh-2');

    const dup = createBookingSchema.safeParse({
      operationalLocationId: 'loc-hlm',
      pickupLocation: 'Stasiun Halim',
      destination: 'Stasiun Tegalluar',
      departureAt: '2026-12-10T08:00:00Z',
      expectedReturnAt: '2026-12-10T11:00:00Z',
      passengerCount: 4,
      vehicleUnits: [
        { vehiclePreferenceId: 'veh-1' },
        { vehiclePreferenceId: 'veh-1' },
      ],
    });
    expect(dup.success).toBe(false);
  });

  it('creates linked multi-unit bookings sharing bookingGroupId and groupCode in 1 submission', async () => {
    db.booking.count.mockResolvedValueOnce(10);
    let idx = 0;
    db.booking.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => {
      idx += 1;
      return {
        id: `bk-grp-${idx}`,
        ...data,
        user: { id: picUser.id, name: picUser.name, email: picUser.email, phone: '08123456789', department: 'Umum' },
        vehicle: null,
        operationalLocation: { id: 'loc-hlm', name: 'Halim', code: 'HLM' },
      };
    });

    const created = await createBooking(picUser.id, {
      operationalLocationId: 'loc-hlm',
      pickupLocation: 'Stasiun Halim',
      destination: 'Bandara Halim',
      departureAt: new Date('2026-12-10T08:00:00Z'),
      expectedReturnAt: new Date('2026-12-10T11:00:00Z'),
      passengerCount: 9,
      purpose: 'Rombongan Direksi',
      unitCount: 3,
      vehicleUnits: [
        { vehiclePreferenceId: 'veh-1' },
        { vehiclePreferenceId: 'veh-2' },
        { vehiclePreferenceId: null },
      ],
    });

    expect(created.groupCode).toBe('BK-2026-0011');
    expect(created.totalUnits).toBe(3);
    expect(created.bookingGroupId).toBeTruthy();
    expect(created.units).toHaveLength(3);
    expect(db.booking.create).toHaveBeenCalledTimes(3);
    expect(db.booking.create).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        data: expect.objectContaining({
          bookingNumber: 'BK-2026-0011-1',
          groupCode: 'BK-2026-0011',
          unitIndex: 1,
          totalUnits: 3,
          vehiclePreferenceId: 'veh-1',
        }),
      })
    );
    expect(db.booking.create).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({
        data: expect.objectContaining({
          bookingNumber: 'BK-2026-0011-3',
          groupCode: 'BK-2026-0011',
          unitIndex: 3,
          totalUnits: 3,
          vehiclePreferenceId: null,
        }),
      })
    );
    expect(mockNotifyAdmins).toHaveBeenCalledTimes(1);
  });

  it('resolves the nearest active hub as fallback when operationalLocationId is omitted', async () => {
    db.location.findMany.mockResolvedValueOnce([
      { id: 'loc-halim', name: 'Halim', code: '102', isActive: true },
      { id: 'loc-tegalluar', name: 'Tegalluar Station', code: '402', isActive: true },
    ]);
    db.booking.count.mockResolvedValueOnce(5);
    db.booking.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
      id: 'bk-nn-1',
      bookingNumber: data.bookingNumber,
      status: data.status,
      departureAt: data.departureAt,
      expectedReturnAt: data.expectedReturnAt,
      user: { id: picUser.id, name: picUser.name, email: picUser.email, phone: '08123456789', department: 'Umum' },
      vehicle: null,
      operationalLocation: { id: 'loc-halim', name: 'Halim', code: '102' },
    }));

    await createBooking(picUser.id, {
      pickupLocation: 'Stasiun Halim',
      destination: 'Stasiun Tegalluar',
      pickupLat: -6.2443,
      pickupLng: 106.8863,
      departureAt: new Date('2026-12-10T08:00:00Z'),
      expectedReturnAt: new Date('2026-12-10T11:00:00Z'),
      passengerCount: 2,
      passengerName: 'Penumpang Uji',
      passengerPhone: '0811112222',
      purpose: 'Meeting',
    });

    expect(db.location.findMany).toHaveBeenCalledWith({ where: { isActive: true } });
    expect(db.location.create).not.toHaveBeenCalled();
    expect(db.booking.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ operationalLocationId: 'loc-halim' }),
      })
    );
  });

  it('syncs 1 uploaded Nota Dinas file across all active sibling units in the booking group', async () => {
    mockGetSessionUser.mockResolvedValueOnce(picUser);
    db.booking.findUnique.mockResolvedValueOnce({
      id: 'bk-grp-1',
      bookingNumber: 'BK-2026-0011-1',
      bookingGroupId: 'grp-uuid-1',
      userId: picUser.id,
      driver: null,
    });
    mockUploadFileToStorage.mockResolvedValueOnce({
      success: true,
      storagePath: 'nota-dinas/BK202600111/nota.pdf',
      publicUrl: 'https://example.test/nota.pdf',
      storageProvider: 'supabase',
    });
    db.booking.update.mockResolvedValueOnce({
      id: 'bk-grp-1',
      bookingNumber: 'BK-2026-0011-1',
      bookingGroupId: 'grp-uuid-1',
      userId: picUser.id,
      status: BookingStatus.PENDING_COMPLETION,
      notaDinasUrl: 'nota-dinas/BK202600111/nota.pdf',
      notaDinasFilename: 'nota-rombongan.pdf',
    });
    db.booking.updateMany.mockResolvedValueOnce({ count: 2 });

    const formData = new FormData();
    formData.append(
      'file',
      new File([new Uint8Array([0x25, 0x50, 0x44, 0x46])], 'nota-rombongan.pdf', {
        type: 'application/pdf',
      })
    );

    const req = new NextRequest('http://localhost/api/bookings/bk-grp-1/nota-dinas', {
      method: 'POST',
      body: formData,
    });
    const res = await uploadNotaDinas(req, { params: Promise.resolve({ id: 'bk-grp-1' }) });
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(json.success).toBe(true);
    expect(json.syncedSiblingCount).toBe(2);
    expect(db.booking.updateMany).toHaveBeenCalledWith({
      where: {
        bookingGroupId: 'grp-uuid-1',
        id: { not: 'bk-grp-1' },
        status: {
          notIn: [
            BookingStatus.COMPLETED,
            BookingStatus.CANCELLED,
            BookingStatus.REJECTED,
          ],
        },
      },
      data: {
        notaDinasUrl: 'nota-dinas/BK202600111/nota.pdf',
        notaDinasFilename: 'nota-rombongan.pdf',
        rejectedReason: null,
      },
    });
  });

  it('approves all ready PENDING_COMPLETION units in a group when approveGroup=true', async () => {
    mockGetSessionUser.mockResolvedValueOnce(adminUser);

    const pendingUnit1 = {
      id: 'bk-grp-1',
      bookingNumber: 'BK-2026-0011-1',
      bookingGroupId: 'grp-uuid-1',
      groupCode: 'BK-2026-0011',
      userId: picUser.id,
      driverId: 'drv-1',
      vehicleId: 'veh-1',
      status: BookingStatus.PENDING_COMPLETION,
      notaDinasUrl: 'nota-dinas/shared.pdf',
      rejectedReason: null,
      user: { id: picUser.id, name: picUser.name, email: picUser.email },
      driver: { user: { id: 'drv-u1', name: 'Driver 1' } },
      vehicle: null,
      operationalLocation: null,
    };
    const pendingUnit2 = {
      ...pendingUnit1,
      id: 'bk-grp-2',
      bookingNumber: 'BK-2026-0011-2',
      driverId: 'drv-2',
      vehicleId: 'veh-2',
    };

    db.booking.findUnique
      .mockResolvedValueOnce(pendingUnit1)
      .mockResolvedValueOnce(pendingUnit2);
    db.booking.update
      .mockResolvedValueOnce({ ...pendingUnit1, status: BookingStatus.COMPLETED })
      .mockResolvedValueOnce({ ...pendingUnit2, status: BookingStatus.COMPLETED });
    db.booking.findMany.mockResolvedValueOnce([{ id: 'bk-grp-2' }]);

    const req = new NextRequest('http://localhost/api/bookings/bk-grp-1/approve-completion', {
      method: 'POST',
      body: JSON.stringify({ approveGroup: true }),
    });
    const res = await approveCompletion(req, { params: Promise.resolve({ id: 'bk-grp-1' }) });
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(json.approvedGroupCount).toBe(2);
    expect(db.$transaction).toHaveBeenCalledTimes(1);
    expect(db.booking.update).toHaveBeenCalledTimes(2);
  });

  it('counts a multi-unit booking package as 1 action item in getUserActionRequiredCount', async () => {
    db.booking.findMany.mockResolvedValueOnce([
      { id: 'bk-1', bookingGroupId: 'grp-1' },
      { id: 'bk-2', bookingGroupId: 'grp-1' },
      { id: 'bk-3', bookingGroupId: 'grp-1' },
      { id: 'bk-single', bookingGroupId: null },
    ]);

    const count = await getUserActionRequiredCount(picUser.id);
    expect(count).toBe(2);
  });

  it('allows ordering more than 10 vehicles in a single booking without an artificial cap', () => {
    const units = Array.from({ length: 15 }, () => ({ vehiclePreferenceId: null }));
    const parsed = createBookingSchema.parse({
      operationalLocationId: 'loc-hlm',
      pickupLocation: 'Stasiun Halim',
      destination: 'Bandung',
      departureAt: '2026-12-10T08:00:00Z',
      expectedReturnAt: '2026-12-10T11:00:00Z',
      passengerCount: 45,
      unitCount: 15,
      vehicleUnits: units,
    });

    expect(parsed.unitCount).toBe(15);
    expect(parsed.vehicleUnits).toHaveLength(15);
  });

  it('validates batch assignment schema and rejects duplicate driver or vehicle across units', () => {
    const valid = manualAssignBookingSchema.safeParse({
      assignments: [
        { bookingId: 'bk-1', driverId: 'drv-1', vehicleId: 'veh-1' },
        { bookingId: 'bk-2', driverId: 'drv-2', vehicleId: 'veh-2' },
      ],
    });
    expect(valid.success).toBe(true);

    const dupDriver = manualAssignBookingSchema.safeParse({
      assignments: [
        { bookingId: 'bk-1', driverId: 'drv-1', vehicleId: 'veh-1' },
        { bookingId: 'bk-2', driverId: 'drv-1', vehicleId: 'veh-2' },
      ],
    });
    expect(dupDriver.success).toBe(false);

    const dupVehicle = manualAssignBookingSchema.safeParse({
      assignments: [
        { bookingId: 'bk-1', driverId: 'drv-1', vehicleId: 'veh-1' },
        { bookingId: 'bk-2', driverId: 'drv-2', vehicleId: 'veh-1' },
      ],
    });
    expect(dupVehicle.success).toBe(false);
  });

  it('assigns all units in a multi-unit booking package via POST /api/admin/bookings/[id]/manual-assign', async () => {
    mockGetSessionUser.mockResolvedValue(adminUser);
    db.booking.findUnique.mockResolvedValue({
      id: 'bk-1',
      bookingGroupId: 'grp-1',
    });
    db.booking.findMany.mockResolvedValue([
      { id: 'bk-1', bookingGroupId: 'grp-1' },
      { id: 'bk-2', bookingGroupId: 'grp-1' },
    ]);
    mockManualAssignBooking
      .mockResolvedValueOnce({ id: 'bk-1', driverId: 'drv-1', vehicleId: 'veh-1', status: BookingStatus.DRIVER_ASSIGNED })
      .mockResolvedValueOnce({ id: 'bk-2', driverId: 'drv-2', vehicleId: 'veh-2', status: BookingStatus.DRIVER_ASSIGNED });

    const req = new NextRequest('http://localhost/api/admin/bookings/bk-1/manual-assign', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        assignments: [
          { bookingId: 'bk-1', driverId: 'drv-1', vehicleId: 'veh-1' },
          { bookingId: 'bk-2', driverId: 'drv-2', vehicleId: 'veh-2' },
        ],
      }),
    });

    const res = await manualAssignRoute(req, { params: Promise.resolve({ id: 'bk-1' }) });
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(json.success).toBe(true);
    expect(json.assignedCount).toBe(2);
    expect(json.assignedUnits).toHaveLength(2);
    expect(mockManualAssignBooking).toHaveBeenCalledTimes(2);
    expect(mockManualAssignBooking).toHaveBeenNthCalledWith(
      1,
      adminUser.id,
      'bk-1',
      'drv-1',
      expect.objectContaining({ actorUserId: adminUser.id }),
      'veh-1',
    );
    expect(mockManualAssignBooking).toHaveBeenNthCalledWith(
      2,
      adminUser.id,
      'bk-2',
      'drv-2',
      expect.objectContaining({ actorUserId: adminUser.id }),
      'veh-2',
    );
  });
});
