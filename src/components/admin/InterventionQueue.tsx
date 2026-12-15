'use client';

import React, { useState, useEffect, useCallback } from 'react';
import { useVisibilityPolling } from '@/hooks/useVisibilityPolling';
import { StatusBadge } from '@/components/ui/StatusBadge';
import { Spinner } from '@/components/ui/Spinner';
import { ErrorBanner } from '@/components/ui/ErrorBanner';
import { FleetMap, VehicleMarkerData } from '@/components/map';
import { useTranslation } from '@/components/providers/LanguageProvider';
import { formatBookingDateTime, isLastMinuteBooking } from '@/lib/booking-time';
import { formatEta } from '@/components/booking/DispatchProgress';
import { Icon } from '@/components/ui/Icon';

export interface CandidateDriver {
  driverId: string;
  driverName?: string;
  name?: string;
  phone?: string | null;
  licenseNumber?: string;
  vehicleId?: string;
  plateNumber?: string;
  vehiclePlateNumber?: string;
  vehicleBrand?: string;
  vehicleModel?: string;
  vehicleType?: string;
  seatingCapacity?: number;
  lat?: number | null;
  lng?: number | null;
  accuracyM?: number;
  receivedAt?: string | Date | null;
  etaSeconds?: number | null;
  etaEstimated?: boolean;
  rank?: number;
}

export interface InterventionBooking {
  id: string;
  bookingNumber: string;
  pickupLocation: string;
  destination: string;
  departureAt: string;
  createdAt?: string;
  passengerCount: number;
  purpose: string;
  notes?: string | null;
  status: string;
  operationalLocation?: {
    id: string;
    name: string;
    code: string;
  } | null;
}

