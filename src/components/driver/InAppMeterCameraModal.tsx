'use client';
/* eslint-disable @next/next/no-img-element */

import React, { useState, useEffect, useRef, useCallback } from 'react';
import { Modal } from '@/components/ui/Modal';
import { Icon } from '@/components/ui/Icon';
import { Spinner } from '@/components/ui/Spinner';
import { ErrorBanner } from '@/components/ui/ErrorBanner';
import { useTranslation } from '@/components/providers/LanguageProvider';
import {
  FUEL_LEVEL_OPTIONS,
  FuelLevelValue,
  TripEvidencePhase,
  burnWatermarkToCanvas,
  canvasToJpegBlob,
} from '@/lib/watermark-photo';

export interface MeterProofCaptureResult {
  odometerKm: number;
  fuelLevel: FuelLevelValue;
  photoUrl: string;
  capturedAt: string;
  photoLat: number | null;
  photoLng: number | null;
}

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
  const { locale, t, format } = useTranslation();
  const isPostTrip = phase === 'POST_TRIP';

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const rawFrameCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const clockOffsetMsRef = useRef<number>(0);

  const [cameraReady, setCameraReady] = useState(false);
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [odometerInput, setOdometerInput] = useState('');
  const [fuelLevel, setFuelLevel] = useState<FuelLevelValue | ''>('');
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

    // Non-blocking fresh GPS read for watermark accuracy
    if (typeof navigator !== 'undefined' && navigator.geolocation) {
      navigator.geolocation.getCurrentPosition(
        (pos) => {
          setGpsCoords({
            lat: pos.coords.latitude,
            lng: pos.coords.longitude,
            accuracyM: pos.coords.accuracy,
          });
        },
        () => {},
        { enableHighAccuracy: true, maximumAge: 10000, timeout: 6000 }
      );
    }

    const cameraTimer = setTimeout(() => {
      void startCameraStream();
    }, 0);

    return () => {
      clearTimeout(cameraTimer);
      releaseCameraTracks();
    };
  }, [isOpen, releaseCameraTracks, startCameraStream]);

  // Render or re-render watermarked preview whenever KM, Fuel, GPS, or raw frame changes
  const renderWatermarkedPreview = useCallback(
    async (odoNum: number, chosenFuel: FuelLevelValue, at: Date) => {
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
        fuelLevel: chosenFuel,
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

  // Keep preview synced if driver updates KM or Fuel after taking snapshot
  useEffect(() => {
    if (!rawFrameCanvasRef.current || !capturedAtDate || !fuelLevel) return;
    const parsedOdo = Number(odometerInput);
    if (!Number.isInteger(parsedOdo) || parsedOdo < 0) return;
    void renderWatermarkedPreview(parsedOdo, fuelLevel, capturedAtDate);
  }, [odometerInput, fuelLevel, capturedAtDate, renderWatermarkedPreview]);

  const handleCapture = async () => {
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
    if (!fuelLevel) {
      setValidationError(t.driverPages.camera.fuelRequiredError);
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
    await renderWatermarkedPreview(parsedOdo, fuelLevel, syncedTime);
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
    if (!fuelLevel) {
      setValidationError(t.driverPages.camera.fuelRequiredError);
      return;
    }
    if (!rawFrameCanvasRef.current || !capturedAtDate) {
      setValidationError(t.driverPages.camera.photoRequiredError);
      return;
    }

    setIsSubmitting(true);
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
        fuelLevel,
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
      });
      const uploadJson = await uploadRes.json().catch(() => ({}));
      if (!uploadRes.ok) {
        throw new Error(
          uploadJson?.error?.message || uploadJson?.message || t.driverPages.camera.uploadFailedError
        );
      }

      const photoUrl: string = uploadJson?.data?.url || uploadJson?.data?.storagePath;
      if (!photoUrl) {
        throw new Error(t.driverPages.camera.uploadFailedError);
      }

      await onComplete({
        odometerKm: parsedOdo,
        fuelLevel,
        photoUrl,
        capturedAt: capturedAtDate.toISOString(),
        photoLat: gpsCoords.lat,
        photoLng: gpsCoords.lng,
      });
    } catch (err) {
      setValidationError(
        err instanceof Error ? err.message : t.driverPages.camera.uploadFailedError
      );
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

        {/* Odometer & Fuel Inputs */}
        <div className="grid grid-cols-1 gap-3.5 rounded-xl border border-slate-200 bg-slate-50 p-3.5 sm:grid-cols-2">
          <div>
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

          <div>
            <span className="mb-1.5 block text-[11px] font-semibold uppercase tracking-wider text-slate-600">
              {t.driverPages.camera.fuelLevelLabel}
            </span>
            <div className="grid grid-cols-5 gap-1.5" role="radiogroup" aria-label={t.driverPages.camera.fuelLevelLabel}>
              {FUEL_LEVEL_OPTIONS.map((opt) => {
                const active = fuelLevel === opt.value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    disabled={isSubmitting}
                    onClick={() => setFuelLevel(opt.value)}
                    title={locale === 'id' ? opt.labelId : opt.labelEn}
                    className={`min-h-11 cursor-pointer rounded-lg border font-mono text-xs font-bold transition-colors ${
                      active
                        ? 'border-brand-700 bg-brand-700 text-white shadow-xs'
                        : 'border-slate-300 bg-white text-slate-700 hover:border-slate-400 hover:bg-slate-100'
                    }`}
                  >
                    {opt.short}
                  </button>
                );
              })}
            </div>
          </div>
        </div>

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
                disabled={!cameraReady || isSubmitting}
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
