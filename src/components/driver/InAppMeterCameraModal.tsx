'use client';
/* eslint-disable @next/next/no-img-element */

import React, { useState, useEffect, useRef, useCallback } from 'react';
import { Modal } from '@/components/ui/Modal';
import { Icon } from '@/components/ui/Icon';
import { Spinner } from '@/components/ui/Spinner';
import { ErrorBanner } from '@/components/ui/ErrorBanner';
import { useTranslation } from '@/components/providers/LanguageProvider';
import {
  FuelLevelValue,
  TripEvidencePhase,
  burnWatermarkToCanvas,
  canvasToJpegBlob,
} from '@/lib/watermark-photo';
import { readErrorMessage, safeJson } from '@/lib/fetch-json';

export interface MeterProofCaptureResult {
  odometerKm: number;
  fuelLevel?: FuelLevelValue | null;
  photoUrl: string;
  capturedAt: string;
  photoLat: number | null;
  photoLng: number | null;
}

type LocationPermissionState = 'checking' | 'granted' | 'prompt' | 'denied' | 'unsupported';
type PositionStatus = 'pending' | 'ok' | 'error';

interface InAppMeterCameraModalProps {
  isOpen: boolean;
  phase: TripEvidencePhase;
  bookingId?: string | null;
  bookingCode?: string | null;
  tripId?: string | null;
  plateNumber: string;
  driverName: string;
  minOdometerKm?: number | null;
  initialLat?: number | null;
  initialLng?: number | null;
  initialAccuracyM?: number | null;
  onClose: () => void;
  onComplete: (result: MeterProofCaptureResult) => Promise<void> | void;
}

