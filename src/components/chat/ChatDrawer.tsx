'use client';

import React, { useState, useEffect, useRef } from 'react';
import { Icon } from '@/components/ui/Icon';
import { Spinner } from '@/components/ui/Spinner';
import { useRealtimeChat } from '@/hooks/useRealtimeChat';
import { useTranslation } from '@/components/providers/LanguageProvider';

interface ChatDrawerProps {
  isOpen: boolean;
  onClose: () => void;
  bookingId?: string | null;
  bookingNumber?: string | null;
  bookingStatus?: string | null;
  waitStatus?: string | null;
  tripId?: string | null;
  currentUserId: string;
  currentUserName?: string;
  currentUserRole?: 'USER' | 'DRIVER' | 'ADMIN';
  partnerId?: string | null;
  partnerName: string;
  partnerRole?: string;
  onStartCall?: (partnerId: string, partnerName: string, partnerRole?: string) => void;
  onWaitAction?: (action: 'ASK' | 'WILL_WAIT' | 'DECLINE') => Promise<void> | void;
  isSubmittingWaitAction?: boolean;
  messages: ReturnType<typeof useRealtimeChat>['messages'];
  isLoading: boolean;
  isSending: boolean;
  error: string | null;
  sendMessage: (text: string, receiverId?: string | null) => Promise<void>;
}

