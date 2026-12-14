// Bound both the request and response-body read, including a stalled connection.
// Default 15s exceeds server Postgres pool connect timeout (12s) so structured errors return cleanly.
export async function fetchJson<T>(url: string, init: Omit<RequestInit, 'signal'> = {}, timeoutMs = 15000): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      (async () => {
        const response = await fetch(url, { ...init, cache: 'no-store', signal: controller.signal });
        const body = await response.json().catch(() => null);
        if (!response.ok) {
          throw new Error(body?.error?.message || `Request failed (${response.status}). Please try again.`);
        }
        if (body === null) throw new Error('The server returned an invalid response. Please refresh to check the latest status.');
        return body as T;
      })(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error('The server is taking too long to respond. Refresh to check the latest status before trying again.'));
          controller.abort();
        }, timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export async function safeJson<T = Record<string, unknown>>(response: Response): Promise<T | null> {
  try {
    return (await response.json()) as T;
  } catch {
    return null;
  }
}

export async function readErrorMessage(response: Response, fallback: string): Promise<string> {
  const body = await safeJson<{ error?: { message?: string }; message?: string }>(response);
  const msg = body?.error?.message || body?.message;
  if (typeof msg === 'string' && msg.trim().length > 0) {
    return msg;
  }
  if (response.status === 429) {
    return 'Terlalu banyak permintaan dalam waktu singkat. Coba lagi beberapa detik lagi.';
  }
  if (response.status >= 500) {
    return `Gangguan server sementara (${response.status}). Silakan coba lagi.`;
  }
  return fallback;
}

export function isOfflineError(error: unknown): boolean {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return true;
  return error instanceof TypeError;
}
