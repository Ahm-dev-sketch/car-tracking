'use client';

import React, { useState, useEffect, useMemo, useCallback, useRef, Suspense } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { FleetMap, VehicleMarkerData, getVehicleConditionVisual, type TrailPoint } from '@/components/map';
import { appendRealtimeTrails, mergeRestTrails, type TrailStore } from '@/lib/tracking-trail';
import { useRealtime } from '@/hooks/useRealtime';
import { useVisibilityPolling } from '@/hooks/useVisibilityPolling';
import { fetchOperationalLocationsCached, fetchTrackingConfigCached } from '@/lib/client-api-cache';
import { fetchFleetPoolVehicles, type FleetPoolVehicle } from '@/lib/fleet-pool';
import { StatusBadge } from '@/components/ui/StatusBadge';
import { LocationBadge } from '@/components/ui/LocationBadge';
import { MovementBadge } from '@/components/ui/MovementBadge';
import { GPSBadge } from '@/components/ui/GPSBadge';
import { RelativeTime } from '@/components/ui/RelativeTime';
import { Spinner } from '@/components/ui/Spinner';
import { Icon } from '@/components/ui/Icon';
import { useTranslation } from '@/components/providers/LanguageProvider';
import { translateVehicleCondition } from '@/lib/i18n';
import {
  getHubMapCenter,
  getHubCoordinates,
  DEFAULT_OPS_CENTER,
  ALL_HUBS_CORRIDOR_CENTER,
  ALL_HUBS_CORRIDOR_ZOOM,
} from '@/lib/operational-locations';

type TrackingRow = Pick<VehicleMarkerData, 'vehicleId' | 'plateNumber' | 'brand' | 'model' | 'status' | 'homeLocation' | 'activeRelocation'> & {
  activeTripId?: string | null;
  trail?: TrailPoint[];
  driver?: { name: string; phone: string } | null;
  location: Pick<VehicleMarkerData, 'lat' | 'lng' | 'accuracyM' | 'speedMps' | 'headingDeg' | 'recordedAt' | 'movement'>;
  currentLocationInfo?: VehicleMarkerData['currentOperationalLocation'];
};

interface OperationalLocation {
  id: string;
  name: string;
  code: string;
}

type FleetStatusFilter = 'ALL' | 'AVAILABLE' | 'MOVING' | 'RESERVED' | 'MAINTENANCE' | 'INACTIVE';

