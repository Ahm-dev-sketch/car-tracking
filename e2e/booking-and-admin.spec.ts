import { test, expect } from '@playwright/test';
import { loginAsRole } from './helpers/auth';
import { getE2eConfig } from './helpers/env';
import { cleanupE2eArtifacts, withPg } from './helpers/cleanup';

async function getTestHubAndVehicle() {
  const cfg = getE2eConfig();
  return withPg(async (client) => {
    const hub = await client.query<{ id: string; name: string }>(
      `SELECT id, name FROM locations WHERE is_active = true AND name ILIKE $1 LIMIT 1`,
      [`%${cfg.testHub}%`]
    );
    const selectedHub =
      hub.rows[0] ??
      (await client.query<{ id: string; name: string }>(`SELECT id, name FROM locations WHERE is_active = true LIMIT 1`)).rows[0];
    const drv = await client.query<{ id: string; name: string }>(
      `SELECT d.id, u.name FROM drivers d JOIN users u ON u.id = d.user_id WHERE LOWER(u.email) = $1 LIMIT 1`,
      [cfg.driverEmail.toLowerCase()]
    );
    const veh = await client.query<{ id: string; plate_number: string }>(
      `SELECT v.id, v.plate_number FROM vehicles v
       WHERE v.status = 'AVAILABLE'
         AND NOT EXISTS (SELECT 1 FROM trips t WHERE t.vehicle_id = v.id AND t.status = 'ACTIVE')
         AND NOT EXISTS (SELECT 1 FROM bookings b WHERE b.vehicle_id = v.id AND b.status IN ('APPROVED','DRIVER_ASSIGNED','DRIVER_EN_ROUTE','ARRIVED','IN_PROGRESS'))
       ORDER BY (v.home_location_id = $1) DESC, v.plate_number ASC
       LIMIT 1`,
      [selectedHub.id]
    );
    return { hub: selectedHub, driver: drv.rows[0], vehicle: veh.rows[0] };
  });
}

