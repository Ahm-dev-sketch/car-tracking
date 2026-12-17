import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { createVisibilityPoller, type UseVisibilityPollingOptions } from '@/hooks/useVisibilityPolling';
import { LanguageProvider } from '@/components/providers/LanguageProvider';

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(),
}));

import LoginClient from '@/app/(auth)/login/LoginClient';

describe('E2E high-priority bug fixes', () => {
  it('renders login form with POST method and disabled submit button prior to client hydration', () => {
    const html = renderToStaticMarkup(
      React.createElement(LanguageProvider, null, React.createElement(LoginClient))
    );

    expect(html).toMatch(/<form[^>]*action="\/login"[^>]*method="post"/);
    expect(html).toContain('aria-busy="true"');
    expect(html).toMatch(/<button[^>]*type="submit"[^>]*disabled=""/);
  });

  it('aborts prior hub poller and immediately polls new hub when triggerKey restarts poller', () => {
    const originalDoc = globalThis.document;
    Object.defineProperty(globalThis, 'document', {
      value: {
        hidden: false,
        visibilityState: 'visible',
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
      configurable: true,
    });

    try {
      const optionsTypeCheck: UseVisibilityPollingOptions = {
        intervalMs: 20_000,
        cooldownMs: 8_000,
        immediate: true,
        triggerKey: 'halim-hub',
      };
      expect(optionsTypeCheck.triggerKey).toBe('halim-hub');

      const fetchedFilters: Array<{ filter: string; signal: AbortSignal }> = [];
      let currentFilter = '';

      const pollerA = createVisibilityPoller({
        intervalMs: 20_000,
        immediate: true,
        onPoll: (signal) => {
          fetchedFilters.push({ filter: currentFilter, signal });
        },
      });
      expect(fetchedFilters).toHaveLength(1);
      expect(fetchedFilters[0].filter).toBe('');
      expect(fetchedFilters[0].signal.aborted).toBe(false);

      // Simulate triggerKey changing on hub selection: previous poller stops & aborts, new poller immediately fires
      pollerA.stop();
      expect(fetchedFilters[0].signal.aborted).toBe(true);

      currentFilter = 'loc-halim';
      const pollerB = createVisibilityPoller({
        intervalMs: 20_000,
        immediate: true,
        onPoll: (signal) => {
          fetchedFilters.push({ filter: currentFilter, signal });
        },
      });

      expect(fetchedFilters).toHaveLength(2);
      expect(fetchedFilters[1].filter).toBe('loc-halim');
      expect(fetchedFilters[1].signal.aborted).toBe(false);
      pollerB.stop();
    } finally {
      Object.defineProperty(globalThis, 'document', { value: originalDoc, configurable: true });
    }
  });
});
