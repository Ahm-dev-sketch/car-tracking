import { expect, type Page } from '@playwright/test';
import { getE2eConfig } from './env';

export type E2eRole = 'ADMIN' | 'USER' | 'DRIVER';

type StoredState = Awaited<ReturnType<ReturnType<Page['context']>['storageState']>>;
const cachedRoleStates = new Map<string, StoredState>();

function getRoleCreds(role: E2eRole) {
  const cfg = getE2eConfig();
  if (role === 'ADMIN') return { email: cfg.adminEmail, password: cfg.adminPassword, prefix: '/admin' };
  if (role === 'DRIVER') return { email: cfg.driverEmail, password: cfg.driverPassword, prefix: '/driver' };
  return { email: cfg.userEmail, password: cfg.userPassword, prefix: '/user' };
}

export async function loginAsRole(
  page: Page,
  role: E2eRole,
  options?: { fresh?: boolean }
): Promise<void> {
  const cfg = getE2eConfig();
  const { email, password, prefix } = getRoleCreds(role);
  const cacheKey = `${cfg.baseUrl}|${role}|${email.toLowerCase()}`;

  if (!options?.fresh) {
    const cached = cachedRoleStates.get(cacheKey);
    if (cached && cached.cookies.length > 0) {
      await page.context().addCookies(cached.cookies);
      await page.goto(prefix, { waitUntil: 'domcontentloaded' });
      if (new URL(page.url()).pathname.startsWith(prefix)) {
        await page.waitForLoadState('networkidle', { timeout: 15_000 }).catch(() => {});
        return;
      }
      cachedRoleStates.delete(cacheKey);
    }
  }

  await page.goto('/login', { waitUntil: 'domcontentloaded' });
  const submit = page.locator("button[type='submit']").first();
  await expect(submit).toBeEnabled({ timeout: 20_000 });
  await page.locator("input[type='email']").first().fill(email);
  await page.locator("input[type='password']").first().fill(password);
  await submit.click();
  await page.waitForURL((url) => url.pathname.startsWith(prefix) && !url.pathname.startsWith('/login'), {
    timeout: 25_000,
  });
  await page.waitForLoadState('networkidle', { timeout: 20_000 }).catch(() => {});

  if (!options?.fresh) {
    const state = await page.context().storageState();
    cachedRoleStates.set(cacheKey, state);
  }
}

export async function logoutViaUi(page: Page): Promise<void> {
  const accountBtn = page
    .locator(
      "button[aria-haspopup='dialog'][aria-label*='menu akun'], button[aria-haspopup='dialog'][aria-label*='account']"
    )
    .first();
  await accountBtn.click();
  const signOutBtn = page
    .locator("button:has-text('Keluar'), button:has-text('Sign out')")
    .first();
  await expect(signOutBtn).toBeVisible({ timeout: 10_000 });
  await signOutBtn.click();
  await page.waitForURL((url) => url.pathname.startsWith('/login'), { timeout: 20_000 });
}

export async function ensureFreshLoginPage(page: Page): Promise<void> {
  await page.goto('/login', { waitUntil: 'domcontentloaded' });
  await page.waitForLoadState('networkidle', { timeout: 15_000 }).catch(() => {});
}
