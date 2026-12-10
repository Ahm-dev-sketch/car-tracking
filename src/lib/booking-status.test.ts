import { describe, expect, it } from 'vitest';
import {
  PRE_DEPARTURE_STATUSES,
  TERMINAL_STATUSES,
  isAdminChatOpen,
  selectActiveFocusBooking,
  selectNextDeparture,
} from './booking-status';

const NOW = new Date('2026-11-16T09:00:00Z');

const booking = (overrides: { status: string; departureAt?: string } = { status: 'PENDING', departureAt: '2026-11-16T10:00:00Z' }) => ({
  id: 'b1',
  status: overrides.status,
  departureAt: overrides.departureAt ?? '2026-11-16T10:00:00Z',
});

describe('PRE_DEPARTURE_STATUSES', () => {
  it('includes genuine pre-departure statuses', () => {
    for (const s of ['PENDING', 'APPROVED', 'SEARCHING_DRIVER', 'DRIVER_NOTIFIED', 'DRIVER_ASSIGNED']) {
      expect(PRE_DEPARTURE_STATUSES).toContain(s);
    }
  });

  it('excludes terminal/post-trip statuses', () => {
    for (const s of ['CANCELLED', 'REJECTED', 'COMPLETED', 'PENDING_COMPLETION', 'NO_DRIVER_AVAILABLE', 'ADMIN_INTERVENTION']) {
      expect(PRE_DEPARTURE_STATUSES).not.toContain(s);
      expect(TERMINAL_STATUSES).toContain(s);
    }
  });
});

describe('selectNextDeparture', () => {
  it('returns the soonest upcoming pre-departure booking', () => {
    const result = selectNextDeparture(
      [
        booking({ status: 'PENDING', departureAt: '2026-11-16T14:00:00Z' }),
        booking({ status: 'APPROVED', departureAt: '2026-11-16T11:00:00Z' }),
      ],
      NOW,
    );
    expect(result?.departureAt).toBe('2026-11-16T11:00:00Z');
  });

  it('never selects a CANCELLED booking', () => {
    const result = selectNextDeparture(
      [booking({ status: 'CANCELLED', departureAt: '2026-11-16T14:00:00Z' })],
      NOW,
    );
    expect(result).toBeUndefined();
  });

  it('never selects a PENDING_COMPLETION (Menunggu Approval Nota) booking', () => {
    const result = selectNextDeparture(
      [booking({ status: 'PENDING_COMPLETION', departureAt: '2026-11-16T14:00:00Z' })],
      NOW,
    );
    expect(result).toBeUndefined();
  });

  it('never selects COMPLETED or other terminal statuses', () => {
    for (const s of ['COMPLETED', 'REJECTED', 'NO_DRIVER_AVAILABLE', 'ADMIN_INTERVENTION']) {
      const result = selectNextDeparture(
        [booking({ status: s, departureAt: '2026-11-16T14:00:00Z' })],
        NOW,
      );
      expect(result).toBeUndefined();
    }
  });

  it('ignores a pre-departure booking whose departure is in the past', () => {
    const result = selectNextDeparture(
      [booking({ status: 'PENDING', departureAt: '2026-11-16T08:00:00Z' })],
      NOW,
    );
    expect(result).toBeUndefined();
  });

  it('skips terminal bookings and still finds a valid upcoming one', () => {
    const result = selectNextDeparture(
      [
        booking({ status: 'CANCELLED', departureAt: '2026-11-16T10:30:00Z' }),
        booking({ status: 'PENDING_COMPLETION', departureAt: '2026-11-16T10:15:00Z' }),
        booking({ status: 'PENDING', departureAt: '2026-11-16T12:00:00Z' }),
      ],
      NOW,
    );
    expect(result?.status).toBe('PENDING');
    expect(result?.departureAt).toBe('2026-11-16T12:00:00Z');
  });

  it('returns undefined for an empty list', () => {
    expect(selectNextDeparture([], NOW)).toBeUndefined();
  });
});

describe('selectActiveFocusBooking', () => {
  it('prioritizes a live trip over everything else', () => {
    const result = selectActiveFocusBooking([
      { id: 'pending-nota', status: 'PENDING_COMPLETION', notaDinasUrl: null },
      { id: 'live', status: 'IN_PROGRESS', notaDinasUrl: null },
      { id: 'assigned', status: 'DRIVER_ASSIGNED', notaDinasUrl: null },
    ]);
    expect(result?.id).toBe('live');
  });

  it('prioritizes PENDING_COMPLETION awaiting Nota Dinas over older DRIVER_ASSIGNED bookings', () => {
    const result = selectActiveFocusBooking([
      { id: 'bk-22', status: 'PENDING_COMPLETION', notaDinasUrl: null },
      { id: 'bk-18', status: 'DRIVER_ASSIGNED', notaDinasUrl: null },
    ]);
    expect(result?.id).toBe('bk-22');
  });

  it('prioritizes PENDING_COMPLETION with rejected nota even if notaDinasUrl exists', () => {
    const result = selectActiveFocusBooking([
      { id: 'bk-old', status: 'DRIVER_ASSIGNED', notaDinasUrl: null },
      {
        id: 'bk-revise',
        status: 'PENDING_COMPLETION',
        notaDinasUrl: 'https://example.com/nota.pdf',
        rejectedReason: 'Foto buram',
      },
    ]);
    expect(result?.id).toBe('bk-revise');
  });

  it('picks newest active/pending-verification booking when no live or missing-nota booking exists', () => {
    const result = selectActiveFocusBooking([
      { id: 'bk-new', status: 'PENDING_COMPLETION', notaDinasUrl: 'https://example.com/nota.pdf' },
      { id: 'bk-old', status: 'DRIVER_ASSIGNED', notaDinasUrl: null },
    ]);
    expect(result?.id).toBe('bk-new');
  });

  it('ignores terminal completed/cancelled/rejected bookings', () => {
    const result = selectActiveFocusBooking([
      { id: 'c1', status: 'COMPLETED', notaDinasUrl: 'https://example.com/nota.pdf' },
      { id: 'c2', status: 'CANCELLED', notaDinasUrl: null },
    ]);
    expect(result).toBeUndefined();
  });
});

describe('isAdminChatOpen', () => {
  it('keeps ADMIN_USER chat open during active statuses and PENDING_COMPLETION (Nota Dinas)', () => {
    for (const s of [
      'PENDING',
      'APPROVED',
      'SEARCHING_DRIVER',
      'DRIVER_NOTIFIED',
      'DRIVER_ASSIGNED',
      'DRIVER_EN_ROUTE',
      'ARRIVED',
      'IN_PROGRESS',
      'PENDING_COMPLETION',
      'NO_DRIVER_AVAILABLE',
      'ADMIN_INTERVENTION',
    ]) {
      expect(isAdminChatOpen(s)).toBe(true);
    }
  });

  it('closes ADMIN_USER chat on CANCELLED, COMPLETED, and REJECTED', () => {
    for (const s of ['CANCELLED', 'COMPLETED', 'REJECTED']) {
      expect(isAdminChatOpen(s)).toBe(false);
    }
  });
});
