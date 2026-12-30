// Bundles the runner and the engine host into standalone Node 22 ES modules in dist/.
import { build } from "esbuild";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const banner = "#!/usr/bin/env node\nimport{createRequire as __cr}from'node:module';const require=__cr(import.meta.url);";
await build({
  entryPoints: { local: join(root, "src/local.ts"), runner: join(root, "src/main.ts"), agyhost: join(root, "src/host-main.ts") },
  outdir: join(process.argv[2] || join(root, "dist")),
  outExtension: { ".js": ".mjs" },
  bundle: true, platform: "node", target: "node22", format: "esm",
  banner: { js: banner }, logLevel: "warning", sourcemap: "linked",
});
