import { defineConfig, devices } from "@playwright/test";
import { TEST_TIME_ZONE } from "@realentity/storm-testing";
import { join } from "node:path";
import { partFiles } from "./src/parts";
import { STORAGE_STATE, WEB_PORT, WEB_URL, API_PORT } from "./src/stack";

/**
 * M79-T5: one part of the tests (CI runs three side by side, each with its own stack): E2E_SHARD=1/3. The parts are of
 * about the same time, by tests/timings.json (src/parts.ts); every file when it isn't set.
 */
function testMatch(): string[] | undefined {
  const match = /^(\d+)\/(\d+)$/.exec(process.env.E2E_SHARD ?? "");
  if (!match) return undefined;
  return partFiles(join(__dirname, "tests"), Number(match[1]), Number(match[2])).map((file) => `**/${file}`);
}

/** M79-T5: in CI, each test file's time too (uploaded with the run), for `pnpm timings` to keep the parts even. */
const TIMINGS_REPORT = "playwright-timings/report.json";
const PART = testMatch();

/**
 * Browser tests against the composed stack (docs/design.md test strategy: PRs to main). Global setup starts PostgreSQL, the
 * api and the worker; the web app runs on Vite's dev server, proxying /api (and the events socket) to that api.
 * One worker: the tests share one database and the kill switch is global.
 */
export default defineConfig({
  testDir: "./tests",
  fullyParallel: false,
  workers: 1,
  ...(PART ? { testMatch: PART } : {}),
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  timeout: 60_000,
  expect: { timeout: 15_000 },
  reporter: process.env.CI ? [["github"], ["html", { open: "never" }], ["json", { outputFile: TIMINGS_REPORT }]] : [["list"]],
  globalSetup: "./src/global-setup.ts",
  use: {
    baseURL: WEB_URL,
    storageState: STORAGE_STATE,
    trace: "retain-on-failure",
    ...devices["Desktop Chrome"],
    // The browser's zone is a new schedule's default tz; the api and the worker run in the same one (src/stack.ts)
    timezoneId: TEST_TIME_ZONE,
  },
  webServer: {
    command: `pnpm --filter @realentity/storm-web exec vite --port ${WEB_PORT} --strictPort`,
    url: WEB_URL,
    env: { API_HOST: "127.0.0.1", API_PORT: String(API_PORT) },
    reuseExistingServer: false,
    timeout: 60_000,
  },
});
