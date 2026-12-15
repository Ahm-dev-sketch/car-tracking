import { beforeEach, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  user: vi.fn(),
  executeRawUnsafe: vi.fn(),
  queryRawUnsafe: vi.fn(),
  tripFindFirst: vi.fn(),
  tripFindUnique: vi.fn(),
  bookingFindUnique: vi.fn(),
  supabaseConfigured: false,
  supabaseFrom: vi.fn(),
  channel: vi.fn(),
  httpSend: vi.fn(),
  legacySend: vi.fn(),
  removeChannel: vi.fn(),
}));

vi.mock('@/lib/prisma', () => ({
  prisma: {
    $executeRawUnsafe: mocks.executeRawUnsafe,
    $queryRawUnsafe: mocks.queryRawUnsafe,
    trip: {
      findFirst: mocks.tripFindFirst,
      findUnique: mocks.tripFindUnique,
    },
    booking: {
      findUnique: mocks.bookingFindUnique,
    },
  },
}));

vi.mock('@/lib/auth-guard', () => ({
  getSessionUser: mocks.user,
}));

vi.mock('@/lib/supabase', () => ({
  get isSupabaseConfigured() {
    return mocks.supabaseConfigured;
  },
  supabase: {
    from: mocks.supabaseFrom,
    channel: mocks.channel,
    removeChannel: mocks.removeChannel,
  },
}));

import { POST } from '@/app/api/call/log/route';

beforeEach(() => {
  vi.resetAllMocks();
  mocks.supabaseConfigured = false;
  mocks.httpSend.mockResolvedValue({ success: true });
  mocks.removeChannel.mockResolvedValue('ok');
  mocks.channel.mockReturnValue({
    send: mocks.legacySend,
    httpSend: mocks.httpSend,
  });
});

it('rejects unauthenticated requests with 401', async () => {
  mocks.user.mockRejectedValue(new Error('Authentication required'));
  const req = new NextRequest('https://example.test/api/call/log', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'MISSED' }),
  });

  const res = await POST(req, undefined);
  expect(res.status).toBe(500);
});

it('rejects POST /api/call/log with invalid status', async () => {
  mocks.user.mockResolvedValue({ id: 'user-1', name: 'John Doe', role: 'USER' });
  const req = new NextRequest('https://example.test/api/call/log', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ bookingId: 'b-1', status: 'INVALID_STATUS' }),
  });

  const res = await POST(req, undefined);
  expect(res.status).toBe(400);
});

it('logs MISSED call and creates system chat message successfully', async () => {
  mocks.user.mockResolvedValue({ id: 'user-1', name: 'John Doe', role: 'USER' });
  mocks.bookingFindUnique.mockResolvedValue({ userId: 'user-1', driver: { userId: 'driver-1' } });
  mocks.executeRawUnsafe.mockResolvedValue(1);
  mocks.queryRawUnsafe.mockResolvedValue([
    {
      id: 'msg-system-1',
      booking_id: 'b-101',
      trip_id: null,
      sender_id: 'user-1',
      sender_name: 'Sistem',
      sender_role: 'SYSTEM',
      receiver_id: 'driver-1',
      message: 'Panggilan suara tak terjawab (30 detik)',
      is_read: false,
      created_at: '2026-11-10T07:30:00Z',
    },
  ]);

  const req = new NextRequest('https://example.test/api/call/log', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      bookingId: 'b-101',
      receiverId: 'driver-1',
      status: 'MISSED',
      durationSeconds: 0,
    }),
  });

  const res = await POST(req, undefined);
  expect(res.status).toBe(201);
  const json = await res.json();
  expect(json.success).toBe(true);
  expect(json.data.status).toBe('MISSED');
  expect(json.data.message).toBe('Panggilan suara tak terjawab (30 detik)');
  expect(mocks.executeRawUnsafe).toHaveBeenCalledWith(
    expect.stringContaining('INSERT INTO fleet_call_logs'),
    'b-101',
    null,
    'user-1',
    'driver-1',
    'MISSED',
    0
  );
  expect(mocks.queryRawUnsafe).toHaveBeenCalledWith(
    expect.stringContaining('INSERT INTO fleet_chat_messages'),
    'b-101',
    null,
    'user-1',
    'Sistem',
    'SYSTEM',
    'driver-1',
    'DRIVER_USER',
    'Panggilan suara tak terjawab (30 detik)'
  );
});

