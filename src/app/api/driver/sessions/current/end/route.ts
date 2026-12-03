import { withErrorHandling } from '@/lib/errors';
import { handleEndCurrentDriverSession } from '../../_end-session';

export const dynamic = 'force-dynamic';

export const PATCH = withErrorHandling(handleEndCurrentDriverSession);
