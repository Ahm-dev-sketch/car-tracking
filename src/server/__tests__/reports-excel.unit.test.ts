import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import ExcelJS from 'exceljs';
import fs from 'fs';
import path from 'path';
import { BookingStatus, ServiceType } from '@prisma/client';

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  user: vi.fn(),
  bookingFindMany: vi.fn(),
  getSignedStorageUrl: vi.fn(),
}));

vi.mock('@/auth', () => ({ auth: mocks.auth }));
vi.mock('@/lib/prisma', () => ({
  prisma: {
    user: { findUnique: mocks.user },
    booking: { findMany: mocks.bookingFindMany },
  },
}));
vi.mock('@/server/storage/service', () => ({
  getSignedStorageUrl: mocks.getSignedStorageUrl,
}));

import { GET } from '@/app/api/admin/reports/excel/route';

const PNG_1x1_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
const FIXTURE_PHOTO_DIR = path.join(process.cwd(), 'public', 'uploads', 'nota-dinas');
const FIXTURE_PHOTO_PATH = path.join(
  FIXTURE_PHOTO_DIR,
  'nota-BK-2026-0001-1793933276001-10c5e8e0fd86.jpeg',
);

describe('GET /api/admin/reports/excel', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    fs.rmSync(FIXTURE_PHOTO_PATH, { force: true });
  });

  it('rejects unauthenticated requests with 401', async () => {
    mocks.auth.mockResolvedValue(null);

    const req = new NextRequest('http://localhost:3000/api/admin/reports/excel');
    const res = await GET(req, { params: Promise.resolve({}) });

    expect(res.status).toBe(401);
  });

  it('rejects non-admin users with 403', async () => {
    mocks.auth.mockResolvedValue({ user: { id: 'user-1' } });
    mocks.user.mockResolvedValue({
      id: 'user-1',
      name: 'Regular User',
      email: 'user@test.com',
      isActive: true,
      role: { code: 'USER' },
    });

    const req = new NextRequest('http://localhost:3000/api/admin/reports/excel');
    const res = await GET(req, { params: Promise.resolve({}) });

    expect(res.status).toBe(403);
  });

  it('generates customized Excel file with Komodo Merah styling and Nota Dinas hyperlink', async () => {
    mocks.auth.mockResolvedValue({ user: { id: 'admin-1' } });
    mocks.user.mockResolvedValue({
      id: 'admin-1',
      name: 'Admin KCIC',
      email: 'admin@kcic.co.id',
      isActive: true,
      role: { code: 'ADMIN' },
    });

    const mockBookings = [
      {
        id: 'booking-1',
        bookingNumber: 'KCIC-2026-0001',
        serviceType: ServiceType.DROP_OFF,
        status: BookingStatus.COMPLETED,
        createdAt: new Date('2026-03-10T07:15:00Z'),
        departureAt: new Date('2026-03-10T08:00:00Z'),
        expectedReturnAt: new Date('2026-03-10T11:00:00Z'),
        pickupLocation: 'Stasiun Halim',
        destination: 'Kantor Pusat KCIC',
        purpose: 'Drop Off Tamu Direksi',
        notes: '[Layanan Drop Off]',
        notaDinasUrl: '/uploads/nota-dinas/nota-BK-2026-0001-1793933276001-10c5e8e0fd86.jpeg',
        notaDinasFilename: 'foto-nota.jpeg',
        rejectedReason: null,
        user: {
          id: 'user-1',
          name: 'Budi Santoso',
          email: 'budi@kcic.co.id',
          phone: '08123456789',
        },
        driver: {
          id: 'driver-1',
          user: {
            name: 'Ahmad Supir',
            phone: '08987654321',
          },
        },
        vehicle: {
          id: 'vehicle-1',
          plateNumber: 'B 1234 KC',
          brand: 'Toyota',
          model: 'Innova Zenix',
        },
        operationalLocation: {
          id: 'loc-1',
          name: 'Stasiun Halim Hub',
          code: 'HLM',
        },
        trips: [
          {
            id: 'trip-1',
            distanceMeters: 18500,
            status: 'COMPLETED',
          },
        ],
      },
      {
        id: 'booking-2',
        bookingNumber: 'KCIC-2026-0002',
        serviceType: ServiceType.STANDBY,
        status: BookingStatus.PENDING,
        createdAt: new Date('2026-03-11T08:00:00Z'),
        departureAt: new Date('2026-03-11T09:00:00Z'),
        expectedReturnAt: new Date('2026-03-11T17:00:00Z'),
        pickupLocation: 'Stasiun Tegalluar',
        destination: 'Bandung Area',
        purpose: 'Operasional Lapangan',
        notes: null,
        notaDinasUrl: '/uploads/nota-dinas/dokumen-nota.pdf',
        notaDinasFilename: 'dokumen-nota.pdf',
        rejectedReason: null,
        user: {
          id: 'user-2',
          name: 'Siti Aminah',
          email: 'siti@kcic.co.id',
          phone: '0811223344',
        },
        driver: null,
        vehicle: null,
        operationalLocation: null,
        trips: [],
      },
    ];

    mocks.bookingFindMany.mockResolvedValue(mockBookings);

    fs.mkdirSync(FIXTURE_PHOTO_DIR, { recursive: true });
    fs.writeFileSync(FIXTURE_PHOTO_PATH, Buffer.from(PNG_1x1_BASE64, 'base64'));

    const req = new NextRequest(
      'http://localhost:3000/api/admin/reports/excel?startDate=2026-03-01&endDate=2026-03-31&status=ALL&serviceType=ALL'
    );
    const res = await GET(req, { params: Promise.resolve({}) });

    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toContain('spreadsheetml.sheet');
    expect(res.headers.get('Content-Disposition')).toContain('Laporan_Perjalanan_KCIC_');

    const arrayBuffer = await res.arrayBuffer();
    expect(arrayBuffer.byteLength).toBeGreaterThan(1000);

    // Parse the generated buffer with ExcelJS to assert content
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(arrayBuffer);

    const worksheet = workbook.getWorksheet('Laporan Perjalanan');
    expect(worksheet).toBeDefined();

    // Check title rows
    expect(worksheet?.getCell('A1').value).toContain('PT KERETA CEPAT INDONESIA CHINA');
    expect(worksheet?.getCell('A2').value).toContain('LAPORAN REKAPITULASI');

    // Check header row (row 7)
    expect(worksheet?.getCell('B7').value).toBe('NO. BOOKING');
    expect(worksheet?.getCell('E7').value).toBe('WAKTU PEMESANAN');
    expect(worksheet?.getCell('F7').value).toBe('WAKTU BERANGKAT');
    expect(worksheet?.getCell('Q7').value).toBe('STATUS NOTA DINAS');
    expect(worksheet?.getCell('R7').value).toBe('FOTO NOTA DINAS');

    // Check data row 1 (row 8) - Image embedded
    const bookingNumCell = worksheet?.getCell('B8');
    expect(bookingNumCell?.value).toBe('KCIC-2026-0001');

    const serviceTypeCell = worksheet?.getCell('C8');
    expect(serviceTypeCell?.value).toBe('Drop Off');

    // 2026-03-10T07:15:00Z in Asia/Jakarta (UTC+7) = 10/03/2026, 14:15 WIB
    expect(worksheet?.getCell('E8').value).toContain('14:15 WIB');
    expect(worksheet?.getCell('F8').value).toContain('15:00 WIB');

    const distanceCell = worksheet?.getCell('P8');
    expect(distanceCell?.value).toBe(18.5);

    const notaStatusCell = worksheet?.getCell('Q8');
    expect(notaStatusCell?.value).toBe('Terverifikasi & Selesai');

    // Row height should be expanded for photo
    expect(worksheet?.getRow(8).height).toBe(80);

    // Worksheet should contain embedded image
    const images = worksheet?.getImages();
    expect(images && images.length).toBeGreaterThan(0);

    // Check data row 2 (row 9) - PENDING label + PDF document fallback with link
    expect(worksheet?.getCell('D9').value).toBe('Menunggu Persetujuan Admin');
    const pdfCell = worksheet?.getCell('R9');
    expect(pdfCell?.value).toMatchObject({
      text: expect.stringContaining('dokumen-nota.pdf'),
      hyperlink: expect.stringContaining('/api/bookings/booking-2/nota-dinas/download'),
    });
  });

  it('fetches remote Supabase Storage photos and embeds them as clickable images', async () => {
    mocks.auth.mockResolvedValue({ user: { id: 'admin-1' } });
    mocks.user.mockResolvedValue({
      id: 'admin-1',
      name: 'Admin KCIC',
      email: 'admin@kcic.co.id',
      isActive: true,
      role: { code: 'ADMIN' },
    });

    // 1x1 transparent PNG buffer
    const mockPngBuffer = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
      'base64'
    );

    const originalFetch = global.fetch;
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      arrayBuffer: () => Promise.resolve(mockPngBuffer.buffer),
    } as unknown as Response);

    try {
      mocks.bookingFindMany.mockResolvedValue([
        {
          id: 'booking-remote',
          bookingNumber: 'KCIC-2026-REMOTE',
          serviceType: ServiceType.DROP_OFF,
          status: BookingStatus.COMPLETED,
          createdAt: new Date('2026-03-10T07:00:00Z'),
          departureAt: new Date('2026-03-10T08:00:00Z'),
          expectedReturnAt: new Date('2026-03-10T11:00:00Z'),
          pickupLocation: 'Stasiun Halim',
          destination: 'Kantor Pusat KCIC',
          purpose: 'Inspeksi Jalur',
          notes: null,
          notaDinasUrl: 'nota-dinas/KCIC-2026-REMOTE/nota-remote.png',
          notaDinasFilename: 'Screenshot (25).png',
          rejectedReason: null,
          user: {
            id: 'user-1',
            name: 'Budi Santoso',
            email: 'budi@kcic.co.id',
            phone: '08123456789',
          },
          driver: null,
          vehicle: null,
          operationalLocation: null,
          trips: [],
        },
      ]);

      mocks.getSignedStorageUrl.mockResolvedValue(
        'https://aisqcrtpmjgqttklm.supabase.co/storage/v1/object/sign/nota-dinas/KCIC-2026-REMOTE/nota-remote.png?token=abc'
      );

      const req = new NextRequest('http://localhost:3000/api/admin/reports/excel');
      const res = await GET(req, { params: Promise.resolve({}) });

      expect(res.status).toBe(200);

      const arrayBuffer = await res.arrayBuffer();
      const workbook = new ExcelJS.Workbook();
      await workbook.xlsx.load(arrayBuffer);

      const worksheet = workbook.getWorksheet('Laporan Perjalanan');
      expect(worksheet).toBeDefined();

      // Row height should be expanded to 80 for embedded photo
      expect(worksheet?.getRow(8).height).toBe(80);

      // Embedded image should be present
      const images = worksheet?.getImages();
      expect(images && images.length).toBeGreaterThan(0);
      expect(mocks.getSignedStorageUrl).toHaveBeenCalledWith(
        'nota-dinas',
        'nota-dinas/KCIC-2026-REMOTE/nota-remote.png',
        60
      );
      expect(global.fetch).toHaveBeenCalledWith(
        'https://aisqcrtpmjgqttklm.supabase.co/storage/v1/object/sign/nota-dinas/KCIC-2026-REMOTE/nota-remote.png?token=abc',
        expect.any(Object)
      );
    } finally {
      global.fetch = originalFetch;
    }
  });

  it('sanitizes formula-like text cells against Excel formula injection and links Supabase PDF via download endpoint', async () => {
    mocks.auth.mockResolvedValue({ user: { id: 'admin-1' } });
    mocks.user.mockResolvedValue({
      id: 'admin-1',
      name: 'Admin KCIC',
      email: 'admin@kcic.co.id',
      isActive: true,
      role: { code: 'ADMIN' },
    });

    mocks.bookingFindMany.mockResolvedValue([
      {
        id: 'booking-formula',
        bookingNumber: 'KCIC-2026-SEC1',
        serviceType: ServiceType.DROP_OFF,
        status: BookingStatus.PENDING_COMPLETION,
        createdAt: new Date('2026-03-10T07:00:00Z'),
        departureAt: new Date('2026-03-10T08:00:00Z'),
        expectedReturnAt: new Date('2026-03-10T11:00:00Z'),
        pickupLocation: '=CMD("calc")',
        destination: '+SUM(1,2)',
        purpose: '@SUM(A1:A2)',
        notes: '-1+1',
        notaDinasUrl: 'KCIC-2026-SEC1/nota-surat.pdf',
        notaDinasFilename: '=evil.pdf',
        rejectedReason: null,
        user: {
          id: 'user-1',
          name: '=HACKER',
          email: 'pic@kcic.co.id',
          phone: '08123456789',
          department: 'IT',
        },
        driver: null,
        vehicle: null,
        operationalLocation: null,
        trips: [],
      },
    ]);

    const req = new NextRequest('http://localhost:3000/api/admin/reports/excel');
    const res = await GET(req, { params: Promise.resolve({}) });
    expect(res.status).toBe(200);

    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(await res.arrayBuffer());
    const worksheet = workbook.getWorksheet('Laporan Perjalanan');

    expect(worksheet?.getCell('J8').value).toBe("'=CMD(\"calc\")");
    expect(worksheet?.getCell('K8').value).toBe("'+SUM(1,2)");
    expect(worksheet?.getCell('L8').value).toBe("'@SUM(A1:A2) | -1+1");
    expect(worksheet?.getCell('H8').value).toBe("'=HACKER (IT)");
    expect(worksheet?.getCell('R8').value).toMatchObject({
      hyperlink: expect.stringContaining('/api/bookings/booking-formula/nota-dinas/download'),
    });
  });
});
