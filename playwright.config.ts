import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "tests\\browser",
  timeout: 360_000,
  workers: 1,
  reporter: "list",
  use: {
    baseURL: "http://127.0.0.1:4174",
    browserName: "chromium",
    channel: process.env.CERBERUS_BROWSER_CHANNEL ?? "msedge",
    trace: "retain-on-failure",
  },
  webServer: {
    command: "npm run dashboard",
    url: "http://127.0.0.1:4174/healthz",
    env: { CERBERUS_DASHBOARD_PORT: "4174" },
    reuseExistingServer: false,
    timeout: 60_000,
  },
});
