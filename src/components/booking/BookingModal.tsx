'use client';

import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { useRouter } from 'next/navigation';
import { useSession } from 'next-auth/react';
import { Modal } from '@/components/ui/Modal';
import { FormField } from '@/components/ui/FormField';
import { StatusBadge } from '@/components/ui/StatusBadge';
import { Spinner } from '@/components/ui/Spinner';
import { ErrorBanner } from '@/components/ui/ErrorBanner';
import { Icon } from '@/components/ui/Icon';
import { formatEta } from './DispatchProgress';
import {
  findNearestHub,
  formatHubDistance,
  getDistanceToHubMeters,
} from '@/lib/operational-locations';
import { reverseGeocodeWithCache } from '@/lib/client-geocode-cache';
import { enqueueOfflineAction } from '@/lib/offline-sync';
import { useTranslation } from '@/components/providers/LanguageProvider';
import { formatBookingDateTime } from '@/lib/booking-time';
import { looksLikeGoogleMapsUrl, isShortLink, parseGoogleMapsUrl } from '@/lib/google-maps-url';
import { useVisibilityPolling } from '@/hooks/useVisibilityPolling';
import { fetchOperationalLocationsCached } from '@/lib/client-api-cache';
import { readErrorMessage, safeJson, isOfflineError } from '@/lib/fetch-json';

export interface LocationOption {
  id: string;
  name: string;
  code: string;
  latitude?: number | null;
  longitude?: number | null;
  isActive: boolean;
}

export interface PreferredVehicle {
  id: string;
  plateNumber: string;
  brand: string;
  model: string;
  vehicleType?: string;
  seatingCapacity: number;
  status?: string;
  homeLocationId?: string | null;
  currentLocationId?: string | null;
}

export interface BookingModalBooking {
  id?: string;
  bookingNumber?: string;
  bookingGroupId?: string | null;
  groupCode?: string | null;
  unitIndex?: number;
  totalUnits?: number;
  status: string;
  serviceType?: string;
  createdAt?: string | Date;
  pickupLocation?: string;
  destination?: string;
  etaSeconds?: number | null;
  etaEstimated?: boolean;
  units?: BookingModalBooking[];
  driver?: {
    id?: string;
    name?: string;
    licenseNumber?: string | null;
    user?: { name?: string | null; phone?: string | null } | null;
  } | null;
  vehicle?: {
    id?: string;
    plateNumber: string;
    brand: string;
    model: string;
  } | null;
  [key: string]: unknown;
}

export interface BookingModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSuccess?: (booking: BookingModalBooking) => void;
  initialVehiclePreference?: PreferredVehicle | null;
  initialLocationId?: string;
  initialDestinationUrl?: string | null;
}

function generateBookingIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `bk-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export function BookingModal({
  isOpen,
  onClose,
  onSuccess,
  initialVehiclePreference,
  initialLocationId,
  initialDestinationUrl = null,
}: BookingModalProps) {
  const router = useRouter();
  const { data: session } = useSession();
  const { locale, t, format } = useTranslation();

  // Locations list
  const [locations, setLocations] = useState<LocationOption[]>([]);
  const [loadingLocations, setLoadingLocations] = useState(false);

  // Form inputs
  const [operationalLocationId, setOperationalLocationId] = useState('');
  const [pickupLocation, setPickupLocation] = useState('');
  const [destination, setDestination] = useState('');
  const [departureAt, setDepartureAt] = useState('');
  const [expectedReturnAt, setExpectedReturnAt] = useState('');
  const [passengerCount, setPassengerCount] = useState('1');
  const [passengerName, setPassengerName] = useState('');
  const [passengerPhone, setPassengerPhone] = useState('');
  const [purpose, setPurpose] = useState('');
  const [notes, setNotes] = useState('');

  // 2 Options: Drop Off vs Standby
  const [serviceType, setServiceType] = useState<'DROP_OFF' | 'STANDBY'>('DROP_OFF');
  const [dropOffDate, setDropOffDate] = useState('');
  const [dropOffTime, setDropOffTime] = useState('');

  // Specific vehicle preference & multi-unit slots
  const [preferredVehicle, setPreferredVehicle] = useState<PreferredVehicle | null>(null);
  const [vehicleSearchQuery, setVehicleSearchQuery] = useState('');
  const [vehicleSearchResults, setVehicleSearchResults] = useState<PreferredVehicle[]>([]);
  const [isSearchingVehicles, setIsSearchingVehicles] = useState(false);

  const [extraVehicleUnits, setExtraVehicleUnits] = useState<
    Array<{ key: string; preferredVehicle: PreferredVehicle | null }>
  >([]);
  const [activeExtraUnitKey, setActiveExtraUnitKey] = useState<string | null>(null);
  const [extraVehicleQuery, setExtraVehicleQuery] = useState('');
  const [extraVehicleResults, setExtraVehicleResults] = useState<PreferredVehicle[]>([]);
  const [isSearchingExtraVehicle, setIsSearchingExtraVehicle] = useState(false);

  // Submission state
  const [isSubmitting, setIsSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const idempotencyKeyRef = useRef<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [offlineNotice, setOfflineNotice] = useState<string | null>(null);

  // User GPS Location (Wajib)
  const [geoStatus, setGeoStatus] = useState<'idle' | 'locating' | 'granted' | 'denied' | 'unsupported'>('idle');
  const [userCoords, setUserCoords] = useState<{ lat: number; lng: number; accuracyM: number } | null>(null);
  const [nearestHubName, setNearestHubName] = useState<string | null>(null);
  const [nearestHubDistanceM, setNearestHubDistanceM] = useState<number | null>(null);
  const [resolvedAddress, setResolvedAddress] = useState<string | null>(null);
  const [isResolvingAddress, setIsResolvingAddress] = useState(false);

  // Selected hub live availability (vehicles & online drivers)
  const [hubAvailability, setHubAvailability] = useState<{
    locationId: string;
    loading: boolean;
    availableVehiclesCount: number;
    onlineDriversCount: number;
    totalVehiclesCount: number;
  } | null>(null);

  // Destination link resolution (Google Maps share links)
  const [destinationCoords, setDestinationCoords] = useState<{ lat: number; lng: number } | null>(null);
  const [isResolvingLink, setIsResolvingLink] = useState(false);
  const [destinationLinkError, setDestinationLinkError] = useState<string | null>(null);

  const locationsLoadedRef = useRef(false);
  const locationsRef = useRef<LocationOption[]>([]);
  const userCoordsRef = useRef<{ lat: number; lng: number; accuracyM: number } | null>(null);
  const userManuallySelectedRef = useRef(false);
  const initialDestinationHandledRef = useRef(false);

  const nearestHubNameRef = useRef<string | null>(null);

  const applyNearestHubFromCoords = useCallback(
    (
      lat: number,
      lng: number,
      list: LocationOption[],
      options?: { forceSelectHub?: boolean }
    ) => {
      if (!list || list.length === 0) return;
      const nearest = findNearestHub(lat, lng, list);
      if (!nearest) return;

      const hubLabel = `${nearest.location.name} (${nearest.location.code})`;
      nearestHubNameRef.current = hubLabel;
      setNearestHubName(hubLabel);
      setNearestHubDistanceM(nearest.distanceMeters);

      if (
        options?.forceSelectHub ||
        (!initialVehiclePreference && !initialLocationId && !userManuallySelectedRef.current)
      ) {
        if (options?.forceSelectHub) {
          userManuallySelectedRef.current = false;
        }
        setOperationalLocationId(nearest.location.id);
      }
    },
    [initialLocationId, initialVehiclePreference]
  );

  const requestUserLocation = useCallback(
    (locationList?: LocationOption[], options?: { forceSelectHub?: boolean }) => {
      if (typeof window === 'undefined' || !navigator.geolocation) {
        setGeoStatus('unsupported');
        return;
      }
      setGeoStatus('locating');
      navigator.geolocation.getCurrentPosition(
        (pos) => {
          const lat = pos.coords.latitude;
          const lng = pos.coords.longitude;
          const acc = Math.round(pos.coords.accuracy);
          const coordsSnapshot = { lat, lng, accuracyM: acc };
          userCoordsRef.current = coordsSnapshot;
          setUserCoords(coordsSnapshot);
          setGeoStatus('granted');

          const targetLocations =
            locationList && locationList.length > 0 ? locationList : locationsRef.current;
          applyNearestHubFromCoords(lat, lng, targetLocations, options);

          // Reverse geocode with IndexedDB/LocalStorage client cache
          setIsResolvingAddress(true);
          const fallbackHub = nearestHubNameRef.current;
          reverseGeocodeWithCache(lat, lng, fallbackHub)
            .then((addr) => {
              setResolvedAddress(addr);
            })
            .catch(() => {
              setResolvedAddress(fallbackHub);
            })
            .finally(() => {
              setIsResolvingAddress(false);
            });
        },
        () => {
          setGeoStatus('denied');
          const targetLocations =
            locationList && locationList.length > 0 ? locationList : locationsRef.current;
          if (
            targetLocations.length > 0 &&
            !userManuallySelectedRef.current &&
            !initialLocationId &&
            !initialVehiclePreference
          ) {
            setOperationalLocationId((prev) => prev || targetLocations[0].id);
          }
        },
        { enableHighAccuracy: true, timeout: 10000, maximumAge: 0 }
      );
    },
    [applyNearestHubFromCoords, initialLocationId, initialVehiclePreference]
  );

  // Dispatch progress / Result states
  const [submittedBooking, setSubmittedBooking] = useState<BookingModalBooking | null>(null);
  const [noDriverState, setNoDriverState] = useState<{
    booking: BookingModalBooking;
    alternatives: Array<{ id: string; plateNumber: string; brand: string; model: string; seatingCapacity?: number }>;
  } | null>(null);

  const handleDestinationChange = async (value: string) => {
    setDestination(value);

    if (!looksLikeGoogleMapsUrl(value)) {
      setDestinationCoords(null);
      setDestinationLinkError(null);
      return;
    }

    const isOffline = typeof navigator !== 'undefined' && navigator.onLine === false;

    // Fast path: full (non-short) Google Maps URLs with coords resolve locally, no server round-trip.
    if (!isShortLink(value)) {
      const parsed = parseGoogleMapsUrl(value);
      if (parsed) {
        setDestination(parsed.label);
        setDestinationCoords({ lat: parsed.lat, lng: parsed.lng });
        setDestinationLinkError(null);
        return; // no network
      }
      // Full URL but no coords (text-only place/search) — fall through to server for Nominatim.
    }

    if (isOffline) {
      if (isShortLink(value)) {
        setDestinationLinkError(
          t.bookingModal.offlineShortLinkError
        );
        return;
      }

      // Text-only full URL while offline: no coords to extract and no server available.
      setDestinationLinkError(t.bookingModal.offlineTextLinkError);
      return;
    }

    setIsResolvingLink(true);
    try {
      const res = await fetch('/api/maps/resolve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: value }),
      });

      if (res.ok) {
        const json = await res.json();
        setDestination(json.data.label);
        setDestinationCoords({ lat: json.data.lat, lng: json.data.lng });
        setDestinationLinkError(null);
      } else {
        const json = await res.json().catch(() => null);
        setDestinationLinkError(json?.error?.message || t.bookingModal.offlineTextLinkError);
      }
    } catch {
      setDestinationLinkError(t.bookingModal.serverLinkError);
    } finally {
      setIsResolvingLink(false);
    }
  };

  // Reset or initialize on open
  useEffect(() => {
    if (!isOpen) {
      locationsLoadedRef.current = false;
      userManuallySelectedRef.current = false;
      initialDestinationHandledRef.current = false;
      const closeTimer = setTimeout(() => {
        setSubmittedBooking(null);
        setNoDriverState(null);
        setFormError(null);
        setOfflineNotice(null);
        setDestinationCoords(null);
        setDestinationLinkError(null);
        setDestination('');
      }, 0);
      return () => clearTimeout(closeTimer);
    }

    let cancelled = false;
    const initTimer = setTimeout(() => {
      if (cancelled) return;
      // Default dates: now + 1hr, return now + 4hr
      const now = new Date();
      now.setHours(now.getHours() + 1, 0, 0, 0);
      const returnTime = new Date(now.getTime() + 4 * 60 * 60 * 1000);

      const pad = (n: number) => String(n).padStart(2, '0');
      const toLocalISO = (d: Date) =>
        `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;

      const todayStr = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
      const timeStr = `${pad(now.getHours())}:${pad(now.getMinutes())}`;

      setDepartureAt(toLocalISO(now));
      setExpectedReturnAt(toLocalISO(returnTime));
      setDropOffDate(todayStr);
      setDropOffTime(timeStr);
      setServiceType('DROP_OFF');
      setPassengerCount('1');
      setPassengerName(session?.user?.name || '');
      setPassengerPhone(session?.user?.phone || '');
      setPurpose('');
      setNotes('');
      setFormError(null);
      setOfflineNotice(null);
      setSubmittedBooking(null);
      setNoDriverState(null);
      userCoordsRef.current = null;
      nearestHubNameRef.current = null;
      setNearestHubName(null);
      setNearestHubDistanceM(null);
      setHubAvailability(null);
      setResolvedAddress(null);

      // Initial vehicle preference
      if (initialVehiclePreference) {
        setPreferredVehicle(initialVehiclePreference);
        if (initialVehiclePreference.currentLocationId) {
          setOperationalLocationId(initialVehiclePreference.currentLocationId);
        } else if (initialVehiclePreference.homeLocationId) {
          setOperationalLocationId(initialVehiclePreference.homeLocationId);
        }
      } else {
        setPreferredVehicle(null);
        if (!initialLocationId) {
          setOperationalLocationId('');
        }
      }
      setExtraVehicleUnits([]);
      setActiveExtraUnitKey(null);
      setExtraVehicleQuery('');
      setExtraVehicleResults([]);

      if (initialLocationId) {
        setOperationalLocationId(initialLocationId);
      }

      // Resolve an initial destination URL from a share-target flow (once per open).
      if (initialDestinationUrl && !initialDestinationHandledRef.current) {
        initialDestinationHandledRef.current = true;
        void handleDestinationChange(initialDestinationUrl);
      }
    }, 0);

    // Fetch operational locations (5-minute cached client fetch)
    async function loadLocations() {
      if (locations.length === 0) setLoadingLocations(true);
      try {
        const raw = await fetchOperationalLocationsCached();
        const list: LocationOption[] = raw.map((loc) => ({ ...loc, isActive: true }));
        locationsRef.current = list;
        setLocations(list);
        if (userCoordsRef.current) {
          applyNearestHubFromCoords(userCoordsRef.current.lat, userCoordsRef.current.lng, list);
        } else {
          requestUserLocation(list);
        }
      } catch {
        // ignore
      } finally {
        setLoadingLocations(false);
      }
    }

    // Fetch operational locations (only once per open)
    if (!locationsLoadedRef.current) {
      locationsLoadedRef.current = true;
      loadLocations();
    }
    return () => {
      cancelled = true;
      clearTimeout(initTimer);
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps -- requestUserLocation and handleDestinationChange are intentionally excluded to avoid re-running on each open
  }, [isOpen, initialVehiclePreference, initialLocationId]);

  // Check live fleet/driver availability for the selected operational hub
  useEffect(() => {
    if (!isOpen || !operationalLocationId) {
      return;
    }

    let cancelled = false;
    const targetLocationId = operationalLocationId;

    const timer = setTimeout(async () => {
      setHubAvailability({
        locationId: targetLocationId,
        loading: true,
        availableVehiclesCount: 0,
        onlineDriversCount: 0,
        totalVehiclesCount: 0,
      });
      try {
        const res = await fetch(
          `/api/locations/availability?locationId=${encodeURIComponent(targetLocationId)}`
        );
        if (!res.ok) {
          if (!cancelled) setHubAvailability(null);
          return;
        }
        const json = await res.json();
        const data = json?.data;
        if (!cancelled && data) {
          setHubAvailability({
            locationId: targetLocationId,
            loading: false,
            availableVehiclesCount: Number(data.availableVehiclesCount ?? 0),
            onlineDriversCount: Number(data.onlineDriversCount ?? 0),
            totalVehiclesCount: Number(data.totalVehiclesCount ?? 0),
          });
        }
      } catch {
        if (!cancelled) setHubAvailability(null);
      }
    }, 0);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [isOpen, operationalLocationId]);

  const selectedHubDistanceM = useMemo(() => {
    if (!userCoords || !operationalLocationId) return null;
    const selectedLoc = locations.find((l) => l.id === operationalLocationId);
    if (!selectedLoc) return null;
    return getDistanceToHubMeters(userCoords.lat, userCoords.lng, selectedLoc);
  }, [locations, operationalLocationId, userCoords]);

  // Search vehicles when typing in vehicle preference search
  useEffect(() => {
    if (!vehicleSearchQuery.trim() || vehicleSearchQuery.trim().length < 2) {
      return;
    }

    const timer = setTimeout(async () => {
      setIsSearchingVehicles(true);
      try {
        const params = new URLSearchParams({
          search: vehicleSearchQuery.trim(),
          limit: '6',
        });
        if (operationalLocationId) {
          params.set('locationId', operationalLocationId);
        }
        const res = await fetch(`/api/vehicles?${params.toString()}`);
        if (res.ok) {
          const json = await res.json();
          const list = json.data || json.vehicles || [];
          setVehicleSearchResults(list);
        }
      } catch {
        // ignore
      } finally {
        setIsSearchingVehicles(false);
      }
    }, 250);

    return () => clearTimeout(timer);
  }, [vehicleSearchQuery, operationalLocationId]);

  useEffect(() => {
    if (!activeExtraUnitKey || extraVehicleQuery.trim().length < 2) {
      return;
    }

    const timer = setTimeout(async () => {
      setIsSearchingExtraVehicle(true);
      try {
        const params = new URLSearchParams({
          search: extraVehicleQuery.trim(),
          limit: '6',
        });
        if (operationalLocationId) {
          params.set('locationId', operationalLocationId);
        }
        const res = await fetch(`/api/vehicles?${params.toString()}`);
        if (res.ok) {
          const json = await res.json();
          const list = json.data || json.vehicles || [];
          setExtraVehicleResults(list);
        }
      } catch {
        // ignore
      } finally {
        setIsSearchingExtraVehicle(false);
      }
    }, 250);

    return () => clearTimeout(timer);
  }, [activeExtraUnitKey, extraVehicleQuery, operationalLocationId]);

  const MAX_BOOKING_UNITS = 20;
  const totalRequestedUnits = 1 + extraVehicleUnits.length;

  const selectedVehicleIds = new Set<string>(
    [
      preferredVehicle?.id,
      ...extraVehicleUnits.map((u) => u.preferredVehicle?.id),
    ].filter((id): id is string => Boolean(id))
  );

  const handleAddVehicleSlot = () => {
    if (1 + extraVehicleUnits.length >= MAX_BOOKING_UNITS) {
      return;
    }
    const nextKey = `extra-unit-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    setExtraVehicleUnits((prev) => {
      if (1 + prev.length >= MAX_BOOKING_UNITS) return prev;
      return [...prev, { key: nextKey, preferredVehicle: null }];
    });
  };

  const handleRemoveVehicleSlot = (key: string) => {
    setExtraVehicleUnits((prev) => prev.filter((item) => item.key !== key));
    if (activeExtraUnitKey === key) {
      setActiveExtraUnitKey(null);
      setExtraVehicleQuery('');
      setExtraVehicleResults([]);
    }
  };

  // Live polling for dispatch progress when booking submitted
  const terminalStatuses = ['COMPLETED', 'CANCELLED', 'REJECTED', 'NO_DRIVER_AVAILABLE'];
  const isSubmittedActive = Boolean(
    isOpen &&
      submittedBooking?.id &&
      !terminalStatuses.includes(submittedBooking.status || '')
  );

  const submittedBookingId = submittedBooking?.id;
  const pollSubmittedBooking = useCallback(
    async (signal: AbortSignal) => {
      if (!submittedBookingId) return;
      try {
        const res = await fetch(`/api/bookings/${submittedBookingId}`, { signal });
        if (res.ok) {
          const json = await res.json();
          const updated = json.data || json.booking || json;
          setSubmittedBooking((prev) => ({
            ...(prev ?? {}),
            ...updated,
          }));
        }
      } catch {
        // ignore polling error
      }
    },
    [submittedBookingId]
  );

  useVisibilityPolling(pollSubmittedBooking, {
    intervalMs: 10_000,
    cooldownMs: 5_000,
    immediate: false,
    enabled: isSubmittedActive,
  });

  const handleSubmit = async (e?: React.FormEvent, overrideVehiclePreferenceId?: string) => {
    if (e) e.preventDefault();
    if (submittingRef.current) return;
    submittingRef.current = true;
    setFormError(null);
    setIsSubmitting(true);

    const stopSubmitting = () => {
      submittingRef.current = false;
      setIsSubmitting(false);
    };

    if (!operationalLocationId) {
      setFormError(t.bookingModal.validationLocationRequired);
      stopSubmitting();
      return;
    }

    if (!userCoords && geoStatus === 'denied') {
      setFormError(t.bookingModal.gpsRequiredSubmit);
      stopSubmitting();
      return;
    }

    if (!pickupLocation.trim()) {
      setFormError(t.bookingModal.validationPickupRequired);
      stopSubmitting();
      return;
    }

    if (!destination.trim()) {
      setFormError(t.bookingModal.validationDestRequired);
      stopSubmitting();
      return;
    }

    const isDropOff = serviceType === 'DROP_OFF';
    let depDate: Date;
    let retDate: Date;

    if (isDropOff) {
      if (!dropOffDate) {
        setFormError(t.bookingModal.validationDropOffDate);
        stopSubmitting();
        return;
      }
      if (!dropOffTime) {
        setFormError(t.bookingModal.validationDropOffTime);
        stopSubmitting();
        return;
      }
      depDate = new Date(`${dropOffDate}T${dropOffTime}:00`);
      if (isNaN(depDate.getTime())) {
        setFormError(t.bookingModal.validationInvalidDateTime);
        stopSubmitting();
        return;
      }
      // Waktu kembali otomatis 3 jam setelah jam jemput
      retDate = new Date(depDate.getTime() + 3 * 60 * 60 * 1000);
    } else {
      if (!departureAt || !expectedReturnAt) {
        setFormError(t.bookingModal.validationStandbyTimes);
        stopSubmitting();
        return;
      }
      depDate = new Date(departureAt);
      retDate = new Date(expectedReturnAt);

      if (isNaN(depDate.getTime()) || isNaN(retDate.getTime())) {
        setFormError(t.bookingModal.validationInvalidStandbyFormat);
        stopSubmitting();
        return;
      }

      if (retDate <= depDate) {
        setFormError(t.bookingModal.validationReturnAfterDep);
        stopSubmitting();
        return;
      }

      if (!purpose.trim()) {
        setFormError(t.bookingModal.validationPurposeStandby);
        stopSubmitting();
        return;
      }
    }

    const vehiclePrefId =
      overrideVehiclePreferenceId !== undefined
        ? overrideVehiclePreferenceId
        : preferredVehicle?.id || undefined;

    const vehicleUnitsPayload =
      overrideVehiclePreferenceId !== undefined
        ? [{ vehiclePreferenceId: overrideVehiclePreferenceId || null }]
        : [
            { vehiclePreferenceId: preferredVehicle?.id ?? null },
            ...extraVehicleUnits.map((u) => ({
              vehiclePreferenceId: u.preferredVehicle?.id ?? null,
            })),
          ];

    const effectivePurpose = purpose.trim() || (isDropOff ? t.bookingModal.dropOffDefaultPurpose : '');
    const autoNote = isDropOff
      ? [notes.trim(), format(t.bookingModal.dropOffAutoNoteTag, { date: dropOffDate, time: dropOffTime })].filter(Boolean).join(' ')
      : notes.trim() || undefined;

    const allSlotsHavePreference =
      Boolean(preferredVehicle) && extraVehicleUnits.every((u) => Boolean(u.preferredVehicle));
    const maxPassengers = allSlotsHavePreference
      ? (preferredVehicle?.seatingCapacity ?? 0) +
        extraVehicleUnits.reduce((sum, u) => sum + (u.preferredVehicle?.seatingCapacity ?? 0), 0)
      : 50;
    const parsedPassengerCount = Number.parseInt(passengerCount, 10);
    const normalizedPassengerCount = Number.isFinite(parsedPassengerCount)
      ? Math.max(1, Math.min(maxPassengers, parsedPassengerCount))
      : 1;

    const payload = {
      operationalLocationId,
      pickupLocation: pickupLocation.trim(),
      destination: destination.trim(),
      departureAt: depDate.toISOString(),
      expectedReturnAt: retDate.toISOString(),
      passengerCount: normalizedPassengerCount,
      passengerName: passengerName.trim() || undefined,
      passengerPhone: passengerPhone.trim() || undefined,
      purpose: effectivePurpose,
      notes: autoNote || undefined,
      serviceType,
      vehiclePreferenceId: vehiclePrefId || undefined,
      unitCount: vehicleUnitsPayload.length,
      vehicleUnits: vehicleUnitsPayload,
      pickupLat: userCoords?.lat ?? null,
      pickupLng: userCoords?.lng ?? null,
      destinationLat: destinationCoords?.lat ?? null,
      destinationLng: destinationCoords?.lng ?? null,
    };

    const enqueueAsOffline = () => {
      enqueueOfflineAction('USER_CREATE_BOOKING', {
        endpoint: '/api/bookings',
        method: 'POST',
        payload,
      });

      const optimisticBooking = {
        ...payload,
        bookingNumber: `OFFLINE-${Date.now().toString(36).toUpperCase()}`,
        status: 'OFFLINE_PENDING',
        createdAt: new Date().toISOString(),
      };

      setOfflineNotice(
        t.bookingModal.offlineQueuedMessage
      );
      onSuccess?.(optimisticBooking);
      setIsSubmitting(false);
      setDestinationCoords(null);
      setDestinationLinkError(null);
      onClose();
    };

    // Offline before even attempting the fetch
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      enqueueAsOffline();
      submittingRef.current = false;
      return;
    }

    if (!idempotencyKeyRef.current) {
      idempotencyKeyRef.current = generateBookingIdempotencyKey();
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 25_000);

    try {
      const res = await fetch('/api/bookings', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': idempotencyKeyRef.current,
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });

      if (!res.ok) {
        const message = await readErrorMessage(res, t.bookingModal.failedSubmit);
        setFormError(message);
        return;
      }

      const json = await safeJson<{ data?: Record<string, unknown> } & Record<string, unknown>>(res);
      if (!json) {
        setFormError(t.bookingModal.failedSubmit);
        return;
      }

      idempotencyKeyRef.current = null;
      const bookingData = (json.data || json) as typeof noDriverState extends null ? never : Record<string, unknown>;
      onSuccess?.(bookingData as never);
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new Event('bookings:changed'));
      }
      setDestinationCoords(null);
      setDestinationLinkError(null);

      // Check dispatchState
      if (bookingData.dispatchState === 'NO_DRIVER_AVAILABLE') {
        setNoDriverState({
          booking: bookingData as never,
          alternatives: (bookingData.alternatives as never) || [],
        });
      } else {
        setSubmittedBooking(bookingData as never);
      }
    } catch (err) {
      if (isOfflineError(err)) {
        // Genuine offline/transport failure => enqueue cleanly on device
        idempotencyKeyRef.current = null;
        enqueueAsOffline();
      } else {
        setFormError(
          err instanceof Error && err.name === 'AbortError'
            ? 'Server terlalu lama merespons. Periksa daftar pesanan sebelum mencoba ulang.'
            : t.bookingModal.failedSubmit
        );
      }
    } finally {
      clearTimeout(timeoutId);
      submittingRef.current = false;
      setIsSubmitting(false);
    }
  };

  const handleBookAlternative = (alt: { id: string; plateNumber: string; brand: string; model: string; seatingCapacity?: number }) => {
    setPreferredVehicle({
      id: alt.id,
      plateNumber: alt.plateNumber,
      brand: alt.brand,
      model: alt.model,
      seatingCapacity: alt.seatingCapacity || Math.max(1, Number.parseInt(passengerCount, 10) || 1),
    });
    setNoDriverState(null);
    handleSubmit(undefined, alt.id);
  };

  // If showing dispatch progress view
  if (submittedBooking) {
    const isPending = submittedBooking.status === 'PENDING';
    const isAssigned = [
      'DRIVER_ASSIGNED',
      'DRIVER_EN_ROUTE',
      'ARRIVED',
      'IN_PROGRESS',
    ].includes(submittedBooking.status);

    const isSearching = [
      'SEARCHING_DRIVER',
      'DRIVER_NOTIFIED',
    ].includes(submittedBooking.status);

    const driverName = submittedBooking.driver?.user?.name || submittedBooking.driver?.name || t.nav.roles.DRIVER;
    const driverPhone = submittedBooking.driver?.user?.phone;
    const rawDriverPhone = driverPhone && driverPhone !== 'REDACTED' ? driverPhone.replace(/\D/g, '') : null;
    const etaText = formatEta(submittedBooking.etaSeconds, submittedBooking.etaEstimated, locale);

    return (
      <Modal
        isOpen={isOpen}
        onClose={onClose}
        title={
          isAssigned
            ? t.bookingModal.driverFoundModalTitle
            : isPending
            ? t.bookingModal.submittedModalTitle
            : t.bookingModal.searchingModalTitle
        }
        description={format(t.bookingModal.bookingRefDesc, { number: submittedBooking.bookingNumber || '' })}
        maxWidth="lg"
      >
        <div className="space-y-5">
          {/* PENDING ADMIN REVIEW & DRIVER ASSIGNMENT VIEW */}
          {isPending && (
            <div className="space-y-4 py-1">
              <div className="rounded-xl border border-warning-200 bg-warning-50 p-4">
                <div className="flex items-center gap-3">
                  <span className="flex size-10 shrink-0 items-center justify-center rounded-lg border border-warning-200 bg-warning-100 text-warning-700">
                    <Icon name="calendar" className="size-5" />
                  </span>
                  <div>
                    <h4 className="text-sm font-semibold text-slate-900">
                      {Array.isArray(submittedBooking.units) && submittedBooking.units.length > 1
                        ? format(t.bookingModal.packageCreatedTitle, { count: submittedBooking.units.length })
                        : t.bookingModal.pendingTitle}
                    </h4>
                    <p className="mt-0.5 text-xs leading-relaxed text-slate-600">
                      {t.bookingModal.pendingBody}
                    </p>
                  </div>
                </div>
              </div>

              {Array.isArray(submittedBooking.units) && submittedBooking.units.length > 1 && (
                <div className="space-y-2 rounded-xl border border-slate-200 bg-slate-50 p-3.5 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold uppercase tracking-wider text-slate-600">
                      {t.bookingModal.packageUnitsListTitle}
                    </span>
                    <span className="rounded border border-brand-200 bg-brand-50 px-2 py-0.5 font-mono text-[11px] font-semibold text-brand-700">
                      {submittedBooking.groupCode || submittedBooking.bookingNumber}
                    </span>
                  </div>
                  <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                    {submittedBooking.units.map((u, idx) => (
                      <div
                        key={u.id || idx}
                        className="flex items-center justify-between rounded-lg border border-slate-200 bg-white px-2.5 py-1.5"
                      >
                        <span className="font-mono font-semibold text-slate-800">
                          {u.bookingNumber}
                        </span>
                        <span className="text-[11px] text-slate-500">
                          {format(t.bookingModal.unitSlotLabel, { n: u.unitIndex ?? idx + 1 })}
                        </span>
                      </div>
                    ))}
                  </div>
                  <p className="text-[11px] text-slate-600">{t.bookingModal.multiUnitSharedNotaHint}</p>
                </div>
              )}

              {/* Route Summary Preview */}
              <div className="space-y-3 rounded-xl border border-slate-200 bg-white p-4 text-left text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 pb-2">
                  <span className="font-medium text-slate-500">{t.bookingModal.serviceTypeLabel}</span>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <StatusBadge status={submittedBooking.status} />
                    <span className="rounded-md border border-brand-200 bg-brand-50 px-2 py-0.5 text-[11px] font-semibold text-brand-700">
                      {submittedBooking.serviceType === 'STANDBY' ? t.bookingModal.standbyModeLabel : t.bookingModal.dropOffModeLabel}
                    </span>
                  </div>
                </div>
                <div className="flex items-center justify-between gap-2 border-b border-slate-100 pb-2">
                  <span className="font-medium text-slate-500">{t.bookingModal.bookedAtLabel}</span>
                  <span className="font-medium tabular-nums text-slate-900">
                    {formatBookingDateTime(submittedBooking.createdAt || new Date(), locale)}
                  </span>
                </div>
                <div className="flex items-start gap-3">
                  <span aria-hidden="true" className="mt-0.5 flex size-4 shrink-0 items-center justify-center rounded bg-success-50 text-[10px] leading-none text-success-600">
                    &#9679;
                  </span>
                  <div className="min-w-0 flex-1">
                    <span className="text-[10px] font-medium uppercase tracking-wider text-slate-500">{t.bookingModal.pickupLabelShort}</span>
                    <p className="truncate font-semibold text-slate-900">{submittedBooking.pickupLocation}</p>
                  </div>
                </div>
                <div className="border-t border-dashed border-slate-200" aria-hidden="true" />
                <div className="flex items-start gap-3">
                  <span aria-hidden="true" className="mt-0.5 flex size-4 shrink-0 items-center justify-center rounded bg-brand-50 text-[10px] leading-none text-brand-600">
                    &#9632;
                  </span>
                  <div className="min-w-0 flex-1">
                    <span className="text-[10px] font-medium uppercase tracking-wider text-slate-500">{t.bookingModal.destinationLabelShort}</span>
                    <p className="truncate font-semibold text-slate-900">{submittedBooking.destination}</p>
                  </div>
                </div>
              </div>

              <div className="rounded-xl border border-slate-200 bg-slate-50 p-3 text-xs leading-relaxed text-slate-600">
                <p>
                  {t.bookingModal.pendingNote}
                </p>
              </div>

              <div className="flex items-center justify-end gap-2.5 pt-1">
                <button
                  type="button"
                  onClick={onClose}
                  className="min-h-11 cursor-pointer rounded-lg border border-slate-200 bg-white px-4 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900"
                >
                  {t.common.close}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    onClose();
                    router.push('/user/bookings');
                  }}
                  className="min-h-11 cursor-pointer rounded-lg bg-brand-600 px-4 text-xs font-semibold text-white transition-colors hover:bg-brand-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-700"
                >
                  {t.bookingModal.viewMyBookingsBtn}
                </button>
              </div>
            </div>
          )}

          {/* GOJEK-STYLE RADAR SEARCHING VIEW */}
          {isSearching && (
            <div className="space-y-5 py-4 text-center">
              <div className="relative mx-auto flex size-36 items-center justify-center">
                <span aria-hidden="true" className="absolute size-full rounded-full border border-dashed border-brand-300 bg-brand-50 animate-ping duration-1000 motion-reduce:animate-none" />
                <span aria-hidden="true" className="absolute size-28 rounded-full border border-brand-200 bg-brand-100/60 animate-pulse motion-reduce:animate-none" />
                <span aria-hidden="true" className="absolute size-20 rounded-full border border-brand-200 bg-brand-50" />
                <div className="relative z-10 flex size-16 items-center justify-center rounded-2xl border border-brand-200 bg-brand-600">
                  <Icon name="car" className="size-8 text-white motion-reduce:animate-none" />
                </div>
              </div>

              <div>
                <h3 className="text-xl font-semibold tracking-tight text-slate-900">
                  {t.bookingModal.searchingHeading}
                </h3>
                <p className="mx-auto mt-1.5 max-w-sm text-xs leading-relaxed text-slate-600">
                  {t.bookingModal.searchingBody}
                </p>
              </div>

              <div className="inline-flex items-center gap-2 rounded-lg border border-warning-200 bg-warning-50 px-3.5 py-1.5 text-xs font-medium text-warning-700">
                <span className="relative flex size-2" aria-hidden="true">
                  <span className="absolute inline-flex size-full animate-ping rounded-full bg-warning-600 opacity-75 motion-reduce:animate-none" />
                  <span className="relative inline-flex size-2 rounded-full bg-warning-600" />
                </span>
                <span>
                  {submittedBooking.status === 'DRIVER_NOTIFIED'
                    ? t.bookingModal.driverNotifiedHint2
                    : t.bookingModal.searchingConnectingHint}
                </span>
              </div>

              {/* Route Summary Preview */}
              <div className="space-y-2.5 rounded-xl border border-slate-200 bg-white p-4 text-left text-xs">
                <div className="flex items-center justify-between gap-4 border-b border-slate-100 pb-2">
                  <span className="shrink-0 font-medium text-slate-500">{t.bookingModal.bookedAtLabel}</span>
                  <span className="text-right font-medium tabular-nums text-slate-700">
                    {formatBookingDateTime(submittedBooking.createdAt || new Date(), locale)}
                  </span>
                </div>
                <div className="flex items-start gap-3">
                  <span aria-hidden="true" className="mt-0.5 flex size-4 shrink-0 items-center justify-center rounded bg-success-50 text-[10px] leading-none text-success-600">
                    &#9679;
                  </span>
                  <div className="min-w-0 flex-1">
                    <span className="text-[10px] font-medium uppercase tracking-wider text-slate-500">{t.bookingModal.pickupLabelShort}</span>
                    <p className="truncate font-semibold text-slate-900">{submittedBooking.pickupLocation}</p>
                  </div>
                </div>
                <div className="border-t border-dashed border-slate-200" aria-hidden="true" />
                <div className="flex items-start gap-3">
                  <span aria-hidden="true" className="mt-0.5 flex size-4 shrink-0 items-center justify-center rounded bg-brand-50 text-[10px] leading-none text-brand-600">
                    &#9632;
                  </span>
                  <div className="min-w-0 flex-1">
                    <span className="text-[10px] font-medium uppercase tracking-wider text-slate-500">{t.bookingModal.destinationLabelShort}</span>
                    <p className="truncate font-semibold text-slate-900">{submittedBooking.destination}</p>
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* GOJEK-STYLE DRIVER ACCEPTED / ASSIGNED VIEW */}
          {isAssigned && (
            <div className="space-y-4">
              {/* Banner */}
              <div className="rounded-xl border border-success-200 bg-success-50 p-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex items-center gap-3">
                    <span className="flex size-9 items-center justify-center rounded-lg border border-success-200 bg-white text-success-600">
                      <Icon name="check" className="size-5" />
                    </span>
                    <div>
                      <h4 className="text-base font-semibold tracking-tight text-slate-900">{t.bookingModal.driverFoundHeading}</h4>
                      <p className="mt-0.5 text-xs leading-relaxed text-slate-600">
                        {submittedBooking.status === 'ARRIVED'
                          ? t.bookingModal.driverArrivedMsg
                          : submittedBooking.status === 'IN_PROGRESS'
                          ? t.bookingModal.driverInProgressMsg
                          : t.bookingModal.driverEnRouteMsg}
                      </p>
                    </div>
                  </div>
                  {etaText && (
                    <span className="rounded-lg border border-slate-200 bg-white px-3 py-1 text-xs font-medium tabular-nums text-slate-700">
                      ETA {etaText}
                    </span>
                  )}
                </div>
              </div>

              {/* Driver & Vehicle Profile Card */}
              <div className="space-y-4 rounded-xl border border-slate-200 bg-white p-5">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="flex items-center gap-3.5">
                    <div className="flex size-14 shrink-0 items-center justify-center rounded-xl border border-slate-200 bg-slate-100 text-xl font-semibold text-slate-700">
                      {driverName.slice(0, 2).toUpperCase()}
                    </div>
                    <div>
                      <div className="flex items-center gap-2">
                        <h4 className="text-base font-semibold text-slate-900">{driverName}</h4>
                        <span className="rounded-md border border-brand-200 bg-brand-50 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-brand-700">
                          {t.nav.roles.DRIVER}
                        </span>
                      </div>
                      <p className="mt-0.5 font-mono text-xs tabular-nums text-slate-500">
                        {submittedBooking.driver?.licenseNumber
                          ? `${t.bookingModal.licensePrefix} ${submittedBooking.driver.licenseNumber}`
                          : t.bookingModal.officialDriverBadge}
                      </p>
                    </div>
                  </div>

                  {/* Indonesian Vehicle License Plate Badge */}
                  {submittedBooking.vehicle && (
                    <div className="text-right">
                      <div className="inline-block rounded-lg border border-slate-300 bg-slate-900 px-3 py-1 font-mono text-sm font-semibold tracking-wider text-white tabular-nums">
                        {submittedBooking.vehicle.plateNumber}
                      </div>
                      <p className="mt-1 text-[11px] font-medium text-slate-600">
                        {submittedBooking.vehicle.brand} {submittedBooking.vehicle.model}
                      </p>
                    </div>
                  )}
                </div>

                {/* Direct Contact Buttons (WhatsApp & Call) */}
                {rawDriverPhone && (
                  <div className="grid grid-cols-1 gap-2 border-t border-slate-200 pt-3 min-[360px]:grid-cols-2">
                    <a
                      href={`https://wa.me/${rawDriverPhone}?text=${encodeURIComponent(
                        format(t.bookingModal.whatsappTemplate, {
                          driver: driverName,
                          bookingNumber: submittedBooking.bookingNumber || '',
                          pickup: submittedBooking.pickupLocation || '',
                        })
                      )}`}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex min-h-11 min-w-0 items-center justify-center gap-2 rounded-lg bg-brand-600 px-3.5 text-xs font-semibold text-white transition-colors hover:bg-brand-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-700"
                    >
                      <svg className="size-4 fill-current" viewBox="0 0 24 24" aria-hidden="true">
                        <path d="M12.031 6.172c-3.181 0-5.767 2.586-5.768 5.766-.001 1.298.38 2.27 1.019 3.287l-.582 2.128 2.182-.573c.978.58 1.911.928 3.145.929 3.178 0 5.767-2.587 5.768-5.766.001-3.187-2.575-5.77-5.764-5.771zm3.392 8.244c-.144.405-.837.774-1.17.824-.312.045-.698.074-2.001-.466-1.503-.623-2.529-2.115-2.607-2.219-.074-.103-.615-.818-.615-1.56 0-.743.391-1.107.531-1.258.14-.15.307-.188.409-.188.103 0 .205.004.296.009.096.005.225-.036.352.27.13.313.444 1.082.483 1.161.039.08.065.173.013.277-.052.103-.079.168-.156.259-.078.09-.163.201-.233.27-.08.077-.163.161-.07.32.093.16.413.682.886 1.103.609.543 1.123.711 1.282.79.16.08.254.07.348-.039.095-.109.406-.473.514-.635.109-.162.217-.135.367-.08.151.054.958.452 1.123.535.165.083.276.124.316.193.04.07.04.405-.104.81z"/>
                      </svg>
                      <span>{t.bookingModal.chatWhatsAppBtn}</span>
                    </a>

                    <a
                      href={`tel:${driverPhone}`}
                      className="inline-flex min-h-11 min-w-0 items-center justify-center gap-2 rounded-lg border border-slate-200 bg-white px-3.5 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900"
                    >
                      <Icon name="phone" className="size-4" />
                      <span>{t.bookingModal.callDriverBtn}</span>
                    </a>
                  </div>
                )}
              </div>

              {/* Route Summary */}
              <div className="space-y-2 rounded-xl border border-slate-200 bg-slate-50 p-4 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-medium text-slate-500">{t.bookingModal.pickupStatusLabel}</span>
                  <StatusBadge status={submittedBooking.status} />
                </div>
                <div className="flex items-center justify-between gap-3">
                  <span className="shrink-0 font-medium text-slate-500">{t.bookingModal.bookedAtLabel}</span>
                  <span className="min-w-0 text-right font-medium tabular-nums text-slate-700">
                    {formatBookingDateTime(submittedBooking.createdAt || new Date(), locale)}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-3">
                  <span className="shrink-0 font-medium text-slate-500">{t.bookingModal.pickupLabelShort}</span>
                  <span className="min-w-0 flex-1 truncate text-right font-semibold text-slate-900">
                    {submittedBooking.pickupLocation}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-3">
                  <span className="shrink-0 font-medium text-slate-500">{t.bookingModal.destinationLabelShort}</span>
                  <span className="min-w-0 flex-1 truncate text-right font-semibold text-slate-900">
                    {submittedBooking.destination}
                  </span>
                </div>
              </div>

              {/* Big Tracking CTA Button */}
              {submittedBooking.vehicle?.id && (
                <div className="pt-1">
                  <button
                    type="button"
                    onClick={() => {
                      onClose();
                      router.push(`/user/tracking?vehicleId=${submittedBooking.vehicle?.id ?? ''}`);
                    }}
                    className="inline-flex min-h-12 w-full cursor-pointer items-center justify-center gap-2 rounded-lg bg-brand-600 px-4 text-sm font-semibold text-white transition-colors hover:bg-brand-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-700"
                  >
                    <Icon name="tracking" className="size-5" />
                    <span>{t.bookingModal.trackDriverMapBtn}</span>
                    <Icon name="arrow" className="size-4" />
                  </button>
                </div>
              )}
            </div>
          )}

          {/* Modal Footer Controls */}
          <div className="flex flex-col items-stretch justify-end gap-2 border-t border-slate-200 pt-4 sm:flex-row sm:items-center">
            <button
              type="button"
              onClick={() => {
                onClose();
                router.push('/user/bookings');
              }}
              className="min-h-11 cursor-pointer rounded-lg border border-slate-200 bg-white px-4 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900"
            >
              {t.bookingModal.viewMyBookingsListBtn}
            </button>
            <button
              type="button"
              onClick={onClose}
              className="min-h-11 cursor-pointer rounded-lg border border-slate-200 bg-white px-4 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900"
            >
              {t.common.close}
            </button>
          </div>
        </div>
      </Modal>
    );
  }

  // If showing No Driver Available with alternatives
  if (noDriverState) {
    return (
      <Modal
        isOpen={isOpen}
        onClose={onClose}
        title={t.bookingModal.noDriverModalTitle}
        description={t.bookingModal.noDriverModalDesc}
        maxWidth="lg"
      >
        <div className="space-y-4">
          <div className="rounded-xl border border-warning-200 bg-warning-50 p-3.5 text-xs leading-relaxed text-warning-700">
            <p className="font-semibold text-warning-700">{t.bookingModal.noDriverHeadline}</p>
            <p className="mt-1">
              {t.bookingModal.noDriverRefPrefix} <span className="font-mono font-semibold tabular-nums">#{noDriverState.booking?.bookingNumber}</span>.{' '}
              {t.bookingModal.noDriverAltHint}
            </p>
          </div>

          {noDriverState.alternatives.length > 0 ? (
            <div className="space-y-2">
              <h4 className="text-xs font-medium uppercase tracking-wider text-slate-500">
                {t.bookingModal.altVehiclesTitle} (<span className="tabular-nums">{noDriverState.alternatives.length}</span>)
              </h4>
              <div className="max-h-56 space-y-2 overflow-y-auto pr-1">
                {noDriverState.alternatives.map((alt) => (
                  <div
                    key={alt.id}
                    className="flex flex-wrap items-center justify-between gap-2.5 rounded-lg border border-slate-200 bg-white p-3 text-xs transition-colors hover:border-slate-300"
                  >
                    <div className="min-w-0 flex-1">
                      <span className="font-mono font-semibold tabular-nums text-slate-900">{alt.plateNumber}</span>
                      <p className="text-slate-600">
                        {alt.brand} {alt.model}
                        {alt.seatingCapacity && ` • ${alt.seatingCapacity} ${t.common.seats}`}
                      </p>
                    </div>
                    <button
                      type="button"
                      disabled={isSubmitting}
                      onClick={() => handleBookAlternative(alt)}
                      className="inline-flex min-h-9 shrink-0 cursor-pointer items-center justify-center rounded-lg border border-slate-200 bg-white px-3 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-50 disabled:opacity-50"
                    >
                      {isSubmitting ? <Spinner size="sm" /> : t.bookingModal.selectAlternativeBtn}
                    </button>
                  </div>
                ))}
              </div>
            </div>
          ) : (
            <div className="rounded-xl border border-dashed border-slate-300 bg-slate-50 p-4 text-center text-xs text-slate-500">
              {t.bookingModal.noAltVehicles}
            </div>
          )}

          <div className="flex items-center justify-end gap-2.5 border-t border-slate-200 pt-3">
            <button
              type="button"
              onClick={() => {
                setNoDriverState(null);
              }}
              className="min-h-9 cursor-pointer rounded-lg border border-slate-200 bg-white px-3.5 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-50"
            >
              {t.bookingModal.backToFormBtn}
            </button>
            <button
              type="button"
              onClick={() => {
                onClose();
                router.push('/user/bookings');
              }}
              className="min-h-9 cursor-pointer rounded-lg bg-brand-600 px-3.5 text-xs font-semibold text-white transition-colors hover:bg-brand-700"
            >
              {t.bookingModal.goToMyBookingsBtn}
            </button>
          </div>
        </div>
      </Modal>
    );
  }

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title={t.bookingModal.formModalTitle}
      description={t.bookingModal.formModalDesc}
      maxWidth="2xl"
      footer={
        <>
          <button
            type="button"
            onClick={onClose}
            className="min-h-11 cursor-pointer rounded-lg border border-slate-200 bg-white px-4 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900"
          >
            {t.common.cancel}
          </button>
          <button
            type="submit"
            form="booking-form"
            disabled={isSubmitting}
            className="inline-flex min-h-11 cursor-pointer items-center gap-1.5 rounded-lg bg-brand-600 px-5 text-xs font-semibold text-white transition-colors hover:bg-brand-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-700 disabled:opacity-50"
          >
            {isSubmitting && <Spinner size="sm" className="text-white" />}
            <span>
              {totalRequestedUnits > 1
                ? format(t.bookingModal.submitMultiUnitBtn, { count: totalRequestedUnits })
                : t.bookingModal.submitReservationBtn}
            </span>
          </button>
        </>
      }
    >
      <form id="booking-form" onSubmit={(e) => handleSubmit(e)} className="space-y-4">
        {formError && <ErrorBanner message={formError} onDismiss={() => setFormError(null)} />}
        {offlineNotice && (
          <div className="rounded-xl border border-success-200 bg-success-50 p-3 text-xs leading-relaxed text-success-700">
            {offlineNotice}
          </div>
        )}

        {/* Section: Rute & Lokasi */}
        <section className="space-y-3.5 overflow-hidden rounded-xl border border-slate-200 bg-white p-4 sm:p-5">
          <header className="flex items-center gap-2 border-b border-slate-200 pb-2.5">
            <Icon name="route" className="size-4 shrink-0 text-brand-600" />
            <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-500">{t.bookingModal.sectionRoute}</h3>
          </header>

          {/* GPS Location Banner (Wajib Bagi User) */}
          <div className={`rounded-lg border p-3.5 text-xs transition-colors duration-200 ${
            geoStatus === 'granted' && userCoords
              ? 'border-success-200 bg-success-50'
              : geoStatus === 'denied'
                ? 'border-danger-200 bg-danger-50'
                : 'border-warning-200 bg-warning-50'
          }`}>
            {geoStatus === 'locating' ? (
              <div className="flex items-center gap-2.5 font-medium text-warning-700">
                <Spinner size="sm" />
                <span>{t.bookingModal.gpsChecking}</span>
              </div>
            ) : geoStatus === 'granted' && userCoords ? (
              <div className="space-y-1.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="flex items-center gap-1.5 font-semibold text-success-700">
                    <span aria-hidden="true" className="size-2.5 animate-pulse rounded-full bg-success-600 motion-reduce:animate-none" />
                    {t.bookingModal.gpsDetected}
                  </span>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => requestUserLocation(undefined, { forceSelectHub: true })}
                      className="cursor-pointer rounded-md border border-success-200 bg-white px-2 py-0.5 text-[11px] font-semibold text-success-700 transition-colors hover:bg-success-100"
                    >
                      {t.bookingModal.refreshGpsHubBtn}
                    </button>
                    <span className="rounded-md border border-success-200 bg-white px-2 py-0.5 text-[11px] font-medium tabular-nums text-slate-700">
                      {format(t.bookingModal.gpsAccuracyTag, { accuracy: userCoords.accuracyM })}
                    </span>
                  </div>
                </div>
                <p className="min-w-0 break-words text-[11px] leading-relaxed text-slate-600">
                  {t.bookingModal.coordPrefix} <span className="tabular-nums">{userCoords.lat.toFixed(5)}, {userCoords.lng.toFixed(5)}</span>
                  {nearestHubName
                    ? ` ${format(t.bookingModal.nearestHubSuffix, {
                        hub: nearestHubDistanceM !== null
                          ? `${nearestHubName} (${formatHubDistance(nearestHubDistanceM)})`
                          : nearestHubName,
                      })}`
                    : ''}
                </p>
              </div>
            ) : geoStatus === 'denied' ? (
              <div className="space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="flex items-center gap-1.5 font-semibold text-danger-700">
                    <Icon name="alert" className="size-4 text-danger-600" />
                    <span>{t.bookingModal.gpsDeniedTitle}</span>
                  </span>
                  <button
                    type="button"
                    onClick={() => requestUserLocation(undefined, { forceSelectHub: true })}
                    className="min-h-9 cursor-pointer rounded-lg bg-brand-600 px-3 text-[11px] font-semibold text-white transition-colors hover:bg-brand-700"
                  >
                    {t.bookingModal.gpsEnableBtn}
                  </button>
                </div>
                <p className="text-[11px] font-medium leading-relaxed text-danger-700">
                  {t.bookingModal.gpsDeniedDesc}
                </p>
              </div>
            ) : (
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="flex items-center gap-1.5 font-semibold text-warning-700">
                  <Icon name="pin" className="size-4 text-warning-600" />
                  <span>{t.bookingModal.gpsRequiredTitle}</span>
                </span>
                <button
                  type="button"
                  onClick={() => requestUserLocation(undefined, { forceSelectHub: true })}
                  className="min-h-9 cursor-pointer rounded-lg border border-slate-200 bg-white px-3 text-[11px] font-semibold text-slate-700 transition-colors hover:bg-slate-50"
                >
                  {t.bookingModal.gpsDetectBtn}
                </button>
              </div>
            )}
          </div>

          {/* Operational Location (Required) */}
          <FormField label={t.bookingModal.hubLabel} name="operationalLocation" required>
            {loadingLocations ? (
              <div className="flex items-center gap-2 py-2 text-xs text-slate-500">
                <Spinner size="sm" /> {t.bookingModal.loadingLocations}
              </div>
            ) : (
              <div className="space-y-2">
                <select
                  id="operationalLocation"
                  name="operationalLocationId"
                  value={operationalLocationId}
                  onChange={(e) => {
                    userManuallySelectedRef.current = true;
                    setOperationalLocationId(e.target.value);
                    // Clear preferred vehicle if it doesn't belong to newly selected location
                    if (
                      preferredVehicle &&
                      preferredVehicle.currentLocationId &&
                      preferredVehicle.currentLocationId !== e.target.value &&
                      preferredVehicle.homeLocationId !== e.target.value
                    ) {
                      setPreferredVehicle(null);
                    }
                  }}
                  required
                >
                  <option value="" disabled>
                    {t.bookingModal.hubPlaceholder}
                  </option>
                  {locations.map((loc) => (
                    <option key={loc.id} value={loc.id}>
                      {loc.name} ({loc.code})
                    </option>
                  ))}
                </select>

                {selectedHubDistanceM !== null && (
                  <p className="flex items-center gap-1.5 text-[11px] font-medium tabular-nums text-slate-500">
                    <Icon name="pin" className="size-3 shrink-0 text-slate-400" />
                    <span>
                      {format(t.bookingModal.selectedHubDistanceLabel, {
                        distance: formatHubDistance(selectedHubDistanceM),
                      })}
                    </span>
                  </p>
                )}

                {hubAvailability &&
                  hubAvailability.locationId === operationalLocationId &&
                  !hubAvailability.loading &&
                  (hubAvailability.availableVehiclesCount === 0 ||
                    hubAvailability.onlineDriversCount === 0) && (
                    <div
                      role="status"
                      className="flex items-start gap-2.5 rounded-lg border border-warning-200 bg-warning-50 p-3 text-xs leading-relaxed text-warning-800"
                    >
                      <Icon name="alert" className="mt-0.5 size-4 shrink-0 text-warning-600" />
                      <div className="min-w-0 space-y-0.5">
                        <p className="font-semibold text-warning-900">
                          {t.bookingModal.emptyHubNoticeTitle}
                        </p>
                        <p className="text-[11px] text-warning-800">
                          {format(t.bookingModal.emptyHubNoticeDesc, {
                            vehicles: hubAvailability.availableVehiclesCount,
                            drivers: hubAvailability.onlineDriversCount,
                          })}
                        </p>
                      </div>
                    </div>
                  )}

                {hubAvailability &&
                  hubAvailability.locationId === operationalLocationId &&
                  !hubAvailability.loading &&
                  hubAvailability.availableVehiclesCount > 0 &&
                  hubAvailability.onlineDriversCount > 0 && (
                    <p className="text-[11px] font-medium tabular-nums text-slate-500">
                      {format(t.bookingModal.hubAvailabilityReadySummary, {
                        vehicles: hubAvailability.availableVehiclesCount,
                        drivers: hubAvailability.onlineDriversCount,
                      })}
                    </p>
                  )}
              </div>
            )}
          </FormField>

          {/* Pickup & Destination */}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <FormField label={t.bookingModal.pickupLabel} name="pickupLocation" required>
              <div className="min-w-0 space-y-1">
                <input
                  id="pickupLocation"
                  name="pickupLocation"
                  type="text"
                  autoComplete="street-address"
                  required
                  value={pickupLocation}
                  onChange={(e) => setPickupLocation(e.target.value)}
                  placeholder={t.bookingModal.pickupPlaceholder}
                />
                {userCoords && (
                  <div className="flex min-w-0 flex-wrap items-center justify-between gap-1 pt-0.5 text-[11px]">
                    <button
                      type="button"
                      onClick={() => {
                        const locationText =
                          resolvedAddress ||
                          nearestHubName ||
                          format(t.bookingModal.gpsPinCoordLabel, {
                            lat: userCoords.lat.toFixed(5),
                            lng: userCoords.lng.toFixed(5),
                          });
                        setPickupLocation(locationText);
                      }}
                      className="inline-flex cursor-pointer items-center gap-1 font-medium text-brand-600 underline-offset-2 hover:text-brand-700 hover:underline"
                    >
                      <Icon name="pin" className="size-3 shrink-0 text-brand-600" />
                      <span>{t.bookingModal.useMyAddressBtn}</span>
                    </button>
                    {isResolvingAddress ? (
                      <span className="text-[10px] italic text-slate-400">{t.bookingModal.resolvingAddress}</span>
                    ) : resolvedAddress ? (
                      <span className="min-w-0 max-w-[280px] truncate text-[10px] font-medium text-slate-600" title={resolvedAddress}>
                        {resolvedAddress}
                      </span>
                    ) : (
                      <span className="min-w-0 font-mono text-[10px] tabular-nums text-slate-400">
                        {userCoords.lat.toFixed(4)}, {userCoords.lng.toFixed(4)}
                      </span>
                    )}
                  </div>
                )}
              </div>
            </FormField>

            <FormField label={t.bookingModal.destinationLabel} name="destination" required>
              <div className="relative min-w-0">
                <input
                  id="destination"
                  name="destination"
                  type="text"
                  autoComplete="off"
                  required
                  value={destination}
                  onChange={(e) => handleDestinationChange(e.target.value)}
                  placeholder={t.bookingModal.destinationPlaceholder}
                  aria-invalid={destinationLinkError ? true : undefined}
                  className="pr-10"
                />
                {isResolvingLink && (
                  <span className="pointer-events-none absolute inset-y-0 right-3 flex items-center">
                    <Spinner size="sm" />
                  </span>
                )}
              </div>
              {destinationCoords && (
                <p className="flex min-w-0 items-center gap-1 text-[11px] tabular-nums text-slate-600">
                  <Icon name="pin" className="size-3 shrink-0 text-brand-600" />
                  <span className="min-w-0 break-words">{destinationCoords.lat.toFixed(5)}, {destinationCoords.lng.toFixed(5)}</span>
                </p>
              )}
              {destinationLinkError && (
                <p role="alert" className="break-words text-xs font-medium text-danger-700">
                  {destinationLinkError}
                </p>
              )}
            </FormField>
          </div>
        </section>

        {/* Section: Layanan */}
        <section className="space-y-3 overflow-hidden rounded-xl border border-slate-200 bg-white p-4 sm:p-5">
          <header className="flex items-center gap-2 border-b border-slate-200 pb-2.5">
            <Icon name="car" className="size-4 shrink-0 text-brand-600" />
            <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-500">{t.bookingModal.sectionService}</h3>
          </header>

          {/* Pilihan Layanan: Drop Off vs Standby */}
          <div className="space-y-1.5">
            <label className="block text-xs font-medium text-slate-600">
              {t.bookingModal.serviceSelectionLabel}
            </label>
            <div className="grid grid-cols-1 gap-1.5 rounded-lg border border-slate-200 bg-slate-50 p-1.5 min-[380px]:grid-cols-2">
              <button
                type="button"
                onClick={() => setServiceType('DROP_OFF')}
                aria-pressed={serviceType === 'DROP_OFF'}
                className={`flex min-h-12 min-w-0 cursor-pointer items-center justify-start gap-2 rounded-lg border px-3 py-1.5 text-xs font-semibold transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900 min-[380px]:justify-center ${
                  serviceType === 'DROP_OFF'
                    ? 'border-brand-200 bg-brand-600 text-white'
                    : 'border-transparent bg-white text-slate-600 hover:bg-slate-100 hover:text-slate-900'
                }`}
              >
                <Icon name="car" className="size-4 shrink-0" />
                <div className="min-w-0 text-left">
                  <div className="font-semibold leading-tight">{t.bookingModal.dropOffShortTitle}</div>
                  <div className={`text-[10px] leading-tight ${serviceType === 'DROP_OFF' ? 'text-rose-100' : 'text-slate-500'}`}>{t.bookingModal.dropOffSubtitle}</div>
                </div>
              </button>
              <button
                type="button"
                onClick={() => setServiceType('STANDBY')}
                aria-pressed={serviceType === 'STANDBY'}
                className={`flex min-h-12 min-w-0 cursor-pointer items-center justify-start gap-2 rounded-lg border px-3 py-1.5 text-xs font-semibold transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900 min-[380px]:justify-center ${
                  serviceType === 'STANDBY'
                    ? 'border-brand-200 bg-brand-600 text-white'
                    : 'border-transparent bg-white text-slate-600 hover:bg-slate-100 hover:text-slate-900'
                }`}
              >
                <Icon name="clock" className="size-4 shrink-0" />
                <div className="min-w-0 text-left">
                  <div className="font-semibold leading-tight">{t.bookingModal.standbyShortTitle}</div>
                  <div className={`text-[10px] leading-tight ${serviceType === 'STANDBY' ? 'text-rose-100' : 'text-slate-500'}`}>{t.bookingModal.standbySubtitle}</div>
                </div>
              </button>
            </div>
          </div>

          {/* Jumlah Mobil & Tombol Tambah Mobil */}
          <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-lg border border-slate-200 bg-slate-50 px-3.5 py-2.5">
            <div className="min-w-0">
              <div className="text-xs font-semibold text-slate-900">
                {format(t.bookingModal.vehicleCountTitle, { count: totalRequestedUnits })}
              </div>
              <p className="mt-0.5 text-[11px] leading-snug text-slate-500">
                {t.bookingModal.multiUnitSharedNotaHint}
              </p>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              {extraVehicleUnits.length > 0 && (
                <button
                  type="button"
                  onClick={() => handleRemoveVehicleSlot(extraVehicleUnits[extraVehicleUnits.length - 1].key)}
                  className="inline-flex min-h-9 cursor-pointer items-center justify-center rounded-lg border border-slate-200 bg-white px-2.5 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-100"
                >
                  -1
                </button>
              )}
              <button
                type="button"
                onClick={handleAddVehicleSlot}
                disabled={totalRequestedUnits >= MAX_BOOKING_UNITS}
                className="inline-flex min-h-9 cursor-pointer items-center gap-1.5 rounded-lg border border-brand-200 bg-white px-3 text-xs font-semibold text-brand-700 transition-colors hover:bg-brand-50 disabled:cursor-not-allowed disabled:opacity-50"
              >
                <Icon name="plus" className="size-3.5" />
                <span>{t.bookingModal.addVehicleBtn}</span>
              </button>
            </div>
          </div>
        </section>

        {/* Section: Jadwal & Penumpang */}
        <section className="space-y-3.5 overflow-hidden rounded-xl border border-slate-200 bg-white p-4 sm:p-5">
          <header className="flex items-center gap-2 border-b border-slate-200 pb-2.5">
            <Icon name="calendar" className="size-4 shrink-0 text-brand-600" />
            <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-500">{t.bookingModal.sectionSchedule}</h3>
          </header>

          {/* Departure & Return */}
          {serviceType === 'DROP_OFF' ? (
            <div className="space-y-2 rounded-lg border border-brand-200 bg-brand-50 p-3">
              <div className="flex items-center justify-between border-b border-brand-200 pb-1.5 text-xs">
                <span className="flex items-center gap-1.5 font-semibold text-brand-700">
                  <Icon name="clock" className="size-3.5 text-brand-600" />
                  <span>{t.bookingModal.dropOffScheduleTitle}</span>
                </span>
                <span className="rounded border border-brand-200 bg-white px-2 py-0.5 text-[10px] font-medium text-brand-700">
                  {t.bookingModal.oneWayBadge}
                </span>
              </div>
              <div className="grid grid-cols-1 gap-3 pt-1 sm:grid-cols-2">
                <div className="min-w-0">
                  <label htmlFor="dropOffDate" className="mb-1 block text-[11px] font-medium text-slate-700">
                    {t.bookingModal.dropOffDateLabel} <span className="text-brand-500">*</span>
                  </label>
                  <input
                    id="dropOffDate"
                    name="dropOffDate"
                    type="date"
                    required
                    value={dropOffDate}
                    onChange={(e) => setDropOffDate(e.target.value)}
                    className="min-h-12 w-full min-w-0 max-w-full rounded-lg border border-slate-300 bg-white px-3 text-xs tabular-nums text-slate-900 transition-colors focus:border-brand-500 focus:outline-none focus:ring-3 focus:ring-brand-500/15"
                  />
                </div>
                <div className="min-w-0">
                  <label htmlFor="dropOffTime" className="mb-1 block text-[11px] font-medium text-slate-700">
                    {t.bookingModal.dropOffTimeLabel} <span className="text-brand-500">*</span>
                  </label>
                  <input
                    id="dropOffTime"
                    name="dropOffTime"
                    type="time"
                    required
                    value={dropOffTime}
                    onChange={(e) => setDropOffTime(e.target.value)}
                    className="min-h-12 w-full min-w-0 max-w-full rounded-lg border border-slate-300 bg-white px-3 text-xs tabular-nums text-slate-900 transition-colors focus:border-brand-500 focus:outline-none focus:ring-3 focus:ring-brand-500/15"
                  />
                </div>
              </div>
              <p className="pt-0.5 text-[10px] italic text-slate-500">
                {t.bookingModal.dropOffNote}
              </p>
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <FormField label={t.bookingModal.standbyStartLabel} name="departureAt" required>
                <input
                  id="departureAt"
                  name="departureAt"
                  type="datetime-local"
                  required
                  value={departureAt}
                  onChange={(e) => setDepartureAt(e.target.value)}
                  className="tabular-nums"
                />
              </FormField>

              <FormField label={t.bookingModal.standbyEndLabel} name="expectedReturnAt" required>
                <input
                  id="expectedReturnAt"
                  name="expectedReturnAt"
                  type="datetime-local"
                  required
                  value={expectedReturnAt}
                  onChange={(e) => setExpectedReturnAt(e.target.value)}
                  className="tabular-nums"
                />
              </FormField>
            </div>
          )}

          {/* Department PIC indicator & Actual Passenger */}
          {session?.user?.department && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs">
              <div className="flex min-w-0 items-center gap-2">
                <Icon name="building" className="size-4 shrink-0 text-[#991B1B]" />
                <span className="truncate font-semibold text-slate-900">{session.user.department}</span>
              </div>
              <span className="min-w-0 truncate text-[11px] font-medium text-slate-500">
                {t.bookingModal.picDepartmentBanner}: {session.user.name}
              </span>
            </div>
          )}

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <FormField label={t.bookingModal.passengerNameLabel} name="passengerName">
              <input
                id="passengerName"
                name="passengerName"
                type="text"
                autoComplete="name"
                value={passengerName}
                onChange={(e) => setPassengerName(e.target.value)}
                placeholder={t.bookingModal.passengerNamePlaceholder}
              />
            </FormField>

            <FormField label={t.bookingModal.passengerPhoneLabel} name="passengerPhone">
              <input
                id="passengerPhone"
                name="passengerPhone"
                type="tel"
                autoComplete="tel"
                value={passengerPhone}
                onChange={(e) => setPassengerPhone(e.target.value)}
                placeholder={t.bookingModal.passengerPhonePlaceholder}
                className="tabular-nums"
              />
            </FormField>
          </div>

          {/* Passenger count & Purpose */}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <FormField label={t.bookingModal.passengersLabel} name="passengerCount" required>
              <input
                id="passengerCount"
                name="passengerCount"
                type="number"
                inputMode="numeric"
                min={1}
                max={500}
                required
                value={passengerCount}
                onChange={(e) => {
                  const raw = e.target.value;
                  if (raw === '') {
                    setPassengerCount('');
                    return;
                  }
                  setPassengerCount(raw.replace(/\D/g, ''));
                }}
                onBlur={() => {
                  const parsed = Number.parseInt(passengerCount, 10);
                  if (!Number.isFinite(parsed) || parsed < 1) {
                    setPassengerCount('1');
                  } else {
                    setPassengerCount(String(Math.min(500, parsed)));
                  }
                }}
                className="tabular-nums"
              />
            </FormField>

            <div className="min-w-0 sm:col-span-2">
              <FormField
                label={serviceType === 'STANDBY' ? t.bookingModal.purposeRequiredLabel : t.bookingModal.purposeOptionalLabel}
                name="purpose"
                required={serviceType === 'STANDBY'}
              >
                <input
                  id="purpose"
                  name="purpose"
                  type="text"
                  autoComplete="off"
                  required={serviceType === 'STANDBY'}
                  value={purpose}
                  onChange={(e) => setPurpose(e.target.value)}
                  placeholder={
                    serviceType === 'STANDBY'
                      ? t.bookingModal.purposeStandbyPlaceholder
                      : t.bookingModal.purposeOptionalPlaceholder
                  }
                />
              </FormField>
            </div>
          </div>
        </section>

        {/* Section: Kebutuhan Nota Dinas / Layanan */}
        <section className="space-y-3.5 overflow-hidden rounded-xl border border-slate-200 bg-white p-4 sm:p-5">
          <header className="flex items-center gap-2 border-b border-slate-200 pb-2.5">
            <Icon name="bookings" className="size-4 shrink-0 text-brand-600" />
            <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-500">{t.bookingModal.sectionVehicleNotes}</h3>
          </header>

          {/* Specific Vehicle Preference & Multi-Unit Slots */}
          <div className="space-y-3 rounded-lg border border-slate-200 bg-slate-50 p-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="min-w-0 text-xs font-medium uppercase tracking-wider text-slate-500">
                {extraVehicleUnits.length > 0
                  ? format(t.bookingModal.vehicleCountTitle, { count: totalRequestedUnits })
                  : t.bookingModal.preferredVehicleLabel}
              </span>
              <div className="flex items-center gap-2">
                {preferredVehicle && (
                  <button
                    type="button"
                    onClick={() => setPreferredVehicle(null)}
                    className="shrink-0 cursor-pointer text-xs font-semibold text-danger-700 underline-offset-2 hover:underline"
                  >
                    {t.bookingModal.clearVehicle}
                  </button>
                )}
                <button
                  type="button"
                  onClick={handleAddVehicleSlot}
                  disabled={totalRequestedUnits >= MAX_BOOKING_UNITS}
                  className="inline-flex cursor-pointer items-center gap-1 rounded-md border border-brand-200 bg-white px-2.5 py-1 text-[11px] font-semibold text-brand-700 transition-colors hover:bg-brand-50 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <Icon name="plus" className="size-3" />
                  <span>{t.bookingModal.addVehicleBtn}</span>
                </button>
              </div>
            </div>

            {extraVehicleUnits.length > 0 && (
              <div className="text-[11px] font-semibold text-slate-700">
                {format(t.bookingModal.unitSlotLabel, { n: 1 })}
              </div>
            )}

            {preferredVehicle ? (
              <div className="flex items-center justify-between gap-3 rounded-lg border border-slate-200 bg-white p-3 text-xs">
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="font-mono font-semibold tabular-nums text-slate-900">
                      {preferredVehicle.plateNumber}
                    </span>
                    {preferredVehicle.status && <StatusBadge status={preferredVehicle.status} />}
                  </div>
                  <div className="mt-0.5 font-medium text-slate-600">
                    {preferredVehicle.brand} {preferredVehicle.model} • <span className="tabular-nums">{preferredVehicle.seatingCapacity}</span> {t.common.seats}
                    {preferredVehicle.vehicleType && ` • ${preferredVehicle.vehicleType}`}
                  </div>
                </div>
                <span className="shrink-0 rounded-md border border-brand-200 bg-brand-50 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-brand-700">
                  {t.bookingModal.selectedPill}
                </span>
              </div>
            ) : (
              <div className="space-y-1.5">
                <input
                  id="primaryVehicleSearch"
                  name="primaryVehicleSearch"
                  type="text"
                  autoComplete="off"
                  placeholder={t.bookingModal.searchPlatePlaceholder}
                  value={vehicleSearchQuery}
                  onChange={(e) => setVehicleSearchQuery(e.target.value)}
                  className="min-h-12 w-full min-w-0 max-w-full rounded-lg border border-slate-300 bg-white px-3 text-xs font-medium text-slate-900 transition-colors focus:border-brand-500 focus:outline-none focus:ring-3 focus:ring-brand-500/15"
                />
                {isSearchingVehicles && (
                  <div className="flex items-center gap-1.5 py-1 text-xs font-medium text-slate-600">
                    <Spinner size="sm" /> {t.bookingModal.searchingVehicles}
                  </div>
                )}
                {vehicleSearchQuery.trim().length >= 2 && vehicleSearchResults.length > 0 && (
                  <div className="max-h-40 divide-y divide-slate-200 overflow-y-auto rounded-lg border border-slate-200 bg-white">
                    {vehicleSearchResults
                      .filter((v) => !selectedVehicleIds.has(v.id))
                      .map((v) => (
                        <button
                          key={v.id}
                          type="button"
                          onClick={() => {
                            setPreferredVehicle(v);
                            setVehicleSearchQuery('');
                            setVehicleSearchResults([]);
                          }}
                          className="flex w-full cursor-pointer items-center justify-between gap-2 p-2.5 text-left text-xs font-medium transition-colors hover:bg-slate-50"
                        >
                          <div className="min-w-0">
                            <span className="font-mono font-semibold tabular-nums text-slate-900">{v.plateNumber}</span>
                            <span className="ml-2 text-slate-600">
                              {v.brand} {v.model} (<span className="tabular-nums">{v.seatingCapacity}</span> {t.common.seats})
                            </span>
                          </div>
                          <StatusBadge status={v.status || 'AVAILABLE'} />
                        </button>
                      ))}
                  </div>
                )}
                <p className="text-[11px] leading-relaxed text-slate-500">
                  {t.bookingModal.autoDispatchHint}
                </p>
              </div>
            )}

            {extraVehicleUnits.map((unitSlot, idx) => {
              const slotNum = idx + 2;
              const isSearchingThis = activeExtraUnitKey === unitSlot.key;
              return (
                <div
                  key={unitSlot.key}
                  className="space-y-2 rounded-lg border border-slate-200 bg-white p-3"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-slate-800">
                      {format(t.bookingModal.unitSlotLabel, { n: slotNum })}
                    </span>
                    <div className="flex items-center gap-2">
                      {unitSlot.preferredVehicle && (
                        <button
                          type="button"
                          onClick={() =>
                            setExtraVehicleUnits((prev) =>
                              prev.map((item) =>
                                item.key === unitSlot.key ? { ...item, preferredVehicle: null } : item
                              )
                            )
                          }
                          className="cursor-pointer text-[11px] font-semibold text-slate-600 hover:underline"
                        >
                          {t.bookingModal.clearVehicle}
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => handleRemoveVehicleSlot(unitSlot.key)}
                        className="inline-flex cursor-pointer items-center gap-1 rounded border border-danger-200 bg-white px-2 py-0.5 text-[11px] font-semibold text-danger-700 hover:bg-danger-50"
                      >
                        <Icon name="close" className="size-3" />
                        <span>{t.bookingModal.removeVehicleBtn}</span>
                      </button>
                    </div>
                  </div>

                  {unitSlot.preferredVehicle ? (
                    <div className="flex items-center justify-between gap-2 rounded-lg border border-slate-200 bg-slate-50 p-2.5 text-xs">
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <span className="font-mono font-semibold tabular-nums text-slate-900">
                            {unitSlot.preferredVehicle.plateNumber}
                          </span>
                          {unitSlot.preferredVehicle.status && (
                            <StatusBadge status={unitSlot.preferredVehicle.status} />
                          )}
                        </div>
                        <div className="mt-0.5 text-[11px] text-slate-600">
                          {unitSlot.preferredVehicle.brand} {unitSlot.preferredVehicle.model} •{' '}
                          <span className="tabular-nums">{unitSlot.preferredVehicle.seatingCapacity}</span>{' '}
                          {t.common.seats}
                        </div>
                      </div>
                      <span className="shrink-0 rounded-md border border-brand-200 bg-brand-50 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-brand-700">
                        {t.bookingModal.selectedPill}
                      </span>
                    </div>
                  ) : (
                    <div className="space-y-1.5">
                      <input
                        id={`unitVehicleSearch-${idx}`}
                        name={`unitVehicleSearch-${idx}`}
                        type="text"
                        autoComplete="off"
                        placeholder={t.bookingModal.unitAutoAssignLabel}
                        value={isSearchingThis ? extraVehicleQuery : ''}
                        onFocus={() => {
                          if (activeExtraUnitKey !== unitSlot.key) {
                            setActiveExtraUnitKey(unitSlot.key);
                            setExtraVehicleQuery('');
                            setExtraVehicleResults([]);
                          }
                        }}
                        onChange={(e) => {
                          setActiveExtraUnitKey(unitSlot.key);
                          setExtraVehicleQuery(e.target.value);
                        }}
                        className="min-h-10 w-full min-w-0 rounded-lg border border-slate-300 bg-white px-3 text-xs font-medium text-slate-900 transition-colors focus:border-brand-500 focus:outline-none focus:ring-3 focus:ring-brand-500/15"
                      />
                      {isSearchingThis && isSearchingExtraVehicle && (
                        <div className="flex items-center gap-1.5 text-xs text-slate-500">
                          <Spinner size="sm" /> {t.bookingModal.searchingVehicles}
                        </div>
                      )}
                      {isSearchingThis &&
                        extraVehicleQuery.trim().length >= 2 &&
                        extraVehicleResults.length > 0 && (
                          <div className="max-h-36 divide-y divide-slate-200 overflow-y-auto rounded-lg border border-slate-200 bg-white">
                            {extraVehicleResults
                              .filter((v) => !selectedVehicleIds.has(v.id))
                              .map((v) => (
                                <button
                                  key={v.id}
                                  type="button"
                                  onClick={() => {
                                    setExtraVehicleUnits((prev) =>
                                      prev.map((item) =>
                                        item.key === unitSlot.key
                                          ? { ...item, preferredVehicle: v }
                                          : item
                                      )
                                    );
                                    setActiveExtraUnitKey(null);
                                    setExtraVehicleQuery('');
                                    setExtraVehicleResults([]);
                                  }}
                                  className="flex w-full cursor-pointer items-center justify-between gap-2 p-2 text-left text-xs font-medium hover:bg-slate-50"
                                >
                                  <div className="min-w-0">
                                    <span className="font-mono font-semibold tabular-nums text-slate-900">
                                      {v.plateNumber}
                                    </span>
                                    <span className="ml-2 text-slate-600">
                                      {v.brand} {v.model} ({v.seatingCapacity} {t.common.seats})
                                    </span>
                                  </div>
                                  <StatusBadge status={v.status || 'AVAILABLE'} />
                                </button>
                              ))}
                          </div>
                        )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          {/* Notes */}
          <FormField label={t.bookingModal.notesLabel} name="notes">
            <textarea
              id="notes"
              rows={2}
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder={t.bookingModal.notesPlaceholder2}
            />
          </FormField>
        </section>
      </form>
    </Modal>
  );
}
