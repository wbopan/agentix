// Builds public/, the web client both hosts serve (src/web.ts): the shell (../web) at the root and the app's own
// pages under /app/, from ../ios/Swarm/Web here or ../web/app in the public repo. Each app page opens with the
// shell's bridge.js, so the shell can host it the way the app's native side does.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const hub = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const shell = path.join(hub, "..", "web");
const app = [
  path.join(hub, "..", "ios", "Swarm", "Web"),
  path.join(hub, "..", "app", "Swarm", "Web"),
  path.join(shell, "app"),
].find((d) => fs.existsSync(path.join(d, "app.js")));
if (!fs.existsSync(path.join(shell, "index.html")) || !app) {
  console.error("web.mjs: the shell (../web) or the app's pages are missing");
  process.exit(1);
}
const out = path.join(hub, "public");
// The app's demo transcripts only feed its standalone preview.
const LEAVE = new Set(["demo"]);

fs.rmSync(out, { recursive: true, force: true });
fs.cpSync(shell, out, { recursive: true, filter: (src) => src !== path.join(shell, "app") });
fs.cpSync(app, path.join(out, "app"), { recursive: true, filter: (src) => !LEAVE.has(path.basename(src)) });
const personalPlugins = [
  process.env.AGENTIX_PERSONAL_PLUGINS,
  path.join(hub, "..", "personal", "ios", "plugins"),
  path.join(hub, "..", "..", "personal", "ios", "plugins"),
].find((d) => d && fs.existsSync(d));
if (personalPlugins) {
  fs.cpSync(personalPlugins, path.join(out, "app", "plugins"), { recursive: true });
}
for (const page of ["index.html", "channels.html", "pages.html"]) {
  const file = path.join(out, "app", page);
  const html = fs.readFileSync(file, "utf8");
  if (!html.includes("<head>")) throw new Error(`${page} has no <head>`);
  fs.writeFileSync(file, html.replace("<head>", '<head>\n<script src="/bridge.js"></script>'));
}
