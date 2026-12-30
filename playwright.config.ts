import { defineConfig } from "@playwright/test";
import os from "node:os";
import path from "node:path";

const port = Number(process.env.E2E_PORT ?? 8090);
const dataDir = process.env.E2E_DATA_DIR ?? path.join(os.tmpdir(), `craftpanel-e2e-${Date.now()}`);

// End-to-end tests run against the production build with a throwaway data
// directory. They download real server software and start a real server.
export default defineConfig({
  testDir: "tests/e2e",
  // The applications need a Docker Engine: E2E_APPLICATIONS=1 with CRAFTPANEL_DOCKER_SOCKET (and _CLI) runs only those.
  ...(process.env.E2E_APPLICATIONS ? {
    testDir: "tests/e2e-applications",
    projects: [{ name: "setup", testMatch: "setup.ts" }, { name: "applications", testMatch: "*.spec.ts", dependencies: ["setup"] }],
  } : {}),
  // A connected platform, played by a mock that is checked against its contract: needs no Docker, only the network.
  ...(process.env.E2E_PLATFORMS ? { testDir: "tests/e2e-platforms" } : {}),
  // Every page on phones, with a real server and the platform mock. E2E_BROWSER=webkit checks what iPhones use.
  ...(process.env.E2E_MOBILE ? { testDir: "tests/e2e-mobile" } : {}),
  outputDir: process.env.E2E_MOBILE ? `test-results/playwright-mobile-${process.env.E2E_BROWSER ?? "chromium"}` : process.env.E2E_PLATFORMS ? "test-results/playwright-platforms" : process.env.E2E_APPLICATIONS ? "test-results/playwright-applications" : "test-results/playwright",
  timeout: 15 * 60 * 1000,
  expect: { timeout: 15_000 },
  fullyParallel: !!process.env.E2E_APPLICATIONS,
  workers: process.env.E2E_APPLICATIONS ? 3 : 1,
  reporter: [["list"]],
  use: { browserName: process.env.E2E_BROWSER === "webkit" ? "webkit" : "chromium", baseURL: `http://127.0.0.1:${port}`, viewport: { width: 1440, height: 900 }, trace: "retain-on-failure" },
  webServer: [{
    command: "node apps/api/dist/runtime.js",
    wait: { stdout: /runtime protocol 1 ready/ },
    reuseExistingServer: false,
    timeout: 60_000,
    env: { CRAFTPANEL_DATA_DIR: dataDir },
  }, {
    command: "node apps/api/dist/index.js",
    url: `http://127.0.0.1:${port}/api/ready`,
    reuseExistingServer: !!process.env.E2E_REUSE,
    timeout: 60_000,
    env: {
      CRAFTPANEL_PORT: String(port),
      CRAFTPANEL_DATA_DIR: dataDir,
    },
  }],
});
