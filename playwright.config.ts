import { defineConfig, devices } from '@playwright/test';
import { isLocalTarget, loadE2eEnv } from './e2e/helpers/env';

loadE2eEnv();

const baseURL = (process.env.PLAYWRIGHT_BASE_URL || 'http://127.0.0.1:3000').replace(/\/+$/, '');
const parsedUrl = new URL(baseURL);
const local = isLocalTarget(baseURL);
const port = parsedUrl.port || '3000';
const host = parsedUrl.hostname || '127.0.0.1';

export default defineConfig({
  testDir: './e2e',
  fullyParallel: false,
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  timeout: 60_000,
  expect: {
    timeout: 15_000,
  },
  reporter: [
    ['list'],
    ['html', { open: 'never', outputFolder: 'playwright-report' }],
  ],
  use: {
    baseURL,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    video: 'off',
    actionTimeout: 15_000,
    navigationTimeout: 30_000,
  },
  projects: [
    {
      name: 'desktop-chrome',
      use: {
        ...devices['Desktop Chrome'],
        viewport: { width: 1440, height: 900 },
      },
    },
    {
      name: 'mobile-chrome',
      use: {
        ...devices['Pixel 7'],
        viewport: { width: 390, height: 844 },
        hasTouch: true,
        isMobile: true,
      },
    },
  ],
  ...(local
    ? {
        webServer: {
          command: `npm run start -- -H ${host} -p ${port}`,
          url: `${baseURL}/login`,
          reuseExistingServer: true,
          timeout: 120_000,
          env: {
            AUTH_URL: baseURL,
            NEXTAUTH_URL: baseURL,
            NEXT_PUBLIC_APP_URL: baseURL,
            AUTH_TRUST_HOST: 'true',
          },
        },
      }
    : {}),
});
