import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BookingStatus,
  OfferStatus,
  VehicleStatus,
  WaitStatus,
} from '@prisma/client';
import type { AuthenticatedUser } from '@/lib/auth-guard';

const mockHttpSend = vi.hoisted(() => vi.fn());
const mockRemoveChannel = vi.hoisted(() => vi.fn().mockResolvedValue('ok'));
const mockSupabaseChannel = vi.hoisted(() =>
  vi.fn(() => ({
    httpSend: mockHttpSend,
  }))
);
const mockGetSessionUser = vi.hoisted(() => vi.fn());
const mockNotify = vi.hoisted(() => vi.fn());
const mockNotifyAdmins = vi.hoisted(() => vi.fn());
const mockPublishEvent = vi.hoisted(() => vi.fn());

const db = vi.hoisted(() => ({
  $transaction: vi.fn(),
  $queryRawUnsafe: vi.fn(),
  location: {
    findFirst: vi.fn(),
    create: vi.fn(),
  },
  user: {
    findUnique: vi.fn(),
  },
  booking: {
    count: vi.fn(),
    create: vi.fn(),
    findUnique: vi.fn(),
    findFirst: vi.fn(),
    update: vi.fn(),
  },
  bookingOffer: {
    updateMany: vi.fn(),
  },
  vehicle: {
    findUnique: vi.fn(),
    updateMany: vi.fn(),
  },
  vehicleAssignment: {
    findFirst: vi.fn(),
  },
  trip: {
    findFirst: vi.fn(),
  },
  fleetChatMessage: {
    create: vi.fn(),
    findMany: vi.fn(),
    updateMany: vi.fn(),
  },
  driver: {
    findUnique: vi.fn(),
    findFirst: vi.fn(),
  },
}));

vi.mock('@/lib/prisma', () => ({ prisma: db }));
vi.mock('@/lib/auth-guard', () => ({ getSessionUser: mockGetSessionUser }));
vi.mock('@/lib/rate-limit', () => ({
  RATE_LIMIT_CONFIG: { BOOKING_CREATE: {} },
  withRateLimit: (handler: unknown) => handler,
  getClientIp: () => '127.0.0.1',
}));
vi.mock('@/server/audit', () => ({ logAuditEvent: vi.fn() }));
vi.mock('@/server/notifications/service', () => ({
  notify: mockNotify,
  notifyAdmins: mockNotifyAdmins,
}));
vi.mock('@/server/realtime/hub', () => ({ publishEvent: mockPublishEvent }));
vi.mock('@/lib/supabase', () => ({
  isSupabaseConfigured: true,
  supabase: {
    channel: mockSupabaseChannel,
    removeChannel: mockRemoveChannel,
  },
  getAdminSupabase: vi.fn(() => ({
    channel: mockSupabaseChannel,
    removeChannel: mockRemoveChannel,
  })),
}));

import { createBooking } from '@/server/bookings/service';
import { updateBookingWaitStatus } from '@/server/bookings/wait-status';
import { GET as getChatMessages, POST as postChatMessage } from '@/app/api/chat/messages/route';
import { POST as postWaitStatus } from '@/app/api/bookings/[id]/wait-status/route';
import { ApiError } from '@/lib/errors';

const picUser: AuthenticatedUser = {
  id: 'pic-user-1',
  name: 'Rina (PIC Logistik)',
  email: 'rina@kcic.co.id',
  role: 'USER',
};

const otherUser: AuthenticatedUser = {
  id: 'pic-user-2',
  name: 'Other User',
  email: 'other@kcic.co.id',
  role: 'USER',
};

const adminUser: AuthenticatedUser = {
  id: 'admin-1',
  name: 'Admin Dispatch',
  email: 'admin@kcic.co.id',
  role: 'ADMIN',
};

