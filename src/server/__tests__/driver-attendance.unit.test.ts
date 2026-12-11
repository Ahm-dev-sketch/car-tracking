import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import ExcelJS from 'exceljs';
import { AttendanceStatus, BookingStatus, DriverStatus } from '@prisma/client';

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  userFindUnique: vi.fn(),
  driverFindUnique: vi.fn(),
  driverFindUniqueOrThrow: vi.fn(),
  driverFindMany: vi.fn(),
  attendanceFindUnique: vi.fn(),
  attendanceFindMany: vi.fn(),
  attendanceUpsert: vi.fn(),
  bookingFindUniqueOrThrow: vi.fn(),
  bookingFindFirst: vi.fn().mockResolvedValue(null),
  tripFindMany: vi.fn().mockResolvedValue([]),
  tripFindFirst: vi.fn().mockResolvedValue(null),
  queryRawUnsafe: vi.fn(),
  auditCreate: vi.fn().mockResolvedValue({}),
}));

vi.mock('@/auth', () => ({ auth: mocks.auth }));
vi.mock('@/server/notifications/service', () => ({
  notify: vi.fn(),
  notifyAdmins: vi.fn(),
}));
vi.mock('@/lib/prisma', () => {
  const db = {
    user: { findUnique: mocks.userFindUnique },
    driver: {
      findUnique: mocks.driverFindUnique,
      findUniqueOrThrow: mocks.driverFindUniqueOrThrow,
      findMany: mocks.driverFindMany,
      update: vi.fn().mockResolvedValue({}),
    },
    driverAttendance: {
      findUnique: mocks.attendanceFindUnique,
      findMany: mocks.attendanceFindMany,
      upsert: mocks.attendanceUpsert,
    },
    booking: {
      findUniqueOrThrow: mocks.bookingFindUniqueOrThrow,
      findFirst: mocks.bookingFindFirst,
    },
    trip: {
      findMany: mocks.tripFindMany,
      findFirst: mocks.tripFindFirst,
    },
    auditLog: { create: mocks.auditCreate },
    $queryRawUnsafe: mocks.queryRawUnsafe,
  };
  return {
    prisma: {
      ...db,
      $transaction: (fn: (tx: typeof db) => unknown) => fn(db),
    },
  };
});

import { GET as getAttendanceRoute, POST as postAttendanceRoute } from '@/app/api/admin/drivers/attendance/route';
import { POST as bulkPresentRoute } from '@/app/api/admin/drivers/attendance/bulk/route';
import { GET as attendanceExcelRoute } from '@/app/api/admin/drivers/attendance/excel/route';
import { manualAssignBooking } from '@/server/dispatch/service';

