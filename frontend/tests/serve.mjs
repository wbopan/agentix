// Serves app/Swarm/Web for the Playwright specs, the way the app's WKWebView loads it: plain files, no hub.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const managed = process.argv[3] === "--playwright";
const webRoot = managed ? process.env.WEB_ROOT : process.argv[3] || process.env.WEB_ROOT;
const root = webRoot ? path.resolve(webRoot) : path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../app/Swarm/Web");
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".woff2": "font/woff2",
};
const port = Number(process.argv[2] || 4173);

const server = http
  .createServer((req, res) => {
    const pathname = decodeURIComponent(new URL(req.url, "http://127.0.0.1").pathname);
    const file = path.resolve(root, pathname.replace(/^\/+/, ""));
    if (!file.startsWith(root) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      res.writeHead(404).end("Not found");
      return;
    }
    res.writeHead(200, { "content-type": MIME[path.extname(file).toLowerCase()] || "application/octet-stream" });
    fs.createReadStream(file).pipe(res);
  })
  .listen(port, "127.0.0.1", () => console.log(`serving ${root} on http://127.0.0.1:${port}`));

// Playwright owns stdin. Its pipe closes even when the CLI is killed.
if (managed) {
  process.stdin.on("end", () => {
    server.close();
    server.closeAllConnections();
  });
  process.stdin.resume();
}
