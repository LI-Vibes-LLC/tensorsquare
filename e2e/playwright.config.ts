import { defineConfig } from '@playwright/test';

// The demo (dev/demo-hc.mjs, started by e2e/hc.sh start <port>) on the VPS loopback.
const baseURL = process.env.TS_E2E_URL ?? 'http://127.0.0.1:7610';
// Two passes (e2e/hc-verify.sh): "main", every test that leaves the demo as it is (screenshots, interaction evidence, axe,
// layout, task checks), in parallel; then "flows", the flow walkthroughs, which change the demo, one at a time, desktop
// first. Each pass writes its own report files; the per-test parts (out/parts) and the summary cover both.
const flows = process.env.TS_E2E_PHASE === 'flows';
const desktop = { browserName: 'chromium' as const, viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 };
const phone = { browserName: 'chromium' as const, viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true };

export default defineConfig({
  testDir: './tests',
  outputDir: flows ? './out/test-results-flows' : './out/test-results',
  globalTeardown: './teardown.ts',
  fullyParallel: !flows,
  workers: flows ? 1 : Number(process.env.TS_E2E_WORKERS ?? 2),
  retries: 0,
  forbidOnly: true,
  timeout: flows ? 180_000 : 60_000,
  expect: { timeout: 10_000 },
  reporter: [
    ['list'],
    ['html', { outputFolder: flows ? 'out/html-flows' : 'out/html', open: 'never' }],
    ['json', { outputFile: flows ? 'out/results-flows.json' : 'out/results.json' }],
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
    { name: 'desktop', testIgnore: /flows\.spec\.ts/, use: desktop },
    { name: 'phone', testIgnore: /flows\.spec\.ts/, use: phone },
    { name: 'flows-desktop', testMatch: /flows\.spec\.ts/, use: desktop },
    { name: 'flows-phone', testMatch: /flows\.spec\.ts/, use: phone },
  ],
});
