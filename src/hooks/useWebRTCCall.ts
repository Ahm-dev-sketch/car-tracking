'use client';

import { useState, useEffect, useRef, useCallback } from 'react';
import { supabase } from '@/lib/supabase';
import { sounds } from '@/lib/sound-effects';
import { attachRemoteAudioSink, resetRemoteAudioSink } from '@/lib/webrtc-audio-sink';
import {
  evaluateIncomingInvite,
  findExistingCallChannel,
  getCallChannelName,
} from '@/lib/call-signaling';

export type CallStatus = 'idle' | 'calling' | 'ringing' | 'connected' | 'ended';

export const CALL_TIMEOUT_MS = 30000; // 30 seconds call timeout

export interface CallLogEntry {
  type: 'COMPLETED' | 'MISSED' | 'REJECTED';
  durationSeconds: number;
}

export interface CallContext {
  bookingId?: string | null;
  tripId?: string | null;
}

export interface PartnerInfo {
  id: string;
  name: string;
  role?: string;
  bookingId?: string | null;
  tripId?: string | null;
}

interface UseWebRTCCallProps {
  currentUserId: string;
  currentUserName: string;
  currentUserRole?: string;
  remoteAudioRef?: React.RefObject<HTMLAudioElement | null>;
  onLogCall?: (
    entry: CallLogEntry,
    partnerId?: string | null,
    context?: CallContext
  ) => void;
}

const getIceServers = (): RTCIceServer[] => {
  const servers: RTCIceServer[] = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun2.l.google.com:19302' },
    { urls: 'stun:stun3.l.google.com:19302' },
    { urls: 'stun:stun4.l.google.com:19302' },
    { urls: 'stun:stun.relay.metered.ca:80' },
  ];

  const turnUrlEnv = process.env.NEXT_PUBLIC_TURN_URL?.trim();
  const turnUsername = process.env.NEXT_PUBLIC_TURN_USERNAME?.trim();
  const turnCredential = process.env.NEXT_PUBLIC_TURN_CREDENTIAL?.trim();

  if (turnUrlEnv && turnUsername && turnCredential) {
    const urls = turnUrlEnv
      .split(',')
      .map((u) => u.trim())
      .filter(Boolean);

    if (urls.length > 0) {
      servers.push({
        urls,
        username: turnUsername,
        credential: turnCredential,
      });
    }
  } else if (process.env.NODE_ENV !== 'production') {
    // Fallback OpenRelay jika diuji di local tanpa .env TURN
    servers.push(
      {
        urls: 'turn:openrelay.metered.ca:80',
        username: 'openrelayproject',
        credential: 'openrelayproject',
      },
      {
        urls: 'turn:openrelay.metered.ca:443',
        username: 'openrelayproject',
        credential: 'openrelayproject',
      },
      {
        urls: 'turn:openrelay.metered.ca:443?transport=tcp',
        username: 'openrelayproject',
        credential: 'openrelayproject',
      }
    );
  }

  return servers;
};

const getRtcConfig = (): RTCConfiguration => ({
  iceServers: getIceServers(),
  iceCandidatePoolSize: 10,
});

