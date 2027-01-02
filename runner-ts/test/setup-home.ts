import { existsSync, mkdtempSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { inject } from "vitest";

// env/paths captures HOME at import time. Give each test file and its children
// a fresh home under the run's temporary directory before importing the runner.
process.env.HOME = mkdtempSync(join(inject("dist" as never) as string, "home-"));
// This selects remote state sync. Only the cutover fixtures opt in explicitly.
delete process.env.AGENTIX_STATE;

// Never probe or start a developer's real CLI from a fixture. Keep Node available
// even when it shares an npm prefix with one of the coding engines.
const bin = mkdtempSync(join(process.env.HOME, "tools-"));
symlinkSync(process.execPath, join(bin, "node"));
process.env.PATH = [bin, ...(process.env.PATH || "").split(":").filter(dir =>
  dir && !["agy", "claude", "codex"].some(name => existsSync(join(dir, name))))].join(":");
