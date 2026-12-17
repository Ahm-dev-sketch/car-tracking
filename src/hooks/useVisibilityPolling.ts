'use client';

import { useEffect, useRef } from 'react';

export interface VisibilityPollerOptions {
  intervalMs: number;
  cooldownMs?: number;
  immediate?: boolean;
  initialDelayMs?: number;
  enabled?: boolean;
  onPoll: (signal: AbortSignal) => Promise<void> | void;
}

export interface VisibilityPollerHandle {
  stop: () => void;
  triggerNow: (force?: boolean) => Promise<void>;
  isRunning: () => boolean;
}

function isDocumentHidden(): boolean {
  if (typeof document === 'undefined') return false;
  return document.hidden === true || document.visibilityState === 'hidden';
}

/**
 * Creates a visibility-aware poller controller:
 * - Clears/pauses the interval timer immediately while `document.hidden` / `visibilityState === 'hidden'`.
 * - Enforces a cooldown window when returning to `visible` so rapid tab switching does not burst requests.
 * - Prevents overlapping calls via an in-flight guard and cleans up via AbortController on stop/hide.
 */
export function createVisibilityPoller(options: VisibilityPollerOptions): VisibilityPollerHandle {
  const {
    intervalMs,
    cooldownMs = 8_000,
    immediate = true,
    initialDelayMs = 0,
    enabled = true,
    onPoll,
  } = options;

  let disposed = false;
  let inFlight = false;
  let lastTriggerAt = 0;
  let intervalId: ReturnType<typeof setInterval> | null = null;
  let initialTimerId: ReturnType<typeof setTimeout> | null = null;
  let abortController: AbortController | null = null;

  const clearScheduledTimers = () => {
    if (initialTimerId !== null) {
      clearTimeout(initialTimerId);
      initialTimerId = null;
    }
    if (intervalId !== null) {
      clearInterval(intervalId);
      intervalId = null;
    }
  };

  const abortActiveRequest = () => {
    if (abortController) {
      abortController.abort();
      abortController = null;
    }
  };

  const runPoll = async (force = false) => {
    if (disposed || !enabled) return;
    if (isDocumentHidden()) return;
    if (inFlight) return;

    const now = Date.now();
    if (!force && lastTriggerAt > 0 && now - lastTriggerAt < Math.min(cooldownMs, intervalMs)) {
      return;
    }

    inFlight = true;
    lastTriggerAt = now;
    abortActiveRequest();
    const controller = new AbortController();
    abortController = controller;

    try {
      await onPoll(controller.signal);
    } catch {
      // Callers handle/swallow errors as appropriate; keep poller resilient
    } finally {
      if (abortController === controller) {
        abortController = null;
      }
      inFlight = false;
    }
  };

  const startInterval = () => {
    if (disposed || !enabled || isDocumentHidden()) return;
    if (intervalId !== null) return;
    intervalId = setInterval(() => {
      void runPoll(false);
    }, intervalMs);
  };

  const handleVisibilityChange = () => {
    if (disposed || !enabled) return;

    if (isDocumentHidden()) {
      clearScheduledTimers();
      abortActiveRequest();
      inFlight = false;
      return;
    }

    startInterval();
    const elapsed = Date.now() - lastTriggerAt;
    if (lastTriggerAt === 0 || elapsed >= cooldownMs) {
      void runPoll(true);
    }
  };

  if (enabled) {
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', handleVisibilityChange);
    }

    if (!isDocumentHidden()) {
      startInterval();
      if (immediate) {
        if (initialDelayMs > 0) {
          initialTimerId = setTimeout(() => {
            initialTimerId = null;
            void runPoll(true);
          }, initialDelayMs);
        } else {
          void runPoll(true);
        }
      }
    }
  }

  return {
    stop: () => {
      disposed = true;
      clearScheduledTimers();
      abortActiveRequest();
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', handleVisibilityChange);
      }
    },
    triggerNow: (force = true) => runPoll(force),
    isRunning: () => intervalId !== null,
  };
}

export interface UseVisibilityPollingOptions extends Omit<VisibilityPollerOptions, 'onPoll'> {
  /** Changing this key restarts the poller (aborting any in-flight request) and polls immediately if `immediate` is enabled. */
  triggerKey?: string | number | boolean;
}

/**
 * React hook wrapping `createVisibilityPoller`.
 * Keeps the latest callback in a ref so timer schedules stay stable across renders.
 */
export function useVisibilityPolling(
  onPoll: (signal: AbortSignal) => Promise<void> | void,
  options: UseVisibilityPollingOptions
): void {
  const onPollRef = useRef(onPoll);

  useEffect(() => {
    onPollRef.current = onPoll;
  }, [onPoll]);

  const {
    intervalMs,
    cooldownMs = 8_000,
    immediate = true,
    initialDelayMs = 0,
    enabled = true,
    triggerKey,
  } = options;

  useEffect(() => {
    if (!enabled) return;

    const poller = createVisibilityPoller({
      intervalMs,
      cooldownMs,
      immediate,
      initialDelayMs,
      enabled,
      onPoll: (signal) => onPollRef.current(signal),
    });

    return () => {
      poller.stop();
    };
  }, [intervalMs, cooldownMs, immediate, initialDelayMs, enabled, triggerKey]);
}
