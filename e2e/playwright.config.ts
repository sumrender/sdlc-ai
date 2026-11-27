import { defineConfig, devices } from "@playwright/test";

const baseURL = process.env.E2E_BASE_URL ?? "http://127.0.0.1:3000";
const apiURL = process.env.E2E_API_URL ?? "http://127.0.0.1:4000";
const startServer = process.env.E2E_START_SERVER === "true";

const apiPort = new URL(apiURL).port || "4000";
const webPort = new URL(baseURL).port || "3000";
const webDevCommand =
  webPort === "3000"
    ? `VITE_BE_ORIGIN=${apiURL} pnpm --filter @sdlc-ai/web dev`
    : `VITE_BE_ORIGIN=${apiURL} pnpm --filter @sdlc-ai/web exec vite dev --port ${webPort}`;

export default defineConfig({
  testDir: "./tests",
  outputDir: "./test-results",
  fullyParallel: false,
  forbidOnly: Boolean(process.env.CI),
  retries: 0,
  workers: 1,
  timeout: 60_000,
  expect: {
    timeout: 15_000,
  },
  reporter: [["list"], ["html", { outputFolder: "playwright-report", open: "never" }]],
  use: {
    baseURL,
    viewport: { width: 1440, height: 900 },
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"] },
    },
  ],
  ...(startServer
    ? {
        webServer: [
          {
            command: `SDLC_FAKES=true SDLC_RESUME_ON_START=false PORT=${apiPort} CONTROL_PLANE_URL=${baseURL} pnpm --filter @sdlc-ai/api dev`,
            url: `${apiURL.replace(/\/+$/, "")}/health`,
            reuseExistingServer: !process.env.CI,
            timeout: 60_000,
          },
          {
            command: webDevCommand,
            url: baseURL,
            reuseExistingServer: !process.env.CI,
            timeout: 60_000,
          },
        ],
      }
    : {}),
});
