// Builds the pages' scripts from src/ into the folders the app and the hub serve as they are:
// app/Swarm/Web (the app's WKWebView pages, also served under /app/ by the hub) and web/ (the
// browser shell). The output is committed, so Xcode and `hub` need no Node step.
//
//   node build.mjs            build once
//   node build.mjs --check    fail when the committed output differs from a fresh build
import * as esbuild from "esbuild";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
// OUT_APP_WEB / OUT_WEB build into other folders (a copy under test) instead.
const appWeb = process.env.OUT_APP_WEB || path.join(here, "..", "app", "Swarm", "Web");
const web = process.env.OUT_WEB || path.join(here, "..", "web");

const BANNER = "// Generated from frontend/src by `npm run build` in frontend/. Do not edit.";

// One classic-script bundle per page script the HTML loads (no modules: WKWebView loads the pages
// from files).
export const bundles = [
  { entry: "src/shared/badge-global.ts", out: path.join(appWeb, "badge.js") },
  { entry: "src/markdown/global.ts", out: path.join(appWeb, "markdown.js") },
  { entry: "src/channels/main.tsx", out: path.join(appWeb, "channels.js") },
  { entry: "src/pages/main.tsx", out: path.join(appWeb, "pages.js") },
  { entry: "src/chat/app.tsx", out: path.join(appWeb, "app.js") },
  { entry: "src/fileview/main.tsx", out: path.join(appWeb, "fileview.js") },
  { entry: "src/shell/main.tsx", out: path.join(web, "shell.js") },
];

const check = process.argv.includes("--check");
let stale = [];
for (const b of bundles) {
  const result = await esbuild.build({
    entryPoints: [path.join(here, b.entry)],
    bundle: true,
    format: "iife",
    target: ["safari16", "chrome120"],
    minify: true,
    legalComments: "none",
    banner: { js: BANNER },
    charset: "utf8",
    // React's production build.
    define: { "process.env.NODE_ENV": '"production"' },
    write: false,
    logLevel: "warning",
  });
  const text = result.outputFiles[0].text;
  if (check) {
    if (!fs.existsSync(b.out) || fs.readFileSync(b.out, "utf8") !== text) stale.push(path.relative(here, b.out));
  } else {
    fs.writeFileSync(b.out, text);
    console.log(`${path.relative(path.join(here, ".."), b.out)}  ${(text.length / 1024).toFixed(1)} KB`);
  }
}
if (stale.length) {
  console.error(`stale build output (run \`npm run build\` in frontend/): ${stale.join(", ")}`);
  process.exit(1);
}
