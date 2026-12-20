import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { inject } from "vitest";

// env/paths captures HOME at import time. Give each test file and its children
// a fresh home under the run's temporary directory before importing the runner.
process.env.HOME = mkdtempSync(join(inject("dist" as never) as string, "home-"));
// This selects remote state sync. Only the cutover fixtures opt in explicitly.
delete process.env.AGENTIX_STATE;
