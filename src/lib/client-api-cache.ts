import { getSnapshot, saveSnapshot } from '@/lib/offline-sync';

export interface ClientLocationOption {
  id: string;
  name: string;
  code: string;
  latitude?: number | null;
  longitude?: number | null;
}

export interface TrackingConfigSnapshot {
  tripIntervalSec: number;
  idleIntervalSec: number;
  tripHeartbeatSec?: number;
  idleHeartbeatSec?: number;
}

interface CacheEntry {
  data: unknown;
  expiresAt: number;
}

const dataCache = new Map<string, CacheEntry>();
const inflightRequests = new Map<string, Promise<unknown>>();

export const CLIENT_LOCATIONS_TTL_MS = 5 * 60 * 1000; // 5 minutes
export const CLIENT_TRACKING_CONFIG_TTL_MS = 5 * 60 * 1000; // 5 minutes

/**
 * Module-level request deduplication + optional TTL cache.
 * Coalesces simultaneous identical requests across mounted components (e.g. NavBar + MobileDock)
 * and optionally caches resolved data in memory for `ttlMs`.
 */
export async function fetchDeduplicated<T>(
  key: string,
  fetcher: () => Promise<T>,
  options?: { ttlMs?: number; force?: boolean }
): Promise<T> {
  const ttlMs = options?.ttlMs ?? 0;

  if (!options?.force && ttlMs > 0) {
    const existing = dataCache.get(key);
    if (existing && existing.expiresAt > Date.now()) {
      return existing.data as T;
    }
    if (existing) {
      dataCache.delete(key);
    }
  }

  const inflight = inflightRequests.get(key) as Promise<T> | undefined;
  if (inflight) {
    return inflight;
  }

  const promise = (async () => {
    const result = await fetcher();
    if (ttlMs > 0 && result !== undefined) {
      dataCache.set(key, {
        data: result,
        expiresAt: Date.now() + ttlMs,
      });
    }
    return result;
  })();

  inflightRequests.set(key, promise);
  try {
    return await promise;
  } finally {
    inflightRequests.delete(key);
  }
}

export function invalidateClientApiCache(prefix?: string): void {
  if (!prefix) {
    dataCache.clear();
    return;
  }
  for (const key of dataCache.keys()) {
    if (key === prefix || key.startsWith(`${prefix}:`)) {
      dataCache.delete(key);
    }
  }
}

export function clearClientApiCache(): void {
  dataCache.clear();
  inflightRequests.clear();
}

/**
 * Shared client cache + deduplication for static operational hub master list (/api/locations).
 * Keeps locations cached in memory for 5 minutes across navigations and components,
 * with IndexedDB offline snapshot fallback if network fails.
 */
export async function fetchOperationalLocationsCached(options?: {
  force?: boolean;
}): Promise<ClientLocationOption[]> {
  try {
    return await fetchDeduplicated<ClientLocationOption[]>(
      'locations:active',
      async () => {
        const res = await fetch('/api/locations');
        if (!res.ok) {
          throw new Error(`HTTP ${res.status}`);
        }
        const json = await res.json();
        const raw: ClientLocationOption[] = json.data || [];
        const unique = Array.from(
          new Map(raw.map((loc) => [loc.code || loc.name, loc])).values()
        );
        if (unique.length > 0) {
          saveSnapshot('locations_list', unique);
        }
        return unique;
      },
      { ttlMs: CLIENT_LOCATIONS_TTL_MS, force: options?.force }
    );
  } catch {
    const cached = getSnapshot<ClientLocationOption[]>('locations_list');
    return cached ?? [];
  }
}

/**
 * Shared session cache for /api/tracking/config so live maps obey backend tracking intervals
 * without hammering the config endpoint on every route change.
 */
export async function fetchTrackingConfigCached(): Promise<TrackingConfigSnapshot> {
  try {
    return await fetchDeduplicated<TrackingConfigSnapshot>(
      'tracking:config',
      async () => {
        const res = await fetch('/api/tracking/config');
        if (!res.ok) {
          return { tripIntervalSec: 5, idleIntervalSec: 20, tripHeartbeatSec: 15, idleHeartbeatSec: 45 };
        }
        const json = await res.json();
        return {
          tripIntervalSec: Number(json?.config?.tripIntervalSec) || 5,
          idleIntervalSec: Number(json?.config?.idleIntervalSec) || 20,
          tripHeartbeatSec: Number(json?.config?.tripHeartbeatSec) || 15,
          idleHeartbeatSec: Number(json?.config?.idleHeartbeatSec) || 45,
        };
      },
      { ttlMs: CLIENT_TRACKING_CONFIG_TTL_MS }
    );
  } catch {
    return { tripIntervalSec: 5, idleIntervalSec: 20, tripHeartbeatSec: 15, idleHeartbeatSec: 45 };
  }
}
