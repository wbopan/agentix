// Builds dist bundles once into a temp folder for tests that run real processes.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildSync } from "esbuild";

export default function setup({ provide }: { provide: (k: string, v: string) => void }) {
  const root = mkdtempSync(join(tmpdir(), "runner-dist-"));
  const out = join(root, "runner-ts/dist");
  buildSync({ entryPoints: [join(__dirname, "../../hub/src/node.ts")], platform: "node", bundle: true,
    outfile: join(root, "hub/dist/hub-node.cjs") });
  execFileSync(process.execPath, [join(__dirname, "..", "scripts", "build.mjs"), out], { stdio: "inherit" });
  provide("dist", out);
  return () => rmSync(root, { recursive: true, force: true });
}
