import { NextRequest, NextResponse } from 'next/server';
import { RouteHandler } from './errors';

// Distributed rate limiter:
// - Uses Upstash Redis atomic pipeline (INCR + PTTL + PEXPIRE) when UPSTASH_REDIS_REST_URL
//   and UPSTASH_REDIS_REST_TOKEN are configured so limits apply globally across Vercel lambdas.
// - Falls back transparently to bounded per-instance in-memory sliding window when Redis is unavailable.

interface RateLimitEntry {
  timestamps: number[];
  lastActivity: number;
}

const store = new Map<string, RateLimitEntry>();
const MAX_LOCAL_KEYS = 5000;
const REDIS_TIMEOUT_MS = 1200;

let lastSweep = Date.now();
const SWEEP_INTERVAL_MS = 5 * 60 * 1000;

function sweepStaleEntries(): void {
  const now = Date.now();
  if (now - lastSweep < SWEEP_INTERVAL_MS && store.size < MAX_LOCAL_KEYS) return;
  lastSweep = now;
  const maxWindowMs = Math.max(
    ...Object.values(RATE_LIMIT_CONFIG).map((c) => c.windowMs)
  );
  for (const [key, entry] of store) {
    if (now - entry.lastActivity > maxWindowMs) {
      store.delete(key);
    }
  }
  while (store.size >= MAX_LOCAL_KEYS) {
    const oldest = store.keys().next().value;
    if (!oldest) break;
    store.delete(oldest);
  }
}

export interface RateLimitOptions {
  key: string;
  limit: number;
  windowMs: number;
}

export interface RateLimitResult {
  success: boolean;
  remaining: number;
  resetMs: number;
}

export function rateLimit(options: RateLimitOptions): RateLimitResult {
  const now = Date.now();
  const windowStart = now - options.windowMs;

  sweepStaleEntries();

  let entry = store.get(options.key);
  if (!entry) {
    entry = { timestamps: [], lastActivity: now };
    store.set(options.key, entry);
  }
  entry.lastActivity = now;

  entry.timestamps = entry.timestamps.filter((t) => t > windowStart);

  if (entry.timestamps.length >= options.limit) {
    const oldestTimestamp = entry.timestamps[0];
    const resetMs = oldestTimestamp ? oldestTimestamp + options.windowMs - now : options.windowMs;
    return {
      success: false,
      remaining: 0,
      resetMs: Math.max(0, resetMs),
    };
  }

  entry.timestamps.push(now);

  return {
    success: true,
    remaining: options.limit - entry.timestamps.length,
    resetMs: options.windowMs,
  };
}

function getUpstashConfig(): { url: string; token: string } | null {
  const url = process.env.UPSTASH_REDIS_REST_URL?.trim();
  const token = process.env.UPSTASH_REDIS_REST_TOKEN?.trim();
  if (!url || !token) return null;
  return { url: url.replace(/\/+$/, ''), token };
}

/**
 * Distributed fixed-window counter backed by Upstash Redis REST pipeline,
 * with automatic fallback to local sliding-window rateLimit().
 */
