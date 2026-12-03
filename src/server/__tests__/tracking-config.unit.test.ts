import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { ApiError } from '@/lib/errors';

const mocks = vi.hoisted(() => ({
  getSessionUser: vi.fn(),
  driverFindUnique: vi.fn(),
  tripFindFirst: vi.fn(),
  driverSessionFindFirst: vi.fn(),
  encode: vi.fn(),
}));

vi.mock('@/lib/auth-guard', () => ({
  getSessionUser: mocks.getSessionUser,
}));

vi.mock('next-auth/jwt', () => ({
  encode: mocks.encode,
}));

vi.mock('@/lib/prisma', () => ({
  prisma: {
    driver: { findUnique: mocks.driverFindUnique },
    trip: { findFirst: mocks.tripFindFirst },
    driverSession: { findFirst: mocks.driverSessionFindFirst },
  },
}));

import { GET } from '@/app/api/tracking/config/route';

describe('GET /api/tracking/config auth error handling', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('returns 401 JSON without logging FATAL DB ERROR when unauthenticated', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.getSessionUser.mockRejectedValue(new ApiError(401, 'UNAUTHORIZED', 'Authentication required'));

    const res = await GET(new NextRequest('https://example.test/api/tracking/config'), undefined);
    expect(res.status).toBe(401);

    const json = await res.json();
    expect(json.error.code).toBe('UNAUTHORIZED');
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('returns 403 JSON without logging FATAL DB ERROR when account is deactivated', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.getSessionUser.mockRejectedValue(new ApiError(403, 'FORBIDDEN', 'Account is deactivated'));

    const res = await GET(new NextRequest('https://example.test/api/tracking/config'), undefined);
    expect(res.status).toBe(403);

    const json = await res.json();
    expect(json.error.code).toBe('FORBIDDEN');
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('logs FATAL DB ERROR and degrades gracefully on unexpected database failures', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.getSessionUser.mockRejectedValue(new Error('Connection terminated unexpectedly'));

    const res = await GET(new NextRequest('https://example.test/api/tracking/config'), undefined);
    expect(res.status).toBe(200);
    expect(errorSpy).toHaveBeenCalledWith(
      'FATAL DB ERROR [GET /api/tracking/config auth]:',
      expect.any(Error)
    );
  });
});