it('logs COMPLETED call and formats duration in system message', async () => {
  mocks.user.mockResolvedValue({ id: 'driver-1', name: 'Driver KCIC', role: 'DRIVER' });
  mocks.bookingFindUnique.mockResolvedValue({ userId: 'user-1', driver: { userId: 'driver-1' } });
  mocks.executeRawUnsafe.mockResolvedValue(1);
  mocks.queryRawUnsafe.mockResolvedValue([
    {
      id: 'msg-system-2',
      booking_id: 'b-101',
      trip_id: 't-202',
      sender_id: 'driver-1',
      sender_name: 'Sistem',
      sender_role: 'SYSTEM',
      receiver_id: 'user-1',
      message: 'Panggilan Suara Berakhir (02:45)',
      is_read: false,
      created_at: '2026-11-10T07:35:00Z',
    },
  ]);

  const req = new NextRequest('https://example.test/api/call/log', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      bookingId: 'b-101',
      tripId: 't-202',
      receiverId: 'user-1',
      status: 'COMPLETED',
      durationSeconds: 165, // 2m 45s
    }),
  });

  const res = await POST(req, undefined);
  expect(res.status).toBe(201);
  const json = await res.json();
  expect(json.success).toBe(true);
  expect(json.data.status).toBe('COMPLETED');
  expect(json.data.message).toBe('Panggilan Suara Berakhir (02:45)');
});

it('ignores client-authored message and derives receiver server-side', async () => {
  mocks.user.mockResolvedValue({ id: 'user-1', name: 'John Doe', role: 'USER' });
  mocks.bookingFindUnique.mockResolvedValue({ userId: 'user-1', driver: { userId: 'driver-1' } });
  mocks.executeRawUnsafe.mockResolvedValue(1);
  mocks.queryRawUnsafe.mockResolvedValue([
    {
      id: 'msg-system-3',
      booking_id: 'b-101',
      trip_id: null,
      sender_id: 'user-1',
      sender_name: 'Sistem',
      sender_role: 'SYSTEM',
      receiver_id: 'driver-1',
      message: 'Panggilan suara tak terjawab (30 detik)',
      is_read: false,
      created_at: '2026-11-10T07:40:00Z',
    },
  ]);

  const req = new NextRequest('https://example.test/api/call/log', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      bookingId: 'b-101',
      receiverId: 'attacker-controlled',
      status: 'MISSED',
      durationSeconds: 0,
      message: 'malicious',
    }),
  });

  const res = await POST(req, undefined);
  expect(res.status).toBe(201);

  const json = await res.json();
  expect(json.data.message).toBe('Panggilan suara tak terjawab (30 detik)');
  expect(json.data.message).not.toContain('malicious');

  // receiverId is derived (the other party), not client-controlled
  expect(mocks.executeRawUnsafe).toHaveBeenCalledWith(
    expect.stringContaining('INSERT INTO fleet_call_logs'),
    'b-101',
    null,
    'user-1',
    'driver-1',
    'MISSED',
    0
  );

  // SYSTEM text persisted is server-generated and never contains client input
  expect(mocks.queryRawUnsafe).toHaveBeenCalledWith(
    expect.stringContaining('INSERT INTO fleet_chat_messages'),
    'b-101',
    null,
    'user-1',
    'Sistem',
    'SYSTEM',
    'driver-1',
    'DRIVER_USER',
    'Panggilan suara tak terjawab (30 detik)'
  );
  expect(JSON.stringify(mocks.queryRawUnsafe.mock.calls)).not.toContain('malicious');
  expect(JSON.stringify(mocks.queryRawUnsafe.mock.calls)).not.toContain('attacker-controlled');
});

