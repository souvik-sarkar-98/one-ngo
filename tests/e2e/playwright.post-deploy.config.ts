import { defineConfig, devices } from '@playwright/test';

const app = process.env.APP_BASE_URL;
if (!app) throw new Error('Set APP_BASE_URL to the deployed app address.');
// E2E_NO_ARTIFACTS=1 (the deploy repository's public runs) keeps traces and screenshots off.
const artifacts = !process.env.E2E_NO_ARTIFACTS;

/**
 * Browser checks against a deployed environment. Run with:
 *   npx playwright test --config=playwright.post-deploy.config.ts
 * The suite in ./specs signs in and writes records, so it is not this config.
 */
export default defineConfig({
  testDir: './post-deploy',
  fullyParallel: false,
  forbidOnly: true,
  retries: 1,
  workers: 1,
  timeout: 60_000,
  expect: { timeout: 15_000 },
  reporter: [['list'], ['html', { open: 'never' }]],
  use: {
    baseURL: app,
    headless: true,
    trace: artifacts ? 'on-first-retry' : 'off',
    screenshot: artifacts ? 'only-on-failure' : 'off',
    video: 'off',
    viewport: { width: 1280, height: 900 },
    ...devices['Desktop Chrome'],
  },
  projects: [{ name: 'chromium', use: { browserName: 'chromium' } }],
});
