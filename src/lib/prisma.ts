import pg from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { wrapClientSequentialQueries } from './pg-client-queue';

const globalForPrisma = globalThis as unknown as {
  prisma: PrismaClient | undefined;
  pgPool: pg.Pool | undefined;
};

function getConnectionString(): string {
  try {
    const cf = (globalThis as unknown as Record<symbol, { env?: { HYPERDRIVE?: { connectionString?: string } } }>)[
      Symbol.for('__cloudflare-context__')
    ];
    if (cf?.env?.HYPERDRIVE?.connectionString) {
      return cf.env.HYPERDRIVE.connectionString;
    }
  } catch {
    // ignore
  }

  const globalScope = globalThis as unknown as {
    env?: { HYPERDRIVE?: { connectionString?: string } };
  };

  const hyperdrive =
    globalScope.env?.HYPERDRIVE ||
    (process.env as unknown as { HYPERDRIVE?: { connectionString?: string } })?.HYPERDRIVE;

  if (hyperdrive?.connectionString) {
    return hyperdrive.connectionString;
  }

  return (
    process.env.DATABASE_URL ||
    process.env.POSTGRES_PRISMA_URL ||
    process.env.POSTGRES_URL ||
    process.env.SUPABASE_DATABASE_URL ||
    process.env.DIRECT_URL ||
    ''
  );
}

function createPrismaClient(): PrismaClient {
  const connectionString = getConnectionString();
  if (!connectionString) {
    console.warn(
      '[Prisma Init Warning]: No database connection string found in environment variables (DATABASE_URL, POSTGRES_PRISMA_URL, etc.)'
    );
  }

  const isServerless = process.env.VERCEL === '1' || process.env.NODE_ENV === 'production';
  const configuredMax = Number.parseInt(process.env.PG_POOL_MAX ?? '', 10);
  const poolMax = Number.isFinite(configuredMax) && configuredMax >= 1
    ? Math.min(10, configuredMax)
    : isServerless
      ? 3
      : 5;

  if (
    process.env.VERCEL === '1' &&
    connectionString.includes(':5432/') &&
    !connectionString.includes('pgbouncer=true')
  ) {
    console.warn(
      '[Prisma Pool Warning]: Production Vercel DATABASE_URL uses direct port 5432 without pgbouncer=true. Switch DATABASE_URL to Supabase Transaction Pooler (port 6543, ?pgbouncer=true&connection_limit=1) to prevent connection exhaustion.'
    );
  }

  // Singleton pg.Pool attached to globalThis across warm serverless invocations
  if (!globalForPrisma.pgPool) {
    const pool = new pg.Pool({
      connectionString,
      // Keep max connections tight per lambda (default 3) so concurrent Vercel instances
      // do not exhaust Supabase / Postgres connection limits.
      max: poolMax,
      connectionTimeoutMillis: 12000, // 12s (< client fetchJson 15s) so DB contention fails fast with structured error instead of stalled requests
      idleTimeoutMillis: isServerless ? 10000 : 15000,
      allowExitOnIdle: isServerless,
    });

    // Ensure @prisma/adapter-pg transactions never fire concurrent client.query() on one pg.Client
    // (which triggers pg DeprecationWarning in pg@8 / breaks in pg@9).
    const originalConnect = pool.connect.bind(pool) as (
      callback?: (err: Error | undefined, client: pg.PoolClient | undefined, done: (release?: unknown) => void) => void
    ) => Promise<pg.PoolClient> | void;

    pool.connect = ((
      callback?: (err: Error | undefined, client: pg.PoolClient | undefined, done: (release?: unknown) => void) => void
    ) => {
      if (typeof callback === 'function') {
        return originalConnect((err, client, done) => {
          callback(err, client ? wrapClientSequentialQueries(client) : client, done);
        });
      }
      return (originalConnect() as Promise<pg.PoolClient>).then(wrapClientSequentialQueries);
    }) as typeof pool.connect;

    pool.on('error', (err) => {
      console.warn('[Prisma pg.Pool] Unexpected error on idle client:', err.message);
    });

    globalForPrisma.pgPool = pool;
  }

  const adapter = new PrismaPg(globalForPrisma.pgPool);
  return new PrismaClient({
    adapter,
    log: process.env.NODE_ENV === 'development' ? ['warn', 'error'] : ['error'],
  });
}

// Global database client singleton stored on globalThis across all environments (including production serverless)
export const prisma: PrismaClient = new Proxy({} as PrismaClient, {
  get(_target, prop) {
    if (!globalForPrisma.prisma) {
      globalForPrisma.prisma = createPrismaClient();
    }
    const client = globalForPrisma.prisma;
    const value = (client as unknown as Record<string | symbol, unknown>)[prop];
    return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(client) : value;
  },
});

// Eager initialization on globalThis if connection string is present
if (!globalForPrisma.prisma && (process.env.DATABASE_URL || process.env.POSTGRES_URL)) {
  globalForPrisma.prisma = createPrismaClient();
}
