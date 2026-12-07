import { NextRequest, NextResponse } from 'next/server';
import { withErrorHandling } from '@/lib/errors';
import { getSessionUser, requireRole } from '@/lib/auth-guard';
import { getClientContext } from '@/lib/request-context';
import { transitionBooking } from '@/server/bookings/service';
import { prisma } from '@/lib/prisma';
import { BookingStatus } from '@prisma/client';

export const dynamic = 'force-dynamic';

export const POST = withErrorHandling(
  async (req: NextRequest, context: { params: Promise<{ id: string }> }) => {
    const user = await getSessionUser();
    requireRole(user, 'ADMIN');

    const params = await context?.params;
    const id = params?.id;
    if (!id) {
      return NextResponse.json(
        { error: { code: 'INVALID_ID', message: 'Missing booking id' } },
        { status: 400 }
      );
    }

    const body = await req.json().catch(() => ({}));
    const approveGroup = Boolean(body?.approveGroup);

    const ctx = getClientContext(req, user.id);
    const updated = await transitionBooking(
      id,
      BookingStatus.COMPLETED,
      user,
      ctx
    );

    const groupId = (updated as { bookingGroupId?: string | null }).bookingGroupId;
    const approvedSiblingIds: string[] = [];
    if (approveGroup && groupId && typeof prisma.booking.findMany === 'function') {
      const siblings = await prisma.booking.findMany({
        where: {
          bookingGroupId: groupId,
          id: { not: id },
          status: BookingStatus.PENDING_COMPLETION,
          notaDinasUrl: { not: null },
          rejectedReason: null,
        },
        select: { id: true },
      });
      for (const s of siblings) {
        await transitionBooking(s.id, BookingStatus.COMPLETED, user, ctx);
        approvedSiblingIds.push(s.id);
      }
    }

    return NextResponse.json({
      data: updated,
      approvedGroupCount: 1 + approvedSiblingIds.length,
    });
  }
);
