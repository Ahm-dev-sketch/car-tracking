import bcrypt from 'bcryptjs';
import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getSessionUser: vi.fn(),
  userFindUnique: vi.fn(),
  userUpdate: vi.fn(),
  logAuditEvent: vi.fn(),
}));

vi.mock('@/lib/auth-guard', () => ({
  getSessionUser: mocks.getSessionUser,
}));

vi.mock('@/lib/prisma', () => ({
  prisma: {
    user: {
      findUnique: mocks.userFindUnique,
      update: mocks.userUpdate,
    },
  },
}));

vi.mock('@/server/audit', () => ({
  logAuditEvent: mocks.logAuditEvent,
}));

import { POST as changePasswordRoute } from '@/app/api/me/password/route';
import { ApiError } from '@/lib/errors';

function makeRequest(body: Record<string, unknown>, ip = '10.10.1.1') {
  return new NextRequest('http://localhost:3000/api/me/password', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-forwarded-for': ip,
    },
    body: JSON.stringify(body),
  });
}

describe('POST /api/me/password', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.logAuditEvent.mockResolvedValue(undefined);
  });

  it('returns 401 when unauthenticated', async () => {
    mocks.getSessionUser.mockRejectedValue(
      new ApiError(401, 'UNAUTHORIZED', 'Authentication required')
    );

    const res = await changePasswordRoute(
      makeRequest({
        currentPassword: 'old-password',
        newPassword: 'NewPassword2026',
        confirmPassword: 'NewPassword2026',
      }),
      { params: Promise.resolve({}) }
    );

    expect(res.status).toBe(401);
  });

  it('rejects short password, confirmation mismatch, and reusing current password with 400', async () => {
    mocks.getSessionUser.mockResolvedValue({
      id: 'u-val-1',
      email: 'biro.finance@kcic.co.id',
      role: 'USER',
    });

    const shortRes = await changePasswordRoute(
      makeRequest(
        {
          currentPassword: 'OldPassword1',
          newPassword: 'short',
          confirmPassword: 'short',
        },
        '10.10.1.2'
      ),
      { params: Promise.resolve({}) }
    );
    expect(shortRes.status).toBe(400);

    const mismatchRes = await changePasswordRoute(
      makeRequest(
        {
          currentPassword: 'OldPassword1',
          newPassword: 'NewPassword2026',
          confirmPassword: 'DifferentPassword2026',
        },
        '10.10.1.3'
      ),
      { params: Promise.resolve({}) }
    );
    expect(mismatchRes.status).toBe(400);

    const sameRes = await changePasswordRoute(
      makeRequest(
        {
          currentPassword: 'SamePassword2026',
          newPassword: 'SamePassword2026',
          confirmPassword: 'SamePassword2026',
        },
        '10.10.1.4'
      ),
      { params: Promise.resolve({}) }
    );
    expect(sameRes.status).toBe(400);
    expect(mocks.userUpdate).not.toHaveBeenCalled();
  });

  it('rejects incorrect current password with 400 INVALID_CURRENT_PASSWORD', async () => {
    const currentHash = await bcrypt.hash('CorrectOldPw1', 4);
    mocks.getSessionUser.mockResolvedValue({
      id: 'u-wrong-1',
      email: 'biro.secretary@kcic.co.id',
      role: 'USER',
    });
    mocks.userFindUnique.mockResolvedValue({
      id: 'u-wrong-1',
      email: 'biro.secretary@kcic.co.id',
      isActive: true,
      passwordHash: currentHash,
    });

    const res = await changePasswordRoute(
      makeRequest(
        {
          currentPassword: 'WrongPassword1',
          newPassword: 'BrandNewPassword2026',
          confirmPassword: 'BrandNewPassword2026',
        },
        '10.10.1.5'
      ),
      { params: Promise.resolve({}) }
    );

    expect(res.status).toBe(400);
    const json = await res.json();
    expect(json.error?.code).toBe('INVALID_CURRENT_PASSWORD');
    expect(mocks.userUpdate).not.toHaveBeenCalled();
  });

  it('updates password hash cleanly for ADMIN, USER, and DRIVER and logs audit without plaintext password', async () => {
    for (const role of ['ADMIN', 'USER', 'DRIVER'] as const) {
      vi.clearAllMocks();
      const userId = `u-${role.toLowerCase()}-1`;
      const email = `${role.toLowerCase()}.test@kcic.co.id`;
      const currentHash = await bcrypt.hash('InitialSeedPw1', 4);

      mocks.getSessionUser.mockResolvedValue({ id: userId, email, role });
      mocks.userFindUnique.mockResolvedValue({
        id: userId,
        email,
        isActive: true,
        passwordHash: currentHash,
      });

      let savedHash = '';
      mocks.userUpdate.mockImplementation(
        async ({ data }: { data: { passwordHash: string } }) => {
          savedHash = data.passwordHash;
          return { id: userId };
        }
      );

      const newPassword = `Rotated${role}2026!`;
      const res = await changePasswordRoute(
        makeRequest(
          {
            currentPassword: 'InitialSeedPw1',
            newPassword,
            confirmPassword: newPassword,
          },
          `10.10.2.${role.length}`
        ),
        { params: Promise.resolve({}) }
      );

      expect(res.status).toBe(200);
      const json = await res.json();
      expect(json.data).toEqual({ changed: true });

      expect(savedHash).not.toBe(newPassword);
      expect(await bcrypt.compare(newPassword, savedHash)).toBe(true);
      expect(await bcrypt.compare('InitialSeedPw1', savedHash)).toBe(false);

      expect(mocks.logAuditEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          actorUserId: userId,
          action: 'user.password_changed',
          entityType: 'User',
          entityId: userId,
        })
      );
      const auditArg = JSON.stringify(mocks.logAuditEvent.mock.calls[0][0]);
      expect(auditArg).not.toContain('InitialSeedPw1');
      expect(auditArg).not.toContain(newPassword);
    }
  });
});
