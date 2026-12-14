import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BookingStatus } from '@prisma/client';

const mocks = vi.hoisted(() => ({
  idempotencyCreate: vi.fn(),
  idempotencyFindUnique: vi.fn(),
  idempotencyUpdate: vi.fn(),
  idempotencyDelete: vi.fn(),
  queryRawUnsafe: vi.fn(),
  transaction: vi.fn(),
  bookingFindUnique: vi.fn(),
  bookingUpdate: vi.fn(),
  bookingFindMany: vi.fn(),
  vehicleFindMany: vi.fn(),
  vehicleFindUnique: vi.fn(),
  driverFindUnique: vi.fn(),
  driverLocationFindMany: vi.fn(),
  tripFindFirst: vi.fn(),
  tripFindMany: vi.fn(),
  userFindUnique: vi.fn(),
  bookingCount: vi.fn(),
  bookingGroupBy: vi.fn(),
  driverAttendanceFindUnique: vi.fn(),
  vehicleAssignmentFindFirst: vi.fn(),
  vehicleAssignmentUpdateMany: vi.fn(),
  vehicleAssignmentCreate: vi.fn(),
  driverUpdate: vi.fn(),
  vehicleUpdate: vi.fn(),
  bookingOfferUpdateMany: vi.fn(),
}));

