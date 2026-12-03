'use client';
import { createContext, useCallback, useContext, useMemo, useRef, useState } from 'react';
import { useSession } from 'next-auth/react';
import { useWebRTCCall, CallStatus, CallLogEntry, PartnerInfo } from '@/hooks/useWebRTCCall';
import { VoiceCallModal } from '@/components/call/VoiceCallModal';
import { ActiveCallBar } from '@/components/call/ActiveCallBar';
import { useTranslation } from '@/components/providers/LanguageProvider';

export interface StartCallInput {
  bookingId?: string | null;
  tripId?: string | null;
  targetUserId: string;
  targetName: string;
  targetRole?: string;
}

interface GlobalCallContextValue {
  callStatus: CallStatus;
  isMuted: boolean;
  callDuration: number;
  partnerInfo: PartnerInfo | null;
  errorMessage: string | null;
  missedCallsCount: number;
  remoteStream: MediaStream | null;
  startCall: (input: StartCallInput) => void;
  acceptCall: () => void;
  rejectCall: () => void;
  endCall: () => void;
  toggleMute: () => void;
  clearMissedCalls: () => void;
  isMinimized: boolean;
  minimize: () => void;
  restore: () => void;
}

const GlobalCallContext = createContext<GlobalCallContextValue | null>(null);

export function useGlobalCall(): GlobalCallContextValue {
  const ctx = useContext(GlobalCallContext);
  if (!ctx) throw new Error('useGlobalCall must be used within GlobalCallProvider');
  return ctx;
}

export function GlobalCallProvider({ children }: { children: React.ReactNode }) {
  const { data: session } = useSession();
  const userId = (session?.user as { id?: string } | undefined)?.id ?? '';
  const userName = session?.user?.name ?? '';

  const { t, format } = useTranslation();

  const remoteAudioRef = useRef<HTMLAudioElement | null>(null);
  const [isMinimized, setIsMinimized] = useState(false);

  const handleLogCall = useCallback(
    async (entry: CallLogEntry, partnerId?: string | null, context?: { bookingId?: string | null; tripId?: string | null }) => {
      let text = '';
      if (entry.type === 'COMPLETED') {
        const mins = Math.floor(entry.durationSeconds / 60);
        const secs = entry.durationSeconds % 60;
        const durStr = `${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
        text = format(t.comms.callLogCompleted, { duration: durStr });
      } else if (entry.type === 'MISSED') {
        text = t.comms.callLogMissed;
      } else {
        text = t.comms.callLogRejected;
      }

      try {
        await fetch('/api/call/log', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            bookingId: context?.bookingId,
            tripId: context?.tripId,
            receiverId: partnerId,
            status: entry.type,
            durationSeconds: entry.durationSeconds,
            message: text,
          }),
        });
      } catch {
        // Best-effort logging; no chat-message fallback at the global layer.
      }
    },
    [t, format]
  );

  const call = useWebRTCCall({
    currentUserId: userId,
    currentUserName: userName,
    remoteAudioRef,
    onLogCall: handleLogCall,
  });

  const startCall = useCallback(
    (input: StartCallInput) => {
      call.startCall(input.targetUserId, input.targetName, input.targetRole, {
        bookingId: input.bookingId,
        tripId: input.tripId,
      });
      setIsMinimized(false);
    },
    [call.startCall]
  );

  const minimize = useCallback(() => setIsMinimized(true), []);
  const restore = useCallback(() => setIsMinimized(false), []);

  const value = useMemo<GlobalCallContextValue>(
    () => ({
      callStatus: call.callStatus,
      isMuted: call.isMuted,
      callDuration: call.callDuration,
      partnerInfo: call.partnerInfo,
      errorMessage: call.errorMessage,
      missedCallsCount: call.missedCallsCount,
      remoteStream: call.remoteStream,
      startCall,
      acceptCall: call.acceptCall,
      rejectCall: call.rejectCall,
      endCall: call.endCall,
      toggleMute: call.toggleMute,
      clearMissedCalls: call.clearMissedCalls,
      isMinimized,
      minimize,
      restore,
    }),
    [
      call.callStatus,
      call.isMuted,
      call.callDuration,
      call.partnerInfo,
      call.errorMessage,
      call.missedCallsCount,
      call.remoteStream,
      call.acceptCall,
      call.rejectCall,
      call.endCall,
      call.toggleMute,
      call.clearMissedCalls,
      startCall,
      isMinimized,
      minimize,
      restore,
    ]
  );

  return (
    <GlobalCallContext.Provider value={value}>
      {children}
      <audio ref={remoteAudioRef} autoPlay playsInline muted={false} />
      <VoiceCallModal
        callStatus={call.callStatus}
        isMuted={call.isMuted}
        callDuration={call.callDuration}
        partnerName={call.partnerInfo?.name ?? ''}
        partnerRole={call.partnerInfo?.role}
        errorMessage={call.errorMessage}
        remoteStream={call.remoteStream}
        audioRef={remoteAudioRef}
        contextLabel={
          call.partnerInfo?.bookingId
            ? format(t.comms.bookingRef, { code: call.partnerInfo.bookingId.slice(0, 8) })
            : undefined
        }
        onAccept={call.acceptCall}
        onReject={call.rejectCall}
        onEndCall={() => {
          call.endCall();
          setIsMinimized(false);
        }}
        onToggleMute={call.toggleMute}
        onMinimize={minimize}
      />
      <ActiveCallBar
        visible={isMinimized && call.callStatus === 'connected'}
        partnerName={call.partnerInfo?.name ?? ''}
        callDuration={call.callDuration}
        onRestore={restore}
        onEnd={() => {
          call.endCall();
          setIsMinimized(false);
        }}
      />
    </GlobalCallContext.Provider>
  );
}