import { test, expect } from '@playwright/test';
import { loginAsRole } from './helpers/auth';
import { getE2eConfig, isLocalTarget } from './helpers/env';
import {
  attachRuntimeGuards,
  assertNoHorizontalOverflow,
  assertNoRawDatesOrErrors,
} from './helpers/guards';

function getSmokeAllowConsolePatterns(): RegExp[] {
  const patterns: RegExp[] = [/tile\.openstreetmap\.org/i, /cartocdn\.com/i];
  if (isLocalTarget(getE2eConfig().baseUrl)) {
    // Local next start does not run optional ws://localhost:3001 dev relay (prod uses Supabase Realtime).
    patterns.push(/ws:\/\/localhost:3001/i);
  }
  return patterns;
}

const ADMIN_ROUTES = [
  '/admin',
  '/admin/bookings',
  '/admin/fleet',
  '/admin/vehicles',
  '/admin/drivers',
  '/admin/trips',
  '/admin/users',
];

const USER_ROUTES = [
  '/user',
  '/user/bookings',
  '/user/vehicles',
  '/user/tracking',
];

const DRIVER_ROUTES = [
  '/driver',
  '/driver/vehicle',
  '/driver/history',
];

const PUBLIC_ASSETS = [
  '/manifest.webmanifest',
  '/sw.js',
  '/favicon.png',
  '/opengraph-image',
];

test.describe('Smoke Tests (Read-Only)', () => {
  test('login page renders, toggles ID/EN cleanly, and serves PWA assets', async ({ page, request }) => {
    const guard = attachRuntimeGuards(page, {
      allowConsolePatterns: [/Failed to load resource.*401/i],
    });

    for (const asset of PUBLIC_ASSETS) {
      const resp = await request.get(asset);
      expect(resp.status(), `Public asset ${asset} should return 200`).toBe(200);
    }

    await page.goto('/login', { waitUntil: 'domcontentloaded' });
    await page.waitForLoadState('networkidle', { timeout: 15_000 }).catch(() => {});

    await assertNoRawDatesOrErrors(page, '/login');
    await assertNoHorizontalOverflow(page, '/login');

    const enBtn = page.locator("div[role='group'] button:has-text('EN')").first();
    const idBtn = page.locator("div[role='group'] button:has-text('ID')").first();
    await expect(enBtn).toBeVisible();
    await expect(idBtn).toBeVisible();

    await enBtn.click();
    await expect(enBtn).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator("button[type='submit']").first()).toContainText(/sign in/i);

    await idBtn.click();
    await expect(idBtn).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator("button[type='submit']").first()).toContainText(/masuk/i);

    const form = page.locator('form').first();
    await expect(form).toHaveAttribute('method', /post/i);

    guard.assertClean('/login');
    guard.detach();
  });

  test('ADMIN can visit all admin routes without runtime errors or overflow', async ({ page }) => {
    test.setTimeout(120_000);
    const guard = attachRuntimeGuards(page, {
      allowConsolePatterns: getSmokeAllowConsolePatterns(),
    });

    await loginAsRole(page, 'ADMIN');

    for (const route of ADMIN_ROUTES) {
      await page.goto(route, { waitUntil: 'domcontentloaded' });
      await page.waitForLoadState('networkidle', { timeout: 20_000 }).catch(() => {});
      await expect(page).not.toHaveURL(/\/login/);
      await assertNoRawDatesOrErrors(page, route);
      await assertNoHorizontalOverflow(page, route);

      if (route === '/admin/fleet') {
        await expect(page.locator('.leaflet-container').first()).toBeVisible({ timeout: 20_000 });
        const hubSelect = page.locator('#fleet-hub-filter');
        if (await hubSelect.count()) {
          const optionsCount = await hubSelect.locator('option').count();
          expect(optionsCount, 'Hub filter should list operational hubs').toBeGreaterThan(1);
          const secondValue = await hubSelect.locator('option').nth(1).getAttribute('value');
          if (secondValue) {
            const respPromise = page.waitForResponse(
              (r) =>
                (r.url().includes('/api/tracking/live') || r.url().includes('/api/vehicles')) &&
                r.status() < 500,
              { timeout: 15_000 }
            );
            await hubSelect.selectOption(secondValue);
            await respPromise;
            await hubSelect.selectOption('');
          }
        }
      }
    }

    guard.assertClean('ADMIN routes');
    guard.detach();
  });

  test('USER can visit all user routes without runtime errors or overflow', async ({ page }) => {
    test.setTimeout(90_000);
    const guard = attachRuntimeGuards(page, {
      allowConsolePatterns: getSmokeAllowConsolePatterns(),
    });

    await loginAsRole(page, 'USER');

    for (const route of USER_ROUTES) {
      await page.goto(route, { waitUntil: 'domcontentloaded' });
      await page.waitForLoadState('networkidle', { timeout: 20_000 }).catch(() => {});
      await expect(page).not.toHaveURL(/\/login/);
      await assertNoRawDatesOrErrors(page, route);
      await assertNoHorizontalOverflow(page, route);
    }

    guard.assertClean('USER routes');
    guard.detach();
  });

  test('DRIVER can visit all driver routes without runtime errors or overflow', async ({ page }) => {
    test.setTimeout(90_000);
    const guard = attachRuntimeGuards(page, {
      allowConsolePatterns: getSmokeAllowConsolePatterns(),
    });

    await loginAsRole(page, 'DRIVER');

    for (const route of DRIVER_ROUTES) {
      await page.goto(route, { waitUntil: 'domcontentloaded' });
      await page.waitForLoadState('networkidle', { timeout: 20_000 }).catch(() => {});
      await expect(page).not.toHaveURL(/\/login/);
      await assertNoRawDatesOrErrors(page, route);
      await assertNoHorizontalOverflow(page, route);
    }

    guard.assertClean('DRIVER routes');
    guard.detach();
  });
});
