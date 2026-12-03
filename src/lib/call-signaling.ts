export const CALL_CHANNEL_PREFIX = 'call:user:';

export function getCallChannelName(userId: string): string {
  return `${CALL_CHANNEL_PREFIX}${userId}`;
}

export interface IncomingInvitePayload {
  fromUserId?: string;
  fromName?: string;
  fromRole?: string;
  toUserId?: string;
  offer?: unknown;
  isIceRestart?: boolean;
  bookingId?: string | null;
  tripId?: string | null;
}

export type CallStatusLike = 'idle' | 'calling' | 'ringing' | 'connected' | 'ended';

export type IncomingInviteDecision =
  | { kind: 'ignore' }
  | { kind: 'busy' }
  | { kind: 'ring'; payload: IncomingInvitePayload };

export function evaluateIncomingInvite(
  payload: IncomingInvitePayload,
  selfUserId: string,
  currentStatus: CallStatusLike,
): IncomingInviteDecision {
  if (payload.isIceRestart) return { kind: 'ignore' };
  if (payload.toUserId && payload.toUserId !== selfUserId) return { kind: 'ignore' };
  if (payload.fromUserId === selfUserId) return { kind: 'ignore' };
  if (currentStatus !== 'idle') return { kind: 'busy' };
  return { kind: 'ring', payload };
}

export function findExistingCallChannel<T extends { topic?: string }>(
  channels: T[],
  userId: string,
): T | undefined {
  const topic = getCallChannelName(userId);
  return channels.find((c) => c.topic === `realtime:${topic}` || c.topic === topic);
}