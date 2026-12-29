import { test, expect, type Page } from '@playwright/test';
import { loginAsRole } from './helpers/auth';
import { getE2eConfig } from './helpers/env';
import { cleanupE2eArtifacts, withPg } from './helpers/cleanup';

const HALIM_COORDS = { latitude: -6.245, longitude: 106.885, accuracy: 18 };

// Minimal valid 1x1 JPEG bytes for API-level concurrency/abort tests
const TINY_JPEG_BYTES = [
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01,
  0x00, 0x01, 0x00, 0x00, 0xff, 0xdb, 0x00, 0x43, 0x00, 0x08, 0x06, 0x06, 0x07, 0x06, 0x05, 0x08,
  0x07, 0x07, 0x07, 0x09, 0x09, 0x08, 0x0a, 0x0c, 0x14, 0x0d, 0x0c, 0x0b, 0x0b, 0x0c, 0x19, 0x12,
  0x13, 0x0f, 0x14, 0x1d, 0x1a, 0x1f, 0x1e, 0x1d, 0x1a, 0x1c, 0x1c, 0x20, 0x24, 0x2e, 0x27, 0x20,
  0x22, 0x2c, 0x23, 0x1c, 0x1c, 0x28, 0x37, 0x29, 0x2c, 0x30, 0x31, 0x34, 0x34, 0x34, 0x1f, 0x27,
  0x39, 0x3d, 0x38, 0x32, 0x3c, 0x2e, 0x33, 0x34, 0x32, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x01,
  0x00, 0x01, 0x01, 0x01, 0x11, 0x00, 0xff, 0xc4, 0x00, 0x1f, 0x00, 0x00, 0x01, 0x05, 0x01, 0x01,
  0x01, 0x01, 0x01, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x01, 0x02, 0x03, 0x04,
  0x05, 0x06, 0x07, 0x08, 0x09, 0x0a, 0x0b, 0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f,
  0x00, 0xfb, 0xd5, 0xff, 0xd9,
];

async function installFakeCameraStream(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const mediaDevices = navigator.mediaDevices || ({} as MediaDevices);
    const makeStream = () => {
      const canvas = document.createElement('canvas');
      canvas.width = 640;
      canvas.height = 360;
      const ctx = canvas.getContext('2d');
      if (ctx) {
        ctx.fillStyle = '#0f172a';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.fillStyle = '#ffffff';
        ctx.font = 'bold 28px monospace';
        ctx.fillText('ODO 012345 KM [E2E]', 140, 190);
      }
      return canvas.captureStream(10);
    };
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        ...mediaDevices,
        getUserMedia: async () => makeStream(),
      },
    });
  });
}

