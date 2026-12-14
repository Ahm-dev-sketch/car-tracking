import { NextRequest, NextResponse } from 'next/server';
import { withErrorHandling } from '@/lib/errors';
import { withRateLimit, RATE_LIMIT_CONFIG } from '@/lib/rate-limit';
import { getSessionUser } from '@/lib/auth-guard';
import { getClientContext } from '@/lib/request-context';
import { abortTripSchema } from '@/lib/validation';
import { abortTrip } from '@/server/trips/service';

export const POST = withRateLimit(
  withErrorHandling(
    async (req: NextRequest, context: { params: Promise<{ id: string }> }) => {
      const user = await getSessionUser();

      const params = await context?.params;
      const id = params?.id;
      if (!id) {
        return NextResponse.json(
          { error: { code: 'INVALID_ID', message: 'Missing trip id' } },
          { status: 400 }
        );
      }

      let parsedBody = {};
      try {
        parsedBody = await req.json();
      } catch {
        // Body is optional
      }

      const validated = abortTripSchema.parse(parsedBody);
      const ctx = getClientContext(req, user.id);
      const aborted = await abortTrip(user, id, validated, ctx);

      return NextResponse.json({ data: aborted });
    }
  ),
  RATE_LIMIT_CONFIG.TRIP_MUTATION
);
