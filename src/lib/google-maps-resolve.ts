import { ApiError } from '@/lib/errors';
import {
  isShortLink,
  looksLikeGoogleMapsUrl,
  parseGoogleMapsUrl,
} from '@/lib/google-maps-url';
import type { ResolvedLocation } from '@/lib/google-maps-url';

const SHORT_LINK_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)';
const NOMINATIM_USER_AGENT = 'KCIC-FleetTrack/1.0';

function extractTextQuery(url: string): string | null {
  try {
    const u = new URL(url);
    const q = u.searchParams.get('q');
    if (q && q.trim()) return q.trim();

    const placeMatch = u.pathname.match(/\/maps\/place\/([^/]+)/);
    if (placeMatch && placeMatch[1]) {
      return decodeURIComponent(placeMatch[1].replace(/\+/g, ' ')).trim();
    }

    const searchMatch = u.pathname.match(/\/maps\/search\/([^/]+)/);
    if (searchMatch && searchMatch[1]) {
      return decodeURIComponent(searchMatch[1].replace(/\+/g, ' ')).trim();
    }
    return null;
  } catch {
    return null;
  }
}

interface NominatimHit {
  lat?: string | number;
  lon?: string | number;
  lng?: string | number;
  name?: string;
  display_name?: string;
}

const DEFAULT_LABEL = 'Pinned Location';

function buildGeocodeCandidates(rawQuery: string): string[] {
  const candidates: string[] = [];
  const clean = rawQuery.replace(/\+/g, ' ').trim();
  if (clean) candidates.push(clean);

  const parts = clean.split(/[,–-]/);
  for (const part of parts) {
    const seg = part.trim();
    if (seg.length >= 2 && !candidates.includes(seg)) candidates.push(seg);
  }
  return candidates.slice(0, 6);
}

async function geocodeViaNominatim(
  query: string,
  resolvedUrl: string,
  fetchImpl: typeof fetch
): Promise<ResolvedLocation | null> {
  for (const q of buildGeocodeCandidates(query)) {
    try {
      const url = `https://nominatim.openstreetmap.org/search?format=json&limit=1&q=${encodeURIComponent(q)}`;
      const res = await fetchImpl(url, {
        headers: { 'User-Agent': NOMINATIM_USER_AGENT, Accept: 'application/json' },
      });
      if (!res.ok) continue;
      const data = (await res.json()) as NominatimHit[];
      const first = Array.isArray(data) ? data[0] : undefined;
      const lat = first?.lat !== undefined ? Number(first.lat) : NaN;
      const lngRaw = first?.lon ?? first?.lng;
      const lng = lngRaw !== undefined ? Number(lngRaw) : NaN;
      if (Number.isFinite(lat) && Number.isFinite(lng)) {
        return {
          lat,
          lng,
          label:
            first && first.name && first.name.trim()
              ? first.name
              : first?.display_name ?? DEFAULT_LABEL,
          resolvedUrl,
        };
      }
    } catch {
      // Try next
    }
  }
  return null;
}

const MAX_SHORT_LINK_REDIRECTS = 5;
const FETCH_TIMEOUT_MS = 5000;

function isPrivateOrLocalHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    lower === 'localhost' ||
    lower.endsWith('.localhost') ||
    lower.endsWith('.local') ||
    lower.endsWith('.internal') ||
    lower === '0.0.0.0' ||
    lower === '::1' ||
    lower.startsWith('fc') ||
    lower.startsWith('fd') ||
    lower.startsWith('fe80:')
  ) {
    return true;
  }

  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(lower);
  if (ipv4Match) {
    const a = Number(ipv4Match[1]);
    const b = Number(ipv4Match[2]);
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }

  return false;
}

function isSafeExternalMapsRedirectTarget(candidateUrl: string): boolean {
  try {
    const u = new URL(candidateUrl);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
    if (isPrivateOrLocalHostname(u.hostname)) return false;
    return true;
  } catch {
    return false;
  }
}

export async function resolveMapsLink(
  url: string,
  fetchImpl: typeof fetch
): Promise<ResolvedLocation> {
  if (!looksLikeGoogleMapsUrl(url)) {
    throw new ApiError(400, 'INVALID_URL', 'Only Google Maps URLs are supported');
  }

  let finalUrl = url;
  if (isShortLink(url)) {
    let currentUrl = url;
    for (let hop = 0; hop < MAX_SHORT_LINK_REDIRECTS; hop++) {
      if (!isSafeExternalMapsRedirectTarget(currentUrl)) {
        throw new ApiError(400, 'INVALID_URL', 'Blocked unsafe redirect target');
      }

      let res: Response;
      try {
        res = await fetchImpl(currentUrl, {
          redirect: 'manual',
          headers: { 'User-Agent': SHORT_LINK_USER_AGENT },
          signal:
            typeof AbortSignal !== 'undefined' && 'timeout' in AbortSignal
              ? AbortSignal.timeout(FETCH_TIMEOUT_MS)
              : undefined,
        });
      } catch {
        throw new ApiError(502, 'RESOLVE_FAILED', 'Could not expand short link');
      }

      const status = typeof res.status === 'number' ? res.status : 200;
      const locationHeader =
        res.headers && typeof res.headers.get === 'function' ? res.headers.get('location') : null;

      if (status >= 300 && status < 400 && locationHeader) {
        const nextUrl = new URL(locationHeader, currentUrl).toString();
        if (!isSafeExternalMapsRedirectTarget(nextUrl)) {
          throw new ApiError(400, 'INVALID_URL', 'Blocked unsafe redirect target');
        }
        currentUrl = nextUrl;
        finalUrl = nextUrl;
        continue;
      }

      const expanded = (res as Response & { finalUrl?: string }).finalUrl ?? res.url;
      if (!expanded || !isSafeExternalMapsRedirectTarget(expanded)) {
        throw new ApiError(502, 'RESOLVE_FAILED', 'Could not expand short link');
      }
      finalUrl = expanded;
      break;
    }
  }

  const parsed = parseGoogleMapsUrl(finalUrl);
  if (parsed) {
    return parsed;
  }

  const query = extractTextQuery(finalUrl);
  if (query) {
    const geocoded = await geocodeViaNominatim(query, finalUrl, fetchImpl);
    if (geocoded) {
      return geocoded;
    }
  }

  throw new ApiError(400, 'NO_COORDINATES', 'Could not extract coordinates from this link');
}
