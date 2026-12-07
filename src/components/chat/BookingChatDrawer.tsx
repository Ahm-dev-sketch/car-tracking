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

interface BookingChatDrawerProps {
  booking: BookingChatTarget | null;
  currentUserId: string;
  currentUserName: string;
  currentUserRole: 'ADMIN' | 'USER';
  onClose: () => void;
  onBookingUpdated?: (payload: { bookingId: string; waitStatus?: string; status?: string }) => void;
}

export function BookingChatDrawer({
  booking,
  currentUserId,
  currentUserName,
  currentUserRole,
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
    isOpen: Boolean(booking),
    onWaitStatusUpdated: onBookingUpdated,
  });

  if (!booking) return null;

  const partnerName =
    currentUserRole === 'ADMIN'
      ? booking.user?.department
        ? `${booking.user.department} (${booking.user.name})`
        : booking.user?.name || 'PIC / Pemesan'
      : booking.driver?.user?.name || 'Admin Dispatch';

  const partnerRole =
    currentUserRole === 'ADMIN'
      ? 'USER'
      : booking.driver?.user?.name
      ? 'DRIVER'
      : 'ADMIN';

  const partnerId =
    currentUserRole === 'ADMIN'
      ? booking.user?.id ?? null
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
      onWaitAction={handleWaitAction}
      isSubmittingWaitAction={isSubmittingWait}
      messages={messages}
      isLoading={isLoading}
      isSending={isSending}
      error={error}
      sendMessage={sendMessage}
    />
  );
}
