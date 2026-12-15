'use client';

import React, { useState, useEffect, useMemo, useCallback, useRef, Suspense } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { StatusBadge } from '@/components/ui/StatusBadge';
import { LocationBadge } from '@/components/ui/LocationBadge';
import { Drawer } from '@/components/ui/Drawer';
import { Pagination } from '@/components/ui/Pagination';
import { Spinner } from '@/components/ui/Spinner';
import { ErrorBanner } from '@/components/ui/ErrorBanner';
import { useTranslation } from '@/components/providers/LanguageProvider';
import { translateTransmission, translateVehicleType } from '@/lib/i18n';
import { BookingModal, LocationOption } from '@/components/booking/BookingModal';
import { Icon } from '@/components/ui/Icon';
import { MotionBentoCard } from '@/components/ui/MotionBentoCard';
import { fetchOperationalLocationsCached } from '@/lib/client-api-cache';
import { readErrorMessage, safeJson } from '@/lib/fetch-json';

interface VehicleLocation {
  id: string;
  name: string;
  code: string;
}

interface Vehicle {
  id: string;
  plateNumber: string;
  brand: string;
  model: string;
  vehicleType: string;
  seatingCapacity: number;
  transmission?: string | null;
  imageUrl?: string | null;
  status: string;
  homeLocation?: VehicleLocation | null;
  currentLocation?: VehicleLocation | null;
  currentOperationalLocation?: VehicleLocation | null;
  currentDriver?: {
    id: string;
    licenseNumber: string;
    status: string;
    user: {
      id: string;
      name: string;
      phone: string;
    };
  } | null;
}