function AdminFleetMapContent() {
  const { locale, t, format } = useTranslation();
  const router = useRouter();
  const searchParams = useSearchParams();

  const [vehicles, setVehicles] = useState<VehicleMarkerData[]>([]);
  const [trailStore, setTrailStore] = useState<TrailStore>({});
  const [locations, setLocations] = useState<OperationalLocation[]>([]);
  const [locationFilter, setLocationFilter] = useState(
    searchParams.get('locationId') || searchParams.get('location_id') || ''
  );
  const [statusFilter, setStatusFilter] = useState<FleetStatusFilter>('ALL');
  const [selectedVehicleId, setSelectedVehicleId] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [isSwitchingHub, setIsSwitchingHub] = useState(false);
  const [poolWarning, setPoolWarning] = useState<string | null>(null);
  const [livePollIntervalMs, setLivePollIntervalMs] = useState(20_000);
  const manualRetryAbortRef = useRef<AbortController | null>(null);
  const fetchRequestSeqRef = useRef(0);
  const vehiclesCacheRef = useRef<{
    filter: string;
    fetchedAt: number;
    data: FleetPoolVehicle[];
  } | null>(null);

  // Load locations & live tracking config (cached for session)
  useEffect(() => {
    let active = true;
    void fetchOperationalLocationsCached().then((list) => {
      if (active) setLocations(list);
    });
    void fetchTrackingConfigCached().then((cfg) => {
      if (active && cfg.idleIntervalSec > 0) {
        setLivePollIntervalMs(cfg.idleIntervalSec * 1000);
      }
    });
    return () => {
      active = false;
      manualRetryAbortRef.current?.abort();
    };
  }, []);

  const syncUrlParams = (newParams: Record<string, string>) => {
    const params = new URLSearchParams(searchParams.toString());
    Object.entries(newParams).forEach(([k, v]) => {
      if (v) params.set(k, v);
      else params.delete(k);
    });
    if (params.toString() !== searchParams.toString()) {
      router.replace(`/admin/fleet?${params.toString()}`);
    }
  };

  const fetchLiveFleet = useCallback(async (signal: AbortSignal) => {
    const requestSeq = ++fetchRequestSeqRef.current;
    const isStale = () => signal.aborted || requestSeq !== fetchRequestSeqRef.current;

    try {
      const url = locationFilter
        ? `/api/tracking/live?locationId=${encodeURIComponent(locationFilter)}`
        : '/api/tracking/live';
      const res = await fetch(url, { signal, cache: 'no-store' });
      if (isStale()) return;
      if (res.ok) {
        const json = await res.json();
        if (isStale()) return;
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
            homeLocation: r.homeLocation || null,
            currentOperationalLocation: r.currentLocationInfo || null,
            activeRelocation: r.activeRelocation || null,
            tripOrigin: r.activeRelocation
              ? `${r.activeRelocation.fromLocation.name} (${r.activeRelocation.fromLocation.code})`
              : null,
            tripDestination: r.activeRelocation
              ? `${r.activeRelocation.toLocation.name} (${r.activeRelocation.toLocation.code})`
              : null,
          }));

        // Load registered fleet units (refreshed max every 60s per hub filter) to show idle/parked units on map
        const cachedVehicles = vehiclesCacheRef.current;
        const cacheValid =
          cachedVehicles &&
          cachedVehicles.filter === locationFilter &&
          Date.now() - cachedVehicles.fetchedAt < 60_000;

        let hubVehicles: FleetPoolVehicle[] = cacheValid ? cachedVehicles.data : [];
        if (!cacheValid) {
          try {
            hubVehicles = await fetchFleetPoolVehicles({ locationFilter, signal });
            if (signal.aborted) return;
            vehiclesCacheRef.current = {
              filter: locationFilter,
              fetchedAt: Date.now(),
              data: hubVehicles,
            };
            setPoolWarning(null);
          } catch (poolErr: unknown) {
            const isAbort =
              signal.aborted ||
              (poolErr instanceof Error && poolErr.name === 'AbortError');
            if (isAbort) return;

            const reason =
              poolErr instanceof Error && poolErr.message
                ? poolErr.message
                : 'Request failed';
            console.warn('[AdminFleet] Vehicle pool fallback fetch failed:', poolErr);
            setPoolWarning(reason);

            if (cachedVehicles && cachedVehicles.filter === locationFilter) {
              hubVehicles = cachedVehicles.data;
            }
          }
        }

        if (hubVehicles.length > 0) {
          // Group offsets per hub so parked pool units cluster around their respective operational hub
          const hubCounters: Record<string, number> = {};
          const mappedIndexByVehicleId = new Map<string, number>();
          mapped.forEach((m, idx) => mappedIndexByVehicleId.set(m.vehicleId, idx));

          for (const hv of hubVehicles) {
            const existingIdx = mappedIndexByVehicleId.get(hv.id);
            if (existingIdx !== undefined) {
              // Enrich existing live telemetry unit with DB status and hub relations if missing
              if (!mapped[existingIdx].status) mapped[existingIdx].status = hv.status;
              if (!mapped[existingIdx].homeLocation && hv.homeLocation) {
                mapped[existingIdx].homeLocation = hv.homeLocation;
              }
              if (!mapped[existingIdx].currentOperationalLocation && hv.currentOperationalLocation) {
                mapped[existingIdx].currentOperationalLocation = hv.currentOperationalLocation;
              }
              continue;
            }

            // Vehicle without live telemetry: position at its operational hub or home location
            const targetLoc = hv.currentOperationalLocation || hv.homeLocation;
            const hubKey = targetLoc?.code || targetLoc?.name || 'Halim';
            const hubCoords = getHubCoordinates(hubKey) || DEFAULT_OPS_CENTER;

            hubCounters[hubKey] = (hubCounters[hubKey] || 0) + 1;
            const parkedOffset = hubCounters[hubKey];

            // Spiral distribution around hub so vehicles don't overlap on identical pixel
            const angle = parkedOffset * 1.15;
            const radius = 0.00035 + (parkedOffset * 0.00012);

            mapped.push({
              vehicleId: hv.id,
              plateNumber: hv.plateNumber,
              brand: hv.brand,
              model: hv.model,
              status: hv.status,
              driverName: hv.currentDriver?.user?.name || null,
              driverPhone: hv.currentDriver?.user?.phone || null,
              lat: hubCoords[0] + (Math.sin(angle) * radius),
              lng: hubCoords[1] + (Math.cos(angle) * radius),
              accuracyM: 15,
              speedMps: 0,
              headingDeg: 0,
              recordedAt: hv.updatedAt || new Date().toISOString(),
              movement: hv.status === 'MAINTENANCE' ? 'MAINTENANCE' : hv.status === 'INACTIVE' ? 'OFFLINE' : 'STOPPED',
              homeLocation: hv.homeLocation || null,
              currentOperationalLocation: hv.currentOperationalLocation || null,
            });
            mappedIndexByVehicleId.set(hv.id, mapped.length - 1);
          }
        }

        if (isStale()) return;
        setVehicles(mapped);
        setSelectedVehicleId((current) =>
          mapped.some((v) => v.vehicleId === current) ? current : mapped[0]?.vehicleId ?? null
        );
        } else {
          console.warn('[AdminFleet] Live tracking returned warning:', json.warning);
          setPoolWarning(String(json.warning));
        }
      } else if (res.status === 401 || res.status === 403) {
        setVehicles([]);
        setSelectedVehicleId(null);
      } else {
        console.warn('[AdminFleet] Live tracking request failed:', res.status);
        setPoolWarning(`Live tracking HTTP ${res.status}`);
      }
    } catch (err: unknown) {
      const isAbort =
        signal.aborted ||
        (err instanceof Error && err.name === 'AbortError');
      if (!isAbort && requestSeq === fetchRequestSeqRef.current) {
        console.warn('[AdminFleet] Failed to refresh fleet telemetry:', err);
        setPoolWarning(err instanceof Error && err.message ? err.message : 'Network error');
      }
    } finally {
      if (!isStale()) {
        setIsLoading(false);
        setIsSwitchingHub(false);
      }
    }
  }, [locationFilter]);

  // Admin subscribes to all realtime telemetry via useRealtime
  const { vehicles: realtimeVehicles, connectionState } = useRealtime();

  useVisibilityPolling(fetchLiveFleet, {
    intervalMs: connectionState === 'open' ? Math.max(60_000, livePollIntervalMs) : livePollIntervalMs,
    cooldownMs: 8_000,
    immediate: true,
    triggerKey: locationFilter,
  });

  useEffect(() => {
    let cancelled = false;
    queueMicrotask(() => {
      if (!cancelled) {
        setTrailStore((prev) => appendRealtimeTrails(prev, realtimeVehicles, vehicles));
      }
    });
    return () => {
      cancelled = true;
    };
  }, [realtimeVehicles, vehicles]);

  const effectiveTrailStore = useMemo(
    () => appendRealtimeTrails(trailStore, realtimeVehicles, vehicles),
    [trailStore, realtimeVehicles, vehicles]
  );

  // Merge REST with WS/Supabase live data and accumulated trip trails
  const mergedVehicles = useMemo(() => {
    return vehicles.map((v) => {
      const rt = realtimeVehicles.get(v.vehicleId);
      const trail = effectiveTrailStore[v.vehicleId]?.points ?? v.trail ?? [];
      if (rt && Date.parse(rt.recordedAt) > Date.parse(v.recordedAt)) {
        return {
          ...v,
          lat: rt.lat,
          lng: rt.lng,
          accuracyM: rt.accuracyM,
          speedMps: rt.speedMps,
          headingDeg: rt.headingDeg,
          recordedAt: rt.recordedAt,
          movement: rt.movement,
          trail,
          driverName: rt.driverName === undefined ? v.driverName : rt.driverName,
          driverPhone: rt.driverPhone === undefined ? v.driverPhone : rt.driverPhone,
          plateNumber: rt.plateNumber ?? v.plateNumber,
          tripOrigin: rt.tripOrigin ?? v.tripOrigin,
          tripDestination: rt.tripDestination ?? v.tripDestination,
          homeLocation: v.homeLocation,
          currentOperationalLocation: v.currentOperationalLocation,
        };
      }
      return {
        ...v,
        trail,
      };
    });
  }, [vehicles, realtimeVehicles, effectiveTrailStore]);

  const movingCount = mergedVehicles.filter((v) => v.movement === 'MOVING').length;

  const selectedLocation = useMemo(
    () => locations.find((l) => l.id === locationFilter),
    [locations, locationFilter]
  );

  const currentMapCenter = useMemo(() => {
    if (selectedLocation) {
      return getHubMapCenter(selectedLocation.code || selectedLocation.name);
    }
    return { center: ALL_HUBS_CORRIDOR_CENTER, zoom: ALL_HUBS_CORRIDOR_ZOOM };
  }, [selectedLocation]);

  const conditionStats = useMemo(() => {
    let available = 0;
    let inUse = 0;
    let reserved = 0;
    let maintenance = 0;
    let inactive = 0;

    for (const v of mergedVehicles) {
      const s = (v.status || '').toUpperCase();
      if (s === 'MAINTENANCE') maintenance++;
      else if (s === 'INACTIVE') inactive++;
      else if (s === 'RESERVED') reserved++;
      else if (s === 'IN_USE' || v.movement === 'MOVING') inUse++;
      else available++;
    }

    return { total: mergedVehicles.length, available, inUse, reserved, maintenance, inactive };
  }, [mergedVehicles]);

  const filteredVehicles = useMemo(() => {
    if (statusFilter === 'ALL') return mergedVehicles;
    return mergedVehicles.filter((v) => {
      const s = (v.status || '').toUpperCase();
      if (statusFilter === 'MAINTENANCE') return s === 'MAINTENANCE';
      if (statusFilter === 'INACTIVE') return s === 'INACTIVE';
      if (statusFilter === 'RESERVED') return s === 'RESERVED';
      if (statusFilter === 'MOVING') return s === 'IN_USE' || v.movement === 'MOVING';
      // AVAILABLE: active pool vehicles not in use / reserved / maintenance / inactive
      return s !== 'MAINTENANCE' && s !== 'INACTIVE' && s !== 'RESERVED' && s !== 'IN_USE' && v.movement !== 'MOVING';
    });
  }, [mergedVehicles, statusFilter]);

  const effectiveSelectedVehicle =
    filteredVehicles.find((v) => v.vehicleId === selectedVehicleId) ?? filteredVehicles[0] ?? null;
  const activePhone = effectiveSelectedVehicle?.driverPhone
    ? effectiveSelectedVehicle.driverPhone.replace(/\D/g, '')
    : '';
  const activeWaUrl = activePhone ? `https://wa.me/${activePhone}` : null;

  return (
    <div className="space-y-4">
      <div className="page-intro">
        <div className="min-w-0">
          <span className="eyebrow mb-3">{t.adminPages.fleet.eyebrow}</span>
          <h1 className="page-heading">
            {selectedLocation
              ? format(t.adminPages.fleet.headingHub, { name: selectedLocation.name, code: selectedLocation.code })
              : t.adminPages.fleet.headingAll}
          </h1>
          <p className="mt-2 text-xs leading-relaxed text-slate-500">
            {selectedLocation
              ? format(t.adminPages.fleet.subtitleHub, {
                  name: selectedLocation.name,
                  total: mergedVehicles.length,
                  moving: movingCount,
                })
              : format(t.adminPages.fleet.subtitleAll, {
                  total: mergedVehicles.length,
                  moving: movingCount,
                })}
          </p>
        </div>
      </div>

      {/* Unified Fleet Filter Toolbar: Status Filters + Hub Selector + Connection Indicator (uniform h-9) */}
      <div className="flex flex-col gap-2.5 rounded-xl border border-slate-200 bg-white p-2.5 text-xs sm:px-3 xl:flex-row xl:items-center xl:justify-between">
        <div
          role="group"
          aria-label={t.adminPages.fleet.fleetStripLabel}
          className="flex w-full items-center gap-1.5 overflow-x-auto pb-0.5 sm:w-auto sm:flex-wrap sm:overflow-visible sm:pb-0"
        >
          {(
            [
              {
                key: 'ALL',
                label: format(t.adminPages.fleet.filterAll, { count: conditionStats.total }),
                dotClass: 'bg-slate-500',
                activeClass: 'border-[#991B1B] bg-[#991B1B] text-white',
              },
              {
                key: 'AVAILABLE',
                label: format(t.adminPages.fleet.statAvailable, { count: conditionStats.available }),
                dotClass: 'bg-success-600',
                activeClass: 'border-success-600 bg-success-600 text-white',
              },
              {
                key: 'MOVING',
                label: format(t.adminPages.fleet.statInUse, { count: conditionStats.inUse }),
                dotClass: 'bg-danger-600',
                activeClass: 'border-danger-600 bg-danger-600 text-white',
              },
              {
                key: 'RESERVED',
                label: format(t.adminPages.fleet.statReserved, { count: conditionStats.reserved }),
                dotClass: 'bg-warning-600',
                activeClass: 'border-warning-600 bg-warning-600 text-white',
              },
              {
                key: 'MAINTENANCE',
                label: format(t.adminPages.fleet.statMaintenance, { count: conditionStats.maintenance }),
                dotClass: 'bg-orange-600',
                activeClass: 'border-orange-600 bg-orange-600 text-white',
              },
              {
                key: 'INACTIVE',
                label: format(t.adminPages.fleet.statInactive, { count: conditionStats.inactive }),
                dotClass: 'bg-slate-400',
                activeClass: 'border-slate-700 bg-slate-700 text-white',
              },
            ] as const
          ).map((item) => {
            const isActive = statusFilter === item.key;
            return (
              <button
                key={item.key}
                type="button"
                data-compact-btn="true"
                aria-pressed={isActive}
                onClick={() => setStatusFilter(item.key)}
                className={`inline-flex h-9 shrink-0 cursor-pointer items-center gap-1.5 rounded-lg border px-2.5 font-mono text-[11px] font-semibold tabular-nums whitespace-nowrap transition-colors ${
                  isActive
                    ? item.activeClass
                    : 'border-slate-200 bg-slate-50/70 text-slate-700 hover:border-slate-300 hover:bg-slate-100'
                }`}
              >
                <span
                  aria-hidden="true"
                  className={`size-1.5 shrink-0 rounded-full ${isActive ? 'bg-white' : item.dotClass}`}
                />
                <span>{item.label}</span>
              </button>
            );
          })}
        </div>

        <div className="flex w-full min-w-0 flex-wrap items-center justify-between gap-2 xl:w-auto xl:justify-end">
          <div className="flex min-w-0 flex-1 items-center gap-1.5 sm:flex-initial">
            <label htmlFor="fleet-hub-filter" className="shrink-0 text-[10px] font-semibold uppercase tracking-wider text-slate-500">
              {t.adminPages.fleet.hubLabel}
            </label>
            <select
              id="fleet-hub-filter"
              value={locationFilter}
              onChange={(e) => {
                const nextHub = e.target.value;
                manualRetryAbortRef.current?.abort();
                setIsSwitchingHub(true);
                setLocationFilter(nextHub);
                syncUrlParams({ locationId: nextHub, location_id: '' });
              }}
              className="!min-h-9 h-9 w-full min-w-0 cursor-pointer rounded-lg border border-slate-300 bg-white !py-1 pl-2.5 pr-7 text-xs font-medium text-slate-800 transition-colors hover:border-slate-400 focus:border-brand-500 focus:outline-none focus:ring-3 focus:ring-brand-500/15 sm:w-auto"
            >
              <option value="">{t.adminPages.fleet.allHubsOption}</option>
              {locations.map((loc) => (
                <option key={loc.id} value={loc.id}>
                  {loc.name} ({loc.code})
                </option>
              ))}
            </select>
          </div>

          {isSwitchingHub && !isLoading && (
            <span
              role="status"
              aria-live="polite"
              className="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-lg border border-brand-200 bg-brand-50 px-2.5 text-[11px] font-semibold text-brand-700 whitespace-nowrap"
            >
              <Spinner size="sm" />
              <span>{t.common.loading}</span>
            </span>
          )}

          <span
            className={`inline-flex h-9 shrink-0 items-center gap-1.5 rounded-lg border px-2.5 font-mono text-[11px] font-semibold tabular-nums whitespace-nowrap sm:px-3 ${
              connectionState === 'open'
                ? 'border-success-200 bg-success-50 text-success-700'
                : 'border-slate-200 bg-slate-50 text-slate-600'
            }`}
          >
            <span
              aria-hidden="true"
              className={`relative inline-flex size-1.5 shrink-0 rounded-full ${
                connectionState === 'open' ? 'bg-success-600 status-ping' : 'bg-slate-400'
              }`}
            />
            {connectionState === 'open' ? t.adminPages.fleet.liveSocketBadge : t.adminPages.fleet.pollingBadge}
          </span>
        </div>
      </div>

      {poolWarning && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-warning-200 bg-warning-50 px-4 py-3 text-xs text-warning-900"
        >
          <div className="flex min-w-0 items-start gap-2.5">
            <Icon name="alert" className="mt-0.5 size-4 shrink-0 text-warning-700" />
            <div className="min-w-0">
              <p className="font-semibold text-warning-950">{t.adminPages.fleet.poolLoadWarningTitle}</p>
              <p className="mt-0.5 text-warning-800">
                {format(t.adminPages.fleet.poolLoadWarningDesc, { reason: poolWarning })}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => {
              vehiclesCacheRef.current = null;
              manualRetryAbortRef.current?.abort();
              const controller = new AbortController();
              manualRetryAbortRef.current = controller;
              void fetchLiveFleet(controller.signal);
            }}
            className="inline-flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-lg border border-warning-300 bg-white px-3 font-medium text-warning-900 transition-colors hover:bg-warning-100"
          >
            <Icon name="rotateCcw" className="size-3.5" />
            <span>{t.adminPages.fleet.retryLoadPool}</span>
          </button>
        </div>
      )}

      {isLoading ? (
        <div className="flex flex-col items-center rounded-xl border border-slate-200 bg-white py-24 text-center text-sm text-slate-500" role="status">
          <Spinner size="lg" className="mb-2" />
          <p className="font-medium">{t.adminPages.fleet.loadingTelemetry}</p>
        </div>
      ) : (
        <div className="tracking-layout">
          <div className="min-w-0 overflow-hidden rounded-xl border border-slate-200 bg-white">
            <FleetMap
              vehicles={filteredVehicles}
              selectedVehicleId={effectiveSelectedVehicle?.vehicleId ?? null}
              onSelectVehicle={(v) => setSelectedVehicleId(v.vehicleId)}
              center={currentMapCenter.center}
              zoom={currentMapCenter.zoom}
              className="tracking-map"
            />
          </div>

          {/* Telemetry and Driver Details Panel */}
          <div className="tracking-panel flex flex-col justify-between gap-4 rounded-xl border border-slate-200 bg-white p-5 sm:p-6">
            {filteredVehicles.length === 0 ? (
              <div className="py-12 text-center text-xs text-slate-500">
                <p className="text-sm font-semibold text-slate-700">{t.adminPages.fleet.emptyHubTitle}</p>
                <p className="mt-1 text-slate-600">
                  {format(t.adminPages.fleet.emptyHubDesc, {
                    hub: selectedLocation?.name || t.adminPages.fleet.defaultOperationalName,
                  })}
                </p>
              </div>
            ) : (
              <div>
                <div className="mb-3 border-b border-slate-200 pb-3">
                  <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                    {t.adminPages.fleet.fleetUnitsLabel}{' '}
                    <span className="font-mono tabular-nums">({filteredVehicles.length})</span>{' '}
                    {selectedLocation ? `— ${selectedLocation.name}` : ''}
                  </span>
                  <div className="mt-2 flex max-h-48 flex-wrap gap-1.5 overflow-y-auto pr-1">
                    {filteredVehicles.map((v) => {
                      const visual = getVehicleConditionVisual(v.status, v.movement);
                      const isSelected = v.vehicleId === effectiveSelectedVehicle?.vehicleId;
                      return (
                        <button
                          key={v.vehicleId}
                          type="button"
                          onClick={() => setSelectedVehicleId(v.vehicleId)}
                          aria-pressed={isSelected}
                          className={`flex min-h-8 cursor-pointer items-center gap-1.5 rounded-full border px-2.5 py-1 font-mono text-xs font-medium tabular-nums transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900 ${
                            isSelected
                              ? 'border-brand-200 bg-brand-50 text-brand-700'
                              : 'border-slate-200 bg-white text-slate-600 hover:border-slate-300 hover:bg-slate-50'
                          }`}
                        >
                          <span
                            className="size-1.5 shrink-0 rounded-full"
                            style={{ backgroundColor: visual.color }}
                            aria-hidden="true"
                          />
                          <span>{v.plateNumber}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>

              {effectiveSelectedVehicle ? (() => {
                const selectedVehicle = effectiveSelectedVehicle;
                const waUrl = activeWaUrl;
                const speedKmhText =
                  typeof selectedVehicle.speedMps === 'number' && Number.isFinite(selectedVehicle.speedMps)
                    ? (selectedVehicle.speedMps * 3.6).toFixed(1)
                    : '—';
                const movingNow = selectedVehicle.movement === 'MOVING';
                return (
                <div className="space-y-4 rounded-lg border border-slate-200 bg-white p-4 text-sm">
                  <div>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="inline-block rounded-md border border-slate-200 bg-slate-50 px-3 py-1 font-mono text-sm font-semibold tracking-wide tabular-nums text-slate-900">
                        {selectedVehicle.plateNumber}
                      </span>
                      <StatusBadge status={selectedVehicle.status} />
                    </div>
                    {selectedVehicle.brand && (
                      <p className="mt-1 text-xs font-medium text-slate-500">
                        {selectedVehicle.brand} {selectedVehicle.model}
                      </p>
                    )}
                    {(selectedVehicle.homeLocation || selectedVehicle.currentOperationalLocation) && (
                      <div className="mt-2 flex flex-wrap items-center gap-1.5">
                        {selectedVehicle.homeLocation && (
                          <LocationBadge
                            type="home"
                            name={selectedVehicle.homeLocation.name}
                            code={selectedVehicle.homeLocation.code}
                          />
                        )}
                        {selectedVehicle.currentOperationalLocation && (
                          <LocationBadge
                            type="current"
                            name={selectedVehicle.currentOperationalLocation.name}
                            code={selectedVehicle.currentOperationalLocation.code}
                          />
                        )}
                      </div>
                    )}

                    <div
                      className="mt-2.5 flex flex-wrap items-center justify-between gap-2 rounded-md border p-2 text-xs"
                      style={{
                        backgroundColor: `${getVehicleConditionVisual(selectedVehicle.status, selectedVehicle.movement).color}0F`,
                        borderColor: `${getVehicleConditionVisual(selectedVehicle.status, selectedVehicle.movement).color}33`,
                      }}
                    >
                      <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                        {t.adminPages.fleet.radarConditionLabel}
                      </span>
                      <span
                        className="text-xs font-semibold uppercase tracking-wide"
                        style={{
                          color: getVehicleConditionVisual(selectedVehicle.status, selectedVehicle.movement).color,
                        }}
                      >
                        {translateVehicleCondition(
                          locale,
                          getVehicleConditionVisual(selectedVehicle.status, selectedVehicle.movement).badgeText
                        )}
                      </span>
                    </div>
                  </div>

                  <div className="grid grid-cols-1 gap-3 border-t border-slate-100 pt-3 text-xs min-[360px]:grid-cols-2">
                    <div className="col-span-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                          {t.adminPages.fleet.speedLabel}
                        </span>
                        <Icon
                          name="gauge"
                          className={`size-4 ${movingNow ? 'text-brand-600' : 'text-slate-400'}`}
                        />
                      </div>
                      <div className="mt-1 flex items-baseline gap-1.5">
                        <span className="font-mono text-2xl font-semibold leading-none tabular-nums text-slate-900">
                          {speedKmhText}
                        </span>
                        {speedKmhText !== '—' && (
                          <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                            {t.map.kmh}
                          </span>
                        )}
                      </div>
                    </div>
                    <div>
                      <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                        {t.adminPages.fleet.movementLabel}
                      </span>
                      <div className="mt-1">
                        <MovementBadge movement={selectedVehicle.movement} />
                      </div>
                    </div>
                    <div>
                      <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                        {t.adminPages.fleet.accuracyLabel}
                      </span>
                      <div className="mt-1">
                        <GPSBadge accuracyM={selectedVehicle.accuracyM} />
                      </div>
                      {typeof selectedVehicle.accuracyM === 'number' && selectedVehicle.accuracyM > 100 && (
                        <div className="mt-1 flex items-start gap-1.5 rounded-md border border-warning-200 bg-warning-50 px-1.5 py-1 text-[10px] font-medium text-warning-700">
                          <Icon name="alert" className="mt-px size-3 shrink-0 text-warning-600" />
                          <span>{format(t.adminPages.fleet.cellWifiEstimated, { m: Math.round(selectedVehicle.accuracyM) })}</span>
                        </div>
                      )}
                    </div>
                  </div>

                  <div className="space-y-0.5 border-t border-slate-100 pt-3 text-xs">
                    <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                      {t.adminPages.fleet.telemetryTimeLabel}
                    </span>
                    <div className="font-mono text-[11px] font-medium tabular-nums text-slate-700">
                      <RelativeTime date={selectedVehicle.recordedAt} />
                    </div>
                  </div>

                  {selectedVehicle.driverName && (
                    <div className="space-y-1.5 border-t border-slate-100 pt-3 text-xs">
                      <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                        {t.adminPages.fleet.operatorLabel}
                      </span>
                      <div className="font-semibold text-slate-900">{selectedVehicle.driverName}</div>
                      {selectedVehicle.driverPhone && (
                        <div>
                          {waUrl ? (
                            <a
                              href={waUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="inline-flex items-center gap-1.5 rounded-lg border border-brand-200 bg-brand-50 px-2.5 py-1 text-xs font-medium text-brand-700 transition-colors hover:border-brand-300 hover:bg-brand-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900"
                            >
                              <Icon name="message" className="size-3.5 shrink-0" />
                              <span className="tabular-nums">{t.common.whatsapp} {selectedVehicle.driverPhone}</span>
                            </a>
                          ) : (
                            <span className="font-mono font-medium tabular-nums text-slate-600">{selectedVehicle.driverPhone}</span>
                          )}
                        </div>
                      )}
                    </div>
                  )}

                  {selectedVehicle.activeRelocation && (
                    <div className="space-y-1.5 rounded-xl border border-brand-200 bg-brand-50/70 p-3 text-xs">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[10px] font-bold uppercase tracking-wider text-brand-700">
                          {t.adminPages.fleet.relocationTag}
                        </span>
                        <span className="font-mono text-[11px] font-semibold text-brand-800">
                          {selectedVehicle.activeRelocation.relocationCode}
                        </span>
                      </div>
                      <div className="font-semibold text-slate-900">
                        {selectedVehicle.activeRelocation.fromLocation.name} → {selectedVehicle.activeRelocation.toLocation.name}
                      </div>
                    </div>
                  )}

                  {(selectedVehicle.tripOrigin || selectedVehicle.tripDestination) && (
                    <div className="space-y-1 border-t border-slate-100 pt-3 text-xs text-slate-600">
                      {selectedVehicle.tripOrigin && (
                        <div>
                          <strong className="font-semibold text-slate-800">{t.adminPages.fleet.originLabel}</strong> {selectedVehicle.tripOrigin}
                        </div>
                      )}
                      {selectedVehicle.tripDestination && (
                        <div>
                          <strong className="font-semibold text-slate-800">{t.adminPages.fleet.destinationLabel}</strong> {selectedVehicle.tripDestination}
                        </div>
                      )}
                    </div>
                  )}
                </div>
                );
              })() : (
                <div className="py-6 text-center text-xs font-medium text-slate-600">
                  {t.adminPages.fleet.selectMarkerHint}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    )}
  </div>
);
}

export default function AdminFleetMapPage() {
  const { t } = useTranslation();
  return (
    <Suspense
      fallback={
        <div className="flex flex-col items-center rounded-xl border border-slate-200 bg-white py-24 text-center text-xs text-slate-500" role="status">
          <Spinner size="md" className="mb-2" />
          <p className="font-medium">{t.adminPages.fleet.loadingSuspense}</p>
        </div>
      }
    >
      <AdminFleetMapContent />
    </Suspense>
  );
}
