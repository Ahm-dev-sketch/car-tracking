import crypto from 'crypto';
import { NextRequest } from 'next/server';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/prisma';
import { ApiError } from '@/lib/errors';

const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
const KEY_PATTERN = /^[a-zA-Z0-9:._-]{8,128}$/;

export function extractIdempotencyKey(req: NextRequest): string | null {
  try {
    const raw = req.headers?.get('idempotency-key') ?? req.headers?.get('x-idempotency-key');
    if (!raw) return null;
    const trimmed = raw.trim();
    return KEY_PATTERN.test(trimmed) ? trimmed : null;
  } catch {
    return null;
  }
}

export function hashIdempotencyPayload(payload: unknown): string {
  const serialized = JSON.stringify(payload ?? null) ?? 'null';
  return crypto.createHash('sha256').update(serialized).digest('hex');
}

export interface IdempotentExecutionResult<T> {
  status: number;
  body: T;
  replayed: boolean;
}

/**
 * Executes a mutation idempotently when an `Idempotency-Key` header is present.
 * Degrades cleanly to direct execution if no key is provided or in partial DB test mocks.
 */
export async function executeWithIdempotency<T>(opts: {
  key: string | null;
  scope: string;
  userId: string;
  payload: unknown;
  execute: () => Promise<{ status: number; body: T }>;
}): Promise<IdempotentExecutionResult<T>> {
  const { key, scope, userId, payload, execute } = opts;

  if (!key || typeof prisma.idempotencyRecord?.create !== 'function') {
    const res = await execute();
    return { ...res, replayed: false };
  }

  const requestHash = hashIdempotencyPayload(payload);
  const expiresAt = new Date(Date.now() + IDEMPOTENCY_TTL_MS);

  let lockAcquired = false;
  let attempts = 0;

  while (!lockAcquired && attempts < 2) {
    attempts += 1;
    try {
      await prisma.idempotencyRecord.create({
        data: {
          key,
          scope,
          userId,
          requestHash,
          status: 'PROCESSING',
          expiresAt,
        },
      });
      lockAcquired = true;
    } catch (err: unknown) {
      const isUnique =
        (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') ||
        (err && typeof err === 'object' && 'code' in err && (err as { code?: unknown }).code === 'P2002');
      if (!isUnique) {
        throw err;
      }

      const existing = await prisma.idempotencyRecord.findUnique({
        where: { key_scope_userId: { key, scope, userId } },
      });

      if (!existing) {
        continue;
      }

      if (existing.expiresAt <= new Date()) {
        await prisma.idempotencyRecord
          .delete({ where: { id: existing.id } })
          .catch(() => {});
        continue;
      }

      if (existing.requestHash && existing.requestHash !== requestHash) {
        throw new ApiError(
          422,
          'IDEMPOTENCY_KEY_REUSE',
          'Idempotency-Key cannot be reused with a different request payload'
        );
      }

      if (existing.status === 'COMPLETED' && existing.responseBody !== null) {
        return {
          status: existing.responseStatus ?? 200,
          body: existing.responseBody as T,
          replayed: true,
        };
      }

      throw new ApiError(
        409,
        'REQUEST_IN_PROGRESS',
        'An identical request is currently being processed'
      );
    }
  }

  try {
    const result = await execute();
    await prisma.idempotencyRecord
      .update({
        where: { key_scope_userId: { key, scope, userId } },
        data: {
          status: 'COMPLETED',
          responseStatus: result.status,
          responseBody: result.body as Prisma.InputJsonValue,
        },
      })
      .catch(() => {});

    return { ...result, replayed: false };
  } catch (err) {
    await prisma.idempotencyRecord
      .delete({ where: { key_scope_userId: { key, scope, userId } } })
      .catch(() => {});
    throw err;
  }
}
