'use client';

import { useState } from 'react';
import { Icon } from '@/components/ui/Icon';
import { ChatDrawer } from '@/components/chat/ChatDrawer';
import { useGlobalCall } from '@/components/call/GlobalCallProvider';
import { useRealtimeChat } from '@/hooks/useRealtimeChat';
import { useTranslation } from '@/components/providers/LanguageProvider';

interface TripCommunicationWidgetProps {
  bookingId?: string | null;
  tripId?: string | null;
  currentUserId: string;
  currentUserName: string;
  currentUserRole?: 'USER' | 'DRIVER' | 'ADMIN';
  /** Conversation to open: admin↔user or driver↔user. Defaults to driver↔user. */
  scope?: 'ADMIN_USER' | 'DRIVER_USER';
  partnerId?: string | null;
  partnerName: string;
  partnerRole?: string;
  variant?: 'buttons' | 'floating' | 'bar';
}

export function TripCommunicationWidget({
  bookingId,
  tripId,
  currentUserId,
  currentUserName,
  currentUserRole = 'USER',
  scope = 'DRIVER_USER',
  partnerId,
  partnerName,
  partnerRole = 'Driver',
  variant = 'buttons',
}: TripCommunicationWidgetProps) {
  const { t, format } = useTranslation();
  const [isChatOpen, setIsChatOpen] = useState(false);

  // Single Realtime Chat Hook instance
  const {
    messages,
    isLoading,
    isSending,
    error,
    unreadCount,
    sendMessage,
    clearUnread,
  } = useRealtimeChat({
    bookingId,
    tripId,
    currentUserId,
    currentUserName,
    currentUserRole,
    scope,
    isOpen: isChatOpen,
  });

  // Global voice-call lifecycle (provider owns signaling, audio, and modal)
  const { startCall, missedCallsCount, clearMissedCalls } = useGlobalCall();

  const handleStartCall = () => {
    if (!partnerId) return;
    clearMissedCalls();
    startCall({
      bookingId,
      tripId,
      targetUserId: partnerId,
      targetName: partnerName,
      targetRole: partnerRole,
    });
  };

  const handleOpenChat = () => {
    clearUnread();
    setIsChatOpen(true);
  };

  /* Count badges: a quiet crimson dot for messages, danger red only for missed calls */
  const countBadge =
    'flex min-w-5 items-center justify-center rounded-full px-1.5 font-mono text-[10px] font-semibold tabular-nums';

  return (
    <>
      {/* Communication Buttons Presentation */}
      {variant === 'buttons' && (
        <div className="flex flex-wrap items-center gap-2">
          {/* Chat Button */}
          <button
            type="button"
            onClick={handleOpenChat}
            className="relative inline-flex min-h-11 cursor-pointer items-center justify-center gap-2 rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-xs font-semibold text-slate-700 transition-colors hover:border-slate-300 hover:bg-slate-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900"
          >
            <Icon name="message" className="size-4 text-brand-600" />
            <span>{t.comms.inAppChat}</span>
            {unreadCount > 0 && (
              <span className={`${countBadge} bg-brand-600 text-white`}>
                {unreadCount}
              </span>
            )}
          </button>

          {/* Voice Call Button */}
          {partnerId && (
            <button
              type="button"
              onClick={handleStartCall}
              className="relative inline-flex min-h-11 cursor-pointer items-center justify-center gap-2 rounded-lg bg-slate-900 px-3.5 py-2 text-xs font-semibold text-white transition-colors hover:bg-slate-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900"
            >
              <Icon name="phone" className="size-4" />
              <span>{t.comms.inAppCall}</span>
              {missedCallsCount > 0 && (
                <span className={`${countBadge} bg-danger-600 text-white`}>
                  {missedCallsCount}
                </span>
              )}
            </button>
          )}
        </div>
      )}

      {/* Floating Presentation */}
      {variant === 'floating' && (
        <div className="fixed bottom-[calc(5.875rem+env(safe-area-inset-bottom,0px))] right-4 z-40 flex flex-col gap-2.5 lg:bottom-6 lg:right-6">
          {partnerId && (
            <button
              type="button"
              onClick={handleStartCall}
              title={format(t.comms.callTooltip, { name: partnerName })}
              className="relative flex size-12 cursor-pointer items-center justify-center rounded-full bg-slate-900 text-white transition-colors hover:bg-slate-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900"
            >
              <Icon name="phone" className="size-5" />
              {missedCallsCount > 0 && (
                <span className="absolute -right-1.5 -top-1.5 flex size-5 items-center justify-center rounded-full border border-white bg-danger-600 font-mono text-[10px] font-semibold tabular-nums text-white">
                  {missedCallsCount}
                </span>
              )}
            </button>
          )}
          <button
            type="button"
            onClick={handleOpenChat}
            title={format(t.comms.chatTooltip, { name: partnerName })}
            className="relative flex size-12 cursor-pointer items-center justify-center rounded-full bg-brand-600 text-white transition-colors hover:bg-brand-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900"
          >
            <Icon name="message" className="size-5" />
            {unreadCount > 0 && (
              <span className="absolute -right-1.5 -top-1.5 flex size-5 items-center justify-center rounded-full border border-white bg-white font-mono text-[10px] font-semibold tabular-nums text-brand-700">
                {unreadCount}
              </span>
            )}
          </button>
        </div>
      )}

      {/* Bar Presentation */}
      {variant === 'bar' && (
        <div className="flex w-full flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white p-3">
          <div className="flex min-w-0 items-center gap-2.5">
            <div className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-brand-50 text-brand-600">
              <Icon name="message" className="size-4" />
            </div>
            <div className="min-w-0">
              <p className="truncate text-xs font-semibold text-slate-900">{t.comms.fleetComms}</p>
              <p className="truncate text-[11px] font-medium text-slate-500">{format(t.comms.connectedWith, { name: partnerName })}</p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handleOpenChat}
              className="relative inline-flex min-h-9 cursor-pointer items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-semibold text-slate-700 transition-colors hover:border-slate-300 hover:bg-slate-50"
            >
              <span>{t.comms.chatBtn}</span>
              {unreadCount > 0 && (
                <span className={`${countBadge} bg-brand-600 text-white`}>
                  {unreadCount}
                </span>
              )}
            </button>
            {partnerId && (
              <button
                type="button"
                onClick={handleStartCall}
                className="relative inline-flex min-h-9 cursor-pointer items-center gap-1.5 rounded-lg bg-slate-900 px-2.5 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-slate-800"
              >
                <Icon name="phone" className="size-3.5" />
                <span>{t.comms.callBtn}</span>
                {missedCallsCount > 0 && (
                  <span className={`${countBadge} bg-danger-600 text-white`}>
                    {missedCallsCount}
                  </span>
                )}
              </button>
            )}
          </div>
        </div>
      )}

      {/* Real-time Chat Drawer */}
      <ChatDrawer
        isOpen={isChatOpen}
        onClose={() => setIsChatOpen(false)}
        bookingId={bookingId}
        tripId={tripId}
        currentUserId={currentUserId}
        currentUserName={currentUserName}
        currentUserRole={currentUserRole}
        partnerId={partnerId}
        partnerName={partnerName}
        partnerRole={partnerRole}
        messages={messages}
        isLoading={isLoading}
        isSending={isSending}
        error={error}
        sendMessage={sendMessage}
        onStartCall={() => {
          setIsChatOpen(false);
          handleStartCall();
        }}
      />
    </>
  );
}