describe('Driver Attendance (Admin-only), Assign Guard & 2-Sheet Excel', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('rejects non-admin users from GET/POST attendance with 403', async () => {
    mocks.auth.mockResolvedValue({ user: { id: 'u-driver' } });
    mocks.userFindUnique.mockResolvedValue({
      id: 'u-driver',
      name: 'Pak Budi',
      email: 'driver1@demo.test',
      isActive: true,
      role: { code: 'DRIVER' },
    });

    const req = new NextRequest('http://localhost:3000/api/admin/drivers/attendance?date=2026-12-07');
    const res = await getAttendanceRoute(req, { params: Promise.resolve({}) });
    expect(res.status).toBe(403);
  });

  it('allows Admin to upsert attendance and bulk-mark unmarked drivers PRESENT', async () => {
    mocks.auth.mockResolvedValue({ user: { id: 'admin-1' } });
    mocks.userFindUnique.mockResolvedValue({
      id: 'admin-1',
      name: 'Admin Ops',
      email: 'admin@demo.test',
      isActive: true,
      role: { code: 'ADMIN' },
    });
    mocks.driverFindUnique.mockResolvedValue({
      id: 'drv-1',
      user: { id: 'u-1', name: 'Budi Santoso' },
    });
    mocks.attendanceUpsert.mockResolvedValue({
      id: 'att-1',
      driverId: 'drv-1',
      status: AttendanceStatus.LEAVE,
      notes: 'Cuti tahunan',
      updatedAt: new Date('2026-12-07T03:00:00Z'),
      driver: { user: { id: 'u-1', name: 'Budi Santoso', email: 'driver1@demo.test' } },
      recordedBy: { id: 'admin-1', name: 'Admin Ops', email: 'admin@demo.test' },
    });

    const postReq = new NextRequest('http://localhost:3000/api/admin/drivers/attendance', {
      method: 'POST',
      body: JSON.stringify({
        driverId: 'drv-1',
        date: '2026-12-07',
        status: 'LEAVE',
        notes: 'Cuti tahunan',
      }),
    });
    const postRes = await postAttendanceRoute(postReq, { params: Promise.resolve({}) });
    expect(postRes.status).toBe(200);
    const postJson = await postRes.json();
    expect(postJson.data.status).toBe('LEAVE');
    expect(postJson.data.recordedByName).toBe('Admin Ops');

    // Bulk mark present skips already-recorded drv-1 and marks drv-2
    mocks.driverFindMany.mockResolvedValue([{ id: 'drv-1' }, { id: 'drv-2' }]);
    mocks.attendanceFindMany.mockResolvedValue([{ driverId: 'drv-1' }]);

    const bulkReq = new NextRequest('http://localhost:3000/api/admin/drivers/attendance/bulk', {
      method: 'POST',
      body: JSON.stringify({ date: '2026-12-07' }),
    });
    const bulkRes = await bulkPresentRoute(bulkReq, { params: Promise.resolve({}) });
    expect(bulkRes.status).toBe(200);
    const bulkJson = await bulkRes.json();
    expect(bulkJson.data).toEqual({ updatedCount: 1, skippedCount: 1 });
  });

  it('blocks manualAssignBooking when driver is LEAVE or SICK on booking departure date', async () => {
    mocks.userFindUnique.mockResolvedValue({
      id: 'admin-1',
      name: 'Admin Ops',
      isActive: true,
      role: { code: 'ADMIN' },
    });
    mocks.queryRawUnsafe.mockResolvedValue([{ id: 'bk-1', status: BookingStatus.PENDING }]);
    mocks.bookingFindUniqueOrThrow.mockResolvedValue({
      id: 'bk-1',
      bookingNumber: 'BK-2026-0099',
      status: BookingStatus.PENDING,
      departureAt: new Date('2026-12-07T04:00:00Z'), // 11:00 WIB on 2026-12-07
      expectedReturnAt: new Date('2026-12-07T07:00:00Z'),
      vehicleId: null,
      driverId: null,
      vehiclePreferenceId: null,
    });
    const driverObj = {
      id: 'drv-leave',
      userId: 'u-drv',
      status: DriverStatus.AVAILABLE,
      currentVehicleId: null,
      user: { id: 'u-drv', name: 'Agus', isActive: true },
      sessions: [],
    };
    mocks.driverFindUnique.mockResolvedValue(driverObj);
    mocks.driverFindUniqueOrThrow.mockResolvedValue(driverObj);
    mocks.attendanceFindUnique.mockResolvedValue({
      status: AttendanceStatus.SICK,
      notes: 'Surat dokter',
    });

    await expect(
      manualAssignBooking('admin-1', 'bk-1', 'drv-leave', undefined, 'veh-1')
    ).rejects.toMatchObject({
      status: 409,
      code: 'DRIVER_ATTENDANCE_UNAVAILABLE',
    });
  });

  it('rejects manualAssignBooking when the target driver is OFFLINE', async () => {
    mocks.userFindUnique.mockResolvedValue({
      id: 'admin-1',
      name: 'Admin Ops',
      isActive: true,
      role: { code: 'ADMIN' },
    });
    mocks.queryRawUnsafe.mockResolvedValue([{ id: 'bk-1', status: BookingStatus.PENDING }]);
    mocks.bookingFindUniqueOrThrow.mockResolvedValue({
      id: 'bk-1',
      bookingNumber: 'BK-2026-0100',
      status: BookingStatus.PENDING,
      departureAt: new Date('2026-12-07T04:00:00Z'),
      expectedReturnAt: new Date('2026-12-07T07:00:00Z'),
      vehicleId: null,
      driverId: null,
      vehiclePreferenceId: null,
    });
    const offlineDriver = {
      id: 'drv-offline',
      userId: 'u-drv',
      status: DriverStatus.OFFLINE,
      currentVehicleId: null,
      user: { id: 'u-drv', name: 'Agus', isActive: true },
      sessions: [],
    };
    mocks.driverFindUnique.mockResolvedValue(offlineDriver);
    mocks.driverFindUniqueOrThrow.mockResolvedValue(offlineDriver);

    await expect(
      manualAssignBooking('admin-1', 'bk-1', 'drv-offline', undefined, 'veh-1')
    ).rejects.toMatchObject({
      status: 409,
      code: 'DRIVER_UNAVAILABLE',
    });
  });

  it('generates 2-sheet Excel report (Ringkasan Kehadiran & Log Harian)', async () => {
    mocks.auth.mockResolvedValue({ user: { id: 'admin-1' } });
    mocks.userFindUnique.mockResolvedValue({
      id: 'admin-1',
      name: 'Admin Ops',
      email: 'admin@demo.test',
      isActive: true,
      role: { code: 'ADMIN' },
    });
    mocks.driverFindMany.mockResolvedValue([
      {
        id: 'drv-1',
        user: { id: 'u-1', name: 'Budi Santoso', email: 'driver1@demo.test', phone: '08120001' },
      },
    ]);
    mocks.attendanceFindMany.mockResolvedValue([
      {
        id: 'att-1',
        driverId: 'drv-1',
        date: new Date('2026-12-07T00:00:00.000Z'),
        status: AttendanceStatus.PRESENT,
        notes: 'On time',
        driver: { user: { name: 'Budi Santoso', email: 'driver1@demo.test', phone: '08120001' } },
        recordedBy: { name: 'Admin Ops', email: 'admin@demo.test' },
      },
    ]);
    mocks.tripFindMany.mockResolvedValue([
      {
        driverId: 'drv-1',
        startedAt: new Date('2026-12-07T03:00:00.000Z'),
        distanceMeters: 15000,
        startOdometerKm: 1000,
        endOdometerKm: 1018,
      },
    ]);

    const req = new NextRequest(
      'http://localhost:3000/api/admin/drivers/attendance/excel?preset=custom&startDate=2026-12-07&endDate=2026-12-07'
    );
    const res = await attendanceExcelRoute(req, { params: Promise.resolve({}) });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-disposition')).toContain('Laporan_Kehadiran_Driver_');

    const buf = Buffer.from(await res.arrayBuffer());
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buf as unknown as ExcelJS.Buffer);

    expect(wb.worksheets.map((w) => w.name)).toEqual([
      'Ringkasan Kehadiran',
      'Log Harian',
    ]);

    const summarySheet = wb.getWorksheet('Ringkasan Kehadiran')!;
    expect(summarySheet.getRow(5).getCell(2).value).toBe('Nama Driver');
    expect(summarySheet.getRow(6).getCell(2).value).toBe('Budi Santoso');
    expect(summarySheet.getRow(6).getCell(4).value).toBe(1); // Hadir
    expect(summarySheet.getRow(6).getCell(9).value).toBe(100); // 100%
    expect(summarySheet.getRow(6).getCell(10).value).toBe(1); // 1 Trip
    expect(summarySheet.getRow(6).getCell(11).value).toBe(18); // 1018 - 1000 = 18 KM

    const logSheet = wb.getWorksheet('Log Harian')!;
    expect(logSheet.getRow(5).getCell(1).value).toBe('Tanggal');
    expect(logSheet.getRow(6).getCell(1).value).toBe('2026-12-07');
    expect(logSheet.getRow(6).getCell(4).value).toBe('Hadir');
    expect(logSheet.getRow(6).getCell(6).value).toBe('Admin Ops');
    expect(logSheet.getRow(6).getCell(7).value).toBe(1);
  });
});
