import { defineConfig, devices } from '@playwright/test';

// Runs against BASE_URL when set (e.g. a running container), otherwise builds and starts the app locally.
const port = 8090;
const baseURL = process.env.BASE_URL ?? `http://127.0.0.1:${port}`;

export default defineConfig({
  testDir: 'e2e',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: process.env.CI ? 'line' : 'list',
  use: {
    ...devices['Desktop Chrome'],
    baseURL,
    viewport: { width: 1280, height: 720 },
    trace: 'retain-on-failure',
  },
  webServer: process.env.BASE_URL
    ? undefined
    : {
        command: `npm run build && node server/index.ts`,
        env: { PORT: String(port), HOST: '127.0.0.1', RESET_ENABLED: '1' },
        url: `${baseURL}/healthz`,
        reuseExistingServer: false,
        timeout: 60_000,
      },
});
