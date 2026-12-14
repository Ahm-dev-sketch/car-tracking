import { auth } from '@/auth';
import { prisma } from './prisma';
import { ApiError } from './errors';
import { getOrSetCached } from './server-cache';
import type { Session } from 'next-auth';

export interface AuthenticatedUser {
  id: string;
  role: string;
  name?: string | null;
  email?: string | null;
}

const SESSION_USER_CACHE_TTL_MS = 15_000;

export async function getSessionUser(existingSession?: Session | null): Promise<AuthenticatedUser> {
  const session = existingSession !== undefined ? existingSession : await auth();

  if (!session?.user?.id) {
    throw new ApiError(401, 'UNAUTHORIZED', 'Authentication required');
  }

  const userId = session.user.id;
  const loadActiveUser = async (): Promise<AuthenticatedUser | null> => {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        name: true,
        email: true,
        isActive: true,
        role: { select: { code: true } },
      },
    });
    if (!user?.isActive || !user.role?.code) {
      return null;
    }
    return {
      id: user.id,
      role: user.role.code,
      name: user.name,
      email: user.email,
    };
  };

  // Bypass cross-call cache in Vitest so per-test prisma.user mocks remain isolated
  const resolved =
    process.env.VITEST === 'true'
      ? await loadActiveUser()
      : await getOrSetCached('auth-user', userId, SESSION_USER_CACHE_TTL_MS, loadActiveUser, {
          shouldCache: (v) => v !== null,
        });

  if (!resolved) {
    throw new ApiError(401, 'UNAUTHORIZED', 'Authentication required');
  }

  return resolved;
}

export function requireRole(
  sessionOrUser: Session | AuthenticatedUser | null | undefined,
  ...allowedRoles: string[]
): AuthenticatedUser {
  if (!sessionOrUser) {
    throw new ApiError(401, 'UNAUTHORIZED', 'Authentication required');
  }

  const user =
    'user' in sessionOrUser && sessionOrUser.user
      ? (sessionOrUser.user as AuthenticatedUser)
      : (sessionOrUser as AuthenticatedUser);

  if (!user || !user.role) {
    throw new ApiError(403, 'FORBIDDEN', 'Insufficient permissions');
  }

  if (allowedRoles.length > 0 && !allowedRoles.includes(user.role)) {
    throw new ApiError(
      403,
      'FORBIDDEN',
      `Insufficient permissions: required one of [${allowedRoles.join(', ')}]`
    );
  }

  return user;
}
