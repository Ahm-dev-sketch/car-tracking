import fs from 'node:fs';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '@/lib/errors';

const mocks = vi.hoisted(() => ({
  getSessionUser: vi.fn(),
  requireRole: vi.fn((user: { role?: string } | null, ...roles: string[]) => {
    if (!user || (roles.length > 0 && !roles.includes(user.role ?? ''))) {
      throw new ApiError(403, 'FORBIDDEN', 'Forbidden');
    }
    return user;
  }),
  listBookings: vi.fn(),
  listTrips: vi.fn(),
  getLiveTracking: vi.fn(),
  dispatchSweep: vi.fn(),
  driverFindUnique: vi.fn(),
  tripFindFirst: vi.fn(),
  driverSessionFindFirst: vi.fn(),
}));

vi.mock('@/lib/auth-guard', () => ({
  getSessionUser: mocks.getSessionUser,
  requireRole: mocks.requireRole,
}));
vi.mock('@/lib/rate-limit', () => ({
  RATE_LIMIT_CONFIG: { BOOKING_CREATE: {}, TRIP_MUTATION: {} },
  withRateLimit: (handler: unknown) => handler,
  getClientIp: () => '127.0.0.1',
}));
vi.mock('@/server/bookings/service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/server/bookings/service')>();
  return {
    ...actual,
    listBookings: mocks.listBookings,
  };
});
vi.mock('@/server/trips/service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/server/trips/service')>();
  return {
    ...actual,
    listTrips: mocks.listTrips,
  };
});
vi.mock('@/server/tracking/service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/server/tracking/service')>();
  return {
    ...actual,
    getLiveTracking: mocks.getLiveTracking,
  };
});
vi.mock('@/server/dispatch/service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/server/dispatch/service')>();
  return {
    ...actual,
    dispatchSweep: mocks.dispatchSweep,
  };
});
vi.mock('@/lib/prisma', () => ({
  prisma: {
    driver: { findUnique: mocks.driverFindUnique },
    trip: { findFirst: mocks.tripFindFirst },
    driverSession: { findFirst: mocks.driverSessionFindFirst },
  },
}));

import { GET as getBookingsRoute } from '@/app/api/bookings/route';
import { GET as getTripsRoute } from '@/app/api/trips/route';
import { GET as getLiveTrackingRoute } from '@/app/api/tracking/live/route';
import { GET as getTrackingConfigRoute } from '@/app/api/tracking/config/route';
import { onExplicitLogout } from '@/lib/auth-lifecycle';
import {
  clearClientApiCache,
  fetchDeduplicated,
} from '@/lib/client-api-cache';
import { OUTBOX_STORAGE_KEY, SNAPSHOT_PREFIX, TRIP_ID_MAP_KEY } from '@/lib/offline-sync';
import { sanitizeExcelCell } from '@/lib/excel-sanitize';

