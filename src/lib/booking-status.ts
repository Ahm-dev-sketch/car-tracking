// Shared booking-status groupings. Centralized here so the Overview "next
// departure" selector and any future consumers agree on a single source of truth
// instead of scattering ad-hoc string literals across components.

/**
 * Statuses that still represent a genuine upcoming (pre-departure) trip.
 * Everything past `DRIVER_ASSIGNED` means the trip has effectively begun
 * (driver en route / arrived / in progress) or has already ended / stalled.
 */
export const PRE_DEPARTURE_STATUSES: readonly string[] = [
  'PENDING',
  'APPROVED',
  'SEARCHING_DRIVER',
  'DRIVER_NOTIFIED',
  'DRIVER_ASSIGNED',
];

/**
 * Terminal / post-trip / dead-end statuses that must never surface as an
 * upcoming departure: explicitly cancelled, rejected, completed, awaiting
 * receipt approval (`PENDING_COMPLETION` → "Menunggu Approval Nota"), or
 * stalled awaiting admin/another driver.
 */
export const TERMINAL_STATUSES: readonly string[] = [
  'CANCELLED',
  'REJECTED',
  'COMPLETED',
  'PENDING_COMPLETION',
  'NO_DRIVER_AVAILABLE',
  'ADMIN_INTERVENTION',
];

/**
 * Statuses during which the user↔driver chat is open: a driver is assigned and
 * the trip is in motion. Once the trip ends (`PENDING_COMPLETION` onward) the
 * driver conversation is closed.
 */
export const DRIVER_CHAT_STATUSES: readonly string[] = [
  'DRIVER_ASSIGNED',
  'DRIVER_EN_ROUTE',
  'ARRIVED',
  'IN_PROGRESS',
];

/**
 * Statuses in which the admin↔user chat thread is closed (`CANCELLED`, `COMPLETED`, `REJECTED`).
 * Notably `PENDING_COMPLETION` (awaiting Nota Dinas upload or admin verification)
 * keeps the admin↔user channel OPEN so admin can still remind the PIC/user.
 */
export const ADMIN_CHAT_CLOSED_STATUSES: readonly string[] = [
  'CANCELLED',
  'COMPLETED',
  'REJECTED',
];

export function isAdminChatOpen(status: string | null | undefined): boolean {
  return Boolean(status) && !ADMIN_CHAT_CLOSED_STATUSES.includes(status as string);
}

export interface NextDepartureInput {
  status: string;
  departureAt: string | Date;
}

/**
 * Select the soonest upcoming departure from a list of bookings.
 *
 * Strict allowlist: only `PRE_DEPARTURE_STATUSES` qualify (so a cancelled,
 * completed, or `PENDING_COMPLETION` booking can never leak in), and the
 * departure must be at or after `now`. Returns `undefined` when nothing matches.
 */
export function selectNextDeparture<T extends NextDepartureInput>(
  bookings: T[],
  now: Date = new Date(),
): T | undefined {
  const nowMs = now.getTime();
  return bookings
    .filter(
      (b) =>
        PRE_DEPARTURE_STATUSES.includes(b.status) &&
        new Date(b.departureAt).getTime() >= nowMs,
    )
    .sort((a, b) => new Date(a.departureAt).getTime() - new Date(b.departureAt).getTime())[0];
}

export interface ActiveFocusInput {
  status: string;
  notaDinasUrl?: string | null;
  rejectedReason?: string | null;
}

const LIVE_TRIP_STATUSES = new Set(['IN_PROGRESS', 'ARRIVED', 'DRIVER_EN_ROUTE']);

const ACTIVE_FOCUS_STATUSES = new Set([
  'PENDING_COMPLETION',
  'DRIVER_ASSIGNED',
  'DRIVER_NOTIFIED',
  'SEARCHING_DRIVER',
  'APPROVED',
  'PENDING',
]);

/**
 * Pick the single most relevant booking for the passenger home focus card.
 * Assumes `bookings` is ordered newest-first (createdAt desc):
 * 1. A trip actively in motion (`IN_PROGRESS`, `ARRIVED`, `DRIVER_EN_ROUTE`).
 * 2. A completed trip waiting on the user's Nota Dinas upload or revision.
 * 3. The newest remaining active or pending-verification booking.
 */
export function selectActiveFocusBooking<T extends ActiveFocusInput>(
  bookings: T[],
): T | undefined {
  return (
    bookings.find((b) => LIVE_TRIP_STATUSES.has(b.status)) ??
    bookings.find(
      (b) => b.status === 'PENDING_COMPLETION' && (!b.notaDinasUrl || Boolean(b.rejectedReason)),
    ) ??
    bookings.find((b) => ACTIVE_FOCUS_STATUSES.has(b.status))
  );
}