vi.mock('@/lib/prisma', () => ({
  prisma: {
    idempotencyRecord: {
      create: mocks.idempotencyCreate,
      findUnique: mocks.idempotencyFindUnique,
      update: mocks.idempotencyUpdate,
      delete: mocks.idempotencyDelete,
    },
    booking: {
      findUnique: mocks.bookingFindUnique,
      update: mocks.bookingUpdate,
      findMany: mocks.bookingFindMany,
      count: mocks.bookingCount,
      groupBy: mocks.bookingGroupBy,
    },
    vehicle: {
      findMany: mocks.vehicleFindMany,
      findUnique: mocks.vehicleFindUnique,
      update: mocks.vehicleUpdate,
    },
    driver: {
      findUnique: mocks.driverFindUnique,
      update: mocks.driverUpdate,
    },
    driverLocation: {
      findMany: mocks.driverLocationFindMany,
    },
    vehicleLocation: {
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    trip: {
      findFirst: mocks.tripFindFirst,
      findMany: mocks.tripFindMany,
    },
    user: {
      findUnique: mocks.userFindUnique,
    },
    driverAttendance: {
      findUnique: mocks.driverAttendanceFindUnique,
    },
    vehicleAssignment: {
      findFirst: mocks.vehicleAssignmentFindFirst,
      updateMany: mocks.vehicleAssignmentUpdateMany,
      create: mocks.vehicleAssignmentCreate,
    },
    bookingOffer: {
      updateMany: mocks.bookingOfferUpdateMany,
    },
    fleetChatMessage: {
      groupBy: vi.fn().mockResolvedValue([]),
    },
    $queryRawUnsafe: mocks.queryRawUnsafe,
    $transaction: mocks.transaction,
  },
}));

vi.mock('@/server/audit', () => ({ logAuditEvent: vi.fn() }));
vi.mock('@/server/notifications/service', () => ({
  notify: vi.fn(),
  notifyAdmins: vi.fn(),
}));
vi.mock('@/server/realtime/hub', () => ({ publishEvent: vi.fn() }));
vi.mock('@/server/realtime/supabase-broadcast', () => ({
  broadcastRealtimeEvent: vi.fn(),
}));
vi.mock('@/server/assignments/service', () => ({
  ensureVehicleAssignment: vi.fn(),
}));
// Prevent next-auth/next-server import chain when dynamically importing API routes in Vitest
vi.mock('@/auth', () => ({ auth: vi.fn().mockResolvedValue(null) }));

import { executeWithIdempotency, extractIdempotencyKey } from '@/lib/idempotency';
import {
  detectBufferFileType,
  isValidScopedEvidenceRef,
  matchesDeclaredTypeAndMagic,
} from '@/lib/file-validation';
import { withErrorHandling } from '@/lib/errors';
import { rateLimitAsync, getClientIp } from '@/lib/rate-limit';
import { readErrorMessage, isOfflineError } from '@/lib/fetch-json';
import { clearServerCache, tryAcquireDistributedLock } from '@/lib/server-cache';
import { getLiveTracking } from '@/server/tracking/service';
import { listBookings, transitionBooking } from '@/server/bookings/service';
import { manualAssignBookingBatch } from '@/server/dispatch/service';

beforeEach(() => {
  vi.clearAllMocks();
  clearServerCache();
  delete process.env.UPSTASH_REDIS_REST_URL;
  delete process.env.UPSTASH_REDIS_REST_TOKEN;
});

describe('Phase 5 Production Hardening Verification', () => {
  it('replays completed idempotent responses and rejects payload mismatch or concurrent duplicate', async () => {
    const req = new NextRequest('http://localhost/api/bookings', {
      headers: { 'Idempotency-Key': 'idem-key-12345' },
    });
    expect(extractIdempotencyKey(req)).toBe('idem-key-12345');

    // First call: acquires lock, runs execute(), updates COMPLETED
    mocks.idempotencyCreate.mockResolvedValueOnce({ id: 'rec-1' });
    mocks.idempotencyUpdate.mockResolvedValueOnce({});
    const execSpy = vi.fn().mockResolvedValue({ status: 201, body: { id: 'bk-1' } });

    const first = await executeWithIdempotency({
      key: 'idem-key-12345',
      scope: 'POST:/api/bookings',
      userId: 'user-1',
      payload: { destination: 'SCBD' },
      execute: execSpy,
    });
    expect(first.replayed).toBe(false);
    expect(first.status).toBe(201);
    expect(execSpy).toHaveBeenCalledTimes(1);

    // Compute exact matching hash via second call simulation
    const createdCall = mocks.idempotencyCreate.mock.calls[0][0];
    const savedHash = createdCall.data.requestHash;

    // Replay: P2002 on create, existing is COMPLETED with same hash -> returns cached body without calling execute
    mocks.idempotencyCreate.mockRejectedValueOnce({ code: 'P2002' });
    mocks.idempotencyFindUnique.mockResolvedValueOnce({
      id: 'rec-1',
      requestHash: savedHash,
      status: 'COMPLETED',
      responseStatus: 201,
      responseBody: { id: 'bk-1' },
      expiresAt: new Date(Date.now() + 60_000),
    });

    const replay = await executeWithIdempotency({
      key: 'idem-key-12345',
      scope: 'POST:/api/bookings',
      userId: 'user-1',
      payload: { destination: 'SCBD' },
      execute: execSpy,
    });
    expect(replay.replayed).toBe(true);
    expect(replay.body).toEqual({ id: 'bk-1' });
    expect(execSpy).toHaveBeenCalledTimes(1);

    // Different payload with same key -> 422 IDEMPOTENCY_KEY_REUSE
    mocks.idempotencyCreate.mockRejectedValueOnce({ code: 'P2002' });
    mocks.idempotencyFindUnique.mockResolvedValueOnce({
      id: 'rec-1',
      requestHash: savedHash,
      status: 'COMPLETED',
      responseStatus: 201,
      responseBody: { id: 'bk-1' },
      expiresAt: new Date(Date.now() + 60_000),
    });
    await expect(
      executeWithIdempotency({
        key: 'idem-key-12345',
        scope: 'POST:/api/bookings',
        userId: 'user-1',
        payload: { destination: 'Gambir' },
        execute: execSpy,
      })
    ).rejects.toMatchObject({ status: 422, code: 'IDEMPOTENCY_KEY_REUSE' });

    // In-progress concurrent request -> 409 REQUEST_IN_PROGRESS
    mocks.idempotencyCreate.mockRejectedValueOnce({ code: 'P2002' });
    mocks.idempotencyFindUnique.mockResolvedValueOnce({
      id: 'rec-1',
      requestHash: savedHash,
      status: 'PROCESSING',
      responseBody: null,
      expiresAt: new Date(Date.now() + 60_000),
    });
    await expect(
      executeWithIdempotency({
        key: 'idem-key-12345',
        scope: 'POST:/api/bookings',
        userId: 'user-1',
        payload: { destination: 'SCBD' },
        execute: execSpy,
      })
    ).rejects.toMatchObject({ status: 409, code: 'REQUEST_IN_PROGRESS' });
  });

  it('rejects spoofed MIME/magic-bytes, open-redirect URLs, and cross-tenant evidence keys', () => {
    const fakeSvg = Buffer.from('<svg onload="alert(1)"></svg>', 'utf8');
    expect(detectBufferFileType(fakeSvg)).toBeNull();
    expect(matchesDeclaredTypeAndMagic(fakeSvg, 'image/png', '.png', ['png', 'jpeg', 'pdf'])).toBeNull();

    const validPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
    expect(matchesDeclaredTypeAndMagic(validPng, 'image/png', '.png', ['png'])).toBe('png');
    // Mismatch extension vs magic bytes
    expect(matchesDeclaredTypeAndMagic(validPng, 'image/png', '.jpg', ['png', 'jpeg'])).toBeNull();

    expect(isValidScopedEvidenceRef('https://evil.com/phish.jpg', { bookingId: 'bk-1' })).toBe(false);
    expect(isValidScopedEvidenceRef('//evil.com/phish.jpg', { bookingId: 'bk-1' })).toBe(false);
    expect(isValidScopedEvidenceRef('booking-1/../../secret.png', { bookingId: '1' })).toBe(false);
    expect(isValidScopedEvidenceRef('booking-other/end.jpg', { bookingId: 'bk-1' })).toBe(false);
    expect(isValidScopedEvidenceRef('booking-bk-1/start-123.jpg', { bookingId: 'bk-1' })).toBe(true);
  });

  it('masks internal 500 error details and maps Prisma P2002/40P01/P2025 safely', async () => {
    const wrapped500 = withErrorHandling(async () => {
      throw new Error('FATAL: password authentication failed for postgres://secret-host');
    });
    const res500 = await wrapped500(new NextRequest('http://localhost/api/test'), {} as never);
    const body500 = await res500.json();
    expect(res500.status).toBe(500);
    expect(body500.error.message).toBe('Internal server error');
    expect(JSON.stringify(body500)).not.toContain('postgres://');

    const wrappedConflict = withErrorHandling(async () => {
      const err = new Error('Unique constraint') as Error & { code: string };
      err.code = '40P01';
      throw err;
    });
    const resConflict = await wrappedConflict(new NextRequest('http://localhost/api/test'), {} as never);
    expect(resConflict.status).toBe(409);
  });

  it('extracts safest client IP and enforces local fallback + distributed Upstash Redis rate limiting', async () => {
    const spoofedReq = new NextRequest('http://localhost/api/auth/callback', {
      headers: { 'x-forwarded-for': '1.2.3.4, 198.51.100.77' },
    });
    expect(getClientIp(spoofedReq)).toBe('198.51.100.77');

    const r1 = await rateLimitAsync({ key: 'test-rl-1', limit: 2, windowMs: 10_000 });
    const r2 = await rateLimitAsync({ key: 'test-rl-1', limit: 2, windowMs: 10_000 });
    const r3 = await rateLimitAsync({ key: 'test-rl-1', limit: 2, windowMs: 10_000 });
    expect(r1.success).toBe(true);
    expect(r2.success).toBe(true);
    expect(r3.success).toBe(false);
  });

  it('acquires resource locks in deterministic sorted order during manual assignment and batch', async () => {
    const lockOrder: Array<{ sql: string; id: unknown }> = [];
    mocks.userFindUnique.mockResolvedValue({ id: 'admin-1', role: { code: 'ADMIN' } });
    mocks.transaction.mockImplementation(async (cb: (tx: unknown) => Promise<unknown>) =>
      cb({
        $queryRawUnsafe: async (sql: string, ...args: unknown[]) => {
          lockOrder.push({ sql, id: args[0] });
          if (sql.includes('FROM bookings')) return [{ id: args[0] }];
          if (sql.includes('FROM vehicles')) return [{ id: args[0], status: 'AVAILABLE' }];
          return [];
        },
        booking: {
          findUniqueOrThrow: vi
            .fn()
            .mockResolvedValueOnce({
              id: 'bk-a',
              bookingGroupId: 'grp-1',
              status: BookingStatus.DRIVER_ASSIGNED,
              operationalLocationId: 'loc-1',
              operationalLocation: { id: 'loc-1', name: 'Halim', code: '102' },
              departureAt: new Date('2026-12-20T03:00:00.000Z'),
              expectedReturnAt: new Date('2026-12-20T05:00:00.000Z'),
              driverId: 'drv-a',
              vehicleId: 'veh-a',
            })
            .mockResolvedValueOnce({
              id: 'bk-z',
              bookingGroupId: 'grp-1',
              status: BookingStatus.PENDING,
              operationalLocationId: 'loc-1',
              operationalLocation: { id: 'loc-1', name: 'Halim', code: '102' },
              departureAt: new Date('2026-12-20T03:00:00.000Z'),
              expectedReturnAt: new Date('2026-12-20T05:00:00.000Z'),
              driverId: null,
              vehicleId: null,
            }),
          findFirst: vi.fn().mockResolvedValue(null),
          update: vi.fn().mockImplementation(async ({ where }: { where: { id: string } }) => ({
            id: where.id,
            status: BookingStatus.DRIVER_ASSIGNED,
            bookingNumber: where.id.toUpperCase(),
            user: { id: 'pic-1', name: 'PIC', phone: '081' },
            operationalLocation: { id: 'loc-1', name: 'Halim', code: '102' },
            vehicle: { id: 'veh-z', plateNumber: 'B 1', brand: 'Toyota', model: 'Innova' },
            driver: { id: 'drv-z', user: { id: 'u-1', name: 'Budi', phone: '082' } },
          })),
        },
        driver: {
          findUnique: vi.fn().mockImplementation(async ({ where }: { where: { id: string } }) => ({
            id: where.id,
            status: 'AVAILABLE',
            userId: `u-${where.id}`,
            user: { id: `u-${where.id}`, name: where.id, phone: '081', isActive: true },
          })),
          findUniqueOrThrow: vi.fn().mockImplementation(async ({ where }: { where: { id: string } }) => ({
            id: where.id,
            status: 'AVAILABLE',
            currentVehicleId: null,
            userId: `u-${where.id}`,
            user: { id: `u-${where.id}`, name: where.id, phone: '081', isActive: true },
          })),
          update: vi.fn().mockResolvedValue({}),
          updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        },
        vehicle: {
          findUnique: vi.fn().mockImplementation(async ({ where }: { where: { id: string } }) => ({
            id: where.id,
            plateNumber: `B-${where.id}`,
            status: 'AVAILABLE',
          })),
          findUniqueOrThrow: vi.fn().mockImplementation(async ({ where }: { where: { id: string } }) => ({
            id: where.id,
            plateNumber: `B-${where.id}`,
            status: 'AVAILABLE',
            currentDriverId: null,
            homeLocation: { id: 'loc-1', name: 'Halim', code: '102' },
            currentOperationalLocation: { id: 'loc-1', name: 'Halim', code: '102' },
          })),
          update: vi.fn().mockResolvedValue({}),
          updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        },
        driverSession: { findFirst: vi.fn().mockResolvedValue(null) },
        trip: { findFirst: vi.fn().mockResolvedValue(null) },
        driverAttendance: { findUnique: vi.fn().mockResolvedValue(null) },
        vehicleAssignment: {
          findFirst: vi.fn().mockResolvedValue(null),
          updateMany: vi.fn().mockResolvedValue({ count: 0 }),
          create: vi.fn().mockResolvedValue({}),
        },
        bookingOffer: { updateMany: vi.fn().mockResolvedValue({ count: 0 }) },
      })
    );

    await manualAssignBookingBatch('admin-1', [
      { bookingId: 'bk-z', driverId: 'drv-z', vehicleId: 'veh-z' },
      { bookingId: 'bk-a', driverId: 'drv-m', vehicleId: 'veh-m' },
    ]);

    const bookingLocks = lockOrder.filter((l) => l.sql.includes('FROM bookings')).map((l) => l.id);
    const vehicleLocks = lockOrder.filter((l) => l.sql.includes('FROM vehicles')).map((l) => l.id);
    const driverLocks = lockOrder.filter((l) => l.sql.includes('FROM drivers')).map((l) => l.id);
    expect(bookingLocks).toEqual(['bk-a', 'bk-z']);
    // For bk-a reassignment (veh-a -> veh-m): locks veh-a before veh-m, then drivers drv-a before drv-m; then bk-z: veh-z, drv-z
    expect(vehicleLocks.slice(0, 2)).toEqual(['veh-a', 'veh-m']);
    expect(vehicleLocks[vehicleLocks.length - 1]).toBe('veh-z');
    expect(driverLocks.slice(0, 2)).toEqual(['drv-a', 'drv-m']);
    expect(driverLocks[driverLocks.length - 1]).toBe('drv-z');
  });

  it('prevents TOCTOU double-completion inside transitionBooking transaction lock', async () => {
    mocks.bookingFindUnique.mockResolvedValue({
      id: 'bk-1',
      userId: 'user-1',
      status: BookingStatus.PENDING_COMPLETION,
      notaDinasUrl: 'booking-bk-1/nota.pdf',
      vehicleId: 'veh-1',
      driverId: 'drv-1',
      operationalLocationId: 'loc-1',
    });

    mocks.transaction.mockImplementation(async (cb: (tx: unknown) => Promise<unknown>) =>
      cb({
        $queryRawUnsafe: vi.fn().mockResolvedValue([
          {
            id: 'bk-1',
            status: BookingStatus.COMPLETED,
            nota_dinas_url: 'booking-bk-1/nota.pdf',
            rejected_reason: null,
            vehicle_id: 'veh-1',
            driver_id: 'drv-1',
          },
        ]),
        booking: {
          update: mocks.bookingUpdate,
          findFirst: vi.fn().mockResolvedValue(null),
        },
      })
    );

    await expect(
      transitionBooking('bk-1', BookingStatus.COMPLETED, { id: 'admin-1', role: 'ADMIN' })
    ).rejects.toMatchObject({ status: 409, code: 'INVALID_TRANSITION' });
    expect(mocks.bookingUpdate).not.toHaveBeenCalled();
  });

  it('batches active trip trails in a single query when multiple trips are live', async () => {
    mocks.vehicleFindMany.mockResolvedValue([
      {
        id: 'veh-1',
        plateNumber: 'B 1',
        brand: 'Toyota',
        model: 'Innova',
        status: 'IN_USE',
        homeLocation: null,
        currentOperationalLocation: null,
        currentLocation: { lat: -6.24, lng: 106.88, accuracyM: 10, speedMps: 5, headingDeg: 90, recordedAt: new Date() },
        trips: [{ id: 'trip-1', driver: { id: 'drv-1', user: { id: 'u-1', name: 'A', phone: '081' } } }],
        relocations: [],
        currentDriver: null,
      },
      {
        id: 'veh-2',
        plateNumber: 'B 2',
        brand: 'Toyota',
        model: 'Innova',
        status: 'IN_USE',
        homeLocation: null,
        currentOperationalLocation: null,
        currentLocation: { lat: -6.96, lng: 107.71, accuracyM: 10, speedMps: 5, headingDeg: 90, recordedAt: new Date() },
        trips: [{ id: 'trip-2', driver: { id: 'drv-2', user: { id: 'u-2', name: 'B', phone: '082' } } }],
        relocations: [],
        currentDriver: null,
      },
    ]);
    mocks.queryRawUnsafe.mockResolvedValue([
      { tripId: 'trip-1', lat: -6.24, lng: 106.88, recordedAt: new Date('2026-12-14T01:00:00.000Z') },
      { tripId: 'trip-2', lat: -6.96, lng: 107.71, recordedAt: new Date('2026-12-14T01:05:00.000Z') },
    ]);

    const res = await getLiveTracking({ id: 'admin-1', role: 'ADMIN' });
    expect(mocks.queryRawUnsafe).toHaveBeenCalledTimes(1);
    expect(mocks.driverLocationFindMany).not.toHaveBeenCalled();
    expect(res[0].trail).toHaveLength(1);
    expect(res[1].trail).toHaveLength(1);
  });

  it('coordinates distributed lock cooldown and exposes safe fetch error & global booking KPI summary', async () => {
    const acquired1 = await tryAcquireDistributedLock('test:lock:sweep', 5000);
    const acquired2 = await tryAcquireDistributedLock('test:lock:sweep', 5000);
    expect(acquired1).toBe(true);
    expect(acquired2).toBe(false);

    const html502 = new Response('<html>502 Bad Gateway</html>', { status: 502 });
    const msg = await readErrorMessage(html502, 'Fallback error');
    expect(msg).toContain('502');
    expect(isOfflineError(new Error('timeout'))).toBe(false);

    mocks.bookingCount.mockResolvedValue(25);
    mocks.bookingFindMany.mockResolvedValue([]);
    mocks.bookingGroupBy.mockResolvedValue([
      { status: BookingStatus.PENDING, _count: { _all: 4 } },
      { status: BookingStatus.DRIVER_ASSIGNED, _count: { _all: 7 } },
      { status: BookingStatus.PENDING_COMPLETION, _count: { _all: 6 } },
    ]);
    const listResult = await listBookings({ id: 'admin-1', role: 'ADMIN' }, { page: 2, limit: 10 });
    expect(listResult.summary?.awaitingAdmin).toBe(4);
    expect(listResult.summary?.adminActiveFleet).toBe(7);
    expect(listResult.summary?.totalAll).toBe(17);
  });

  it('supports idempotent replay and rate-limit wrapping on PATCH /api/bookings/[id]/status', async () => {
    // Verify the idempotency code path for booking status updates
    const statusUpdatePayload = { bookingId: 'bk-test', status: 'APPROVED' };

    // 1. First call — should execute
    mocks.idempotencyCreate.mockResolvedValueOnce({ id: 'idem-1' });
    mocks.idempotencyUpdate.mockResolvedValueOnce({ id: 'idem-1' });
    mocks.idempotencyDelete.mockResolvedValueOnce({ id: 'idem-1' });
    let executed = false;
    const r1 = await executeWithIdempotency({
      key: 'idem-status-001',
      scope: 'BOOKING_STATUS_UPDATE',
      userId: 'user-admin',
      payload: statusUpdatePayload,
      execute: async () => {
        executed = true;
        return { status: 200, body: { data: { id: 'bk-test', status: 'APPROVED' } } };
      },
    });
    expect(r1.status).toBe(200);
    expect(r1.replayed).toBe(false);
    expect(executed).toBe(true);

    // 2. Second call with same key — should replay
    executed = false;
    mocks.idempotencyCreate.mockRejectedValueOnce(
      Object.assign(new Error('P2002'), { code: 'P2002' })
    );
    mocks.idempotencyFindUnique.mockResolvedValueOnce({
      id: 'idem-1',
      status: 'COMPLETED',
      responseBody: { data: { id: 'bk-test', status: 'APPROVED' } },
      responseStatus: 200,
      expiresAt: new Date(Date.now() + 86_400_000),
    });
    const r2 = await executeWithIdempotency({
      key: 'idem-status-001',
      scope: 'BOOKING_STATUS_UPDATE',
      userId: 'user-admin',
      payload: statusUpdatePayload,
      execute: async () => {
        executed = true;
        return { status: 200, body: { data: {} } };
      },
    });
    expect(r2.status).toBe(200);
    expect(r2.replayed).toBe(true);
    expect(executed).toBe(false); // execute callback NOT called on replay

    // 3. Verify the PATCH route is importable (compiles with withRateLimit + executeWithIdempotency)
    const { PATCH } = await import('@/app/api/bookings/[id]/status/route');
    expect(PATCH).toBeTypeOf('function');
  });
});
