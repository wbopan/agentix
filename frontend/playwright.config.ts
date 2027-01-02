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
  webServer: process.env.CI ? {
    command: `node tests/serve.mjs ${PORT}`,
    url: `http://127.0.0.1:${PORT}/index.html`,
  } : {
    // Only accept readiness from our own server, never another checkout on this port.
    command: `perl scripts/browser-lock.pl ${PORT}`,
    wait: { stdout: /^serving /m },
    timeout: 30 * 60_000,
  },
});
