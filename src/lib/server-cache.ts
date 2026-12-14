/**
 * Dual-layer server cache utility:
 * - L1: Fast per-instance TTL in-memory cache on `globalThis` (survives Next.js dev hot-reloads).
 * - L2 (optional): Upstash Redis REST API when `UPSTASH_REDIS_REST_URL` and
 *   `UPSTASH_REDIS_REST_TOKEN` are set in the environment, enabling shared caching and
 *   atomic O(1) namespace invalidation across all Vercel serverless instances.
 *
 * If Redis env vars are absent or any Redis call fails/times out, all operations fall back
 * transparently to the in-memory TTL store without throwing.
 */

type CacheEntry = { value: unknown; expiresAt: number };

const VERSION_KEY_PREFIX = 'cache:ver:';
const REDIS_TIMEOUT_MS = 1500;
const MAX_LOCAL_ENTRIES = 1000;

const globalCache = globalThis as unknown as {
  __kcicCache?: Map<string, CacheEntry>;
  __kcicCacheVersions?: Map<string, number>;
  __kcicCacheInflight?: Map<string, Promise<unknown>>;
};

function getStore(): Map<string, CacheEntry> {
  if (!globalCache.__kcicCache) {
    globalCache.__kcicCache = new Map<string, CacheEntry>();
  }
  return globalCache.__kcicCache;
}

function getVersionStore(): Map<string, number> {
  if (!globalCache.__kcicCacheVersions) {
    globalCache.__kcicCacheVersions = new Map<string, number>();
  }
  return globalCache.__kcicCacheVersions;
}

function getInflightStore(): Map<string, Promise<unknown>> {
  if (!globalCache.__kcicCacheInflight) {
    globalCache.__kcicCacheInflight = new Map<string, Promise<unknown>>();
  }
  return globalCache.__kcicCacheInflight;
}

interface UpstashConfig {
  url: string;
  token: string;
}

function getUpstashConfig(): UpstashConfig | null {
  const url = process.env.UPSTASH_REDIS_REST_URL?.trim();
  const token = process.env.UPSTASH_REDIS_REST_TOKEN?.trim();
  if (!url || !token) {
    return null;
  }
  return { url: url.replace(/\/+$/, ''), token };
}

export function isRedisConfigured(): boolean {
  return getUpstashConfig() !== null;
}

async function execRedisCommand<T = unknown>(command: string[]): Promise<T | undefined> {
  const cfg = getUpstashConfig();
  if (!cfg) {
    return undefined;
  }

  try {
    const response = await fetch(cfg.url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cfg.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(command),
      signal: typeof AbortSignal !== 'undefined' && 'timeout' in AbortSignal
        ? AbortSignal.timeout(REDIS_TIMEOUT_MS)
        : undefined,
      cache: 'no-store',
    });

    if (!response.ok) {
      return undefined;
    }

    const payload = (await response.json()) as { result?: T; error?: string };
    if (payload.error) {
      return undefined;
    }
    return payload.result;
  } catch {
    // Never fail an application request due to cache backend unavailability.
    return undefined;
  }
}

function pruneStoreIfNeeded(store: Map<string, CacheEntry>, now: number): void {
  if (store.size < MAX_LOCAL_ENTRIES) {
    return;
  }
  for (const [k, entry] of store.entries()) {
    if (entry.expiresAt <= now) {
      store.delete(k);
    }
  }
  // If still full, evict oldest entries (Map preserves insertion order).
  while (store.size >= MAX_LOCAL_ENTRIES) {
    const oldestKey = store.keys().next().value;
    if (!oldestKey) break;
    store.delete(oldestKey);
  }
}

/**
 * Synchronous in-memory read. Preserved for low-latency sync paths such as dispatch sweep cooldown.
 */
export function getCached<T>(key: string): T | undefined {
  const store = getStore();
  const entry = store.get(key);
  if (!entry) {
    return undefined;
  }
  if (entry.expiresAt <= Date.now()) {
    store.delete(key);
    return undefined;
  }
  return entry.value as T;
}

/**
 * Synchronous in-memory write. If `ttlMs <= 0`, removes any existing entry instead of storing.
 */
export function setCached<T>(key: string, value: T, ttlMs: number): void {
  const store = getStore();
  if (ttlMs <= 0) {
    store.delete(key);
    return;
  }
  const now = Date.now();
  pruneStoreIfNeeded(store, now);
  store.set(key, { value, expiresAt: now + ttlMs });
}

/**
 * Async cache read. When Upstash Redis is configured, reads from Redis first for cross-instance
 * consistency and falls back to the local TTL Map on error or when Redis is unconfigured.
 */
export async function getCachedAsync<T>(key: string): Promise<T | undefined> {
  if (isRedisConfigured()) {
    const raw = await execRedisCommand<string | null>(['GET', key]);
    if (typeof raw === 'string') {
      try {
        return JSON.parse(raw) as T;
      } catch {
        // Ignore corrupted JSON entry
      }
    } else if (raw === null) {
      // Confirmed Redis miss: ensure stale local L1 does not mask external invalidation
      getStore().delete(key);
      return undefined;
    }
  }
  return getCached<T>(key);
}

