import { NextRequest, NextResponse } from 'next/server';
import { withErrorHandling } from '@/lib/errors';
import { getSessionUser, requireRole } from '@/lib/auth-guard';
import { getClientContext } from '@/lib/request-context';
import { completeBookingGroup } from '@/server/bookings/service';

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
    const result = await completeBookingGroup(id, approveGroup, user, ctx);

    return NextResponse.json({
      data: result.data,
      approvedGroupCount: result.approvedGroupCount,
    });
  }
);
