export const FLEET_POOL_PAGE_LIMIT = 100;
export const MAX_FLEET_POOL_PAGES = 20;

export interface FleetPoolVehicle {
  id: string;
  plateNumber: string;
  brand: string;
  model: string;
  status: string;
  homeLocation?: { id: string; name: string; code: string } | null;
  currentOperationalLocation?: { id: string; name: string; code: string } | null;
  currentDriver?: {
    id: string;
    licenseNumber: string;
    user: { id: string; name: string; phone: string };
  } | null;
  updatedAt?: string;
}

interface VehicleListApiResponse {
  data?: unknown;
  pagination?: {
    page?: unknown;
    limit?: unknown;
    total?: unknown;
    totalPages?: unknown;
  };
  error?: {
    code?: string;
    message?: string;
  };
  message?: string;
}

export function buildFleetPoolPageUrl(
  locationFilter: string,
  page: number,
  limit = FLEET_POOL_PAGE_LIMIT
): string {
  const params = new URLSearchParams();
  if (locationFilter) {
    params.set('locationId', locationFilter);
  }
  params.set('page', String(page));
  params.set('limit', String(limit));
  return `/api/vehicles?${params.toString()}`;
}

async function readPoolErrorDetail(res: Response): Promise<string> {
  try {
    const payload = (await res.json()) as VehicleListApiResponse | null;
    if (payload?.error?.message) return payload.error.message;
    if (typeof payload?.message === 'string' && payload.message.trim()) return payload.message;
    if (payload?.error?.code) return payload.error.code;
  } catch {
    // Ignore non-JSON error body and fall back to statusText
  }
  return res.statusText || 'Request failed';
}

export interface FetchFleetPoolOptions {
  locationFilter?: string;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  limit?: number;
  maxPages?: number;
}

/**
 * Fetches all registered vehicles matching the optional hub filter by paginating
 * within `vehicleQuerySchema`'s `max(100)` page limit. Throws on any HTTP or
 * response error so partial pages are never silently treated as complete.
 */
export async function fetchFleetPoolVehicles({
  locationFilter = '',
  signal,
  fetchImpl = fetch,
  limit = FLEET_POOL_PAGE_LIMIT,
  maxPages = MAX_FLEET_POOL_PAGES,
}: FetchFleetPoolOptions = {}): Promise<FleetPoolVehicle[]> {
  const effectiveLimit = Math.max(1, Math.min(Math.floor(limit), FLEET_POOL_PAGE_LIMIT));
  const effectiveMaxPages = Math.max(1, Math.floor(maxPages));
  const byId = new Map<string, FleetPoolVehicle>();

  let page = 1;
  let totalPages = 1;

  while (page <= totalPages) {
    if (signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }

    const url = buildFleetPoolPageUrl(locationFilter, page, effectiveLimit);
    const res = await fetchImpl(url, { signal, cache: 'no-store' });

    if (!res.ok) {
      const detail = await readPoolErrorDetail(res);
      throw new Error(`HTTP ${res.status}: ${detail}`);
    }

    const json = (await res.json()) as VehicleListApiResponse;
    if (!Array.isArray(json?.data)) {
      throw new Error('Invalid vehicle pool payload: expected data array');
    }

    for (const item of json.data as FleetPoolVehicle[]) {
      if (item && typeof item.id === 'string') {
        byId.set(item.id, item);
      }
    }

    const rawTotalPages = Number(json.pagination?.totalPages ?? 1);
    const normalizedTotalPages =
      Number.isFinite(rawTotalPages) && rawTotalPages >= 1
        ? Math.min(Math.floor(rawTotalPages), effectiveMaxPages)
        : 1;
    totalPages = normalizedTotalPages;
    page += 1;
  }

  return Array.from(byId.values());
}
