import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { withErrorHandling } from '@/lib/errors';
import { getSessionUser, requireRole } from '@/lib/auth-guard';
import { withRateLimit, RATE_LIMIT_CONFIG } from '@/lib/rate-limit';
import { getClientContext } from '@/lib/request-context';
import { markAllDriversPresent } from '@/server/attendance/service';

export const dynamic = 'force-dynamic';

const bulkPresentSchema = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Date must be YYYY-MM-DD'),
  driverIds: z.array(z.string().trim().min(1)).optional(),
  overwrite: z.boolean().optional().default(false),
});

export const POST = withRateLimit(
  withErrorHandling(async (req: NextRequest) => {
    const user = await getSessionUser();
    requireRole(user, 'ADMIN');

    const body = await req.json();
    const validated = bulkPresentSchema.parse(body);
    const ctx = getClientContext(req, user.id);

    const result = await markAllDriversPresent(user.id, validated, ctx);
    return NextResponse.json({ data: result });
  }),
  RATE_LIMIT_CONFIG.ADMIN_MUTATION
);