/**
 * Async cache write to both local TTL store and Upstash Redis (when configured).
 */
export async function setCachedAsync<T>(key: string, value: T, ttlMs: number): Promise<void> {
  setCached(key, value, ttlMs);
  if (ttlMs <= 0 || !isRedisConfigured()) {
    return;
  }
  const ttlSeconds = Math.max(1, Math.ceil(ttlMs / 1000));
  try {
    const serialized = JSON.stringify(value);
    await execRedisCommand(['SET', key, serialized, 'EX', String(ttlSeconds)]);
  } catch {
    // Non-fatal: L1 still holds the entry
  }
}

async function getNamespaceVersion(namespace: string): Promise<number> {
  const localVersion = getVersionStore().get(namespace) ?? 0;
  if (!isRedisConfigured()) {
    return localVersion;
  }
  const remoteRaw = await execRedisCommand<string | number | null>([
    'GET',
    `${VERSION_KEY_PREFIX}${namespace}`,
  ]);
  if (remoteRaw === undefined || remoteRaw === null) {
    return localVersion;
  }
  const parsed = Number(remoteRaw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : localVersion;
}

export function buildVersionedCacheKey(namespace: string, subkey: string, version: number): string {
  return `${namespace}:v${version}:${subkey}`;
}

/**
 * Read-through versioned cache helper with in-flight request coalescing per key.
 * Only caches when `loader()` resolves cleanly and `shouldCache(value)` returns true.
 */
export async function getOrSetCached<T>(
  namespace: string,
  subkey: string,
  ttlMs: number,
  loader: () => Promise<T>,
  options?: { shouldCache?: (value: T) => boolean }
): Promise<T> {
  const version = await getNamespaceVersion(namespace);
  const fullKey = buildVersionedCacheKey(namespace, subkey, version);

  const cached = await getCachedAsync<T>(fullKey);
  if (cached !== undefined) {
    return cached;
  }

  const inflightStore = getInflightStore();
  const existingFlight = inflightStore.get(fullKey) as Promise<T> | undefined;
  if (existingFlight) {
    return existingFlight;
  }

  const flight = (async () => {
    const fresh = await loader();
    const shouldCache = options?.shouldCache ? options.shouldCache(fresh) : fresh !== undefined;
    if (shouldCache) {
      await setCachedAsync(fullKey, fresh, ttlMs);
    }
    return fresh;
  })();

  inflightStore.set(fullKey, flight);
  try {
    return await flight;
  } finally {
    inflightStore.delete(fullKey);
  }
}

/**
 * Invalidate an exact cache key in both local L1 memory and Upstash Redis.
 */
export async function invalidateCache(key: string): Promise<void> {
  getStore().delete(key);
  if (isRedisConfigured()) {
    await execRedisCommand(['DEL', key]);
  }
}

/**
 * Invalidate all entries under a logical namespace or key prefix (e.g. 'vehicles', 'drivers', 'locations').
 * Uses O(1) version bumps locally and via Redis `INCR` so all serverless instances drop stale entries immediately.
 */
export async function invalidateCachePrefix(prefix: string): Promise<void> {
  const store = getStore();
  for (const key of store.keys()) {
    if (key === prefix || key.startsWith(`${prefix}:`)) {
      store.delete(key);
    }
  }

  const versionStore = getVersionStore();
  versionStore.set(prefix, (versionStore.get(prefix) ?? 0) + 1);

  if (isRedisConfigured()) {
    await execRedisCommand(['INCR', `${VERSION_KEY_PREFIX}${prefix}`]);
  }
}

export const invalidateCacheByPrefix = invalidateCachePrefix;

/**
 * Best-effort distributed cooldown lock for background sweeps / stale markers.
 * Fast-paths via local L1 cooldown first so warm containers avoid redundant Redis calls,
 * then coordinates across Vercel serverless instances with Redis `SET ... PX ... NX` when configured.
 */
export async function tryAcquireDistributedLock(key: string, ttlMs: number): Promise<boolean> {
  if (ttlMs <= 0) return true;
  if (getCached<boolean>(key)) {
    return false;
  }

  if (isRedisConfigured()) {
    const acquired = await execRedisCommand<string | null>([
      'SET',
      key,
      '1',
      'PX',
      String(ttlMs),
      'NX',
    ]);
    if (acquired === 'OK') {
      setCached(key, true, ttlMs);
      return true;
    }
    if (acquired === null) {
      setCached(key, true, Math.min(ttlMs, 5_000));
      return false;
    }
    // undefined means Redis timed out/errored — fall through to local L1 cooldown
  }

  setCached(key, true, ttlMs);
  return true;
}

/**
 * Clear all local cache state and version counters (primarily intended for automated tests).
 */
export function clearServerCache(): void {
  getStore().clear();
  getVersionStore().clear();
  getInflightStore().clear();
}
