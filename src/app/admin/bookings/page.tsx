'use client';

import React, { useState, useEffect, useCallback, useRef, Suspense } from 'react';
import { createPortal } from 'react-dom';
import { useRouter, useSearchParams } from 'next/navigation';
import { useSession } from 'next-auth/react';
import { DataTable, Column } from '@/components/ui/DataTable';
import { StatusBadge } from '@/components/ui/StatusBadge';
import { LocationBadge } from '@/components/ui/LocationBadge';
import { Pagination } from '@/components/ui/Pagination';
import { Modal } from '@/components/ui/Modal';
import { SearchableSelect } from '@/components/ui/SearchableSelect';
import { Drawer } from '@/components/ui/Drawer';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import { Spinner } from '@/components/ui/Spinner';
import { ErrorBanner } from '@/components/ui/ErrorBanner';
import { DispatchProgress, formatEta } from '@/components/booking/DispatchProgress';
import { Icon } from '@/components/ui/Icon';
import { ExportReportModal } from '@/components/admin/ExportReportModal';
import { TripEvidencePanel, type TripMeterEvidenceData } from '@/components/admin/TripEvidencePanel';
import { BookingChatDrawer } from '@/components/chat/BookingChatDrawer';
import { isSupabaseConfigured, supabase } from '@/lib/supabase';
import { useTranslation } from '@/components/providers/LanguageProvider';
import { translateServiceType, translateStatus } from '@/lib/i18n';
import {
  formatBookingDateTime,
  formatJakartaDate,
  formatJakartaTime,
  isLastMinuteBooking,
} from '@/lib/booking-time';
import { isAdminChatOpen } from '@/lib/booking-status';
import { readErrorMessage, safeJson, isOfflineError } from '@/lib/fetch-json';
import {
  saveSnapshot,
  getSnapshot,
  enqueueOfflineAction,
  processOfflineQueue,
} from '@/lib/offline-sync';
import { fetchOperationalLocationsCached } from '@/lib/client-api-cache';

function createAssignIdempotencyKey(prefix: string): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

interface AdminBooking {
  id: string;
  bookingNumber: string;
  bookingGroupId?: string | null;
  groupCode?: string | null;
  unitIndex?: number;
  totalUnits?: number;
  groupUnits?: AdminBooking[];
  pickupLocation: string;
  destination: string;
  departureAt: string;
  expectedReturnAt: string;
  passengerCount: number;
  passengerName?: string | null;
  passengerPhone?: string | null;
  purpose: string;
  notes?: string | null;
  status: string;
  waitStatus?: string | null;
  unreadChatCount?: number;
  vehiclePreferenceId?: string | null;
  serviceType?: 'DROP_OFF' | 'STANDBY';
  notaDinasUrl?: string | null;
  notaDinasFilename?: string | null;
  rejectedReason?: string | null;
  createdAt: string;
  etaSeconds?: number | null;
  etaEstimated?: boolean;
  operationalLocation?: {
    id: string;
    name: string;
    code: string;
  } | null;
  user: {
    id: string;
    name: string;
    email: string;
    phone: string;
    department?: string | null;
  };
  vehicle?: {
    id: string;
    plateNumber: string;
    brand: string;
    model: string;
    status: string;
    homeLocation?: { id: string; name: string; code: string } | null;
    currentLocation?: { id: string; name: string; code: string } | null;
    currentOperationalLocation?: { id: string; name: string; code: string } | null;
  } | null;
  driver?: {
    id: string;
    licenseNumber: string;
    user: {
      id?: string;
      name: string;
      phone: string;
    };
  } | null;
  trips?: TripMeterEvidenceData[];
}

interface CandidateDriver {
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
}

interface LocationOption {
  id: string;
  name: string;
  code: string;
}

type BookingTabKey = 'ALL' | 'APPROVAL' | 'ACTIVE' | 'NOTA' | 'HISTORY';

const BOOKING_TAB_STATUSES: Record<Exclude<BookingTabKey, 'ALL'>, string> = {
  APPROVAL: 'PENDING,ADMIN_INTERVENTION',
  ACTIVE:
    'APPROVED,SEARCHING_DRIVER,DRIVER_NOTIFIED,DRIVER_ASSIGNED,DRIVER_EN_ROUTE,ARRIVED,IN_PROGRESS',
  NOTA: 'PENDING_COMPLETION',
  HISTORY: 'COMPLETED,CANCELLED,REJECTED,NO_DRIVER_AVAILABLE',
};

function resolveTabFromStatus(statusValue: string, tabParam: string | null): BookingTabKey {
  if (tabParam === 'APPROVAL' || tabParam === 'ACTIVE' || tabParam === 'NOTA' || tabParam === 'HISTORY') {
    return tabParam;
  }
  if (!statusValue) return 'ALL';
  if (statusValue === 'PENDING' || statusValue === 'ADMIN_INTERVENTION') return 'APPROVAL';
  if (statusValue === 'PENDING_COMPLETION') return 'NOTA';
  if (['COMPLETED', 'CANCELLED', 'REJECTED', 'NO_DRIVER_AVAILABLE'].includes(statusValue)) {
    return 'HISTORY';
  }
  return 'ACTIVE';
}

function extractUserBookingNotes(rawNotes?: string | null): string {
  if (!rawNotes) return '';
  const cleaned = rawNotes
    .replace(
      /\[(?:Drop-off Service|Layanan Drop Off|Standby Service|Layanan Standby)\s*-[^\]]*\]/gi,
      ''
    )
    .trim();
  return cleaned;
}

function AdminBookingsContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const { data: session, status } = useSession();
  const { locale, t, format } = useTranslation();
  const currentUserId = session?.user?.id || '';
  const currentUserName = session?.user?.name || 'Admin Dispatch';

  const [bookings, setBookings] = useState<AdminBooking[]>([]);
  const [bookingSummary, setBookingSummary] = useState<{
    totalAll: number;
    awaitingAdmin: number;
    adminPendingAction: number;
    adminActiveFleet: number;
    completionReady: number;
    completionAwaitingUpload: number;
  } | null>(null);
  const [locations, setLocations] = useState<LocationOption[]>([]);
  const assigningRef = useRef(false);
  const [totalRecords, setTotalRecords] = useState(0);
  const [totalPages, setTotalPages] = useState(1);
  const [page, setPage] = useState(1);

  // Filters synced with URL
  const initialStatus = searchParams.get('status') || '';
  const [statusFilter, setStatusFilter] = useState(initialStatus);
  const [statusTab, setStatusTab] = useState<BookingTabKey>(() =>
    resolveTabFromStatus(initialStatus, searchParams.get('tab'))
  );
  const [locationFilter, setLocationFilter] = useState(
    searchParams.get('locationId') || searchParams.get('location_id') || ''
  );
  const [openActionMenuId, setOpenActionMenuId] = useState<string | null>(null);
  // Fixed coordinates for the portalled dropdown, captured from the trigger button.
  const [actionMenuPos, setActionMenuPos] = useState<{
    left: number;
    top: number;
    bottom: number;
    openUpward: boolean;
  } | null>(null);

  useEffect(() => {
    if (!openActionMenuId) return;
    const closeMenu = (event?: Event) => {
      const target = event?.target;
      // A click on another row's trigger swaps menus instead of closing outright.
      if (target instanceof Element && target.closest('[data-action-menu-trigger]')) {
        return;
      }
      // Fixed coordinates go stale on scroll/resize, so close instead of tracking.
      setOpenActionMenuId(null);
      setActionMenuPos(null);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') closeMenu();
    };
    window.addEventListener('click', closeMenu);
    window.addEventListener('scroll', closeMenu, true);
    window.addEventListener('resize', closeMenu);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('click', closeMenu);
      window.removeEventListener('scroll', closeMenu, true);
      window.removeEventListener('resize', closeMenu);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [openActionMenuId]);

  const [isLoading, setIsLoading] = useState(true);
  const [apiError, setApiError] = useState<string | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);

  // Detail Drawer
  const [selectedBooking, setSelectedBooking] = useState<AdminBooking | null>(null);
  const [chatBooking, setChatBooking] = useState<AdminBooking | null>(null);

  // Intervention / Candidates Modal
  const [interventionBooking, setInterventionBooking] = useState<AdminBooking | null>(null);
  const [isReassign, setIsReassign] = useState(false);
  const [candidates, setCandidates] = useState<CandidateDriver[]>([]);
  const [loadingCandidates, setLoadingCandidates] = useState(false);
  const [assigningCandidateId, setAssigningCandidateId] = useState<string | null>(null);
  const [interventionError, setInterventionError] = useState<string | null>(null);

  // Cancel Confirm
  const [cancellingBooking, setCancellingBooking] = useState<AdminBooking | null>(null);
  const [isCancelling, setIsCancelling] = useState(false);

  // Approval state
  const [approvingBookingId, setApprovingBookingId] = useState<string | null>(null);

  // Reject Nota Dinas state for Admin
  const [rejectingBooking, setRejectingBooking] = useState<AdminBooking | null>(null);
  const [rejectReason, setRejectReason] = useState('');
  const [isRejecting, setIsRejecting] = useState(false);
  const [rejectError, setRejectError] = useState<string | null>(null);

interface HubLocationRef {
  id?: string | null;
  code?: string | null;
  name?: string | null;
}

interface AvailableVehicleOption {
  id: string;
  plateNumber: string;
  brand: string;
  model: string;
  seatingCapacity?: number;
  status?: string;
  homeLocation?: HubLocationRef | null;
  currentOperationalLocation?: HubLocationRef | null;
}

interface FleetDriverOption {
  id: string;
  name?: string;
  phone?: string | null;
  status: string;
  isOnline?: boolean;
  attendanceStatus?: string | null;
  attendanceNotes?: string | null;
  attendanceDate?: string | null;
  licenseNumber?: string | null;
  homeLocationId?: string | null;
  locationId?: string | null;
  user?: {
    name?: string | null;
    phone?: string | null;
    isActive?: boolean;
  } | null;
  homeLocation?: HubLocationRef | null;
  effectiveLocation?: HubLocationRef | null;
  currentVehicle?: AvailableVehicleOption | null;
}

