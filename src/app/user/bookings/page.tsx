'use client';

import React, { useState, useEffect, useCallback, useRef, Suspense } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { useSession } from 'next-auth/react';
import { StatusBadge } from '@/components/ui/StatusBadge';
import { LocationBadge } from '@/components/ui/LocationBadge';
import { DataTable, Column } from '@/components/ui/DataTable';
import { Pagination } from '@/components/ui/Pagination';
import { Modal } from '@/components/ui/Modal';
import { Drawer } from '@/components/ui/Drawer';
import { Spinner } from '@/components/ui/Spinner';
import { ErrorBanner } from '@/components/ui/ErrorBanner';
import { Icon } from '@/components/ui/Icon';
import { BookingModal, LocationOption } from '@/components/booking/BookingModal';
import { DispatchProgress, formatEta } from '@/components/booking/DispatchProgress';
import { useTranslation } from '@/components/providers/LanguageProvider';
import { translateServiceType, translateStatus } from '@/lib/i18n';
import {
  formatBookingDateTime,
  formatJakartaDate,
  formatJakartaTime,
  isLastMinuteBooking,
} from '@/lib/booking-time';
import { DRIVER_CHAT_STATUSES, isAdminChatOpen } from '@/lib/booking-status';
import { saveSnapshot, getSnapshot, getOfflineQueue, processOfflineQueue } from '@/lib/offline-sync';
import { readErrorMessage, safeJson } from '@/lib/fetch-json';
import {
  clearPendingRejectedAcks,
  enqueuePendingRejectedAck,
  getPendingRejectedAcks,
  getSeenRejectedIds,
  markRejectedSeenLocally,
} from '@/lib/user-booking-badge';
import { BookingChatDrawer, type ChatScope } from '@/components/chat/BookingChatDrawer';
import { isSupabaseConfigured, supabase } from '@/lib/supabase';
import { fetchOperationalLocationsCached } from '@/lib/client-api-cache';

interface Booking {
  id: string;
  bookingNumber: string;
  bookingGroupId?: string | null;
  groupCode?: string | null;
  unitIndex?: number;
  totalUnits?: number;
  groupUnits?: Booking[];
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
  user?: {
    id: string;
    name: string;
    department?: string | null;
  } | null;
  serviceType?: 'DROP_OFF' | 'STANDBY';
  notaDinasUrl?: string | null;
  notaDinasFilename?: string | null;
  rejectedReason?: string | null;
  rejectionSeenAt?: string | null;
  createdAt: string;
  etaSeconds?: number | null;
  etaEstimated?: boolean;
  operationalLocation?: {
    id: string;
    name: string;
    code: string;
  } | null;
  vehicle?: {
    id: string;
    plateNumber: string;
    brand: string;
    model: string;
    vehicleType: string;
    status: string;
    homeLocation?: { id: string; name: string; code: string } | null;
    currentLocation?: { id: string; name: string; code: string } | null;
    currentOperationalLocation?: { id: string; name: string; code: string } | null;
  } | null;
  driver?: {
    id: string;
    licenseNumber: string;
    user: {
      id: string;
      name: string;
      phone: string;
    };
  } | null;
}

/**
 * The PIC keeps two separate conversations per booking: one with Admin Dispatch
 * and one with the assigned driver. The driver chat only exists once a driver is
 * assigned. A booking carries a single unread count, so it is shown on the
 * driver chat when there is one and on the admin chat otherwise.
 * honey: one booking-level unread count; split per scope once the API exposes it.
 */
function BookingChatButtons({
  booking,
  adminLabel,
  driverLabel,
  variant = 'compact',
  onOpen,
}: {
  booking: Booking;
  adminLabel: string;
  driverLabel: string;
  variant?: 'compact' | 'full';
  onOpen: (booking: Booking, scope: ChatScope) => void;
}) {
  const hasAdminChat = isAdminChatOpen(booking.status);
  const hasDriver =
    Boolean(booking.driver?.user?.id) && DRIVER_CHAT_STATUSES.includes(booking.status);

  if (!hasAdminChat && !hasDriver) {
    return null;
  }

  const unread = booking.unreadChatCount ?? 0;
  const full = variant === 'full';

  const buttonClass = `inline-flex items-center rounded-lg border border-slate-200 bg-white text-slate-700 transition-colors hover:border-brand-300 hover:bg-brand-50/40 hover:text-brand-700 cursor-pointer ${
    full ? 'min-h-9 gap-1.5 px-3 text-xs font-semibold' : 'gap-1 px-2 py-1 text-xs font-medium'
  }`;
  const badgeClass =
    'inline-flex min-w-4 items-center justify-center rounded-full bg-brand-600 px-1 py-0.5 text-[10px] font-bold leading-none text-white tabular-nums';

  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {hasAdminChat && (
        <button
          type="button"
          onClick={() => onOpen(booking, 'ADMIN_USER')}
          className={buttonClass}
        >
          <Icon name="users" className="size-3.5" />
          <span>{adminLabel}</span>
          {!hasDriver && unread > 0 && <span className={badgeClass}>{unread}</span>}
        </button>
      )}
      {hasDriver && (
        <button
          type="button"
          onClick={() => onOpen(booking, 'DRIVER_USER')}
          className={buttonClass}
        >
          <Icon name="car" className="size-3.5 text-brand-600" />
          <span>{driverLabel}</span>
          {unread > 0 && <span className={badgeClass}>{unread}</span>}
        </button>
      )}
    </div>
  );
}

