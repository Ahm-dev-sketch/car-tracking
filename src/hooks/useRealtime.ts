'use client';

import { useState, useEffect, useRef, useCallback } from 'react';
import { useSession } from 'next-auth/react';
import { supabase, isSupabaseConfigured } from '@/lib/supabase';
import {
  LocationUpdateData,
  BookingUpdateData,
  NotificationEventData,
  OfferEventData,
  ServerRealtimeEvent,
  ServerRealtimeMessage,
  ClientRealtimeMessage,
} from '@/types/realtime';

export type ConnectionState = 'connecting' | 'open' | 'reconnecting' | 'closed';

export interface UseRealtimeOptions {
  vehicleIds?: string[];
  token?: string;
  wsUrl?: string;
  onOffer?: (offer: OfferEventData) => void;
}

export interface UseRealtimeResult {
  vehicles: Map<string, LocationUpdateData>;
  bookings: Map<string, BookingUpdateData>;
  notifications: NotificationEventData[];
  offers: Map<string, OfferEventData>;
  lastEvent: ServerRealtimeEvent | null;
  connectionState: ConnectionState;
  send: (msg: ClientRealtimeMessage) => void;
}

export function useRealtime({
  vehicleIds = [],
  token: customToken,
  wsUrl = process.env.NEXT_PUBLIC_WS_URL || 'ws://localhost:3001',
  onOffer,
}: UseRealtimeOptions = {}): UseRealtimeResult {
  const { data: session } = useSession();
  const tokenSession = session as (typeof session & { token?: string; user?: { token?: string } });
  const effectiveToken = customToken || tokenSession?.token || tokenSession?.user?.token || '';
  const role = session?.user?.role;
  const userId = session?.user?.id;
  const subscriptionKey = JSON.stringify([...new Set(vehicleIds)].sort());

  const [vehicles, setVehicles] = useState<Map<string, LocationUpdateData>>(() => new Map());
  const [bookings, setBookings] = useState<Map<string, BookingUpdateData>>(() => new Map());
  const [notifications, setNotifications] = useState<NotificationEventData[]>([]);
  const [offers, setOffers] = useState<Map<string, OfferEventData>>(() => new Map());
  const [lastEvent, setLastEvent] = useState<ServerRealtimeEvent | null>(null);
  const [connectionState, setConnectionState] = useState<ConnectionState>('closed');
  const wsRef = useRef<WebSocket | null>(null);
  const wsOpenRef = useRef(false);
  const supabaseOpenRef = useRef(false);
  const onOfferRef = useRef(onOffer);

  useEffect(() => {
    onOfferRef.current = onOffer;
  }, [onOffer]);

  const applyLocationUpdate = useCallback((data: LocationUpdateData) => {
    if (
      !data ||
      typeof data.vehicleId !== 'string' ||
      typeof data.lat !== 'number' ||
      typeof data.lng !== 'number'
    ) {
      return;
    }
    setVehicles((prev) => {
      const previous = prev.get(data.vehicleId);
      if (previous && Date.parse(previous.recordedAt) >= Date.parse(data.recordedAt)) return prev;
      return new Map(prev).set(data.vehicleId, data);
    });
    setLastEvent({ type: 'location:update', data });
  }, []);

  const send = useCallback((msg: ClientRealtimeMessage) => {
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify(msg));
    }
  }, []);

  useEffect(() => {
    let disposed = false;
    let socket: WebSocket | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let attempt = 0;
    const ids: string[] = JSON.parse(subscriptionKey);

    function connect() {
      if (disposed || !effectiveToken) return;

      const isBrowser = typeof window !== 'undefined';
      const isRemoteHost =
        isBrowser &&
        window.location.hostname !== 'localhost' &&
        window.location.hostname !== '127.0.0.1';
      const isTargetLocal = wsUrl.includes('localhost') || wsUrl.includes('127.0.0.1');

      if (isRemoteHost && isTargetLocal) {
        // In production without an explicit WebSocket server configured, skip connecting
        // to avoid browser console errors. The app uses Supabase Realtime channels & HTTP polling.
        if (!supabaseOpenRef.current) {
          setConnectionState('closed');
        }
        return;
      }

      setConnectionState(attempt === 0 ? 'connecting' : 'reconnecting');
      try {
        const ws = new WebSocket(wsUrl);
        socket = ws;
        wsRef.current = ws;
        ws.onopen = () => {
          if (disposed || socket !== ws) return;
          ws.send(JSON.stringify({ type: 'auth', token: effectiveToken }));
        };
        ws.onmessage = (event) => {
          if (disposed || socket !== ws) return;
          try {
            const message: ServerRealtimeMessage = JSON.parse(event.data);
            if (message.type === 'auth:success') {
              attempt = 0;
              wsOpenRef.current = true;
              setConnectionState('open');
              if (message.role === 'ADMIN') {
                ws.send(JSON.stringify({ type: 'subscribe', all: true }));
              } else if (ids.length > 0) {
                ws.send(JSON.stringify({ type: 'subscribe', vehicles: ids }));
              }
              return;
            }
            if (message.type === 'location:update') {
              applyLocationUpdate(message.data);
            } else if (message.type === 'booking:update') {
              setBookings((prev) => new Map(prev).set(message.data.bookingId, message.data));
              setLastEvent(message);
            } else if (message.type === 'notification') {
              setNotifications((prev) => [message.data, ...prev]);
              setLastEvent(message);
            } else if (message.type === 'offer') {
              setOffers((prev) => new Map(prev).set(message.data.offerId, message.data));
              onOfferRef.current?.(message.data);
              setLastEvent(message);
            }
          } catch {
            // Ignore invalid incoming payloads.
          }
        };
        ws.onclose = (event: CloseEvent) => {
          if (disposed || socket !== ws) return;
          socket = null;
          wsRef.current = null;
          wsOpenRef.current = false;
          if (!supabaseOpenRef.current) {
            setConnectionState('closed');
          }
          if (event?.code === 4001) return;
          if (attempt >= 3 && isTargetLocal) {
            return;
          }
          const delay = Math.min(30000, 1000 * Math.pow(1.5, attempt++));
          timer = setTimeout(connect, delay);
        };
        ws.onerror = () => {
          // The close handler schedules reconnection.
        };
      } catch {
        if (!supabaseOpenRef.current) {
          setConnectionState('closed');
        }
      }
    }

    queueMicrotask(() => {
      if (disposed) return;
      setVehicles(new Map());
      setBookings(new Map());
      setNotifications([]);
      setOffers(new Map());
      setLastEvent(null);
      if (!supabaseOpenRef.current) {
        setConnectionState('closed');
      }
      connect();
    });

    return () => {
      disposed = true;
      wsOpenRef.current = false;
      clearTimeout(timer);
      if (wsRef.current === socket) wsRef.current = null;
      socket?.close();
    };
    // Subscriptions are additive on the server: reconnect to remove old scope,
    // including when the vehicle list becomes empty or the account changes.
  }, [effectiveToken, wsUrl, subscriptionKey, role, userId, applyLocationUpdate]);

  // Supabase Realtime location broadcast subscription (primary push transport on Vercel)
  useEffect(() => {
    if (!isSupabaseConfigured || !userId) return;

    const ids: string[] = JSON.parse(subscriptionKey);
    const channelNames =
      role === 'ADMIN' && ids.length === 0
        ? ['tracking:fleet-live']
        : ids.slice(0, 20).map((id) => `tracking:vehicle-${id}`);

    if (channelNames.length === 0) {
      supabaseOpenRef.current = false;
      return;
    }

    let disposed = false;
    const subscribedTopics = new Set<string>();
    const activeChannels: ReturnType<typeof supabase.channel>[] = [];

    for (const channelName of channelNames) {
      const existing = supabase
        .getChannels()
        .find((c) => c.topic === `realtime:${channelName}` || c.topic === channelName);
      if (existing) {
        void supabase.removeChannel(existing);
      }

      const channel = supabase.channel(channelName);
      channel.on('broadcast', { event: 'location:update' }, ({ payload }) => {
        if (disposed || !payload) return;
        const incoming = payload as LocationUpdateData;
        if (role !== 'ADMIN' && !ids.includes(incoming.vehicleId)) {
          return;
        }
        applyLocationUpdate(incoming);
      });
      channel.subscribe((subStatus) => {
        if (disposed) return;
        if (subStatus === 'SUBSCRIBED') {
          subscribedTopics.add(channelName);
          supabaseOpenRef.current = true;
          setConnectionState('open');
        } else if (
          subStatus === 'CHANNEL_ERROR' ||
          subStatus === 'TIMED_OUT' ||
          subStatus === 'CLOSED'
        ) {
          subscribedTopics.delete(channelName);
          if (subscribedTopics.size === 0) {
            supabaseOpenRef.current = false;
            if (!wsOpenRef.current) {
              setConnectionState('closed');
            }
          }
        }
      });
      activeChannels.push(channel);
    }

    return () => {
      disposed = true;
      supabaseOpenRef.current = false;
      if (!wsOpenRef.current) {
        setConnectionState('closed');
      }
      for (const ch of activeChannels) {
        void supabase.removeChannel(ch);
      }
    };
  }, [subscriptionKey, role, userId, applyLocationUpdate]);

  return { vehicles, bookings, notifications, offers, lastEvent, connectionState, send };
}