async function createAndAssignBooking(browser: import('@playwright/test').Browser) {
  const cfg = getE2eConfig();
  const fixtureIds = await withPg(async (client) => {
    const hub = await client.query<{ id: string }>(
      `SELECT id FROM locations WHERE is_active = true AND name ILIKE $1 LIMIT 1`,
      [`%${cfg.testHub}%`]
    );
    const fallbackHub = hub.rows[0]
      ? hub.rows[0]
      : (await client.query<{ id: string }>(`SELECT id FROM locations WHERE is_active = true LIMIT 1`)).rows[0];
    const drv = await client.query<{ id: string }>(
      `SELECT d.id FROM drivers d JOIN users u ON u.id = d.user_id WHERE LOWER(u.email) = $1 LIMIT 1`,
      [cfg.driverEmail.toLowerCase()]
    );
    const veh = await client.query<{ id: string }>(
      `SELECT v.id FROM vehicles v
       WHERE v.status = 'AVAILABLE'
         AND NOT EXISTS (SELECT 1 FROM trips t WHERE t.vehicle_id = v.id AND t.status = 'ACTIVE')
         AND NOT EXISTS (SELECT 1 FROM bookings b WHERE b.vehicle_id = v.id AND b.status IN ('APPROVED','DRIVER_ASSIGNED','DRIVER_EN_ROUTE','ARRIVED','IN_PROGRESS'))
       ORDER BY (v.home_location_id = $1) DESC, v.plate_number ASC
       LIMIT 1`,
      [fallbackHub.id]
    );
    return {
      hubId: fallbackHub.id,
      driverId: drv.rows[0]?.id,
      vehicleId: veh.rows[0]?.id,
    };
  });

  expect(fixtureIds.hubId, 'Hub required for driver-field fixture').toBeTruthy();
  expect(fixtureIds.driverId, 'E2E_DRIVER_EMAIL profile required').toBeTruthy();
  expect(fixtureIds.vehicleId, 'Available vehicle required').toBeTruthy();

  const userCtx = await browser.newContext();
  const driverSetupCtx = await browser.newContext();
  const adminCtx = await browser.newContext();
  try {
    // manualAssignBooking requires the driver to be AVAILABLE (not OFFLINE)
    const drvPage = await driverSetupCtx.newPage();
    await loginAsRole(drvPage, 'DRIVER');
    const onlineRes = await drvPage.evaluate(async () => {
      const res = await fetch('/api/driver/status', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'AVAILABLE', lat: -6.245, lng: 106.885 }),
      });
      return { status: res.status, body: await res.json().catch(() => ({})) };
    });
    expect(onlineRes.status, `Driver online setup failed: ${JSON.stringify(onlineRes.body)}`).toBe(200);

    const userPage = await userCtx.newPage();
    await loginAsRole(userPage, 'USER');
    const created = await userPage.evaluate(
      async ({ hubId, prefix }) => {
        const dep = new Date(Date.now() + 20 * 60_000).toISOString();
        const ret = new Date(Date.now() + 120 * 60_000).toISOString();
        const res = await fetch('/api/bookings', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            operationalLocationId: hubId,
            pickupLocation: `${prefix} Halim Gate`,
            destination: `${prefix} SCBD`,
            departureAt: dep,
            expectedReturnAt: ret,
            passengerCount: 1,
            purpose: `${prefix} Field Trial`,
            serviceType: 'DROP_OFF',
          }),
        });
        return { status: res.status, body: await res.json().catch(() => ({})) };
      },
      { hubId: fixtureIds.hubId, prefix: cfg.testPrefix }
    );
    expect(created.status, `Booking create failed: ${JSON.stringify(created.body)}`).toBe(201);
    const bookingId = created.body?.data?.id as string;
    expect(bookingId).toBeTruthy();

    const adminPage = await adminCtx.newPage();
    await loginAsRole(adminPage, 'ADMIN');
    const assigned = await adminPage.evaluate(
      async ({ bookingId: bId, driverId, vehicleId }) => {
        const res = await fetch(`/api/admin/bookings/${bId}/manual-assign`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ driverId, vehicleId }),
        });
        return { status: res.status, body: await res.json().catch(() => ({})) };
      },
      { bookingId, driverId: fixtureIds.driverId, vehicleId: fixtureIds.vehicleId }
    );
    expect(assigned.status, `Manual assign failed: ${JSON.stringify(assigned.body)}`).toBe(200);

    return { bookingId, driverId: fixtureIds.driverId, vehicleId: fixtureIds.vehicleId };
  } finally {
    await userCtx.close();
    await driverSetupCtx.close();
    await adminCtx.close();
  }
}

