import { NextResponse } from 'next/server';
import { getSessionUser } from '@/lib/auth-guard';
import { prisma } from '@/lib/prisma';
import { getOrSetCached } from '@/lib/server-cache';

export const dynamic = 'force-dynamic';

// KCIC Operational Stations fallback master data (name-based codes, no numeric codes)
const DEFAULT_FALLBACK_LOCATIONS = [
  { id: 'loc-halim', name: 'Halim', code: 'Halim', latitude: -6.2443, longitude: 106.8863, isActive: true },
  { id: 'loc-karawang', name: 'Karawang', code: 'Karawang', latitude: -6.3712, longitude: 107.2885, isActive: true },
  { id: 'loc-padalarang', name: 'Padalarang', code: 'Padalarang', latitude: -6.8407, longitude: 107.4988, isActive: true },
  { id: 'loc-tegalluar-station', name: 'Tegalluar Station', code: 'Tegalluar Station', latitude: -6.9644, longitude: 107.7126, isActive: true },
];

type LocationRow = {
  id: string;
  name: string;
  code: string;
  latitude: number | null;
  longitude: number | null;
  isActive: boolean;
};

const LOCATIONS_CACHE_NAMESPACE = 'locations';
const LOCATIONS_CACHE_SUBKEY = 'active';
const LOCATIONS_CACHE_TTL_MS = 300_000; // 5 min
const CACHE_CONTROL_HEADER = 'private, max-age=60, stale-while-revalidate=300';

export async function GET() {
  try {
    try {
      await getSessionUser();
    } catch {
      // Non-fatal: reading public operational locations does not block on transient auth hiccups
    }

    const locations = await getOrSetCached<LocationRow[]>(
      LOCATIONS_CACHE_NAMESPACE,
      LOCATIONS_CACHE_SUBKEY,
      LOCATIONS_CACHE_TTL_MS,
      () =>
        prisma.location.findMany({
          where: { isActive: true },
          select: {
            id: true,
            name: true,
            code: true,
            latitude: true,
            longitude: true,
            isActive: true,
          },
          orderBy: { name: 'asc' },
        }),
      // Only cache a real DB hit — never an empty/fallback list.
      { shouldCache: (rows) => Array.isArray(rows) && rows.length > 0 },
    );

    const data = locations && locations.length > 0 ? locations : DEFAULT_FALLBACK_LOCATIONS;

    return NextResponse.json(
      { success: true, data },
      { status: 200, headers: { 'Cache-Control': CACHE_CONTROL_HEADER } },
    );
  } catch (error: unknown) {
    console.error('[Locations API Error]:', error);
    // Never crash with HTTP 500: return fallback operational locations
    return NextResponse.json({ success: true, data: DEFAULT_FALLBACK_LOCATIONS }, { status: 200 });
  }
}