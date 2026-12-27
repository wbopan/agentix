// Continuous (squircle) corners, the curve UIKit draws for rounded rects.
// macOS 27.4+ WebKit renders native `corner-shape: squircle` directly (keeping outer box-shadows
// unclipped), while older WebKit and iOS 27.0 beta still need the 9-slice SVG fallback:
//   --sq-<r>[-t|-b]               a -webkit-mask-box-image value: the element clipped to the shape
//   --sqb-<color>-<r>[-t|-b][-w<n>]  a border-image value: the outline drawn along the curve,
//                                 in var(--<color>), var(--hairline) wide (or n px)
// -t rounds only the top corners (and leaves the bottom edge open in an outline), -b the bottom.
// corners.css names the variables it uses; this script scans the style sheets for them and
// defines each on :root, again when the theme changes (outline colors are baked into the SVG).
(() => {
  if (typeof CSS !== "undefined" && typeof CSS.supports === "function" && CSS.supports("corner-shape", "squircle")) {
    return;
  }
  const K = 1.52866;
  // One corner from the incoming edge to the outgoing edge, as (along, across) multiples of r.
  const P = [[1.52866, 0], [1.08849, 0], [0.86840, 0.02253], [0.66993, 0.06549], [0.37282, 0.16858],
    [0.16858, 0.37282], [0.06549, 0.66993], [0.02253, 0.86840], [0, 1.08849], [0, 1.52866]];
  const f = (n) => +n.toFixed(3);

  // A clockwise path around (x0, y0)-(x1, y1); radii [tl, tr, br, bl], 0 is a square corner.
  function path(x0, y0, x1, y1, [tl, tr, br, bl]) {
    const maps = [
      (a, b, r) => [x1 - a * r, y0 + b * r], // top-right, coming along the top edge
      (a, b, r) => [x1 - b * r, y1 - a * r], // bottom-right, coming down the right edge
      (a, b, r) => [x0 + a * r, y1 - b * r], // bottom-left, coming along the bottom edge
      (a, b, r) => [x0 + b * r, y0 + a * r], // top-left, coming up the left edge
    ];
    const square = [[x1, y0], [x1, y1], [x0, y1], [x0, y0]];
    const radii = [tr, br, bl, tl];
    const start = tl ? maps[3](0, K, tl) : [x0, y0];
    let d = `M${f(start[0])} ${f(start[1])}`;
    radii.forEach((r, i) => {
      if (!r) { d += `L${f(square[i][0])} ${f(square[i][1])}`; return; }
      const pts = P.map(([a, b]) => maps[i](a, b, r).map(f));
      d += `L${pts[0].join(" ")}`;
      for (let j = 1; j < pts.length; j += 3) d += `C${pts[j].join(" ")} ${pts[j + 1].join(" ")} ${pts[j + 2].join(" ")}`;
    });
    return d + "Z";
  }

  const svg = (s, body) => "url(\"data:image/svg+xml," + encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${s}" height="${s}" viewBox="0 0 ${s} ${s}">${body}</svg>`) + "\")";

  let probe = null;
  function resolveColor(raw) {
    const trimmed = (raw || "").trim();
    if (!trimmed) return "#000";
    if (/^(?:#|rgba?\(|hsla?\()/i.test(trimmed)) return trimmed;
    const host = document.body || document.documentElement;
    if (!host) return "#000";
    if (!probe || !probe.isConnected) {
      probe = document.createElement("span");
      probe.style.cssText = "position:fixed;visibility:hidden;pointer-events:none;";
      host.appendChild(probe);
    }
    probe.style.color = "";
    probe.style.color = trimmed;
    const resolved = getComputedStyle(probe).color;
    return resolved && /^(?:rgba?|color)\(/i.test(resolved) ? resolved : "#000";
  }

  function value(name, css) {
    const m = /^--sq(b-([a-z0-9-]+?))?-(\d+(?:\.\d+)?)(-[tb])?(-w(\d+(?:\.\d+)?))?$/.exec(name);
    if (!m) return null;
    const [, outline, color, rs, side, , ws] = m;
    // The image is drawn with the corner 100 units long and sliced there (WebKit ignores
    // fractional slices); the box draws it r * K px long.
    const r = +rs, e = f(K * r), k = 100 / e, ri = 100 / K, s = 202;
    const radii = side === "-t" ? [ri, ri, 0, 0] : side === "-b" ? [0, 0, ri, ri] : [ri, ri, ri, ri];
    if (!outline) return `${svg(s, `<path d="${path(0, 0, s, s, radii)}"/>`)} 100 fill / ${e}px`;
    const t = (ws ? +ws : parseFloat(css.getPropertyValue("--hairline")) || 1) * k;
    const fill = resolveColor(css.getPropertyValue(`--${color}`));
    const inner = radii.map((x) => (x ? Math.max(x - t, 0) : 0));
    const iy0 = side === "-b" ? 0 : t, iy1 = side === "-t" ? s : s - t;
    const d = path(0, 0, s, s, radii) + path(t, iy0, s - t, iy1, inner);
    return `${svg(s, `<path fill="${fill}" fill-rule="evenodd" d="${d}"/>`)} 100 / ${e}px`;
  }

  const names = new Set();
  const scan = (rules) => {
    for (const rule of rules) {
      if (rule.cssRules) scan(rule.cssRules);
      for (const m of (rule.cssText || "").matchAll(/var\((--sqb?-[a-z0-9.-]+)/g)) names.add(m[1]);
    }
  };
  for (const sheet of document.styleSheets) { try { scan(sheet.cssRules); } catch {} }

  function define() {
    const root = document.documentElement, css = getComputedStyle(root);
    for (const name of names) {
      const v = value(name, css);
      if (v && root.style.getPropertyValue(name) !== v) root.style.setProperty(name, v);
    }
  }
  define();
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", define, { once: true });
  matchMedia("(prefers-color-scheme: dark)").addEventListener("change", define);
  matchMedia("(prefers-contrast: more)").addEventListener("change", define);
  new MutationObserver(define).observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "data-platform"] });
})();
