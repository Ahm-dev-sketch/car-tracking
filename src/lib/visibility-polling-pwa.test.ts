import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createVisibilityPoller } from '@/hooks/useVisibilityPolling';
import {
  clearClientApiCache,
  CLIENT_LOCATIONS_TTL_MS,
  fetchDeduplicated,
  fetchOperationalLocationsCached,
} from '@/lib/client-api-cache';
import {
  dismissInstallPrompt,
  dismissIosPrompt,
  INSTALL_DISMISS_STORAGE_KEY,
  INSTALL_DISMISS_TTL_MS,
  IOS_DISMISS_STORAGE_KEY,
  isInstallDismissed,
  isIosDismissed,
  resetInstallDismissal,
} from '@/components/providers/InstallPrompt';

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.has(key) ? (map.get(key) as string) : null;
    },
    key(index: number) {
      return Array.from(map.keys())[index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, String(value));
    },
  };
}

describe('visibility-aware polling, request deduplication & PWA 7-day persistence', () => {
  const originalDocument = globalThis.document;
  const originalWindow = globalThis.window;
  const originalLocalStorage = globalThis.localStorage;
  const originalSessionStorage = globalThis.sessionStorage;
  const originalFetch = globalThis.fetch;

  let hidden = false;
  let visibilityState: 'visible' | 'hidden' = 'visible';
  let listeners = new Map<string, Set<() => void>>();

  const emitVisibility = (nextHidden: boolean) => {
    hidden = nextHidden;
    visibilityState = nextHidden ? 'hidden' : 'visible';
    listeners.get('visibilitychange')?.forEach((cb) => cb());
  };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-08T09:00:00Z'));
    clearClientApiCache();

    hidden = false;
    visibilityState = 'visible';
    listeners = new Map();

    const mockDocument = {
      get hidden() {
        return hidden;
      },
      get visibilityState() {
        return visibilityState;
      },
      addEventListener(type: string, cb: () => void) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)!.add(cb);
      },
      removeEventListener(type: string, cb: () => void) {
        listeners.get(type)?.delete(cb);
      },
    };

    const ls = createMemoryStorage();
    const ss = createMemoryStorage();

    Object.defineProperty(globalThis, 'document', { value: mockDocument, configurable: true });
    Object.defineProperty(globalThis, 'localStorage', { value: ls, configurable: true });
    Object.defineProperty(globalThis, 'sessionStorage', { value: ss, configurable: true });
    Object.defineProperty(globalThis, 'window', {
      value: {
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => true,
        matchMedia: () => ({ matches: false }),
      },
      configurable: true,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    Object.defineProperty(globalThis, 'document', { value: originalDocument, configurable: true });
    Object.defineProperty(globalThis, 'window', { value: originalWindow, configurable: true });
    Object.defineProperty(globalThis, 'localStorage', { value: originalLocalStorage, configurable: true });
    Object.defineProperty(globalThis, 'sessionStorage', { value: originalSessionStorage, configurable: true });
    globalThis.fetch = originalFetch;
    clearClientApiCache();
  });

  it('pauses interval when hidden, aborts active signal, and obeys visibility cooldown', async () => {
    const signals: AbortSignal[] = [];
    const onPoll = vi.fn(async (signal: AbortSignal) => {
      signals.push(signal);
    });

    const poller = createVisibilityPoller({
      intervalMs: 35_000,
      cooldownMs: 8_000,
      immediate: true,
      onPoll,
    });

    expect(poller.isRunning()).toBe(true);
    expect(onPoll).toHaveBeenCalledTimes(1);

    // Hide tab -> stops interval completely & aborts signal
    emitVisibility(true);
    expect(poller.isRunning()).toBe(false);
    expect(signals[0].aborted).toBe(true);

    // Advance 2 minutes while hidden -> zero polling requests fired
    await vi.advanceTimersByTimeAsync(120_000);
    expect(onPoll).toHaveBeenCalledTimes(1);

    // Switch back visible after only 3 seconds since initial trigger -> cooldown prevents immediate burst
    vi.setSystemTime(new Date('2026-12-08T09:00:03Z'));
    emitVisibility(false);
    expect(poller.isRunning()).toBe(true);
    expect(onPoll).toHaveBeenCalledTimes(1);

    // Hide & return after >= 8s cooldown -> triggers 1 lightweight sync
    emitVisibility(true);
    vi.setSystemTime(new Date('2026-12-08T09:00:12Z'));
    emitVisibility(false);
    expect(onPoll).toHaveBeenCalledTimes(2);

    poller.stop();
    expect(poller.isRunning()).toBe(false);
  });

  it('prevents overlapping requests via in-flight guard', async () => {
    let resolveFirst: (() => void) | null = null;
    const onPoll = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveFirst = resolve;
        })
    );

    const poller = createVisibilityPoller({
      intervalMs: 5_000,
      cooldownMs: 5_000,
      immediate: true,
      onPoll,
    });

    expect(onPoll).toHaveBeenCalledTimes(1);

    // While first poll is still pending, timer ticks & manual triggers do NOT fire a 2nd request
    await vi.advanceTimersByTimeAsync(15_000);
    await poller.triggerNow(true);
    expect(onPoll).toHaveBeenCalledTimes(1);

    // Resolve first request; next interval now runs cleanly
    resolveFirst!();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(onPoll).toHaveBeenCalledTimes(2);

    poller.stop();
  });

  it('deduplicates concurrent component requests and caches /api/locations for 5 minutes', async () => {
    let customFetcherCalls = 0;
    const slowFetcher = async () => {
      customFetcherCalls += 1;
      await Promise.resolve();
      return { count: 4 };
    };

    const [r1, r2, r3] = await Promise.all([
      fetchDeduplicated('nav:action-required', slowFetcher, { ttlMs: 10_000 }),
      fetchDeduplicated('nav:action-required', slowFetcher, { ttlMs: 10_000 }),
      fetchDeduplicated('nav:action-required', slowFetcher, { ttlMs: 10_000 }),
    ]);
    expect(customFetcherCalls).toBe(1);
    expect(r1).toEqual({ count: 4 });
    expect(r2).toEqual({ count: 4 });
    expect(r3).toEqual({ count: 4 });

    let locationFetchCount = 0;
    globalThis.fetch = vi.fn(async () => {
      locationFetchCount += 1;
      return new Response(
        JSON.stringify({
          success: true,
          data: [{ id: 'loc-hlm', name: 'Halim', code: '102' }],
        }),
        { status: 200 }
      );
    }) as typeof fetch;

    await fetchOperationalLocationsCached();
    await vi.advanceTimersByTimeAsync(4 * 60 * 1000); // 4 minutes (< 5 min TTL)
    const cachedHubs = await fetchOperationalLocationsCached();
    expect(locationFetchCount).toBe(1);
    expect(cachedHubs).toHaveLength(1);

    // After full 5 minutes, cache refreshes once
    await vi.advanceTimersByTimeAsync(CLIENT_LOCATIONS_TTL_MS);
    await fetchOperationalLocationsCached();
    expect(locationFetchCount).toBe(2);
  });

  it('persists PWA install & iOS dismissal in localStorage for 7 days', () => {
    expect(isInstallDismissed()).toBe(false);
    expect(isIosDismissed()).toBe(false);

    dismissInstallPrompt();
    dismissIosPrompt();

    expect(globalThis.localStorage.getItem(INSTALL_DISMISS_STORAGE_KEY)).not.toBeNull();
    expect(globalThis.localStorage.getItem(IOS_DISMISS_STORAGE_KEY)).not.toBeNull();
    expect(isInstallDismissed()).toBe(true);
    expect(isIosDismissed()).toBe(true);

    // Still dismissed at day 6 + 23 hours
    vi.advanceTimersByTime(INSTALL_DISMISS_TTL_MS - 3_600_000);
    expect(isInstallDismissed()).toBe(true);
    expect(isIosDismissed()).toBe(true);

    // Expires cleanly at 7 days
    vi.advanceTimersByTime(3_600_000);
    expect(isInstallDismissed()).toBe(false);
    expect(isIosDismissed()).toBe(false);

    // Explicit logout reset clears active dismissal
    dismissInstallPrompt();
    expect(isInstallDismissed()).toBe(true);
    resetInstallDismissal();
    expect(isInstallDismissed()).toBe(false);
  });
});