export function InterventionQueue({ onAssigned }: { onAssigned?: () => void }) {
  const { locale, t, format } = useTranslation();
  const [bookings, setBookings] = useState<InterventionBooking[]>([]);
  const [selectedBookingId, setSelectedBookingId] = useState<string | null>(null);
  const [candidates, setCandidates] = useState<CandidateDriver[]>([]);
  const [loadingBookings, setLoadingBookings] = useState(true);
  const [loadingCandidates, setLoadingCandidates] = useState(false);
  const [assigningDriverId, setAssigningDriverId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);

  const fetchInterventions = useCallback(async (isInitial = false) => {
    if (isInitial) setLoadingBookings(true);
    try {
      const res = await fetch('/api/bookings?status=ADMIN_INTERVENTION&limit=20');
      if (res.ok) {
        const json = await res.json();
        const list: InterventionBooking[] = json.data || [];
        setBookings(list);
        if (list.length > 0) {
          setSelectedBookingId((prev) => prev ?? list[0].id);
        } else {
          setSelectedBookingId(null);
          setCandidates([]);
        }
      }
    } catch {
      // ignore
    } finally {
      if (isInitial) setLoadingBookings(false);
    }
  }, []);

  const pollInterventions = useCallback(async () => {
    await fetchInterventions(false);
  }, [fetchInterventions]);

  useEffect(() => {
    const initTimer = setTimeout(() => {
      void fetchInterventions(true);
    }, 0);
    return () => clearTimeout(initTimer);
  }, [fetchInterventions]);

  useVisibilityPolling(pollInterventions, {
    intervalMs: 35_000,
    cooldownMs: 8_000,
    immediate: false,
  });

  // Fetch candidates when a booking is selected
  useEffect(() => {
    if (!selectedBookingId) {
      return;
    }

    const fetchCandidates = async () => {
      setLoadingCandidates(true);
      setActionError(null);
      try {
        const res = await fetch(`/api/admin/dispatch/${selectedBookingId}/candidates`);
        if (res.ok) {
          const json = await res.json();
          setCandidates(json.data || []);
        } else {
          const err = await res.json();
          setActionError(err.error?.message || t.admin.interventionQueue.errorLoadCandidates);
        }
      } catch {
        setActionError(t.admin.interventionQueue.errorNetworkCandidates);
      } finally {
        setLoadingCandidates(false);
      }
    };

    fetchCandidates();
  }, [selectedBookingId, t.admin.interventionQueue.errorLoadCandidates, t.admin.interventionQueue.errorNetworkCandidates]);

  const handleManualAssign = async (driverId: string) => {
    if (!selectedBookingId) return;
    setAssigningDriverId(driverId);
    setActionError(null);
    setSuccessMessage(null);

    try {
      const res = await fetch(`/api/admin/bookings/${selectedBookingId}/manual-assign`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ driverId }),
      });

      if (res.ok) {
        setSuccessMessage(t.admin.interventionQueue.assignSuccess);
        onAssigned?.();
        await fetchInterventions();
      } else {
        const err = await res.json();
        setActionError(err.error?.message || t.admin.interventionQueue.errorAssign);
      }
    } catch {
      setActionError(t.admin.interventionQueue.errorNetworkAssign);
    } finally {
      setAssigningDriverId(null);
    }
  };

  const selectedBooking = bookings.find((b) => b.id === selectedBookingId);
  const visibleCandidates = selectedBookingId ? candidates : [];

  // Map candidate locations into VehicleMarkerData for FleetMap
  const candidateMarkers: VehicleMarkerData[] = visibleCandidates
    .filter((c) => c.lat !== null && c.lat !== undefined && c.lng !== null && c.lng !== undefined)
    .map((c) => ({
      vehicleId: c.vehicleId || c.driverId,
      plateNumber: c.plateNumber || c.vehiclePlateNumber || 'VEHICLE',
      brand: c.vehicleBrand || '',
      model: c.vehicleModel || '',
      status: 'AVAILABLE',
      driverName: c.driverName || c.name || null,
      driverPhone: c.phone || null,
      lat: c.lat!,
      lng: c.lng!,
      accuracyM: c.accuracyM || 15,
      speedMps: null,
      headingDeg: null,
      recordedAt: c.receivedAt ? new Date(c.receivedAt).toISOString() : new Date().toISOString(),
      movement: 'STOPPED',
    }));

  if (loadingBookings && bookings.length === 0) {
    return (
      <div className="rounded-xl border border-slate-200 bg-white p-8 text-center text-xs text-slate-500" role="status">
        <Spinner size="md" className="mb-2" />
        <p className="font-medium">{t.admin.interventionQueue.checkingQueue}</p>
      </div>
    );
  }

  if (bookings.length === 0) {
    return (
      <div className="flex flex-col gap-3 rounded-xl border border-success-200 bg-success-50 px-4 py-3.5 text-xs sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-center gap-2.5">
          <span className="relative inline-flex size-2 shrink-0 rounded-full bg-success-600" aria-hidden="true" />
          <span className="font-semibold text-success-700">{t.admin.interventionQueue.queueClear}</span>
          <span className="font-medium text-success-700">
            {t.admin.interventionQueue.queueClearDesc}
          </span>
        </div>
        <span className="shrink-0 rounded-full border border-success-200 bg-white px-2.5 py-0.5 font-mono text-[11px] font-medium tabular-nums text-success-700">
          {t.admin.interventionQueue.pendingBadge}
        </span>
      </div>
    );
  }

  return (
    <div className="space-y-4 rounded-xl border border-slate-200 bg-white p-5">
      <div className="flex flex-col gap-2 border-b border-slate-200 pb-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-center gap-2.5">
          <span className="relative inline-flex size-2 shrink-0 rounded-full bg-warning-600 status-ping" aria-hidden="true" />
          <h2 className="text-sm font-semibold tracking-tight text-slate-900">
            {t.admin.interventionQueue.queueHeader} <span className="font-mono tabular-nums text-slate-500">({bookings.length})</span>
          </h2>
        </div>
        <span className="inline-flex items-center gap-1.5 rounded-full border border-warning-200 bg-warning-50 px-2.5 py-0.5 text-[11px] font-medium text-warning-700">
          <Icon name="alert" className="size-3 shrink-0" />
          {t.admin.interventionQueue.timeoutBadge}
        </span>
      </div>

      {actionError && <ErrorBanner message={actionError} onDismiss={() => setActionError(null)} />}
      {successMessage && (
        <div className="flex items-center gap-2 rounded-lg border border-success-200 bg-success-50 px-3 py-2.5 text-xs font-medium text-success-700">
          <Icon name="check" className="size-4 shrink-0 text-success-600" />
          <span>{successMessage}</span>
        </div>
      )}

      {/* Select booking pill list if multiple */}
      {bookings.length > 1 && (
        <div className="flex flex-wrap gap-1.5 pt-1">
          {bookings.map((b) => {
            const active = b.id === selectedBookingId;
            return (
              <button
                key={b.id}
                type="button"
                onClick={() => setSelectedBookingId(b.id)}
                aria-pressed={active}
                className={`max-w-full truncate cursor-pointer rounded-full border px-3 py-1 text-xs font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900 ${
                  active
                    ? 'border-brand-200 bg-brand-50 text-brand-700'
                    : 'border-slate-200 bg-white text-slate-600 hover:border-slate-300 hover:bg-slate-50'
                }`}
              >
                <span className="font-mono tabular-nums">#{b.bookingNumber}</span> ({b.pickupLocation} → {b.destination})
              </button>
            );
          })}
        </div>
      )}

      {selectedBooking && (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
          {/* Booking Summary Card */}
          <div className="min-w-0 space-y-3 rounded-lg border border-slate-200 bg-white p-4 text-xs">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <span className="font-mono text-sm font-semibold tabular-nums text-slate-900">
                #{selectedBooking.bookingNumber}
              </span>
              <StatusBadge status="ADMIN_INTERVENTION" />
            </div>

            {selectedBooking.operationalLocation && (
              <div className="font-medium text-slate-500">
                <span className="font-semibold text-slate-700">{t.admin.interventionQueue.hubLabel} </span>
                {selectedBooking.operationalLocation.name} ({selectedBooking.operationalLocation.code})
              </div>
            )}

            <div className="space-y-2 border-t border-slate-100 pt-2">
              <div>
                <span className="block text-[10px] font-semibold uppercase tracking-wider text-slate-400">{t.admin.interventionQueue.pickup}</span>
                <span className="font-medium text-slate-800">{selectedBooking.pickupLocation}</span>
              </div>
              <div>
                <span className="block text-[10px] font-semibold uppercase tracking-wider text-slate-400">{t.admin.interventionQueue.destination}</span>
                <span className="font-medium text-slate-800">{selectedBooking.destination}</span>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-2 border-t border-slate-100 pt-2">
              <div>
                <span className="block text-[10px] font-semibold uppercase tracking-wider text-slate-400">{t.admin.interventionQueue.passengers}</span>
                <span className="font-medium tabular-nums text-slate-800">{format(t.common.personCount, { count: selectedBooking.passengerCount })}</span>
              </div>
              <div>
                <span className="block text-[10px] font-semibold uppercase tracking-wider text-slate-400">{t.admin.interventionQueue.departure}</span>
                <span className="font-mono font-medium tabular-nums text-slate-800">
                  {formatBookingDateTime(selectedBooking.departureAt, locale)}
                </span>
              </div>
              {selectedBooking.createdAt && (
                <div className="col-span-2 flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 pt-2">
                  <div>
                    <span className="block text-[10px] font-semibold uppercase tracking-wider text-slate-400">{t.admin.interventionQueue.bookedAt}</span>
                    <span className="font-medium tabular-nums text-slate-700">
                      {formatBookingDateTime(selectedBooking.createdAt, locale)}
                    </span>
                  </div>
                  {isLastMinuteBooking(selectedBooking.createdAt, selectedBooking.departureAt) && (
                    <span className="inline-flex items-center rounded border border-warning-200 bg-warning-50 px-1.5 py-0.5 text-[10px] font-semibold text-warning-700">
                      {t.admin.interventionQueue.lastMinuteBadge}
                    </span>
                  )}
                </div>
              )}
            </div>

            {selectedBooking.purpose && (
              <div className="border-t border-slate-100 pt-2">
                <span className="block text-[10px] font-semibold uppercase tracking-wider text-slate-400">{t.admin.interventionQueue.purpose}</span>
                <p className="mt-0.5 font-medium text-slate-700">{selectedBooking.purpose}</p>
              </div>
            )}
          </div>

          {/* Candidate Drivers & Mini Map */}
          <div className="min-w-0 space-y-3 lg:col-span-2">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold uppercase tracking-wider text-slate-500">
                {t.admin.interventionQueue.eligibleDrivers} <span className="font-mono tabular-nums">({candidates.length})</span>
              </span>
              {loadingCandidates && <Spinner size="sm" />}
            </div>

            {/* Mini Map of Candidate Drivers */}
            {candidateMarkers.length > 0 && (
              <div className="h-44 w-full overflow-hidden rounded-lg border border-slate-200">
                <FleetMap
                  vehicles={candidateMarkers}
                  className="h-full w-full"
                />
              </div>
            )}

            {/* Candidate List */}
            {candidates.length === 0 ? (
              <div className="rounded-lg border border-dashed border-slate-200 bg-slate-50/60 p-6 text-center text-xs font-medium text-slate-500">
                {loadingCandidates
                  ? t.admin.interventionQueue.scanning
                  : t.admin.interventionQueue.noCandidates}
              </div>
            ) : (
              <div className="max-h-72 space-y-2 overflow-y-auto pr-1">
                {candidates.map((c) => {
                  const driverName = c.driverName || c.name || t.nav.roles.DRIVER;
                  const plate = c.plateNumber || c.vehiclePlateNumber || '—';
                  const cleanPhone = c.phone ? c.phone.replace(/\D/g, '') : '';
                  const waUrl = cleanPhone ? `https://wa.me/${cleanPhone}` : null;
                  const isAssigning = assigningDriverId === c.driverId;
                  const etaText = formatEta(c.etaSeconds, c.etaEstimated, locale);

                  return (
                    <div
                      key={c.driverId}
                      className="flex flex-col gap-3 rounded-lg border border-slate-200 bg-white p-3 text-xs transition-colors hover:border-slate-300 sm:flex-row sm:items-center sm:justify-between"
                    >
                      <div className="min-w-0 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-semibold text-slate-900">{driverName}</span>
                          {c.phone && <span className="font-mono tabular-nums text-slate-400">({c.phone})</span>}
                          {etaText && (
                            <span className="inline-flex items-center gap-1 rounded-full border border-info-200 bg-info-50 px-2 py-0.5 font-mono text-[10px] font-medium tabular-nums text-info-700">
                              {t.admin.interventionQueue.etaPrefix} {etaText}
                            </span>
                          )}
                        </div>

                        <div className="flex flex-wrap items-center gap-2 font-medium text-slate-500">
                          <span className="font-mono font-semibold tracking-wide tabular-nums text-slate-700">{plate}</span>
                          {(c.vehicleBrand || c.vehicleModel) && (
                            <span className="truncate">
                              • {c.vehicleBrand} {c.vehicleModel}
                            </span>
                          )}
                          {c.seatingCapacity && <span>• {c.seatingCapacity} {t.common.seats}</span>}
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-2 sm:shrink-0">
                        {waUrl && (
                          <a
                            href={waUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex min-h-11 items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 transition-colors hover:border-slate-300 hover:bg-slate-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900 sm:min-h-9"
                          >
                            <Icon name="message" className="size-3.5 shrink-0" />
                            <span>{t.admin.interventionQueue.whatsappBtn}</span>
                          </a>
                        )}

                        <button
                          type="button"
                          disabled={Boolean(assigningDriverId)}
                          onClick={() => handleManualAssign(c.driverId)}
                          className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg bg-brand-600 px-3.5 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-brand-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900 disabled:cursor-not-allowed disabled:opacity-50"
                        >
                          {isAssigning ? <Spinner size="sm" className="text-white" /> : t.admin.interventionQueue.assignDriverBtn}
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
