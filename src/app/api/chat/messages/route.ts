import { NextRequest, NextResponse } from 'next/server';
import { withErrorHandling, ApiError } from '@/lib/errors';
import { withRateLimit, RATE_LIMIT_CONFIG } from '@/lib/rate-limit';
import { getSessionUser } from '@/lib/auth-guard';
import { prisma } from '@/lib/prisma';
import { broadcastRealtimeEvent } from '@/server/realtime/supabase-broadcast';
import { z } from 'zod';
import { DRIVER_CHAT_STATUSES, isAdminChatOpen } from '@/lib/booking-status';

export const dynamic = 'force-dynamic';

// Single, indistinguishable 403 message so a non-participant cannot tell
// "doesn't exist" apart from "exists but excluded".
const FORBIDDEN_MESSAGE = 'Anda tidak memiliki akses ke percakapan ini.';

type ChatScope = 'ADMIN_USER' | 'DRIVER_USER';

const ALL_SCOPES: ChatScope[] = ['ADMIN_USER', 'DRIVER_USER'];

const sendMessageSchema = z.object({
  bookingId: z.string().trim().optional().nullable(),
  tripId: z.string().trim().optional().nullable(),
  receiverId: z.string().trim().optional().nullable(),
  scope: z.enum(['ADMIN_USER', 'DRIVER_USER']).optional(),
  message: z.string().trim().min(1, 'Pesan tidak boleh kosong').max(1000),
  senderName: z.string().trim().optional(),
});

const patchChatSchema = z.object({
  bookingId: z.string().trim().min(1).optional().nullable(),
  tripId: z.string().trim().min(1).optional().nullable(),
  scope: z.enum(['ADMIN_USER', 'DRIVER_USER']).optional(),
});

interface ResolvedBooking {
  id: string;
  userId: string;
  status: string;
  driver: { userId: string } | null;
}

function allowedScopesFor(role: string): ChatScope[] {
  if (role === 'ADMIN') return ['ADMIN_USER'];
  if (role === 'DRIVER') return ['DRIVER_USER'];
  return ALL_SCOPES;
}

/** Read/mark-read: ADMIN/DRIVER are pinned to their single scope; USER defaults to DRIVER_USER. */
function resolveScope(
  role: string,
  requested: string | null | undefined,
  allowed: ChatScope[]
): ChatScope {
  if (role === 'ADMIN' || role === 'DRIVER') return allowed[0];
  const scope = (requested ?? 'DRIVER_USER') as ChatScope;
  if (!allowed.includes(scope)) {
    throw new ApiError(403, 'FORBIDDEN', FORBIDDEN_MESSAGE);
  }
  return scope;
}

/** Write: USER must explicitly choose a scope; ADMIN/DRIVER are pinned. */
function resolveWriteScope(
  role: string,
  requested: string | null | undefined,
  allowed: ChatScope[]
): ChatScope {
  if (role === 'ADMIN' || role === 'DRIVER') return allowed[0];
  if (!requested || !allowed.includes(requested as ChatScope)) {
    throw new ApiError(403, 'FORBIDDEN', FORBIDDEN_MESSAGE);
  }
  return requested as ChatScope;
}

/**
 * receiverId is now a best-effort hint derived from role + scope, never trusted
 * from the client: ADMIN_USER -> (ADMIN→booking.userId, USER→null admin "room");
 * DRIVER_USER -> (DRIVER→booking.userId, USER→booking.driver.userId).
 */
function deriveReceiverId(
  role: string,
  scope: ChatScope,
  booking: ResolvedBooking
): string | null {
  if (scope === 'ADMIN_USER') {
    return role === 'ADMIN' ? booking.userId : null;
  }
  return role === 'DRIVER' ? booking.userId : booking.driver?.userId ?? null;
}

/**
 * Canonicalizes the chat context to a SINGLE booking and asserts the caller is
 * a participant (booking user, assigned driver, or admin). The trip (when
 * supplied) is always resolved and cross-checked against the booking so a
 * caller can never smuggle a foreign trip into the read/write path. Returns the
 * single canonical bookingId and the validated tripId so callers never
 * reconstruct a union of raw inputs.
 */
async function authorizeChat(
  user: { id: string; role: string },
  bookingId?: string | null,
  tripId?: string | null
): Promise<{
  bookingId: string;
  tripId: string | null;
  booking: ResolvedBooking;
  allowedScopes: ChatScope[];
}> {
  let bid = bookingId ?? null;
  const tid = tripId ?? null;

  if (tid) {
    let tripBookingId: string | null = null;
    try {
      const trip = await prisma.trip.findUnique({
        where: { id: tid },
        select: { bookingId: true },
      });
      tripBookingId = trip?.bookingId ?? null;
    } catch {
      // ignore link resolution errors; fall through to 403
    }

    if (!tripBookingId) {
      throw new ApiError(403, 'FORBIDDEN', FORBIDDEN_MESSAGE);
    }
    if (bid && bid !== tripBookingId) {
      throw new ApiError(403, 'FORBIDDEN', FORBIDDEN_MESSAGE);
    }
    bid = tripBookingId;
  }

  if (!bid) {
    throw new ApiError(403, 'FORBIDDEN', FORBIDDEN_MESSAGE);
  }

  const booking = await prisma.booking.findUnique({
    where: { id: bid },
    select: { id: true, userId: true, status: true, driver: { select: { userId: true } } },
  });

  if (!booking) {
    throw new ApiError(403, 'FORBIDDEN', FORBIDDEN_MESSAGE);
  }

  const isParticipant =
    booking.userId === user.id ||
    booking.driver?.userId === user.id ||
    user.role === 'ADMIN';

  if (!isParticipant) {
    throw new ApiError(403, 'FORBIDDEN', FORBIDDEN_MESSAGE);
  }

  const allowedScopes = allowedScopesFor(user.role).filter((scope) => {
    if (scope === 'DRIVER_USER') {
      return DRIVER_CHAT_STATUSES.includes(booking.status);
    }
    return isAdminChatOpen(booking.status);
  });

  if (allowedScopes.length === 0) {
    throw new ApiError(403, 'FORBIDDEN', FORBIDDEN_MESSAGE);
  }

  return {
    bookingId: bid,
    tripId: tid,
    booking,
    allowedScopes,
  };
}