describe('Unlimited concurrent bookings, Admin-User chat & Wait Confirmation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetSessionUser.mockReset();
    db.booking.update.mockReset();
    db.fleetChatMessage.create.mockReset();
    db.driver.findFirst.mockResolvedValue(null);
    mockHttpSend.mockResolvedValue({ success: true });
    mockRemoveChannel.mockResolvedValue('ok');
    db.$transaction.mockImplementation(async (fn: (tx: typeof db) => unknown) => fn(db));
    db.location.findFirst.mockResolvedValue({ id: 'loc-halim' });
    db.user.findUnique.mockResolvedValue({ name: picUser.name, phone: '081234567890' });
  });

  it('allows 1 User/PIC to create unlimited overlapping concurrent bookings without 409 limit', async () => {
    let seq = 0;
    db.booking.count.mockImplementation(async () => seq);
    db.booking.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => {
      seq += 1;
      return {
        id: `booking-${seq}`,
        ...data,
        user: { id: picUser.id, name: picUser.name, email: picUser.email, phone: '081234567890' },
        vehicle: null,
        operationalLocation: { id: 'loc-halim', name: 'Halim', code: 'HLM' },
      };
    });

    const overlapStart = new Date('2026-12-10T08:00:00Z');
    const overlapEnd = new Date('2026-12-10T11:00:00Z');

    const b1 = await createBooking(picUser.id, {
      operationalLocationId: 'loc-halim',
      pickupLocation: 'Stasiun Halim',
      destination: 'Kementerian BUMN',
      departureAt: overlapStart,
      expectedReturnAt: overlapEnd,
      passengerCount: 2,
      purpose: 'Rapat Koordinasi Tim 1',
    });

    const b2 = await createBooking(picUser.id, {
      operationalLocationId: 'loc-halim',
      pickupLocation: 'Stasiun Halim',
      destination: 'Gedung Sate Bandung',
      departureAt: overlapStart,
      expectedReturnAt: overlapEnd,
      passengerCount: 3,
      purpose: 'Survey Lapangan Tim 2',
    });

    const b3 = await createBooking(picUser.id, {
      operationalLocationId: 'loc-halim',
      pickupLocation: 'Stasiun Halim',
      destination: 'Bandara Soekarno-Hatta',
      departureAt: overlapStart,
      expectedReturnAt: overlapEnd,
      passengerCount: 1,
      purpose: 'Penjemputan Tamu VIP',
    });

    expect(b1.bookingNumber).toBe('BK-2026-0001');
    expect(b2.bookingNumber).toBe('BK-2026-0002');
    expect(b3.bookingNumber).toBe('BK-2026-0003');
    expect(db.booking.create).toHaveBeenCalledTimes(3);
  });

  it('allows Admin and User/PIC to chat directly on a PENDING booking before driver assignment', async () => {
    const pendingBooking = {
      id: 'booking-pending-1',
      bookingNumber: 'BK-2026-0099',
      userId: picUser.id,
      driverId: null,
      status: BookingStatus.PENDING,
      driver: null,
    };

    db.booking.findUnique.mockResolvedValue(pendingBooking);
    db.fleetChatMessage.create.mockImplementation(
      async ({ data }: { data: Record<string, unknown> }) => ({
        id: 'chat-msg-1',
        createdAt: new Date('2026-12-07T07:00:00Z'),
        ...data,
      })
    );

    // 1. Admin messages PIC on PENDING booking without explicit receiverId
    mockGetSessionUser.mockResolvedValueOnce(adminUser);
    const adminPostReq = new NextRequest('http://localhost/api/chat/messages', {
      method: 'POST',
      body: JSON.stringify({
        bookingId: pendingBooking.id,
        message: 'Unit di Halim sedang antre, mohon konfirmasi.',
      }),
    });
    const adminRes = await postChatMessage(adminPostReq, {});
    const adminJson = await adminRes.json();
    const adminMsg = adminJson.data ?? adminJson.message ?? adminJson;

    expect(adminRes.status).toBe(201);
    expect(db.fleetChatMessage.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        bookingId: pendingBooking.id,
        receiverId: picUser.id,
        senderRole: 'ADMIN',
        scope: 'ADMIN_USER',
      }),
    });
    expect(adminMsg.receiverId).toBe(picUser.id);
    expect(adminMsg.senderRole).toBe('ADMIN');
    expect(mockSupabaseChannel).toHaveBeenCalledWith(`chat:booking-${pendingBooking.id}:ADMIN_USER`);
    expect(mockHttpSend).toHaveBeenCalledWith('new-message', expect.objectContaining({ id: 'chat-msg-1' }));

    // 2. PIC owner replies before any driver is assigned
    mockGetSessionUser.mockResolvedValueOnce(picUser);
    const picPostReq = new NextRequest('http://localhost/api/chat/messages', {
      method: 'POST',
      body: JSON.stringify({
        bookingId: pendingBooking.id,
        scope: 'ADMIN_USER',
        message: 'Baik Admin, kami siap menunggu sebentar.',
      }),
    });
    const picRes = await postChatMessage(picPostReq, {});
    const picJson = await picRes.json();
    const picMsg = picJson.data ?? picJson.message ?? picJson;

    expect(picRes.status).toBe(201);
    expect(picMsg.senderRole).toBe('USER');

    // 3. Unrelated user cannot view booking chat
    mockGetSessionUser.mockResolvedValueOnce(otherUser);
    const forbiddenGetReq = new NextRequest(
      `http://localhost/api/chat/messages?bookingId=${pendingBooking.id}`
    );
    const forbiddenRes = await getChatMessages(forbiddenGetReq, {});
    expect(forbiddenRes.status).toBe(403);
  });

  it('supports ASK -> WILL_WAIT wait confirmation flow with RBAC and broadcasts', async () => {
    const baseBooking = {
      id: 'booking-wait-1',
      bookingNumber: 'BK-2026-0101',
      userId: picUser.id,
      driverId: null,
      vehicleId: null,
      status: BookingStatus.PENDING,
      waitStatus: WaitStatus.NONE,
      user: {
        id: picUser.id,
        name: picUser.name,
        email: picUser.email,
        phone: '081234567890',
        department: 'Logistik',
      },
    };

    db.booking.findUnique.mockResolvedValue(baseBooking);

    // Unauthorized USER cannot send ASK
    await expect(
      updateBookingWaitStatus(baseBooking.id, picUser, 'ASK')
    ).rejects.toThrow(ApiError);

    // Admin sends ASK via route
    db.booking.update.mockResolvedValueOnce({
      ...baseBooking,
      waitStatus: WaitStatus.ASKED,
      vehicle: null,
      driver: null,
      operationalLocation: { id: 'loc-halim', name: 'Halim', code: 'HLM' },
    });
    db.fleetChatMessage.create.mockResolvedValueOnce({
      id: 'msg-ask-1',
      bookingId: baseBooking.id,
      senderId: adminUser.id,
      senderName: adminUser.name,
      senderRole: 'ADMIN',
      receiverId: picUser.id,
      message: 'Apakah bersedia menunggu?',
      createdAt: new Date(),
    });

    mockGetSessionUser.mockResolvedValueOnce(adminUser);
    const askReq = new NextRequest(`http://localhost/api/bookings/${baseBooking.id}/wait-status`, {
      method: 'POST',
      body: JSON.stringify({ action: 'ASK' }),
    });
    const askRes = await postWaitStatus(askReq, { params: Promise.resolve({ id: baseBooking.id }) });
    const askJson = await askRes.json();

    expect(askRes.status).toBe(200);
    expect(askJson.data.waitStatus).toBe(WaitStatus.ASKED);
    expect(mockNotify).toHaveBeenCalledWith(
      picUser.id,
      expect.objectContaining({ type: 'BOOKING_WAIT_CONFIRMATION' })
    );
    expect(mockSupabaseChannel).toHaveBeenCalledWith(`chat:booking-${baseBooking.id}:ADMIN_USER`);
    expect(mockHttpSend).toHaveBeenCalledWith(
      'wait-status-updated',
      expect.objectContaining({ bookingId: baseBooking.id, waitStatus: WaitStatus.ASKED })
    );
    expect(mockHttpSend).toHaveBeenCalledWith(
      'booking-wait-status',
      expect.objectContaining({ bookingId: baseBooking.id, waitStatus: WaitStatus.ASKED })
    );

    // Unrelated user gets 403 when responding WILL_WAIT
    mockGetSessionUser.mockResolvedValueOnce(otherUser);
    const otherReq = new NextRequest(`http://localhost/api/bookings/${baseBooking.id}/wait-status`, {
      method: 'POST',
      body: JSON.stringify({ action: 'WILL_WAIT' }),
    });
    const otherRes = await postWaitStatus(otherReq, {
      params: Promise.resolve({ id: baseBooking.id }),
    });
    expect(otherRes.status).toBe(403);

    // PIC owner confirms WILL_WAIT
    db.booking.update.mockResolvedValueOnce({
      ...baseBooking,
      waitStatus: WaitStatus.WILL_WAIT,
      vehicle: null,
      driver: null,
      operationalLocation: { id: 'loc-halim', name: 'Halim', code: 'HLM' },
    });
    db.fleetChatMessage.create.mockResolvedValueOnce({
      id: 'msg-wait-1',
      bookingId: baseBooking.id,
      senderId: picUser.id,
      senderName: picUser.name,
      senderRole: 'USER',
      receiverId: null,
      message: 'Saya bersedia menunggu.',
      createdAt: new Date(),
    });

    mockGetSessionUser.mockResolvedValueOnce(picUser);
    const waitReq = new NextRequest(`http://localhost/api/bookings/${baseBooking.id}/wait-status`, {
      method: 'POST',
      body: JSON.stringify({ action: 'WILL_WAIT' }),
    });
    const waitRes = await postWaitStatus(waitReq, {
      params: Promise.resolve({ id: baseBooking.id }),
    });
    const waitJson = await waitRes.json();

    expect(waitRes.status).toBe(200);
    expect(waitJson.data.waitStatus).toBe(WaitStatus.WILL_WAIT);
    expect(waitJson.data.status).toBe(BookingStatus.PENDING);
    expect(mockNotifyAdmins).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'BOOKING_WAIT_CONFIRMED' })
    );
  });

  it('auto-cancels booking, releases RESERVED vehicle, and notifies Admins on DECLINE', async () => {
    const reservedBooking = {
      id: 'booking-decline-1',
      bookingNumber: 'BK-2026-0102',
      userId: picUser.id,
      driverId: null,
      vehicleId: 'veh-reserved-1',
      status: BookingStatus.PENDING,
      waitStatus: WaitStatus.ASKED,
      user: {
        id: picUser.id,
        name: picUser.name,
        email: picUser.email,
        phone: '081234567890',
        department: 'Logistik',
      },
    };

    db.booking.findUnique.mockResolvedValueOnce(reservedBooking);
    db.trip.findFirst.mockResolvedValue(null);
    db.vehicle.findUnique.mockResolvedValueOnce({
      id: 'veh-reserved-1',
      status: VehicleStatus.RESERVED,
      currentDriverId: null,
    });
    db.vehicleAssignment.findFirst.mockResolvedValueOnce(null);
    db.booking.findFirst.mockResolvedValueOnce(null);
    db.vehicle.updateMany.mockResolvedValueOnce({ count: 1 });
    db.bookingOffer.updateMany.mockResolvedValueOnce({ count: 0 });
    db.booking.update.mockResolvedValueOnce({
      ...reservedBooking,
      waitStatus: WaitStatus.DECLINED,
      status: BookingStatus.CANCELLED,
      vehicle: null,
      driver: null,
      operationalLocation: { id: 'loc-halim', name: 'Halim', code: 'HLM' },
    });
    db.fleetChatMessage.create.mockResolvedValueOnce({
      id: 'msg-decline-1',
      bookingId: reservedBooking.id,
      senderId: picUser.id,
      senderName: picUser.name,
      senderRole: 'USER',
      receiverId: null,
      message: 'Tidak bersedia menunggu.',
      createdAt: new Date(),
    });

    const result = await updateBookingWaitStatus(reservedBooking.id, picUser, 'DECLINE');

    expect(result.updatedBooking.waitStatus).toBe(WaitStatus.DECLINED);
    expect(result.updatedBooking.status).toBe(BookingStatus.CANCELLED);
    expect(db.vehicle.updateMany).toHaveBeenCalledWith({
      where: { id: 'veh-reserved-1', status: VehicleStatus.RESERVED },
      data: { status: VehicleStatus.AVAILABLE },
    });
    expect(db.bookingOffer.updateMany).toHaveBeenCalledWith({
      where: { bookingId: reservedBooking.id, status: OfferStatus.SENT },
      data: { status: OfferStatus.CANCELLED, respondedAt: expect.any(Date) },
    });
    expect(mockNotifyAdmins).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'BOOKING_CANCELLED' })
    );
    expect(mockPublishEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'booking:update',
        data: expect.objectContaining({
          bookingId: reservedBooking.id,
          status: BookingStatus.CANCELLED,
          waitStatus: WaitStatus.DECLINED,
        }),
      })
    );
  });

  it('rejects DECLINE when booking already has IN_PROGRESS trip', async () => {
    db.booking.findUnique.mockResolvedValueOnce({
      id: 'booking-active-1',
      bookingNumber: 'BK-2026-0103',
      userId: picUser.id,
      driverId: 'driver-1',
      vehicleId: 'veh-1',
      status: BookingStatus.IN_PROGRESS,
      waitStatus: WaitStatus.ASKED,
      user: {
        id: picUser.id,
        name: picUser.name,
        email: picUser.email,
        phone: '081234567890',
        department: 'Logistik',
      },
    });

    await expect(
      updateBookingWaitStatus('booking-active-1', picUser, 'DECLINE')
    ).rejects.toMatchObject({ status: 409, code: 'ACTIVE_TRIP_EXISTS' });
  });
});