export function ChatDrawer({
  isOpen,
  onClose,
  bookingNumber,
  bookingStatus,
  waitStatus,
  partnerId,
  partnerName,
  partnerRole = 'Driver',
  currentUserRole = 'USER',
  currentUserId,
  onStartCall,
  onWaitAction,
  isSubmittingWaitAction = false,
  messages,
  isLoading,
  isSending,
  error,
  sendMessage,
}: ChatDrawerProps) {
  const { locale, t, format } = useTranslation();
  const [inputText, setInputText] = useState('');
  const messagesEndRef = useRef<HTMLDivElement | null>(null);

  const activeChips =
    currentUserRole === 'DRIVER'
      ? t.comms.quickRepliesDriver
      : currentUserRole === 'ADMIN'
      ? t.comms.quickRepliesAdmin
      : t.comms.quickRepliesPassenger;
  const roleLabelMap: Record<string, string> = {
    DRIVER: t.comms.driverSubtitle,
    ADMIN: t.comms.adminSubtitle,
    USER: t.comms.passengerSubtitle,
  };

  const getSenderRoleBadge = (role?: string | null) => {
    switch ((role || '').toUpperCase()) {
      case 'ADMIN':
        return {
          label: t.comms.roleBadgeAdmin,
          cls: 'border-brand-200 bg-brand-50 text-brand-700',
        };
      case 'DRIVER':
        return {
          label: t.comms.roleBadgeDriver,
          cls: 'border-sky-200 bg-sky-50 text-sky-700',
        };
      default:
        return {
          label: t.comms.roleBadgeUser,
          cls: 'border-slate-200 bg-slate-100 text-slate-600',
        };
    }
  };

  const isTerminalBooking = ['COMPLETED', 'CANCELLED', 'REJECTED'].includes(bookingStatus || '');
  const showAdminWaitPromptBtn =
    currentUserRole === 'ADMIN' && Boolean(onWaitAction) && !isTerminalBooking;
  const showUserWaitConfirmCard =
    currentUserRole === 'USER' &&
    Boolean(onWaitAction) &&
    waitStatus === 'ASKED' &&
    !isTerminalBooking;

  // Close on Escape key press & lock background body scroll while open
  useEffect(() => {
    if (!isOpen) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [isOpen, onClose]);

  // Auto scroll to bottom on new message or when opened
  useEffect(() => {
    if (isOpen) {
      messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
    }
  }, [messages, isOpen]);

  const sendingGuardRef = useRef(false);
  const handleSend = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (!inputText.trim() || isSending || sendingGuardRef.current) return;

    sendingGuardRef.current = true;
    const textToSend = inputText;
    setInputText('');
    try {
      await sendMessage(textToSend, partnerId);
    } finally {
      sendingGuardRef.current = false;
    }
  };

  const handleQuickChip = (chip: string) => {
    if (isSending || sendingGuardRef.current) return;
    void sendMessage(chip, partnerId);
  };

  if (!isOpen) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-slate-900/45 p-0 sm:items-center sm:p-5"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label={format(t.comms.chatDialogAria, { name: partnerName })}
    >
      <div
        className="flex h-[86dvh] max-h-[640px] w-full max-w-lg flex-col overflow-hidden rounded-t-2xl border border-slate-200 bg-white sm:h-[620px] sm:rounded-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <header className="flex items-center justify-between gap-2 border-b border-slate-200 bg-white px-4 py-3">
          <div className="flex min-w-0 items-center gap-3">
            <div className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-slate-900 font-mono text-xs font-semibold tracking-wide text-white tabular-nums">
              {partnerName.slice(0, 2).toUpperCase() || 'KC'}
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <h2 className="truncate text-sm font-semibold tracking-tight text-slate-900">
                  {partnerName}
                </h2>
                {bookingNumber && (
                  <span className="shrink-0 rounded border border-slate-200 bg-slate-50 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-slate-700 tabular-nums">
                    {bookingNumber}
                  </span>
                )}
              </div>
              <div className="mt-0.5 flex items-center gap-1.5">
                <span className="relative inline-flex size-1.5 shrink-0 rounded-full" aria-hidden="true">
                  <span className="absolute inset-0 rounded-full bg-success-600" />
                  <span className="absolute inset-0 rounded-full bg-success-600 status-ping" />
                </span>
                <span className="truncate text-[10px] font-semibold uppercase tracking-[0.12em] text-slate-400">
                  {roleLabelMap[partnerRole] || roleLabelMap[partnerRole.toUpperCase()] || partnerRole}
                </span>
              </div>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            {onStartCall && partnerId && (
              <button
                type="button"
                onClick={() => onStartCall(partnerId, partnerName, partnerRole)}
                title={t.comms.voiceCallTooltip}
                className="flex size-9 cursor-pointer items-center justify-center rounded-lg border border-slate-200 bg-white text-slate-700 transition-colors hover:border-slate-300 hover:bg-slate-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900"
              >
                <Icon name="phone" className="size-4" />
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              title={t.comms.closeChatAria}
              className="flex size-9 cursor-pointer items-center justify-center rounded-lg text-slate-400 transition-colors hover:bg-slate-100 hover:text-slate-900 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900"
            >
              <Icon name="close" className="size-4" />
            </button>
          </div>
        </header>

        {/* Messages */}
        <div data-lenis-prevent className="flex-1 overflow-y-auto bg-slate-50/80">
          {isLoading ? (
            <div className="flex h-full flex-col items-center justify-center gap-2 text-slate-500">
              <Spinner size="md" />
              <p className="text-xs font-medium">{t.comms.loadingChat}</p>
            </div>
          ) : messages.length === 0 ? (
            <div className="flex h-full flex-col items-center justify-center px-8 text-center">
              <div className="mb-3 flex size-12 items-center justify-center rounded-xl bg-brand-50 text-brand-600">
                <Icon name="message" className="size-6" />
              </div>
              <h3 className="text-sm font-semibold tracking-tight text-slate-900">{t.comms.startChatTitle}</h3>
              <p className="mt-1.5 max-w-xs text-xs leading-relaxed text-slate-500">
                {format(t.comms.startChatDesc, { name: partnerName })}
              </p>
            </div>
          ) : (
            <div className="space-y-2.5 p-4">
              {messages.map((m) => {
                const formattedTime = new Date(m.created_at).toLocaleTimeString(
                  locale === 'id' ? 'id-ID' : 'en-US',
                  {
                    hour: '2-digit',
                    minute: '2-digit',
                  }
                );

                // Voice-call history entries render as a centred system pill.
                // Older rows may carry a leading emoji marker; strip any such prefix.
                const callText = m.message.replace(
                  /^[\p{Extended_Pictographic}\p{Emoji}\uFE0F\u200D\s]+/u,
                  ''
                );
                const isCallEntry =
                  callText.startsWith('Panggilan') ||
                  callText.startsWith('Voice Call') ||
                  callText.startsWith('Call ') ||
                  callText.startsWith('Missed Voice Call');
                if (isCallEntry) {
                  const lower = callText.toLowerCase();
                  const isMissed =
                    lower.includes('tak terjawab') ||
                    lower.includes('ditolak') ||
                    lower.includes('missed') ||
                    lower.includes('declined');
                  return (
                    <div key={m.id} className="flex justify-center py-1">
                      <div
                        className={`inline-flex max-w-full items-center gap-2 rounded-full border px-3 py-1.5 text-[11px] font-medium ${
                          isMissed
                            ? 'border-danger-200 bg-danger-50 text-danger-700'
                            : 'border-slate-200 bg-white text-slate-600'
                        }`}
                      >
                        <Icon name="phoneOff" className="size-3.5 shrink-0" />
                        <span className="truncate">{callText}</span>
                        <span className="font-mono text-[10px] tabular-nums opacity-60">{formattedTime}</span>
                      </div>
                    </div>
                  );
                }

                const isMe = m.sender_id === currentUserId;

                const tick = !isMe
                  ? null
                  : m.is_read
                    ? { name: 'checkCheck' as const, title: t.comms.tickRead, className: 'text-brand-600' }
                    : m.delivered === false
                      ? { name: 'clock' as const, title: t.comms.tickPending, className: 'text-amber-500' }
                      : { name: 'check' as const, title: t.comms.tickSent, className: 'text-slate-400' };

                return (
                  <div key={m.id} className={`flex flex-col ${isMe ? 'items-end' : 'items-start'}`}>
                    <div
                      className={`max-w-[82%] rounded-2xl border px-3.5 py-2.5 ${
                        isMe
                          ? 'rounded-br-md border-brand-200 bg-brand-50'
                          : 'rounded-bl-md border-slate-200 bg-white'
                      }`}
                    >
                      {(() => {
                        const badge = getSenderRoleBadge(m.sender_role || (isMe ? currentUserRole : partnerRole));
                        return (
                          <div className="mb-1 flex flex-wrap items-center gap-1.5">
                            <span className="text-[10px] font-semibold text-slate-600">
                              {m.sender_name || (isMe ? t.comms.justNow : partnerName)}
                            </span>
                            <span
                              className={`rounded border px-1.5 py-0.2 text-[9px] font-bold uppercase tracking-wider ${badge.cls}`}
                            >
                              {badge.label}
                            </span>
                          </div>
                        );
                      })()}
                      <p className="whitespace-pre-wrap break-words text-[13px] leading-relaxed text-slate-800">
                        {m.message}
                      </p>
                      <div className="mt-1 flex items-center justify-end gap-1 text-[10px]">
                        <span className="font-mono tabular-nums text-slate-400">{formattedTime}</span>
                        {isMe && tick && (
                          <span title={tick.title} className={tick.className}>
                            <Icon name={tick.name} className="size-3.5" />
                          </span>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })}
              <div ref={messagesEndRef} />
            </div>
          )}
        </div>

        {/* Admin Quick Action: Ask Willingness to Wait */}
        {showAdminWaitPromptBtn && (
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-200 bg-slate-50 px-3 py-2">
            <div className="flex items-center gap-2 text-[11px]">
              {waitStatus === 'ASKED' && (
                <span className="rounded border border-amber-200 bg-amber-50 px-2 py-0.5 font-semibold text-amber-800">
                  {t.comms.waitStatusAskedBadge}
                </span>
              )}
              {waitStatus === 'WILL_WAIT' && (
                <span className="rounded border border-success-200 bg-success-50 px-2 py-0.5 font-semibold text-success-700">
                  {t.comms.waitStatusWillWaitBadge}
                </span>
              )}
              {waitStatus === 'DECLINED' && (
                <span className="rounded border border-danger-200 bg-danger-50 px-2 py-0.5 font-semibold text-danger-700">
                  {t.comms.waitStatusDeclinedBadge}
                </span>
              )}
            </div>
            <button
              type="button"
              disabled={isSubmittingWaitAction}
              onClick={() => onWaitAction?.('ASK')}
              className="inline-flex min-h-8 cursor-pointer items-center gap-1.5 rounded-lg border border-[#991B1B] bg-white px-2.5 text-[11px] font-semibold text-[#991B1B] transition-colors hover:bg-rose-50 disabled:opacity-50"
            >
              {isSubmittingWaitAction ? (
                <Spinner size="sm" />
              ) : (
                <Icon name="clock" className="size-3.5" />
              )}
              <span>{isSubmittingWaitAction ? t.comms.askingWaitBtn : t.comms.askWaitBtn}</span>
            </button>
          </div>
        )}

        {/* User / PIC Interactive Wait Confirmation Card */}
        {showUserWaitConfirmCard && (
          <div className="space-y-2 border-t border-amber-200 bg-amber-50 px-3.5 py-3 text-xs">
            <div className="flex items-start gap-2">
              <Icon name="alert" className="mt-0.5 size-4 shrink-0 text-amber-700" />
              <div>
                <p className="font-bold text-amber-950">{t.comms.waitCardTitle}</p>
                <p className="mt-0.5 text-[11px] leading-snug text-amber-900">
                  {t.comms.waitCardDesc}
                </p>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={isSubmittingWaitAction}
                onClick={() => onWaitAction?.('WILL_WAIT')}
                className="inline-flex min-h-9 min-w-[8.5rem] flex-1 cursor-pointer items-center justify-center gap-1.5 rounded-lg bg-[#991B1B] px-3 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-brand-700 disabled:opacity-50"
              >
                {isSubmittingWaitAction ? <Spinner size="sm" className="text-white shrink-0" /> : <Icon name="check" className="size-3.5 shrink-0" />}
                <span>{t.comms.willWaitBtn}</span>
              </button>
              <button
                type="button"
                disabled={isSubmittingWaitAction}
                onClick={() => onWaitAction?.('DECLINE')}
                className="inline-flex min-h-9 min-w-[8.5rem] flex-1 cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-danger-300 bg-white px-3 py-1.5 text-xs font-semibold text-danger-700 transition-colors hover:bg-danger-50 disabled:opacity-50"
              >
                <Icon name="close" className="size-3.5 shrink-0" />
                <span>{t.comms.declineWaitBtn}</span>
              </button>
            </div>
          </div>
        )}

        {isTerminalBooking ? (
          <div className="border-t border-slate-200 bg-slate-50 px-4 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom,0px))] text-center text-xs font-medium text-slate-500">
            {t.comms.chatClosedBanner}
          </div>
        ) : (
          <>
            {/* Quick reply chips */}
            <div className="border-t border-slate-200 bg-white px-3 py-2">
              <div className="flex gap-1.5 overflow-x-auto pb-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
                {activeChips.map((chip, idx) => (
                  <button
                    key={idx}
                    type="button"
                    onClick={() => handleQuickChip(chip)}
                    className="shrink-0 cursor-pointer rounded-full border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-medium text-slate-600 transition-colors hover:border-brand-200 hover:bg-brand-50 hover:text-brand-700"
                  >
                    {chip}
                  </button>
                ))}
              </div>
            </div>

            {/* Composer */}
            <form onSubmit={handleSend} className="border-t border-slate-200 bg-white px-3 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom,0px))]">
              {error && (
                <p className="mb-2 flex items-center gap-1.5 truncate text-[11px] font-medium text-danger-700">
                  <Icon name="alert" className="size-3.5 shrink-0" />
                  {error}
                </p>
              )}
              <div className="flex items-center gap-2">
                <input
                  id="chat-drawer-message"
                  name="message"
                  type="text"
                  autoComplete="off"
                  value={inputText}
                  onChange={(e) => setInputText(e.target.value)}
                  placeholder={format(t.comms.messagePlaceholder, { name: partnerName })}
                  className="h-11 flex-1 rounded-lg border border-slate-300 bg-white px-3 text-sm text-slate-900 outline-none transition-colors placeholder:text-slate-400 hover:border-slate-400 focus:border-brand-500 focus:ring-3 focus:ring-brand-500/15"
                />
                <button
                  type="submit"
                  disabled={!inputText.trim() || isSending}
                  aria-label={t.comms.sendAria}
                  className="flex size-11 shrink-0 cursor-pointer items-center justify-center rounded-lg bg-brand-600 text-white transition-colors hover:bg-brand-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900 disabled:cursor-not-allowed disabled:opacity-40"
                >
                  {isSending ? <Spinner size="sm" /> : <Icon name="send" className="size-4" />}
                </button>
              </div>
            </form>
          </>
        )}
      </div>
    </div>
  );
}
