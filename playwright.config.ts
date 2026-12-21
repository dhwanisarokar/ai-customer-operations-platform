import { defineConfig } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { parse } from "dotenv";

// Only the local, non-Resend sandbox is allowed. Recheck before starting Next.
if (process.env.SANDBOX_MODE || process.env.DOTENV_CONFIG_PATH !== ".env.sandbox") {
  throw new Error("Use bash scripts/sandbox-run.sh npm run test:browser");
}
execFileSync(process.execPath, ["scripts/sandbox-preflight.mjs"], { stdio: "pipe" });
const local = parse(readFileSync(".env"));
const secret = local.CLERK_SECRET_KEY;
const publishable = local.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY;
if (!secret?.startsWith("sk_test_") || !publishable?.startsWith("pk_test_")) {
  throw new Error("Clerk development keys are required in .env");
}
const baseURL = "http://localhost:3187";

export default defineConfig({
  testDir: "./tests/e2e",
  workers: 1,
  retries: 0,
  timeout: 180000,
  expect: { timeout: 30000 },
  outputDir: ".next/browser-results",
  reporter: "list",
  use: {
    baseURL,
    channel: process.env.BROWSER_CHANNEL,
    trace: "off",
    screenshot: "off",
    video: "off",
  },
  webServer: {
    command: "node node_modules/next/dist/bin/next dev --hostname localhost --port 3187",
    url: baseURL,
    reuseExistingServer: false,
    timeout: 180000,
    env: {
      NODE_ENV: "development",
      NEXT_TELEMETRY_DISABLED: "1",
      CLERK_TELEMETRY_DISABLED: "1",
      CLERK_SECRET_KEY: secret,
      NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: publishable,
      GEMINI_API_KEY: "",
      EMAIL_PROVIDER: "",
      EMAIL_PROVIDER_API_KEY: "",
      EMAIL_PLATFORM_DOMAIN: "",
      EMAIL_WEBHOOK_SECRET: "",
    },
  },
});
