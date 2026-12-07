'use client';
/* eslint-disable @next/next/no-img-element */

import React, { useState } from 'react';
import { Icon } from '@/components/ui/Icon';
import { Modal } from '@/components/ui/Modal';
import { useTranslation } from '@/components/providers/LanguageProvider';
import { formatBookingDateTime } from '@/lib/booking-time';
import { getFuelLevelDisplayLabel } from '@/lib/watermark-photo';

export interface TripMeterEvidenceData {
  id: string;
  startOdometerKm?: number | null;
  startFuelLevel?: string | null;
  startDashboardPhotoUrl?: string | null;
  startPhotoCapturedAt?: string | null;
  startPhotoLat?: number | null;
  startPhotoLng?: number | null;
  endOdometerKm?: number | null;
  endFuelLevel?: string | null;
  endDashboardPhotoUrl?: string | null;
  endPhotoCapturedAt?: string | null;
  endPhotoLat?: number | null;
  endPhotoLng?: number | null;
}

interface TripEvidencePanelProps {
  trip?: TripMeterEvidenceData | null;
}

export function TripEvidencePanel({ trip }: TripEvidencePanelProps) {
  const { locale, t, format } = useTranslation();
  const [zoomPhase, setZoomPhase] = useState<'start' | 'end' | null>(null);

  if (!trip) {
    return null;
  }

  const hasStart = Boolean(
    trip.startDashboardPhotoUrl ||
      (trip.startOdometerKm !== null && trip.startOdometerKm !== undefined) ||
      trip.startFuelLevel
  );
  const hasEnd = Boolean(
    trip.endDashboardPhotoUrl ||
      (trip.endOdometerKm !== null && trip.endOdometerKm !== undefined) ||
      trip.endFuelLevel
  );

  if (!hasStart && !hasEnd) {
    return (
      <div className="rounded-xl border border-dashed border-slate-200 bg-slate-50/70 p-3.5 text-xs text-slate-500">
        {t.adminPages.bookings.evidenceEmptyLegacy}
      </div>
    );
  }

  const totalDistanceKm =
    typeof trip.startOdometerKm === 'number' &&
    typeof trip.endOdometerKm === 'number' &&
    trip.endOdometerKm >= trip.startOdometerKm
      ? trip.endOdometerKm - trip.startOdometerKm
      : null;

  const zoomUrl =
    zoomPhase === 'start'
      ? `/api/trips/${trip.id}/evidence/start`
      : zoomPhase === 'end'
        ? `/api/trips/${trip.id}/evidence/end`
        : null;

  return (
    <div className="space-y-3 rounded-xl border border-slate-200 bg-white p-3.5 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="flex items-center gap-1.5 font-semibold uppercase tracking-wider text-slate-700">
          <Icon name="gauge" className="size-4 text-brand-600" />
          <span>{t.adminPages.bookings.evidenceSectionTitle}</span>
        </span>
        {totalDistanceKm !== null && (
          <span className="rounded-md border border-brand-200 bg-brand-50 px-2.5 py-0.5 font-mono text-[11px] font-bold tabular-nums text-brand-700">
            {format(t.adminPages.bookings.evidenceTotalDistance, { km: totalDistanceKm })}
          </span>
        )}
      </div>

      {/* Odometer & Fuel Summary Comparison Strip */}
      <div className="grid grid-cols-2 gap-2 rounded-lg border border-slate-200 bg-slate-50 p-2.5">
        <div>
          <span className="block text-[10px] font-medium uppercase tracking-wider text-slate-500">
            {t.adminPages.bookings.evidenceOdoFlow}
          </span>
          <span className="mt-0.5 block font-mono text-xs font-semibold tabular-nums text-slate-900">
            {trip.startOdometerKm !== null && trip.startOdometerKm !== undefined
              ? `${trip.startOdometerKm} km`
              : '—'}{' '}
            →{' '}
            {trip.endOdometerKm !== null && trip.endOdometerKm !== undefined
              ? `${trip.endOdometerKm} km`
              : '—'}
          </span>
        </div>
        <div>
          <span className="block text-[10px] font-medium uppercase tracking-wider text-slate-500">
            {t.adminPages.bookings.evidenceFuelFlow}
          </span>
          <span className="mt-0.5 block font-mono text-xs font-semibold text-slate-900">
            {getFuelLevelDisplayLabel(trip.startFuelLevel, locale)} →{' '}
            {getFuelLevelDisplayLabel(trip.endFuelLevel, locale)}
          </span>
        </div>
      </div>

      {/* Side-by-side Watermarked Evidence Photos */}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        {/* Pre-Trip Card */}
        <div className="space-y-2 rounded-lg border border-slate-200 bg-slate-50/70 p-2.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[10px] font-bold uppercase tracking-wider text-slate-700">
              {t.adminPages.bookings.evidencePreTripLabel}
            </span>
            {trip.startOdometerKm !== null && trip.startOdometerKm !== undefined && (
              <span className="font-mono text-[11px] font-semibold tabular-nums text-slate-900">
                {trip.startOdometerKm} km
              </span>
            )}
          </div>
          {trip.startDashboardPhotoUrl ? (
            <button
              type="button"
              onClick={() => setZoomPhase('start')}
              className="group relative block w-full cursor-pointer overflow-hidden rounded-lg border border-slate-300 bg-slate-950"
            >
              <img
                src={`/api/trips/${trip.id}/evidence/start`}
                alt={t.adminPages.bookings.evidencePreTripLabel}
                className="h-36 w-full object-cover transition-transform group-hover:scale-[1.02]"
              />
              <span className="absolute right-2 top-2 inline-flex items-center gap-1 rounded bg-slate-900/80 px-2 py-0.5 text-[10px] font-semibold text-white">
                <Icon name="zoomIn" className="size-3" />
                <span>{t.adminPages.bookings.evidenceZoomBtn}</span>
              </span>
            </button>
          ) : (
            <div className="flex h-36 items-center justify-center rounded-lg border border-dashed border-slate-300 text-[11px] text-slate-400">
              {t.adminPages.bookings.evidenceNotCaptured}
            </div>
          )}
          <div className="space-y-0.5 text-[11px] text-slate-600">
            <div>
              {t.adminPages.bookings.evidenceFuelPrefix}{' '}
              <span className="font-semibold text-slate-900">
                {getFuelLevelDisplayLabel(trip.startFuelLevel, locale)}
              </span>
            </div>
            {trip.startPhotoCapturedAt && (
              <div className="font-mono text-[10px] tabular-nums text-slate-500">
                {formatBookingDateTime(trip.startPhotoCapturedAt, locale)}
              </div>
            )}
          </div>
        </div>

        {/* Post-Trip Card */}
        <div className="space-y-2 rounded-lg border border-slate-200 bg-slate-50/70 p-2.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[10px] font-bold uppercase tracking-wider text-slate-700">
              {t.adminPages.bookings.evidencePostTripLabel}
            </span>
            {trip.endOdometerKm !== null && trip.endOdometerKm !== undefined && (
              <span className="font-mono text-[11px] font-semibold tabular-nums text-slate-900">
                {trip.endOdometerKm} km
              </span>
            )}
          </div>
          {trip.endDashboardPhotoUrl ? (
            <button
              type="button"
              onClick={() => setZoomPhase('end')}
              className="group relative block w-full cursor-pointer overflow-hidden rounded-lg border border-slate-300 bg-slate-950"
            >
              <img
                src={`/api/trips/${trip.id}/evidence/end`}
                alt={t.adminPages.bookings.evidencePostTripLabel}
                className="h-36 w-full object-cover transition-transform group-hover:scale-[1.02]"
              />
              <span className="absolute right-2 top-2 inline-flex items-center gap-1 rounded bg-slate-900/80 px-2 py-0.5 text-[10px] font-semibold text-white">
                <Icon name="zoomIn" className="size-3" />
                <span>{t.adminPages.bookings.evidenceZoomBtn}</span>
              </span>
            </button>
          ) : (
            <div className="flex h-36 items-center justify-center rounded-lg border border-dashed border-slate-300 text-[11px] text-slate-400">
              {t.adminPages.bookings.evidenceNotCaptured}
            </div>
          )}
          <div className="space-y-0.5 text-[11px] text-slate-600">
            <div>
              {t.adminPages.bookings.evidenceFuelPrefix}{' '}
              <span className="font-semibold text-slate-900">
                {getFuelLevelDisplayLabel(trip.endFuelLevel, locale)}
              </span>
            </div>
            {trip.endPhotoCapturedAt && (
              <div className="font-mono text-[10px] tabular-nums text-slate-500">
                {formatBookingDateTime(trip.endPhotoCapturedAt, locale)}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Lightbox Modal for full-resolution inspection */}
      {zoomUrl && (
        <Modal
          isOpen={Boolean(zoomUrl)}
          onClose={() => setZoomPhase(null)}
          title={
            zoomPhase === 'start'
              ? t.adminPages.bookings.evidencePreTripLabel
              : t.adminPages.bookings.evidencePostTripLabel
          }
          maxWidth="2xl"
        >
          <div className="space-y-3">
            <img
              src={zoomUrl}
              alt={zoomPhase === 'start' ? 'Pre-Trip Meter Evidence' : 'Post-Trip Meter Evidence'}
              className="max-h-[75vh] w-full rounded-xl border border-slate-200 bg-slate-950 object-contain"
            />
            <div className="flex justify-end">
              <button
                type="button"
                onClick={() => setZoomPhase(null)}
                className="min-h-9 cursor-pointer rounded-lg border border-slate-200 bg-white px-4 text-xs font-semibold text-slate-700 hover:bg-slate-50"
              >
                {t.common.close}
              </button>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}