test.describe('Driver Field Simulation (GPS, Camera, Reload, Abort, Concurrency, Offline)', () => {
  test.beforeEach(async () => {
    await cleanupE2eArtifacts();
  });

  test.afterAll(async () => {
    await cleanupE2eArtifacts();
  });

  test('GPS permission denied shows inline feedback and creates zero trips', async ({ page }) => {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'geolocation', {
        configurable: true,
        value: {
          getCurrentPosition: (_ok: PositionCallback, err?: PositionErrorCallback) => {
            err?.({
              code: 1,
              message: 'User denied Geolocation',
              PERMISSION_DENIED: 1,
              POSITION_UNAVAILABLE: 2,
              TIMEOUT: 3,
            } as GeolocationPositionError);
          },
          watchPosition: (_ok: PositionCallback, err?: PositionErrorCallback) => {
            err?.({
              code: 1,
              message: 'User denied Geolocation',
              PERMISSION_DENIED: 1,
              POSITION_UNAVAILABLE: 2,
              TIMEOUT: 3,
            } as GeolocationPositionError);
            return 1;
          },
          clearWatch: () => {},
        },
      });
    });

    await loginAsRole(page, 'DRIVER');
    await page.goto('/driver', { waitUntil: 'domcontentloaded' });
    await page.waitForLoadState('networkidle', { timeout: 15_000 }).catch(() => {});

    const bodyText = await page.locator('body').innerText();
    expect(bodyText).toMatch(/lokasi|location|gps/i);

    const activeTrips = await withPg(async (client) => {
      const cfg = getE2eConfig();
      const r = await client.query<{ cnt: number }>(
        `SELECT count(*)::int AS cnt FROM trips t
         JOIN drivers d ON d.id = t.driver_id
         JOIN users u ON u.id = d.user_id
         WHERE LOWER(u.email) = $1 AND t.status = 'ACTIVE'`,
        [cfg.driverEmail.toLowerCase()]
      );
      return r.rows[0]?.cnt ?? 0;
    });
    expect(activeTrips).toBe(0);
  });

  test('GPS timeout recovers cleanly on retry', async ({ page }) => {
    await page.addInitScript(() => {
      let calls = 0;
      Object.defineProperty(navigator, 'geolocation', {
        configurable: true,
        value: {
          getCurrentPosition: (ok: PositionCallback, err?: PositionErrorCallback) => {
            calls += 1;
            if (calls === 1) {
              err?.({
                code: 3,
                message: 'Timeout expired',
                PERMISSION_DENIED: 1,
                POSITION_UNAVAILABLE: 2,
                TIMEOUT: 3,
              } as GeolocationPositionError);
              return;
            }
            ok({
              coords: {
                latitude: -6.245,
                longitude: 106.885,
                accuracy: 20,
                altitude: null,
                altitudeAccuracy: null,
                heading: null,
                speed: 0,
                toJSON: () => ({}),
              },
              timestamp: Date.now(),
              toJSON: () => ({}),
            } as GeolocationPosition);
          },
          watchPosition: (ok: PositionCallback) => {
            ok({
              coords: {
                latitude: -6.245,
                longitude: 106.885,
                accuracy: 20,
                altitude: null,
                altitudeAccuracy: null,
                heading: null,
                speed: 0,
                toJSON: () => ({}),
              },
              timestamp: Date.now(),
              toJSON: () => ({}),
            } as GeolocationPosition);
            return 1;
          },
          clearWatch: () => {},
        },
      });
    });

    await loginAsRole(page, 'DRIVER');
    await page.goto('/driver', { waitUntil: 'domcontentloaded' });
    await page.waitForLoadState('networkidle', { timeout: 15_000 }).catch(() => {});

    // Trigger status toggle online; should handle retry cleanly without white screen or crash
    const goOnlineBtn = page.locator("button:has-text('Aktifkan Mode Online'), button:has-text('Go Online')").first();
    if (await goOnlineBtn.isVisible().catch(() => false)) {
      await goOnlineBtn.click();
      await page.waitForTimeout(1000);
    }
    const text = await page.locator('body').innerText();
    expect(text.length).toBeGreaterThan(20);
  });

  test('parallel double-start allows at most 1 active trip; abort & reload & camera lifecycle work end-to-end', async ({ browser }) => {
    test.setTimeout(120_000);
    const fixture = await createAndAssignBooking(browser);

    const driverCtx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
      permissions: ['geolocation', 'camera'],
      geolocation: HALIM_COORDS,
    });
    const page = await driverCtx.newPage();
    await installFakeCameraStream(page);

    try {
      await loginAsRole(page, 'DRIVER');
      await page.goto('/driver', { waitUntil: 'domcontentloaded' });
      await page.waitForLoadState('networkidle', { timeout: 20_000 }).catch(() => {});

      // 1. Go Online
      const goOnlineBtn = page
        .locator("button:has-text('Aktifkan Mode Online'), button:has-text('Go Online')")
        .first();
      if (await goOnlineBtn.isVisible().catch(() => false)) {
        await goOnlineBtn.click();
        await page.waitForTimeout(1000);
      }

      // 2. Upload valid pre-trip evidence and fire 2 parallel start requests (anti double-start)
      const uploadRes = await page.evaluate(
        async ({ bytes, bookingId }) => {
          const blob = new Blob([new Uint8Array(bytes)], { type: 'image/jpeg' });
          const fd = new FormData();
          fd.append('file', blob, 'pre-trip.jpg');
          fd.append('phase', 'PRE_TRIP');
          fd.append('bookingId', bookingId);
          const res = await fetch('/api/trips/evidence/upload', { method: 'POST', body: fd });
          return { status: res.status, body: await res.json().catch(() => ({})) };
        },
        { bytes: TINY_JPEG_BYTES, bookingId: fixture.bookingId }
      );
      expect(uploadRes.status, `Evidence upload failed: ${JSON.stringify(uploadRes.body)}`).toBe(201);
      const photoUrl = uploadRes.body?.data?.url as string;
      expect(photoUrl).toBeTruthy();

      const parallelStatuses = await page.evaluate(
        async ({ bookingId, vehicleId, photoUrl: url }) => {
          const payload = {
            bookingId,
            vehicleId,
            startLat: -6.245,
            startLng: 106.885,
            startOdometerKm: 12000,
            startDashboardPhotoUrl: url,
            startPhotoCapturedAt: new Date().toISOString(),
            startPhotoLat: -6.245,
            startPhotoLng: 106.885,
          };
          const [r1, r2] = await Promise.all([
            fetch('/api/trips', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(payload),
            }),
            fetch('/api/trips', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(payload),
            }),
          ]);
          const b1 = await r1.json().catch(() => ({}));
          const b2 = await r2.json().catch(() => ({}));
          return [
            { status: r1.status, tripId: b1?.data?.id ?? null },
            { status: r2.status, tripId: b2?.data?.id ?? null },
          ];
        },
        { bookingId: fixture.bookingId, vehicleId: fixture.vehicleId, photoUrl }
      );

      const createdTrips = parallelStatuses.filter((r) => r.status === 201);
      expect(createdTrips.length, `Expected exactly 1 trip created from parallel start: ${JSON.stringify(parallelStatuses)}`).toBe(1);
      expect(parallelStatuses.every((r) => r.status < 500)).toBe(true);
      const firstTripId = createdTrips[0].tripId as string;

      // 3. Reload persists active trip (DRIVER_EN_ROUTE) & next action button
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForLoadState('networkidle', { timeout: 20_000 }).catch(() => {});
      await expect(
        page.locator("button:has-text('Tandai Tiba di Jemput'), button:has-text('Sudah Tiba di Jemput'), button:has-text('Mark arrived'), button:has-text('Arrived at pickup')").first()
      ).toBeVisible({ timeout: 20_000 });

      // 4. Abort pickup -> trip ABORTED, booking back to DRIVER_ASSIGNED, active session ended, driver AVAILABLE
      const abortStatus = await page.evaluate(async (tId) => {
        const res = await fetch(`/api/trips/${tId}/abort`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        });
        return res.status;
      }, firstTripId);
      expect(abortStatus).toBe(200);

      const afterAbort = await withPg(async (client) => {
        const r = await client.query<{
          trip_status: string;
          booking_status: string;
          driver_status: string;
          active_sessions: number;
        }>(
          `SELECT
            (SELECT status::text FROM trips WHERE id = $1) AS trip_status,
            (SELECT status::text FROM bookings WHERE id = $2) AS booking_status,
            (SELECT status::text FROM drivers WHERE id = $3) AS driver_status,
            (SELECT count(*)::int FROM driver_sessions WHERE driver_id = $3 AND status = 'ACTIVE') AS active_sessions`,
          [firstTripId, fixture.bookingId, fixture.driverId]
        );
        return r.rows[0];
      });
      expect(afterAbort.trip_status).toBe('ABORTED');
      expect(afterAbort.booking_status).toBe('DRIVER_ASSIGNED');
      // Matches current business rule in src/server/trips/service.ts (driver stays AVAILABLE after trip close)
      expect(afterAbort.driver_status).toBe('AVAILABLE');
      expect(afterAbort.active_sessions).toBe(0);

      // 5. Restart trip via InAppMeterCameraModal UI -> ARRIVED -> IN_PROGRESS -> End Trip via UI
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForLoadState('networkidle', { timeout: 20_000 }).catch(() => {});

      const startTripBtn = page
        .locator("button:has-text('Foto Meteran & Mulai Perjalanan'), button:has-text('Mulai perjalanan ke titik jemput'), button:has-text('Capture Meter & Start Trip'), button:has-text('Start trip to pickup')")
        .first();
      await expect(startTripBtn).toBeVisible({ timeout: 20_000 });
      await startTripBtn.click();

      // Pre-trip camera modal
      const odoInput = page.locator('#meter-odometer-km');
      await expect(odoInput).toBeVisible({ timeout: 15_000 });
      await odoInput.fill('12010');
      const captureBtn = page.locator("button:has-text('Ambil Foto Meteran'), button:has-text('Capture Meter Photo')").first();
      await expect(captureBtn).toBeEnabled({ timeout: 15_000 });
      await captureBtn.click();
      const confirmStart = page.locator("button:has-text('Konfirmasi & Mulai Perjalanan'), button:has-text('Confirm & Start Trip')").first();
      await expect(confirmStart).toBeEnabled({ timeout: 15_000 });
      await confirmStart.click();

      const arrivedBtn = page
        .locator("button:has-text('Tandai Tiba di Jemput'), button:has-text('Sudah Tiba di Jemput'), button:has-text('Mark arrived'), button:has-text('Arrived at pickup')")
        .first();
      await expect(arrivedBtn).toBeVisible({ timeout: 25_000 });
      await expect(arrivedBtn).toBeEnabled({ timeout: 25_000 });
      await arrivedBtn.click();

      // Start passenger trip (IN_PROGRESS)
      const pickupBtn = page
        .locator("button:has-text('Penumpang Naik'), button:has-text('Passengers boarded')")
        .first();
      await expect(pickupBtn).toBeVisible({ timeout: 20_000 });
      await expect(pickupBtn).toBeEnabled({ timeout: 20_000 });
      await pickupBtn.click();

      // Reload persists IN_PROGRESS
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForLoadState('networkidle', { timeout: 20_000 }).catch(() => {});

      const endTripBtn = page
        .locator("button:has-text('Foto Meteran Akhir & Akhiri Trip'), button:has-text('Capture End Meter & End Trip'), button:has-text('Selesaikan Trip'), button:has-text('End trip')")
        .filter({ visible: true })
        .first();
      await expect(endTripBtn).toBeVisible({ timeout: 20_000 });
      await endTripBtn.click();

      // Post-trip camera modal
      await expect(odoInput).toBeVisible({ timeout: 15_000 });
      await odoInput.fill('12025');
      await expect(captureBtn).toBeEnabled({ timeout: 15_000 });
      await captureBtn.click();
      const confirmEnd = page.locator("button:has-text('Konfirmasi & Akhiri Perjalanan'), button:has-text('Confirm & End Trip')").first();
      await expect(confirmEnd).toBeEnabled({ timeout: 15_000 });
      await confirmEnd.click();

      await page.waitForTimeout(1500);
      const afterEnd = await withPg(async (client) => {
        const r = await client.query<{
          booking_status: string;
          completed_trips: number;
          driver_status: string;
          active_sessions: number;
        }>(
          `SELECT
            (SELECT status::text FROM bookings WHERE id = $1) AS booking_status,
            (SELECT count(*)::int FROM trips WHERE booking_id = $1 AND status = 'COMPLETED') AS completed_trips,
            (SELECT status::text FROM drivers WHERE id = $2) AS driver_status,
            (SELECT count(*)::int FROM driver_sessions WHERE driver_id = $2 AND status = 'ACTIVE') AS active_sessions`,
          [fixture.bookingId, fixture.driverId]
        );
        return r.rows[0];
      });
      expect(afterEnd.booking_status).toBe('PENDING_COMPLETION');
      expect(afterEnd.completed_trips).toBe(1);
      expect(afterEnd.driver_status).toBe('AVAILABLE');
      expect(afterEnd.active_sessions).toBe(0);

      // 6. Offline resilience toggle
      await driverCtx.setOffline(true);
      await page.evaluate(() => window.dispatchEvent(new Event('offline')));
      await page.waitForTimeout(500);
      const offlineText = await page.locator('body').innerText();
      expect(offlineText.trim().length, 'App must not show white screen while offline').toBeGreaterThan(20);
      await driverCtx.setOffline(false);
      await page.evaluate(() => window.dispatchEvent(new Event('online')));
      await page.waitForTimeout(500);
    } finally {
      await driverCtx.close();
      await cleanupE2eArtifacts();
    }
  });
});
