import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  const delegate = () => ({
    findUnique: vi.fn(),
    findFirst: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
  });
  return {
    db: {
      user: delegate(),
      role: delegate(),
      driver: delegate(),
    },
    transaction: vi.fn(),
    audit: vi.fn(),
  };
});

vi.mock('@/lib/prisma', () => ({
  prisma: { ...mocks.db, $transaction: mocks.transaction },
}));
vi.mock('@/server/audit', () => ({ logAuditEvent: mocks.audit }));

import { NextRequest } from 'next/server';
import { ApiError, withErrorHandling } from '@/lib/errors';
import { updateUser } from '../users/service';

beforeEach(() => {
  vi.resetAllMocks();
});

describe('withErrorHandling forwards errorCode', () => {
  it('adds errorCode as a top-level sibling of error', async () => {
    const handler = withErrorHandling(async () => {
      throw new ApiError(409, 'ACTIVE_BOOKING', 'Resolve assigned bookings before deactivating the driver');
    });

    const res = await handler({} as NextRequest, {});
    const body = await res.json();

    expect(res.status).toBe(409);
    expect(body.errorCode).toBe('ACTIVE_BOOKING');
    expect(body.error.code).toBe('ACTIVE_BOOKING');
    expect(body.error.message).toBe('Resolve assigned bookings before deactivating the driver');
  });

  it('maps malformed JSON SyntaxError to 400 INVALID_JSON instead of 500', async () => {
    const handler = withErrorHandling(async () => {
      JSON.parse('{invalid-json');
      return new Response('ok');
    });

    const res = await handler({} as NextRequest, {});
    const body = await res.json();

    expect(res.status).toBe(400);
    expect(body.errorCode).toBe('INVALID_JSON');
    expect(body.error.code).toBe('INVALID_JSON');
  });
});

describe('updateUser self-deactivation guard', () => {
  it('rejects deactivating your own account before any mutation', async () => {
    mocks.db.user.findUnique.mockResolvedValue({ id: 'user-1', role: { code: 'ADMIN' } });

    await expect(
      updateUser('user-1', { isActive: false }, { actorUserId: 'user-1' })
    ).rejects.toMatchObject({ code: 'CANNOT_DEACTIVATE_SELF', status: 409 });

    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.db.user.update).not.toHaveBeenCalled();
  });
});