export function useWebRTCCall({
  currentUserId,
  currentUserName,
  currentUserRole = 'USER',
  remoteAudioRef,
  onLogCall,
}: UseWebRTCCallProps) {
  const [callStatus, setCallStatus] = useState<CallStatus>('idle');
  const [isMuted, setIsMuted] = useState(false);
  const [callDuration, setCallDuration] = useState(0);
  const [partnerInfo, setPartnerInfo] = useState<PartnerInfo | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [remoteStream, setRemoteStream] = useState<MediaStream | null>(null);
  const [missedCallsCount, setMissedCallsCount] = useState(0);

  const pcRef = useRef<RTCPeerConnection | null>(null);
  const localStreamRef = useRef<MediaStream | null>(null);
  const timerRef = useRef<NodeJS.Timeout | null>(null);
  const ringingTimeoutRef = useRef<NodeJS.Timeout | null>(null);
  const disconnectTimeoutRef = useRef<NodeJS.Timeout | null>(null);
  const channelRef = useRef<ReturnType<typeof supabase.channel> | null>(null);
  const pendingOfferRef = useRef<RTCSessionDescriptionInit | null>(null);
  const callDurationRef = useRef<number>(0);
  const callStatusRef = useRef<CallStatus>('idle');
  const pendingCandidatesRef = useRef<RTCIceCandidateInit[]>([]);
  const isCallerRef = useRef<boolean>(false);
  const outgoingIceQueueRef = useRef<RTCIceCandidateInit[]>([]);
  const outgoingIceTimerRef = useRef<NodeJS.Timeout | null>(null);
  const isIceRestartingRef = useRef<boolean>(false);
  const activeContextRef = useRef<CallContext>({});

  const peerChannelRef = useRef<ReturnType<typeof supabase.channel> | null>(null);
  const peerIdRef = useRef<string | null>(null);

  const onLogCallRef = useRef(onLogCall);
  const endCallRef = useRef<(explicitReason?: 'COMPLETED' | 'MISSED' | 'REJECTED') => void>(() => {});

  // Keep refs synchronized outside render
  useEffect(() => {
    callStatusRef.current = callStatus;
    callDurationRef.current = callDuration;
    onLogCallRef.current = onLogCall;
  }, [callStatus, callDuration, onLogCall]);

  // Peer (outgoing) channel management
  const removePeerChannel = useCallback(() => {
    if (peerChannelRef.current) {
      supabase.removeChannel(peerChannelRef.current);
      peerChannelRef.current = null;
    }
    peerIdRef.current = null;
  }, []);

  const ensurePeerChannel = useCallback(
    async (peerId: string) => {
      if (peerChannelRef.current && peerIdRef.current === peerId) return peerChannelRef.current;
      removePeerChannel();
      const channel = supabase.channel(getCallChannelName(peerId));
      await channel.subscribe();
      peerChannelRef.current = channel;
      peerIdRef.current = peerId;
      return channel;
    },
    [removePeerChannel]
  );

  const sendToPeer = useCallback(
    async (peerId: string, event: string, payload: Record<string, unknown>) => {
      if (!peerId) return;
      const channel = await ensurePeerChannel(peerId);
      channel.send({ type: 'broadcast', event, payload });
    },
    [ensurePeerChannel]
  );

  // Clear timers, outgoing buffers, and streams
  const cleanupCall = useCallback(() => {
    sounds.stopAll();

    if (ringingTimeoutRef.current) {
      clearTimeout(ringingTimeoutRef.current);
      ringingTimeoutRef.current = null;
    }

    if (disconnectTimeoutRef.current) {
      clearTimeout(disconnectTimeoutRef.current);
      disconnectTimeoutRef.current = null;
    }

    if (timerRef.current) {
      clearInterval(timerRef.current);
      timerRef.current = null;
    }

    if (outgoingIceTimerRef.current) {
      clearInterval(outgoingIceTimerRef.current);
      outgoingIceTimerRef.current = null;
    }
    outgoingIceQueueRef.current = [];
    isCallerRef.current = false;
    isIceRestartingRef.current = false;
    activeContextRef.current = {};

    if (localStreamRef.current) {
      localStreamRef.current.getTracks().forEach((track) => track.stop());
      localStreamRef.current = null;
    }

    if (pcRef.current) {
      pcRef.current.onicecandidate = null;
      pcRef.current.ontrack = null;
      pcRef.current.oniceconnectionstatechange = null;
      pcRef.current.onconnectionstatechange = null;
      pcRef.current.close();
      pcRef.current = null;
    }

    pendingOfferRef.current = null;
    pendingCandidatesRef.current = [];
    removePeerChannel();
    setRemoteStream(null);
    setIsMuted(false);

    // Reset the remote audio sink so the next call re-attaches a fresh stream.
    resetRemoteAudioSink(remoteAudioRef?.current);
  }, [remoteAudioRef, removePeerChannel]);

  // Synchronously unlock audio for mobile browsers (iOS Safari & Chrome Android)
  const unlockAudioForMobile = useCallback(() => {
    if (remoteAudioRef?.current) {
      remoteAudioRef.current.muted = false;
      remoteAudioRef.current.play().catch(() => {});
    }
    if (typeof window !== 'undefined') {
      try {
        const AudioCtx =
          window.AudioContext ||
          (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
        if (AudioCtx) {
          const ctx = new AudioCtx();
          if (ctx.state === 'suspended') {
            ctx.resume().catch(() => {});
          }
        }
      } catch {}
    }
  }, [remoteAudioRef]);

  // Outgoing ICE Candidate buffer with 50ms interval to prevent Supabase Realtime broadcast rate limiting
  const flushOutgoingIceCandidates = useCallback(() => {
    if (outgoingIceTimerRef.current) return;

    outgoingIceTimerRef.current = setInterval(() => {
      if (outgoingIceQueueRef.current.length === 0) {
        if (outgoingIceTimerRef.current) {
          clearInterval(outgoingIceTimerRef.current);
          outgoingIceTimerRef.current = null;
        }
        return;
      }

      const candidate = outgoingIceQueueRef.current.shift();
      const peerId = peerIdRef.current;
      if (candidate && peerId) {
        void sendToPeer(peerId, 'webrtc-ice', {
          fromUserId: currentUserId,
          toUserId: peerId,
          candidate,
        });
      }
    }, 50);
  }, [currentUserId, sendToPeer]);

  const queueOutgoingIceCandidate = useCallback((candidate: RTCIceCandidateInit) => {
    outgoingIceQueueRef.current.push(candidate);
    flushOutgoingIceCandidates();
  }, [flushOutgoingIceCandidates]);

  const startTimer = useCallback(() => {
    if (timerRef.current) clearInterval(timerRef.current);
    setCallDuration(0);
    callDurationRef.current = 0;
    timerRef.current = setInterval(() => {
      setCallDuration((prev) => {
        const next = prev + 1;
        callDurationRef.current = next;
        return next;
      });
    }, 1000);
  }, []);

  // Helper to drain buffered candidates received before remoteDescription
  const drainPendingIceCandidates = async (pc: RTCPeerConnection) => {
    if (pendingCandidatesRef.current.length > 0) {
      console.log(`[WebRTC ICE]: Flushing ${pendingCandidatesRef.current.length} buffered candidates`);
      const candidates = [...pendingCandidatesRef.current];
      pendingCandidatesRef.current = [];
      for (const cand of candidates) {
        try {
          await pc.addIceCandidate(new RTCIceCandidate(cand));
        } catch (err) {
          console.warn('[WebRTC ICE]: Error adding buffered candidate:', err);
        }
      }
    }
  };

  // ICE Restart trigger for network switching / reconnection (caller side)
  const triggerIceRestart = useCallback(async (pc: RTCPeerConnection) => {
    if (isIceRestartingRef.current) return;
    const peerId = partnerInfo?.id;
    if (!peerId) return;
    try {
      isIceRestartingRef.current = true;
      console.log('[WebRTC ICE]: Triggering ICE restart for re-routing...');
      if (typeof pc.restartIce === 'function') {
        pc.restartIce();
      }
      const offer = await pc.createOffer({ iceRestart: true });
      await pc.setLocalDescription(offer);

      await sendToPeer(peerId, 'call-invite', {
        fromUserId: currentUserId,
        fromName: currentUserName,
        fromRole: currentUserRole,
        toUserId: peerId,
        offer,
        isIceRestart: true,
      });

      setTimeout(() => {
        isIceRestartingRef.current = false;
      }, 5000);
    } catch (err) {
      console.warn('[WebRTC ICE]: Failed to trigger ICE restart:', err);
      isIceRestartingRef.current = false;
    }
  }, [currentUserId, currentUserName, currentUserRole, partnerInfo, sendToPeer]);

  // Initialize RTCPeerConnection
  const getOrCreatePeerConnection = useCallback(() => {
    if (pcRef.current) return pcRef.current;

    const pc = new RTCPeerConnection(getRtcConfig());

    pc.onicecandidate = (event) => {
      if (event.candidate) {
        queueOutgoingIceCandidate(event.candidate.toJSON());
      }
    };

    const clearDisconnectGracePeriod = () => {
      if (disconnectTimeoutRef.current) {
        console.log('[WebRTC]: Connection recovered, cancelling disconnect grace period.');
        clearTimeout(disconnectTimeoutRef.current);
        disconnectTimeoutRef.current = null;
      }
    };

    const handleConnectionDisconnected = () => {
      if (disconnectTimeoutRef.current) return;
      console.warn('[WebRTC]: Connection temporarily disconnected, granting 10s grace period for re-routing...');
      disconnectTimeoutRef.current = setTimeout(() => {
        console.warn('[WebRTC]: Connection failed to reconnect within 10s grace period. Ending call.');
        endCallRef.current();
      }, 10000);
    };

    pc.oniceconnectionstatechange = () => {
      console.log('[ICE State]:', pc.iceConnectionState);
      if (pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed') {
        clearDisconnectGracePeriod();
        isIceRestartingRef.current = false;
        if (ringingTimeoutRef.current) {
          clearTimeout(ringingTimeoutRef.current);
          ringingTimeoutRef.current = null;
        }
        console.log('[WebRTC Audio]: ICE media connectivity fully established');
      } else if (pc.iceConnectionState === 'disconnected') {
        handleConnectionDisconnected();
        if (callStatusRef.current === 'connected' && isCallerRef.current) {
          triggerIceRestart(pc);
        }
      } else if (pc.iceConnectionState === 'failed') {
        if (callStatusRef.current === 'connected' && isCallerRef.current && !isIceRestartingRef.current) {
          console.warn('[WebRTC Audio]: ICE failed, attempting emergency ICE restart before ending...');
          triggerIceRestart(pc);
        } else {
          clearDisconnectGracePeriod();
          console.warn('[WebRTC Audio]: ICE connection permanently failed in production');
          endCallRef.current();
        }
      }
    };

    pc.ontrack = (event) => {
      console.log('[WebRTC ontrack]: Received remote track', event.track.kind, event.streams);
      const stream = event.streams && event.streams[0] ? event.streams[0] : new MediaStream([event.track]);
      setRemoteStream(stream);
      attachRemoteAudioSink(remoteAudioRef?.current, stream);
    };

    pc.onconnectionstatechange = () => {
      console.log('[WebRTC Connection State]:', pc.connectionState);
      if (pc.connectionState === 'connected') {
        clearDisconnectGracePeriod();
        sounds.stopAll();
        if (ringingTimeoutRef.current) {
          clearTimeout(ringingTimeoutRef.current);
          ringingTimeoutRef.current = null;
        }
        setCallStatus('connected');
        if (!timerRef.current) {
          startTimer();
        }
      } else if (pc.connectionState === 'disconnected') {
        handleConnectionDisconnected();
      } else if (pc.connectionState === 'failed') {
        clearDisconnectGracePeriod();
        console.warn('[WebRTC]: PeerConnection permanently failed');
        endCallRef.current();
      }
    };

    pcRef.current = pc;
    return pc;
  }, [queueOutgoingIceCandidate, remoteAudioRef, startTimer, triggerIceRestart]);

  // Acquire microphone stream
  const getLocalAudioStream = async () => {
    if (localStreamRef.current) return localStreamRef.current;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
        video: false,
      });
      localStreamRef.current = stream;
      return stream;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Izin mikrofon diperlukan untuk panggilan suara';
      setErrorMessage(msg);
      throw err;
    }
  };

  // Start outgoing call
  const startCall = async (
    targetUserId: string,
    targetName: string,
    targetRole?: string,
    context?: CallContext
  ) => {
    // 1. Synchronously unlock audio for mobile browsers on user click gesture
    unlockAudioForMobile();
    isCallerRef.current = true;

    try {
      setErrorMessage(null);
      activeContextRef.current = context ?? {};
      setPartnerInfo({ id: targetUserId, name: targetName, role: targetRole });
      setCallStatus('calling');
      sounds.startRingback();

      const stream = await getLocalAudioStream();
      const pc = getOrCreatePeerConnection();

      stream.getTracks().forEach((track) => {
        pc.addTrack(track, stream);
      });

      // Create WebRTC Offer
      const offer = await pc.createOffer({
        offerToReceiveAudio: true,
      });
      await pc.setLocalDescription(offer);

      // Ensure the peer's inbox channel is joined before sending signaling
      await ensurePeerChannel(targetUserId);

      // Send call invitation containing offer
      await sendToPeer(targetUserId, 'call-invite', {
        fromUserId: currentUserId,
        fromName: currentUserName,
        fromRole: currentUserRole,
        toUserId: targetUserId,
        offer,
        bookingId: context?.bookingId ?? null,
        tripId: context?.tripId ?? null,
      });

      // Clear any prior ringing timer
      if (ringingTimeoutRef.current) {
        clearTimeout(ringingTimeoutRef.current);
        ringingTimeoutRef.current = null;
      }

      // Auto call-timeout for outgoing call (30 seconds)
      ringingTimeoutRef.current = setTimeout(() => {
        if (callStatusRef.current === 'calling') {
          console.log('[WebRTC Call]: Outgoing call timed out after 30s with no answer');

          // 1. Broadcast timeout signal & call-end to recipient
          void sendToPeer(targetUserId, 'webrtc-timeout', {
            fromUserId: currentUserId,
            toUserId: targetUserId,
            reason: 'MISSED',
          });

          void sendToPeer(targetUserId, 'call-end', {
            fromUserId: currentUserId,
            toUserId: targetUserId,
            reason: 'MISSED',
          });

          // 2. Stop audio ringback and play hangup
          sounds.stopAll();
          sounds.playHangup();

          // 3. UI feedback
          setErrorMessage('Tidak ada jawaban');

          // 4. Log missed call event to chat history & database
          onLogCallRef.current?.(
            { type: 'MISSED', durationSeconds: 0 },
            targetUserId,
            activeContextRef.current
          );

          // 5. Cleanup connections
          cleanupCall();
          setCallStatus('ended');

          setTimeout(() => {
            setCallStatus('idle');
            setPartnerInfo(null);
            setErrorMessage(null);
            setCallDuration(0);
          }, 2500);
        }
      }, CALL_TIMEOUT_MS);
    } catch (err: unknown) {
      cleanupCall();
      setCallStatus('idle');
      setErrorMessage(err instanceof Error ? err.message : 'Gagal memulai panggilan suara');
    }
  };

  // Callee accepts incoming call
  const acceptCall = async () => {
    if (!partnerInfo) return;

    // 1. Synchronously unlock audio for mobile browsers on user click gesture
    unlockAudioForMobile();
    isCallerRef.current = false;

    sounds.stopAll();
    if (ringingTimeoutRef.current) {
      clearTimeout(ringingTimeoutRef.current);
      ringingTimeoutRef.current = null;
    }

    try {
      setErrorMessage(null);
      setCallStatus('connected');
      startTimer();

      const stream = await getLocalAudioStream();
      const pc = getOrCreatePeerConnection();

      stream.getTracks().forEach((track) => {
        pc.addTrack(track, stream);
      });

      await ensurePeerChannel(partnerInfo.id);

      if (pendingOfferRef.current) {
        await pc.setRemoteDescription(new RTCSessionDescription(pendingOfferRef.current));
        await drainPendingIceCandidates(pc);
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);

        await sendToPeer(partnerInfo.id, 'call-accept', {
          fromUserId: currentUserId,
          toUserId: partnerInfo.id,
          answer,
        });
      }
    } catch (err: unknown) {
      endCall('REJECTED');
      setErrorMessage(err instanceof Error ? err.message : 'Gagal menerima panggilan');
    }
  };

  // Callee rejects incoming call
  const rejectCall = () => {
    sounds.stopAll();
    sounds.playHangup();

    if (ringingTimeoutRef.current) {
      clearTimeout(ringingTimeoutRef.current);
      ringingTimeoutRef.current = null;
    }

    if (partnerInfo) {
      void sendToPeer(partnerInfo.id, 'call-reject', {
        fromUserId: currentUserId,
        toUserId: partnerInfo.id,
      });

      onLogCallRef.current?.(
        { type: 'REJECTED', durationSeconds: 0 },
        partnerInfo.id,
        activeContextRef.current
      );
    }

    cleanupCall();
    setCallStatus('idle');
    setPartnerInfo(null);
  };

  // End active call
  const endCall = (explicitReason?: 'COMPLETED' | 'MISSED' | 'REJECTED') => {
    const finalDuration = callDurationRef.current;
    const finalStatus = callStatusRef.current;
    const partner = partnerInfo;

    sounds.stopAll();
    sounds.playHangup();

    if (ringingTimeoutRef.current) {
      clearTimeout(ringingTimeoutRef.current);
      ringingTimeoutRef.current = null;
    }

    if (partner) {
      void sendToPeer(partner.id, 'call-end', {
        fromUserId: currentUserId,
        toUserId: partner.id,
        reason: explicitReason,
      });

      const entryType: 'COMPLETED' | 'MISSED' | 'REJECTED' =
        explicitReason ?? (finalStatus === 'connected' && finalDuration > 0 ? 'COMPLETED' : 'MISSED');

      onLogCallRef.current?.(
        { type: entryType, durationSeconds: finalDuration },
        partner.id,
        activeContextRef.current
      );
    }

    cleanupCall();
    setCallStatus('ended');
    setTimeout(() => {
      setCallStatus('idle');
      setPartnerInfo(null);
      setCallDuration(0);
    }, 1500);
  };

  useEffect(() => {
    endCallRef.current = endCall;
  });

  // Toggle Mute
  const toggleMute = () => {
    if (localStreamRef.current) {
      const audioTrack = localStreamRef.current.getAudioTracks()[0];
      if (audioTrack) {
        audioTrack.enabled = !audioTrack.enabled;
        setIsMuted(!audioTrack.enabled);
      }
    }
  };

  // Supabase Realtime Signaling Listener (self inbox channel)
  useEffect(() => {
    if (!currentUserId) return;

    const existing = findExistingCallChannel(supabase.getChannels(), currentUserId);
    if (existing) {
      supabase.removeChannel(existing);
    }

    const channel = supabase.channel(getCallChannelName(currentUserId));
    channelRef.current = channel;

    // Incoming call invite
    channel.on('broadcast', { event: 'call-invite' }, async ({ payload }) => {
      // Handle ICE restart during active connected call
      if (payload.isIceRestart && pcRef.current) {
        if (payload.toUserId && payload.toUserId !== currentUserId) return;
        if (payload.fromUserId === currentUserId) return;
        console.log('[WebRTC ICE]: Received ICE restart offer from caller');
        try {
          const pc = pcRef.current;
          await pc.setRemoteDescription(new RTCSessionDescription(payload.offer));
          await drainPendingIceCandidates(pc);
          const answer = await pc.createAnswer();
          await pc.setLocalDescription(answer);
          void sendToPeer(payload.fromUserId, 'call-accept', {
            fromUserId: currentUserId,
            toUserId: payload.fromUserId,
            answer,
            isIceRestart: true,
          });
        } catch (err) {
          console.warn('[WebRTC ICE]: Error answering ICE restart offer:', err);
        }
        return;
      }

      const decision = evaluateIncomingInvite(payload, currentUserId, callStatusRef.current);
      if (decision.kind === 'ignore') return;
      if (decision.kind === 'busy') {
        // Line busy
        void sendToPeer(payload.fromUserId, 'call-busy', {
          fromUserId: currentUserId,
          toUserId: payload.fromUserId,
        });
        return;
      }

      // decision.kind === 'ring'
      // Verify call-invite authenticity via authenticated REST before ringing to block unauthenticated broadcast spoofing
      if (payload.bookingId) {
        try {
          const authRes = await fetch(`/api/bookings/${encodeURIComponent(String(payload.bookingId))}`, {
            cache: 'no-store',
          });
          if (!authRes.ok) {
            return;
          }
          const bookingJson = (await authRes.json().catch(() => null)) as {
            data?: { userId?: string; driver?: { user?: { id?: string }; userId?: string } | null };
          } | null;
          const b = bookingJson?.data;
          if (!b) return;
          const callerId = String(payload.fromUserId || '');
          const isValidBookingCaller =
            callerId === b.userId ||
            callerId === b.driver?.userId ||
            callerId === b.driver?.user?.id ||
            payload.fromRole === 'ADMIN';
          if (!isValidBookingCaller) {
            return;
          }
        } catch {
          return;
        }
      } else if (!payload.tripId) {
        return;
      }

      // Store offer for manual user acceptance
      pendingOfferRef.current = payload.offer;
      activeContextRef.current = {
        bookingId: payload.bookingId ?? null,
        tripId: payload.tripId ?? null,
      };

      setPartnerInfo({
        id: payload.fromUserId,
        name: payload.fromName || 'Pengguna',
        role: payload.fromRole,
        bookingId: payload.bookingId ?? null,
        tripId: payload.tripId ?? null,
      });

      setCallStatus('ringing');
      sounds.startRingtone();

      // Auto-missed call backup timer on callee (30 seconds)
      if (ringingTimeoutRef.current) clearTimeout(ringingTimeoutRef.current);
      ringingTimeoutRef.current = setTimeout(() => {
        if (callStatusRef.current === 'ringing') {
          console.log('[WebRTC Call]: Incoming call timed out after 30s with no answer');
          sounds.stopAll();
          sounds.playHangup();
          setMissedCallsCount((c) => c + 1);
          setErrorMessage('Panggilan tak terjawab');
          cleanupCall();
          setCallStatus('ended');
          setTimeout(() => {
            setCallStatus('idle');
            setPartnerInfo(null);
            setErrorMessage(null);
            setCallDuration(0);
          }, 2500);
        }
      }, CALL_TIMEOUT_MS);
    });

    // Remote caller timed out (30s)
    channel.on('broadcast', { event: 'webrtc-timeout' }, ({ payload }) => {
      if (payload.toUserId && payload.toUserId !== currentUserId) return;
      console.log('[WebRTC Call]: Received webrtc-timeout signal from caller');

      sounds.stopAll();
      sounds.playHangup();

      if (ringingTimeoutRef.current) {
        clearTimeout(ringingTimeoutRef.current);
        ringingTimeoutRef.current = null;
      }

      if (callStatusRef.current === 'ringing') {
        setMissedCallsCount((c) => c + 1);
      }

      setErrorMessage('Panggilan tak terjawab');
      cleanupCall();
      setCallStatus('ended');

      setTimeout(() => {
        setCallStatus('idle');
        setPartnerInfo(null);
        setErrorMessage(null);
        setCallDuration(0);
      }, 2500);
    });

    // Remote accepted our call
    channel.on('broadcast', { event: 'call-accept' }, async ({ payload }) => {
      if (payload.toUserId && payload.toUserId !== currentUserId) return;
      sounds.stopAll();

      if (ringingTimeoutRef.current) {
        clearTimeout(ringingTimeoutRef.current);
        ringingTimeoutRef.current = null;
      }

      try {
        if (payload.answer && pcRef.current) {
          await pcRef.current.setRemoteDescription(new RTCSessionDescription(payload.answer));
          await drainPendingIceCandidates(pcRef.current);
        }
        if (callStatusRef.current !== 'connected') {
          setCallStatus('connected');
          startTimer();
        }
      } catch (err) {
        console.error('Failed to set remote answer:', err);
      }
    });

    // Remote rejected call
    channel.on('broadcast', { event: 'call-reject' }, ({ payload }) => {
      if (payload.toUserId && payload.toUserId !== currentUserId) return;
      sounds.stopAll();
      sounds.playHangup();
      setErrorMessage('Panggilan ditolak oleh lawan bicara');
      cleanupCall();
      setCallStatus('ended');
      setTimeout(() => {
        setCallStatus('idle');
        setPartnerInfo(null);
        setErrorMessage(null);
        setCallDuration(0);
      }, 2000);
    });

    // Remote busy
    channel.on('broadcast', { event: 'call-busy' }, ({ payload }) => {
      if (payload.toUserId && payload.toUserId !== currentUserId) return;
      sounds.stopAll();
      sounds.playHangup();
      setErrorMessage('Lawan bicara sedang dalam panggilan lain');
      cleanupCall();
      setCallStatus('ended');
      setTimeout(() => {
        setCallStatus('idle');
        setPartnerInfo(null);
        setErrorMessage(null);
        setCallDuration(0);
      }, 2000);
    });

    // Remote ended call
    channel.on('broadcast', { event: 'call-end' }, ({ payload }) => {
      if (payload.toUserId && payload.toUserId !== currentUserId) return;
      sounds.stopAll();
      sounds.playHangup();

      if (ringingTimeoutRef.current) {
        clearTimeout(ringingTimeoutRef.current);
        ringingTimeoutRef.current = null;
      }

      if (callStatusRef.current === 'ringing' || payload?.reason === 'MISSED') {
        setMissedCallsCount((c) => c + 1);
        setErrorMessage('Panggilan tak terjawab');
      }

      cleanupCall();
      setCallStatus('ended');
      setTimeout(() => {
        setCallStatus('idle');
        setPartnerInfo(null);
        setCallDuration(0);
        setErrorMessage(null);
      }, 2000);
    });

    // ICE Candidate
    channel.on('broadcast', { event: 'webrtc-ice' }, async ({ payload }) => {
      if (payload.toUserId && payload.toUserId !== currentUserId) return;
      if (payload.fromUserId === currentUserId) return;
      const candidates: RTCIceCandidateInit[] = payload.candidates
        ? payload.candidates
        : payload.candidate
        ? [payload.candidate]
        : [];

      if (candidates.length === 0) return;

      const pc = pcRef.current;
      for (const cand of candidates) {
        if (pc && pc.remoteDescription && pc.remoteDescription.type) {
          try {
            await pc.addIceCandidate(new RTCIceCandidate(cand));
          } catch (err) {
            console.warn('[WebRTC ICE]: Error adding immediate candidate, queuing:', err);
            pendingCandidatesRef.current.push(cand);
          }
        } else {
          console.log('[WebRTC ICE]: Remote description not yet set, buffering candidate to queue');
          pendingCandidatesRef.current.push(cand);
        }
      }
    });

    channel.subscribe();

    return () => {
      sounds.stopAll();
      supabase.removeChannel(channel);
      channelRef.current = null;
      cleanupCall();
    };
  }, [currentUserId, cleanupCall, startTimer]);

  return {
    callStatus,
    isMuted,
    callDuration,
    partnerInfo,
    errorMessage,
    remoteStream,
    missedCallsCount,
    startCall,
    acceptCall,
    rejectCall,
    endCall,
    toggleMute,
    clearMissedCalls: () => setMissedCallsCount(0),
  };
}