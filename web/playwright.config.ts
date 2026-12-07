import { defineConfig, devices } from "@playwright/test";

/**
 * End-to-end tests: the built web app (next start) in front of the gateway on in-memory stores
 * with the mock provider (npm run dev:memory in the repo root), signing in against the Firebase
 * Auth Emulator. Nothing here talks to real Firebase or a real LLM provider.
 */
const CI = Boolean(process.env.CI);
export const WEB = "http://localhost:3000";
export const GATEWAY = "http://127.0.0.1:8787";
export const EMULATOR = "127.0.0.1:9099";

export default defineConfig({
  testDir: "e2e",
  fullyParallel: true,
  forbidOnly: CI,
  retries: CI ? 1 : 0,
  workers: CI ? 2 : 4,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: CI ? [["list"], ["html", { open: "never" }]] : "list",
  use: { baseURL: WEB, trace: "retain-on-failure", screenshot: "only-on-failure" },
  projects: [
    { name: "e2e", testIgnore: /screenshots\.spec\.ts/, use: { ...devices["Desktop Chrome"] } },
    { name: "screenshots", testMatch: /screenshots\.spec\.ts/, use: { ...devices["Desktop Chrome"] } },
  ],
  webServer: [
    {
      command: "npx firebase emulators:start --only auth --project demo-tokenguard",
      cwd: "..",
      url: `http://${EMULATOR}/`,
      reuseExistingServer: !CI,
      timeout: 120_000,
    },
    {
      command: "npm run dev:memory",
      cwd: "..",
      url: `${GATEWAY}/health`,
      reuseExistingServer: !CI,
      env: { WEB_ORIGINS: WEB, FIREBASE_AUTH_EMULATOR_HOST: EMULATOR, PORT: "8787" },
      timeout: 60_000,
    },
    {
      // Always build: NEXT_PUBLIC_* values are compiled in, and the emulator host must be one of them.
      command: "npm run build && npm start",
      url: WEB,
      reuseExistingServer: !CI,
      env: { GATEWAY_URL: GATEWAY, NEXT_PUBLIC_FIREBASE_AUTH_EMULATOR_HOST: EMULATOR, NEXT_PUBLIC_FIREBASE_PROJECT_ID: "demo-tokenguard", PORT: "3000", HOSTNAME: "0.0.0.0" },
      timeout: 300_000,
    },
  ],
});
