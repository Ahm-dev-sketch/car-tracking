'use client';

import { useState, useEffect, useCallback, useRef } from 'react';
import { supabase } from '@/lib/supabase';
import { sounds } from '@/lib/sound-effects';

export interface ChatMessage {
  id: string;
  booking_id?: string | null;
  trip_id?: string | null;
  sender_id: string;
  sender_name?: string | null;
  sender_role?: 'USER' | 'DRIVER' | 'ADMIN' | 'SYSTEM' | string;
  receiver_id?: string | null;
  scope?: 'ADMIN_USER' | 'DRIVER_USER' | string;
  message: string;
  is_read: boolean;
  created_at: string;
  delivered?: boolean;
}

interface RawChatMessage {
  id?: string | number;
  booking_id?: string | null;
  bookingId?: string | null;
  trip_id?: string | null;
  tripId?: string | null;
  sender_id?: string;
  senderId?: string;
  sender_name?: string | null;
  senderName?: string | null;
  sender_role?: string;
  senderRole?: string;
  receiver_id?: string | null;
  receiverId?: string | null;
  scope?: string;
  message?: string;
  is_read?: boolean;
  isRead?: boolean;
  created_at?: string;
  createdAt?: string;
  delivered?: boolean;
}

function normalizeChatMessage(m: RawChatMessage): ChatMessage {
  return {
    id: String(m.id ?? `local-${Date.now()}-${Math.random()}`),
    booking_id: m.booking_id ?? m.bookingId,
    trip_id: m.trip_id ?? m.tripId,
    sender_id: m.sender_id ?? m.senderId ?? '',
    sender_name: m.sender_name ?? m.senderName,
    sender_role: m.sender_role ?? m.senderRole,
    receiver_id: m.receiver_id ?? m.receiverId,
    scope: m.scope,
    message: m.message ?? '',
    is_read: m.is_read ?? m.isRead ?? false,
    created_at: m.created_at ?? m.createdAt ?? new Date().toISOString(),
    delivered: m.delivered,
  };
}

interface UseRealtimeChatProps {
  bookingId?: string | null;
  tripId?: string | null;
  scope?: 'ADMIN_USER' | 'DRIVER_USER';
  currentUserId: string;
  currentUserName?: string;
  currentUserRole?: 'USER' | 'DRIVER' | 'ADMIN' | 'SYSTEM';
  isOpen?: boolean;
  onWaitStatusUpdated?: (payload: { bookingId: string; waitStatus?: string; status?: string }) => void;
}

