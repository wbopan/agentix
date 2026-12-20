// Builds dist bundles once into a temp folder for tests that run real processes.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export default function setup({ provide }: { provide: (k: string, v: string) => void }) {
  const out = mkdtempSync(join(tmpdir(), "runner-dist-"));
  execFileSync(process.execPath, [join(__dirname, "..", "scripts", "build.mjs"), out], { stdio: "inherit" });
  provide("dist", out);
  return () => rmSync(out, { recursive: true, force: true });
}
