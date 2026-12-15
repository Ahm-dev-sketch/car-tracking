'use client';

import React, { useState, useEffect, useMemo, useCallback, Suspense } from 'react';
import { useSearchParams } from 'next/navigation';
import { useSession } from 'next-auth/react';
import { FleetMap, VehicleMarkerData, RoutePoint, type TrailPoint } from '@/components/map';
import { appendRealtimeTrails, mergeRestTrails, type TrailStore } from '@/lib/tracking-trail';
import { useRealtime } from '@/hooks/useRealtime';
import { useVisibilityPolling } from '@/hooks/useVisibilityPolling';
import { fetchTrackingConfigCached } from '@/lib/client-api-cache';
import { StatusBadge } from '@/components/ui/StatusBadge';
import { MovementBadge } from '@/components/ui/MovementBadge';
import { GPSBadge } from '@/components/ui/GPSBadge';
import { RelativeTime } from '@/components/ui/RelativeTime';
import { Spinner } from '@/components/ui/Spinner';
import { DispatchProgress, formatEta } from '@/components/booking/DispatchProgress';
import { useTranslation } from '@/components/providers/LanguageProvider';
import { Icon } from '@/components/ui/Icon';
import { reverseGeocodeWithCache } from '@/lib/client-geocode-cache';
import { TripCommunicationWidget } from '@/components/communication/TripCommunicationWidget';

function calculateDistanceKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371; // Earth radius in km
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLon / 2) *
      Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

type TrackingRow = Pick<VehicleMarkerData, 'vehicleId' | 'plateNumber' | 'brand' | 'model' | 'status'> & {
  activeTripId?: string | null;
  trail?: TrailPoint[];
  driver?: { name: string; phone: string } | null;
  location: Pick<VehicleMarkerData, 'lat' | 'lng' | 'accuracyM' | 'speedMps' | 'headingDeg' | 'recordedAt' | 'movement'>;
};

interface ActiveBookingInfo {
  id: string;
  bookingNumber: string;
  status: string;
  pickupLocation: string;
  destination: string;
  pickupLat?: number | null;
  pickupLng?: number | null;
  destinationLat?: number | null;
  destinationLng?: number | null;
  etaSeconds?: number | null;
  etaEstimated?: boolean;
  passengerCount?: number;
  vehicleId?: string | null;
  notaDinasUrl?: string | null;
  vehicle?: {
    id: string;
    plateNumber: string;
    brand: string;
    model: string;
  } | null;
  driver?: {
    id: string;
    user?: {
      id?: string;
      name: string;
      phone: string;
    } | null;
  } | null;
}

