export const MAX_TRAIL_POINTS = 200;
export const MIN_TRAIL_STEP_METERS = 3;
export const MIN_INTERPOLATION_DISTANCE_METERS = 0.5;
export const MAX_INTERPOLATION_DISTANCE_METERS = 10_000;

export interface TrailPoint {
  lat: number;
  lng: number;
  recordedAt?: string;
}

export function haversineMetersBetween(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number
): number {
  const R = 6_371_000;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLng = ((lng2 - lng1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLng / 2) *
      Math.sin(dLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

function isValidTrailPoint(point: TrailPoint | null | undefined): point is TrailPoint {
  if (!point) return false;
  return (
    Number.isFinite(point.lat) &&
    Number.isFinite(point.lng) &&
    point.lat >= -90 &&
    point.lat <= 90 &&
    point.lng >= -180 &&
    point.lng <= 180
  );
}

/**
 * Sorts breadcrumb coordinates chronologically, deduplicates consecutive stationary points
 * (< MIN_TRAIL_STEP_METERS apart), and keeps at most `maxPoints` recent coordinates.
 */
export function normalizeTrailPoints(
  points: TrailPoint[],
  maxPoints: number = MAX_TRAIL_POINTS
): TrailPoint[] {
  if (!Array.isArray(points) || points.length === 0 || maxPoints <= 0) {
    return [];
  }

  const valid = points.filter(isValidTrailPoint).map((p) => ({
    lat: p.lat,
    lng: p.lng,
    ...(p.recordedAt ? { recordedAt: p.recordedAt } : {}),
  }));

  if (valid.length === 0) return [];

  valid.sort((a, b) => {
    const ta = a.recordedAt ? Date.parse(a.recordedAt) : Number.NaN;
    const tb = b.recordedAt ? Date.parse(b.recordedAt) : Number.NaN;
    if (Number.isFinite(ta) && Number.isFinite(tb)) return ta - tb;
    return 0;
  });

  const compact: TrailPoint[] = [valid[0]];
  for (let i = 1; i < valid.length; i++) {
    const cur = valid[i];
    const prev = compact[compact.length - 1];
    const stepM = haversineMetersBetween(prev.lat, prev.lng, cur.lat, cur.lng);
    if (stepM >= MIN_TRAIL_STEP_METERS) {
      compact.push(cur);
    }
  }

  return compact.slice(-maxPoints);
}

/**
 * Appends a live GPS coordinate to an active breadcrumb trail while ignoring out-of-order
 * or stationary duplicate coordinates and capping length to `maxPoints`.
 */
export function appendLiveTrailPoint(
  existing: TrailPoint[],
  nextPoint: TrailPoint,
  maxPoints: number = MAX_TRAIL_POINTS
): TrailPoint[] {
  if (!isValidTrailPoint(nextPoint) || maxPoints <= 0) {
    return existing;
  }

  const cleanNext: TrailPoint = {
    lat: nextPoint.lat,
    lng: nextPoint.lng,
    ...(nextPoint.recordedAt ? { recordedAt: nextPoint.recordedAt } : {}),
  };

  if (existing.length === 0) {
    return [cleanNext];
  }

  const prev = existing[existing.length - 1];
  const prevMs = prev.recordedAt ? Date.parse(prev.recordedAt) : Number.NaN;
  const nextMs = cleanNext.recordedAt ? Date.parse(cleanNext.recordedAt) : Number.NaN;

  if (Number.isFinite(prevMs) && Number.isFinite(nextMs) && nextMs < prevMs) {
    return existing;
  }

  const stepM = haversineMetersBetween(prev.lat, prev.lng, cleanNext.lat, cleanNext.lng);
  if (stepM < MIN_TRAIL_STEP_METERS) {
    return existing;
  }

  const next = [...existing, cleanNext];
  return next.length > maxPoints ? next.slice(-maxPoints) : next;
}

export function easeOutCubic(t: number): number {
  const clamped = Math.max(0, Math.min(1, t));
  return 1 - Math.pow(1 - clamped, 3);
}

export function interpolateLatLng(
  from: [number, number],
  to: [number, number],
  progress: number
): [number, number] {
  const clamped = Math.max(0, Math.min(1, progress));
  return [
    from[0] + (to[0] - from[0]) * clamped,
    from[1] + (to[1] - from[1]) * clamped,
  ];
}

export function shouldAnimateMarkerMove(
  from: [number, number],
  to: [number, number]
): boolean {
  if (
    !Number.isFinite(from[0]) ||
    !Number.isFinite(from[1]) ||
    !Number.isFinite(to[0]) ||
    !Number.isFinite(to[1])
  ) {
    return false;
  }
  const distanceM = haversineMetersBetween(from[0], from[1], to[0], to[1]);
  return distanceM >= MIN_INTERPOLATION_DISTANCE_METERS && distanceM <= MAX_INTERPOLATION_DISTANCE_METERS;
}

export function normalizeHeadingDeg(headingDeg?: number | null): number | null {
  if (typeof headingDeg !== 'number' || !Number.isFinite(headingDeg)) {
    return null;
  }
  return ((headingDeg % 360) + 360) % 360;
}

export type TrailStore = Record<string, { tripId: string | null; points: TrailPoint[] }>;

/**
 * Reconciles REST `/api/tracking/live` active trip trails with existing client breadcrumbs
 * without dropping newer live points already received over Realtime.
 */
export function mergeRestTrails(
  prev: TrailStore,
  rows: Array<{ vehicleId: string; activeTripId?: string | null; trail?: TrailPoint[] }>,
  maxPoints: number = MAX_TRAIL_POINTS
): TrailStore {
  const next: TrailStore = { ...prev };
  for (const row of rows) {
    const tripId = row.activeTripId ?? null;
    const incoming = Array.isArray(row.trail) ? row.trail : [];
    const existing = prev[row.vehicleId];

    if (!tripId && incoming.length === 0) {
      if (existing && existing.tripId !== null) {
        delete next[row.vehicleId];
      }
      continue;
    }

    if (existing && existing.tripId === tripId) {
      next[row.vehicleId] = {
        tripId,
        points: normalizeTrailPoints([...incoming, ...existing.points], maxPoints),
      };
    } else {
      next[row.vehicleId] = {
        tripId,
        points: normalizeTrailPoints(incoming, maxPoints),
      };
    }
  }
  return next;
}

/**
 * Appends live WebSocket / Supabase Realtime coordinates onto active trip/moving vehicle trails.
 */
export function appendRealtimeTrails(
  prev: TrailStore,
  realtimeUpdates: Map<
    string,
    { vehicleId: string; lat: number; lng: number; recordedAt: string; movement?: string }
  >,
  vehicles: Array<{ vehicleId: string; activeTripId?: string | null; status?: string }>,
  maxPoints: number = MAX_TRAIL_POINTS
): TrailStore {
  if (realtimeUpdates.size === 0) return prev;
  const vehicleMeta = new Map(vehicles.map((v) => [v.vehicleId, v]));
  let changed = false;
  const next: TrailStore = { ...prev };

  for (const [vehicleId, rt] of realtimeUpdates.entries()) {
    const meta = vehicleMeta.get(vehicleId);
    const isActive =
      Boolean(meta?.activeTripId) ||
      meta?.status === 'IN_USE' ||
      rt.movement === 'MOVING';
    if (!isActive) continue;

    const currentEntry = prev[vehicleId] ?? { tripId: meta?.activeTripId ?? null, points: [] };
    const updatedPoints = appendLiveTrailPoint(
      currentEntry.points,
      { lat: rt.lat, lng: rt.lng, recordedAt: rt.recordedAt },
      maxPoints
    );
    if (updatedPoints !== currentEntry.points) {
      next[vehicleId] = {
        tripId: meta?.activeTripId ?? currentEntry.tripId,
        points: updatedPoints,
      };
      changed = true;
    }
  }

  return changed ? next : prev;
}