interface UnitAssignDraft {
  bookingId: string;
  bookingNumber: string;
  unitIndex: number;
  status: string;
  vehiclePreferenceId?: string | null;
  driverId: string;
  vehicleId: string;
  driverLocationFilter: string;
  vehicleLocationFilter: string;
}

  // Fleet Drivers & Available Vehicles for Assignment
  const [fleetDrivers, setFleetDrivers] = useState<FleetDriverOption[]>([]);
  const [availableVehicles, setAvailableVehicles] = useState<AvailableVehicleOption[]>([]);
  const [selectedAssignDriverId, setSelectedAssignDriverId] = useState('');
  const [selectedAssignVehicleId, setSelectedAssignVehicleId] = useState('');

  // Instant render (stale-while-revalidate): seed from last-known snapshots on mount
  // so the table fills immediately; background fetches below revalidate.
  useEffect(() => {
    if (status !== 'authenticated') return;
    const timer = setTimeout(() => {
      const cachedBookings = getSnapshot<AdminBooking[]>('admin_bookings');
      if (cachedBookings && cachedBookings.length > 0) setBookings(cachedBookings);
      const cachedLocations = getSnapshot<LocationOption[]>('locations_list');
      if (cachedLocations && cachedLocations.length > 0) setLocations(cachedLocations);
      const cachedDrivers = getSnapshot<FleetDriverOption[]>('driver_list');
      if (cachedDrivers && cachedDrivers.length > 0) setFleetDrivers(cachedDrivers);
      const cachedVehicles = getSnapshot<AvailableVehicleOption[]>('vehicle_list');
      if (cachedVehicles && cachedVehicles.length > 0) setAvailableVehicles(cachedVehicles);
    }, 0);
    return () => clearTimeout(timer);
  }, [status]);
  const [vehicleLocationFilter, setVehicleLocationFilter] = useState('');
  const [driverLocationFilter, setDriverLocationFilter] = useState('');
  const [unitAssignDrafts, setUnitAssignDrafts] = useState<UnitAssignDraft[]>([]);

  // Reject Pending Booking state
  const [rejectingPendingBooking, setRejectingPendingBooking] = useState<AdminBooking | null>(null);
  const [rejectPendingReason, setRejectPendingReason] = useState('');
  const [isRejectingPending, setIsRejectingPending] = useState(false);
  const [rejectPendingError, setRejectPendingError] = useState<string | null>(null);

  // Export Report Excel Modal
  const [isExportModalOpen, setIsExportModalOpen] = useState(false);

  // Fetch locations (5-minute cached client fetch)
  useEffect(() => {
    let active = true;
    void fetchOperationalLocationsCached().then((list) => {
      if (active) setLocations(list);
    });
    return () => {
      active = false;
    };
  }, []);

  const syncUrlParams = useCallback((newParams: Record<string, string>) => {
    const params = new URLSearchParams(searchParams.toString());
    Object.entries(newParams).forEach(([k, v]) => {
      if (v) params.set(k, v);
      else params.delete(k);
    });
    if (params.toString() !== searchParams.toString()) {
      router.replace(`/admin/bookings?${params.toString()}`);
    }
  }, [router, searchParams]);

  const fetchBookings = useCallback(async (targetPage = 1) => {
    setIsLoading(true);
    setApiError(null);
    try {
      const params = new URLSearchParams({
        page: String(targetPage),
        limit: '50',
      });
      if (statusFilter) {
        params.set('status', statusFilter);
      } else if (statusTab !== 'ALL') {
        params.set('statuses', BOOKING_TAB_STATUSES[statusTab]);
      }
      if (locationFilter) params.set('locationId', locationFilter);

      const res = await fetch(`/api/bookings?${params.toString()}`);
      if (res.ok) {
        const json = await safeJson<{
          data?: AdminBooking[];
          summary?: {
            totalAll: number;
            awaitingAdmin: number;
            adminPendingAction: number;
            adminActiveFleet: number;
            completionReady: number;
            completionAwaitingUpload: number;
          };
          pagination?: { total?: number; totalPages?: number };
        }>(res);
        const list: AdminBooking[] = json?.data || [];
        setBookings(list);
        setBookingSummary(json?.summary ?? null);
        setTotalRecords(json?.pagination?.total ?? list.length);
        setTotalPages(json?.pagination?.totalPages ?? 1);
        setPage(targetPage);
        await saveSnapshot('admin_bookings', list);
        window.dispatchEvent(new Event('bookings:changed'));
      } else {
        setApiError(await readErrorMessage(res, t.adminPages.bookings.failedLoad));
      }
    } catch {
      const cached = await getSnapshot<AdminBooking[]>('admin_bookings');
      if (cached?.length) {
        setBookings(cached);
        setTotalRecords(cached.length);
        setTotalPages(1);
        setPage(1);
        setApiError(t.common.offlineFallback);
      } else {
        setApiError(t.adminPages.bookings.networkLoadError);
      }
    } finally {
      setIsLoading(false);
    }
  }, [statusFilter, statusTab, locationFilter, t.adminPages.bookings.failedLoad, t.adminPages.bookings.networkLoadError, t.common.offlineFallback]);

  useEffect(() => {
    const timer = setTimeout(() => {
      void fetchBookings(1);
      syncUrlParams({
        status: statusFilter,
        tab: statusTab !== 'ALL' && !statusFilter ? statusTab : '',
        locationId: locationFilter,
      });
    }, 0);
    return () => clearTimeout(timer);
  }, [fetchBookings, syncUrlParams, statusFilter, statusTab, locationFilter]);

  // Re-sync offline queue when connection returns or another tab signals completion
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const syncAndRefetch = () => {
      processOfflineQueue().then(() => void fetchBookings(page));
    };
    window.addEventListener('offline-sync:complete', syncAndRefetch);
    window.addEventListener('online', syncAndRefetch);
    return () => {
      window.removeEventListener('offline-sync:complete', syncAndRefetch);
      window.removeEventListener('online', syncAndRefetch);
    };
  }, [fetchBookings, page]);

  const applyBookingWaitUpdate = useCallback(
    (payload: { bookingId: string; waitStatus?: string; status?: string }) => {
      setBookings((prev) =>
        prev.map((item) =>
          item.id === payload.bookingId
            ? {
                ...item,
                ...(payload.waitStatus !== undefined ? { waitStatus: payload.waitStatus } : {}),
                ...(payload.status !== undefined ? { status: payload.status } : {}),
              }
            : item
        )
      );
      setSelectedBooking((prev) =>
        prev && prev.id === payload.bookingId
          ? {
              ...prev,
              ...(payload.waitStatus !== undefined ? { waitStatus: payload.waitStatus } : {}),
              ...(payload.status !== undefined ? { status: payload.status } : {}),
            }
          : prev
      );
      setChatBooking((prev) =>
        prev && prev.id === payload.bookingId
          ? {
              ...prev,
              ...(payload.waitStatus !== undefined ? { waitStatus: payload.waitStatus } : {}),
              ...(payload.status !== undefined ? { status: payload.status } : {}),
            }
          : prev
      );
    },
    []
  );

  useEffect(() => {
    if (status !== 'authenticated' || !isSupabaseConfigured) return;
    const channel = supabase
      .channel('fleet-bookings:updates')
      .on('broadcast', { event: 'booking-wait-status' }, (msg) => {
        const payload = msg?.payload as
          | { bookingId?: string; waitStatus?: string; status?: string }
          | undefined;
        if (payload?.bookingId) {
          applyBookingWaitUpdate({
            bookingId: payload.bookingId,
            waitStatus: payload.waitStatus,
            status: payload.status,
          });
        }
      })
      .subscribe();

    return () => {
      supabase.removeChannel(channel);
    };
  }, [status, applyBookingWaitUpdate]);

  const handleOpenChat = (b: AdminBooking) => {
    if (!isAdminChatOpen(b.status)) return;
    setChatBooking(b);
    if (b.unreadChatCount && b.unreadChatCount > 0) {
      setBookings((prev) =>
        prev.map((item) => (item.id === b.id ? { ...item, unreadChatCount: 0 } : item))
      );
    }
  };

  const renderWaitStatusBadge = (waitStatus?: string | null) => {
    if (waitStatus === 'ASKED') {
      return (
        <span className="inline-flex items-center gap-1 rounded border border-amber-200 bg-amber-50 px-1.5 py-0.5 text-[10px] font-semibold text-amber-800">
          <Icon name="clock" className="size-3" />
          <span>{t.adminPages.bookings.waitStatusAsked}</span>
        </span>
      );
    }
    if (waitStatus === 'WILL_WAIT') {
      return (
        <span className="inline-flex items-center gap-1 rounded border border-emerald-200 bg-emerald-50 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-700">
          <Icon name="check" className="size-3" />
          <span>{t.adminPages.bookings.waitStatusWillWait}</span>
        </span>
      );
    }
    if (waitStatus === 'DECLINED') {
      return (
        <span className="inline-flex items-center gap-1 rounded border border-danger-200 bg-danger-50 px-1.5 py-0.5 text-[10px] font-semibold text-danger-700">
          <Icon name="close" className="size-3" />
          <span>{t.adminPages.bookings.waitStatusDeclined}</span>
        </span>
      );
    }
    return null;
  };

  // Open manual assign / candidates modal
  const handleOpenIntervention = async (
    b: AdminBooking,
    reassign = false,
    singleUnitOnly = false
  ) => {
    const matchedBookingLoc =
      locations.find((loc) => loc.id === b.operationalLocation?.id) ??
      locations.find(
        (loc) =>
          b.operationalLocation?.code &&
          loc.code.toLowerCase() === b.operationalLocation.code.toLowerCase()
      );
    const initialHubId = matchedBookingLoc?.id || b.operationalLocation?.id || '';
    const sourceUnits =
      !singleUnitOnly && b.groupUnits && b.groupUnits.length > 1
        ? b.groupUnits
        : [b];
    const draftsInit: UnitAssignDraft[] = sourceUnits.map((u, idx) => ({
      bookingId: u.id,
      bookingNumber: u.bookingNumber,
      unitIndex: u.unitIndex ?? idx + 1,
      status: u.status,
      vehiclePreferenceId: u.vehiclePreferenceId ?? null,
      driverId: u.driver?.id || '',
      vehicleId: u.vehicle?.id || u.vehiclePreferenceId || '',
      driverLocationFilter: initialHubId,
      vehicleLocationFilter: initialHubId,
    }));

    setInterventionBooking(b);
    setIsReassign(reassign);
    setCandidates([]);
    setFleetDrivers([]);
    setAvailableVehicles([]);
    setSelectedAssignDriverId(b.driver?.id || '');
    setSelectedAssignVehicleId(b.vehicle?.id || '');
    setUnitAssignDrafts(draftsInit);
    setInterventionError(null);
    setLoadingCandidates(true);
    setVehicleLocationFilter(initialHubId);
    setDriverLocationFilter(initialHubId);

    let candidatesLoaded = false;
    let driversLoaded = false;
    let vehiclesLoaded = false;

    try {
      const [candRes, driverFallbackRes, vehicleFallbackRes] = await Promise.allSettled([
        fetch(`/api/admin/dispatch/${b.id}/candidates`),
        fetch(`/api/drivers?limit=100`),
        fetch(`/api/vehicles?status=AVAILABLE&limit=100`),
      ]);

      let mergedDrivers: FleetDriverOption[] = [];
      let mergedVehicles: AvailableVehicleOption[] = [];

      if (candRes.status === 'fulfilled' && candRes.value.ok) {
        const json = await candRes.value.json();
        const data = json.data || [];
        setCandidates(data);
        await saveSnapshot('admin_candidates', data);
        candidatesLoaded = true;

        if (Array.isArray(json.availableDrivers)) {
          mergedDrivers = json.availableDrivers;
          driversLoaded = true;
        }
        if (Array.isArray(json.availableVehicles)) {
          mergedVehicles = json.availableVehicles;
          vehiclesLoaded = true;
        }
      }

      if (!driversLoaded && driverFallbackRes.status === 'fulfilled' && driverFallbackRes.value.ok) {
        const json = await driverFallbackRes.value.json();
        mergedDrivers = (json.data || []).filter(
          (d: FleetDriverOption) => d.status !== 'ON_TRIP' && d.user?.isActive !== false
        );
        driversLoaded = true;
      }

      if (!vehiclesLoaded && vehicleFallbackRes.status === 'fulfilled' && vehicleFallbackRes.value.ok) {
        const json = await vehicleFallbackRes.value.json();
        mergedVehicles = json.data || [];
        vehiclesLoaded = true;
      }

      if (driversLoaded) {
        setFleetDrivers(mergedDrivers);
        await saveSnapshot('driver_list', mergedDrivers);
      }
      if (vehiclesLoaded) {
        setAvailableVehicles(mergedVehicles);
        await saveSnapshot('vehicle_list', mergedVehicles);
        const availIds = new Set(mergedVehicles.map((v) => v.id));
        setUnitAssignDrafts((prev) =>
          prev.map((d) => ({
            ...d,
            vehicleId: d.vehicleId && availIds.has(d.vehicleId) ? d.vehicleId : '',
          }))
        );
        if (!b.vehicle?.id && b.vehiclePreferenceId) {
          const preferred = mergedVehicles.find((v) => v.id === b.vehiclePreferenceId);
          if (preferred) {
            setSelectedAssignVehicleId(preferred.id);
          }
        }
      }
    } catch {
      // network failure / offline → fall back to snapshots below
    }

    // Show last-known availability when offline
    if (!candidatesLoaded) {
      const cached = await getSnapshot<CandidateDriver[]>('admin_candidates');
      if (cached?.length) setCandidates(cached);
    }
    if (!driversLoaded) {
      const cached = await getSnapshot<FleetDriverOption[]>('driver_list');
      if (cached?.length) setFleetDrivers(cached);
    }
    if (!vehiclesLoaded) {
      const cached = await getSnapshot<AvailableVehicleOption[]>('vehicle_list');
      if (cached?.length) setAvailableVehicles(cached);
    }

    if (!candidatesLoaded && !driversLoaded && !vehiclesLoaded) {
      setInterventionError(t.common.offlineFallback);
    }

    setLoadingCandidates(false);
  };

  const handleManualAssign = async (driverId: string, vehicleId?: string) => {
    if (!interventionBooking || assigningRef.current) return;
    assigningRef.current = true;
    setAssigningCandidateId(driverId);
    setInterventionError(null);

    const chosenVehicle = vehicleId || selectedAssignVehicleId;
    const bookingId = interventionBooking.id;

    const applyOptimisticAssign = () => {
      const candidate = candidates.find((c) => c.driverId === driverId);
      const fleetDriver = fleetDrivers.find((d) => d.id === driverId);
      const driverName = candidate?.driverName || candidate?.name || fleetDriver?.name || fleetDriver?.user?.name;

      setBookings((prev) =>
        prev.map((bk) =>
          bk.id === bookingId
            ? {
                ...bk,
                status: 'DRIVER_ASSIGNED',
                driver: driverName
                  ? {
                      id: driverId,
                      licenseNumber: candidate?.licenseNumber || fleetDriver?.licenseNumber || '',
                      user: {
                        name: driverName,
                        phone: candidate?.phone || fleetDriver?.user?.phone || '',
                      },
                    }
                  : bk.driver,
              }
            : bk
        )
      );
    };

    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      await enqueueOfflineAction('ADMIN_ASSIGN_BOOKING', {
        endpoint: `/api/admin/bookings/${bookingId}/manual-assign`,
        method: 'POST',
        payload: { driverId, vehicleId: chosenVehicle },
        bookingId,
      });
      applyOptimisticAssign();
      setSuccessMessage(t.adminPages.bookings.offlineSavedQueue);
      setInterventionBooking(null);
      assigningRef.current = false;
      setAssigningCandidateId(null);
      return;
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 25_000);
    const idempotencyKey = createAssignIdempotencyKey(`assign-${bookingId}`);

    try {
      const payload: { driverId: string; vehicleId?: string } = { driverId };
      if (chosenVehicle) {
        payload.vehicleId = chosenVehicle;
      }

      const res = await fetch(`/api/admin/bookings/${bookingId}/manual-assign`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': idempotencyKey,
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });

      if (res.ok) {
        setInterventionBooking(null);
        fetchBookings(page);
      } else {
        setInterventionError(await readErrorMessage(res, t.adminPages.bookings.failedAssign));
      }
    } catch (err) {
      if (isOfflineError(err)) {
        await enqueueOfflineAction('ADMIN_ASSIGN_BOOKING', {
          endpoint: `/api/admin/bookings/${bookingId}/manual-assign`,
          method: 'POST',
          payload: { driverId, vehicleId: chosenVehicle },
          bookingId,
        });
        applyOptimisticAssign();
        setSuccessMessage(t.adminPages.bookings.offlineSavedQueue);
        setInterventionBooking(null);
      } else {
        setInterventionError(
          err instanceof Error && err.name === 'AbortError'
            ? 'Penugasan timeout. Muat ulang data booking sebelum mencoba lagi.'
            : t.adminPages.bookings.failedAssign
        );
      }
    } finally {
      clearTimeout(timeoutId);
      assigningRef.current = false;
      setAssigningCandidateId(null);
    }
  };

  const handleBatchAssign = async (
    assignments: Array<{ bookingId: string; driverId: string; vehicleId: string }>
  ) => {
    if (!interventionBooking || assignments.length === 0 || assigningRef.current) return;
    assigningRef.current = true;
    setAssigningCandidateId('batch');
    setInterventionError(null);

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 25_000);
    const idempotencyKey = createAssignIdempotencyKey(`batch-assign-${interventionBooking.id}`);

    try {
      const res = await fetch(`/api/admin/bookings/${interventionBooking.id}/manual-assign`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': idempotencyKey,
        },
        body: JSON.stringify(
          assignments.length === 1
            ? {
                driverId: assignments[0].driverId,
                vehicleId: assignments[0].vehicleId,
              }
            : { assignments }
        ),
        signal: controller.signal,
      });

      if (res.ok) {
        setInterventionBooking(null);
        if (assignments.length > 1) {
          setSuccessMessage(
            format(t.adminPages.bookings.batchAssignSuccess, {
              count: assignments.length,
              number: interventionBooking.groupCode || interventionBooking.bookingNumber,
            })
          );
        }
        void fetchBookings(page);
      } else {
        setInterventionError(await readErrorMessage(res, t.adminPages.bookings.failedAssign));
      }
    } catch (err) {
      setInterventionError(
        err instanceof Error && err.name === 'AbortError'
          ? 'Penugasan paket timeout. Periksa daftar booking sebelum mengulang.'
          : t.adminPages.bookings.failedAssign
      );
    } finally {
      clearTimeout(timeoutId);
      assigningRef.current = false;
      setAssigningCandidateId(null);
    }
  };

  const handleRejectPendingBooking = async () => {
    if (!rejectingPendingBooking) return;
    if (!rejectPendingReason.trim()) {
      setRejectPendingError(t.adminPages.bookings.rejectPendingRequired);
      return;
    }

    setIsRejectingPending(true);
    setRejectPendingError(null);

    try {
      const pendingUnits =
        rejectingPendingBooking.groupUnits && rejectingPendingBooking.groupUnits.length > 1
          ? rejectingPendingBooking.groupUnits.filter((u) => u.status === 'PENDING')
          : [rejectingPendingBooking];
      const targets = pendingUnits.length > 0 ? pendingUnits : [rejectingPendingBooking];

      for (const unit of targets) {
        const res = await fetch(`/api/bookings/${unit.id}/reject`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ reason: rejectPendingReason.trim() }),
        });
        if (!res.ok) {
          const err = await res.json().catch(() => null);
          setRejectPendingError(err?.error?.message || t.adminPages.bookings.failedRejectOrder);
          return;
        }
      }

      setRejectingPendingBooking(null);
      setRejectPendingReason('');
      fetchBookings(page);
    } catch {
      setRejectPendingError(t.adminPages.bookings.networkRejectOrder);
    } finally {
      setIsRejectingPending(false);
    }
  };

  const handleCancelConfirm = async () => {
    if (!cancellingBooking) return;
    setIsCancelling(true);
    try {
      const cancellableStatuses = new Set([
        'PENDING',
        'APPROVED',
        'SEARCHING_DRIVER',
        'DRIVER_NOTIFIED',
        'DRIVER_ASSIGNED',
        'NO_DRIVER_AVAILABLE',
        'ADMIN_INTERVENTION',
      ]);
      const cancellableUnits =
        cancellingBooking.groupUnits && cancellingBooking.groupUnits.length > 1
          ? cancellingBooking.groupUnits.filter((u) => cancellableStatuses.has(u.status))
          : [cancellingBooking];
      const targets = cancellableUnits.length > 0 ? cancellableUnits : [cancellingBooking];

      for (const unit of targets) {
        const res = await fetch(`/api/bookings/${unit.id}/cancel`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ reason: 'Admin cancelled' }),
        });
        if (!res.ok) {
          const err = await res.json().catch(() => null);
          setApiError(err?.error?.message || t.adminPages.bookings.failedCancel);
          return;
        }
      }

      setCancellingBooking(null);
      fetchBookings(page);
    } catch {
      setApiError(t.adminPages.bookings.networkCancel);
    } finally {
      setIsCancelling(false);
    }
  };

  const handleApproveCompletion = async (bookingId: string, approveGroup = false) => {
    setApprovingBookingId(bookingId);
    setApiError(null);
    try {
      const res = await fetch(`/api/bookings/${bookingId}/approve-completion`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ approveGroup }),
      });
      if (!res.ok) {
        setApiError(await readErrorMessage(res, t.adminPages.bookings.failedApproveCompletion));
        return;
      }
      const json = await safeJson<{ data?: Partial<AdminBooking> & { id: string; groupCode?: string | null; bookingNumber?: string } }>(res);
      const updated = json?.data;
      if (!updated) {
        setApiError(t.adminPages.bookings.failedApproveCompletion);
        return;
      }
      if (approveGroup) {
        void fetchBookings(page);
      } else {
        setBookings((prev) =>
          prev.map((b) => (b.id === updated.id ? { ...b, ...updated } : b))
        );
      }
      if (selectedBooking && selectedBooking.id === updated.id) {
        setSelectedBooking((prev) => (prev ? { ...prev, ...updated } : null));
      }
      setSuccessMessage(
        format(t.adminPages.bookings.approveCompletionSuccess, {
          number: approveGroup ? updated.groupCode || updated.bookingNumber || bookingId : updated.bookingNumber || bookingId,
        })
      );
    } catch {
      setApiError(t.adminPages.bookings.networkApproveCompletion);
    } finally {
      setApprovingBookingId(null);
    }
  };

  const handleRejectCompletion = async () => {
    if (!rejectingBooking) return;
    if (!rejectReason.trim()) {
      setRejectError(t.adminPages.bookings.rejectNotaRequired);
      return;
    }
    setIsRejecting(true);
    setRejectError(null);
    try {
      const res = await fetch(`/api/bookings/${rejectingBooking.id}/reject-completion`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason: rejectReason.trim() }),
      });
      if (!res.ok) {
        setRejectError(await readErrorMessage(res, t.adminPages.bookings.failedRejectNota));
        return;
      }
      const json = await safeJson<{ data?: Partial<AdminBooking> & { id: string } }>(res);
      const updated = json?.data;
      if (!updated) {
        setRejectError(t.adminPages.bookings.failedRejectNota);
        return;
      }
      setBookings((prev) =>
        prev.map((b) => (b.id === updated.id ? { ...b, ...updated } : b))
      );
      if (selectedBooking && selectedBooking.id === updated.id) {
        setSelectedBooking((prev) => (prev ? { ...prev, ...updated } : null));
      }
      setSuccessMessage(
        format(t.adminPages.bookings.rejectNotaSuccess, {
          number: rejectingBooking.bookingNumber,
        })
      );
      setRejectingBooking(null);
      setRejectReason('');
      void fetchBookings(page);
    } catch {
      setRejectError(t.adminPages.bookings.networkRejectNota);
    } finally {
      setIsRejecting(false);
    }
  };

  const displayedBookings = React.useMemo(() => {
    const grouped = new Map<string, AdminBooking[]>();
    const order: string[] = [];
    for (const b of bookings) {
      const key = b.bookingGroupId || b.id;
      const existing = grouped.get(key);
      if (existing) {
        existing.push(b);
      } else {
        grouped.set(key, [b]);
        order.push(key);
      }
    }
    return order.map((key) => {
      const items = grouped.get(key)!;
      const units =
        items[0].groupUnits && items[0].groupUnits.length > 0
          ? items[0].groupUnits
          : [...items].sort((a, b) => (a.unitIndex ?? 1) - (b.unitIndex ?? 1));
      const representative =
        units.find((u) => u.status === 'PENDING' || u.status === 'ADMIN_INTERVENTION') ??
        units.find((u) => u.status === 'PENDING_COMPLETION') ??
        units[0];
      return {
        ...representative,
        groupUnits: units.length > 1 ? units : undefined,
      };
    });
  }, [bookings]);

  const columns: Column<AdminBooking>[] = [
    {
      header: t.adminPages.bookings.colBookingNumber,
      accessorKey: 'bookingNumber',
      className: 'max-w-[152px]',
      cell: (b) => {
        const packageCount = b.groupUnits?.length ?? b.totalUnits ?? 1;
        return (
          <div className="min-w-0">
            <span className="block truncate font-mono text-xs font-semibold tabular-nums text-slate-900">
              {packageCount > 1 ? b.groupCode || b.bookingNumber : b.bookingNumber}
            </span>
            <div className="mt-1 flex flex-wrap items-center gap-1">
              {packageCount > 1 && (
                <span className="rounded border border-brand-200 bg-brand-50 px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-wide text-brand-700">
                  {format(t.adminPages.bookings.packageSummaryBadge, { count: packageCount })}
                </span>
              )}
              <span
                className={`rounded border px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-wide ${
                  b.serviceType === 'STANDBY'
                    ? 'border-warning-200 bg-warning-50 text-warning-700'
                    : 'border-brand-200 bg-brand-50 text-brand-700'
                }`}
              >
                {translateServiceType(locale, b.serviceType, true)}
              </span>
              {b.operationalLocation && (
                <LocationBadge
                  type="home"
                  name={b.operationalLocation.name}
                  code={b.operationalLocation.code}
                />
              )}
            </div>
          </div>
        );
      },
    },
    {
      header: t.adminPages.bookings.colRoute,
      className: 'max-w-[190px]',
      cell: (b) => {
        const userNote = extractUserBookingNotes(b.notes);
        return (
          <div className="max-w-[184px] space-y-1 text-xs">
            <div title={`${b.pickupLocation} -> ${b.destination}`}>
              <div className="truncate font-medium text-slate-900">{b.pickupLocation}</div>
              <div className="flex items-center gap-1 truncate text-[11px] text-slate-500">
                <Icon name="arrow" className="size-3 shrink-0 text-slate-400" />
                <span className="truncate">{b.destination}</span>
              </div>
            </div>
            {userNote && (
              <div
                title={userNote}
                className="flex items-center gap-1 rounded-md border border-amber-200 bg-amber-50/75 px-1.5 py-0.5 text-[10px] text-amber-950"
              >
                <Icon name="alert" className="size-3 shrink-0 text-amber-700" />
                <span className="truncate font-medium">{userNote}</span>
              </div>
            )}
          </div>
        );
      },
    },
    {
      header: t.adminPages.bookings.colBookedAt,
      cell: (b) => {
        const isLastMinute = isLastMinuteBooking(b.createdAt, b.departureAt);
        return (
          <div className="space-y-0.5 text-xs tabular-nums whitespace-nowrap">
            <div className="font-medium text-slate-900">
              {formatJakartaDate(b.createdAt, locale, { includeYear: true })}
            </div>
            <div className="flex items-center gap-1.5 text-slate-500">
              <span>{formatJakartaTime(b.createdAt, locale)}</span>
              {isLastMinute && (
                <span
                  title={t.adminPages.bookings.lastMinuteTooltip}
                  className="inline-flex items-center rounded border border-warning-200 bg-warning-50 px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-wide text-warning-700"
                >
                  {t.adminPages.bookings.lastMinuteBadge}
                </span>
              )}
            </div>
          </div>
        );
      },
    },
    {
      header: t.adminPages.bookings.colDeparture,
      cell: (b) => (
        <div className="space-y-0.5 text-xs tabular-nums whitespace-nowrap">
          <div className="font-medium text-slate-900">
            {formatJakartaDate(b.departureAt, locale, { includeYear: true })}
          </div>
          <div className="text-slate-500">
            {formatJakartaTime(b.departureAt, locale)}
          </div>
        </div>
      ),
    },
    {
      header: t.adminPages.bookings.colEmployee,
      className: 'max-w-[160px]',
      cell: (b) => (
        <div className="max-w-[154px] space-y-0.5 text-xs">
          {b.user?.department ? (
            <>
              <div className="truncate font-semibold text-slate-900" title={b.user.department}>
                {b.user.department}
              </div>
              <div className="truncate text-[11px] text-slate-500" title={b.user.name}>
                {t.adminPages.bookings.viaPicPrefix} {b.user.name}
              </div>
            </>
          ) : (
            <div className="truncate font-medium text-slate-900" title={b.user?.name}>
              {b.user?.name}
            </div>
          )}
          {(b.passengerName || b.passengerPhone) && (
            <div
              className="truncate text-[11px] font-medium text-slate-700"
              title={`${b.passengerName || b.user?.name}${b.passengerPhone ? ` (${b.passengerPhone})` : ''}`}
            >
              {t.adminPages.bookings.actualPassengerLabel}{' '}
              <span className="font-semibold">{b.passengerName || b.user?.name}</span>
              {b.passengerPhone ? ` (${b.passengerPhone})` : ''}
            </div>
          )}
          {!b.passengerName && !b.passengerPhone && (
            <div className="truncate text-[11px] tabular-nums text-slate-500">{b.user?.phone}</div>
          )}
        </div>
      ),
    },
    {
      header: t.adminPages.bookings.colVehicleDriver,
      className: 'max-w-[195px]',
      cell: (b) => {
        const units = b.groupUnits && b.groupUnits.length > 1 ? b.groupUnits : null;
        if (units) {
          return (
            <div className="max-w-[188px] space-y-1 text-xs">
              {units.map((u, idx) => (
                <div key={u.id} className="flex items-center gap-1 truncate">
                  <span className="shrink-0 rounded bg-slate-100 px-1 py-0.5 font-mono text-[10px] font-semibold text-slate-600">
                    {format(t.adminPages.bookings.unitShortLabel, { index: u.unitIndex ?? idx + 1 })}
                  </span>
                  {u.vehicle ? (
                    <span className="shrink-0 font-mono font-semibold tabular-nums text-slate-800">
                      {u.vehicle.plateNumber}
                    </span>
                  ) : (
                    <span className="shrink-0 italic text-slate-400">{t.adminPages.bookings.noVehicle}</span>
                  )}
                  <span className="shrink-0 text-slate-400">·</span>
                  {u.driver ? (
                    <span className="min-w-0 truncate text-[11px] font-medium text-slate-700" title={u.driver.user.name}>
                      {u.driver.user.name}
                    </span>
                  ) : (
                    <span className="truncate text-[11px] italic text-slate-400">{t.adminPages.bookings.noDriver}</span>
                  )}
                </div>
              ))}
            </div>
          );
        }
        return (
          <div className="max-w-[188px] space-y-1 text-xs">
            {b.vehicle ? (
              <div>
                <div className="flex items-center gap-1 font-mono font-semibold tabular-nums text-slate-800">
                  <span className="truncate">{b.vehicle.plateNumber}</span>
                </div>
                <div className="mt-0.5 flex flex-wrap items-center gap-1">
                  {b.vehicle.homeLocation && (
                    <LocationBadge
                      type="home"
                      name={b.vehicle.homeLocation.name}
                      code={b.vehicle.homeLocation.code}
                    />
                  )}
                  {(b.vehicle.currentOperationalLocation || b.vehicle.currentLocation) && (
                    <LocationBadge
                      type="current"
                      name={(b.vehicle.currentOperationalLocation || b.vehicle.currentLocation)?.name}
                      code={(b.vehicle.currentOperationalLocation || b.vehicle.currentLocation)?.code}
                    />
                  )}
                </div>
              </div>
            ) : (
              <span className="italic text-slate-400">{t.adminPages.bookings.noVehicle}</span>
            )}
            {b.driver ? (
              <div className="truncate text-[11px] text-slate-600" title={b.driver.user.name}>
                {format(t.adminPages.bookings.driverPrefix, { name: b.driver.user.name })}
              </div>
            ) : (
              <div className="text-[11px] italic text-slate-400">{t.adminPages.bookings.noDriver}</div>
            )}
          </div>
        );
      },
    },
    {
      header: t.adminPages.bookings.colStatus,
      cell: (b) => (
        <div className="space-y-1">
          <StatusBadge status={b.status} hasNotaDinas={Boolean(b.notaDinasUrl)} />
          {renderWaitStatusBadge(b.waitStatus)}
          {b.status === 'PENDING_COMPLETION' && b.rejectedReason && (
            <div className="inline-flex items-center gap-1 rounded border border-danger-200 bg-danger-50 px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-wide text-danger-700">
              {t.adminPages.bookings.notaRejectedTag}
            </div>
          )}
          {b.etaSeconds !== undefined && b.etaSeconds !== null && (
            <div className="text-[10px] tabular-nums text-slate-500">
              {t.adminPages.bookings.etaPrefix} {formatEta(b.etaSeconds, b.etaEstimated, locale)}
            </div>
          )}
        </div>
      ),
    },
    {
      header: t.adminPages.bookings.colActions,
      className: 'text-right',
      headerClassName:
        'sticky right-0 z-20 bg-slate-50 dark:bg-slate-900 shadow-[-8px_0_12px_-8px_rgba(15,23,42,0.14)]',
      cellClassName: (b) =>
        `sticky right-0 bg-white group-hover:bg-slate-50 dark:bg-slate-900 dark:group-hover:bg-slate-800 shadow-[-8px_0_12px_-8px_rgba(15,23,42,0.14)] ${
          openActionMenuId === b.id ? 'z-30' : 'z-10'
        }`,
      cell: (b) => {
        const packageUnits = b.groupUnits && b.groupUnits.length > 1 ? b.groupUnits : [b];
        const needsAssign = packageUnits.some((u) =>
          ['PENDING', 'ADMIN_INTERVENTION', 'NO_DRIVER_AVAILABLE'].includes(u.status)
        );
        const allAssigned = packageUnits.every((u) => u.status === 'DRIVER_ASSIGNED');
        const hasPending = packageUnits.some((u) => u.status === 'PENDING');
        const canCancel = packageUnits.some((u) =>
          [
            'PENDING',
            'APPROVED',
            'SEARCHING_DRIVER',
            'DRIVER_NOTIFIED',
            'DRIVER_ASSIGNED',
            'NO_DRIVER_AVAILABLE',
            'ADMIN_INTERVENTION',
          ].includes(u.status)
        );
        const readyGroupCount =
          b.groupUnits?.filter(
            (u) => u.status === 'PENDING_COMPLETION' && Boolean(u.notaDinasUrl) && !u.rejectedReason
          ).length ?? 0;
        const canApproveCompletion =
          b.status === 'PENDING_COMPLETION' && Boolean(b.notaDinasUrl) && !b.rejectedReason;
        const isMenuOpen = openActionMenuId === b.id;
        const unreadCount = b.unreadChatCount ?? 0;

        // Determine the single clearest primary CTA for this booking row
        let primaryAction: React.ReactNode;
        let primaryKind: 'assign' | 'approve' | 'reassign' | 'details' = 'details';

        if (needsAssign) {
          primaryKind = 'assign';
          primaryAction = (
            <button
              type="button"
              onClick={() => handleOpenIntervention(b)}
              className="inline-flex h-8 cursor-pointer items-center justify-center rounded-lg bg-[#991B1B] px-3 text-xs font-semibold text-white transition-colors hover:bg-brand-800 whitespace-nowrap"
            >
              {t.adminPages.bookings.assignDriverBtn}
            </button>
          );
        } else if (canApproveCompletion) {
          primaryKind = 'approve';
          primaryAction = (
            <button
              type="button"
              onClick={() => handleApproveCompletion(b.id, readyGroupCount > 1)}
              disabled={approvingBookingId === b.id}
              className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg bg-[#991B1B] px-3 text-xs font-semibold text-white transition-colors hover:bg-brand-800 disabled:opacity-50 whitespace-nowrap"
            >
              {approvingBookingId === b.id && <Spinner size="sm" className="text-white" />}
              <span>
                {readyGroupCount > 1
                  ? format(t.adminPages.bookings.approveAllGroupBtn, { count: readyGroupCount })
                  : t.adminPages.bookings.approveDoneBtn}
              </span>
            </button>
          );
        } else if (allAssigned) {
          primaryKind = 'reassign';
          primaryAction = (
            <button
              type="button"
              onClick={() => handleOpenIntervention(b, true)}
              className="inline-flex h-8 cursor-pointer items-center justify-center rounded-lg border border-brand-200 bg-white px-3 text-xs font-semibold text-brand-700 transition-colors hover:bg-brand-50 whitespace-nowrap"
            >
              {t.adminPages.bookings.reassignBtn}
            </button>
          );
        } else {
          primaryKind = 'details';
          primaryAction = (
            <button
              type="button"
              onClick={() => setSelectedBooking(b)}
              className="inline-flex h-8 cursor-pointer items-center justify-center rounded-lg border border-slate-200 bg-white px-3 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-50 whitespace-nowrap"
            >
              {t.adminPages.bookings.detailsBtn}
            </button>
          );
        }

        return (
          <div
            className="relative flex flex-wrap items-center justify-start gap-1.5 md:inline-flex md:flex-nowrap md:justify-end md:whitespace-nowrap"
            onClick={(e) => e.stopPropagation()}
          >
            {primaryAction}

            {/* Chat Icon Trigger with unread indicator */}
            {isAdminChatOpen(b.status) && (
              <button
                type="button"
                onClick={() => handleOpenChat(b)}
                title={t.adminPages.bookings.chatPicBtn}
                aria-label={t.adminPages.bookings.chatPicBtn}
                className="relative inline-flex size-8 cursor-pointer items-center justify-center rounded-lg border border-slate-200 bg-white text-slate-600 transition-colors hover:border-brand-300 hover:bg-brand-50/40 hover:text-brand-700"
              >
                <Icon name="message" className="size-4" />
                {unreadCount > 0 && (
                  <span className="absolute -top-1.5 -right-1.5 inline-flex min-w-4 items-center justify-center rounded-full bg-[#991B1B] px-1 py-0.5 text-[9px] font-bold leading-none text-white tabular-nums">
                    {unreadCount}
                  </span>
                )}
              </button>
            )}

            {/* Secondary Actions Dropdown (portalled to body so no table overflow clips it) */}
            <div className="relative">
              <button
                type="button"
                aria-haspopup="menu"
                aria-expanded={isMenuOpen}
                aria-label={t.adminPages.bookings.moreActionsAria}
                data-action-menu-trigger
                onClick={(e) => {
                  e.stopPropagation();
                  if (isMenuOpen) {
                    setOpenActionMenuId(null);
                    setActionMenuPos(null);
                    return;
                  }
                  const rect = e.currentTarget.getBoundingClientRect();
                  const gap = 6;
                  const menuWidth = 192; // w-48
                  const menuHeightEstimate = 248; // tallest menu (5 items)
                  const spaceBelow = window.innerHeight - rect.bottom - gap;
                  const spaceAbove = rect.top - gap;
                  // Upward when the viewport bottom is short; near-bottom rows are a
                  // secondary hint so the menu never opens over the list edge.
                  const rowIdx = displayedBookings.findIndex((row) => row.id === b.id);
                  const nearBottom = rowIdx >= Math.max(1, displayedBookings.length - 2);
                  let openUpward = spaceBelow < menuHeightEstimate;
                  if (!openUpward && nearBottom && spaceBelow < window.innerHeight / 2) {
                    openUpward = true;
                  }
                  if (openUpward && spaceAbove < menuHeightEstimate && spaceAbove < spaceBelow) {
                    openUpward = false;
                  }
                  const left = Math.min(
                    Math.max(8, rect.right - menuWidth),
                    Math.max(8, window.innerWidth - menuWidth - 8)
                  );
                  setActionMenuPos({
                    left,
                    top: rect.bottom + gap,
                    bottom: window.innerHeight - rect.top + gap,
                    openUpward,
                  });
                  setOpenActionMenuId(b.id);
                }}
                className={`inline-flex size-8 cursor-pointer items-center justify-center rounded-lg border transition-colors ${
                  isMenuOpen
                    ? 'border-slate-300 bg-slate-100 text-slate-900'
                    : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50 hover:text-slate-900'
                }`}
              >
                <Icon name="more" className="size-4" />
              </button>

              {isMenuOpen && actionMenuPos && typeof document !== 'undefined' &&
                createPortal(
                <div
                  role="menu"
                  onClick={(e) => e.stopPropagation()}
                  style={{
                    position: 'fixed',
                    left: actionMenuPos.left,
                    ...(actionMenuPos.openUpward
                      ? { bottom: actionMenuPos.bottom }
                      : { top: actionMenuPos.top }),
                  }}
                  className="z-[60] w-48 rounded-xl border border-slate-200 bg-white py-1 text-left shadow-lg ring-1 ring-slate-950/5 dark:border-slate-700 dark:bg-slate-900"
                >
                  {primaryKind !== 'details' && (
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setOpenActionMenuId(null);
                        setSelectedBooking(b);
                      }}
                      className="flex w-full cursor-pointer items-center gap-2 px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50"
                    >
                      <Icon name="info" className="size-3.5 text-slate-400" />
                      <span>{t.adminPages.bookings.detailsBtn}</span>
                    </button>
                  )}

                  {primaryKind === 'approve' && readyGroupCount > 1 && (
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setOpenActionMenuId(null);
                        void handleApproveCompletion(b.id, false);
                      }}
                      className="flex w-full cursor-pointer items-center gap-2 px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50"
                    >
                      <Icon name="check" className="size-3.5 text-slate-400" />
                      <span>{t.adminPages.bookings.approveDoneBtn}</span>
                    </button>
                  )}

                  {b.status === 'PENDING_COMPLETION' && b.notaDinasUrl && !b.rejectedReason && (
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setOpenActionMenuId(null);
                        setRejectingBooking(b);
                        setRejectReason('');
                        setRejectError(null);
                      }}
                      className="flex w-full cursor-pointer items-center gap-2 px-3 py-2 text-xs font-medium text-danger-700 hover:bg-danger-50"
                    >
                      <Icon name="close" className="size-3.5" />
                      <span>{t.adminPages.bookings.rejectNotaBtn}</span>
                    </button>
                  )}

                  {b.status === 'PENDING_COMPLETION' && b.rejectedReason && (
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setOpenActionMenuId(null);
                        setRejectingBooking(b);
                        setRejectReason(b.rejectedReason || '');
                        setRejectError(null);
                      }}
                      className="flex w-full cursor-pointer items-center gap-2 px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50"
                    >
                      <Icon name="alert" className="size-3.5 text-slate-400" />
                      <span>{t.adminPages.bookings.editReasonBtn}</span>
                    </button>
                  )}

                  {hasPending && (
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setOpenActionMenuId(null);
                        setRejectingPendingBooking(b);
                        setRejectPendingReason('');
                        setRejectPendingError(null);
                      }}
                      className="flex w-full cursor-pointer items-center gap-2 px-3 py-2 text-xs font-medium text-danger-700 hover:bg-danger-50"
                    >
                      <Icon name="close" className="size-3.5" />
                      <span>{t.adminPages.bookings.rejectBtn}</span>
                    </button>
                  )}

                  {canCancel && (
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setOpenActionMenuId(null);
                        setCancellingBooking(b);
                      }}
                      className="flex w-full cursor-pointer items-center gap-2 px-3 py-2 text-xs font-medium text-danger-700 hover:bg-danger-50"
                    >
                      <Icon name="close" className="size-3.5" />
                      <span>{t.adminPages.bookings.cancelBtn}</span>
                    </button>
                  )}
                </div>,
                document.body
              )}
            </div>
          </div>
        );
      },
    },
  ];

  const pendingCount =
    bookingSummary?.adminPendingAction ??
    bookings.filter((b) => b.status === 'PENDING' || b.status === 'ADMIN_INTERVENTION').length;
  const awaitingAdminApprovalCount =
    bookingSummary?.awaitingAdmin ?? bookings.filter((b) => b.status === 'PENDING').length;
  const activeCount =
    bookingSummary?.adminActiveFleet ??
    bookings.filter((b) =>
      ['SEARCHING_DRIVER', 'DRIVER_NOTIFIED', 'DRIVER_ASSIGNED', 'DRIVER_EN_ROUTE', 'ARRIVED', 'IN_PROGRESS'].includes(b.status)
    ).length;
  // Verification-ready mirrors the nav action-required query (PENDING_COMPLETION
  // + notaDinasUrl + no rejection). The sub-count is not-yet-uploaded only, so
  // neither number can inflate the admin's actionable queue.
  const completionReadyCount =
    bookingSummary?.completionReady ??
    bookings.filter(
      (b) => b.status === 'PENDING_COMPLETION' && Boolean(b.notaDinasUrl) && !b.rejectedReason
    ).length;
  const completionAwaitingUploadCount =
    bookingSummary?.completionAwaitingUpload ??
    bookings.filter(
      (b) => b.status === 'PENDING_COMPLETION' && !b.notaDinasUrl
    ).length;

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="mb-7 flex flex-col gap-6 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-slate-900">{t.adminPages.bookings.heading}</h1>
          <p className="mt-1 text-xs leading-relaxed text-slate-500">
            {t.adminPages.bookings.description}
          </p>
        </div>
        <button
          type="button"
          onClick={() => setIsExportModalOpen(true)}
          className="inline-flex min-h-11 cursor-pointer items-center gap-1.5 self-start rounded-lg bg-brand-600 px-3.5 text-xs font-semibold text-white transition-colors hover:bg-brand-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-700 sm:self-auto"
        >
          <Icon name="download" className="size-4" />
          <span>{t.adminPages.bookings.exportExcelBtn}</span>
        </button>
      </div>

      {/* Summary strip */}
      <div className="grid grid-cols-1 gap-3 min-[360px]:grid-cols-2 lg:grid-cols-4">
        <div className="rounded-xl border border-slate-200 bg-white p-4">
          <p className="text-[10px] font-medium uppercase tracking-wider text-slate-500">{t.adminPages.bookings.statTotal}</p>
          <p className="mt-1 text-xl font-semibold tabular-nums text-slate-900">{totalRecords}</p>
        </div>
        <div className="rounded-xl border border-slate-200 bg-white p-4">
          <p className="text-[10px] font-medium uppercase tracking-wider text-slate-500">{t.adminPages.bookings.statNeedAction}</p>
          <p className="mt-1 text-xl font-semibold tabular-nums text-warning-600">{pendingCount}</p>
          {awaitingAdminApprovalCount > 0 && (
            <p className="mt-1 text-[10px] font-medium tabular-nums leading-relaxed text-slate-400">
              {format(t.adminPages.bookings.awaitingAdminSub, { count: awaitingAdminApprovalCount })}
            </p>
          )}
        </div>
        <div className="rounded-xl border border-slate-200 bg-white p-4">
          <p className="text-[10px] font-medium uppercase tracking-wider text-slate-500">{t.adminPages.bookings.statActiveFleet}</p>
          <p className="mt-1 text-xl font-semibold tabular-nums text-brand-600">{activeCount}</p>
        </div>
        <div className="rounded-xl border border-slate-200 bg-white p-4">
          <p className="text-[10px] font-medium uppercase tracking-wider text-slate-500">{t.adminPages.bookings.statReadyVerify}</p>
          <p className="mt-1 text-xl font-semibold tabular-nums text-slate-900">{completionReadyCount}</p>
          {completionAwaitingUploadCount > 0 && (
            <p className="mt-1 text-[10px] font-medium tabular-nums leading-relaxed text-slate-400">
              {format(t.adminPages.bookings.statWaitingUpload, {
                count: completionAwaitingUploadCount,
              })}
            </p>
          )}
        </div>
      </div>

      {apiError && <ErrorBanner message={apiError} onDismiss={() => setApiError(null)} />}
      {successMessage && (
        <div className="flex items-center justify-between gap-3 rounded-xl border border-success-200 bg-success-50 p-3.5 text-xs text-success-700 animate-in fade-in duration-150">
          <div className="flex items-center gap-2">
            <span className="flex size-5 items-center justify-center rounded-full bg-success-600 text-white">
              <Icon name="check" className="size-3" />
            </span>
            <span className="font-medium leading-relaxed">{successMessage}</span>
          </div>
          <button
            type="button"
            onClick={() => setSuccessMessage(null)}
            className="cursor-pointer rounded p-1 text-success-700 transition-colors hover:bg-success-100"
            aria-label={t.adminPages.bookings.dismissToastAria}
          >
            <Icon name="close" className="size-4" />
          </button>
        </div>
      )}

      {/* Unified Compact Filter Bar */}
      <div className="flex flex-col gap-3 rounded-xl border border-slate-200 bg-white px-3 py-2.5 sm:px-3.5 xl:flex-row xl:items-center xl:justify-between">
        <div
          role="tablist"
          aria-label={t.adminPages.bookings.statusFilterLabel}
          className="flex w-full items-center gap-1 overflow-x-auto rounded-lg bg-slate-100 p-1 sm:inline-flex sm:w-auto sm:flex-wrap"
        >
          {(
            [
              { key: 'ALL', label: t.adminPages.bookings.pillAll, nextStatus: '' },
              { key: 'APPROVAL', label: t.adminPages.bookings.tabAwaitingApproval, nextStatus: '' },
              { key: 'ACTIVE', label: t.adminPages.bookings.tabActive, nextStatus: '' },
              { key: 'NOTA', label: t.adminPages.bookings.tabAwaitingNota, nextStatus: 'PENDING_COMPLETION' },
              { key: 'HISTORY', label: t.adminPages.bookings.tabHistory, nextStatus: '' },
            ] as const
          ).map((tab) => {
            const isActive = statusTab === tab.key && (!statusFilter || tab.key === 'NOTA');
            return (
              <button
                key={tab.key}
                type="button"
                role="tab"
                aria-selected={isActive}
                onClick={() => {
                  setStatusTab(tab.key);
                  setStatusFilter(tab.nextStatus);
                }}
                className={`h-7 shrink-0 cursor-pointer rounded-md px-2.5 text-xs whitespace-nowrap transition-colors ${
                  isActive
                    ? 'bg-[#991B1B] font-semibold text-white shadow-xs'
                    : 'font-medium text-slate-600 hover:bg-white/70 hover:text-slate-900'
                }`}
              >
                {tab.label}
              </button>
            );
          })}
        </div>

        <div className="flex w-full min-w-0 flex-wrap items-center gap-2.5 xl:w-auto">
          {/* Operational Hub filter */}
          <div className="flex w-full min-w-0 items-center gap-1.5 sm:w-auto">
            <span className="shrink-0 text-[10px] font-semibold uppercase tracking-wider text-slate-500">
              {t.adminPages.bookings.hubFilterLabel}
            </span>
            <select
              value={locationFilter}
              onChange={(e) => setLocationFilter(e.target.value)}
              className="h-9 w-full min-w-0 max-w-full cursor-pointer rounded-lg border border-slate-300 bg-white px-2.5 !py-1 text-xs font-medium text-slate-800 transition-colors focus:border-brand-500 focus:outline-none focus:ring-3 focus:ring-brand-500/15 sm:w-auto"
            >
              <option value="">{t.adminPages.bookings.allHubsOption}</option>
              {locations.map((loc) => (
                <option key={loc.id} value={loc.id}>
                  {loc.name} ({loc.code})
                </option>
              ))}
            </select>
          </div>

          {/* Status dropdown */}
          <div className="flex w-full min-w-0 items-center gap-1.5 sm:w-auto">
            <span className="shrink-0 text-[10px] font-semibold uppercase tracking-wider text-slate-500">
              {t.adminPages.bookings.statusFilterLabel}
            </span>
            <select
              value={statusFilter}
              onChange={(e) => {
                const nextStatus = e.target.value;
                setStatusFilter(nextStatus);
                setStatusTab(resolveTabFromStatus(nextStatus, null));
              }}
              className="h-9 w-full min-w-0 max-w-full cursor-pointer rounded-lg border border-slate-300 bg-white px-2.5 !py-1 text-xs font-medium text-slate-800 transition-colors focus:border-brand-500 focus:outline-none focus:ring-3 focus:ring-brand-500/15 sm:w-auto"
            >
              <option value="">{t.adminPages.bookings.allStatusesOption}</option>
              <option value="PENDING">{translateStatus(locale, 'PENDING')}</option>
              <option value="SEARCHING_DRIVER">{translateStatus(locale, 'SEARCHING_DRIVER')}</option>
              <option value="DRIVER_NOTIFIED">{translateStatus(locale, 'DRIVER_NOTIFIED')}</option>
              <option value="DRIVER_ASSIGNED">{translateStatus(locale, 'DRIVER_ASSIGNED')}</option>
              <option value="DRIVER_EN_ROUTE">{translateStatus(locale, 'DRIVER_EN_ROUTE')}</option>
              <option value="ARRIVED">{translateStatus(locale, 'ARRIVED')}</option>
              <option value="IN_PROGRESS">{translateStatus(locale, 'IN_PROGRESS')}</option>
              <option value="PENDING_COMPLETION">{translateStatus(locale, 'PENDING_COMPLETION')}</option>
              <option value="COMPLETED">{translateStatus(locale, 'COMPLETED')}</option>
              <option value="NO_DRIVER_AVAILABLE">{translateStatus(locale, 'NO_DRIVER_AVAILABLE')}</option>
              <option value="ADMIN_INTERVENTION">{translateStatus(locale, 'ADMIN_INTERVENTION')}</option>
              <option value="CANCELLED">{translateStatus(locale, 'CANCELLED')}</option>
            </select>
          </div>
        </div>
      </div>

      {/* Table */}
      <DataTable
        columns={columns}
        data={displayedBookings}
        isLoading={isLoading}
        onRowClick={(b) => setSelectedBooking(b)}
        hideRowActionArrow
        compact
        emptyMessage={t.adminPages.bookings.emptyMessage}
      />

      {/* Pagination */}
      <Pagination
        page={page}
        totalPages={totalPages}
        totalRecords={totalRecords}
        onPageChange={(p) => fetchBookings(p)}
      />

      {/* Booking Details Drawer */}
      <Drawer
        isOpen={Boolean(selectedBooking)}
        onClose={() => setSelectedBooking(null)}
        title={selectedBooking ? format(t.adminPages.bookings.drawerTitle, { number: selectedBooking.bookingNumber }) : t.adminPages.bookings.drawerFallbackTitle}
        description={
          selectedBooking
            ? format(t.adminPages.bookings.drawerRequestedBy, {
                user: selectedBooking.user?.name,
                email: selectedBooking.user?.email,
              })
            : ''
        }
        footer={
          selectedBooking && (
            <div className="flex w-full flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="flex flex-wrap items-center gap-2">
                {selectedBooking.status === 'PENDING_COMPLETION' && (
                  selectedBooking.rejectedReason ? (
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="rounded-lg border border-danger-200 bg-danger-50 px-3 py-1.5 text-xs font-medium text-danger-700">
                        {t.adminPages.bookings.notaRejectedRevisionTag}
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          setRejectingBooking(selectedBooking);
                          setRejectReason(selectedBooking.rejectedReason || '');
                          setRejectError(null);
                        }}
                        className="min-h-9 cursor-pointer rounded-lg border border-slate-200 bg-white px-2.5 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50"
                      >
                        {t.adminPages.bookings.editReasonBtn}
                      </button>
                    </div>
                  ) : selectedBooking.notaDinasUrl ? (
                    <>
                      <button
                        type="button"
                        disabled={approvingBookingId === selectedBooking.id}
                        onClick={() => handleApproveCompletion(selectedBooking.id)}
                        className="inline-flex min-h-9 cursor-pointer items-center gap-1.5 rounded-lg bg-brand-600 px-3.5 text-xs font-semibold text-white transition-colors hover:bg-brand-700 disabled:opacity-50"
                      >
                        {approvingBookingId === selectedBooking.id ? (
                          <Spinner size="sm" className="text-white" />
                        ) : (
                          <Icon name="check" className="size-3.5" />
                        )}
                        <span>{t.adminPages.bookings.approveCompleteBtn}</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setRejectingBooking(selectedBooking);
                          setRejectReason('');
                          setRejectError(null);
                        }}
                        className="inline-flex min-h-9 cursor-pointer items-center gap-1.5 rounded-lg bg-danger-600 px-3.5 text-xs font-semibold text-white transition-colors hover:bg-danger-700"
                      >
                        <Icon name="close" className="size-3.5" />
                        <span>{t.adminPages.bookings.rejectNotaBtn}</span>
                      </button>
                    </>
                  ) : (
                    <div className="flex items-center gap-2">
                      <span className="rounded-lg border border-warning-200 bg-warning-50 px-3 py-1.5 text-xs font-medium text-warning-700">
                        {t.adminPages.bookings.notaNotUploadedTag}
                      </span>
                    </div>
                  )
                )}
                {(selectedBooking.status === 'ADMIN_INTERVENTION' ||
                  selectedBooking.status === 'PENDING') && (
                  <>
                    <button
                      type="button"
                      onClick={() => {
                        const b = selectedBooking;
                        setSelectedBooking(null);
                        handleOpenIntervention(b);
                      }}
                      className="min-h-9 cursor-pointer rounded-lg bg-brand-600 px-3.5 text-xs font-semibold text-white transition-colors hover:bg-brand-700"
                    >
                      {t.adminPages.bookings.assignDriverBtn}
                    </button>
                    {selectedBooking.status === 'PENDING' && (
                      <button
                        type="button"
                        onClick={() => {
                          const b = selectedBooking;
                          setSelectedBooking(null);
                          setRejectingPendingBooking(b);
                          setRejectPendingReason('');
                          setRejectPendingError(null);
                        }}
                        className="min-h-9 cursor-pointer rounded-lg border border-danger-200 bg-white px-3.5 text-xs font-semibold text-danger-700 transition-colors hover:bg-danger-50"
                      >
                        {t.adminPages.bookings.rejectOrderBtn}
                      </button>
                    )}
                  </>
                )}
                {isAdminChatOpen(selectedBooking.status) && (
                  <button
                    type="button"
                    onClick={() => handleOpenChat(selectedBooking)}
                    className="inline-flex min-h-9 cursor-pointer items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 text-xs font-semibold text-slate-700 transition-colors hover:border-brand-300 hover:bg-brand-50/40 hover:text-brand-700"
                  >
                    <Icon name="message" className="size-3.5" />
                    <span>{t.adminPages.bookings.chatPicBtn}</span>
                    {(selectedBooking.unreadChatCount ?? 0) > 0 && (
                      <span className="inline-flex min-w-4 items-center justify-center rounded-full bg-brand-600 px-1 py-0.5 text-[10px] font-bold leading-none text-white tabular-nums">
                        {selectedBooking.unreadChatCount}
                      </span>
                    )}
                  </button>
                )}
              </div>
              {[
                'PENDING',
                'APPROVED',
                'SEARCHING_DRIVER',
                'DRIVER_NOTIFIED',
                'DRIVER_ASSIGNED',
                'NO_DRIVER_AVAILABLE',
                'ADMIN_INTERVENTION',
              ].includes(selectedBooking.status) && (
                <button
                  type="button"
                  onClick={() => {
                    const b = selectedBooking;
                    setSelectedBooking(null);
                    setCancellingBooking(b);
                  }}
                  className="min-h-9 cursor-pointer rounded-lg border border-transparent px-3.5 text-xs font-medium text-danger-700 transition-colors hover:bg-danger-50"
                >
                  {t.adminPages.bookings.cancelBookingBtn}
                </button>
              )}
            </div>
          )
        }
      >
        {selectedBooking && (
          <div className="space-y-4 text-sm">
            <DispatchProgress
              status={selectedBooking.status}
              etaSeconds={selectedBooking.etaSeconds}
              etaEstimated={selectedBooking.etaEstimated}
              hasNotaDinas={Boolean(selectedBooking.notaDinasUrl)}
            />

            {selectedBooking.waitStatus && selectedBooking.waitStatus !== 'NONE' && (
              <div className="flex items-center justify-between gap-2 rounded-xl border border-slate-200 bg-slate-50 px-3 py-2">
                {renderWaitStatusBadge(selectedBooking.waitStatus)}
                {isAdminChatOpen(selectedBooking.status) && (
                  <button
                    type="button"
                    onClick={() => handleOpenChat(selectedBooking)}
                    className="cursor-pointer text-xs font-semibold text-brand-700 hover:underline"
                  >
                    {t.adminPages.bookings.chatPicBtn}
                  </button>
                )}
              </div>
            )}

            {/* Service Type & Operational Hub */}
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-200 bg-slate-50 p-3 text-xs">
              <div>
                <span className="block text-[10px] font-medium uppercase tracking-wider text-slate-500">{t.adminPages.bookings.serviceTypeLabel}</span>
                <span
                  className={`mt-1 inline-block rounded border px-2 py-0.5 text-[11px] font-semibold ${
                    selectedBooking.serviceType === 'STANDBY'
                      ? 'border-warning-200 bg-warning-50 text-warning-700'
                      : 'border-brand-200 bg-brand-50 text-brand-700'
                  }`}
                >
                  {selectedBooking.serviceType === 'STANDBY'
                    ? t.adminPages.bookings.standbyFullLabel
                    : t.adminPages.bookings.dropOffFullLabel}
                </span>
              </div>
              {selectedBooking.operationalLocation && (
                <div className="text-right">
                  <span className="block text-[10px] font-medium uppercase tracking-wider text-slate-500">{t.adminPages.bookings.hubOperationalLabel}</span>
                  <LocationBadge
                    type="home"
                    name={selectedBooking.operationalLocation.name}
                    code={selectedBooking.operationalLocation.code}
                  />
                </div>
              )}
            </div>

            {/* Nota Dinas Verification Section */}
            <div className="space-y-2 rounded-xl border border-slate-200 bg-white p-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-slate-700">
                  <Icon name="bookings" className="size-4 text-brand-600" />
                  <span>{t.adminPages.bookings.verifyNotaTitle}</span>
                </span>
                <span
                  className={`rounded border px-2 py-0.5 text-[10px] font-medium ${
                    selectedBooking.rejectedReason
                      ? 'border-danger-200 bg-danger-50 text-danger-700'
                      : selectedBooking.notaDinasUrl
                      ? selectedBooking.status === 'PENDING_COMPLETION'
                        ? 'border-sky-200 bg-sky-50 text-sky-700 dark:border-sky-500/20 dark:bg-sky-500/10 dark:text-sky-400'
                        : 'border-success-200 bg-success-50 text-success-700'
                      : 'border-warning-200 bg-warning-50 text-warning-700'
                  }`}
                >
                  {selectedBooking.rejectedReason
                    ? t.adminPages.bookings.notaStatusRejected
                    : selectedBooking.notaDinasUrl
                    ? selectedBooking.status === 'PENDING_COMPLETION'
                      ? t.adminPages.bookings.notaStatusPendingVerify
                      : t.adminPages.bookings.notaStatusAttached
                    : t.adminPages.bookings.notaStatusMissing}
                </span>
              </div>

              {selectedBooking.rejectedReason && (
                <div className="space-y-1 rounded-lg border border-danger-200 bg-danger-50 p-2.5 text-xs">
                  <div className="flex items-center gap-1.5 font-semibold text-danger-700">
                    <Icon name="close" className="size-3.5 text-danger-600" />
                    <span>{t.adminPages.bookings.notaRejectedAdminHeading}</span>
                  </div>
                  <p className="text-[11px] leading-relaxed text-danger-700">
                    <span className="font-semibold">{t.adminPages.bookings.reasonPrefix}</span> {selectedBooking.rejectedReason}
                  </p>
                  <p className="text-[10px] italic text-slate-500">
                    {t.adminPages.bookings.waitingRevisionNote}
                  </p>
                </div>
              )}

              {selectedBooking.notaDinasUrl ? (
                <div className="space-y-1.5 pt-1 text-xs">
                  <p className="truncate text-[11px] text-slate-600">
                    {t.adminPages.bookings.filePrefix} <span className="font-medium text-slate-900">{selectedBooking.notaDinasFilename || 'nota-dinas.pdf'}</span>
                  </p>
                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    <a
                      href={`/api/bookings/${selectedBooking.id}/nota-dinas/download`}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex min-h-9 items-center gap-1 rounded-lg border border-slate-200 bg-white px-3 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50"
                    >
                      <Icon name="download" className="size-3.5" />
                      <span>{t.adminPages.bookings.viewDownloadDocBtn}</span>
                    </a>
                    {selectedBooking.status === 'PENDING_COMPLETION' && (
                      selectedBooking.rejectedReason ? (
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="rounded border border-danger-200 bg-danger-50 px-2.5 py-1 text-xs font-medium text-danger-700">
                            {t.adminPages.bookings.notaRejectedInline}
                          </span>
                          <button
                            type="button"
                            onClick={() => {
                              setRejectingBooking(selectedBooking);
                              setRejectReason(selectedBooking.rejectedReason || '');
                              setRejectError(null);
                            }}
                            className="cursor-pointer rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50"
                          >
                            {t.adminPages.bookings.editReasonBtn}
                          </button>
                        </div>
                      ) : (
                        <>
                          <button
                            type="button"
                            disabled={approvingBookingId === selectedBooking.id}
                            onClick={() => handleApproveCompletion(selectedBooking.id)}
                            className="inline-flex cursor-pointer items-center gap-1 rounded-lg bg-brand-600 px-3 py-1 text-xs font-semibold text-white transition-colors hover:bg-brand-700 disabled:opacity-50"
                          >
                            {approvingBookingId === selectedBooking.id ? (
                              <Spinner size="sm" className="text-white" />
                            ) : (
                              <Icon name="check" className="size-3.5" />
                            )}
                            <span>{t.adminPages.bookings.approveDoneBtn}</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setRejectingBooking(selectedBooking);
                              setRejectReason('');
                              setRejectError(null);
                            }}
                            className="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-danger-200 bg-white px-3 py-1 text-xs font-semibold text-danger-700 transition-colors hover:bg-danger-50"
                          >
                            <Icon name="close" className="size-3.5" />
                            <span>{t.adminPages.bookings.rejectNotaShortBtn}</span>
                          </button>
                        </>
                      )
                    )}
                  </div>
                </div>
              ) : (
                <div className="space-y-2 pt-1 text-xs">
                  <p className="text-[11px] leading-relaxed text-slate-600">
                    {selectedBooking.status === 'PENDING_COMPLETION'
                      ? t.adminPages.bookings.waitingNotaUploadDesc
                      : t.adminPages.bookings.noNotaAttachedDesc}
                  </p>
                </div>
              )}
            </div>

            {/* Highlighted User Notes Callout in Details Drawer */}
            {selectedBooking.notes?.trim() && (
              <div className="flex items-start gap-2.5 rounded-xl border border-amber-300 border-l-4 border-l-brand-700 bg-amber-50 p-3.5 text-xs text-amber-950">
                <Icon name="alert" className="mt-0.5 size-4 shrink-0 text-amber-700" />
                <div className="min-w-0 space-y-0.5">
                  <span className="block text-[10px] font-bold uppercase tracking-wider text-brand-700">
                    {t.adminPages.bookings.userNotesCalloutLabel}
                  </span>
                  <p className="wrap-anywhere text-xs font-medium leading-relaxed text-amber-950">
                    {selectedBooking.notes}
                  </p>
                </div>
              </div>
            )}

            {/* Odometer & Fuel Proof (Pre-Trip vs Post-Trip) */}
            <TripEvidencePanel trip={selectedBooking.trips?.[0]} />

            {/* Route */}
            <div className="space-y-2 rounded-xl border border-slate-200 bg-white p-3 text-xs">
              <div>
                <span className="block text-[10px] font-medium uppercase tracking-wider text-slate-500">{t.adminPages.bookings.pickupLabel}</span>
                <span className="font-medium text-slate-900">{selectedBooking.pickupLocation}</span>
              </div>
              <div className="border-t border-slate-200 pt-2">
                <span className="block text-[10px] font-medium uppercase tracking-wider text-slate-500">{t.adminPages.bookings.destinationLabel}</span>
                <span className="font-medium text-slate-900">{selectedBooking.destination}</span>
              </div>
            </div>

            {/* Schedule */}
            <div className="grid grid-cols-1 gap-3 border-b border-slate-200 pb-3 text-xs sm:grid-cols-2">
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 bg-slate-50/70 px-3 py-2 sm:col-span-2">
                <div>
                  <span className="block text-[10px] font-medium uppercase tracking-wider text-slate-500">{t.adminPages.bookings.bookedAtLabel}</span>
                  <span className="font-medium tabular-nums text-slate-900">
                    {formatBookingDateTime(selectedBooking.createdAt, locale)}
                  </span>
                </div>
                {isLastMinuteBooking(selectedBooking.createdAt, selectedBooking.departureAt) && (
                  <span
                    title={t.adminPages.bookings.lastMinuteTooltip}
                    className="inline-flex items-center rounded border border-warning-200 bg-warning-50 px-2 py-0.5 text-[10px] font-semibold text-warning-700"
                  >
                    {t.adminPages.bookings.lastMinuteBadge}
                  </span>
                )}
              </div>
              <div>
                <span className="block text-[10px] font-medium uppercase tracking-wider text-slate-500">{t.adminPages.bookings.departureLabel}</span>
                <span className="font-medium tabular-nums text-slate-900">
                  {formatBookingDateTime(selectedBooking.departureAt, locale)}
                </span>
              </div>
              <div>
                <span className="block text-[10px] font-medium uppercase tracking-wider text-slate-500">{t.adminPages.bookings.returnLabel}</span>
                <span className="font-medium tabular-nums text-slate-900">
                  {formatBookingDateTime(selectedBooking.expectedReturnAt, locale)}
                </span>
              </div>
              <div>
                <span className="block text-[10px] font-medium uppercase tracking-wider text-slate-500">{t.adminPages.bookings.passengersLabel}</span>
                <span className="font-medium tabular-nums text-slate-900">{format(t.common.personCount, { count: selectedBooking.passengerCount })}</span>
                {(selectedBooking.passengerName || selectedBooking.user?.department) && (
                  <div className="mt-1 space-y-0.5 text-[11px] text-slate-600">
                    {selectedBooking.user?.department && (
                      <div>
                        <span className="font-semibold text-slate-800">{selectedBooking.user.department}</span>{' '}
                        ({t.adminPages.bookings.viaPicPrefix} {selectedBooking.user.name})
                      </div>
                    )}
                    {selectedBooking.passengerName && (
                      <div>
                        {t.adminPages.bookings.actualPassengerLabel}{' '}
                        <span className="font-semibold text-slate-900">{selectedBooking.passengerName}</span>
                        {selectedBooking.passengerPhone ? ` (${selectedBooking.passengerPhone})` : ''}
                      </div>
                    )}
                  </div>
                )}
              </div>
              <div>
                <span className="block text-[10px] font-medium uppercase tracking-wider text-slate-500">{t.adminPages.bookings.purposeLabel}</span>
                <span className="font-medium text-slate-900">{selectedBooking.purpose}</span>
              </div>
            </div>

            {/* Vehicle & Driver */}
            {selectedBooking.groupUnits && selectedBooking.groupUnits.length > 1 && (
              <div className="space-y-2 rounded-xl border border-slate-200 bg-slate-50 p-3.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold uppercase tracking-wider text-slate-700">
                    {format(t.adminPages.bookings.packageUnitsHeading, {
                      count: selectedBooking.groupUnits.length,
                    })}
                  </span>
                  <span className="rounded border border-brand-200 bg-brand-50 px-2 py-0.5 font-mono text-[11px] font-semibold text-brand-700">
                    {selectedBooking.groupCode || selectedBooking.bookingNumber}
                  </span>
                </div>
                <div className="space-y-2">
                  {selectedBooking.groupUnits.map((unit, idx) => {
                    const unitNeedsAssign = [
                      'PENDING',
                      'ADMIN_INTERVENTION',
                      'NO_DRIVER_AVAILABLE',
                    ].includes(unit.status);
                    const unitCanReassign = unit.status === 'DRIVER_ASSIGNED';
                    return (
                      <div
                        key={unit.id}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 bg-white p-2.5 text-xs"
                      >
                        <div className="min-w-0 space-y-0.5">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="font-mono font-semibold text-slate-900">
                              {unit.bookingNumber}
                            </span>
                            <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-semibold text-slate-600">
                              {format(t.adminPages.bookings.unitShortLabel, {
                                index: unit.unitIndex ?? idx + 1,
                              })}
                            </span>
                            <StatusBadge status={unit.status} hasNotaDinas={Boolean(unit.notaDinasUrl)} />
                          </div>
                          <div className="text-[11px] text-slate-600">
                            {unit.vehicle
                              ? `${unit.vehicle.plateNumber} · ${unit.vehicle.brand} ${unit.vehicle.model}`
                              : t.adminPages.bookings.noVehicle}
                            {' · '}
                            {unit.driver ? unit.driver.user.name : t.adminPages.bookings.noDriver}
                          </div>
                        </div>
                        {(unitNeedsAssign || unitCanReassign) && (
                          <button
                            type="button"
                            onClick={() => {
                              setSelectedBooking(null);
                              void handleOpenIntervention(
                                { ...unit, operationalLocation: selectedBooking.operationalLocation },
                                unitCanReassign,
                                true
                              );
                            }}
                            className="cursor-pointer rounded-lg border border-brand-200 bg-brand-50 px-2.5 py-1 text-[11px] font-semibold text-brand-700 hover:bg-brand-100"
                          >
                            {unitCanReassign
                              ? t.adminPages.bookings.reassignBtn
                              : t.adminPages.bookings.assignDriverBtn}
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {selectedBooking.vehicle && (
              <div className="space-y-1 rounded-xl border border-slate-200 bg-white p-3 text-xs">
                <span className="block text-[10px] font-medium uppercase tracking-wider text-slate-500">{t.adminPages.bookings.assignedAssetLabel}</span>
                <div className="font-mono font-semibold tabular-nums text-slate-900">{selectedBooking.vehicle.plateNumber}</div>
                <div className="text-slate-600">
                  {selectedBooking.vehicle.brand} {selectedBooking.vehicle.model}
                </div>
              </div>
            )}

            {selectedBooking.driver && (
              <div className="space-y-1 rounded-xl border border-slate-200 bg-white p-3 text-xs">
                <span className="block text-[10px] font-medium uppercase tracking-wider text-slate-500">{t.adminPages.bookings.assignedDriverLabel}</span>
                <div className="font-semibold text-slate-900">{selectedBooking.driver.user.name}</div>
                <div className="tabular-nums text-slate-500">{t.adminPages.bookings.phonePrefix} {selectedBooking.driver.user.phone}</div>
              </div>
            )}
          </div>
        )}
      </Drawer>

      {/* Intervention / Independent Driver & Vehicle Manual Assign Modal */}
      {interventionBooking && (
        <Modal
          isOpen={Boolean(interventionBooking)}
          onClose={() => setInterventionBooking(null)}
          title={isReassign ? t.adminPages.bookings.reassignTitle : t.adminPages.bookings.assignModalTitle}
          description={format(t.adminPages.bookings.assignModalDesc, {
            number: interventionBooking.bookingNumber,
            pickup: interventionBooking.pickupLocation,
            dest: interventionBooking.destination,
          })}
          maxWidth="2xl"
        >
          <div className="space-y-4">
            {/* Highlighted User Notes Banner at VERY TOP of Modal */}
            {interventionBooking.notes?.trim() && (
              <div className="flex items-start gap-2.5 rounded-xl border border-amber-300 border-l-4 border-l-brand-700 bg-amber-50 p-3.5 text-xs text-amber-950">
                <Icon name="alert" className="mt-0.5 size-4 shrink-0 text-amber-700" />
                <div className="min-w-0 space-y-0.5">
                  <span className="block text-[10px] font-bold uppercase tracking-wider text-brand-700">
                    {t.adminPages.bookings.userNotesCalloutLabel}
                  </span>
                  <p className="wrap-anywhere text-xs font-semibold leading-relaxed text-amber-950">
                    {interventionBooking.notes}
                  </p>
                </div>
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-xs">
              <div className="flex flex-wrap items-center gap-x-5 gap-y-1">
                <div>
                  <span className="block text-[10px] font-medium uppercase tracking-wider text-slate-500">{t.adminPages.bookings.bookedAtLabel}</span>
                  <span className="font-medium tabular-nums text-slate-900">
                    {formatBookingDateTime(interventionBooking.createdAt, locale)}
                  </span>
                </div>
                <div>
                  <span className="block text-[10px] font-medium uppercase tracking-wider text-slate-500">{t.adminPages.bookings.departureLabel}</span>
                  <span className="font-medium tabular-nums text-slate-900">
                    {formatBookingDateTime(interventionBooking.departureAt, locale)}
                  </span>
                </div>
              </div>
              {isLastMinuteBooking(interventionBooking.createdAt, interventionBooking.departureAt) && (
                <span
                  title={t.adminPages.bookings.lastMinuteTooltip}
                  className="inline-flex items-center rounded border border-warning-200 bg-warning-50 px-2 py-0.5 text-[10px] font-semibold text-warning-700"
                >
                  {t.adminPages.bookings.lastMinuteBadge}
                </span>
              )}
            </div>
            {interventionError && (
              <ErrorBanner message={interventionError} onDismiss={() => setInterventionError(null)} />
            )}

            {loadingCandidates ? (
              <div className="py-12 text-center text-xs text-slate-500">
                <Spinner size="md" className="mb-2" />
                <p>{t.adminPages.bookings.loadingDriversGps}</p>
              </div>
            ) : (
              <div className="space-y-4">
                {/* 1. Independent Driver + Vehicle Selection */}
                {(() => {
                  const nonWorkingStatuses = new Set(['LEAVE', 'SICK', 'PERMISSION', 'ABSENT']);
                  const editableStatuses = new Set([
                    'PENDING',
                    'APPROVED',
                    'SEARCHING_DRIVER',
                    'DRIVER_NOTIFIED',
                    'DRIVER_ASSIGNED',
                    'NO_DRIVER_AVAILABLE',
                    'ADMIN_INTERVENTION',
                  ]);
                  const getDriverHub = (d: FleetDriverOption) =>
                    d.homeLocation ||
                    d.effectiveLocation ||
                    d.currentVehicle?.currentOperationalLocation ||
                    d.currentVehicle?.homeLocation ||
                    null;
                  const getDriverHubId = (d: FleetDriverOption): string | null =>
                    d.homeLocationId ??
                    d.homeLocation?.id ??
                    d.locationId ??
                    d.effectiveLocation?.id ??
                    null;
                  const getVehicleHub = (v: AvailableVehicleOption) =>
                    v.currentOperationalLocation || v.homeLocation || null;

                  const drafts =
                    unitAssignDrafts.length > 0
                      ? unitAssignDrafts
                      : [
                          {
                            bookingId: interventionBooking.id,
                            bookingNumber: interventionBooking.bookingNumber,
                            unitIndex: interventionBooking.unitIndex ?? 1,
                            status: interventionBooking.status,
                            vehiclePreferenceId: interventionBooking.vehiclePreferenceId ?? null,
                            driverId: selectedAssignDriverId,
                            vehicleId: selectedAssignVehicleId,
                            driverLocationFilter,
                            vehicleLocationFilter,
                          },
                        ];

                  const isMultiDraft = drafts.length > 1;
                  const chosenDriversOther = (idx: number) =>
                    new Set(
                      drafts
                        .filter((_, i) => i !== idx)
                        .map((d) => d.driverId)
                        .filter(Boolean)
                    );
                  const chosenVehiclesOther = (idx: number) =>
                    new Set(
                      drafts
                        .filter((_, i) => i !== idx)
                        .map((d) => d.vehicleId)
                        .filter(Boolean)
                    );

                  const readyAssignments = drafts
                    .filter((d) => {
                      if (!editableStatuses.has(d.status) || !d.driverId || !d.vehicleId) {
                        return false;
                      }
                      const drv = fleetDrivers.find((f) => f.id === d.driverId);
                      const blocked =
                        Boolean(drv?.attendanceStatus) &&
                        nonWorkingStatuses.has(String(drv?.attendanceStatus));
                      return !blocked;
                    })
                    .map((d) => ({
                      bookingId: d.bookingId,
                      driverId: d.driverId,
                      vehicleId: d.vehicleId,
                    }));

                  const hasAnyBlocked = drafts.some((d) => {
                    const drv = fleetDrivers.find((f) => f.id === d.driverId);
                    return (
                      Boolean(drv?.attendanceStatus) &&
                      nonWorkingStatuses.has(String(drv?.attendanceStatus))
                    );
                  });

                  const orderHub = interventionBooking.operationalLocation;

                  return (
                    <div className="space-y-3.5 rounded-xl border border-slate-200 bg-white p-4 text-xs">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="space-y-1">
                          <h3 className="text-xs font-bold uppercase tracking-wider text-slate-800">
                            {t.adminPages.bookings.independentAssignHeading}
                          </h3>
                          <p className="text-[11px] leading-relaxed text-slate-500">
                            {t.adminPages.bookings.independentAssignHint}
                          </p>
                        </div>
                        {isMultiDraft && (
                          <span className="rounded border border-brand-200 bg-brand-50 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-brand-700">
                            {format(t.adminPages.bookings.packageSummaryBadge, {
                              count: drafts.length,
                            })}
                          </span>
                        )}
                      </div>

                      <div className="space-y-3">
                        {drafts.map((draft, idx) => {
                          const isLocked = !editableStatuses.has(draft.status);
                          const takenDrivers = chosenDriversOther(idx);
                          const takenVehicles = chosenVehiclesOther(idx);
                          const selectedDriverObj = fleetDrivers.find((d) => d.id === draft.driverId);
                          const selectedDriverBlocked =
                            Boolean(selectedDriverObj?.attendanceStatus) &&
                            nonWorkingStatuses.has(String(selectedDriverObj?.attendanceStatus));

                          const filteredDrivers =
                            draft.driverLocationFilter === '__UNASSIGNED__'
                              ? fleetDrivers.filter((d) => !getDriverHubId(d))
                              : draft.driverLocationFilter
                                ? fleetDrivers.filter(
                                    (d) => getDriverHubId(d) === draft.driverLocationFilter
                                  )
                                : fleetDrivers;
                          const unassignedDriversCount = fleetDrivers.filter(
                            (d) => !getDriverHubId(d)
                          ).length;

                          const filteredVehicles = draft.vehicleLocationFilter
                            ? availableVehicles.filter((v) => {
                                const currentHub = getVehicleHub(v);
                                return currentHub?.id === draft.vehicleLocationFilter;
                              })
                            : availableVehicles;

                          const chosenVehicleObj = availableVehicles.find((v) => v.id === draft.vehicleId);
                          const chosenHub = chosenVehicleObj ? getVehicleHub(chosenVehicleObj) : undefined;
                          const showHubMismatchNotice = Boolean(
                            orderHub &&
                              chosenHub &&
                              chosenHub.id !== orderHub.id &&
                              chosenHub.code !== orderHub.code
                          );
                          const preferredVehicleObj = draft.vehiclePreferenceId
                            ? availableVehicles.find((v) => v.id === draft.vehiclePreferenceId)
                            : undefined;

                          const updateDraft = (patch: Partial<UnitAssignDraft>) => {
                            setUnitAssignDrafts((prev) =>
                              prev.map((item, i) => (i === idx ? { ...item, ...patch } : item))
                            );
                            if (idx === 0) {
                              if (patch.driverId !== undefined) setSelectedAssignDriverId(patch.driverId);
                              if (patch.vehicleId !== undefined) setSelectedAssignVehicleId(patch.vehicleId);
                              if (patch.driverLocationFilter !== undefined) {
                                setDriverLocationFilter(patch.driverLocationFilter);
                              }
                              if (patch.vehicleLocationFilter !== undefined) {
                                setVehicleLocationFilter(patch.vehicleLocationFilter);
                              }
                            }
                          };

                          return (
                            <div
                              key={draft.bookingId}
                              className={`space-y-3 rounded-xl border p-3.5 ${
                                isMultiDraft
                                  ? 'border-slate-200 bg-slate-50/70'
                                  : 'border-transparent bg-transparent p-0'
                              }`}
                            >
                              {isMultiDraft && (
                                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 pb-2">
                                  <div className="flex flex-wrap items-center gap-2">
                                    <span className="rounded bg-slate-900 px-2 py-0.5 font-mono text-[11px] font-semibold text-white">
                                      {format(t.adminPages.bookings.unitShortLabel, {
                                        index: draft.unitIndex,
                                      })}
                                    </span>
                                    <span className="font-mono font-semibold text-slate-800">
                                      {draft.bookingNumber}
                                    </span>
                                    <StatusBadge status={draft.status} />
                                  </div>
                                  {preferredVehicleObj && (
                                    <span className="text-[11px] font-medium text-brand-700">
                                      {format(t.adminPages.bookings.userPrefVehicleHint, {
                                        plate: preferredVehicleObj.plateNumber,
                                      })}
                                    </span>
                                  )}
                                </div>
                              )}

                              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                                <div>
                                  <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
                                    <label
                                      htmlFor={`assign-driver-select-${draft.bookingId}`}
                                      className="block text-[11px] font-semibold uppercase tracking-wider text-slate-600"
                                    >
                                      {t.adminPages.bookings.assignDriverLabel}
                                    </label>
                                    <select
                                      aria-label={t.adminPages.bookings.driverPoolLabel}
                                      value={draft.driverLocationFilter}
                                      disabled={isLocked}
                                      onChange={(e) =>
                                        updateDraft({ driverLocationFilter: e.target.value })
                                      }
                                      className="!min-h-8 h-8 w-full min-w-0 max-w-full cursor-pointer rounded border border-slate-200 bg-white px-2 !py-0.5 text-[10px] font-medium text-slate-700 disabled:opacity-50 sm:w-auto"
                                    >
                                      <option value="">
                                        {format(t.adminPages.bookings.allLocationsCount, {
                                          count: fleetDrivers.length,
                                        })}
                                      </option>
                                      {locations.map((loc) => {
                                        const hubCount = fleetDrivers.filter(
                                          (d) => getDriverHubId(d) === loc.id
                                        ).length;
                                        return (
                                          <option key={loc.id} value={loc.id}>
                                            {loc.name} ({loc.code}) ({hubCount})
                                          </option>
                                        );
                                      })}
                                      {unassignedDriversCount > 0 && (
                                        <option value="__UNASSIGNED__">
                                          {format(t.adminPages.bookings.unassignedHubCount, {
                                            count: unassignedDriversCount,
                                          })}
                                        </option>
                                      )}
                                    </select>
                                  </div>

                                  <SearchableSelect
                                    id={`assign-driver-select-${draft.bookingId}`}
                                    value={draft.driverId}
                                    disabled={isLocked}
                                    onChange={(val) => updateDraft({ driverId: val })}
                                    placeholder={format(t.adminPages.bookings.assignDriverPlaceholder, {
                                      count: filteredDrivers.length,
                                    })}
                                    searchPlaceholder={t.common.searchDriverPlaceholder}
                                    emptyText={t.common.noMatchingResults}
                                    allowClear={!isLocked}
                                    options={filteredDrivers.map((d) => {
                                      const dName =
                                        d.name || d.user?.name || t.adminPages.bookings.driverFallback;
                                      const dPhone = d.phone || d.user?.phone || '';
                                      const dHub = getDriverHub(d);
                                      const isBlockedAttendance =
                                        Boolean(d.attendanceStatus) &&
                                        nonWorkingStatuses.has(String(d.attendanceStatus));
                                      const isAlreadyPicked = takenDrivers.has(d.id);
                                      const attTag = d.attendanceStatus
                                        ? translateStatus(locale, d.attendanceStatus)
                                        : t.adminPages.bookings.attendanceUnmarkedTag;
                                      const isOnline = Boolean(d.isOnline || d.status === 'AVAILABLE');
                                      const statusTag = isOnline
                                        ? t.adminPages.bookings.driverStatusOnlineTag
                                        : t.adminPages.bookings.driverStatusOfflineTag;
                                      const hubLabel = dHub ? `${dHub.name} (${dHub.code})` : '';
                                      return {
                                        value: d.id,
                                        label: dName,
                                        subLabel: [hubLabel, dPhone].filter(Boolean).join(' · '),
                                        searchText: [
                                          dName,
                                          dPhone,
                                          dHub?.code ?? '',
                                          dHub?.name ?? '',
                                          statusTag,
                                          d.status ?? '',
                                          attTag,
                                          d.attendanceStatus ?? '',
                                        ].join(' '),
                                        disabled: isBlockedAttendance || isAlreadyPicked,
                                        disabledReason: isBlockedAttendance
                                          ? format(t.adminPages.bookings.attendanceBlockedNotice, {
                                              status: attTag,
                                            })
                                          : isAlreadyPicked
                                          ? locale === 'en'
                                            ? 'Already selected for another unit'
                                            : 'Sudah dipilih di unit lain'
                                          : undefined,
                                        badge: (
                                          <span className="inline-flex items-center gap-1">
                                            <span
                                              className={`inline-flex items-center rounded border px-1.5 py-0.5 text-[10px] font-medium ${
                                                isOnline
                                                  ? 'border-emerald-200 bg-emerald-50 text-emerald-700'
                                                  : 'border-slate-200 bg-slate-100 text-slate-600'
                                              }`}
                                            >
                                              {statusTag}
                                            </span>
                                            <span className="inline-flex items-center rounded border border-slate-200 bg-white px-1.5 py-0.5 text-[10px] font-medium text-slate-600">
                                              {attTag}
                                            </span>
                                          </span>
                                        ),
                                      };
                                    })}
                                  />

                                  {selectedDriverObj && (
                                    <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                                      {selectedDriverObj.attendanceStatus ? (
                                        <StatusBadge status={selectedDriverObj.attendanceStatus} />
                                      ) : (
                                        <span className="rounded border border-slate-200 bg-white px-1.5 py-0.5 text-[10px] font-medium text-slate-500">
                                          {t.adminPages.bookings.attendanceUnmarkedTag}
                                        </span>
                                      )}
                                      {selectedDriverObj.attendanceNotes && (
                                        <span className="text-[11px] text-slate-500">
                                          ({selectedDriverObj.attendanceNotes})
                                        </span>
                                      )}
                                    </div>
                                  )}
                                  {filteredDrivers.length === 0 && (
                                    <div className="mt-1.5 flex flex-wrap items-center gap-2 text-[11px] font-medium text-warning-700">
                                      <span>
                                        {draft.driverLocationFilter
                                          ? t.adminPages.bookings.noAvailableDriversInHub
                                          : t.adminPages.bookings.noAvailableDriversAny}
                                      </span>
                                      {draft.driverLocationFilter && fleetDrivers.length > 0 && (
                                        <button
                                          type="button"
                                          onClick={() => updateDraft({ driverLocationFilter: '' })}
                                          className="cursor-pointer font-semibold text-brand-700 underline hover:text-brand-800"
                                        >
                                          {format(t.adminPages.bookings.showAllHubOptionsBtn, {
                                            count: fleetDrivers.length,
                                          })}
                                        </button>
                                      )}
                                    </div>
                                  )}
                                </div>

                                <div>
                                  <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
                                    <label
                                      htmlFor={`assign-vehicle-select-${draft.bookingId}`}
                                      className="block text-[11px] font-semibold uppercase tracking-wider text-slate-600"
                                    >
                                      {t.adminPages.bookings.assignVehicleLabel}
                                    </label>
                                    <select
                                      aria-label={t.adminPages.bookings.vehiclePoolLabel}
                                      value={draft.vehicleLocationFilter}
                                      disabled={isLocked}
                                      onChange={(e) =>
                                        updateDraft({ vehicleLocationFilter: e.target.value })
                                      }
                                      className="!min-h-8 h-8 w-full min-w-0 max-w-full cursor-pointer rounded border border-slate-200 bg-white px-2 !py-0.5 text-[10px] font-medium text-slate-700 disabled:opacity-50 sm:w-auto"
                                    >
                                      <option value="">
                                        {format(t.adminPages.bookings.allLocationsCount, {
                                          count: availableVehicles.length,
                                        })}
                                      </option>
                                      {locations.map((loc) => {
                                        const hubCount = availableVehicles.filter(
                                          (v) => getVehicleHub(v)?.id === loc.id
                                        ).length;
                                        return (
                                          <option key={loc.id} value={loc.id}>
                                            {loc.name} ({loc.code}) ({hubCount})
                                          </option>
                                        );
                                      })}
                                    </select>
                                  </div>

                                  <SearchableSelect
                                    id={`assign-vehicle-select-${draft.bookingId}`}
                                    value={draft.vehicleId}
                                    disabled={isLocked}
                                    mono
                                    onChange={(val) => updateDraft({ vehicleId: val })}
                                    placeholder={format(t.adminPages.bookings.chooseVehicleOption, {
                                      count: filteredVehicles.length,
                                    })}
                                    searchPlaceholder={t.common.searchVehiclePlaceholder}
                                    emptyText={t.common.noMatchingResults}
                                    allowClear={!isLocked}
                                    options={filteredVehicles.map((v) => {
                                      const hub = getVehicleHub(v);
                                      const isAlreadyPicked = takenVehicles.has(v.id);
                                      const specs = [
                                        `${v.brand} ${v.model}`.trim(),
                                        v.seatingCapacity
                                          ? `${v.seatingCapacity} ${t.common.seats}`
                                          : '',
                                        hub ? hub.name : '',
                                      ]
                                        .filter(Boolean)
                                        .join(' · ');
                                      return {
                                        value: v.id,
                                        label: v.plateNumber,
                                        subLabel: specs,
                                        searchText: [
                                          v.plateNumber,
                                          v.plateNumber.replace(/\s+/g, ''),
                                          v.brand,
                                          v.model,
                                          v.seatingCapacity ? `${v.seatingCapacity} ${t.common.seats}` : '',
                                          hub?.code ?? '',
                                          hub?.name ?? '',
                                        ].join(' '),
                                        disabled: isAlreadyPicked,
                                        disabledReason: isAlreadyPicked
                                          ? locale === 'en'
                                            ? 'Already selected for another unit'
                                            : 'Sudah dipilih di unit lain'
                                          : undefined,
                                        badge: hub?.code ? (
                                          <span className="inline-flex items-center rounded border border-slate-200 bg-slate-100 px-1.5 py-0.5 font-mono text-[10px] font-medium text-slate-600">
                                            {hub.code}
                                          </span>
                                        ) : undefined,
                                      };
                                    })}
                                  />

                                  {filteredVehicles.length === 0 && (
                                    <div className="mt-1.5 flex flex-wrap items-center gap-2 text-[11px] font-medium text-warning-700">
                                      <span>
                                        {draft.vehicleLocationFilter
                                          ? t.adminPages.bookings.noAvailableVehiclesInHub
                                          : t.adminPages.bookings.noAvailableVehiclesAny}
                                      </span>
                                      {draft.vehicleLocationFilter &&
                                        availableVehicles.length > 0 && (
                                          <button
                                            type="button"
                                            onClick={() =>
                                              updateDraft({ vehicleLocationFilter: '' })
                                            }
                                            className="cursor-pointer font-semibold text-brand-700 underline hover:text-brand-800"
                                          >
                                            {format(t.adminPages.bookings.showAllHubOptionsBtn, {
                                              count: availableVehicles.length,
                                            })}
                                          </button>
                                        )}
                                    </div>
                                  )}
                                </div>
                              </div>

                              {selectedDriverBlocked && selectedDriverObj && (
                                <div className="flex items-center gap-2 rounded-lg border border-danger-200 bg-danger-50 px-3 py-2 text-[11px] font-semibold text-danger-700">
                                  <Icon name="alert" className="size-4 shrink-0" />
                                  <span>
                                    {format(t.adminPages.bookings.attendanceBlockedNotice, {
                                      status: translateStatus(
                                        locale,
                                        String(selectedDriverObj.attendanceStatus)
                                      ),
                                      date: selectedDriverObj.attendanceDate || '',
                                    })}
                                  </span>
                                </div>
                              )}

                              {showHubMismatchNotice && chosenHub && orderHub && (
                                <div className="flex items-center gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[11px] font-medium text-amber-800">
                                  <Icon name="info" className="size-3.5 shrink-0" />
                                  <span>
                                    {format(t.adminPages.bookings.hubMismatchWarning, {
                                      unitHub: chosenHub.name || chosenHub.code || '',
                                      orderHub: orderHub.name || orderHub.code || '',
                                    })}
                                  </span>
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>

                      <div className="flex justify-end pt-1">
                        <button
                          type="button"
                          disabled={
                            Boolean(assigningCandidateId) ||
                            readyAssignments.length === 0 ||
                            hasAnyBlocked
                          }
                          onClick={() => {
                            if (readyAssignments.length === 0) {
                              setInterventionError(t.adminPages.bookings.pickDriverAndVehicleError);
                              return;
                            }
                            void handleBatchAssign(readyAssignments);
                          }}
                          className="inline-flex min-h-10 cursor-pointer items-center gap-2 rounded-lg bg-brand-600 px-5 text-xs font-semibold text-white transition-colors hover:bg-brand-700 disabled:cursor-not-allowed disabled:opacity-45"
                        >
                          {assigningCandidateId ? (
                            <Spinner size="sm" className="text-white" />
                          ) : (
                            <Icon name="check" className="size-3.5" />
                          )}
                          <span>
                            {isMultiDraft
                              ? format(t.adminPages.bookings.confirmBatchAssignBtn, {
                                  count: readyAssignments.length,
                                })
                              : isReassign
                              ? t.adminPages.bookings.reassignBtn
                              : t.adminPages.bookings.assignConfirmBtn}
                          </span>
                        </button>
                      </div>
                    </div>
                  );
                })()}

                {/* 2. Optional Quick-Pick Live GPS Candidates */}
                {unitAssignDrafts.length <= 1 && candidates.length > 0 && (
                  <div className="space-y-2">
                    <span className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-success-700">
                      <span aria-hidden="true" className="relative flex size-2">
                        <span className="absolute inline-flex size-full animate-ping rounded-full bg-success-600 opacity-75 motion-reduce:animate-none" />
                        <span className="relative inline-flex size-2 rounded-full bg-success-600" />
                      </span>
                      <span>{format(t.adminPages.bookings.onlineCandidatesHeader, { count: candidates.length })}</span>
                    </span>

                    <div className="max-h-44 space-y-2 overflow-y-auto pr-1">
                      {candidates.map((c) => {
                        const driverName = c.driverName || c.name || t.adminPages.bookings.driverFallback;
                        const plate = c.plateNumber || c.vehiclePlateNumber || '—';
                        const isAssigning = assigningCandidateId === c.driverId;
                        const etaText = formatEta(c.etaSeconds, c.etaEstimated, locale);

                        return (
                          <div
                            key={c.driverId}
                            className="flex flex-col gap-2 rounded-lg border border-slate-200 bg-slate-50/70 p-2.5 text-xs sm:flex-row sm:items-center sm:justify-between"
                          >
                            <div className="space-y-0.5">
                              <div className="flex flex-wrap items-center gap-2">
                                <span className="font-semibold text-slate-900">{driverName}</span>
                                {c.phone && <span className="tabular-nums text-slate-500">({c.phone})</span>}
                                {etaText && (
                                  <span className="rounded border border-slate-200 bg-white px-1.5 py-0.5 text-[10px] font-medium tabular-nums text-slate-600">
                                    {t.adminPages.bookings.etaPrefix} {etaText}
                                  </span>
                                )}
                              </div>
                              <div className="flex flex-wrap items-center gap-2 text-slate-600">
                                <span className="font-mono font-semibold tabular-nums text-slate-800">{plate}</span>
                                {(c.vehicleBrand || c.vehicleModel) && (
                                  <span>
                                    • {c.vehicleBrand} {c.vehicleModel}
                                  </span>
                                )}
                              </div>
                            </div>

                            <button
                              type="button"
                              disabled={Boolean(assigningCandidateId)}
                              onClick={() => handleManualAssign(c.driverId, c.vehicleId)}
                              className="inline-flex min-h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-lg border border-brand-200 bg-white px-3 text-xs font-semibold text-brand-700 transition-colors hover:bg-brand-50 disabled:opacity-50"
                            >
                              {isAssigning ? <Spinner size="sm" /> : isReassign ? t.adminPages.bookings.reassignBtn : t.adminPages.bookings.assignDriverBtn}
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
            )}

            <div className="flex items-center justify-end border-t border-slate-200 pt-3">
              <button
                type="button"
                onClick={() => setInterventionBooking(null)}
                className="min-h-9 cursor-pointer rounded-lg border border-slate-200 bg-white px-4 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-50"
              >
                {t.common.close}
              </button>
            </div>
          </div>
        </Modal>
      )}

      {/* Reject Pending Booking Modal */}
      {rejectingPendingBooking && (
        <Modal
          isOpen={Boolean(rejectingPendingBooking)}
          onClose={() => {
            if (!isRejectingPending) {
              setRejectingPendingBooking(null);
              setRejectPendingReason('');
              setRejectPendingError(null);
            }
          }}
          title={t.adminPages.bookings.rejectOrderModalTitle}
          description={format(t.adminPages.bookings.rejectOrderModalDesc, {
            number: rejectingPendingBooking.bookingNumber,
            user: rejectingPendingBooking.user?.name || t.adminPages.bookings.defaultUser,
          })}
          maxWidth="md"
        >
          <div className="space-y-4">
            {rejectPendingError && (
              <ErrorBanner message={rejectPendingError} onDismiss={() => setRejectPendingError(null)} />
            )}

            <div className="rounded-lg border border-warning-200 bg-warning-50 p-3 text-xs font-medium leading-relaxed text-warning-700">
              {t.adminPages.bookings.rejectOrderInstructions}
            </div>

            <div>
              <label htmlFor="rejectPendingReason" className="mb-1.5 block text-xs font-semibold text-slate-700">
                {t.adminPages.bookings.rejectReasonLabel} <span className="text-brand-500">*</span>
              </label>
              <textarea
                id="rejectPendingReason"
                rows={3}
                value={rejectPendingReason}
                onChange={(e) => setRejectPendingReason(e.target.value)}
                placeholder={t.adminPages.bookings.rejectOrderPlaceholder}
                className="w-full rounded-lg border border-slate-300 bg-white p-2.5 text-xs font-medium text-slate-900 transition-colors focus:border-brand-500 focus:outline-none focus:ring-3 focus:ring-brand-500/15"
              />
            </div>

            <div className="flex items-center justify-end gap-2 border-t border-slate-200 pt-3">
              <button
                type="button"
                onClick={() => {
                  setRejectingPendingBooking(null);
                  setRejectPendingReason('');
                  setRejectPendingError(null);
                }}
                disabled={isRejectingPending}
                className="min-h-9 cursor-pointer rounded-lg border border-slate-200 bg-white px-3.5 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-50 disabled:opacity-50"
              >
                {t.common.cancel}
              </button>
              <button
                type="button"
                onClick={handleRejectPendingBooking}
                disabled={!rejectPendingReason.trim() || isRejectingPending}
                className="flex min-h-9 cursor-pointer items-center gap-1.5 rounded-lg bg-danger-600 px-4 text-xs font-semibold text-white transition-colors hover:bg-danger-700 disabled:opacity-50"
              >
                {isRejectingPending ? <Spinner size="sm" /> : <Icon name="close" className="size-3.5" />}
                <span>{isRejectingPending ? t.adminPages.bookings.processingBtn : t.adminPages.bookings.rejectOrderBtn}</span>
              </button>
            </div>
          </div>
        </Modal>
      )}

      {/* Reject Nota Dinas Modal */}
      {rejectingBooking && (
        <Modal
          isOpen={Boolean(rejectingBooking)}
          onClose={() => {
            if (!isRejecting) {
              setRejectingBooking(null);
              setRejectReason('');
              setRejectError(null);
            }
          }}
          title={t.adminPages.bookings.rejectNotaModalTitle}
          description={format(t.adminPages.bookings.rejectNotaModalDesc, {
            number: rejectingBooking.bookingNumber,
            pickup: rejectingBooking.pickupLocation,
            dest: rejectingBooking.destination,
          })}
          maxWidth="md"
        >
          <div className="space-y-4">
            {rejectError && <ErrorBanner message={rejectError} onDismiss={() => setRejectError(null)} />}

            <div className="rounded-lg border border-danger-200 bg-danger-50 p-3 text-xs font-medium leading-relaxed text-danger-700">
              {t.adminPages.bookings.rejectNotaInstructions}
            </div>

            <div>
              <label htmlFor="rejectReason" className="mb-1.5 block text-xs font-semibold text-slate-700">
                {t.adminPages.bookings.rejectReasonLabel} <span className="text-brand-500">*</span>
              </label>
              <textarea
                id="rejectReason"
                rows={3}
                value={rejectReason}
                onChange={(e) => setRejectReason(e.target.value)}
                placeholder={t.adminPages.bookings.rejectNotaPlaceholder}
                className="w-full rounded-lg border border-slate-300 bg-white p-2.5 text-xs font-medium text-slate-900 transition-colors focus:border-brand-500 focus:outline-none focus:ring-3 focus:ring-brand-500/15"
              />
            </div>

            <div className="flex items-center justify-end gap-2 border-t border-slate-200 pt-3">
              <button
                type="button"
                onClick={() => {
                  setRejectingBooking(null);
                  setRejectReason('');
                  setRejectError(null);
                }}
                disabled={isRejecting}
                className="min-h-9 cursor-pointer rounded-lg border border-slate-200 bg-white px-3.5 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-50 disabled:opacity-50"
              >
                {t.common.cancel}
              </button>
              <button
                type="button"
                onClick={handleRejectCompletion}
                disabled={!rejectReason.trim() || isRejecting}
                className="flex min-h-9 cursor-pointer items-center gap-1.5 rounded-lg bg-danger-600 px-4 text-xs font-semibold text-white transition-colors hover:bg-danger-700 disabled:opacity-50"
              >
                {isRejecting ? <Spinner size="sm" /> : <Icon name="close" className="size-3.5" />}
                <span>{isRejecting ? t.adminPages.bookings.processingBtn : t.adminPages.bookings.rejectNotaBtn}</span>
              </button>
            </div>
          </div>
        </Modal>
      )}

      {/* Cancel Confirmation Dialog */}
      <ConfirmDialog
        isOpen={Boolean(cancellingBooking)}
        onClose={() => setCancellingBooking(null)}
        onConfirm={handleCancelConfirm}
        title={t.adminPages.bookings.cancelModalTitle}
        message={format(t.adminPages.bookings.cancelModalMessage, {
          number: cancellingBooking?.bookingNumber,
        })}
        confirmLabel={t.adminPages.bookings.cancelModalConfirmBtn}
        isDestructive={true}
        isLoading={isCancelling}
      />

      {/* Export Report Excel Modal */}
      <ExportReportModal
        isOpen={isExportModalOpen}
        onClose={() => setIsExportModalOpen(false)}
        locations={locations}
      />

      {/* Admin <-> User/PIC Direct Chat Drawer */}
      {chatBooking && (
        <BookingChatDrawer
          booking={chatBooking}
          currentUserId={currentUserId}
          currentUserName={currentUserName}
          currentUserRole="ADMIN"
          scope="ADMIN_USER"
          onClose={() => setChatBooking(null)}
          onBookingUpdated={applyBookingWaitUpdate}
        />
      )}
    </div>
  );
}

export default function AdminBookingsPage() {
  const { t } = useTranslation();
  return (
    <Suspense
      fallback={
        <div className="py-20 text-center text-sm text-slate-500">
          <Spinner size="lg" className="mb-2" />
          <p>{t.adminPages.bookings.loadingSuspense}</p>
        </div>
      }
    >
      <AdminBookingsContent />
    </Suspense>
  );
}
