import { NextRequest, NextResponse } from 'next/server';
import { withErrorHandling } from '@/lib/errors';
import { getSessionUser } from '@/lib/auth-guard';
import { getClientContext } from '@/lib/request-context';
import { RATE_LIMIT_CONFIG, rateLimitAsync, getClientIp } from '@/lib/rate-limit';
import { changePasswordSchema } from '@/lib/validation';
import { changeOwnPassword } from '@/server/users/service';

export const dynamic = 'force-dynamic';

export const POST = withErrorHandling(async (req: NextRequest) => {
  const user = await getSessionUser();

  const ip = getClientIp(req);
  const rl = await rateLimitAsync({
    key: `password-change:${user.id}:${ip}`,
    limit: RATE_LIMIT_CONFIG.PASSWORD_CHANGE.limit,
    windowMs: RATE_LIMIT_CONFIG.PASSWORD_CHANGE.windowMs,
  });

  if (!rl.success) {
    return NextResponse.json(
      {
        error: {
          code: 'RATE_LIMIT_EXCEEDED',
          message: 'Too many requests. Please try again later.',
        },
      },
      {
        status: 429,
        headers: {
          'Retry-After': Math.ceil(rl.resetMs / 1000).toString(),
        },
      }
    );
  }

  const body = await req.json();
  const validated = changePasswordSchema.parse(body);

  const ctx = getClientContext(req, user.id);
  const result = await changeOwnPassword(user.id, validated, ctx);

  return NextResponse.json({ data: result }, { status: 200 });
});