export async function rateLimitAsync(options: RateLimitOptions): Promise<RateLimitResult> {
  const cfg = getUpstashConfig();
  if (!cfg) {
    return rateLimit(options);
  }

  const bucket = Math.floor(Date.now() / options.windowMs);
  const redisKey = `rl:v1:${options.key}:${bucket}`;

  try {
    const pipelineRes = await fetch(`${cfg.url}/pipeline`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cfg.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify([
        ['INCR', redisKey],
        ['PTTL', redisKey],
      ]),
      signal:
        typeof AbortSignal !== 'undefined' && 'timeout' in AbortSignal
          ? AbortSignal.timeout(REDIS_TIMEOUT_MS)
          : undefined,
      cache: 'no-store',
    });

    if (!pipelineRes.ok) {
      return rateLimit(options);
    }

    const results = (await pipelineRes.json()) as Array<{ result?: number; error?: string }>;
    const count = Number(results?.[0]?.result ?? 0);
    let pttl = Number(results?.[1]?.result ?? -1);

    if (!Number.isFinite(count) || count <= 0) {
      return rateLimit(options);
    }

    if (count === 1 || pttl < 0) {
      pttl = options.windowMs;
      void fetch(`${cfg.url}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${cfg.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(['PEXPIRE', redisKey, String(options.windowMs)]),
        signal:
          typeof AbortSignal !== 'undefined' && 'timeout' in AbortSignal
            ? AbortSignal.timeout(REDIS_TIMEOUT_MS)
            : undefined,
        cache: 'no-store',
      }).catch(() => {});
    }

    if (count > options.limit) {
      return {
        success: false,
        remaining: 0,
        resetMs: Math.max(0, pttl),
      };
    }

    return {
      success: true,
      remaining: Math.max(0, options.limit - count),
      resetMs: Math.max(0, pttl),
    };
  } catch {
    return rateLimit(options);
  }
}

export function resetRateLimitStore(): void {
  store.clear();
}

export const RATE_LIMIT_CONFIG = {
  // Login brute force: 10 attempts per 15 minutes per email+IP
  LOGIN: {
    limit: 10,
    windowMs: 15 * 60 * 1000,
  },
  // Login password-spraying IP cap: 30 attempts per 15 minutes per IP
  LOGIN_IP: {
    limit: 30,
    windowMs: 15 * 60 * 1000,
  },
  // Admin resource mutations: 30 requests per minute
  ADMIN_MUTATION: {
    limit: 30,
    windowMs: 60 * 1000,
  },
  // Assignment endpoints: 30 requests per minute
  ASSIGNMENT: {
    limit: 30,
    windowMs: 60 * 1000,
  },
  // User booking creation: 10 requests per minute
  BOOKING_CREATE: {
    limit: 10,
    windowMs: 60 * 1000,
  },
  // GPS location ingest: 120 requests per minute per driver
  LOCATION_INGEST: {
    limit: 120,
    windowMs: 60 * 1000,
  },
  // Driver session & status mutations: 30 requests per minute
  DRIVER_SESSION: {
    limit: 30,
    windowMs: 60 * 1000,
  },
  DRIVER_STATUS: {
    limit: 30,
    windowMs: 60 * 1000,
  },
  // Trip start/end/abort/arrive mutations: 30 requests per minute
  TRIP_MUTATION: {
    limit: 30,
    windowMs: 60 * 1000,
  },
  // Chat & call signaling mutations
  CHAT_MESSAGE: {
    limit: 60,
    windowMs: 60 * 1000,
  },
  CALL_LOG: {
    limit: 30,
    windowMs: 60 * 1000,
  },
  // Admin Excel export: 10 requests per minute
  REPORT_EXPORT: {
    limit: 10,
    windowMs: 60 * 1000,
  },
  // Nota Dinas / Evidence file upload: 20 requests per minute
  UPLOAD: {
    limit: 20,
    windowMs: 60 * 1000,
  },
  // Reverse geocoding & map URL resolve: 30 requests per minute
  GEOCODE: {
    limit: 30,
    windowMs: 60 * 1000,
  },
  // Self-service password change: 10 requests per 15 minutes
  PASSWORD_CHANGE: {
    limit: 10,
    windowMs: 15 * 60 * 1000,
  },
} as const;

function sanitizeIp(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim().slice(0, 64);
  if (!trimmed || /[\s,;]/.test(trimmed)) return null;
  // Strip port on IPv4:port if present
  if (/^\d{1,3}(\.\d{1,3}){3}:\d+$/.test(trimmed)) {
    return trimmed.split(':')[0];
  }
  return trimmed;
}

/**
 * Extracts client IP preferring platform-verified edge headers (Cloudflare / Vercel / X-Real-IP)
 * and using the rightmost proxy-appended entry of X-Forwarded-For to prevent client header spoofing.
 */
function safeHeader(req: NextRequest | undefined, name: string): string | null {
  try {
    return req?.headers?.get(name) ?? null;
  } catch {
    return null;
  }
}

export function getClientIp(req: NextRequest): string {
  const cfIp = sanitizeIp(safeHeader(req, 'cf-connecting-ip'));
  if (cfIp) return cfIp;

  const vercelIp = sanitizeIp(safeHeader(req, 'x-vercel-forwarded-for')?.split(',').pop());
  if (vercelIp) return vercelIp;

  const realIp = sanitizeIp(safeHeader(req, 'x-real-ip'));
  if (realIp) return realIp;

  const forwarded = safeHeader(req, 'x-forwarded-for');
  if (forwarded) {
    const parts = forwarded.split(',').map((s) => sanitizeIp(s)).filter(Boolean);
    if (parts.length > 0) {
      return parts[parts.length - 1]!;
    }
  }

  return '127.0.0.1';
}

export interface WithRateLimitConfig {
  limit: number;
  windowMs: number;
  keyGenerator?: (req: NextRequest) => Promise<string> | string;
}

export function withRateLimit<T = unknown>(
  handler: RouteHandler<T>,
  config: WithRateLimitConfig
): (req: NextRequest, ctx: T) => Promise<Response> {
  return async (req: NextRequest, ctx: T): Promise<Response> => {
    let key: string;
    if (config.keyGenerator) {
      key = await config.keyGenerator(req);
    } else {
      const ip = getClientIp(req);
      key = `${ip}:${req?.nextUrl?.pathname ?? 'api'}`;
    }

    const result = await rateLimitAsync({
      key,
      limit: config.limit,
      windowMs: config.windowMs,
    });

    if (!result.success) {
      return NextResponse.json(
        {
          error: {
            code: 'RATE_LIMIT_EXCEEDED',
            message: 'Too many requests. Please try again later.',
          },
        },
        {
          status: 429,
          headers: {
            'Retry-After': Math.ceil(result.resetMs / 1000).toString(),
          },
        }
      );
    }

    return handler(req, ctx);
  };
}