describe('Pre-publication audit hardening regressions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearClientApiCache();
    mocks.dispatchSweep.mockResolvedValue({ sweptAt: new Date().toISOString() });
  });

  it('GET /api/bookings returns 401/500 on failures instead of silent 200 empty data', async () => {
    mocks.getSessionUser.mockRejectedValueOnce(new ApiError(401, 'UNAUTHORIZED', 'Authentication required'));
    const unauthRes = await getBookingsRoute(new NextRequest('https://example.test/api/bookings'), undefined);
    expect(unauthRes.status).toBe(401);

    mocks.getSessionUser.mockResolvedValueOnce({ id: 'u-1', role: 'USER' });
    mocks.listBookings.mockRejectedValueOnce(new Error('DB connection lost'));
    const errRes = await getBookingsRoute(new NextRequest('https://example.test/api/bookings'), undefined);
    expect(errRes.status).toBe(500);
  });

  it('GET /api/trips returns 401 for unauth, 403 for USER, and 500 on DB errors (never 200)', async () => {
    mocks.getSessionUser.mockRejectedValueOnce(new ApiError(401, 'UNAUTHORIZED', 'Authentication required'));
    const unauthRes = await getTripsRoute(new NextRequest('https://example.test/api/trips'), undefined);
    expect(unauthRes.status).toBe(401);

    mocks.getSessionUser.mockResolvedValueOnce({ id: 'u-1', role: 'USER' });
    const forbiddenRes = await getTripsRoute(new NextRequest('https://example.test/api/trips'), undefined);
    expect(forbiddenRes.status).toBe(403);

    mocks.getSessionUser.mockResolvedValueOnce({ id: 'admin-1', role: 'ADMIN' });
    mocks.listTrips.mockRejectedValueOnce(new Error('DB failure'));
    const errRes = await getTripsRoute(new NextRequest('https://example.test/api/trips'), undefined);
    expect(errRes.status).toBe(500);
  });

  it('GET /api/tracking/live propagates DB errors with 500 instead of wiping client markers with 200', async () => {
    mocks.getSessionUser.mockResolvedValueOnce({ id: 'admin-1', role: 'ADMIN' });
    mocks.getLiveTracking.mockRejectedValueOnce(new Error('Pool exhausted'));

    const res = await getLiveTrackingRoute(new NextRequest('https://example.test/api/tracking/live'), undefined);
    expect(res.status).toBe(500);
  });

  it('GET /api/tracking/config sets Cache-Control: private, no-store', async () => {
    mocks.getSessionUser.mockResolvedValueOnce({ id: 'u-1', role: 'USER' });

    const res = await getTrackingConfigRoute(new NextRequest('https://example.test/api/tracking/config'), undefined);
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
  });

  it('onExplicitLogout wipes snapshots, offline outbox, trip map, and in-memory client API cache', async () => {
    const store = new Map<string, string>([
      [`${SNAPSHOT_PREFIX}user_bookings`, '[{"id":"b-1"}]'],
      [OUTBOX_STORAGE_KEY, '[{"id":"act-1"}]'],
      [TRIP_ID_MAP_KEY, '{"tmp-1":"real-1"}'],
      ['kcic_last_user_id', 'user-1'],
      ['unrelated_pref', 'keep'],
    ]);
    const fakeStorage = {
      get length() {
        return store.size;
      },
      key: (i: number) => [...store.keys()][i] ?? null,
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
      removeItem: (k: string) => {
        store.delete(k);
      },
      clear: () => store.clear(),
    } as unknown as Storage;

    vi.stubGlobal('window', { localStorage: fakeStorage, sessionStorage: fakeStorage });
    try {
      const fetcher = vi.fn().mockResolvedValueOnce(['hub-1']).mockResolvedValueOnce(['hub-2']);
      expect(await fetchDeduplicated('locations:active', fetcher, { ttlMs: 60_000 })).toEqual(['hub-1']);

      onExplicitLogout();

      expect(store.has(`${SNAPSHOT_PREFIX}user_bookings`)).toBe(false);
      expect(store.has(OUTBOX_STORAGE_KEY)).toBe(false);
      expect(store.has(TRIP_ID_MAP_KEY)).toBe(false);
      expect(store.has('kcic_last_user_id')).toBe(false);
      expect(store.get('unrelated_pref')).toBe('keep');

      // In-memory client cache was cleared so next fetch invokes fetcher again
      expect(await fetchDeduplicated('locations:active', fetcher, { ttlMs: 60_000 })).toEqual(['hub-2']);
      expect(fetcher).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('BookingModal calls stopSubmitting() on validation failures and enforces MAX_BOOKING_UNITS = 20', () => {
    const source = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/booking/BookingModal.tsx'),
      'utf8'
    );
    const submitStart = source.indexOf('const handleSubmit =');
    const validationStart = source.indexOf('if (!operationalLocationId)', submitStart);
    const submitEnd = source.indexOf('const enqueueAsOffline =', submitStart);
    expect(submitStart).toBeGreaterThan(-1);
    expect(validationStart).toBeGreaterThan(submitStart);
    expect(submitEnd).toBeGreaterThan(validationStart);

    const validationSection = source.slice(validationStart, submitEnd);
    expect(validationSection).not.toContain('setIsSubmitting(false)');
    expect(validationSection).toContain('stopSubmitting()');
    expect(source).toContain('const MAX_BOOKING_UNITS = 20');
  });

  it('sanitizeExcelCell neutralizes formula prefixes while leaving safe values intact', () => {
    expect(sanitizeExcelCell('=CMD("calc")')).toBe("'=CMD(\"calc\")");
    expect(sanitizeExcelCell('+1+2')).toBe("'+1+2");
    expect(sanitizeExcelCell('@SUM(A1)')).toBe("'@SUM(A1)");
    expect(sanitizeExcelCell('-2+3')).toBe("'-2+3");
    expect(sanitizeExcelCell('-')).toBe('-');
    expect(sanitizeExcelCell('Stasiun Halim')).toBe('Stasiun Halim');
    expect(sanitizeExcelCell(null)).toBe('-');
  });
});
