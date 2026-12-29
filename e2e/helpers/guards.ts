import { expect, type Page, type Response } from '@playwright/test';

export interface GuardOptions {
  allowConsolePatterns?: RegExp[];
  allowHttp5xxPatterns?: RegExp[];
  allowCspPatterns?: RegExp[];
}

export interface RuntimeGuard {
  consoleErrors: string[];
  pageErrors: string[];
  http5xx: string[];
  cspViolations: string[];
  assertClean: (contextLabel?: string) => void;
  reset: () => void;
  detach: () => void;
}

const CSP_REGEX = /content security policy|refused to (load|connect|execute|frame|apply)/i;

export function attachRuntimeGuards(page: Page, options: GuardOptions = {}): RuntimeGuard {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  const http5xx: string[] = [];
  const cspViolations: string[] = [];

  const isAllowed = (text: string, patterns?: RegExp[]) =>
    Boolean(patterns && patterns.some((re) => re.test(text)));

  const onConsole = (msg: { type: () => string; text: () => string }) => {
    const text = msg.text();
    if (CSP_REGEX.test(text)) {
      if (!isAllowed(text, options.allowCspPatterns)) {
        cspViolations.push(text);
      }
      return;
    }
    if (msg.type() === 'error') {
      if (!isAllowed(text, options.allowConsolePatterns)) {
        consoleErrors.push(text);
      }
    }
  };

  const onPageError = (err: Error) => {
    const text = err.stack || err.message || String(err);
    if (!isAllowed(text, options.allowConsolePatterns)) {
      pageErrors.push(text);
    }
  };

  const onResponse = (resp: Response) => {
    if (resp.status() >= 500) {
      const entry = `${resp.status()} ${resp.request().method()} ${resp.url()}`;
      if (!isAllowed(entry, options.allowHttp5xxPatterns)) {
        http5xx.push(entry);
      }
    }
  };

  page.on('console', onConsole);
  page.on('pageerror', onPageError);
  page.on('response', onResponse);

  return {
    consoleErrors,
    pageErrors,
    http5xx,
    cspViolations,
    assertClean(contextLabel = 'page') {
      const problems: string[] = [];
      if (consoleErrors.length > 0) problems.push(`console.error: ${consoleErrors.join(' | ')}`);
      if (pageErrors.length > 0) problems.push(`pageerror: ${pageErrors.join(' | ')}`);
      if (http5xx.length > 0) problems.push(`HTTP 5xx: ${http5xx.join(' | ')}`);
      if (cspViolations.length > 0) problems.push(`CSP violations: ${cspViolations.join(' | ')}`);
      expect(problems, `Runtime errors detected on ${contextLabel}:\n${problems.join('\n')}`).toEqual([]);
    },
    reset() {
      consoleErrors.length = 0;
      pageErrors.length = 0;
      http5xx.length = 0;
      cspViolations.length = 0;
    },
    detach() {
      page.off('console', onConsole);
      page.off('pageerror', onPageError);
      page.off('response', onResponse);
    },
  };
}

export async function assertNoRawDatesOrErrors(page: Page, label: string): Promise<void> {
  const bodyText = await page.evaluate(() => document.body?.innerText || '');
  expect(bodyText.trim().length, `Blank page detected on ${label}`).toBeGreaterThan(20);
  expect(bodyText, `Raw ISO timestamp detected on ${label}`).not.toMatch(/\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/);
  expect(bodyText, `Invalid Date text detected on ${label}`).not.toContain('Invalid Date');
  expect(bodyText, `NaN text detected on ${label}`).not.toMatch(/\bNaN\b/);
  expect(bodyText, `Literal undefined text detected on ${label}`).not.toMatch(/\bundefined\b/);
}

export async function assertNoHorizontalOverflow(page: Page, label: string): Promise<void> {
  const metrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  expect(
    metrics.scrollWidth - metrics.innerWidth,
    `Horizontal overflow on ${label}: scrollWidth=${metrics.scrollWidth} > innerWidth=${metrics.innerWidth}`
  ).toBeLessThanOrEqual(1);
}