function UserBookingsContent() {
  const { locale, t, format } = useTranslation();
  const router = useRouter();
  const searchParams = useSearchParams();
  const { data: session, status } = useSession();

  const [bookings, setBookings] = useState<Booking[]>([]);
  const [locations, setLocations] = useState<LocationOption[]>([]);

  // Instant render (stale-while-revalidate): seed from last-known snapshot on mount
  // so the screen fills immediately; the background fetch below then revalidates.
  useEffect(() => {
    if (status !== 'authenticated') return;
    const timer = setTimeout(() => {
      const cachedLocations = getSnapshot<LocationOption[]>('locations_list');
      if (cachedLocations && cachedLocations.length > 0) setLocations(cachedLocations);
      const cachedBookings = getSnapshot<Booking[]>('user_bookings');
      if (cachedBookings && cachedBookings.length > 0) setBookings(cachedBookings);
    }, 0);
    return () => clearTimeout(timer);
  }, [status]);
  const [totalRecords, setTotalRecords] = useState(0);
  const [bookingSummary, setBookingSummary] = useState<{
    awaitingAdmin: number;
    userSearching: number;
    userActive: number;
    needUpload: number;
    completionReady: number;
  } | null>(null);
  const [totalPages, setTotalPages] = useState(1);
  const [page, setPage] = useState(1);

  // Filters
  const [statusFilter, setStatusFilter] = useState(searchParams.get('status') || '');
  const [locationFilter, setLocationFilter] = useState(
    searchParams.get('locationId') || searchParams.get('location_id') || ''
  );

  const [isLoading, setIsLoading] = useState(true);
  const [apiError, setApiError] = useState<string | null>(null);

  // Detail Drawer
  const { data: chatSession } = useSession();
  const [selectedBooking, setSelectedBooking] = useState<Booking | null>(null);
  const [chatTarget, setChatTarget] = useState<{ booking: Booking; scope: ChatScope } | null>(null);
  const [waitActionBookingId, setWaitActionBookingId] = useState<string | null>(null);
  const [waitFeedbackBanner, setWaitFeedbackBanner] = useState<string | null>(null);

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
      setChatTarget((prev) =>
        prev && prev.booking.id === payload.bookingId
          ? {
              ...prev,
              booking: {
                ...prev.booking,
                ...(payload.waitStatus !== undefined ? { waitStatus: payload.waitStatus } : {}),
                ...(payload.status !== undefined ? { status: payload.status } : {}),
              },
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

  const handleOpenChat = (b: Booking, scope: ChatScope = 'ADMIN_USER') => {
    setChatTarget({ booking: b, scope });
    if (b.unreadChatCount && b.unreadChatCount > 0) {
      setBookings((prev) =>
        prev.map((item) => (item.id === b.id ? { ...item, unreadChatCount: 0 } : item))
      );
    }
  };

  const handleWaitConfirmAction = async (b: Booking, action: 'WILL_WAIT' | 'DECLINE') => {
    setWaitActionBookingId(b.id);
    setApiError(null);
    setWaitFeedbackBanner(null);
    try {
      const res = await fetch(`/api/bookings/${b.id}/wait-status`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action }),
      });
      const json = await res.json().catch(() => null);
      if (!res.ok) {
        setApiError(json?.error?.message || t.userPages.bookings.waitConfirmTitle);
        return;
      }
      applyBookingWaitUpdate({
        bookingId: b.id,
        waitStatus: json?.data?.waitStatus,
        status: json?.data?.status,
      });
      setWaitFeedbackBanner(
        action === 'DECLINE'
          ? t.userPages.bookings.waitDeclinedToast
          : t.userPages.bookings.waitConfirmedToast
      );
    } catch {
      setApiError(t.userPages.bookings.waitConfirmTitle);
    } finally {
      setWaitActionBookingId(null);
    }
  };

  // Cancel Confirmation
  const [cancellingBooking, setCancellingBooking] = useState<Booking | null>(null);
  const [cancelReason, setCancelReason] = useState('');
  const [isCancelling, setIsCancelling] = useState(false);

  // Create Booking Modal
  const [isCreateOpen, setIsCreateOpen] = useState(false);

  // Upload Nota Dinas Modal
  const [uploadBooking, setUploadBooking] = useState<Booking | null>(null);
  const [uploadFile, setUploadFile] = useState<File | null>(null);
  const [isUploading, setIsUploading] = useState(false);
  const uploadingRef = useRef(false);
  const [uploadError, setUploadError] = useState<string | null>(null);

  // Fetch locations (5-minute cached client fetch with offline fallback)
  useEffect(() => {
    if (status !== 'authenticated') return;
    let active = true;
    void fetchOperationalLocationsCached().then((list) => {
      if (active) {
        setLocations(list.map((loc) => ({ ...loc, isActive: true })));
      }
    });
    return () => {
      active = false;
    };
  }, [status]);

  const syncUrlParams = useCallback((newParams: Record<string, string>) => {
    const params = new URLSearchParams(searchParams.toString());
    Object.entries(newParams).forEach(([k, v]) => {
      if (v) params.set(k, v);
      else params.delete(k);
    });
    if (params.toString() !== searchParams.toString()) {
      router.replace(`/user/bookings?${params.toString()}`);
    }
  }, [router, searchParams]);

  const mergePendingOffline = useCallback((list: Booking[]): Booking[] => {
    let pending: Booking[] = [];
    try {
      pending = getOfflineQueue()
        .filter((item) => item.type === 'USER_CREATE_BOOKING')
        .map((item) => {
          const p = (item.payload ?? {}) as Partial<Booking>;
          const createdAt = item.createdAt
            ? new Date(item.createdAt).toISOString()
            : new Date().toISOString();
          return {
            id: item.id,
            bookingNumber: `OFFLINE-${String(item.id).slice(0, 8).toUpperCase()}`,
            pickupLocation: p.pickupLocation ?? '',
            destination: p.destination ?? '',
            departureAt: p.departureAt ?? createdAt,
            expectedReturnAt: p.expectedReturnAt ?? createdAt,
            passengerCount: Number(p.passengerCount) || 1,
            purpose: p.purpose ?? '',
            notes: p.notes ?? null,
            status: 'OFFLINE_PENDING',
            serviceType: p.serviceType,
            createdAt,
          } as Booking;
        });
    } catch {
      pending = [];
    }
    return [...pending, ...list];
  }, []);

  const currentUserId = session?.user?.id;
  const fetchBookings = useCallback(async (targetPage = 1) => {
    setIsLoading(true);
    setApiError(null);

    const applySnapshot = () => {
      const cached = getSnapshot<Booking[]>('user_bookings');
      const list: Booking[] = cached && cached.length > 0 ? cached : [];
      setBookings(mergePendingOffline(list));
      setTotalRecords(list.length);
      setTotalPages(1);
      setPage(targetPage);
    };

    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      applySnapshot();
      setIsLoading(false);
      return;
    }

    try {
      const params = new URLSearchParams({
        page: String(targetPage),
        limit: '50',
      });
      if (statusFilter) params.set('status', statusFilter);
      if (locationFilter) params.set('locationId', locationFilter);

      const res = await fetch(`/api/bookings?${params.toString()}`);
      if (res.ok) {
        const json = await safeJson<{
          data?: Booking[];
          summary?: {
            awaitingAdmin: number;
            userSearching: number;
            userActive: number;
            needUpload: number;
            completionReady: number;
          };
          pagination?: { total?: number; totalPages?: number };
        }>(res);
        const rawList: Booking[] = json?.data || [];
        const localSeenSet = new Set(currentUserId ? getSeenRejectedIds(currentUserId) : []);
        const list = rawList.map((b) =>
          b.status === 'REJECTED' && !b.rejectionSeenAt && localSeenSet.has(b.id)
            ? { ...b, rejectionSeenAt: new Date().toISOString() }
            : b
        );
        saveSnapshot('user_bookings', list);
        setBookings(mergePendingOffline(list));
        setBookingSummary(json?.summary ?? null);
        setTotalRecords(json?.pagination?.total ?? list.length);
        setTotalPages(json?.pagination?.totalPages ?? 1);
        setPage(targetPage);
      } else {
        setApiError(await readErrorMessage(res, t.userPages.bookings.failedLoad));
      }
    } catch {
      applySnapshot();
    } finally {
      setIsLoading(false);
    }
  }, [statusFilter, locationFilter, currentUserId, mergePendingOffline, t.userPages.bookings.failedLoad]);

  const acknowledgeRejectedBooking = async (booking: Booking) => {
    if (booking.status !== 'REJECTED' || booking.rejectionSeenAt) return;
    const userId = session?.user?.id;
    const seenTimestamp = new Date().toISOString();

    if (userId) {
      markRejectedSeenLocally(userId, booking.id);
    }
    setBookings((prev) =>
      prev.map((b) => (b.id === booking.id ? { ...b, rejectionSeenAt: seenTimestamp } : b))
    );
    setSelectedBooking((prev) =>
      prev && prev.id === booking.id ? { ...prev, rejectionSeenAt: seenTimestamp } : prev
    );

    try {
      const res = await fetch('/api/user/bookings/action-required', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ bookingId: booking.id }),
      });
      if (res.ok) {
        if (userId) clearPendingRejectedAcks(userId, [booking.id]);
        const json = await res.json().catch(() => null);
        const nextCount = typeof json?.data?.count === 'number' ? json.data.count : undefined;
        window.dispatchEvent(
          nextCount !== undefined
            ? new CustomEvent('bookings:changed', { detail: { count: nextCount } })
            : new Event('bookings:changed')
        );
        return;
      }
    } catch {
      // Offline / network failure falls back to pending local sync
    }

    if (userId) {
      enqueuePendingRejectedAck(userId, booking.id);
    }
    window.dispatchEvent(new Event('bookings:changed'));
  };

  const handleOpenBookingDetails = (booking: Booking) => {
    setSelectedBooking(booking);
    void acknowledgeRejectedBooking(booking);
  };

  const uploadTargetId = searchParams.get('upload');

  useEffect(() => {
    if (!uploadTargetId || bookings.length === 0) return;
    const target = bookings.find((b) => b.id === uploadTargetId && b.status === 'PENDING_COMPLETION');
    if (!target) return;
    const timer = setTimeout(() => {
      setUploadBooking(target);
      syncUrlParams({ upload: '' });
    }, 0);
    return () => clearTimeout(timer);
  }, [uploadTargetId, bookings, syncUrlParams]);

  useEffect(() => {
    const timer = setTimeout(() => {
      void fetchBookings(1);
      syncUrlParams({
        status: statusFilter,
        locationId: locationFilter,
      });
    }, 0);
    return () => clearTimeout(timer);
  }, [fetchBookings, syncUrlParams, statusFilter, locationFilter]);

  // Re-sync when offline actions are flushed or the device comes back online
  useEffect(() => {
    if (typeof window === 'undefined') return;

    const handleSync = async () => {
      const userId = session?.user?.id;
      if (userId) {
        const pendingAckIds = getPendingRejectedAcks(userId);
        if (pendingAckIds.length > 0) {
          try {
            const ackRes = await fetch('/api/user/bookings/action-required', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ bookingIds: pendingAckIds }),
            });
            if (ackRes.ok) {
              clearPendingRejectedAcks(userId, pendingAckIds);
            }
          } catch {
            // Keep pending acks for next online retry
          }
        }
      }
      processOfflineQueue()
        .then(() => {
          void fetchBookings(1);
          window.dispatchEvent(new Event('bookings:changed'));
        })
        .catch(() => {
          // non-fatal: retry on next online/sync event
        });
    };

    window.addEventListener('offline-sync:complete', handleSync);
    window.addEventListener('online', handleSync);
    return () => {
      window.removeEventListener('offline-sync:complete', handleSync);
      window.removeEventListener('online', handleSync);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session?.user?.id]);

  const handleCancelConfirm = async () => {
    if (!cancellingBooking) return;
    setIsCancelling(true);
    try {
      const cancellableUnits =
        cancellingBooking.groupUnits && cancellingBooking.groupUnits.length > 1
          ? cancellingBooking.groupUnits.filter((u) =>
              ['PENDING', 'SEARCHING_DRIVER', 'DRIVER_NOTIFIED', 'DRIVER_ASSIGNED'].includes(u.status)
            )
          : [cancellingBooking];

      const targets = cancellableUnits.length > 0 ? cancellableUnits : [cancellingBooking];
      let firstError: string | null = null;
      const cancelledIds: string[] = [];

      for (const unit of targets) {
        const res = await fetch(`/api/bookings/${unit.id}/cancel`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ reason: cancelReason || undefined }),
        });
        if (res.ok) {
          cancelledIds.push(unit.id);
        } else if (!firstError) {
          const err = await res.json().catch(() => null);
          firstError = err?.error?.message || t.userPages.bookings.failedCancel;
        }
      }

      if (cancelledIds.length > 0) {
        const cancelledSet = new Set(cancelledIds);
        setBookings((prev) => prev.filter((b) => !cancelledSet.has(b.id)));
        const cached = getSnapshot<Booking[]>('user_bookings');
        if (cached && cached.length > 0) {
          saveSnapshot(
            'user_bookings',
            cached.filter((b) => !cancelledSet.has(b.id)),
          );
        }
        setCancellingBooking(null);
        setCancelReason('');
        fetchBookings(page);
        window.dispatchEvent(new Event('bookings:changed'));
      }
      if (firstError) {
        setApiError(firstError);
      }
    } catch {
      setApiError(t.userPages.bookings.networkCancelError);
    } finally {
      setIsCancelling(false);
    }
  };

  const handleUploadNotaDinas = async () => {
    if (!uploadBooking || !uploadFile || uploadingRef.current) return;
    uploadingRef.current = true;
    setIsUploading(true);
    setUploadError(null);
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 30_000);
    try {
      const formData = new FormData();
      formData.append('file', uploadFile);

      const res = await fetch(`/api/bookings/${uploadBooking.id}/nota-dinas`, {
        method: 'POST',
        body: formData,
        signal: controller.signal,
      });

      let json: { success?: boolean; message?: string; error?: { message?: string }; data?: Partial<Booking> & { id?: string } } | null = null;
      try {
        json = await res.json();
      } catch {
        // Non-JSON response (e.g. gateway timeout or proxy HTML)
      }

      if (!res.ok || json?.success === false) {
        const errorMsg =
          json?.message ||
          json?.error?.message ||
          (res.status === 413
            ? t.userPages.bookings.uploadSizeError
            : res.status === 404
            ? t.userPages.bookings.uploadNotFoundError
            : res.status === 403
            ? t.userPages.bookings.uploadForbiddenError
            : res.status >= 500
            ? format(t.userPages.bookings.uploadServerError, { status: res.status })
            : format(t.userPages.bookings.uploadGenericError, {
                status: res.status,
                statusText: res.statusText || 'Error',
              }));
        setUploadError(errorMsg);
        return;
      }

      const updated = json?.data;
      if (updated?.id) {
        const updatedId = updated.id;
        const targetGroupId = uploadBooking.bookingGroupId;
        setBookings((prev) =>
          prev.map((b) => {
            const matches =
              b.id === updatedId || (targetGroupId && b.bookingGroupId === targetGroupId);
            if (!matches) return b;
            return {
              ...b,
              notaDinasUrl: updated.notaDinasUrl ?? b.notaDinasUrl,
              notaDinasFilename: updated.notaDinasFilename ?? b.notaDinasFilename,
              rejectedReason: null,
              groupUnits: b.groupUnits?.map((u) => ({
                ...u,
                notaDinasUrl: updated.notaDinasUrl ?? u.notaDinasUrl,
                notaDinasFilename: updated.notaDinasFilename ?? u.notaDinasFilename,
                rejectedReason: null,
              })),
            };
          })
        );
        if (selectedBooking) {
          const matchesSelected =
            selectedBooking.id === updatedId ||
            (targetGroupId && selectedBooking.bookingGroupId === targetGroupId);
          if (matchesSelected) {
            setSelectedBooking((prev) =>
              prev
                ? {
                    ...prev,
                    notaDinasUrl: updated.notaDinasUrl ?? prev.notaDinasUrl,
                    notaDinasFilename: updated.notaDinasFilename ?? prev.notaDinasFilename,
                    rejectedReason: null,
                    groupUnits: prev.groupUnits?.map((u) => ({
                      ...u,
                      notaDinasUrl: updated.notaDinasUrl ?? u.notaDinasUrl,
                      notaDinasFilename: updated.notaDinasFilename ?? u.notaDinasFilename,
                      rejectedReason: null,
                    })),
                  }
                : null
            );
          }
        }
      }
      void fetchBookings(page);
      window.dispatchEvent(new Event('bookings:changed'));
      setUploadBooking(null);
      setUploadFile(null);
    } catch (err: unknown) {
      console.error('[Upload Nota Dinas UI Error]:', err);
      setUploadError(
        err instanceof Error && err.name === 'AbortError'
          ? 'Unggahan Nota Dinas timeout. Periksa koneksi lalu coba lagi.'
          : err instanceof Error
            ? err.message
            : t.userPages.bookings.uploadNetworkError
      );
    } finally {
      clearTimeout(timeoutId);
      uploadingRef.current = false;
      setIsUploading(false);
    }
  };

  const displayedBookings = React.useMemo(() => {
    const grouped = new Map<string, Booking[]>();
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
        units.find((u) => u.status === 'PENDING_COMPLETION' && !u.notaDinasUrl) ??
        units.find((u) => u.status === 'PENDING_COMPLETION') ??
        units.find((u) => u.waitStatus === 'ASKED') ??
        units[0];
      return {
        ...representative,
        groupUnits: units.length > 1 ? units : undefined,
      };
    });
  }, [bookings]);

  const columns: Column<Booking>[] = [
    {
      header: t.userPages.bookings.colBookingNumber,
      accessorKey: 'bookingNumber',
      cell: (b) => {
        const unitCount = b.groupUnits?.length ?? b.totalUnits ?? 1;
        return (
          <div>
            <span className="font-mono text-sm font-semibold tabular-nums text-slate-900">
              {unitCount > 1 ? b.groupCode || b.bookingNumber : b.bookingNumber}
            </span>
            <div className="mt-1 flex flex-wrap items-center gap-1">
              {unitCount > 1 && (
                <span className="rounded border border-brand-200 bg-brand-50 px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-wide text-brand-700">
                  {format(t.userPages.bookings.packageBadge, { count: unitCount })}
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
                <span className="text-[10px] font-medium text-slate-500">
                  {b.operationalLocation.code}
                </span>
              )}
            </div>
          </div>
        );
      },
    },
    {
      header: t.userPages.bookings.colRoute,
      cell: (b) => (
        <div className="min-w-0 md:max-w-[220px]">
          <div className="truncate font-medium text-slate-900">{b.pickupLocation}</div>
          <div className="flex items-center gap-1 truncate text-xs text-slate-500">
            <Icon name="arrow" className="size-3 shrink-0 text-slate-400" />
            <span className="truncate">{b.destination}</span>
          </div>
        </div>
      ),
    },
    {
      header: t.userPages.bookings.colBookedAt,
      cell: (b) => (
        <div className="text-xs tabular-nums">
          <div className="font-medium text-slate-900">
            {formatJakartaDate(b.createdAt, locale, { includeYear: true })}
          </div>
          <div className="text-slate-500">
            {formatJakartaTime(b.createdAt, locale)}
          </div>
          {isLastMinuteBooking(b.createdAt, b.departureAt) && (
            <span
              title={t.userPages.bookings.lastMinuteTooltip}
              className="mt-1 inline-flex items-center rounded border border-warning-200 bg-warning-50 px-1.5 py-0.5 text-[10px] font-semibold text-warning-700"
            >
              {t.userPages.bookings.lastMinuteBadge}
            </span>
          )}
        </div>
      ),
    },
    {
      header: t.userPages.bookings.colDeparture,
      cell: (b) => (
        <div className="text-xs tabular-nums">
          <div className="font-medium text-slate-900">
            {formatJakartaDate(b.departureAt, locale)}
          </div>
          <div className="text-slate-500">
            {formatJakartaTime(b.departureAt, locale)}
          </div>
        </div>
      ),
    },
    {
      header: t.userPages.bookings.colVehicle,
      cell: (b) => {
        const units = b.groupUnits && b.groupUnits.length > 1 ? b.groupUnits : null;
        if (units) {
          return (
            <div className="space-y-1">
              {units.map((u, idx) => (
                <div key={u.id} className="flex flex-wrap items-center gap-1.5 text-[11px]">
                  <span className="rounded bg-slate-100 px-1 py-0.5 font-mono text-[10px] font-semibold text-slate-600">
                    {format(t.userPages.bookings.unitShortLabel, { index: u.unitIndex ?? idx + 1 })}
                  </span>
                  {u.vehicle ? (
                    <span className="font-mono font-semibold tabular-nums text-slate-900">
                      {u.vehicle.plateNumber}
                    </span>
                  ) : (
                    <span className="italic text-slate-400">{t.userPages.bookings.unassignedVehicle}</span>
                  )}
                  {u.driver?.user?.name && (
                    <span className="text-slate-500">· {u.driver.user.name}</span>
                  )}
                </div>
              ))}
            </div>
          );
        }
        return b.vehicle ? (
          <div>
            <div className="font-mono text-xs font-semibold tabular-nums text-slate-900">{b.vehicle.plateNumber}</div>
            <div className="text-[11px] text-slate-500">{b.vehicle.brand}</div>
          </div>
        ) : (
          <span className="text-xs italic text-slate-400">{t.userPages.bookings.unassignedVehicle}</span>
        );
      },
    },
    {
      header: t.userPages.bookings.colStatus,
      cell: (b) => {
        const etaStr = formatEta(b.etaSeconds, b.etaEstimated, locale);
        return (
          <div className="space-y-1">
            {b.status === 'OFFLINE_PENDING' ? (
              <span className="inline-flex max-w-full items-center rounded border border-warning-200 bg-warning-50 px-2.5 py-0.5 text-[11px] font-semibold uppercase tracking-wide text-warning-700">
                {t.userPages.bookings.offlinePendingBadge}
              </span>
            ) : (
              <StatusBadge status={b.status} hasNotaDinas={Boolean(b.notaDinasUrl)} />
            )}
            {b.waitStatus === 'ASKED' && !['COMPLETED', 'CANCELLED', 'REJECTED'].includes(b.status) && (
              <div
                className="mt-1.5 rounded-lg border border-amber-300 bg-amber-50 p-2 text-left"
                onClick={(e) => e.stopPropagation()}
              >
                <div className="flex items-center gap-1 text-[11px] font-semibold text-amber-900">
                  <Icon name="clock" className="size-3.5 shrink-0 text-amber-700" />
                  <span>{t.userPages.bookings.waitConfirmTitle}</span>
                </div>
                <div className="mt-1.5 flex flex-wrap gap-1.5">
                  <button
                    type="button"
                    disabled={waitActionBookingId === b.id}
                    onClick={() => handleWaitConfirmAction(b, 'WILL_WAIT')}
                    className="inline-flex min-h-7 cursor-pointer items-center gap-1 rounded bg-emerald-600 px-2 py-1 text-[11px] font-semibold text-white transition-colors hover:bg-emerald-700 disabled:opacity-50"
                  >
                    <Icon name="check" className="size-3" />
                    <span>{t.userPages.bookings.willWaitConfirmBtn}</span>
                  </button>
                  <button
                    type="button"
                    disabled={waitActionBookingId === b.id}
                    onClick={() => handleWaitConfirmAction(b, 'DECLINE')}
                    className="inline-flex min-h-7 cursor-pointer items-center gap-1 rounded border border-danger-300 bg-white px-2 py-1 text-[11px] font-semibold text-danger-700 transition-colors hover:bg-danger-50 disabled:opacity-50"
                  >
                    <Icon name="close" className="size-3" />
                    <span>{t.userPages.bookings.declineWaitCancelBtn}</span>
                  </button>
                </div>
              </div>
            )}
            {b.waitStatus === 'WILL_WAIT' && (
              <span className="inline-flex items-center gap-1 rounded border border-emerald-200 bg-emerald-50 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-700">
                <Icon name="check" className="size-3" />
                <span>{t.userPages.bookings.waitStatusWillWaitTag}</span>
              </span>
            )}
            {etaStr && (
              <div className="text-[10px] tabular-nums text-slate-500">
                {format(t.userPages.bookings.etaPrefix, { eta: etaStr })}
              </div>
            )}
          </div>
        );
      },
    },
    {
      header: t.userPages.bookings.colActions,
      cell: (b) => {
        const packageUnits = b.groupUnits && b.groupUnits.length > 1 ? b.groupUnits : [b];
        const canCancel = [
          'PENDING',
          'SEARCHING_DRIVER',
          'DRIVER_NOTIFIED',
          'DRIVER_ASSIGNED',
        ].includes(b.status);

        const trackableUnit = packageUnits.find(
          (u) =>
            Boolean(u.vehicle) &&
            ['DRIVER_ASSIGNED', 'DRIVER_EN_ROUTE', 'ARRIVED', 'IN_PROGRESS'].includes(u.status)
        );
        const notaTargetUnit = packageUnits.find((u) => u.status === 'PENDING_COMPLETION');

        return (
          <div className="flex flex-wrap items-center gap-1.5" onClick={(e) => e.stopPropagation()}>
            {trackableUnit?.vehicle && (
              <Link
                href={`/user/tracking?vehicleId=${trackableUnit.vehicle.id}`}
                prefetch={false}
                className="inline-flex min-h-11 items-center rounded-lg bg-brand-600 px-3.5 text-xs font-semibold text-white transition-colors hover:bg-brand-700"
              >
                {t.userPages.bookings.trackBtn}
              </Link>
            )}
            {notaTargetUnit && (
              <button
                type="button"
                onClick={() => setUploadBooking(notaTargetUnit)}
                className={`inline-flex min-h-11 cursor-pointer items-center rounded-lg px-3.5 text-xs font-semibold transition-colors ${
                  notaTargetUnit.rejectedReason
                    ? 'bg-danger-600 text-white hover:bg-danger-700'
                    : notaTargetUnit.notaDinasUrl
                    ? 'border border-slate-200 bg-white text-slate-700 hover:border-slate-300 hover:bg-slate-50'
                    : 'bg-brand-600 text-white hover:bg-brand-700'
                }`}
              >
                {notaTargetUnit.rejectedReason
                  ? t.userPages.bookings.reviseNotaBtn
                  : notaTargetUnit.notaDinasUrl
                  ? t.userPages.bookings.replaceNotaBtn
                  : t.userPages.bookings.uploadNotaBtn}
              </button>
            )}
            {b.status !== 'OFFLINE_PENDING' && (
              <BookingChatButtons
                booking={b}
                adminLabel={t.userPages.bookings.chatAdminBtn}
                driverLabel={t.userPages.bookings.chatDriverBtn}
                onOpen={handleOpenChat}
              />
            )}
            <button
              type="button"
              onClick={() => handleOpenBookingDetails(b)}
              className="cursor-pointer rounded-lg border border-slate-200 bg-white px-2 py-1 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50"
            >
              {t.userPages.bookings.detailsBtn}
            </button>
            {canCancel && (
              <button
                type="button"
                onClick={() => setCancellingBooking(b)}
                className="cursor-pointer rounded-lg border border-transparent px-2 py-1 text-xs font-medium text-danger-700 transition-colors hover:bg-danger-50"
              >
                {t.userPages.bookings.cancelBtn}
              </button>
            )}
          </div>
        );
      },
    },
  ];

  const pendingCount =
    bookingSummary?.userSearching ??
    bookings.filter((b) =>
      ['PENDING', 'SEARCHING_DRIVER', 'DRIVER_NOTIFIED'].includes(b.status)
    ).length;
  const awaitingAdminCount =
    bookingSummary?.awaitingAdmin ?? bookings.filter((b) => b.status === 'PENDING').length;
  const activeCount =
    bookingSummary?.userActive ??
    bookings.filter((b) =>
      ['DRIVER_ASSIGNED', 'DRIVER_EN_ROUTE', 'ARRIVED', 'IN_PROGRESS'].includes(b.status)
    ).length;
  // Split by upload state. Rejected notas count as the user's action (they must
  // re-upload), so a rejection never inflates the "awaiting verification" side.
  const needUploadCount =
    bookingSummary?.needUpload ??
    bookings.filter(
      (b) => b.status === 'PENDING_COMPLETION' && (!b.notaDinasUrl || b.rejectedReason)
    ).length;
  const awaitingVerifyCount =
    bookingSummary?.completionReady ??
    bookings.filter(
      (b) => b.status === 'PENDING_COMPLETION' && Boolean(b.notaDinasUrl) && !b.rejectedReason
    ).length;

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="mb-7 flex flex-col gap-6 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-slate-900">{t.userPages.bookings.heading}</h1>
          <p className="mt-1 text-xs leading-relaxed text-slate-500">{t.userPages.bookings.description}</p>
        </div>
        <button
          type="button"
          onClick={() => setIsCreateOpen(true)}
          className="inline-flex min-h-11 cursor-pointer items-center gap-1.5 self-start rounded-lg bg-brand-600 px-3.5 text-xs font-semibold text-white transition-colors hover:bg-brand-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-700 sm:self-auto"
        >
          <Icon name="plus" className="size-4" />
          <span>{t.userPages.bookings.newBookingBtn}</span>
        </button>
      </div>

      {/* Summary strip */}
      <div className="grid grid-cols-1 gap-3 min-[360px]:grid-cols-2 lg:grid-cols-4">
        <div className="rounded-xl border border-slate-200 bg-white p-4">
          <p className="text-[10px] font-medium uppercase tracking-wider text-slate-500">{t.userPages.bookings.statTotal}</p>
          <p className="mt-1 text-xl font-semibold tabular-nums text-slate-900">{totalRecords}</p>
        </div>
        <div className="rounded-xl border border-slate-200 bg-white p-4">
          <p className="text-[10px] font-medium uppercase tracking-wider text-slate-500">{t.userPages.bookings.statSearching}</p>
          <p className="mt-1 text-xl font-semibold tabular-nums text-warning-600">{pendingCount}</p>
          {awaitingAdminCount > 0 && (
            <p className="mt-1 text-[10px] font-medium tabular-nums leading-relaxed text-slate-400">
              {format(t.userPages.bookings.awaitingAdminSub, { count: awaitingAdminCount })}
            </p>
          )}
        </div>
        <div className="rounded-xl border border-slate-200 bg-white p-4">
          <p className="text-[10px] font-medium uppercase tracking-wider text-slate-500">{t.userPages.bookings.statActive}</p>
          <p className="mt-1 text-xl font-semibold tabular-nums text-brand-600">{activeCount}</p>
        </div>
        <div className="rounded-xl border border-slate-200 bg-white p-4">
          <p className="text-[10px] font-medium uppercase tracking-wider text-slate-500">{t.userPages.bookings.statNeedNota}</p>
          <p className="mt-1 text-xl font-semibold tabular-nums text-slate-900">{needUploadCount}</p>
          {awaitingVerifyCount > 0 && (
            <p className="mt-1 text-[10px] font-medium tabular-nums leading-relaxed text-slate-400">
              {format(t.userPages.bookings.awaitingVerifyNote, { count: awaitingVerifyCount })}
            </p>
          )}
        </div>
      </div>

      {apiError && <ErrorBanner message={apiError} onDismiss={() => setApiError(null)} />}

      {/* Filters */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white p-4">
        <div className="flex w-full min-w-0 flex-wrap items-center gap-2.5 sm:w-auto sm:gap-3">
          {/* Location filter */}
          <div className="flex w-full min-w-0 items-center gap-1.5 sm:w-auto">
            <span className="shrink-0 text-[10px] font-medium uppercase tracking-wider text-slate-500">{t.userPages.bookings.locationLabel}</span>
            <select
              value={locationFilter}
              onChange={(e) => setLocationFilter(e.target.value)}
              className="min-h-9 h-9 w-full min-w-0 max-w-full cursor-pointer rounded-lg border border-slate-300 bg-white px-2.5 !py-1 text-xs text-slate-800 transition-colors focus:border-brand-500 focus:outline-none focus:ring-3 focus:ring-brand-500/15 sm:w-auto"
            >
              <option value="">{t.userPages.bookings.allLocations}</option>
              {locations.map((loc) => (
                <option key={loc.id} value={loc.id}>
                  {loc.name} ({loc.code})
                </option>
              ))}
            </select>
          </div>

          {/* Status filter */}
          <div className="flex w-full min-w-0 items-center gap-1.5 sm:w-auto">
            <span className="shrink-0 text-[10px] font-medium uppercase tracking-wider text-slate-500">{t.userPages.bookings.statusLabel}</span>
            <select
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
              className="min-h-9 h-9 w-full min-w-0 max-w-full cursor-pointer rounded-lg border border-slate-300 bg-white px-2.5 !py-1 text-xs text-slate-800 transition-colors focus:border-brand-500 focus:outline-none focus:ring-3 focus:ring-brand-500/15 sm:w-auto"
            >
              <option value="">{t.userPages.bookings.allStatuses}</option>
              <option value="PENDING">{translateStatus(locale, 'PENDING')}</option>
              <option value="SEARCHING_DRIVER">{translateStatus(locale, 'SEARCHING_DRIVER')}</option>
              <option value="DRIVER_NOTIFIED">{translateStatus(locale, 'DRIVER_NOTIFIED')}</option>
              <option value="DRIVER_ASSIGNED">{translateStatus(locale, 'DRIVER_ASSIGNED')}</option>
              <option value="DRIVER_EN_ROUTE">{translateStatus(locale, 'DRIVER_EN_ROUTE')}</option>
              <option value="ARRIVED">{translateStatus(locale, 'ARRIVED')}</option>
              <option value="IN_PROGRESS">{translateStatus(locale, 'IN_PROGRESS')}</option>
              <option value="PENDING_COMPLETION">{translateStatus(locale, 'PENDING_COMPLETION', false)}</option>
              <option value="COMPLETED">{translateStatus(locale, 'COMPLETED')}</option>
              <option value="NO_DRIVER_AVAILABLE">{translateStatus(locale, 'NO_DRIVER_AVAILABLE')}</option>
              <option value="ADMIN_INTERVENTION">{translateStatus(locale, 'ADMIN_INTERVENTION')}</option>
              <option value="REJECTED">{translateStatus(locale, 'REJECTED')}</option>
              <option value="CANCELLED">{translateStatus(locale, 'CANCELLED')}</option>
            </select>
          </div>
        </div>
      </div>

      {waitFeedbackBanner && (
        <div className="mb-4 flex items-center justify-between gap-2 rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-2.5 text-xs font-medium text-emerald-800">
          <div className="flex items-center gap-2">
            <Icon name="check" className="size-4 shrink-0 text-emerald-600" />
            <span>{waitFeedbackBanner}</span>
          </div>
          <button
            type="button"
            onClick={() => setWaitFeedbackBanner(null)}
            className="cursor-pointer rounded p-1 text-emerald-700 hover:bg-emerald-100"
            aria-label={t.common.close}
          >
            <Icon name="close" className="size-3.5" />
          </button>
        </div>
      )}

      {/* Table */}
      <DataTable
        columns={columns}
        data={displayedBookings}
        isLoading={isLoading}
        onRowClick={(b) => handleOpenBookingDetails(b)}
        emptyMessage={t.userPages.bookings.emptyMessage}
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
        title={selectedBooking ? format(t.userPages.bookings.drawerTitle, { number: selectedBooking.bookingNumber }) : t.userPages.bookings.drawerFallbackTitle}
        description={
          selectedBooking
            ? format(t.userPages.bookings.drawerCreated, {
                date: formatBookingDateTime(selectedBooking.createdAt, locale),
              })
            : ''
        }
        footer={
          selectedBooking && (
            <div className="flex w-full flex-col items-stretch gap-2 sm:flex-row sm:items-center sm:justify-between">
              <div className="flex flex-wrap items-center gap-2">
                {['DRIVER_ASSIGNED', 'DRIVER_EN_ROUTE', 'ARRIVED', 'IN_PROGRESS'].includes(
                  selectedBooking.status
                ) &&
                  selectedBooking.vehicle && (
                    <Link
                      href={`/user/tracking?vehicleId=${selectedBooking.vehicle.id}`}
                      prefetch={false}
                      className="inline-flex min-h-9 items-center rounded-lg bg-brand-600 px-3.5 text-xs font-semibold text-white transition-colors hover:bg-brand-700"
                    >
                      {t.userPages.bookings.trackLiveBtn}
                    </Link>
                  )}
                {(() => {
                  const packageUnits =
                    selectedBooking.groupUnits && selectedBooking.groupUnits.length > 1
                      ? selectedBooking.groupUnits
                      : [selectedBooking];
                  const notaTargetUnit = packageUnits.find((u) => u.status === 'PENDING_COMPLETION');
                  return (
                    notaTargetUnit && (
                      <button
                        type="button"
                        onClick={() => {
                          setUploadBooking(notaTargetUnit);
                        }}
                        className={`inline-flex min-h-9 cursor-pointer items-center gap-1.5 rounded-lg px-3.5 text-xs font-semibold text-white transition-colors ${
                          notaTargetUnit.rejectedReason
                            ? 'bg-danger-600 hover:bg-danger-700'
                            : 'bg-brand-600 hover:bg-brand-700'
                        }`}
                      >
                        <Icon name="download" className="size-3.5 rotate-180" />
                        <span>
                          {notaTargetUnit.rejectedReason
                            ? t.userPages.bookings.reviseNotaFullBtn
                            : notaTargetUnit.notaDinasUrl
                            ? t.userPages.bookings.replaceNotaFullBtn
                            : t.userPages.bookings.uploadNotaFullBtn}
                        </span>
                      </button>
                    )
                  );
                })()}
                {selectedBooking.status !== 'OFFLINE_PENDING' && (
                  <BookingChatButtons
                    booking={selectedBooking}
                    adminLabel={t.userPages.bookings.chatAdminBtn}
                    driverLabel={t.userPages.bookings.chatDriverBtn}
                    variant="full"
                    onOpen={handleOpenChat}
                  />
                )}
              </div>
              {[
                'PENDING',
                'SEARCHING_DRIVER',
                'DRIVER_NOTIFIED',
                'DRIVER_ASSIGNED',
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
                  {t.userPages.bookings.cancelBookingBtn}
                </button>
              )}
            </div>
          )
        }
      >
        {selectedBooking && (
          <div className="space-y-4 text-sm">
            {selectedBooking.waitStatus === 'ASKED' &&
              !['COMPLETED', 'CANCELLED', 'REJECTED'].includes(selectedBooking.status) && (
                <div className="rounded-xl border border-amber-300 bg-amber-50 p-3.5">
                  <div className="flex items-start gap-2">
                    <Icon name="clock" className="mt-0.5 size-4 shrink-0 text-amber-700" />
                    <div className="min-w-0 flex-1">
                      <p className="text-xs font-semibold text-amber-900">
                        {t.userPages.bookings.waitConfirmTitle}
                      </p>
                      <p className="mt-1 text-xs leading-relaxed text-amber-800">
                        {t.userPages.bookings.waitConfirmDesc}
                      </p>
                      <div className="mt-2.5 flex flex-wrap gap-2">
                        <button
                          type="button"
                          disabled={waitActionBookingId === selectedBooking.id}
                          onClick={() => handleWaitConfirmAction(selectedBooking, 'WILL_WAIT')}
                          className="inline-flex min-h-9 cursor-pointer items-center gap-1.5 rounded-lg bg-emerald-600 px-3 text-xs font-semibold text-white transition-colors hover:bg-emerald-700 disabled:opacity-50"
                        >
                          <Icon name="check" className="size-3.5" />
                          <span>{t.userPages.bookings.willWaitConfirmBtn}</span>
                        </button>
                        <button
                          type="button"
                          disabled={waitActionBookingId === selectedBooking.id}
                          onClick={() => handleWaitConfirmAction(selectedBooking, 'DECLINE')}
                          className="inline-flex min-h-9 cursor-pointer items-center gap-1.5 rounded-lg border border-danger-300 bg-white px-3 text-xs font-semibold text-danger-700 transition-colors hover:bg-danger-50 disabled:opacity-50"
                        >
                          <Icon name="close" className="size-3.5" />
                          <span>{t.userPages.bookings.declineWaitCancelBtn}</span>
                        </button>
                      </div>
                    </div>
                  </div>
                </div>
              )}

            {selectedBooking.waitStatus === 'WILL_WAIT' && (
              <div className="flex items-center justify-between gap-2 rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs font-semibold text-emerald-700">
                <div className="flex items-center gap-1.5">
                  <Icon name="check" className="size-4" />
                  <span>{t.userPages.bookings.waitStatusWillWaitTag}</span>
                </div>
                <button
                  type="button"
                  onClick={() => handleOpenChat(selectedBooking, 'ADMIN_USER')}
                  className="cursor-pointer text-xs font-semibold text-brand-700 hover:underline"
                >
                  {t.userPages.bookings.chatAdminBtn}
                </button>
              </div>
            )}

            {/* Dispatch progress visual */}
            <DispatchProgress
              status={selectedBooking.status}
              etaSeconds={selectedBooking.etaSeconds}
              etaEstimated={selectedBooking.etaEstimated}
              hasNotaDinas={Boolean(selectedBooking.notaDinasUrl)}
            />

            {selectedBooking.status === 'REJECTED' && (
              <div className="space-y-1 rounded-xl border border-danger-200 bg-danger-50 p-3 text-xs">
                <div className="flex items-center gap-1.5 font-semibold text-danger-700">
                  <Icon name="close" className="size-3.5 text-danger-600" />
                  <span>{t.userPages.bookings.rejectedBannerTitle}</span>
                </div>
                <p className="text-[11px] leading-relaxed text-danger-700">
                  <span className="font-semibold">{t.userPages.bookings.reasonPrefix}</span>{' '}
                  {selectedBooking.rejectedReason || t.userPages.bookings.noRejectedReason}
                </p>
              </div>
            )}

            {/* Service Type & Operational Hub */}
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-200 bg-slate-50 p-3 text-xs">
              <div>
                <span className="block text-[10px] font-medium uppercase tracking-wider text-slate-500">{t.userPages.bookings.serviceTypeLabel}</span>
                <span
                  className={`mt-1 inline-block rounded border px-2 py-0.5 text-[11px] font-semibold ${
                    selectedBooking.serviceType === 'STANDBY'
                      ? 'border-warning-200 bg-warning-50 text-warning-700'
                      : 'border-brand-200 bg-brand-50 text-brand-700'
                  }`}
                >
                  {selectedBooking.serviceType === 'STANDBY'
                    ? t.userPages.bookings.standbyFullLabel
                    : t.userPages.bookings.dropOffFullLabel}
                </span>
              </div>
              {selectedBooking.operationalLocation && (
                <div className="text-right">
                  <span className="block text-[10px] font-medium uppercase tracking-wider text-slate-500">{t.userPages.bookings.hubLabel}</span>
                  <span className="font-semibold text-slate-900">
                    {selectedBooking.operationalLocation.name} ({selectedBooking.operationalLocation.code})
                  </span>
                </div>
              )}
            </div>

            {/* Multi-Unit Package Breakdown */}
            {selectedBooking.groupUnits && selectedBooking.groupUnits.length > 1 && (
              <div className="space-y-2 rounded-xl border border-slate-200 bg-slate-50 p-3.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-semibold uppercase tracking-wider text-slate-700">
                    {format(t.userPages.bookings.packageUnitsHeading, {
                      count: selectedBooking.groupUnits.length,
                    })}
                  </span>
                  <span className="rounded border border-brand-200 bg-brand-50 px-2 py-0.5 font-mono text-[11px] font-semibold text-brand-700">
                    {selectedBooking.groupCode || selectedBooking.bookingNumber}
                  </span>
                </div>
                <div className="space-y-2">
                  {selectedBooking.groupUnits.map((unit, idx) => {
                    const unitTrackable =
                      Boolean(unit.vehicle) &&
                      ['DRIVER_ASSIGNED', 'DRIVER_EN_ROUTE', 'ARRIVED', 'IN_PROGRESS'].includes(
                        unit.status
                      );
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
                              {format(t.userPages.bookings.unitShortLabel, {
                                index: unit.unitIndex ?? idx + 1,
                              })}
                            </span>
                            <StatusBadge status={unit.status} hasNotaDinas={Boolean(unit.notaDinasUrl)} />
                          </div>
                          <div className="text-[11px] text-slate-600">
                            {unit.vehicle
                              ? `${unit.vehicle.plateNumber} · ${unit.vehicle.brand} ${unit.vehicle.model}`
                              : t.userPages.bookings.unassignedVehicle}
                            {unit.driver?.user?.name ? ` · ${unit.driver.user.name}` : ''}
                          </div>
                        </div>
                        {unitTrackable && unit.vehicle && (
                          <Link
                            href={`/user/tracking?vehicleId=${unit.vehicle.id}`}
                            prefetch={false}
                            className="inline-flex min-h-8 items-center rounded-lg bg-brand-600 px-2.5 text-[11px] font-semibold text-white hover:bg-brand-700"
                          >
                            {t.userPages.bookings.trackBtn}
                          </Link>
                        )}
                      </div>
                    );
                  })}
                </div>
                <p className="text-[11px] font-medium text-slate-600">
                  {format(t.userPages.bookings.sharedNotaInfo, {
                    count: selectedBooking.groupUnits.length,
                  })}
                </p>
              </div>
            )}

            {/* Nota Dinas Section */}
            <div className="space-y-2 rounded-xl border border-slate-200 bg-white p-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-slate-700">
                  <Icon name="bookings" className="size-4 text-brand-600" />
                  <span>{t.userPages.bookings.notaSectionTitle}</span>
                </span>
                <span
                  className={`rounded border px-2 py-0.5 text-[10px] font-medium ${
                    selectedBooking.status !== 'REJECTED' && selectedBooking.rejectedReason
                      ? 'border-danger-200 bg-danger-50 text-danger-700'
                      : selectedBooking.notaDinasUrl
                      ? selectedBooking.status === 'PENDING_COMPLETION'
                        ? 'border-sky-200 bg-sky-50 text-sky-700 dark:border-sky-500/20 dark:bg-sky-500/10 dark:text-sky-400'
                        : 'border-success-200 bg-success-50 text-success-700'
                      : 'border-warning-200 bg-warning-50 text-warning-700'
                  }`}
                >
                  {selectedBooking.status !== 'REJECTED' && selectedBooking.rejectedReason
                    ? t.userPages.bookings.notaStatusRejected
                    : selectedBooking.notaDinasUrl
                    ? selectedBooking.status === 'PENDING_COMPLETION'
                      ? t.userPages.bookings.notaStatusPendingVerify
                      : t.userPages.bookings.notaStatusAttached
                    : t.userPages.bookings.notaStatusMissing}
                </span>
              </div>

              {selectedBooking.status !== 'REJECTED' && selectedBooking.rejectedReason && (
                <div className="space-y-1 rounded-lg border border-danger-200 bg-danger-50 p-2.5 text-xs">
                  <div className="flex items-center gap-1.5 font-semibold text-danger-700">
                    <Icon name="close" className="size-3.5 text-danger-600" />
                    <span>{t.userPages.bookings.notaRejectedAdminTitle}</span>
                  </div>
                  <p className="text-[11px] leading-relaxed text-danger-700">
                    <span className="font-semibold">{t.userPages.bookings.reasonPrefix}</span> {selectedBooking.rejectedReason}
                  </p>
                  <p className="text-[10px] text-slate-500">
                    {t.userPages.bookings.notaRejectedAdminHint}
                  </p>
                </div>
              )}

              {selectedBooking.notaDinasUrl ? (
                <div className="space-y-1.5 pt-1 text-xs">
                  <p className="truncate text-[11px] text-slate-600">
                    {t.userPages.bookings.filePrefix} <span className="font-semibold text-slate-900">{selectedBooking.notaDinasFilename || 'nota-dinas.pdf'}</span>
                  </p>
                  {selectedBooking.status === 'PENDING_COMPLETION' && !selectedBooking.rejectedReason && (
                    <p className="flex items-start gap-1.5 rounded-lg border border-sky-200 bg-sky-50 px-2.5 py-2 text-[11px] font-medium leading-relaxed text-sky-700 dark:border-sky-500/20 dark:bg-sky-500/10 dark:text-sky-400">
                      <Icon name="clock" className="mt-px size-3.5 shrink-0" />
                      <span>{t.userPages.bookings.notaUploadedWaiting}</span>
                    </p>
                  )}
                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    <a
                      href={`/api/bookings/${selectedBooking.id}/nota-dinas/download`}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex min-h-9 items-center gap-1 rounded-lg border border-slate-200 bg-white px-3 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50"
                    >
                      <Icon name="download" className="size-3.5" />
                      <span>{t.userPages.bookings.viewDownloadDocBtn}</span>
                    </a>
                    {(() => {
                      const packageUnits =
                        selectedBooking.groupUnits && selectedBooking.groupUnits.length > 1
                          ? selectedBooking.groupUnits
                          : [selectedBooking];
                      const notaTargetUnit = packageUnits.find(
                        (u) => u.status === 'PENDING_COMPLETION'
                      );
                      return (
                        notaTargetUnit && (
                          <button
                            type="button"
                            onClick={() => setUploadBooking(notaTargetUnit)}
                            className="cursor-pointer rounded-lg px-2.5 py-1 text-xs font-semibold text-brand-600 underline-offset-2 transition-colors hover:text-brand-700 hover:underline"
                          >
                            {notaTargetUnit.rejectedReason
                              ? t.userPages.bookings.uploadRevisionBtn
                              : t.userPages.bookings.reuploadBtn}
                          </button>
                        )
                      );
                    })()}
                  </div>
                </div>
              ) : (
                <div className="space-y-2 pt-1 text-xs">
                  {(() => {
                    const packageUnits =
                      selectedBooking.groupUnits && selectedBooking.groupUnits.length > 1
                        ? selectedBooking.groupUnits
                        : [selectedBooking];
                    const notaTargetUnit = packageUnits.find(
                      (u) => u.status === 'PENDING_COMPLETION'
                    );
                    return (
                      <>
                        <p className="text-[11px] leading-relaxed text-slate-600">
                          {notaTargetUnit
                            ? t.userPages.bookings.tripFinishedNeedNota
                            : t.userPages.bookings.noNotaAttached}
                        </p>
                        {notaTargetUnit && (
                          <button
                            type="button"
                            onClick={() => setUploadBooking(notaTargetUnit)}
                            className="inline-flex min-h-9 cursor-pointer items-center gap-1.5 rounded-lg bg-brand-600 px-3 text-xs font-semibold text-white transition-colors hover:bg-brand-700"
                          >
                            <Icon name="download" className="size-3.5 rotate-180" />
                            <span>{t.userPages.bookings.uploadNotaNowBtn}</span>
                          </button>
                        )}
                      </>
                    );
                  })()}
                </div>
              )}
            </div>

            {/* Route details */}
            <div className="space-y-2 rounded-xl border border-slate-200 bg-white p-3 text-xs">
              <div>
                <span className="block text-[10px] font-medium uppercase tracking-wider text-slate-500">{t.userPages.bookings.pickupLabel}</span>
                <span className="font-medium text-slate-900">{selectedBooking.pickupLocation}</span>
              </div>
              <div className="border-t border-slate-200 pt-2">
                <span className="block text-[10px] font-medium uppercase tracking-wider text-slate-500">{t.userPages.bookings.destinationLabel}</span>
                <span className="font-medium text-slate-900">{selectedBooking.destination}</span>
              </div>
            </div>

            {/* Trip Schedule & Purpose */}
            <div className="grid grid-cols-1 gap-3 border-b border-slate-200 pb-3 text-xs sm:grid-cols-2">
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 bg-slate-50/70 px-3 py-2 sm:col-span-2">
                <div>
                  <span className="block text-[10px] font-medium uppercase tracking-wider text-slate-500">{t.userPages.bookings.bookedAtLabel}</span>
                  <span className="font-medium tabular-nums text-slate-900">
                    {formatBookingDateTime(selectedBooking.createdAt, locale)}
                  </span>
                </div>
                {isLastMinuteBooking(selectedBooking.createdAt, selectedBooking.departureAt) && (
                  <span
                    title={t.userPages.bookings.lastMinuteTooltip}
                    className="inline-flex items-center rounded border border-warning-200 bg-warning-50 px-2 py-0.5 text-[10px] font-semibold text-warning-700"
                  >
                    {t.userPages.bookings.lastMinuteBadge}
                  </span>
                )}
              </div>
              <div>
                <span className="block text-[10px] font-medium uppercase tracking-wider text-slate-500">{t.userPages.bookings.departureLabel}</span>
                <span className="font-medium tabular-nums text-slate-900">
                  {formatBookingDateTime(selectedBooking.departureAt, locale)}
                </span>
              </div>
              <div>
                <span className="block text-[10px] font-medium uppercase tracking-wider text-slate-500">{t.userPages.bookings.expectedReturnLabel}</span>
                <span className="font-medium tabular-nums text-slate-900">
                  {formatBookingDateTime(selectedBooking.expectedReturnAt, locale)}
                </span>
              </div>
              <div>
                <span className="block text-[10px] font-medium uppercase tracking-wider text-slate-500">{t.userPages.bookings.passengersLabel}</span>
                <span className="font-medium tabular-nums text-slate-900">
                  {format(t.userPages.bookings.passengersCount, { count: selectedBooking.passengerCount })}
                </span>
                {selectedBooking.passengerName && (
                  <span className="mt-0.5 block text-[11px] text-slate-600">
                    {selectedBooking.passengerName}
                    {selectedBooking.passengerPhone ? ` (${selectedBooking.passengerPhone})` : ''}
                  </span>
                )}
              </div>
              <div>
                <span className="block text-[10px] font-medium uppercase tracking-wider text-slate-500">{t.userPages.bookings.purposeLabel}</span>
                <span className="font-medium text-slate-900">{selectedBooking.purpose}</span>
              </div>
            </div>

            {/* Vehicle info */}
            {selectedBooking.vehicle && (
              <div className="space-y-1.5 rounded-xl border border-slate-200 bg-white p-3 text-xs">
                <span className="block text-[10px] font-medium uppercase tracking-wider text-slate-500">{t.userPages.bookings.assignedAssetLabel}</span>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="min-w-0">
                    <span className="font-mono font-semibold tabular-nums text-slate-900">
                      {selectedBooking.vehicle.plateNumber}
                    </span>
                    <span className="ml-2 text-slate-600">
                      {selectedBooking.vehicle.brand} {selectedBooking.vehicle.model}
                    </span>
                  </div>
                  <StatusBadge status={selectedBooking.vehicle.status} />
                </div>
                <div className="flex flex-wrap items-center gap-1.5 pt-1">
                  {selectedBooking.vehicle.homeLocation && (
                    <LocationBadge
                      type="home"
                      name={selectedBooking.vehicle.homeLocation.name}
                      code={selectedBooking.vehicle.homeLocation.code}
                    />
                  )}
                  {(selectedBooking.vehicle.currentLocation ||
                    selectedBooking.vehicle.currentOperationalLocation) && (
                    <LocationBadge
                      type="current"
                      name={
                        (
                          selectedBooking.vehicle.currentLocation ||
                          selectedBooking.vehicle.currentOperationalLocation
                        )?.name
                      }
                      code={
                        (
                          selectedBooking.vehicle.currentLocation ||
                          selectedBooking.vehicle.currentOperationalLocation
                        )?.code
                      }
                    />
                  )}
                </div>
              </div>
            )}

            {/* Driver info */}
            {selectedBooking.driver && (
              <div className="space-y-1 rounded-xl border border-slate-200 bg-white p-3 text-xs">
                <span className="block text-[10px] font-medium uppercase tracking-wider text-slate-500">{t.userPages.bookings.assignedDriverLabel}</span>
                <div className="font-semibold text-slate-900">
                  {selectedBooking.driver.user.name}
                </div>
                <div className="flex flex-wrap items-center gap-2 pt-0.5 text-[11px] text-slate-600">
                  <span className="inline-flex items-center gap-1 font-medium text-success-700">
                    <span aria-hidden="true" className="inline-block size-1.5 rounded-full bg-success-600" />
                    {t.userPages.bookings.protectedInAppContact}
                  </span>
                  <Link
                    href={`/user/tracking?vehicleId=${selectedBooking.vehicle?.id || ''}`}
                    prefetch={false}
                    className="font-semibold text-brand-600 underline-offset-2 hover:text-brand-700 hover:underline"
                  >
                    {t.userPages.bookings.openTrackingChatBtn}
                  </Link>
                </div>
              </div>
            )}

            {/* Notes */}
            {selectedBooking.notes && (
              <div className="border-t border-slate-200 pt-2 text-xs text-slate-600">
                <span className="block font-medium text-slate-700">{t.userPages.bookings.notesPrefix}</span>
                <p className="mt-0.5 leading-relaxed">{selectedBooking.notes}</p>
              </div>
            )}
          </div>
        )}
      </Drawer>

      {/* Cancel Confirmation Modal */}
      <Modal
        isOpen={Boolean(cancellingBooking)}
        onClose={() => setCancellingBooking(null)}
        title={t.userPages.bookings.cancelModalTitle}
        maxWidth="sm"
        footer={
          <>
            <button
              type="button"
              onClick={() => setCancellingBooking(null)}
              disabled={isCancelling}
              className="min-h-11 cursor-pointer rounded-lg border border-slate-200 bg-white px-4 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-50 disabled:opacity-50"
            >
              {t.userPages.bookings.keepBookingBtn}
            </button>
            <button
              type="button"
              onClick={handleCancelConfirm}
              disabled={isCancelling}
              className="inline-flex min-h-11 cursor-pointer items-center gap-1.5 rounded-lg bg-danger-600 px-4 text-xs font-semibold text-white transition-colors hover:bg-danger-700 disabled:opacity-50"
            >
              {isCancelling && <Spinner size="sm" className="text-white" />}
              {t.userPages.bookings.confirmCancelBtn}
            </button>
          </>
        }
      >
        <div className="space-y-3">
          <p className="text-xs leading-relaxed text-slate-600">
            {format(t.userPages.bookings.cancelModalMessage, { number: cancellingBooking?.bookingNumber || '' })}
          </p>
          <div>
            <label className="mb-1.5 block text-xs font-medium text-slate-600">
              {t.userPages.bookings.cancelReasonLabel}
            </label>
            <input
              type="text"
              value={cancelReason}
              onChange={(e) => setCancelReason(e.target.value)}
              placeholder={t.userPages.bookings.cancelReasonPlaceholder}
              className="min-h-12 w-full rounded-lg border border-slate-300 bg-white px-3 text-xs text-slate-900 transition-colors focus:border-brand-500 focus:outline-none focus:ring-3 focus:ring-brand-500/15"
            />
          </div>
        </div>
      </Modal>

      {/* Upload Nota Dinas Modal */}
      {uploadBooking && (
        <Modal
          isOpen={Boolean(uploadBooking)}
          onClose={() => {
            if (isUploading) return;
            setUploadBooking(null);
            setUploadFile(null);
            setUploadError(null);
          }}
          title={t.userPages.bookings.uploadModalTitle}
          description={format(t.userPages.bookings.uploadModalDesc, {
            number: uploadBooking.bookingNumber,
            pickup: uploadBooking.pickupLocation,
            dest: uploadBooking.destination,
          })}
          maxWidth="md"
        >
          <div className="space-y-4">
            {uploadError && <ErrorBanner message={uploadError} onDismiss={() => setUploadError(null)} />}

            {uploadBooking.rejectedReason ? (
              <div className="space-y-1 rounded-lg border border-danger-200 bg-danger-50 p-3 text-xs">
                <div className="flex items-center gap-1.5 font-semibold text-danger-700">
                  <Icon name="close" className="size-3.5 text-danger-600" />
                  <span>{t.userPages.bookings.prevRejectionTitle}</span>
                </div>
                <p className="text-[11px] font-medium leading-relaxed text-danger-700">&quot;{uploadBooking.rejectedReason}&quot;</p>
                <p className="text-[10px] italic text-slate-500">
                  {t.userPages.bookings.prevRejectionHint}
                </p>
              </div>
            ) : (
              <div className="rounded-lg border border-warning-200 bg-warning-50 p-3 text-xs font-medium leading-relaxed text-warning-700">
                {t.userPages.bookings.uploadInstructions}
              </div>
            )}

            <div>
              <label className="mb-1.5 block text-xs font-medium text-slate-600">
                {t.userPages.bookings.chooseFileLabel}
              </label>
              <input
                type="file"
                accept=".pdf,.jpg,.jpeg,.png,.webp,application/pdf,image/*"
                onChange={(e) => {
                  const f = e.target.files?.[0] || null;
                  setUploadFile(f);
                  setUploadError(null);
                }}
                className="w-full cursor-pointer rounded-lg border border-dashed border-slate-300 bg-white p-2 text-xs text-slate-700 transition-colors file:mr-3 file:cursor-pointer file:rounded-lg file:border file:border-slate-200 file:bg-slate-50 file:px-4 file:py-2 file:text-xs file:font-medium file:text-slate-700 hover:file:bg-slate-100"
              />
            </div>

            {uploadFile && (
              <div className="flex items-center justify-between gap-3 rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs">
                <div className="min-w-0 flex-1">
                  <span className="block truncate font-medium text-slate-900">{uploadFile.name}</span>
                  <span className="text-[11px] tabular-nums text-slate-500">{(uploadFile.size / 1024 / 1024).toFixed(2)} MB</span>
                </div>
                <span className="shrink-0 rounded border border-success-200 bg-success-50 px-2 py-0.5 text-[10px] font-medium uppercase text-success-700">
                  {t.userPages.bookings.readyToUploadBadge}
                </span>
              </div>
            )}

            <div className="flex items-center justify-end gap-2 border-t border-slate-200 pt-3">
              <button
                type="button"
                onClick={() => {
                  setUploadBooking(null);
                  setUploadFile(null);
                  setUploadError(null);
                }}
                disabled={isUploading}
                className="min-h-9 cursor-pointer rounded-lg border border-slate-200 bg-white px-3.5 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-50 disabled:opacity-50"
              >
                {t.common.cancel}
              </button>
              <button
                type="button"
                onClick={handleUploadNotaDinas}
                disabled={!uploadFile || isUploading}
                className="flex min-h-9 cursor-pointer items-center gap-1.5 rounded-lg bg-brand-600 px-4 text-xs font-semibold text-white transition-colors hover:bg-brand-700 disabled:opacity-50"
              >
                {isUploading ? <Spinner size="sm" /> : <Icon name="download" className="size-3.5 rotate-180" />}
                <span>{isUploading ? t.userPages.bookings.uploadingBtn : t.userPages.bookings.submitUploadBtn}</span>
              </button>
            </div>
          </div>
        </Modal>
      )}

      {/* Reworked Booking Modal */}
      <BookingModal
        isOpen={isCreateOpen}
        onClose={() => setIsCreateOpen(false)}
        onSuccess={() => {
          fetchBookings(1);
        }}
        initialLocationId={locationFilter || undefined}
      />

      {/* PIC <-> Admin and PIC <-> Driver chat drawers */}
      {chatTarget && (
        <BookingChatDrawer
          key={`${chatTarget.booking.id}:${chatTarget.scope}`}
          booking={chatTarget.booking}
          scope={chatTarget.scope}
          currentUserId={chatSession?.user?.id || chatTarget.booking.user?.id || ''}
          currentUserName={chatSession?.user?.name || chatTarget.booking.user?.name || 'PIC'}
          currentUserRole="USER"
          onClose={() => setChatTarget(null)}
          onBookingUpdated={applyBookingWaitUpdate}
        />
      )}
    </div>
  );
}

export default function UserBookingsPage() {
  const { t } = useTranslation();
  return (
    <Suspense
      fallback={
        <div className="py-20 text-center text-sm text-slate-500">
          <Spinner size="lg" className="mb-2" />
          <p>{t.userPages.bookings.loadingSuspense}</p>
        </div>
      }
    >
      <UserBookingsContent />
    </Suspense>
  );
}
