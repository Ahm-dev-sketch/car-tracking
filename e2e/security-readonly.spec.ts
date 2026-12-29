import { test, expect } from '@playwright/test';
import { loginAsRole, logoutViaUi } from './helpers/auth';
import { attachRuntimeGuards } from './helpers/guards';

const UNAUTH_GET_APIS = [
  '/api/bookings',
  '/api/admin/stats',
  '/api/admin/users',
  '/api/driver/offers',
  '/api/tracking/live',
  '/api/tracking/config',
  '/api/chat/messages',
  '/api/trips/evidence/upload',
];

test.describe('Security & RBAC (Read-Only)', () => {
  test('unauthenticated pages redirect to /login and APIs return 401', async ({ page, request }) => {
    for (const route of ['/admin', '/driver', '/user']) {
      await page.goto(route, { waitUntil: 'domcontentloaded' });
      await expect(page).toHaveURL(/\/login/);
    }

    for (const api of UNAUTH_GET_APIS) {
      const resp = await request.get(api, { maxRedirects: 0 });
      expect(resp.status(), `Unauth GET ${api} must return 401`).toBe(401);
    }

    const uploadPost = await request.post('/api/upload', { maxRedirects: 0 });
    expect(uploadPost.status(), 'Unauth POST /api/upload must return 401').toBe(401);

    const cronResp = await request.get('/api/cron/dispatch-sweep', { maxRedirects: 0 });
    expect(
      [401, 503].includes(cronResp.status()),
      `Cron without bearer token should return 401 or 503, got ${cronResp.status()}`
    ).toBe(true);
  });

  test('login form prevents GET credential leak before hydration', async ({ page }) => {
    await page.goto('/login', { waitUntil: 'domcontentloaded' });
    const form = page.locator('form').first();
    await expect(form).toHaveAttribute('method', /post/i);
    await expect(page.url()).not.toContain('password=');
    await expect(page.url()).not.toContain('email=');

    // Attempt Enter immediately after DOM ready (never leaks credentials into query string)
    const emailInput = page.locator("input[type='email']").first();
    const passwordInput = page.locator("input[type='password']").first();
    await emailInput.fill('nobody.check@kcic.co.id');
    await passwordInput.fill('NotARealPassword123!');
    await passwordInput.press('Enter').catch(() => {});
    await page.waitForTimeout(500);
    expect(page.url(), 'Credentials must never leak in GET URL query string').not.toContain('password=');
    expect(page.url(), 'Credentials must never leak in GET URL query string').not.toContain('email=');
  });

  test('USER cannot access admin/driver pages or admin APIs', async ({ page }) => {
    await loginAsRole(page, 'USER');

    for (const forbidden of ['/admin', '/driver']) {
      await page.goto(forbidden, { waitUntil: 'domcontentloaded' });
      await expect(page).not.toHaveURL(new RegExp(`${forbidden}(?:/|$)`));
    }

    const checks = [
      '/api/admin/stats',
      '/api/admin/users',
      '/api/drivers',
      '/api/admin/drivers/attendance',
      '/api/admin/relocations',
    ];
    for (const endpoint of checks) {
      const status = await page.evaluate(async (url) => {
        const res = await fetch(url, { credentials: 'include' });
        return res.status;
      }, endpoint);
      expect(status, `USER calling ${endpoint} must receive 403`).toBe(403);
    }
  });

  test('DRIVER cannot access /admin and /driver/vehicle makes zero forbidden admin calls', async ({ page }) => {
    const forbiddenResponses: string[] = [];
    page.on('response', (resp) => {
      if (resp.status() === 403 && resp.url().includes('/api/admin/')) {
        forbiddenResponses.push(`${resp.status()} ${resp.url()}`);
      }
    });

    await loginAsRole(page, 'DRIVER');

    await page.goto('/admin', { waitUntil: 'domcontentloaded' });
    await expect(page).not.toHaveURL(/\/admin(?:\/|$)/);

    await page.goto('/driver/vehicle', { waitUntil: 'domcontentloaded' });
    await page.waitForLoadState('networkidle', { timeout: 15_000 }).catch(() => {});
    expect(forbiddenResponses, 'DRIVER /driver/vehicle should not call forbidden admin APIs').toEqual([]);
  });

  test('ADMIN logout clears local snapshots, blocks Back navigation, and invalidates session APIs', async ({ page }) => {
    const guard = attachRuntimeGuards(page, {
      allowConsolePatterns: [/Failed to load resource.*401/i],
    });

    await loginAsRole(page, 'ADMIN');
    await page.goto('/admin/bookings', { waitUntil: 'domcontentloaded' });
    await page.waitForLoadState('networkidle', { timeout: 15_000 }).catch(() => {});

    await logoutViaUi(page);

    const remainingSnapshots = await page.evaluate(() => {
      const keys: string[] = [];
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && k.startsWith('kcic_snapshot_')) keys.push(k);
      }
      return keys;
    });
    expect(remainingSnapshots, 'kcic_snapshot_* keys must be cleared on logout').toEqual([]);

    await page.goBack().catch(() => {});
    await page.waitForTimeout(800);
    await expect(page).toHaveURL(/\/login/);

    const apiStatusAfterLogout = await page.evaluate(async () => {
      const res = await fetch('/api/admin/stats', { credentials: 'include' });
      return res.status;
    });
    expect(apiStatusAfterLogout, 'Session API must return 401 after logout').toBe(401);

    guard.assertClean('logout flow');
    guard.detach();
  });
});
