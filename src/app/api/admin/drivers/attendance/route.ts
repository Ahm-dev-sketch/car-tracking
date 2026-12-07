import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { AttendanceStatus } from '@prisma/client';
import { withErrorHandling } from '@/lib/errors';
import { getSessionUser, requireRole } from '@/lib/auth-guard';
import { withRateLimit, RATE_LIMIT_CONFIG } from '@/lib/rate-limit';
import { getClientContext } from '@/lib/request-context';
import { listDriverAttendance, upsertDriverAttendance } from '@/server/attendance/service';

export const dynamic = 'force-dynamic';

const attendanceStatusSchema = z.enum(['PRESENT', 'LEAVE', 'SICK', 'PERMISSION', 'ABSENT']);

const upsertAttendanceSchema = z.object({
  driverId: z.string().trim().min(1, 'driverId is required'),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Date must be YYYY-MM-DD'),
  status: attendanceStatusSchema,
  notes: z.string().trim().max(500).optional().nullable(),
});

export const GET = withErrorHandling(async (req: NextRequest) => {
  const user = await getSessionUser();
  requireRole(user, 'ADMIN');

  const { searchParams } = new URL(req.url);
  const rawStatus = searchParams.get('status');
  const status = rawStatus ? (attendanceStatusSchema.parse(rawStatus) as AttendanceStatus) : null;

  const result = await listDriverAttendance({
    date: searchParams.get('date'),
    preset: searchParams.get('preset'),
    startDate: searchParams.get('startDate'),
    endDate: searchParams.get('endDate'),
    search: searchParams.get('search'),
    status,
    driverId: searchParams.get('driverId'),
  });

  return NextResponse.json({ data: result });
});

export const POST = withRateLimit(
  withErrorHandling(async (req: NextRequest) => {
    const user = await getSessionUser();
    requireRole(user, 'ADMIN');

    const body = await req.json();
    const validated = upsertAttendanceSchema.parse(body);
    const ctx = getClientContext(req, user.id);

    const saved = await upsertDriverAttendance(
      user.id,
      {
        driverId: validated.driverId,
        date: validated.date,
        status: validated.status as AttendanceStatus,
        notes: validated.notes ?? null,
      },
      ctx
    );

    return NextResponse.json({ data: saved });
  }),
  RATE_LIMIT_CONFIG.ADMIN_MUTATION
);
