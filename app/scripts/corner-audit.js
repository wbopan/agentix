#!/usr/bin/env node
// Concentric-corner audit of the Agentix web pages: for every rounded, painted element
// nested near a corner of a rounded, painted ancestor, compare its radius with (outer - inset)
// and print the pairs that are off, on the demo snapshots at iPhone and Mac widths.
//
//   node apps/swarm/ios/scripts/corner-audit.js [pages, comma separated]
const http = require("http"), fs = require("fs"), path = require("path");
const { chromium } = require("playwright");
const webRoot = path.resolve(__dirname, "../Swarm/Web");
const MIME = { ".html": "text/html", ".css": "text/css", ".js": "text/javascript", ".json": "application/json", ".svg": "image/svg+xml", ".ttf": "font/ttf", ".woff2": "font/woff2" };
const server = http.createServer((req, res) => {
  const p = decodeURIComponent(new URL(req.url, "http://x").pathname);
  const f = path.resolve(webRoot, p.replace(/^\/+/, ""));
  if (!f.startsWith(webRoot) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) return res.writeHead(404).end();
  res.writeHead(200, { "content-type": MIME[path.extname(f)] || "application/octet-stream" });
  fs.createReadStream(f).pipe(res);
});
server.listen(0, "127.0.0.1", async () => {
  const base = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch();
  const cases = (process.argv[2] || "index.html?demo=chat,index.html?demo=work,index.html?demo=streaming,index.html?demo=home").split(",");
  for (const c of cases) for (const [plat, w, h] of [["ios", 393, 852], ["mac", 980, 820]]) {
    const page = await browser.newPage({ viewport: { width: w, height: h } });
    await page.goto(`${base}/${c}&platform=${plat}`, { waitUntil: "networkidle" });
    await page.waitForTimeout(600);
    const out = await page.evaluate(() => {
      const painted = (cs) => (cs.backgroundColor !== "rgba(0, 0, 0, 0)" && cs.backgroundColor !== "transparent") || parseFloat(cs.borderTopWidth) > 0 || cs.backgroundImage !== "none" || cs.boxShadow !== "none" || cs.webkitMaskBoxImageSource && cs.webkitMaskBoxImageSource !== "none";
      const rad = (cs, r) => { const v = parseFloat(cs.borderTopLeftRadius) || 0; const m = Math.min(r.width, r.height) / 2; return cs.borderTopLeftRadius.endsWith("%") ? m : Math.min(v, m); };
      const name = (e) => e.tagName.toLowerCase() + (e.id ? "#" + e.id : "") + (e.className && typeof e.className === "string" ? "." + e.className.trim().split(/\s+/).join(".") : "");
      const seen = new Map();
      for (const e of document.querySelectorAll("body *")) {
        const r = e.getBoundingClientRect();
        if (r.width < 6 || r.height < 6) continue;
        const cs = getComputedStyle(e);
        if (cs.visibility === "hidden" || cs.display === "none") continue;
        const er = rad(cs, r);
        if (er <= 0 || !painted(cs)) continue;
        let p = e.parentElement;
        while (p && p !== document.body) {
          const pr = p.getBoundingClientRect(), pcs = getComputedStyle(p), R = rad(pcs, pr);
          if (R > 0 && painted(pcs)) {
            const ins = { l: r.left - pr.left, t: r.top - pr.top, r: pr.right - r.right, b: pr.bottom - r.bottom };
            const corners = [["tl", ins.t, ins.l], ["tr", ins.t, ins.r], ["bl", ins.b, ins.l], ["br", ins.b, ins.r]].filter(([, a, b]) => a >= -0.5 && b >= -0.5 && a < R && b < R);
            for (const [k, a, b] of corners) {
              const want = Math.max(0, R - Math.max(a, b)), uneven = Math.abs(a - b) > 1.5;
              if (Math.abs(want - er) > 1.5 || uneven) {
                const key = `${name(p)} > ${name(e)}`;
                if (!seen.has(key)) seen.set(key, `${key}: outer ${R.toFixed(0)}, inner ${er.toFixed(0)}, insets ${a.toFixed(1)}/${b.toFixed(1)} at ${k} -> concentric wants ${want.toFixed(0)}${uneven ? " (uneven inset)" : ""}`);
              }
            }
            break;
          }
          p = p.parentElement;
        }
      }
      return [...seen.values()];
    });
    console.log(`\n== ${c} ${plat} ==\n` + out.join("\n"));
    await page.close();
  }
  await browser.close(); server.close();
});