function UserVehiclesContent() {
  const { locale, t, format } = useTranslation();
  const router = useRouter();
  const searchParams = useSearchParams();

  const [vehicles, setVehicles] = useState<Vehicle[]>([]);
  const [locations, setLocations] = useState<LocationOption[]>([]);
  const [totalRecords, setTotalRecords] = useState(0);
  const [totalPages, setTotalPages] = useState(1);
  const [page, setPage] = useState(1);

  // Filters synced with URL
  const [search, setSearch] = useState(searchParams.get('search') || '');
  const [seatsFilter, setSeatsFilter] = useState(searchParams.get('seats') || '');
  const [statusFilter, setStatusFilter] = useState(searchParams.get('status') || '');
  const [locationFilter, setLocationFilter] = useState(
    searchParams.get('locationId') || searchParams.get('location_id') || ''
  );

  const [isLoading, setIsLoading] = useState(true);
  const [apiError, setApiError] = useState<string | null>(null);

  // Selected vehicle for details drawer
  const [selectedVehicle, setSelectedVehicle] = useState<Vehicle | null>(null);

  // Booking modal state
  const [isBookingOpen, setIsBookingOpen] = useState(false);
  const [bookingVehicle, setBookingVehicle] = useState<Vehicle | null>(null);
  const [sharedDestinationUrl, setSharedDestinationUrl] = useState<string | null>(null);

  // Consume shared destination on mount
  useEffect(() => {
    const raw = sessionStorage.getItem('kcic_share_destination');
    if (raw) {
      sessionStorage.removeItem('kcic_share_destination');
      const timer = setTimeout(() => {
        setSharedDestinationUrl(raw);
        setIsBookingOpen(true);
      }, 0);
      return () => clearTimeout(timer);
    }
  }, []);

  // Fetch operational locations for filter (5-minute cached client fetch)
  useEffect(() => {
    let active = true;
    void fetchOperationalLocationsCached().then((list) => {
      if (active) setLocations(list.map((loc) => ({ ...loc, isActive: true })));
    });
    return () => {
      active = false;
    };
  }, []);

  const searchRef = useRef('');
  const syncUrlParams = useCallback((newParams: Record<string, string>) => {
    const params = new URLSearchParams(searchParams.toString());
    Object.entries(newParams).forEach(([k, v]) => {
      if (v) params.set(k, v);
      else params.delete(k);
    });
    if (params.toString() !== searchParams.toString()) {
      router.replace(`/user/vehicles?${params.toString()}`);
    }
  }, [router, searchParams]);

  const fetchVehicles = useCallback(async (targetPage = 1, explicitSearch?: string) => {
    setIsLoading(true);
    setApiError(null);
    try {
      const effectiveSearch = (explicitSearch ?? searchRef.current).trim();
      const params = new URLSearchParams({
        page: String(targetPage),
        limit: '12',
      });
      if (effectiveSearch) params.set('search', effectiveSearch);
      if (seatsFilter) params.set('seats', seatsFilter);
      if (statusFilter) params.set('status', statusFilter);
      if (locationFilter) params.set('locationId', locationFilter);

      const res = await fetch(`/api/vehicles?${params.toString()}`);
      if (res.ok) {
        const json = await safeJson<{
          data?: Vehicle[];
          vehicles?: Vehicle[];
          pagination?: { total?: number; totalPages?: number };
        }>(res);
        const list = json?.data || json?.vehicles || [];
        setVehicles(list);
        setTotalRecords(json?.pagination?.total ?? list.length);
        setTotalPages(json?.pagination?.totalPages ?? 1);
        setPage(targetPage);
      } else {
        setApiError(await readErrorMessage(res, t.userPages.vehicles.failedLoad));
      }
    } catch {
      setApiError(t.userPages.vehicles.networkError);
    } finally {
      setIsLoading(false);
    }
  }, [seatsFilter, statusFilter, locationFilter, t.userPages.vehicles.failedLoad, t.userPages.vehicles.networkError]);

  useEffect(() => {
    searchRef.current = search;
  }, [search]);

  useEffect(() => {
    const timer = setTimeout(() => {
      void fetchVehicles(1);
      syncUrlParams({
        search: searchRef.current.trim(),
        seats: seatsFilter,
        status: statusFilter,
        locationId: locationFilter,
      });
    }, 0);
    return () => clearTimeout(timer);
  }, [fetchVehicles, syncUrlParams, seatsFilter, statusFilter, locationFilter]);

  const handleSearchSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    void fetchVehicles(1, search);
    syncUrlParams({
      search: search.trim(),
      seats: seatsFilter,
      status: statusFilter,
      locationId: locationFilter,
    });
  };

  const handleOpenBooking = (v?: Vehicle) => {
    setBookingVehicle(v || null);
    setIsBookingOpen(true);
  };

  // Memoize to avoid creating a new object reference on every render,
  // which would re-trigger BookingModal's initialization useEffect.
  const memoizedVehiclePref = useMemo(() => {
    if (!bookingVehicle) return null;
    return {
      id: bookingVehicle.id,
      plateNumber: bookingVehicle.plateNumber,
      brand: bookingVehicle.brand,
      model: bookingVehicle.model,
      vehicleType: bookingVehicle.vehicleType,
      seatingCapacity: bookingVehicle.seatingCapacity,
      status: bookingVehicle.status,
      homeLocationId: bookingVehicle.homeLocation?.id,
      currentLocationId: (bookingVehicle.currentLocation || bookingVehicle.currentOperationalLocation)?.id,
    };
  }, [bookingVehicle]);

  return (
    <div className="space-y-5">
      {/* Header */}
      <div className="mb-7 flex flex-col gap-6 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <p className="eyebrow">{t.userPages.vehicles.eyebrow}</p>
          <h1 className="page-heading mt-2">{t.userPages.vehicles.heading}</h1>
          <p className="mt-3 max-w-md text-sm font-medium leading-relaxed text-slate-500">
            {t.userPages.vehicles.description}
          </p>
        </div>
        <button
          type="button"
          onClick={() => handleOpenBooking()}
          className="button-primary self-start"
        >
          <Icon name="plus" className="size-4" /><span>{t.userPages.vehicles.newBookingBtn}</span>
        </button>
      </div>

      {apiError && <ErrorBanner message={apiError} onDismiss={() => setApiError(null)} />}

      {/* Filter and Search Bar */}
      <div className="surface flex flex-col items-stretch justify-between gap-3 p-3.5 xl:flex-row xl:items-center sm:p-4">
        <form onSubmit={handleSearchSubmit} className="flex min-w-0 flex-1 items-center gap-2">
          <div className="relative min-w-0 flex-1">
            <Icon
              name="search"
              className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-slate-400"
            />
            <input
              type="text"
              placeholder={t.userPages.vehicles.searchPlaceholder}
              aria-label={t.userPages.vehicles.searchAria}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="h-10 w-full rounded-lg border border-slate-200 bg-white pl-9 pr-3 text-sm text-slate-900 outline-none transition placeholder:text-slate-400 hover:border-slate-300 focus:border-brand-500 focus:ring-3 focus:ring-brand-500/15"
            />
          </div>
          <button type="submit" className="button-secondary">
            {t.userPages.vehicles.searchBtn}
          </button>
        </form>

        <div className="grid grid-cols-1 gap-2 min-[420px]:grid-cols-2 xl:flex xl:flex-wrap">
          {/* Operational Location Filter */}
          <select
            aria-label={t.userPages.vehicles.locationAria}
            value={locationFilter}
            onChange={(e) => setLocationFilter(e.target.value)}
            className="h-10 w-full min-w-0 max-w-full cursor-pointer rounded-lg border border-slate-200 bg-white px-2.5 !py-1.5 text-xs font-medium text-slate-700 outline-none transition hover:border-slate-300 focus:border-brand-500 focus:ring-3 focus:ring-brand-500/15 xl:w-auto"
          >
            <option value="">{t.userPages.vehicles.allLocations}</option>
            {locations.map((loc) => (
              <option key={loc.id} value={loc.id}>
                {loc.name} ({loc.code})
              </option>
            ))}
          </select>

          {/* Seats Filter */}
          <select
            aria-label={t.userPages.vehicles.capacityAria}
            value={seatsFilter}
            onChange={(e) => setSeatsFilter(e.target.value)}
            className="h-10 w-full min-w-0 max-w-full cursor-pointer rounded-lg border border-slate-200 bg-white px-2.5 !py-1.5 text-xs font-medium text-slate-700 outline-none transition hover:border-slate-300 focus:border-brand-500 focus:ring-3 focus:ring-brand-500/15 xl:w-auto"
          >
            <option value="">{t.userPages.vehicles.allCapacities}</option>
            <option value="4">{format(t.userPages.vehicles.seatsMinOption, { n: 4 })}</option>
            <option value="5">{format(t.userPages.vehicles.seatsMinOption, { n: 5 })}</option>
            <option value="7">{format(t.userPages.vehicles.seatsMinOption, { n: 7 })}</option>
            <option value="10">{format(t.userPages.vehicles.seatsMinOption, { n: 10 })}</option>
          </select>

          {/* Status Filter */}
          <select
            aria-label={t.userPages.vehicles.availabilityAria}
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            className="h-10 w-full min-w-0 max-w-full cursor-pointer rounded-lg border border-slate-200 bg-white px-2.5 !py-1.5 text-xs font-medium text-slate-700 outline-none transition hover:border-slate-300 focus:border-brand-500 focus:ring-3 focus:ring-brand-500/15 xl:w-auto"
          >
            <option value="">{t.userPages.vehicles.allStatuses}</option>
            <option value="AVAILABLE">{t.statuses.AVAILABLE}</option>
            <option value="RESERVED">{t.statuses.RESERVED}</option>
            <option value="IN_USE">{t.statuses.IN_USE}</option>
            <option value="MAINTENANCE">{t.statuses.MAINTENANCE}</option>
          </select>
        </div>
      </div>

      {/* Grid of Vehicles */}
      {isLoading ? (
        <div className="py-20 text-center text-sm font-medium text-slate-500">
          <Spinner size="lg" className="mb-2" />
          <div>{t.userPages.vehicles.loadingCatalog}</div>
        </div>
      ) : vehicles.length === 0 ? (
        <div className="surface space-y-3 px-6 py-12 text-center">
          <div className="text-sm font-medium text-slate-600">{t.userPages.vehicles.emptyFilter}</div>
          {locationFilter && (
            <div className="mx-auto max-w-lg space-y-3 rounded-xl border border-warning-200 bg-warning-50 p-4 text-left text-xs leading-relaxed text-warning-800">
              <div className="flex items-start gap-2.5">
                <Icon name="alert" className="mt-0.5 size-4 shrink-0 text-warning-600" />
                <div>
                  <p className="font-semibold text-warning-900">{t.userPages.vehicles.emptyHubBannerTitle}</p>
                  <p className="mt-0.5">{t.userPages.vehicles.emptyHubBannerDesc}</p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => handleOpenBooking()}
                className="button-primary w-full justify-center sm:w-auto"
              >
                <Icon name="plus" className="size-4" />
                <span>{t.userPages.vehicles.requestManualBookingBtn}</span>
              </button>
            </div>
          )}
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2 xl:grid-cols-3">
          {vehicles.map((v, index) => {
            const currentLoc = v.currentLocation || v.currentOperationalLocation;
            return (
              <MotionBentoCard
                key={v.id}
                index={index}
                className="flex flex-col overflow-hidden rounded-xl border border-slate-200 bg-white transition-colors hover:border-slate-300"
              >
                {/* Thumbnail */}
                <div className="relative flex h-44 items-center justify-center overflow-hidden border-b border-slate-100 bg-slate-50">
                  {v.imageUrl ? (
                    <img
                      src={v.imageUrl}
                      alt={`${v.brand} ${v.model}`}
                      loading="lazy"
                      className="h-full w-full object-cover"
                    />
                  ) : (
                    <div className="flex flex-col items-center text-slate-300">
                      <Icon name="car" className="size-10" />
                      <span className="mt-2 font-mono text-[10px] uppercase tracking-[0.16em] text-slate-400">
                        {translateVehicleType(locale, v.vehicleType)}
                      </span>
                    </div>
                  )}
                  <div className="absolute right-3 top-3">
                    <StatusBadge status={v.status} />
                  </div>
                </div>

                <div className="flex flex-1 flex-col gap-3 p-4">
                  <div>
                    <h3 className="text-lg font-semibold leading-tight tracking-tight text-slate-900">
                      {v.brand} {v.model}
                    </h3>
                    <div className="mt-1 inline-block rounded border border-slate-200 bg-slate-50 px-1.5 py-0.5 font-mono text-[11px] font-semibold tracking-wide text-slate-600 tabular-nums">
                      {v.plateNumber}
                    </div>
                  </div>

                  {/* Operational Locations Badges */}
                  <div className="flex flex-wrap items-center gap-1.5">
                    {v.homeLocation && (
                      <LocationBadge
                        type="home"
                        name={v.homeLocation.name}
                        code={v.homeLocation.code}
                      />
                    )}
                    {currentLoc && (
                      <LocationBadge
                        type="current"
                        name={currentLoc.name}
                        code={currentLoc.code}
                      />
                    )}
                  </div>

                  <div className="mt-auto grid grid-cols-1 gap-2 border-t border-slate-100 pt-3 text-xs min-[360px]:grid-cols-2">
                    <div>
                      <span className="block text-[10px] font-semibold uppercase tracking-[0.12em] text-slate-500">
                        {t.userPages.vehicles.capacityLabel}
                      </span>
                      <span className="font-medium text-slate-700 tabular-nums">
                        {format(t.userPages.vehicles.seatsUnit, { count: v.seatingCapacity })}
                      </span>
                    </div>
                    <div>
                      <span className="block text-[10px] font-semibold uppercase tracking-[0.12em] text-slate-500">
                        {t.userPages.vehicles.gearboxLabel}
                      </span>
                      <span className="font-medium text-slate-700">
                        {translateTransmission(locale, v.transmission || 'AUTOMATIC')}
                      </span>
                    </div>
                  </div>

                  {v.currentDriver?.user && (
                    <div className="truncate border-t border-slate-100 pt-3 text-[11px] font-medium text-slate-500">
                      {t.userPages.vehicles.driverLabel}{' '}
                      <span className="font-semibold text-slate-700">{v.currentDriver.user.name}</span>
                    </div>
                  )}
                </div>

                {/* Action buttons */}
                <div className="flex flex-wrap items-center gap-2 border-t border-slate-100 bg-white px-4 py-3">
                  <button
                    type="button"
                    onClick={() => setSelectedVehicle(v)}
                    className="button-secondary min-w-0 flex-1"
                  >
                    {t.userPages.vehicles.detailBtn}
                  </button>
                  <button
                    type="button"
                    onClick={() => handleOpenBooking(v)}
                    className="button-primary min-w-0 flex-1"
                  >
                    {t.userPages.vehicles.bookBtn}
                  </button>
                </div>
              </MotionBentoCard>
            );
          })}
        </div>
      )}

      {/* Pagination */}
      <Pagination
        page={page}
        totalPages={totalPages}
        totalRecords={totalRecords}
        onPageChange={(p) => fetchVehicles(p)}
      />

      {/* Vehicle Details Drawer */}
      <Drawer
        isOpen={Boolean(selectedVehicle)}
        onClose={() => setSelectedVehicle(null)}
        title={selectedVehicle ? `${selectedVehicle.brand} ${selectedVehicle.model}` : t.userPages.vehicles.drawerFallbackTitle}
        description={selectedVehicle?.plateNumber}
        footer={
          selectedVehicle ? (
            <button
              type="button"
              onClick={() => {
                const target = selectedVehicle;
                setSelectedVehicle(null);
                handleOpenBooking(target);
              }}
              className="cursor-pointer rounded-lg bg-brand-600 px-4 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-brand-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900"
            >
              {t.userPages.vehicles.bookThisVehicleBtn}
            </button>
          ) : null
        }
      >
        {selectedVehicle && (
          <div className="space-y-4 text-sm">
            {selectedVehicle.imageUrl && (
              <img
                src={selectedVehicle.imageUrl}
                alt={selectedVehicle.brand}
                className="h-48 w-full rounded-xl border border-slate-200 object-cover"
              />
            )}

            <div className="flex items-center justify-between border-b border-slate-100 pb-3">
              <span className="text-[10px] font-semibold uppercase tracking-[0.14em] text-slate-400">{t.userPages.vehicles.statusLabel}</span>
              <StatusBadge status={selectedVehicle.status} />
            </div>

            {/* Locations in Drawer */}
            <div className="space-y-2 border-b border-slate-100 pb-3 text-xs">
              <div className="flex items-center justify-between gap-3">
                <span className="font-medium text-slate-500">{t.userPages.vehicles.homeBaseLabel}</span>
                {selectedVehicle.homeLocation ? (
                  <LocationBadge
                    type="home"
                    name={selectedVehicle.homeLocation.name}
                    code={selectedVehicle.homeLocation.code}
                  />
                ) : (
                  <span className="text-slate-400">{t.userPages.vehicles.notAssigned}</span>
                )}
              </div>
              <div className="flex items-center justify-between gap-3">
                <span className="font-medium text-slate-500">{t.userPages.vehicles.currentLocationLabel}</span>
                {(selectedVehicle.currentLocation || selectedVehicle.currentOperationalLocation) ? (
                  <LocationBadge
                    type="current"
                    name={(selectedVehicle.currentLocation || selectedVehicle.currentOperationalLocation)?.name}
                    code={(selectedVehicle.currentLocation || selectedVehicle.currentOperationalLocation)?.code}
                  />
                ) : (
                  <span className="text-slate-400">{t.userPages.vehicles.notAssigned}</span>
                )}
              </div>
            </div>

            <div className="grid grid-cols-1 gap-4 border-b border-slate-100 pb-3 sm:grid-cols-2">
              <div>
                <span className="block text-[10px] font-semibold uppercase tracking-[0.12em] text-slate-400">{t.userPages.vehicles.typeLabel}</span>
                <span className="font-medium text-slate-800">{translateVehicleType(locale, selectedVehicle.vehicleType)}</span>
              </div>
              <div>
                <span className="block text-[10px] font-semibold uppercase tracking-[0.12em] text-slate-400">{t.userPages.vehicles.capacitySpec}</span>
                <span className="font-medium text-slate-800 tabular-nums">
                  {format(t.userPages.vehicles.passengersCount, { count: selectedVehicle.seatingCapacity })}
                </span>
              </div>
              <div>
                <span className="block text-[10px] font-semibold uppercase tracking-[0.12em] text-slate-400">{t.userPages.vehicles.transmissionLabel}</span>
                <span className="font-medium text-slate-800">
                  {translateTransmission(locale, selectedVehicle.transmission || 'AUTOMATIC')}
                </span>
              </div>
              <div>
                <span className="block text-[10px] font-semibold uppercase tracking-[0.12em] text-slate-400">{t.userPages.vehicles.plateLabel}</span>
                <span className="font-mono font-medium tabular-nums text-slate-800">
                  {selectedVehicle.plateNumber}
                </span>
              </div>
            </div>

            {selectedVehicle.currentDriver?.user && (
              <div className="pt-1">
                <span className="block text-[10px] font-semibold uppercase tracking-[0.12em] text-slate-400">
                  {t.userPages.vehicles.assignedDriverLabel}
                </span>
                <div className="mt-1">
                  <div className="font-medium text-slate-800">{selectedVehicle.currentDriver.user.name}</div>
                  <div className="text-xs tabular-nums text-slate-500">{selectedVehicle.currentDriver.user.phone}</div>
                </div>
              </div>
            )}
          </div>
        )}
      </Drawer>

      {/* Unified Reworked Booking Modal */}
      <BookingModal
        isOpen={isBookingOpen}
        onClose={() => {
          setIsBookingOpen(false);
          setBookingVehicle(null);
          setSharedDestinationUrl(null);
        }}
        onSuccess={() => {
          fetchVehicles(page);
        }}
        initialVehiclePreference={memoizedVehiclePref}
        initialLocationId={locationFilter || undefined}
        initialDestinationUrl={sharedDestinationUrl}
      />
    </div>
  );
}

export default function UserVehiclesPage() {
  return (
    <Suspense
      fallback={
        <div className="py-20 text-center text-sm font-medium text-slate-500">
          <Spinner size="lg" className="mb-2" />
        </div>
      }
    >
      <UserVehiclesContent />
    </Suspense>
  );
}
