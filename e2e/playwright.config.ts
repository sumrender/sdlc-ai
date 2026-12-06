import { defineConfig, devices } from "@playwright/test";
import { resolveE2eEnv } from "./env";

const { startServer, baseURL, apiURL, apiPort, webPort, e2eDatabaseUrl, e2eArtifactsDir } = resolveE2eEnv();

function cleanProcessEnv(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) {
      out[key] = value;
    }
  }
  return out;
}

const serverBaseEnv = cleanProcessEnv();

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
            command: "pnpm --filter @sdlc-ai/api db:prepare-e2e && pnpm --filter @sdlc-ai/api dev",
            url: `${apiURL.replace(/\/+$/, "")}/health`,
            reuseExistingServer: false,
            timeout: 60_000,
            env: {
              ...serverBaseEnv,
              DATABASE_URL: e2eDatabaseUrl,
              ARTIFACTS_DIR: e2eArtifactsDir,
              SDLC_FAKES: "true",
              SDLC_RESUME_ON_START: "false",
              PORT: apiPort,
              CONTROL_PLANE_URL: baseURL,
              AUTH_MODE: "dev",
              ALLOW_PLATFORM_LLM_FALLBACK: "true",
              MODEL_DEVELOPER: "opencode/deepseek-v4.1-flash-free",
              MODEL_FAST: "opencode/deepseek-v4.1-flash-free",
              GITHUB_APP_ID: "",
              GITHUB_APP_SLUG: "",
              GITHUB_APP_PRIVATE_KEY: "",
              GITHUB_APP_WEBHOOK_SECRET: "",
            },
          },
          {
            command: `pnpm --filter @sdlc-ai/web exec vite dev --port ${webPort} --strictPort`,
            url: baseURL,
            reuseExistingServer: false,
            timeout: 60_000,
            env: {
              ...serverBaseEnv,
              VITE_BE_ORIGIN: "/api",
              VITE_API_PROXY_TARGET: apiURL,
            },
          },
        ],
      }
    : {}),
});
