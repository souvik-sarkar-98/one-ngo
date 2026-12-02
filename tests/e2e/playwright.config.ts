import { defineConfig, devices } from '@playwright/test';

const app = process.env.APP_BASE_URL ?? 'http://localhost:4200';
// E2E_NO_ARTIFACTS=1 (the deploy repository's public runs) keeps traces and screenshots off.
const artifacts = !process.env.E2E_NO_ARTIFACTS;

export default defineConfig({
  testDir: './specs',
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  workers: 1,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : 'list',
  use: {
    baseURL: app,
    // Headed by default so the run can be watched. CI, or E2E_HEADLESS=1, runs without a window.
    headless: !(process.env.CI || process.env.E2E_HEADLESS),
    trace: artifacts ? 'on-first-retry' : 'off',
    screenshot: artifacts ? 'only-on-failure' : 'off',
    video: 'off',
    ...devices['Desktop Chrome'],
  },
  projects: [{ name: 'chromium', use: { browserName: 'chromium', channel: 'chrome' } }],
});
