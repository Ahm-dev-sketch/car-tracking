import { describe, expect, it } from 'vitest';
import { readErrorPayload } from './api-response';

describe('readErrorPayload', () => {
  it('returns null for an empty 204 body', async () => {
    const res = new Response(null, { status: 204 });
    expect(await readErrorPayload(res)).toBeNull();
  });

  it('returns the raw text as message for a plain-text body', async () => {
    const res = new Response('Service Unavailable', { status: 503 });
    expect(await readErrorPayload(res)).toEqual({ message: 'Service Unavailable' });
  });

  it('extracts errorCode and message from error.code', async () => {
    const res = new Response(
      JSON.stringify({ error: { code: 'ACTIVE_BOOKING', message: 'Resolve...' } }),
      { status: 409 }
    );
    expect(await readErrorPayload(res)).toEqual({
      errorCode: 'ACTIVE_BOOKING',
      message: 'Resolve...',
    });
  });

  it('prefers a top-level errorCode over error.code', async () => {
    const res = new Response(
      JSON.stringify({ errorCode: 'DRIVER_BUSY', error: { code: 'IGNORED', message: 'x' } }),
      { status: 409 }
    );
    const payload = await readErrorPayload(res);
    expect(payload?.errorCode).toBe('DRIVER_BUSY');
  });
});
