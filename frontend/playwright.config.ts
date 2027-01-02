import os from "node:os";
import { defineConfig } from "@playwright/test";

const PORT = Number(process.env.WEB_PORT || 4173);
// Local worktrees can run browser suites concurrently on the same Hub machine.
const workerCap = process.env.CI ? 4 : 2;
const DEFAULT_WORKERS = Number(process.env.PW_WORKERS) || Math.min(workerCap, Math.max(1, Math.floor(os.cpus().length / 2)));

// Every spec drives app/Swarm/Web the way the app does: it loads a page, stands in for the native side
// through `SwarmChat.receive` / `Page.*`, and reads what the page posts back (`__swarmSent`).
export default defineConfig({
  testDir: "tests",
  fullyParallel: true,
  workers: DEFAULT_WORKERS,
  forbidOnly: !!process.env.CI,
  timeout: 180_000,
  expect: { timeout: 5_000 },
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : [["list"]],
  use: {
    baseURL: `http://127.0.0.1:${PORT}`,
    trace: "retain-on-failure",
  },
  // Playwright starts servers in order. Queue before checking the port, so a
  // waiting worktree cannot reuse another checkout's server by mistake.
  webServer: [
    ...(process.env.CI ? [] : [{
      command: "perl scripts/browser-lock.pl",
      wait: { stdout: /lock acquired/ },
      timeout: 30 * 60_000,
    }]),
    {
      // WEB_ROOT serves another copy of the pages (a build under test elsewhere).
      command: `node tests/serve.mjs ${PORT} ${process.env.WEB_ROOT || ""}`,
      url: `http://127.0.0.1:${PORT}/index.html`,
      reuseExistingServer: !process.env.CI,
      stdout: "ignore",
    },
  ],
});