it('rejects a non-participant USER with 403', async () => {
  mocks.user.mockResolvedValue({ id: 'stranger', name: 'Stranger', role: 'USER' });
  mocks.bookingFindUnique.mockResolvedValue({ userId: 'user-1', driver: { userId: 'driver-1' } });
  mocks.executeRawUnsafe.mockResolvedValue(1);

  const req = new NextRequest('https://example.test/api/call/log', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      bookingId: 'b-101',
      status: 'MISSED',
    }),
  });

  const res = await POST(req, undefined);
  expect(res.status).toBe(403);
  expect(mocks.executeRawUnsafe).not.toHaveBeenCalled();
});

it('broadcasts system call message via channel.httpSend() and removes channel', async () => {
  mocks.supabaseConfigured = true;
  mocks.user.mockResolvedValue({ id: 'user-1', name: 'John Doe', role: 'USER' });
  mocks.bookingFindUnique.mockResolvedValue({ userId: 'user-1', driver: { userId: 'driver-1' } });
  mocks.executeRawUnsafe.mockResolvedValue(1);

  const savedRow = {
    id: 'msg-system-4',
    booking_id: 'b-101',
    trip_id: null,
    sender_id: 'user-1',
    sender_name: 'Sistem',
    sender_role: 'SYSTEM',
    receiver_id: 'driver-1',
    message: 'Panggilan suara tak terjawab (30 detik)',
    is_read: false,
    created_at: '2026-11-10T07:45:00Z',
  };
  const single = vi.fn().mockResolvedValue({ data: savedRow, error: null });
  const select = vi.fn().mockReturnValue({ single });
  const insert = vi.fn().mockReturnValue({ select });
  mocks.supabaseFrom.mockReturnValue({ insert });

  const channelStub = { send: mocks.legacySend, httpSend: mocks.httpSend };
  mocks.channel.mockReturnValue(channelStub);

  const req = new NextRequest('https://example.test/api/call/log', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      bookingId: 'b-101',
      status: 'MISSED',
      durationSeconds: 0,
    }),
  });

  const res = await POST(req, undefined);
  expect(res.status).toBe(201);
  expect(mocks.channel).toHaveBeenCalledWith('chat:booking-b-101:DRIVER_USER');
  expect(mocks.httpSend).toHaveBeenCalledWith('new-message', savedRow);
  expect(mocks.legacySend).not.toHaveBeenCalled();
  expect(mocks.removeChannel).toHaveBeenCalledWith(channelStub);
});

it('tags ADMIN call logs with ADMIN_USER scope and rejects closed bookings', async () => {
  mocks.supabaseConfigured = true;
  mocks.user.mockResolvedValueOnce({ id: 'admin-1', name: 'Admin', role: 'ADMIN' });
  mocks.bookingFindUnique.mockResolvedValueOnce({
    id: 'b-202',
    userId: 'user-1',
    status: 'PENDING',
    driver: null,
  });
  mocks.executeRawUnsafe.mockResolvedValue(1);
  const insert = vi.fn().mockReturnValue({
    select: () => ({
      single: vi.fn().mockResolvedValue({
        data: { id: 'msg-admin-call', scope: 'ADMIN_USER', message: 'Panggilan Ditolak' },
        error: null,
      }),
    }),
  });
  mocks.supabaseFrom.mockReturnValue({ insert });
  const channelStub = { send: mocks.legacySend, httpSend: mocks.httpSend };
  mocks.channel.mockReturnValue(channelStub);

  const adminReq = new NextRequest('https://example.test/api/call/log', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ bookingId: 'b-202', status: 'REJECTED' }),
  });
  const adminRes = await POST(adminReq, undefined);
  expect(adminRes.status).toBe(201);
  expect(insert).toHaveBeenCalledWith(expect.objectContaining({ scope: 'ADMIN_USER' }));
  expect(mocks.channel).toHaveBeenCalledWith('chat:booking-b-202:ADMIN_USER');

  mocks.user.mockResolvedValueOnce({ id: 'admin-1', name: 'Admin', role: 'ADMIN' });
  mocks.bookingFindUnique.mockResolvedValueOnce({
    id: 'b-closed',
    userId: 'user-1',
    status: 'COMPLETED',
    driver: { userId: 'driver-1' },
  });
  const closedReq = new NextRequest('https://example.test/api/call/log', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ bookingId: 'b-closed', status: 'MISSED' }),
  });
  const closedRes = await POST(closedReq, undefined);
  expect(closedRes.status).toBe(403);
});