test.describe('Booking, Admin Workflows, Exports & Mobile Touch Audit', () => {
  test.beforeEach(async () => {
    await cleanupE2eArtifacts();
  });

  test.afterAll(async () => {
    await cleanupE2eArtifacts();
  });

  test('User BookingModal + chat -> Admin approve/assign/reject/cancel + reload persist -> deactivation guard -> Excel exports', async ({ browser }) => {
    test.setTimeout(150_000);
    const cfg = getE2eConfig();
    const { hub, driver, vehicle } = await getTestHubAndVehicle();
    expect(hub?.id).toBeTruthy();
    expect(driver?.id).toBeTruthy();
    expect(vehicle?.id).toBeTruthy();

    const userCtx = await browser.newContext({
      permissions: ['geolocation'],
      geolocation: { latitude: -6.245, longitude: 106.885, accuracy: 20 },
    });
    const driverCtx = await browser.newContext();
    const adminCtx = await browser.newContext();

    try {
      // Ensure driver is AVAILABLE before manual-assign (cleanup resets back to OFFLINE)
      const drvPage = await driverCtx.newPage();
      await loginAsRole(drvPage, 'DRIVER');
      const onlineStatus = await drvPage.evaluate(async () => {
        const res = await fetch('/api/driver/status', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ status: 'AVAILABLE', lat: -6.245, lng: 106.885 }),
        });
        return res.status;
      });
      expect(onlineStatus).toBe(200);

      const userPage = await userCtx.newPage();
      await loginAsRole(userPage, 'USER');

      // 1. User creates Booking A via BookingModal UI
      await userPage.goto('/user/bookings', { waitUntil: 'domcontentloaded' });
      await userPage.waitForLoadState('networkidle', { timeout: 20_000 }).catch(() => {});

      const newBookingBtn = userPage
        .locator("button:has-text('Pesanan Baru'), button:has-text('Buat Pesanan'), button:has-text('New Booking'), button:has-text('Reservasi Baru'), button:has-text('New Reservation')")
        .first();
      await expect(newBookingBtn).toBeVisible({ timeout: 15_000 });
      await newBookingBtn.click();

      await expect(userPage.locator('#pickupLocation')).toBeVisible({ timeout: 15_000 });
      await userPage.locator('#operationalLocation').selectOption(hub.id);
      await userPage.locator('#pickupLocation').fill(`${cfg.testPrefix} Halim Modal`);
      await userPage.locator('#destination').fill(`${cfg.testPrefix} Sudirman Modal`);
      await userPage.locator("button:has-text('Standby')").first().click();

      const nowPlus2 = new Date(Date.now() + 2 * 3600_000);
      const nowPlus4 = new Date(Date.now() + 4 * 3600_000);
      const toLocalDatetime = (d: Date) => {
        const pad = (n: number) => String(n).padStart(2, '0');
        return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
      };
      await userPage.locator('#departureAt').fill(toLocalDatetime(nowPlus2));
      await userPage.locator('#expectedReturnAt').fill(toLocalDatetime(nowPlus4));
      await userPage.locator('#purpose').fill(`${cfg.testPrefix} E2E BookingModal Flow`);

      const createRespPromise = userPage.waitForResponse(
        (r) => r.url().includes('/api/bookings') && r.request().method() === 'POST',
        { timeout: 20_000 }
      );
      await userPage.locator("button[form='booking-form'], button[type='submit']").first().click();
      const createResp = await createRespPromise;
      expect(createResp.status(), 'BookingModal submit should return 201').toBe(201);
      const createdJson = (await createResp.json()) as { data?: { id?: string } };
      const bookingAId = createdJson.data?.id as string;
      expect(bookingAId).toBeTruthy();

      // Send chat message on Booking A (ADMIN_USER scope)
      const chatRes = await userPage.evaluate(
        async ({ bId, prefix }) => {
          const res = await fetch('/api/chat/messages', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              bookingId: bId,
              scope: 'ADMIN_USER',
              message: `${prefix} Halo admin dispatch`,
            }),
          });
          return { status: res.status, body: await res.json().catch(() => ({})) };
        },
        { bId: bookingAId, prefix: cfg.testPrefix }
      );
      expect([200, 201]).toContain(chatRes.status);

      // Create Booking B (for reject) and Booking C (for user cancel)
      const extraIds = await userPage.evaluate(
        async ({ hubId, prefix }) => {
          const make = async (tag: string) => {
            const dep = new Date(Date.now() + 3 * 3600_000).toISOString();
            const ret = new Date(Date.now() + 5 * 3600_000).toISOString();
            const r = await fetch('/api/bookings', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                operationalLocationId: hubId,
                pickupLocation: `${prefix} Pickup ${tag}`,
                destination: `${prefix} Dest ${tag}`,
                departureAt: dep,
                expectedReturnAt: ret,
                passengerCount: 1,
                purpose: `${prefix} Purpose ${tag}`,
                serviceType: 'STANDBY',
              }),
            });
            const j = await r.json().catch(() => ({}));
            return { status: r.status, id: j?.data?.id as string };
          };
          return { b: await make('Reject'), c: await make('Cancel') };
        },
        { hubId: hub.id, prefix: cfg.testPrefix }
      );
      expect(extraIds.b.status).toBe(201);
      expect(extraIds.c.status).toBe(201);

      // User cancels Booking C
      const cancelStatus = await userPage.evaluate(async ({ bId, prefix }) => {
        const res = await fetch(`/api/bookings/${bId}/cancel`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ reason: `${prefix} cancel` }),
        });
        return res.status;
      }, { bId: extraIds.c.id, prefix: cfg.testPrefix });
      expect(cancelStatus).toBe(200);

      // 2. Admin approves & manually assigns Booking A, rejects Booking B, reads chat
      const adminPage = await adminCtx.newPage();
      await loginAsRole(adminPage, 'ADMIN');

      const adminChat = await adminPage.evaluate(async (bId) => {
        const res = await fetch(`/api/chat/messages?bookingId=${encodeURIComponent(bId)}&scope=ADMIN_USER`);
        return { status: res.status, body: await res.json().catch(() => ({})) };
      }, bookingAId);
      expect(adminChat.status).toBe(200);
      expect(JSON.stringify(adminChat.body)).toContain(`${cfg.testPrefix} Halo admin dispatch`);

      const approveStatus = await adminPage.evaluate(async (bId) => {
        const res = await fetch(`/api/bookings/${bId}/approve`, { method: 'POST' });
        return res.status;
      }, bookingAId);
      expect(approveStatus).toBe(200);

      const assignStatus = await adminPage.evaluate(
        async ({ bId, driverId, vehicleId }) => {
          const res = await fetch(`/api/admin/bookings/${bId}/manual-assign`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ driverId, vehicleId }),
          });
          return res.status;
        },
        { bId: bookingAId, driverId: driver.id, vehicleId: vehicle.id }
      );
      expect(assignStatus).toBe(200);

      const rejectStatus = await adminPage.evaluate(
        async ({ bId, prefix }) => {
          const res = await fetch(`/api/bookings/${bId}/reject`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ reason: `${prefix} rejected` }),
          });
          return res.status;
        },
        { bId: extraIds.b.id, prefix: cfg.testPrefix }
      );
      expect(rejectStatus).toBe(200);

      // Reload persistence check
      const persisted = await withPg(async (client) => {
        const r = await client.query<{ id: string; status: string }>(
          `SELECT id, status::text FROM bookings WHERE id = ANY($1::text[])`,
          [[bookingAId, extraIds.b.id, extraIds.c.id]]
        );
        return Object.fromEntries(r.rows.map((x) => [x.id, x.status]));
      });
      expect(persisted[bookingAId]).toBe('DRIVER_ASSIGNED');
      expect(persisted[extraIds.b.id]).toBe('REJECTED');
      expect(persisted[extraIds.c.id]).toBe('CANCELLED');

      // 3. Driver deactivation guard (MUST return 409 and leave E2E driver active!)
      const deactivateRes = await adminPage.evaluate(async (drvId) => {
        const res = await fetch(`/api/admin/drivers/${drvId}`, { method: 'DELETE' });
        return { status: res.status, text: await res.text() };
      }, driver.id);
      expect(deactivateRes.status, `Deactivation during active booking must be 409: ${deactivateRes.text}`).toBe(409);

      const driverStillActive = await withPg(async (client) => {
        const r = await client.query<{ is_active: boolean }>(
          `SELECT is_active FROM users WHERE LOWER(email) = $1`,
          [cfg.driverEmail.toLowerCase()]
        );
        return r.rows[0]?.is_active;
      });
      expect(driverStillActive).toBe(true);

      // 4. Excel exports return valid .xlsx files
      for (const endpoint of ['/api/admin/reports/excel', '/api/admin/drivers/attendance/excel']) {
        const xlsxCheck = await adminPage.evaluate(async (url) => {
          const res = await fetch(url);
          const buf = await res.arrayBuffer();
          return {
            status: res.status,
            contentType: res.headers.get('content-type') || '',
            byteLength: buf.byteLength,
          };
        }, endpoint);
        expect(xlsxCheck.status, `${endpoint} should return 200`).toBe(200);
        expect(xlsxCheck.contentType).toContain('spreadsheetml.sheet');
        expect(xlsxCheck.byteLength).toBeGreaterThan(3000);
      }
    } finally {
      await userCtx.close();
      await driverCtx.close();
      await adminCtx.close();
      await cleanupE2eArtifacts();
    }
  });

  test('Admin sticky actions column and search input focus stability', async ({ page }) => {
    await loginAsRole(page, 'ADMIN');

    await page.goto('/admin/bookings', { waitUntil: 'domcontentloaded' });
    await page.waitForLoadState('networkidle', { timeout: 20_000 }).catch(() => {});
    const stickyHeader = await page.evaluate(() => {
      const ths = Array.from(document.querySelectorAll('th'));
      const actionsTh = ths.find((el) => /aksi|actions/i.test(el.textContent || ''));
      if (!actionsTh) return null;
      return getComputedStyle(actionsTh).position;
    });
    if (stickyHeader !== null) {
      expect(stickyHeader).toBe('sticky');
    }

    await page.goto('/admin/users', { waitUntil: 'domcontentloaded' });
    await page.waitForLoadState('networkidle', { timeout: 20_000 }).catch(() => {});
    const searchInput = page.locator("input[type='search'], input[placeholder*='Cari'], input[placeholder*='Search']").first();
    if (await searchInput.isVisible().catch(() => false)) {
      await searchInput.click();
      await searchInput.pressSequentially('pic', { delay: 60 });
      await expect(searchInput).toBeFocused();
      await expect(searchInput).toHaveValue('pic');
    }
  });

  test('Mobile (390x844) & Tablet (768x1024) modal scroll reachability and touch target audit', async ({ browser }) => {
    for (const vp of [
      { width: 390, height: 844 },
      { width: 768, height: 1024 },
    ]) {
      const ctx = await browser.newContext({ viewport: vp, hasTouch: true, isMobile: vp.width < 600 });
      try {
        const page = await ctx.newPage();
        await loginAsRole(page, 'USER');
        await page.goto('/user/bookings', { waitUntil: 'domcontentloaded' });
        await page.waitForLoadState('networkidle', { timeout: 15_000 }).catch(() => {});

        const newBtn = page
          .locator("button:has-text('Pesanan Baru'), button:has-text('Buat Pesanan'), button:has-text('New Booking'), button:has-text('Reservasi Baru'), button:has-text('New Reservation')")
          .first();
        await expect(newBtn).toBeVisible({ timeout: 15_000 });
        await newBtn.click();

        const submitBtn = page.locator("button[form='booking-form'], button[type='submit']").first();
        await submitBtn.scrollIntoViewIfNeeded();
        await expect(submitBtn).toBeVisible();
        const box = await submitBtn.boundingBox();
        expect(box, `BookingModal submit missing bounding box at ${vp.width}x${vp.height}`).not.toBeNull();
        expect(box!.height, `Submit touch target height at ${vp.width}x${vp.height}`).toBeGreaterThanOrEqual(36);
        expect(box!.y + box!.height, `Submit button clipped below viewport at ${vp.width}x${vp.height}`).toBeLessThanOrEqual(vp.height + 2);
      } finally {
        await ctx.close();
      }
    }
  });
});
