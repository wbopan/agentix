import { defineConfig } from "@playwright/test";

const PORT = Number(process.env.WEB_PORT || 4173);

// Every spec drives app/Swarm/Web the way the app does: it loads a page, stands in for the native side
// through `SwarmChat.receive` / `Page.*`, and reads what the page posts back (`__swarmSent`).
export default defineConfig({
  testDir: "tests",
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  timeout: 180_000,
  expect: { timeout: 5_000 },
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : [["list"]],
  use: {
    baseURL: `http://127.0.0.1:${PORT}`,
    trace: "retain-on-failure",
  },
  webServer: {
    // WEB_ROOT serves another copy of the pages (a build under test elsewhere).
    command: `node tests/serve.mjs ${PORT} ${process.env.WEB_ROOT || ""}`,
    url: `http://127.0.0.1:${PORT}/index.html`,
    reuseExistingServer: !process.env.CI,
    stdout: "ignore",
  },
});