export const GET = withErrorHandling(async (req: NextRequest) => {
  const user = await getSessionUser();
  const { searchParams } = new URL(req.url);
  const bookingId = searchParams.get('bookingId');
  const tripId = searchParams.get('tripId');
  const scopeParam = searchParams.get('scope');

  if (!bookingId && !tripId) {
    return NextResponse.json(
      { error: { code: 'INVALID_PARAMS', message: 'bookingId atau tripId diperlukan' } },
      { status: 400 }
    );
  }

  const { bookingId: bid, allowedScopes } = await authorizeChat(user, bookingId, tripId);
  const scope = resolveScope(user.role, scopeParam, allowedScopes);

  try {
    const messages = await prisma.fleetChatMessage.findMany({
      where: { bookingId: bid, scope },
      orderBy: { createdAt: 'asc' },
      take: 100,
    });
    return NextResponse.json({ data: messages });
  } catch (err: unknown) {
    console.error('[Chat Messages API] GET:', err);
    throw new ApiError(503, 'CHAT_UNAVAILABLE', 'Pesan tidak dapat dimuat. Coba lagi.');
  }
});

export const POST = withRateLimit(
  withErrorHandling(async (req: NextRequest) => {
    const user = await getSessionUser();
    const body = await req.json();
    const validated = sendMessageSchema.parse(body);

    const { bookingId: bid, tripId: canonicalTripId, booking, allowedScopes } = await authorizeChat(
      user,
      validated.bookingId,
      validated.tripId
    );

    const senderName = user.name?.trim() || validated.senderName || 'User';
    // senderRole is derived server-side; a session user can never be SYSTEM.
    const senderRole = user.role;
    // Authoritative scope: ADMIN/DRIVER are pinned, USER must choose a valid one.
    const scope = resolveWriteScope(user.role, validated.scope, allowedScopes);

    // Auto-link bookingId -> tripId (store the active trip when omitted). The
    // active trip is scoped to `bid`, so it always belongs to the canonical booking.
    let tid = canonicalTripId;
    if (!tid) {
      try {
        const activeTrip = await prisma.trip.findFirst({
          where: { bookingId: bid, status: 'ACTIVE' },
          select: { id: true },
        });
        if (activeTrip) tid = activeTrip.id;
      } catch {
        // ignore link resolution errors
      }
    }

    // receiverId is a best-effort hint derived from role + scope (never trusted).
    const resolvedReceiverId = deriveReceiverId(user.role, scope, booking);

    // Presence: only drivers have an online/offline state via an ACTIVE session.
    let delivered = true;
    if (resolvedReceiverId) {
      const d = await prisma.driver.findFirst({
        where: { OR: [{ userId: resolvedReceiverId }, { id: resolvedReceiverId }] },
        select: { sessions: { where: { status: 'ACTIVE' }, select: { id: true }, take: 1 } },
      });
      if (d) {
        delivered = d.sessions.length > 0;
      }
    }

    let saved;
    try {
      saved = await prisma.fleetChatMessage.create({
        data: {
          bookingId: bid,
          tripId: tid,
          senderId: user.id,
          senderName,
          senderRole,
          receiverId: resolvedReceiverId,
          scope,
          message: validated.message,
          isRead: false,
        },
      });
    } catch (err: unknown) {
      console.error('[Chat Messages API] POST:', err);
      throw new ApiError(503, 'CHAT_UNAVAILABLE', 'Pesan tidak dapat disimpan. Coba lagi.');
    }

    // Best-effort broadcast (unreliable; persistence + delivered is source of truth)
    await broadcastRealtimeEvent(`chat:booking-${bid}:${scope}`, 'new-message', saved);

    return NextResponse.json({ data: saved, delivered }, { status: 201 });
  }),
  RATE_LIMIT_CONFIG.CHAT_MESSAGE
);

export const PATCH = withErrorHandling(async (req: NextRequest) => {
  const user = await getSessionUser();
  const rawBody = await req.json().catch(() => ({}));
  const parsed = patchChatSchema.parse(rawBody);
  const { bookingId, tripId, scope: scopeParam } = parsed;

  if (!bookingId && !tripId) {
    return NextResponse.json(
      { error: { code: 'INVALID_PARAMS', message: 'bookingId atau tripId diperlukan' } },
      { status: 400 }
    );
  }

  const { bookingId: bid, allowedScopes } = await authorizeChat(user, bookingId, tripId);
  const scope = resolveScope(user.role, scopeParam, allowedScopes);

  await prisma.fleetChatMessage.updateMany({
    where: { senderId: { not: user.id }, bookingId: bid, scope },
    data: { isRead: true },
  });

  // Best-effort broadcast read event
  await broadcastRealtimeEvent(`chat:booking-${bid}:${scope}`, 'messages-read', {
    readerId: user.id,
    bookingId: bid,
    tripId,
  });

  return NextResponse.json({ success: true });
});