export function InAppMeterCameraModal({
  isOpen,
  phase,
  bookingId,
  bookingCode,
  tripId,
  plateNumber,
  driverName,
  minOdometerKm,
  initialLat,
  initialLng,
  initialAccuracyM,
  onClose,
  onComplete,
}: InAppMeterCameraModalProps) {
  const { t, format } = useTranslation();
  const isPostTrip = phase === 'POST_TRIP';

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const rawFrameCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const clockOffsetMsRef = useRef<number>(0);

  const hasInitialPosition =
    typeof initialLat === 'number' &&
    Number.isFinite(initialLat) &&
    typeof initialLng === 'number' &&
    Number.isFinite(initialLng);

  const [cameraReady, setCameraReady] = useState(false);
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [odometerInput, setOdometerInput] = useState('');
  const [locationPermission, setLocationPermission] = useState<LocationPermissionState>(
    hasInitialPosition ? 'granted' : 'checking'
  );
  const [positionStatus, setPositionStatus] = useState<PositionStatus>(
    hasInitialPosition ? 'ok' : 'pending'
  );
  const [capturedPreviewUrl, setCapturedPreviewUrl] = useState<string | null>(null);
  const [capturedAtDate, setCapturedAtDate] = useState<Date | null>(null);
  const [gpsCoords, setGpsCoords] = useState<{
    lat: number | null;
    lng: number | null;
    accuracyM: number | null;
  }>({
    lat: initialLat ?? null,
    lng: initialLng ?? null,
    accuracyM: initialAccuracyM ?? null,
  });
  const [validationError, setValidationError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const submittingRef = useRef(false);

  const releaseCameraTracks = useCallback(() => {
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((track) => track.stop());
      streamRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
  }, []);

  const stopCameraStream = useCallback(() => {
    releaseCameraTracks();
    setCameraReady(false);
  }, [releaseCameraTracks]);

  const startCameraStream = useCallback(async () => {
    releaseCameraTracks();

    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
      queueMicrotask(() => {
        setCameraReady(false);
        setCameraError(t.driverPages.camera.unsupportedError);
      });
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: { ideal: 'environment' },
          width: { ideal: 1280 },
          height: { ideal: 720 },
        },
        audio: false,
      });
      streamRef.current = stream;
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
        await videoRef.current.play().catch(() => {});
      }
      setCameraError(null);
      setCameraReady(true);
    } catch {
      setCameraReady(false);
      setCameraError(t.driverPages.camera.permissionError);
    }
  }, [releaseCameraTracks, t.driverPages.camera.permissionError, t.driverPages.camera.unsupportedError]);

  // Single position probe that also drives the location gate state
  const requestLocationFix = useCallback(() => {
    if (typeof navigator === 'undefined' || !navigator.geolocation) {
      setLocationPermission('unsupported');
      setPositionStatus('error');
      return;
    }
    setPositionStatus((prev) => (prev === 'ok' ? 'ok' : 'pending'));
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        setGpsCoords({
          lat: pos.coords.latitude,
          lng: pos.coords.longitude,
          accuracyM: pos.coords.accuracy,
        });
        setLocationPermission('granted');
        setPositionStatus('ok');
      },
      (err) => {
        setPositionStatus('error');
        if (err.code === 1) {
          setLocationPermission('denied');
          return;
        }
        // Timeout / unavailable: keep a known grant, otherwise still needs permission.
        setLocationPermission((prev) => (prev === 'granted' ? 'granted' : 'prompt'));
      },
      { enableHighAccuracy: true, maximumAge: 10000, timeout: 8000 }
    );
  }, []);

  // Re-check the browser permission (Permissions API when available) then request a fresh fix
  const requestLocationAccess = useCallback(async () => {
    if (typeof navigator === 'undefined' || !navigator.geolocation) {
      setLocationPermission('unsupported');
      setPositionStatus('error');
      return;
    }
    if (typeof navigator.permissions !== 'undefined' && typeof navigator.permissions.query === 'function') {
      try {
        const status = await navigator.permissions.query({ name: 'geolocation' });
        setLocationPermission(status.state);
      } catch {
        // Permissions API unsupported for geolocation here — the position probe decides.
      }
    }
    requestLocationFix();
  }, [requestLocationFix]);

  const hasPosition =
    typeof gpsCoords.lat === 'number' &&
    Number.isFinite(gpsCoords.lat) &&
    typeof gpsCoords.lng === 'number' &&
    Number.isFinite(gpsCoords.lng);
  const locationReady = locationPermission === 'granted' && hasPosition;
  const isLocating = locationPermission === 'checking' || positionStatus === 'pending';

  // Sync server clock + fresh GPS + open rear camera while modal is open
  useEffect(() => {
    if (!isOpen) {
      releaseCameraTracks();
      return;
    }

    // Server clock offset calculation (anti clock-tampering)
    const syncClock = async () => {
      const t0 = Date.now();
      try {
        const res = await fetch('/api/trips/evidence/upload', { cache: 'no-store' });
        const t1 = Date.now();
        if (res.ok) {
          const json = (await res.json()) as { serverTime?: string };
          if (json.serverTime) {
            const serverMs = new Date(json.serverTime).getTime();
            if (!Number.isNaN(serverMs)) {
              clockOffsetMsRef.current = serverMs - Math.round((t0 + t1) / 2);
            }
          }
        }
      } catch {
        clockOffsetMsRef.current = 0;
      }
    };
    void syncClock();

    // Fresh GPS read that also resolves the location gate (capture stays blocked without it)
    const cameraTimer = setTimeout(() => {
      void requestLocationAccess();
      void startCameraStream();
    }, 0);

    return () => {
      clearTimeout(cameraTimer);
      releaseCameraTracks();
    };
  }, [isOpen, releaseCameraTracks, startCameraStream, requestLocationAccess]);

  // Render or re-render watermarked preview whenever KM, GPS, or raw frame changes
  const renderWatermarkedPreview = useCallback(
    async (odoNum: number, at: Date) => {
      const rawCanvas = rawFrameCanvasRef.current;
      if (!rawCanvas) return;

      const watermarkedCanvas = burnWatermarkToCanvas(rawCanvas, {
        phase,
        capturedAt: at,
        bookingCode,
        plateNumber,
        driverName,
        lat: gpsCoords.lat,
        lng: gpsCoords.lng,
        accuracyM: gpsCoords.accuracyM,
        odometerKm: odoNum,
        fuelLevel: null,
      });

      const blob = await canvasToJpegBlob(watermarkedCanvas, 0.82);
      const nextUrl = URL.createObjectURL(blob);
      setCapturedPreviewUrl((prev) => {
        if (prev) URL.revokeObjectURL(prev);
        return nextUrl;
      });
    },
    [bookingCode, driverName, gpsCoords.accuracyM, gpsCoords.lat, gpsCoords.lng, phase, plateNumber]
  );

  // Keep preview synced if driver updates KM after taking snapshot
  useEffect(() => {
    if (!rawFrameCanvasRef.current || !capturedAtDate) return;
    const parsedOdo = Number(odometerInput);
    if (!Number.isInteger(parsedOdo) || parsedOdo < 0) return;
    void renderWatermarkedPreview(parsedOdo, capturedAtDate);
  }, [odometerInput, capturedAtDate, renderWatermarkedPreview]);

  const handleCapture = async () => {
    setValidationError(null);
    if (!locationReady) {
      setValidationError(t.driverPages.console.gpsRequiredTitle);
      return;
    }
    const parsedOdo = Number(odometerInput);
    if (!odometerInput.trim() || !Number.isInteger(parsedOdo) || parsedOdo < 0) {
      setValidationError(t.driverPages.camera.odometerRequiredError);
      return;
    }
    if (isPostTrip && minOdometerKm !== null && minOdometerKm !== undefined && parsedOdo < minOdometerKm) {
      setValidationError(
        format(t.driverPages.camera.odometerTooLowError, { min: minOdometerKm })
      );
      return;
    }

    const video = videoRef.current;
    if (!video || video.videoWidth === 0 || video.videoHeight === 0) {
      setValidationError(t.driverPages.camera.cameraNotReadyError);
      return;
    }

    const rawCanvas = document.createElement('canvas');
    rawCanvas.width = video.videoWidth;
    rawCanvas.height = video.videoHeight;
    const ctx = rawCanvas.getContext('2d');
    if (!ctx) {
      setValidationError(t.driverPages.camera.cameraNotReadyError);
      return;
    }
    ctx.drawImage(video, 0, 0, rawCanvas.width, rawCanvas.height);

    const syncedTime = new Date(Date.now() + clockOffsetMsRef.current);
    rawFrameCanvasRef.current = rawCanvas;
    setCapturedAtDate(syncedTime);
    stopCameraStream();
    await renderWatermarkedPreview(parsedOdo, syncedTime);
  };

  const handleRetake = async () => {
    setValidationError(null);
    rawFrameCanvasRef.current = null;
    setCapturedAtDate(null);
    setCapturedPreviewUrl((prev) => {
      if (prev) URL.revokeObjectURL(prev);
      return null;
    });
    await startCameraStream();
  };

  const handleSubmit = async () => {
    if (submittingRef.current) return;
    setValidationError(null);
    const parsedOdo = Number(odometerInput);
    if (!odometerInput.trim() || !Number.isInteger(parsedOdo) || parsedOdo < 0) {
      setValidationError(t.driverPages.camera.odometerRequiredError);
      return;
    }
    if (isPostTrip && minOdometerKm !== null && minOdometerKm !== undefined && parsedOdo < minOdometerKm) {
      setValidationError(
        format(t.driverPages.camera.odometerTooLowError, { min: minOdometerKm })
      );
      return;
    }
    if (!rawFrameCanvasRef.current || !capturedAtDate) {
      setValidationError(t.driverPages.camera.photoRequiredError);
      return;
    }

    submittingRef.current = true;
    setIsSubmitting(true);
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 25_000);

    try {
      const watermarkedCanvas = burnWatermarkToCanvas(rawFrameCanvasRef.current, {
        phase,
        capturedAt: capturedAtDate,
        bookingCode,
        plateNumber,
        driverName,
        lat: gpsCoords.lat,
        lng: gpsCoords.lng,
        accuracyM: gpsCoords.accuracyM,
        odometerKm: parsedOdo,
        fuelLevel: null,
      });

      const jpegBlob = await canvasToJpegBlob(watermarkedCanvas, 0.82);
      const formData = new FormData();
      formData.append('file', jpegBlob, `${phase.toLowerCase()}-meter.jpg`);
      formData.append('phase', phase);
      if (bookingId) formData.append('bookingId', bookingId);
      if (tripId) formData.append('tripId', tripId);

      const uploadRes = await fetch('/api/trips/evidence/upload', {
        method: 'POST',
        body: formData,
        signal: controller.signal,
      });
      if (!uploadRes.ok) {
        throw new Error(await readErrorMessage(uploadRes, t.driverPages.camera.uploadFailedError));
      }
      const uploadJson = await safeJson<{ data?: { url?: string; storagePath?: string } }>(uploadRes);

      const photoUrl = uploadJson?.data?.url || uploadJson?.data?.storagePath;
      if (!photoUrl) {
        throw new Error(t.driverPages.camera.uploadFailedError);
      }

      await onComplete({
        odometerKm: parsedOdo,
        fuelLevel: null,
        photoUrl,
        capturedAt: capturedAtDate.toISOString(),
        photoLat: gpsCoords.lat,
        photoLng: gpsCoords.lng,
      });
    } catch (err) {
      setValidationError(
        err instanceof Error && err.name === 'AbortError'
          ? 'Unggahan bukti meteran timeout. Coba ulangi di koneksi yang lebih stabil.'
          : err instanceof Error
            ? err.message
            : t.driverPages.camera.uploadFailedError
      );
    } finally {
      clearTimeout(timeoutId);
      submittingRef.current = false;
      setIsSubmitting(false);
    }
  };

  return (
    <Modal
      isOpen={isOpen}
      onClose={() => {
        if (!isSubmitting) onClose();
      }}
      title={isPostTrip ? t.driverPages.camera.postTripTitle : t.driverPages.camera.preTripTitle}
      description={format(t.driverPages.camera.modalSubtitle, {
        plate: plateNumber,
        booking: bookingCode || 'AD-HOC',
      })}
      maxWidth="xl"
    >
      <div className="space-y-4">
        {validationError && (
          <ErrorBanner message={validationError} onDismiss={() => setValidationError(null)} />
        )}
        {cameraError && (
          <div className="space-y-2 rounded-xl border border-danger-200 bg-danger-50 p-3.5 text-xs text-danger-700">
            <div className="flex items-center gap-2 font-semibold">
              <Icon name="alert" className="size-4 shrink-0" />
              <span>{cameraError}</span>
            </div>
            <button
              type="button"
              onClick={() => void startCameraStream()}
              className="inline-flex min-h-9 cursor-pointer items-center gap-1.5 rounded-lg border border-danger-300 bg-white px-3 text-xs font-semibold text-danger-700 hover:bg-danger-100"
            >
              <Icon name="rotateCcw" className="size-3.5" />
              <span>{t.driverPages.camera.retryCameraBtn}</span>
            </button>
          </div>
        )}

        {/* Odometer Input */}
        <div className="rounded-xl border border-slate-200 bg-slate-50 p-3.5">
          <label
            htmlFor="meter-odometer-km"
            className="mb-1.5 flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-slate-600"
          >
            <span>{t.driverPages.camera.odometerLabel}</span>
            {isPostTrip && minOdometerKm !== null && minOdometerKm !== undefined && (
              <span className="font-mono text-[10px] font-medium text-slate-500">
                {format(t.driverPages.camera.minOdometerHint, { min: minOdometerKm })}
              </span>
            )}
          </label>
          <div className="relative">
            <input
              id="meter-odometer-km"
              type="number"
              inputMode="numeric"
              min={isPostTrip && minOdometerKm != null ? minOdometerKm : 0}
              step={1}
              placeholder="cth. 48210"
              value={odometerInput}
              disabled={isSubmitting}
              onChange={(e) => setOdometerInput(e.target.value.replace(/[^\d]/g, ''))}
              className="min-h-11 w-full rounded-lg border border-slate-300 bg-white px-3 pr-11 font-mono text-base font-semibold text-slate-900 tabular-nums outline-none transition focus:border-brand-600 focus:ring-3 focus:ring-brand-500/15"
            />
            <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 font-mono text-xs font-semibold text-slate-400">
              km
            </span>
          </div>
        </div>

        {/* Location gate — capture stays blocked until permission is granted and a fix exists */}
        {!locationReady && (
          <div className="rounded-xl border border-warning-200 bg-warning-50 p-3.5">
            <div className="flex items-start gap-2.5">
              <Icon
                name={locationPermission === 'denied' || locationPermission === 'unsupported' ? 'alert' : 'pin'}
                className="mt-0.5 size-4 shrink-0 text-warning-600"
              />
              <div className="min-w-0 flex-1 space-y-2 text-xs text-warning-700">
                <div className="space-y-1">
                  <p className="text-[13px] font-semibold leading-snug">
                    {t.driverPages.console.gpsRequiredTitle}
                  </p>
                  <p className="leading-relaxed">
                    {locationPermission === 'granted'
                      ? t.driverPages.console.hintPermission
                      : locationPermission === 'denied' || locationPermission === 'unsupported'
                        ? t.driverPages.console.gpsDeniedDesc
                        : t.driverPages.console.allowLocationPrompt}
                  </p>
                </div>
                {locationPermission === 'denied' && (
                  <ol className="list-decimal space-y-1 pl-4 leading-relaxed">
                    <li>{t.driverPages.console.gpsStep1}</li>
                    <li>{t.driverPages.console.gpsStep2}</li>
                    <li>{t.driverPages.console.gpsStep3}</li>
                  </ol>
                )}
                <button
                  type="button"
                  disabled={isLocating || isSubmitting}
                  onClick={() => void requestLocationAccess()}
                  className="inline-flex min-h-10 cursor-pointer items-center justify-center gap-1.5 rounded-lg bg-warning-600 px-3.5 text-xs font-semibold text-white transition-colors hover:bg-warning-700 disabled:cursor-not-allowed disabled:opacity-60"
                >
                  {isLocating ? (
                    <Spinner size="sm" className="text-white" />
                  ) : (
                    <Icon name="pin" className="size-3.5" />
                  )}
                  <span>{t.driverPages.console.enableLocationNowBtn}</span>
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Live Camera Viewfinder OR Watermarked Preview (Pure getUserMedia camera, no gallery upload) */}
        <div className="relative overflow-hidden rounded-xl border border-slate-800 bg-slate-950">
          {capturedPreviewUrl ? (
            <div className="relative">
              <img
                src={capturedPreviewUrl}
                alt={t.driverPages.camera.previewAlt}
                className="max-h-[360px] w-full object-contain bg-slate-950"
              />
              <span className="absolute left-3 top-3 inline-flex items-center gap-1.5 rounded-md border border-success-400/40 bg-slate-900/85 px-2.5 py-1 text-[10px] font-semibold uppercase tracking-wider text-success-300">
                <Icon name="check" className="size-3.5" />
                <span>{t.driverPages.camera.watermarkedBadge}</span>
              </span>
            </div>
          ) : (
            <div className="relative aspect-video w-full bg-slate-950">
              <video
                ref={videoRef}
                autoPlay
                playsInline
                muted
                className="h-full w-full object-cover"
              />
              {/* Thin framing guide keeping center 100% clear */}
              <div className="pointer-events-none absolute inset-4 rounded-xl border border-dashed border-white/60 sm:inset-6">
                <span className="absolute -left-px -top-px size-4 rounded-tl-lg border-l-2 border-t-2 border-brand-500" />
                <span className="absolute -right-px -top-px size-4 rounded-tr-lg border-r-2 border-t-2 border-brand-500" />
                <span className="absolute -bottom-px -left-px size-4 rounded-bl-lg border-b-2 border-l-2 border-brand-500" />
                <span className="absolute -bottom-px -right-px size-4 rounded-br-lg border-b-2 border-r-2 border-brand-500" />
              </div>
              <div className="pointer-events-none absolute inset-x-3 bottom-2 flex justify-center">
                <span className="rounded-md bg-slate-950/75 px-2.5 py-1 text-center text-[11px] font-medium text-white">
                  {t.driverPages.camera.framingGuide}
                </span>
              </div>
              {!cameraReady && !cameraError && (
                <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-slate-950/80 text-xs text-slate-300">
                  <Spinner size="md" />
                  <span>{t.driverPages.camera.openingCamera}</span>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Camera Actions */}
        <div className="flex flex-col-reverse gap-2.5 border-t border-slate-200 pt-3 sm:flex-row sm:items-center sm:justify-between">
          <button
            type="button"
            disabled={isSubmitting}
            onClick={onClose}
            className="min-h-11 cursor-pointer rounded-lg border border-slate-200 bg-white px-4 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-50 disabled:opacity-50"
          >
            {t.common.cancel}
          </button>

          <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
            {capturedPreviewUrl ? (
              <>
                <button
                  type="button"
                  disabled={isSubmitting}
                  onClick={() => void handleRetake()}
                  className="inline-flex min-h-11 cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-slate-300 bg-white px-4 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-50 disabled:opacity-50"
                >
                  <Icon name="rotateCcw" className="size-4" />
                  <span>{t.driverPages.camera.retakeBtn}</span>
                </button>
                <button
                  type="button"
                  disabled={isSubmitting}
                  onClick={() => void handleSubmit()}
                  className="inline-flex min-h-11 cursor-pointer items-center justify-center gap-2 rounded-lg bg-brand-600 px-5 text-xs font-semibold text-white transition-colors hover:bg-brand-700 disabled:opacity-50"
                >
                  {isSubmitting ? <Spinner size="sm" className="text-white" /> : <Icon name="check" className="size-4" />}
                  <span>
                    {isSubmitting
                      ? t.driverPages.camera.uploadingBtn
                      : isPostTrip
                        ? t.driverPages.camera.confirmEndTripBtn
                        : t.driverPages.camera.confirmStartTripBtn}
                  </span>
                </button>
              </>
            ) : (
              <button
                type="button"
                disabled={!cameraReady || isSubmitting || !locationReady}
                onClick={() => void handleCapture()}
                className="inline-flex min-h-11 cursor-pointer items-center justify-center gap-2 rounded-lg bg-brand-600 px-5 text-xs font-semibold text-white transition-colors hover:bg-brand-700 disabled:cursor-not-allowed disabled:opacity-50"
              >
                <Icon name="camera" className="size-4" />
                <span>{t.driverPages.camera.captureBtn}</span>
              </button>
            )}
          </div>
        </div>
      </div>
    </Modal>
  );
}
