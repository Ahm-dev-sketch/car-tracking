import { withErrorHandling } from '@/lib/errors';
import { withRateLimit, RATE_LIMIT_CONFIG } from '@/lib/rate-limit';
import { handleEndCurrentDriverSession } from '../../_end-session';

export const dynamic = 'force-dynamic';

export const PATCH = withRateLimit(
  withErrorHandling(handleEndCurrentDriverSession),
  RATE_LIMIT_CONFIG.DRIVER_SESSION
);
