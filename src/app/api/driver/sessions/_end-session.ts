import { NextRequest, NextResponse } from 'next/server';
import { ApiError } from '@/lib/errors';
import { getSessionUser, requireRole } from '@/lib/auth-guard';
import { getClientContext } from '@/lib/request-context';
import { prisma } from '@/lib/prisma';
import { endDriverSession } from '@/server/dispatch/service';

export async function handleEndCurrentDriverSession(req: NextRequest): Promise<Response> {
  try {
    const user = await getSessionUser();
    requireRole(user, 'DRIVER');

    const driver = await prisma.driver.findUnique({
      where: { userId: user.id },
    });
    if (!driver) {
      throw new ApiError(404, 'DRIVER_NOT_FOUND', 'Driver profile not found');
    }

    const ctx = getClientContext(req, user.id);
    const ended = await endDriverSession(driver.id, {
      actorUserId: user.id,
      ip: ctx.ip,
      userAgent: ctx.userAgent,
    });

    return NextResponse.json({ success: true, data: ended });
  } catch (error: unknown) {
    if (error instanceof ApiError) {
      if (error.status >= 500) {
        console.error('[Driver Session Error]:', error);
      }
      const safeMessage = error.status >= 500 ? 'Internal server error' : error.message;
      return NextResponse.json(
        {
          success: false,
          error: {
            code: error.code,
            message: safeMessage,
          },
          message: safeMessage,
        },
        { status: error.status }
      );
    }
    console.error('[Driver Session End Error]:', error);
    return NextResponse.json(
      {
        success: false,
        error: {
          code: 'SESSION_END_FAILED',
          message: 'Failed to end driver session',
        },
        message: 'Failed to end driver session',
      },
      { status: 400 }
    );
  }
}
