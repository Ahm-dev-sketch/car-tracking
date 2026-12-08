'use client';

import React, { useState } from 'react';
import { ChatDrawer } from '@/components/chat/ChatDrawer';
import { useRealtimeChat } from '@/hooks/useRealtimeChat';

export interface BookingChatTarget {
  id: string;
  bookingNumber: string;
  status: string;
  waitStatus?: string | null;
  user?: {
    id: string;
    name: string;
    department?: string | null;
  } | null;
  driver?: {
    user: {
      id?: string;
      name: string;
    };
  } | null;
}

export type ChatScope = 'ADMIN_USER' | 'DRIVER_USER';

interface BookingChatDrawerProps {
  booking: BookingChatTarget | null;
  currentUserId: string;
  currentUserName: string;
  currentUserRole: 'ADMIN' | 'USER';
  /** Conversation to open: admin↔user or driver↔user. Defaults to the role's own channel. */
  scope?: ChatScope;
  onClose: () => void;
  onBookingUpdated?: (payload: { bookingId: string; waitStatus?: string; status?: string }) => void;
}

export function BookingChatDrawer({
  booking,
  currentUserId,
  currentUserName,
  currentUserRole,
  scope = currentUserRole === 'ADMIN' ? 'ADMIN_USER' : 'DRIVER_USER',
  onClose,
  onBookingUpdated,
}: BookingChatDrawerProps) {
  const [isSubmittingWait, setIsSubmittingWait] = useState(false);

  const {
    messages,
    isLoading,
    isSending,
    error,
    sendMessage,
  } = useRealtimeChat({
    bookingId: booking?.id ?? null,
    currentUserId,
    currentUserName,
    currentUserRole,
    scope,
    isOpen: Boolean(booking),
    onWaitStatusUpdated: onBookingUpdated,
  });

  if (!booking) return null;

  // Only admins may reach a user↔driver conversation, and only users may reach
  // the admin one; everything the drawer renders follows the requested scope.
  const isAdminConversation = scope === 'ADMIN_USER';

  const partnerName = isAdminConversation
    ? currentUserRole === 'ADMIN'
      ? booking.user?.department
        ? `${booking.user.department} (${booking.user.name})`
        : booking.user?.name || 'PIC / Pemesan'
      : 'Admin Dispatch'
    : booking.driver?.user?.name || 'Driver';

  const partnerRole = isAdminConversation
    ? currentUserRole === 'ADMIN'
      ? 'USER'
      : 'ADMIN'
    : 'DRIVER';

  const partnerId = isAdminConversation
    ? currentUserRole === 'ADMIN'
      ? booking.user?.id ?? null
      : null
    : booking.driver?.user?.id ?? null;

  const handleWaitAction = async (action: 'ASK' | 'WILL_WAIT' | 'DECLINE') => {
    setIsSubmittingWait(true);
    try {
      const res = await fetch(`/api/bookings/${booking.id}/wait-status`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action }),
      });
      if (res.ok) {
        const json = await res.json();
        const updated = json.data;
        if (updated) {
          onBookingUpdated?.({
            bookingId: booking.id,
            waitStatus: updated.waitStatus,
            status: updated.status,
          });
        }
      }
    } finally {
      setIsSubmittingWait(false);
    }
  };

  // Wait-status negotiation is an admin↔user matter; keep it out of the user↔driver chat.
  const waitAction =
    currentUserRole === 'ADMIN' || isAdminConversation ? handleWaitAction : undefined;

  return (
    <ChatDrawer
      isOpen={Boolean(booking)}
      onClose={onClose}
      bookingId={booking.id}
      bookingNumber={booking.bookingNumber}
      bookingStatus={booking.status}
      waitStatus={booking.waitStatus}
      currentUserId={currentUserId}
      currentUserName={currentUserName}
      currentUserRole={currentUserRole}
      partnerId={partnerId}
      partnerName={partnerName}
      partnerRole={partnerRole}
      onWaitAction={waitAction}
      isSubmittingWaitAction={isSubmittingWait}
      messages={messages}
      isLoading={isLoading}
      isSending={isSending}
      error={error}
      sendMessage={sendMessage}
    />
  );
}