function UserTrackingContent() {
  const { locale, t, format } = useTranslation();
  const { data: session } = useSession();
  const searchParams = useSearchParams();
  const initialVehicleId = searchParams.get('vehicleId');

  const [liveVehicles, setLiveVehicles] = useState<VehicleMarkerData[]>([]);
  const [trailStore, setTrailStore] = useState<TrailStore>({});
  const [selectedVehicleId, setSelectedVehicleId] = useState<string | null>(initialVehicleId);
  const [activeBookings, setActiveBookings] = useState<ActiveBookingInfo[]>([]);
  const [selectedBookingId, setSelectedBookingId] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [trackingConfig, setTrackingConfig] = useState({ tripIntervalSec: 5, idleIntervalSec: 20 });

  useEffect(() => {
    let active = true;
    void fetchTrackingConfigCached().then((cfg) => {
      if (active) setTrackingConfig(cfg);
    });
    return () => {
      active = false;
    };
  }, []);

  // Fetch active bookings
  const fetchActiveBookings = useCallback(async (signal: AbortSignal) => {
    try {
      const res = await fetch('/api/bookings?active=true&limit=20', { signal, cache: 'no-store' });
      if (res.ok) {
        const json = await res.json();
        const active: ActiveBookingInfo[] = json.data || [];
        if (signal.aborted) return;
        setActiveBookings(active);
        setSelectedBookingId((current) => {
          if (active.some((b) => b.id === current)) return current;
          const matched = active.find((b) => b.vehicle?.id === initialVehicleId);
          return matched?.id ?? active[0]?.id ?? null;
        });
      } else if (res.status === 401 || res.status === 403) {
        setActiveBookings([]);
        setSelectedBookingId(null);
      }
    } catch {
      // ignore
    }
  }, [initialVehicleId]);

  // Initial fetch from GET /api/tracking/live
  const fetchLiveTracking = useCallback(async (signal: AbortSignal) => {
    try {
      const res = await fetch('/api/tracking/live', { signal, cache: 'no-store' });
      if (res.ok) {
        const json = await res.json();
        if (signal.aborted) return;
        if (!json.warning) {
          const rows: TrackingRow[] = json.data || [];
          setTrailStore((prev) => mergeRestTrails(prev, rows));
          const mapped: VehicleMarkerData[] = rows
            .filter((r) => r.location && r.location.lat !== undefined && r.location.lng !== undefined)
            .map((r) => ({
              vehicleId: r.vehicleId,
              plateNumber: r.plateNumber,
              brand: r.brand,
              model: r.model,
              status: r.status,
              activeTripId: r.activeTripId ?? null,
              trail: r.trail ?? [],
              driverName: r.driver?.name || null,
              driverPhone: r.driver?.phone || null,
              lat: r.location.lat,
              lng: r.location.lng,
              accuracyM: r.location.accuracyM ?? 10,
              speedMps: r.location.speedMps,
              headingDeg: r.location.headingDeg,
              recordedAt: r.location.recordedAt,
              movement: r.location.movement || 'STOPPED',
            }));
          setLiveVehicles(mapped);
          setSelectedVehicleId((current) =>
            mapped.some((v) => v.vehicleId === current) ? current : mapped[0]?.vehicleId ?? null
          );
        }
      } else if (res.status === 401 || res.status === 403) {
        setLiveVehicles([]);
        setSelectedVehicleId(null);
      }
    } catch {
      // ignore
    } finally {
      if (!signal.aborted) setIsLoading(false);
    }
  }, []);

  // Connect to realtime WS / Supabase Realtime
  const vehicleIds = useMemo(() => liveVehicles.map((v) => v.vehicleId), [liveVehicles]);
  const { vehicles: realtimeVehicles, connectionState } = useRealtime({
    vehicleIds,
  });

  const hasActiveTrip = activeBookings.some((b) =>
    ['DRIVER_EN_ROUTE', 'ARRIVED', 'IN_PROGRESS'].includes(b.status)
  );
  const basePollIntervalMs = hasActiveTrip
    ? Math.max(5_000, trackingConfig.tripIntervalSec * 1000)
    : Math.max(10_000, Math.min(20_000, trackingConfig.idleIntervalSec * 1000));
  const livePollIntervalMs =
    connectionState === 'open' ? Math.max(60_000, basePollIntervalMs) : basePollIntervalMs;

  const pollTracking = useCallback(
    async (signal: AbortSignal) => {
      await Promise.all([fetchLiveTracking(signal), fetchActiveBookings(signal)]);
    },
    [fetchLiveTracking, fetchActiveBookings]
  );

  useVisibilityPolling(pollTracking, {
    intervalMs: livePollIntervalMs,
    cooldownMs: 8_000,
    immediate: true,
  });

  useEffect(() => {
    let cancelled = false;
    queueMicrotask(() => {
      if (!cancelled) {
        setTrailStore((prev) => appendRealtimeTrails(prev, realtimeVehicles, liveVehicles));
      }
    });
    return () => {
      cancelled = true;
    };
  }, [realtimeVehicles, liveVehicles]);

  const effectiveTrailStore = useMemo(
    () => appendRealtimeTrails(trailStore, realtimeVehicles, liveVehicles),
    [trailStore, realtimeVehicles, liveVehicles]
  );

  // Merge live REST data with realtime push and active trip trails
  const mergedVehicles = useMemo(() => {
    return liveVehicles.map((lv) => {
      const rt = realtimeVehicles.get(lv.vehicleId);
      const trail = effectiveTrailStore[lv.vehicleId]?.points ?? lv.trail ?? [];
      if (rt && Date.parse(rt.recordedAt) > Date.parse(lv.recordedAt)) {
        return {
          ...lv,
          lat: rt.lat,
          lng: rt.lng,
          accuracyM: rt.accuracyM,
          speedMps: rt.speedMps,
          headingDeg: rt.headingDeg,
          recordedAt: rt.recordedAt,
          movement: rt.movement,
          trail,
          driverName: rt.driverName === undefined ? lv.driverName : rt.driverName,
          driverPhone: rt.driverPhone === undefined ? lv.driverPhone : rt.driverPhone,
          plateNumber: rt.plateNumber ?? lv.plateNumber,
          tripOrigin: rt.tripOrigin ?? lv.tripOrigin,
          tripDestination: rt.tripDestination ?? lv.tripDestination,
        };
      }
      return {
        ...lv,
        trail,
      };
    });
  }, [liveVehicles, realtimeVehicles, effectiveTrailStore]);

  // REST is authoritative: booking events carry no timestamp to order against it.
  const selectedBooking = useMemo(() =>
    activeBookings.find((b) => b.vehicle?.id === selectedVehicleId) ??
    activeBookings.find((b) => b.id === selectedBookingId) ??
    activeBookings[0] ?? null,
  [activeBookings, selectedVehicleId, selectedBookingId]);

  const selectedVehicle = mergedVehicles.find((v) => v.vehicleId === selectedVehicleId);

  const routePoints = useMemo<RoutePoint[]>(() => {
    if (!selectedBooking) return [];
    const pts: RoutePoint[] = [];
    if (
      selectedBooking.pickupLat !== null &&
      selectedBooking.pickupLat !== undefined &&
      selectedBooking.pickupLng !== null &&
      selectedBooking.pickupLng !== undefined
    ) {
      pts.push({
        lat: selectedBooking.pickupLat,
        lng: selectedBooking.pickupLng,
        label: t.userPages.tracking.pickupPointPrefix + selectedBooking.pickupLocation,
        type: 'pickup',
      });
    }
    if (
      selectedBooking.destinationLat !== null &&
      selectedBooking.destinationLat !== undefined &&
      selectedBooking.destinationLng !== null &&
      selectedBooking.destinationLng !== undefined
    ) {
      pts.push({
        lat: selectedBooking.destinationLat,
        lng: selectedBooking.destinationLng,
        label: t.userPages.tracking.destinationPointPrefix + selectedBooking.destination,
        type: 'destination',
      });
    }
    return pts;
  }, [selectedBooking, t.userPages.tracking.pickupPointPrefix, t.userPages.tracking.destinationPointPrefix]);

  const distanceToPickup = useMemo(() => {
    if (!selectedVehicle || !selectedBooking?.pickupLat || !selectedBooking?.pickupLng) return null;
    const km = calculateDistanceKm(
      selectedVehicle.lat,
      selectedVehicle.lng,
      selectedBooking.pickupLat,
      selectedBooking.pickupLng
    );
    let text = `${km.toFixed(1)} km`;
    if (km < 1) {
      text = `${Math.round(km * 1000)} m`;
    }
    let proximity: 'arrived' | 'near' | 'approaching' = 'approaching';
    if (selectedBooking.status === 'ARRIVED') {
      proximity = 'arrived';
    } else if (km <= 0.4) {
      proximity = 'near';
    }
    return { km, text, proximity };
  }, [selectedVehicle, selectedBooking]);

  const [resolvedAddressState, setResolvedAddressState] = useState<{ key: string; address: string } | null>(null);
  const selectedCoordKey =
    selectedVehicle?.lat !== undefined && selectedVehicle?.lng !== undefined
      ? `${selectedVehicle.lat},${selectedVehicle.lng}`
      : null;
  const driverCurrentAddress =
    selectedCoordKey && resolvedAddressState?.key === selectedCoordKey ? resolvedAddressState.address : null;

  useEffect(() => {
    if (!selectedVehicle?.lat || !selectedVehicle?.lng || !selectedCoordKey) {
      return;
    }
    let cancelled = false;
    reverseGeocodeWithCache(selectedVehicle.lat, selectedVehicle.lng)
      .then((addr) => {
        if (!cancelled) setResolvedAddressState({ key: selectedCoordKey, address: addr });
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [selectedVehicle?.lat, selectedVehicle?.lng, selectedCoordKey]);

  const bookingSummary = selectedBooking && (
    <section className="space-y-3" aria-label={t.userPages.tracking.activeBookingAria}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-[10px] font-semibold uppercase tracking-[0.14em] text-slate-400">
          {t.userPages.tracking.activeTripLabel}
        </p>
        <StatusBadge status={selectedBooking.status} hasNotaDinas={Boolean(selectedBooking.notaDinasUrl)} />
      </div>

      {/* Proximity headline */}
      <div className="flex items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white p-4">
        <div className="flex min-w-0 items-center gap-3">
          <span className="relative flex size-2.5 shrink-0" aria-hidden="true">
            <span
              className={`absolute inset-0 rounded-full ${
                selectedBooking.status === 'ARRIVED' ? 'bg-success-600' : 'bg-brand-600'
              } status-ping`}
            />
            <span
              className={`relative inline-flex size-2.5 rounded-full ${
                selectedBooking.status === 'ARRIVED' ? 'bg-success-600' : 'bg-brand-600'
              }`}
            />
          </span>
          <div className="min-w-0">
            <p className="text-sm font-semibold leading-snug tracking-tight text-slate-900">
              {selectedBooking.status === 'ARRIVED'
                ? t.userPages.tracking.statusArrivedMsg
                : distanceToPickup?.proximity === 'near'
                ? t.userPages.tracking.statusNearMsg
                : selectedBooking.status === 'IN_PROGRESS'
                ? t.userPages.tracking.statusInProgressMsg
                : t.userPages.tracking.statusEnRouteMsg}
            </p>
            <p className="mt-0.5 text-xs font-medium text-slate-500">
              {distanceToPickup
                ? format(t.userPages.tracking.distanceToPickup, { dist: distanceToPickup.text })
                : selectedBooking.etaSeconds
                ? format(t.userPages.tracking.etaArrival, { eta: formatEta(selectedBooking.etaSeconds, selectedBooking.etaEstimated, locale) ?? '' })
                : t.userPages.tracking.monitoringLive}
            </p>
          </div>
        </div>
        {distanceToPickup && (
          <span className="shrink-0 rounded-lg border border-brand-200 bg-brand-50 px-2.5 py-1 font-mono text-xs font-semibold text-brand-700 tabular-nums">
            {distanceToPickup.text}
          </span>
        )}
      </div>

      <div className="flex items-start gap-2.5 rounded-xl border border-slate-200 bg-white p-3 text-xs">
        <Icon name="route" className="mt-0.5 size-4 shrink-0 text-slate-400" />
        <div className="min-w-0 flex-1">
          <p className="truncate font-medium text-slate-500">
            <span className="font-semibold text-slate-700">{t.userPages.tracking.pickupPrefix}</span> {selectedBooking.pickupLocation}
          </p>
          <p className="mt-1 truncate font-semibold text-slate-900">
            <span className="font-semibold text-slate-700">{t.userPages.tracking.destinationPrefix}</span> {selectedBooking.destination}
          </p>
        </div>
      </div>

      <DispatchProgress status={selectedBooking.status} etaSeconds={selectedBooking.etaSeconds} etaEstimated={selectedBooking.etaEstimated} hasNotaDinas={Boolean(selectedBooking.notaDinasUrl)} compact />
    </section>
  );

  return (
    <div className="space-y-5">
      {/* Header */}
      <div className="mb-7 flex flex-col gap-6 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <p className="eyebrow">{t.userPages.tracking.eyebrow}</p>
          <h1 className="page-heading mt-2">{t.userPages.tracking.heading}</h1>
          <p className="mt-3 text-sm font-medium leading-relaxed text-slate-500">
            {t.userPages.tracking.description}
          </p>
        </div>

        {/* Realtime WS status indicator */}
        <div className="flex items-center gap-2">
          <span className="text-[10px] font-semibold uppercase tracking-[0.14em] text-slate-400">
            {t.userPages.tracking.locationFeed}
          </span>
          <span
            className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 font-mono text-[10px] font-semibold uppercase tracking-wider ${
              connectionState === 'open'
                ? 'border-success-200 bg-success-50 text-success-700'
                : 'border-slate-200 bg-slate-50 text-slate-500'
            }`}
          >
            <span
              aria-hidden="true"
              className={`size-1.5 rounded-full ${
                connectionState === 'open' ? 'bg-success-600' : 'bg-slate-400'
              }`}
            />
            {connectionState === 'open' ? t.userPages.tracking.connected : t.userPages.tracking.polling}
          </span>
        </div>
      </div>



      {(isLoading || mergedVehicles.length === 0) && bookingSummary}

      {isLoading ? (
        <div className="surface py-20 text-center text-sm font-medium text-slate-500" role="status">
          <Spinner size="lg" className="mb-2" />
          <p>{t.userPages.tracking.locatingActive}</p>
        </div>
      ) : mergedVehicles.length === 0 ? (
        <div className="surface px-6 py-12 text-center sm:py-16">
          <span className="mx-auto mb-4 flex size-12 items-center justify-center rounded-xl border border-slate-200 bg-slate-50 text-slate-400">
            <Icon name="pin" className="size-6" />
          </span>
          <p className="text-base font-semibold tracking-tight text-slate-900">
            {t.userPages.tracking.noActiveTitle}
          </p>
          <p className="mx-auto mt-1.5 max-w-sm text-xs font-medium leading-relaxed text-slate-500">
            {t.userPages.tracking.noActiveDesc}
          </p>
        </div>
      ) : (
        <div className="tracking-layout">
          {/* Main Map */}
          <div className="min-w-0 overflow-hidden rounded-xl border border-slate-200 bg-white">
            <FleetMap
              vehicles={mergedVehicles}
              selectedVehicleId={selectedVehicleId}
              onSelectVehicle={(v) => setSelectedVehicleId(v.vehicleId)}
              routePoints={routePoints}
              className="tracking-map"
            />
          </div>

          {/* Vehicle & Driver Side Panel */}
          <div className="surface tracking-panel flex flex-col justify-between p-4 sm:p-5">
            <div className="space-y-4">
              {bookingSummary}

              <div className="border-b border-slate-100 pb-3">
                <span className="text-[10px] font-semibold uppercase tracking-[0.14em] text-slate-400">
                  {format(t.userPages.tracking.trackedVehicles, { count: mergedVehicles.length })}
                </span>
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {mergedVehicles.map((v) => (
                    <button
                      key={v.vehicleId}
                      type="button"
                      onClick={() => setSelectedVehicleId(v.vehicleId)}
                      aria-pressed={v.vehicleId === selectedVehicleId}
                      className={`min-h-9 cursor-pointer rounded-lg border px-3 font-mono text-xs font-semibold tabular-nums transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900 ${
                        v.vehicleId === selectedVehicleId
                          ? 'border-brand-200 bg-brand-50 text-brand-700'
                          : 'border-slate-200 bg-white text-slate-600 hover:border-slate-300 hover:bg-slate-50 hover:text-slate-900'
                      }`}
                    >
                      {v.plateNumber}
                    </button>
                  ))}
                </div>
              </div>

              {selectedVehicle ? (
                <div className="space-y-3 text-sm">
                  {/* Driver Profile Card */}
                  {selectedVehicle.driverName && (
                    <div className="space-y-3 rounded-xl border border-slate-200 bg-white p-3.5">
                      <div className="flex items-center gap-3">
                        <div className="flex size-11 shrink-0 items-center justify-center rounded-lg bg-slate-900 font-mono text-sm font-semibold tracking-wide text-white">
                          {selectedVehicle.driverName.slice(0, 2).toUpperCase()}
                        </div>
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="truncate text-sm font-semibold tracking-tight text-slate-900">
                              {selectedVehicle.driverName}
                            </span>
                            <span className="shrink-0 rounded-full border border-brand-200 bg-brand-50 px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-wider text-brand-700">
                              {t.userPages.tracking.kcicDriverBadge}
                            </span>
                          </div>
                          <p className="mt-1 flex items-center gap-1.5 text-[11px] font-medium text-slate-500">
                            <span className="inline-block size-1.5 rounded-full bg-success-600" aria-hidden="true" />
                            <span>{t.userPages.tracking.protectedContact}</span>
                          </p>
                        </div>
                      </div>

                      {/* In-App Real-time Chat & Voice Call */}
                      <div className="border-t border-slate-100 pt-3">
                        <TripCommunicationWidget
                          bookingId={selectedBooking?.id}
                          currentUserId={(session?.user as { id?: string } | undefined)?.id || 'passenger-user'}
                          currentUserName={session?.user?.name || t.comms.passengerSubtitle}
                          currentUserRole="USER"
                          partnerId={selectedBooking?.driver?.user?.id || selectedBooking?.driver?.id}
                          partnerName={selectedVehicle.driverName || t.userPages.tracking.kcicDriverBadge}
                          partnerRole="DRIVER"
                          variant="buttons"
                        />
                      </div>
                    </div>
                  )}

                  {/* Vehicle Information */}
                  <div className="space-y-3 rounded-xl border border-slate-200 bg-white p-3.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="inline-block rounded-md border border-slate-200 bg-slate-50 px-2.5 py-1 font-mono text-sm font-semibold tracking-wide text-slate-900 tabular-nums">
                        {selectedVehicle.plateNumber}
                      </span>
                      <StatusBadge status={selectedVehicle.status} />
                    </div>
                    {selectedVehicle.brand && (
                      <p className="text-xs font-medium text-slate-500">
                        {selectedVehicle.brand} {selectedVehicle.model}
                      </p>
                    )}

                    <div className="grid grid-cols-1 gap-3 border-t border-slate-100 pt-3 text-xs min-[360px]:grid-cols-2">
                      <div>
                        <span className="text-[10px] font-semibold uppercase tracking-[0.12em] text-slate-400">
                          {t.userPages.tracking.movementLabel}
                        </span>
                        <div className="mt-1">
                          <MovementBadge movement={selectedVehicle.movement} />
                        </div>
                      </div>
                      <div>
                        <span className="text-[10px] font-semibold uppercase tracking-[0.12em] text-slate-400">
                          {t.userPages.tracking.accuracyLabel}
                        </span>
                        <div className="mt-1">
                          <GPSBadge accuracyM={selectedVehicle.accuracyM} />
                        </div>
                        {typeof selectedVehicle.accuracyM === 'number' && selectedVehicle.accuracyM > 100 && (
                          <div className="mt-1.5 flex items-start gap-1 rounded border border-warning-200 bg-warning-50 px-1.5 py-1 text-[10px] font-medium leading-snug text-warning-700">
                            <Icon name="alert" className="mt-px size-3 shrink-0" />
                            <span>{format(t.userPages.tracking.cellWifiEstimated, { m: Math.round(selectedVehicle.accuracyM) })}</span>
                          </div>
                        )}
                      </div>
                    </div>

                    {driverCurrentAddress && (
                      <div className="border-t border-slate-100 pt-3 text-xs">
                        <span className="text-[10px] font-semibold uppercase tracking-[0.12em] text-slate-400">
                          {t.userPages.tracking.currentFleetPos}
                        </span>
                        <p className="mt-1 flex items-start gap-1.5 font-medium text-slate-700">
                          <Icon name="pin" className="mt-px size-3.5 shrink-0 text-brand-600" />
                          <span className="line-clamp-2">{driverCurrentAddress}</span>
                        </p>
                      </div>
                    )}

                    <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 pt-3 text-xs">
                      <span className="text-[10px] font-semibold uppercase tracking-[0.12em] text-slate-400">
                        {t.userPages.tracking.lastUpdateLabel}
                      </span>
                      <div className="font-medium text-slate-500">
                        <RelativeTime date={selectedVehicle.recordedAt} />
                      </div>
                    </div>
                  </div>
                </div>
              ) : (
                <p className="text-xs italic text-slate-600">{t.userPages.tracking.selectVehicleHint}</p>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export default function UserTrackingPage() {
  return (
    <Suspense
      fallback={
        <div className="py-20 text-center text-sm font-medium text-slate-500">
          <Spinner size="lg" className="mb-2" />
        </div>
      }
    >
      <UserTrackingContent />
    </Suspense>
  );
}