export function useRealtimeChat({
  bookingId,
  tripId,
  scope = 'DRIVER_USER',
  currentUserId,
  currentUserName = 'User',
  currentUserRole = 'USER',
  isOpen = false,
  onWaitStatusUpdated,
}: UseRealtimeChatProps) {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [isSending, setIsSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [unreadCount, setUnreadCount] = useState(0);

  const channelKey = bookingId
    ? `booking-${bookingId}:${scope}`
    : tripId
      ? `trip-${tripId}:${scope}`
      : null;
  const isOpenRef = useRef(isOpen);
  const onWaitStatusUpdatedRef = useRef(onWaitStatusUpdated);
  useEffect(() => {
    isOpenRef.current = isOpen;
  }, [isOpen]);
  useEffect(() => {
    onWaitStatusUpdatedRef.current = onWaitStatusUpdated;
  }, [onWaitStatusUpdated]);

  const markAsRead = useCallback(async () => {
    if (!bookingId && !tripId) return;
    try {
      await fetch('/api/chat/messages', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ bookingId, tripId, scope }),
      });
    } catch {
      // ignore
    }
  }, [bookingId, tripId, scope]);

  // Clear unread & mark messages as read when chat opens
  useEffect(() => {
    if (!isOpen) return;
    const timer = setTimeout(() => {
      setUnreadCount(0);
      void markAsRead();
    }, 0);
    return () => clearTimeout(timer);
  }, [isOpen, markAsRead]);

  // Load message history from API
  useEffect(() => {
    if (!channelKey) return;

    let isMounted = true;
    const loadingTimer = setTimeout(() => {
      if (!isMounted) return;
      setMessages([]);
      setUnreadCount(0);
      setError(null);
      setIsLoading(true);
    }, 0);

    const fetchHistory = async () => {
      try {
        const params = new URLSearchParams();
        if (bookingId) params.set('bookingId', bookingId);
        if (tripId) params.set('tripId', tripId);
        params.set('scope', scope);

        const res = await fetch(`/api/chat/messages?${params.toString()}`);
        if (res.ok) {
          const json = await res.json();
          if (isMounted) {
            const rawList: RawChatMessage[] = json.data || [];
            const normalized: ChatMessage[] = rawList.map(normalizeChatMessage);
            setMessages(normalized);

            // Compute unread count from fetched history if chat is closed
            if (!isOpenRef.current) {
              const unread = normalized.filter(
                (m) => m.sender_id !== currentUserId && !m.is_read
              ).length;
              if (unread > 0) {
                setUnreadCount(unread);
              }
            }
          }
        }
      } catch (err: unknown) {
        if (isMounted) {
          setError(err instanceof Error ? err.message : 'Gagal memuat riwayat percakapan');
        }
      } finally {
        if (isMounted) setIsLoading(false);
      }
    };

    void fetchHistory();
    return () => {
      isMounted = false;
      clearTimeout(loadingTimer);
    };
  }, [channelKey, bookingId, tripId, scope, currentUserId]);

  // Handle incoming message deduplication & booking/scope boundary verification
  const appendMessage = useCallback((msg: RawChatMessage) => {
    const normalized = normalizeChatMessage(msg);

    if (bookingId && normalized.booking_id && normalized.booking_id !== bookingId) {
      return;
    }

    // Ignore broadcasts from the other conversation (admin vs driver socket).
    if (normalized.scope && normalized.scope !== scope) {
      return;
    }

    setMessages((prev) => {
      if (prev.some((m) => m.id === normalized.id)) {
        return prev;
      }
      return [...prev, normalized];
    });

    // Play sound and increment unread count if received from others
    if (normalized.sender_id !== currentUserId) {
      sounds.playMessageReceived();
      if (!isOpenRef.current) {
        setUnreadCount((c) => c + 1);
      } else {
        void markAsRead();
      }
    }
  }, [bookingId, currentUserId, markAsRead, scope]);

  // Real-time listener: Supabase WebSocket (Broadcast + Postgres Changes)
  useEffect(() => {
    if (!channelKey) return;

    const channelName = `chat:${channelKey}`;

    // Clean up any stale/existing channel on the same topic before subscribing
    const existing = supabase
      .getChannels()
      .find((c) => c.topic === `realtime:${channelName}` || c.topic === channelName);
    if (existing) {
      supabase.removeChannel(existing);
    }

    const channel = supabase.channel(channelName);

    // 1. Zero-latency peer delivery via Supabase Broadcast
    channel.on('broadcast', { event: 'new-message' }, ({ payload }) => {
      appendMessage(payload);
    });

    // Zero-latency read receipts broadcast
    channel.on('broadcast', { event: 'messages-read' }, ({ payload }) => {
      if (payload?.readerId && payload.readerId !== currentUserId) {
        setMessages((prev) =>
          prev.map((m) =>
            m.sender_id === currentUserId ? { ...m, is_read: true } : m
          )
        );
      }
    });

    // Wait-confirmation status broadcast per bookingId
    channel.on('broadcast', { event: 'wait-status-updated' }, ({ payload }) => {
      if (payload?.bookingId && (!bookingId || payload.bookingId === bookingId)) {
        onWaitStatusUpdatedRef.current?.(payload);
      }
    });

    // NOTE: no postgres_changes listener here. RLS is deny-all on
    // fleet_chat_messages (no policies), so Postgres Realtime replication never
    // emits events for it. Delivery is: (1) Broadcast 'new-message'/'messages-read'
    // for live peers, (2) history GET on mount for offline/backfill.
    channel.subscribe();

    return () => {
      supabase.removeChannel(channel);
    };
  }, [channelKey, bookingId, tripId, scope, currentUserId, appendMessage]);

  // Send message
  const sendMessage = async (text: string, receiverId?: string | null) => {
    if (!text.trim() || isSending) return;

    setIsSending(true);
    setError(null);

    const payload = {
      bookingId: bookingId ?? null,
      tripId: tripId ?? null,
      receiverId: receiverId ?? null,
      scope,
      message: text.trim(),
      senderName: currentUserName,
      senderRole: currentUserRole,
    };

    try {
      const res = await fetch('/api/chat/messages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });

      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.error?.message || 'Gagal mengirim pesan');
      }

      const json = await res.json();
      if (json.data) {
        appendMessage({ ...json.data, delivered: json.delivered });
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Kesalahan jaringan saat mengirim pesan');
    } finally {
      setIsSending(false);
    }
  };

  return {
    messages,
    isLoading,
    isSending,
    error,
    unreadCount,
    sendMessage,
    clearUnread: () => {
      setUnreadCount(0);
      void markAsRead();
    },
  };
}
