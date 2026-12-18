import { defineConfig, devices } from '@playwright/test';

// End-to-end browser tests against the production build (dist/) served by the
// real API on the throwaway test database. Uses the Chrome and Edge already
// installed on this machine (no browser downloads).
export default defineConfig({
  testDir: 'tests/e2e',
  timeout: 45_000,
  expect: { timeout: 8_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [['list'], ['json', { outputFile: 'tests/.tmp-data/playwright-results.json' }]],
  use: {
    baseURL: 'http://localhost:4100',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  outputDir: 'tests/.tmp-data/playwright',
  webServer: {
    command: 'node tests/support/serve.mjs',
    url: 'http://localhost:4100/api/health',
    reuseExistingServer: true,
    timeout: 60_000,
  },
  projects: [
    { name: 'chrome-desktop', use: { ...devices['Desktop Chrome'], channel: 'chrome' } },
    { name: 'edge-desktop', use: { ...devices['Desktop Edge'], channel: 'msedge' }, grep: /@compat/ },
    { name: 'chrome-mobile', use: { ...devices['Pixel 7'], channel: 'chrome' }, grep: /@responsive|@compat/ },
    { name: 'chrome-tablet', use: { ...devices['Galaxy Tab S4'], channel: 'chrome' }, grep: /@responsive/ },
  ],
});
