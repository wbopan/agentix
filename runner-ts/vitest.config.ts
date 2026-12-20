import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    testTimeout: 30_000,
    pool: "forks",
    globalSetup: ["test/setup-build.ts"],
    setupFiles: ["test/setup-home.ts"],
  },
});
