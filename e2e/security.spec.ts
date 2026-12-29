import { test, expect } from '@playwright/test';
import { loginAsRole } from './helpers/auth';
import { getE2eConfig } from './helpers/env';
import { cleanupE2eArtifacts, withPg } from './helpers/cleanup';

test.describe('Security Mutation Tests (XSS, Upload Magic Bytes, Input Validation)', () => {
  test.afterAll(async () => {
    await cleanupE2eArtifacts();
  });

  test('rejects invalid booking payloads (malformed JSON & reversed dates) with 4xx, never 500', async ({ page }) => {
    await loginAsRole(page, 'USER');

    const badJsonStatus = await page.evaluate(async () => {
      const res = await fetch('/api/bookings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{invalid-json',
      });
      return res.status;
    });
    expect([400, 422]).toContain(badJsonStatus);

    const locId = await withPg(async (client) => {
      const r = await client.query<{ id: string }>(`SELECT id FROM locations WHERE is_active = true LIMIT 1`);
      return r.rows[0]?.id;
    });
    expect(locId).toBeTruthy();

    const reversedStatus = await page.evaluate(async (operationalLocationId) => {
      const dep = new Date(Date.now() + 3 * 3600_000).toISOString();
      const ret = new Date(Date.now() + 1 * 3600_000).toISOString();
      const res = await fetch('/api/bookings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          operationalLocationId,
          pickupLocation: 'E2E-TEST- Reversed',
          destination: 'E2E-TEST- Dest',
          departureAt: dep,
          expectedReturnAt: ret,
          passengerCount: 1,
          purpose: 'E2E-TEST- validation',
          serviceType: 'STANDBY',
        }),
      });
      return res.status;
    }, locId);
    expect([400, 422]).toContain(reversedStatus);
  });

  test('rejects disguised non-image upload magic bytes on /api/trips/evidence/upload', async ({ page }) => {
    await loginAsRole(page, 'DRIVER');

    const result = await page.evaluate(async () => {
      const fake = new File(['<?php echo "not-an-image"; ?>'], 'fake.jpg', { type: 'image/jpeg' });
      const fd = new FormData();
      fd.append('file', fake);
      fd.append('phase', 'PRE_TRIP');
      const res = await fetch('/api/trips/evidence/upload', {
        method: 'POST',
        body: fd,
      });
      const text = await res.text();
      return { status: res.status, text };
    });

    expect(result.status, `Disguised upload must be rejected with 400, got ${result.status}: ${result.text}`).toBe(400);
  });

  test('stored XSS payloads in pickupLocation/destination never execute on user or admin pages', async ({ browser }) => {
    test.setTimeout(90_000);
    const cfg = getE2eConfig();
    const xssPayload = `${cfg.testPrefix} <img src=x onerror="window.__xss=1">`;

    const hubId = await withPg(async (client) => {
      const r = await client.query<{ id: string }>(
        `SELECT id FROM locations WHERE is_active = true AND name ILIKE $1 LIMIT 1`,
        [`%${cfg.testHub}%`]
      );
      if (r.rows[0]) return r.rows[0].id;
      const fallback = await client.query<{ id: string }>(`SELECT id FROM locations WHERE is_active = true LIMIT 1`);
      return fallback.rows[0]?.id;
    });
    expect(hubId).toBeTruthy();

    const userContext = await browser.newContext();
    const adminContext = await browser.newContext();
    try {
      const userPage = await userContext.newPage();
      await loginAsRole(userPage, 'USER');

      const created = await userPage.evaluate(
        async ({ operationalLocationId, xss, prefix }) => {
          const dep = new Date(Date.now() + 2 * 3600_000).toISOString();
          const ret = new Date(Date.now() + 4 * 3600_000).toISOString();
          const res = await fetch('/api/bookings', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              operationalLocationId,
              pickupLocation: xss,
              destination: `${prefix} <svg onload="window.__xss=1">`,
              departureAt: dep,
              expectedReturnAt: ret,
              passengerCount: 1,
              purpose: `${prefix} XSS check`,
              serviceType: 'STANDBY',
            }),
          });
          return { status: res.status, body: await res.json().catch(() => ({})) };
        },
        { operationalLocationId: hubId, xss: xssPayload, prefix: cfg.testPrefix }
      );
      expect(created.status, `Booking create failed: ${JSON.stringify(created.body)}`).toBe(201);

      for (const path of ['/user/bookings', '/user/tracking']) {
        await userPage.goto(path, { waitUntil: 'domcontentloaded' });
        await userPage.waitForLoadState('networkidle', { timeout: 15_000 }).catch(() => {});
        const xssTriggered = await userPage.evaluate(() => (window as unknown as { __xss?: number }).__xss);
        expect(xssTriggered, `XSS executed on ${path}`).toBeUndefined();
      }

      const adminPage = await adminContext.newPage();
      await loginAsRole(adminPage, 'ADMIN');
      for (const path of ['/admin/bookings', '/admin/fleet']) {
        await adminPage.goto(path, { waitUntil: 'domcontentloaded' });
        await adminPage.waitForLoadState('networkidle', { timeout: 15_000 }).catch(() => {});
        const xssTriggered = await adminPage.evaluate(() => (window as unknown as { __xss?: number }).__xss);
        expect(xssTriggered, `XSS executed on ${path}`).toBeUndefined();
      }
    } finally {
      await userContext.close();
      await adminContext.close();
      await cleanupE2eArtifacts();
    }
  });
});
