import { defineConfig } from '@playwright/test';

// The demo GUI (dev/demo-admin.mjs, started by e2e/hc.sh start <port>) on the VPS loopback.
const baseURL = process.env.TB_E2E_URL ?? 'http://127.0.0.1:7499';

export default defineConfig({
  testDir: './tests',
  outputDir: './out/test-results',
  globalTeardown: './teardown.ts',
  fullyParallel: true,
  workers: Number(process.env.TB_E2E_WORKERS ?? 2),
  retries: 0,
  forbidOnly: true,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: [
    ['list'],
    ['html', { outputFolder: 'out/html', open: 'never' }],
    ['json', { outputFile: 'out/results.json' }],
  ],
  use: {
    baseURL,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    // Deterministic rendering: no motion, one time zone and locale, dark unless a test asks for ?theme=light.
    reducedMotion: 'reduce',
    timezoneId: 'UTC',
    locale: 'en-US',
    colorScheme: 'dark',
    actionTimeout: 10_000,
    navigationTimeout: 20_000,
  },
  projects: [
    { name: 'desktop', use: { browserName: 'chromium', viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 } },
    { name: 'phone', use: { browserName: 'chromium', viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true } },
  ],
});
