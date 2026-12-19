#!/usr/bin/env node
// Agentix design-token lint (DESIGN.md). Fails when a view or style sheet writes its own radius or
// animation instead of a token, or when the two token files drift apart.
//
//   node app/scripts/design-lint.js
//
// - Style sheets (Web/*.css except tokens.css): a border-radius is a var, a calc of one, 0,
//   50%, 999px, inherit or a hairline mark under 4px. A transition names a --t-* token.
// - Style sheets: a one-shot animation (not `infinite`) also takes a --t-* token.
// - Style sheets: a `position: fixed` box hangs from --vp-w / --vp-h (Web/viewport.js), never from
//   `right:`, `bottom:` or `inset:` (WebKit places fixed boxes by a viewport rect that lags a resize;
//   see the.composer-dock comment in app.css).
// - Loading spinners: one system style everywhere (DESIGN.md). Native uses `NativeSpinner` (Icons.swift)
//   or `ProgressView`; web uses `.spinner` from Web/tokens.css (no duplicate `.spinner` definitions,
//   no CSS ring spinners, no rotation `@keyframes` outside tokens.css, no SVG spoke spinners, no
//   `UIActivityIndicatorView` outside Icons.swift, no `Canvas` outside BadgeMark/Marks/AgentScanCard).
// - Avatar badges: rendered only by `AgentIcon` (Icons.swift) and `Badge.svg` (Web/badge.js).
// - Turn source attribution: `.turn-source` stays left-aligned (time gaps & day headers use centered `.time-sep`).
// - Dividers (DESIGN.md "Dividers"): no hairline vertical border between areas in a style sheet
//   (`border-left/right: <1px or a --hairline> solid`); areas are cards. A divider that does run the
//   window's full height carries `design-lint: allow (full height)`.
// - UI copy (AGENTS.md "UI copy"): no `·`, `｜`, `" … | … "` separators or instructional text ("Tap to…").
// - No hardcoded machine names, agent ids, or hardcoded `board.post` recipients in production code
//   across `ios/Swarm`, `swarmd/src` and `runner/*.py`.
// - Per-conversation state in `AppModel.swift` uses `Keyed` (Swarm/Keyed.swift), not observed dicts.
// - Swift (Swarm/*.swift except Theme.swift): no cornerRadius literal of 4 or more, no animation
//   curve with its own duration (use `Corner.*`, `Motion.*`), no Color(white:/red:) literal, no
//   hand-rolled glass or material (use `.glassControl`), no haptics.
// - Drawer depth (DESIGN.md): no shadow or black dim driven by a slide's progress outside Theme.swift
//   (`.depthShadow` behind the surface, `Depth.edge` on it).
// - Bar glyphs (DESIGN.md): the Chats and right-pane buttons are `RoundIcon(glyph:)`, never an SF Symbol.
// - Mac Catalyst toolbar `.principal` guard (DESIGN.md): `ToolbarItem(placement:.principal)` is
//   dropped by Mac Catalyst inside `NavigationSplitView`'s detail column; every `.principal` item
//   must sit inside `#if !targetEnvironment(macCatalyst)` (or the `#else` of `#if targetEnvironment(macCatalyst)`)
//   with an explicit Mac titlebar overlay or safeAreaInset fallback.
// - One mark per agent (DESIGN.md "Agent marks"): outside Icons.swift, AppModel.swift, IconPicker.swift and Marks.swift
//   no Swift file makes a mark itself (`Looks.session(`, `Looks.members(`, `Look(shape:/hex:`,
//   `IconPalette.auto/hash/start`); it asks `AppModel.look(of:)` or `looks(of:)`. No page script
//   carries the palette or hashes a name into a color: the app sends every mark.
// - Agents named in text (DESIGN.md "Agent marks"): text that can hold an agent's @id (a post, its
//   title, an activity line, a preview, a tool row's words) never reaches the screen raw. Native views
//   pass it through `model.agentText(...)` (or `agentNames` for a string-only place); pages through
//   `agentTextHtml` / Markdown, never `esc(...)` alone. Inline code stays literal (no chip inside).
// - One agent span (DESIGN.md "Agent span"): no style sheet restyles `.member-ref` outside tokens.css
//   (size only), no page draws a mark and a name without agentChipHtml, no Swift view puts an
//   AgentIcon and a name in a capsule of its own (use AgentSpan), and every `model.agentText` view
//   has `.agentSpans`.
// - tokens.css and Theme.swift agree on every radius, duration and the side margin.
// A line that must keep a literal says why with `design-lint: allow (reason)`.
const fs = require("fs"), path = require("path");

function lint(opts = {}) {
const root = opts.root || path.resolve(__dirname, "../Swarm");
const web = opts.web || path.join(root, "Web");
const swarmRoot = opts.swarmRoot !== undefined ? opts.swarmRoot : path.resolve(root, "../..");
const problems = [];
const report = (file, n, line, why) => {
  const rel = swarmRoot && file.startsWith(swarmRoot) ? path.relative(swarmRoot, file) : path.relative(root, file);
  problems.push(`${rel}:${n}: ${why}\n    ${line.trim()}`);
};

const readLines = (file) => fs.readFileSync(file, "utf8").split("\n");
const isCommentLine = (line, lang) => {
  const t = line.trim();
  if (!t) return true;
  if (lang === "py") return t.startsWith("#");
  return t.startsWith("//") || t.startsWith("/*") || t.startsWith("*");
};

// Strip comments for line-level code checks while preserving string contents.
const stripInlineComment = (line, lang) => {
  if (lang === "py") return line.replace(/(^|\s)#.*$/, "");
  return line.replace(/(^|[^:\\])\/\/.*$/, "$1");
};

const checkNoHardcoded = (file, lang) => {
  const extraMachines = (opts.hardcodedMachines || process.env.AGENTIX_HARDCODED_MACHINES || "")
    .split(",").map((s) => s.trim()).filter(Boolean);
  const HARDCODED_MACHINES = extraMachines.length
    ? new RegExp(`\\b(?:${extraMachines.map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})\\b`)
    : null;
  const HARDCODED_AGENTS = /\b(?:agentix-lead|announcements)\b/;
  let inPyDoc = false;
  let pyDocDelim = "";
  let inBlockComment = false;
  readLines(file).forEach((line, i) => {
    const trimmed = line.trim();
    if (lang === "py") {
      if (inPyDoc) {
        if (trimmed.includes(pyDocDelim)) inPyDoc = false;
        return;
      }
      const docStart = /^(?:[rRuUbBfF]{0,2})("""|''')/.exec(trimmed);
      if (docStart) {
        const delim = docStart[1];
        const rest = trimmed.slice(docStart[0].length);
        if (!rest.includes(delim)) { inPyDoc = true; pyDocDelim = delim; }
        return;
      }
    } else {
      if (inBlockComment) {
        if (trimmed.includes("*/")) inBlockComment = false;
        return;
      }
      if (trimmed.startsWith("/*") && !trimmed.includes("*/")) {
        inBlockComment = true;
        return;
      }
    }
    if (line.includes("design-lint: allow") || isCommentLine(line, lang)) return;
    const code = stripInlineComment(line, lang);
    const mm = HARDCODED_MACHINES ? HARDCODED_MACHINES.exec(code) : null;
    if (mm) report(file, i + 1, line, `hardcoded machine name \`${mm[0]}\`: read machine identity dynamically (/v1/meta or ~/.config/agentix/machine)`);
    const am = HARDCODED_AGENTS.exec(code);
    if (am) report(file, i + 1, line, `hardcoded agent id \`${am[0]}\`: never couple app or backend code to a specific agent`);
    if (lang === "ts") {
      const bp = /board\.post\([^)]*\[\s*["'`][^"'`]+["'`]/.exec(code);
      if (bp) report(file, i + 1, line, "hardcoded board.post recipient: pass [] for channel watchers or resolve dynamically");
    }
  });
};

const checkUiCopy = (file, lang) => {
  const INSTR = /(?:\b(?:Hover\s+to|Click\s+to|Tap\s+to)\b|Hover\s*查看|点击查看|悬停查看|长按查看)/i;
  let inBlockComment = false;
  readLines(file).forEach((line, i) => {
    const trimmed = line.trim();
    if (inBlockComment) {
      if (trimmed.includes("*/")) inBlockComment = false;
      return;
    }
    if (trimmed.startsWith("/*") && !trimmed.includes("*/")) {
      inBlockComment = true;
      return;
    }
    if (line.includes("design-lint: allow") || isCommentLine(line, lang)) return;
    const code = stripInlineComment(line, lang);
    const strings = [...code.matchAll(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`/g)].map((m) => m[0]);
    for (const s of strings) {
      if (/[·｜]/.test(s)) {
        report(file, i + 1, line, "middle dot (·) or full-width pipe (｜) in UI copy: use \"/\" for alternatives, separate lines/labels, or plain prose (AGENTS.md \"UI copy\")");
        break;
      }
      if (INSTR.test(s)) {
        report(file, i + 1, line, "instructional UI copy: interactions should be self-evident without \"Hover/Tap/Click to…\" hints (AGENTS.md \"UI copy\")");
        break;
      }
    }
    if (lang === "swift") {
      if (/\b(?:Text|Label|Button)\(\s*"[^"]* \| [^"]*"/.test(code)) {
        report(file, i + 1, line, "vertical bar separator ( | ) in UI copy: use separate lines/labels or plain prose (AGENTS.md \"UI copy\")");
      }
    } else if (lang === "js") {
      if (/>[^<`"'{}]* \| [^<`"'{}]*</.test(code)) {
        report(file, i + 1, line, "vertical bar separator ( | ) in HTML UI copy: use separate lines/labels or plain prose (AGENTS.md \"UI copy\")");
      }
    }
  });
};

const cssFiles = fs.existsSync(web) ? fs.readdirSync(web).filter((f) => f.endsWith(".css")) : [];
// The pages' scripts: Web/*.js written by hand, and the TypeScript in frontend/src that builds the rest
// (those bundles start with GENERATED and are not read). Names are relative to Web/.
const GENERATED = "// Generated from frontend/src";
const frontendSrc = opts.frontendSrc !== undefined ? opts.frontendSrc : (swarmRoot ? path.join(swarmRoot, "frontend", "src") : "");
const jsFiles = [
  ...(fs.existsSync(web) ? fs.readdirSync(web).filter((f) => f.endsWith(".js") && !fs.readFileSync(path.join(web, f), "utf8").startsWith(GENERATED)) : []),
  ...(frontendSrc && fs.existsSync(frontendSrc)
    ? fs.readdirSync(frontendSrc, { recursive: true }).filter((f) => /\.tsx?$/.test(f)).map((f) => path.relative(web, path.join(frontendSrc, f)))
    : []),
];
// Swarm/ and its folders (Marks/ is compiled into the notification extension too), and the core package
// beside it, as paths under root.
const core = path.join(root, "../Packages/AgentixCore/Sources/AgentixCore");
const swiftFiles = fs.existsSync(root)
  ? fs.readdirSync(root, { recursive: true }).filter((f) => f.endsWith(".swift") && !f.startsWith("Web"))
      .concat(opts.root || !fs.existsSync(core) ? [] : fs.readdirSync(core).filter((f) => f.endsWith(".swift"))
        .map((f) => path.relative(root, path.join(core, f))))
  : [];

for (const name of cssFiles.filter((f) => f !== "tokens.css")) {
  const file = path.join(web, name);
  const text = fs.readFileSync(file, "utf8");
  text.split("\n").forEach((line, i) => {
    if (line.includes("design-lint: allow")) return;
    for (const m of line.matchAll(/border(?:-(?:top|bottom)-(?:left|right))?-radius:\s*([^;}]+)/g)) {
      if (/var\(--/.test(m[1])) continue;
      const bad = m[1].trim().split(/\s+/).filter((v) => {
        if (/^(0|50%|999px|inherit|initial)$/.test(v)) return false;
        const px = /^([\d.]+)px$/.exec(v);
        return !(px && +px[1] < 4);
      });
      if (bad.length) report(file, i + 1, line, `radius ${bad.join(" ")}: use a --r-* token from tokens.css`);
    }
    if (/border-(?:left|right|inline-start|inline-end)\s*:\s*(?:var\(--hairline[^)]*\)|0?\.5px|1px)\s+solid/.test(line))
      report(file, i + 1, line, "a vertical divider between areas: make the area a card (DESIGN.md \"Dividers\"), or run the line the window's full height and mark it `design-lint: allow (full height)`");
    const t = /(transition|animation)[a-z-]*:\s*([^;}]+)/.exec(line);
    if (t && !/infinite/.test(t[2]) && /(^|[\s,(])[\d.]*[1-9][\d.]*m?s\b/.test(t[2].replace(/var\([^)]*\)/g, "")))
      report(file, i + 1, line, `${t[1]} duration: use --t-quick, --t-standard or --t-slow`);
  });

  // System spinner only: no rotation @keyframes, CSS border-ring spinners, or redefined.spinner outside tokens.css.
  for (const m of text.matchAll(/@keyframes\s+([\w-]+)\s*\{([\s\S]*?\})\s*\}/g)) {
    if (m[0].includes("design-lint: allow")) continue;
    if (/rotate\s*\(/i.test(m[2])) {
      const n = text.slice(0, m.index).split("\n").length;
      report(file, n, `@keyframes ${m[1]}`, "rotation @keyframes outside tokens.css: use the shared .spinner from Web/tokens.css");
    }
  }
  for (const m of text.matchAll(/([^{}@]+)\{([^{}]*)\}/g)) {
    const sel = m[1].trim(), body = m[2];
    if (body.includes("design-lint: allow")) continue;
    const n = text.slice(0, m.index).split("\n").length;
    if (/\.spinner\b/.test(sel) && /(?:^|[;\s])(?:-webkit-mask|mask|border-top-color|border|animation)\s*:/.test(body)) {
      report(file, n, `${sel.split("\n").pop()} { … }`, "custom .spinner definition outside tokens.css: share .spinner from Web/tokens.css (override only size/--spin-color/animation-play-state)");
    }
    if (/border-radius:\s*50%/.test(body) && /border-(?:top|right|bottom|left)-color\s*:/.test(body)) {
      report(file, n, `${sel.split("\n").pop()} { … }`, "hand-rolled CSS ring spinner: use <span class=\"spinner\"> from Web/tokens.css");
    }
    if (name === "app.css" && /(?:^|,)\s*\.turn-source(?:\.turn-time)?\s*$/.test(sel) && /(?:justify-content|text-align)\s*:\s*center\b/.test(body)) {
      report(file, n, `${sel.split("\n").pop()} { … }`, "turn source attribution stays left-aligned in .turn-source");
    }
  }
}

// Fixed boxes: no `right:` / `bottom:` / `inset:` (see the.composer-dock comment in app.css).
for (const name of cssFiles) {
  const file = path.join(web, name);
  const text = fs.readFileSync(file, "utf8");
  for (const m of text.matchAll(/([^{}]*)\{([^{}]*)\}/g)) {
    const body = m[2];
    if (!/position:\s*fixed/.test(body) || body.includes("design-lint: allow")) continue;
    const bad = /(?:^|[;\s{])(right|bottom|inset):/.exec(body);
    if (bad) {
      const n = text.slice(0, m.index + m[0].indexOf(bad[0])).split("\n").length;
      report(file, n, `${m[1].trim().split("\n").pop()} { ${bad[1]}: … }`, `fixed box with \`${bad[1]}:\`: place it with top: calc(var(--vp-h) - <its height>), width: var(--vp-w) (WebKit's fixed viewport lags a resize)`);
    }
    const below = /top:\s*var\(--vp-h/.exec(body);
    if (below) {
      const n = text.slice(0, m.index + m[0].indexOf(below[0])).split("\n").length;
      report(file, n, `${m[1].trim().split("\n").pop()} { top: var(--vp-h) }`, "fixed box laid out below the screen and moved up: WebKit cuts its Liquid Glass off at the bottom safe area; use top: calc(var(--vp-h) - <its height>)");
    }
  }
}

const CANVAS_OWNERS = new Set(["BadgeMark.swift", "Marks.swift", "AgentScanCard.swift"]);
for (const name of swiftFiles) {
  const file = path.join(root, name);
  const text = fs.readFileSync(file, "utf8");
  const lines = text.split("\n");
  if (path.basename(name) !== "Theme.swift") {
    lines.forEach((line, i) => {
      if (line.includes("design-lint: allow") || /^\s*\/\//.test(line)) return;
      for (const m of line.matchAll(/cornerRadius:\s*([\d.]+)\b/g))
        if (+m[1] >= 4) report(file, i + 1, line, `cornerRadius ${m[1]}: use Corner.*`);
      if (/\.(easeOut|easeIn|easeInOut|snappy|smooth|bouncy|spring|interactiveSpring)\((duration|response):\s*[\d.]*[1-9]/.test(line))
        report(file, i + 1, line, "animation with its own timing: use Motion.*");
      if (/\bwithAnimation\s*\{/.test(stripInlineComment(line, "swift")))
        report(file, i + 1, line, "bare withAnimation { ... }: pass an explicit Motion.* token (DESIGN.md)");
      if (/\.id\([^)]*\bUUID\(\)/.test(stripInlineComment(line, "swift")))
        report(file, i + 1, line, "unstable UUID() inside .id(...): use a stable domain identity so SwiftUI transitions do not tear down views");
      if (/\bColor\((white|red|hue):\s*[\d.]/.test(line))
        report(file, i + 1, line, "color literal: use a system color or a named Color in Theme.swift");
      if (/\.glassEffect\(|\.(ultraThin|thin|regular|thick|ultraThick)Material\b/.test(line))
        report(file, i + 1, line, "hand-rolled glass or material: use .glassControl(shape) (or RoundIcon)");
      if (/FeedbackGenerator|\.sensoryFeedback\(/.test(line))
        report(file, i + 1, line, "haptics: Agentix presses have none (DESIGN.md)");
      if (/\.shadow\([^)]*[pP]rogress/.test(line))
        report(file, i + 1, line, "shadow that follows a slide: use .depthShadow on a plain shape behind the surface (DESIGN.md \"Drawer depth\")");
      if (/RoundIcon\(symbol:\s*"(bubble\.left\.and\.bubble\.right|square\.grid\.2x2|sidebar\.(left|right)|line\.(2|3)\.horizontal)"/.test(line))
        report(file, i + 1, line, "Chats or right-pane button as an SF Symbol: use RoundIcon(glyph: .chats / .pane) (DESIGN.md \"Bar glyphs\")");
      if (/Color\.black\.opacity\([^)]*[pP]rogress/.test(line))
        report(file, i + 1, line, "dimming a surface as it slides: the card on top stays paper, its edge is Depth.edge (DESIGN.md \"Drawer depth\")");
    });
  }
  if (path.basename(name) !== "Icons.swift") {
    lines.forEach((line, i) => {
      if (line.includes("design-lint: allow") || /^\s*\/\//.test(line)) return;
      if (/\bUIActivityIndicatorView\b/.test(line))
        report(file, i + 1, line, "UIActivityIndicatorView outside Icons.swift: use NativeSpinner(size:) or ProgressView()");
      if (!CANVAS_OWNERS.has(path.basename(name)) && /\bCanvas\s*(?:\(|\{)/.test(line))
        report(file, i + 1, line, "Canvas outside BadgeMark.swift/Marks.swift/AgentScanCard.swift: never hand-draw spinners or avatar badges; use NativeSpinner, ProgressView or AgentIcon");
    });
  }
  if (/\.rotationEffect\(/.test(text) && /\.repeatForever\(/.test(text) && !text.includes("design-lint: allow")) {
    const idx = lines.findIndex((l) => /\.repeatForever\(/.test(l));
    report(file, idx + 1, lines[idx] || "", "continuous rotation animation: use NativeSpinner(size:) or ProgressView() for loading indicators");
  }
  if (path.basename(name) === "AppModel.swift") {
    lines.forEach((line, i) => {
      if (line.includes("design-lint: allow") || /^\s*\/\//.test(line) || line.includes("@ObservationIgnored")) return;
      if (/\bvar\s+\w+\s*:\s*\[\s*String\s*:\s*(?:SessionDetail|SwarmDetail|AgentState)\b/.test(line))
        report(file, i + 1, line, "per-conversation observed dictionary wakes every row on every event: use Keyed (Swarm/Keyed.swift)");
    });
  }
  // Mac Catalyst drops ToolbarItem(placement:.principal) inside NavigationSplitView's detail column.
  // Require every `.principal` item to be explicitly excluded on Mac Catalyst so Mac provides its own
  // titlebar overlay (`.macTitlebarInteractive`) or safeAreaInset control.
  {
    const stack = [];
    lines.forEach((line, i) => {
      const t = line.trim();
      const ifm = /^#if\s+(.+)$/.exec(t);
      if (ifm) {
        const cond = ifm[1];
        const excludesMac = /!\s*targetEnvironment\(\s*macCatalyst\s*\)/.test(cond);
        const isMacOnly = /^\s*targetEnvironment\(\s*macCatalyst\s*\)\s*$/.test(cond);
        stack.push({ excludesMac, macHandled: isMacOnly });
        return;
      }
      const elifm = /^#elseif\s+(.+)$/.exec(t);
      if (elifm && stack.length) {
        const prev = stack[stack.length - 1];
        const cond = elifm[1];
        const excludesMac = prev.macHandled || /!\s*targetEnvironment\(\s*macCatalyst\s*\)/.test(cond);
        const isMacOnly = /^\s*targetEnvironment\(\s*macCatalyst\s*\)\s*$/.test(cond);
        stack[stack.length - 1] = { excludesMac, macHandled: prev.macHandled || isMacOnly };
        return;
      }
      if (/^#else\b/.test(t) && stack.length) {
        const prev = stack[stack.length - 1];
        stack[stack.length - 1] = { excludesMac: prev.macHandled, macHandled: prev.macHandled };
        return;
      }
      if (/^#endif\b/.test(t)) {
        stack.pop();
        return;
      }
      if (line.includes("design-lint: allow") || isCommentLine(line, "swift")) return;
      const code = stripInlineComment(line, "swift");
      const hasPrincipal =
        /\bToolbarItem(?:Group)?\s*\([^)]*placement:\s*\.principal\b/.test(code) ||
        (/\bplacement:\s*\.principal\b/.test(code) &&
          /\bToolbarItem(?:Group)?\s*\(/.test(lines.slice(Math.max(0, i - 2), i + 1).join(" ")));
      if (hasPrincipal && !stack.some((f) => f.excludesMac)) {
        report(
          file,
          i + 1,
          line,
          "ToolbarItem(placement: .principal) without Mac Catalyst guard: Mac Catalyst drops .principal items inside NavigationSplitView; wrap in #if !targetEnvironment(macCatalyst) and provide a Mac titlebar overlay or safeAreaInset fallback (DESIGN.md)"
        );
      }
    });
  }
  checkUiCopy(file, "swift");
  checkNoHardcoded(file, "swift");
}

// One mark per agent: only AppModel.look(of:) / looks(of:) decide an agent's mark.
// Marks.swift holds the palette and the automatic picks both of them use (and a pushed message's mark).
const MARK_OWNERS = new Set(["Icons.swift", "AppModel.swift", "IconPicker.swift", "Marks.swift"]);
for (const name of swiftFiles.filter((f) => !MARK_OWNERS.has(path.basename(f)))) {
  const file = path.join(root, name);
  readLines(file).forEach((line, i) => {
    if (line.includes("design-lint: allow") || /^\s*\/\//.test(line)) return;
    const m = /Looks\.(?:session|members|peers)\(|\bLook\((?:shape|hex):|Badge\.(?:auto|autoInk|hash)\b/.exec(line);
    if (m) report(file, i + 1, line, `\`${m[0]}\` makes an agent's mark here: use model.look(of: conversationID) or model.looks(of: swarm)`);
  });
}
// An agent's automatic badge is drawn from its id alone, through Look.autoColor /
// Badge.auto in Marks.swift. Where marks are decided, nothing hashes on its own or
// walks the palette past teammates: that made a mark change with a restart or a new parent.
for (const name of swiftFiles.filter((f) => ["Icons.swift", "AppModel.swift"].includes(path.basename(f)))) {
  const file = path.join(root, name);
  readLines(file).forEach((line, i) => {
    if (line.includes("design-lint: allow") || /^\s*\/\//.test(line)) return;
    const m = /Badge\.(?:autoInk|hash|palette)\b|\bm\.autoColor\b/.exec(line);
    if (m) report(file, i + 1, line, `\`${m[0]}\` picks a badge part here: an automatic part comes from Look.autoColor/Badge.auto of the agent's id`);
  });
}
for (const name of jsFiles) {
  const file = path.join(web, name);
  readLines(file).forEach((line, i) => {
    if (line.includes("design-lint: allow") || /^\s*\/\//.test(line)) return;
    if (!["badge-data.js", "badge.js", "badge.ts"].includes(path.basename(name))) {
      const m = /metroColor|IconPalette|#9A3550|#215B8B|#39429E/i.exec(line);
      if (m) report(file, i + 1, line, `\`${m[0]}\`: the page never makes an agent's badge; draw the shape/color the app sent (members, agentLooks)`);
    }
    if (/<(?:rect|line)\b[^>]*transform="rotate\(/.test(line)) {
      report(file, i + 1, line, "hand-drawn SVG spinner spokes: use <span class=\"spinner\"> from Web/tokens.css");
    }
    if (!["badge.js", "badge.ts"].includes(path.basename(name)) && /class="[^"]*\bbadge-(?:spin|ask|corner)\b/.test(line)) {
      report(file, i + 1, line, "avatar badge markup outside the badge module: render via Badge.svg(...) (frontend/src/shared/badge.ts)");
    }
  });
  checkUiCopy(file, "js");
  checkNoHardcoded(file, "js");
}

// Agents named in text: no raw @id path. A Text of a post, an activity, a preview or a tool row's
// words goes through model.agentText; a page escapes such text with agentTextHtml, not esc.
{
  const swiftRaw = /\bText\(\s*(?:verbatim:\s*)?(?:plain\()?\s*(?:\w+\.)?(activity|doing|lastPost[\w.]*|post\.(?:text|title)|preview|statusLine\([^)]*\))\b/;
  for (const name of swiftFiles) {
    const file = path.join(root, name);
    readLines(file).forEach((line, i) => {
      if (line.includes("design-lint: allow")) return;
      const m = swiftRaw.exec(line);
      if (m) report(file, i + 1, line, `\`${m[0]}\` shows text that can hold an agent's @id raw: use model.agentText(text, size:) (mark and name)`);
    });
  }
  const webRaw = /\besc\(\s*(act|detail|line|title|s\.preview|post\.(?:text|title)|p\.(?:text|title)|t\.detail|text)\s*\)/;
  for (const name of ["app.js"].filter((n) => jsFiles.includes(n))) {
    const file = path.join(web, name);
    readLines(file).forEach((line, i) => {
      if (line.includes("design-lint: allow")) return;
      const m = webRaw.exec(line);
      if (m) report(file, i + 1, line, `\`${m[0]}\` escapes text that can hold an agent's @id: use agentTextHtml(...) so the agent shows as its chip`);
    });
  }
  const appPath = path.join(web, "app.js");
  if (fs.existsSync(appPath)) {
    const app = fs.readFileSync(appPath, "utf8");
    if (/SwarmMarkdown\.inlineCode\s*=/.test(app))
      problems.push("Web/app.js: SwarmMarkdown.inlineCode is set: inline code stays literal, never a chip (an agent quotes an id there on purpose)");
  }

  // One @id pattern everywhere it is read. An agent's id is what swarmd makes of its name (letters, digits
  // and hyphens), so it may start with a digit or be one character; the characters that make an @id
  // something else are spelled out in ASCII, because ICU counts the Chinese character before a mention as a
  // word character and `\w` left 回帖@parser unresolved in Swift.
  const ID = "[A-Za-z0-9](?:[A-Za-z0-9_-]*[A-Za-z0-9])?";
  const NOT_BEFORE = "A-Za-z0-9_@./&#-";
  for (const [name, dir, reads, wanted] of [
    ["Web/app.js", web, "AGENT_ID_RE", [`/(^|[^${NOT_BEFORE}])(\`?)@(${ID})\\2/g`, `/@(${ID})/y`]],
    ["chat/agents.ts", frontendSrc, "AGENT_ID_RE", [`/(^|[^${NOT_BEFORE}])(\`?)@(${ID})\\2/g`, `/@(${ID})/y`]],
    ["Web/markdown.js", web, "api.mention", [`/(^|[^${NOT_BEFORE}])@(${ID})/g`, `/^@(${ID})$/`]],
    ["markdown/render.ts", frontendSrc, "settings.mention", [`/(^|[^${NOT_BEFORE}])@(${ID})/g`, `/^@(${ID})$/`]],
    ["AppModel.swift", root, "agentIDPattern", [`(?<![${NOT_BEFORE}])(\`?)@(${ID})\\1`]],
  ]) {
    if (!dir) continue;
    const file = path.join(dir, name.replace("Web/", ""));
    if (!fs.existsSync(file)) continue;
    const body = fs.readFileSync(file, "utf8");
    if (!body.includes(reads)) continue;  // not the file that reads @ids (a lint fixture)
    for (const want of wanted)
      if (!body.includes(want)) problems.push(`${name}: the @id pattern drifted; every reader uses ${want}`);
  }
}

// Channels page (DESIGN.md "Channels page"): what the user settled on the prototype stays. The diagram's
// shapes carry no transition (hundreds of fading SVG shapes made the page stutter), the posts use
// content-visibility, the channel list ranks by recent posts and shows no times, and lanes never
// scroll up or down.
{
  const chSrc = frontendSrc && fs.existsSync(path.join(frontendSrc, "channels", "data.ts"))
    ? path.join(frontendSrc, "channels", "data.ts")
    : path.join(web, "channels.js");
  const css = path.join(web, "channels.css");
  if (fs.existsSync(chSrc) && fs.existsSync(css)) {
    const j = fs.readFileSync(chSrc, "utf8"), c = fs.readFileSync(css, "utf8");
    if (/#seqsvg[^{]*\{[^}]*transition/.test(c)) problems.push("Web/channels.css: a transition on the sequence diagram's shapes: they repaint the whole diagram (DESIGN.md \"Channels page\", Performance)");
    if (!/\.post\s*\{[^}]*content-visibility:\s*auto/.test(c)) problems.push("Web/channels.css: .post lost content-visibility: auto (thousands of posts stall the page)");
    if (!/#seqscroll\s*\{[^}]*overflow-y:\s*hidden/.test(c)) problems.push("Web/channels.css: the diagram's lanes scroll up and down again; the user wanted them fixed (16:20)");
    if (!/const bySize = [^\n]*recentOf/.test(j)) problems.push("Web/channels.js: the channel list no longer ranks by recent posts (the user, 16:16 and 16:34)");
  }
}

// One agent span (DESIGN.md "Agent span"): every agent named on screen is the capsule of
// tokens.css `.member-ref` (pages, through agentChipHtml) or `AgentSpan` / `.agentSpans` (native).
// A place may size it, never restyle it, and nothing draws an agent's mark and name on its own.
{
  const LOOK = /^\s*(?:background(?:-color)?|border(?:-radius)?|box-shadow|color|font-weight)\s*:/;
  for (const name of cssFiles.filter((f) => f !== "tokens.css")) {
    const file = path.join(web, name);
    const text = fs.readFileSync(file, "utf8");
    for (const m of text.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      if (!/\.member-ref(?![\w-])/.test(m[1])) continue;
      const at = text.slice(0, m.index + m[1].length).split("\n").length;
      for (const decl of m[2].split(";")) {
        if (LOOK.test(decl) && !decl.includes("design-lint: allow"))
          report(file, at, `${m[1].trim()} { ${decl.trim()} }`, "restyles the agent span: a place may change its size, never its shape, fill, weight or ink (tokens.css .member-ref)");
      }
    }
  }
  // A page building an agent's mark and its name side by side outside agentChipHtml.
  const markCall = /(?:Badge\.svg\(|memberMarkHtml\(|cloneHtml\(|\bmark\(\w+, \w+\))/;
  for (const name of jsFiles) {
    const file = path.join(web, name);
    let owner = "";
    readLines(file).forEach((line, i) => {
      const fn = /^\s*function (\w+)\(/.exec(line);
      if (fn) owner = fn[1];
      if (line.includes("design-lint: allow") || owner === "agentChipHtml") return;
      if (markCall.test(line) && /\$\{esc\([^)]*(?:label|name|nameOf)/i.test(line) && !/member-ref/.test(line))
        report(file, i + 1, line, "an agent's mark and name drawn by hand: use agentChipHtml (the agent span, DESIGN.md \"Agent span\")");
    });
  }
  for (const name of swiftFiles.filter((f) => !f.endsWith("AgentSpan.swift"))) {
    const file = path.join(root, name);
    const lines = readLines(file);
    lines.forEach((line, i) => {
      if (line.includes("design-lint: allow")) return;
      // A mark with a name beside it in a capsule or a rounded box of its own.
      if (/\bAgentIcon\(/.test(line)) {
        const near = lines.slice(i, i + 9).join("\n");
        if (/\bText\(/.test(near) && /in: (?:Capsule\(\)|RoundedRectangle|\.capsule)/.test(near))
          report(file, i + 1, line, "an agent's mark and name in a container of its own: use AgentSpan (DESIGN.md \"Agent span\")");
      }
      // Inline spans need the renderer that draws their capsule.
      if (/model\.agentText\(/.test(line) && !/agentSpans\(\)/.test(lines.slice(i, i + 8).join("\n")))
        report(file, i + 1, line, "model.agentText without .agentSpans(): the agents in it show without their capsule");
    });
  }
}

// Hardcoded machine / agent / recipient coupling in swarmd and runner production code.
if (swarmRoot) {
  const swarmdSrc = path.join(swarmRoot, "swarmd", "src");
  if (fs.existsSync(swarmdSrc)) {
    for (const name of fs.readdirSync(swarmdSrc).filter((f) => f.endsWith(".ts"))) {
      checkNoHardcoded(path.join(swarmdSrc, name), "ts");
    }
  }
  const runnerDir = path.join(swarmRoot, "runner");
  if (fs.existsSync(runnerDir)) {
    for (const name of fs.readdirSync(runnerDir).filter((f) => f.endsWith(".py") && !f.startsWith("test_"))) {
      checkNoHardcoded(path.join(runnerDir, name), "py");
    }
  }
}

// Token parity between tokens.css and Theme.swift.
const tokensPath = path.join(web, "tokens.css");
const themePath = path.join(root, "Theme.swift");
if (fs.existsSync(tokensPath) && fs.existsSync(themePath)) {
  const css = fs.readFileSync(tokensPath, "utf8");
  const swift = fs.readFileSync(themePath, "utf8");
  const cssVar = (n) => { const m = new RegExp(`--${n}:\\s*([\\d.]+)(px|s)`).exec(css); return m && +m[1]; };
  const swiftLet = (re) => { const m = re.exec(swift); return m && +m[1]; };
  for (const k of ["card", "block", "tile", "row", "mark"]) {
    const a = cssVar(`r-${k}`), b = swiftLet(new RegExp(`static let ${k}: CGFloat = ([\\d.]+)`));
    if (a !== b) problems.push(`tokens: --r-${k} is ${a}, Corner.${k} is ${b}`);
  }
  for (const [k, n] of [["quick", "quick"], ["standard", "standard"], ["slow", "slow"], ["leave", "leave"], ["arrive", "arrive"]]) {
    const a = cssVar(`t-${k}`), b = swiftLet(new RegExp(`static let ${n} = Animation\\.\\w+\\(duration: ([\\d.]+)`));
    if (a !== b) problems.push(`tokens: --t-${k} is ${a}s, Motion.${n} is ${b}s`);
  }
  for (const k of ["leave", "arrive", "quick", "wait"]) {
    const a = cssVar(`t-${k}`), b = swiftLet(new RegExp(`static let ${k}${k === "wait" ? "" : "Time"}: TimeInterval = ([\\d.]+)`));
    if (a !== b) problems.push(`tokens: --t-${k} is ${a}s, Motion.${k}${k === "wait" ? "" : "Time"} is ${b}s`);
  }
  {
    const a = cssVar("pad-x"), b = swiftLet(/static let side: CGFloat = ([\d.]+)/);
    if (a !== b) problems.push(`tokens: --pad-x is ${a}, Space.side is ${b}`);
  }
  {
    const a = cssVar("edge-swipe"), b = swiftLet(/static let edgeSwipe: CGFloat = ([\d.]+)/);
    if (a !== b) problems.push(`tokens: --edge-swipe is ${a}, Space.edgeSwipe is ${b}`);
  }
}

// Composer and Overview share row, mark, output and type sizes on each platform.
{
  const appCss = path.join(web, "app.css"), overview = path.join(root, "PaneOverviewView.swift");
  if (fs.existsSync(appCss) && fs.existsSync(overview)) {
    const app = fs.readFileSync(appCss, "utf8");
    const swift = fs.readFileSync(overview, "utf8");
    const between = (src, a, b) => { const i = src.indexOf(a); const j = i < 0 ? -1 : src.indexOf(b, i); return i < 0 || j < 0 ? "" : src.slice(i, j); };
    const row = between(swift, "private enum StepRow {", "private func progressBody(");
    const line = between(swift, "private func progressStepRow(", "// MARK: 3.");
    const [shared, catalyst, ios] = row.split(/#if targetEnvironment\(macCatalyst\)|#else|#endif/);
    const names = { row: "height", glyph: "glyph", font: "font", mark: "mark" };
    const block = (re) => { const m = re.exec(app); return m ? m[1] : ""; };
    const vars = (b) => Object.fromEntries([...b.matchAll(/--(step-[a-z-]+):\s*([\d.]+)px/g)].map((m) => [m[1], +m[2]]));
    const phone = vars(block(/:root\s*\{([^}]*--step-row[^}]*)\}/));
    const mac = Object.assign({}, phone, vars(block(/html\[data-platform="mac"\]\s*\{([^}]*--step-font[^}]*)\}/)));
    for (const [key, name] of Object.entries(names)) {
      if (!line.includes("StepRow." + name)) problems.push("progress: unused native StepRow." + name);
      for (const [platform, css, branch] of [["Mac", mac, catalyst], ["iOS", phone, ios]]) {
        const value = new RegExp("static let " + name + ": CGFloat = ([0-9.]+)").exec(shared + branch);
        if (!value || css["step-" + key] !== +value[1])
          problems.push(`progress: ${platform} --step-${key} (${css["step-" + key]}) must match StepRow.${name} (${value?.[1]})`);
      }
    }
    if (!/StepGlyph\(step: step, size: StepRow.glyph\)/.test(line))
      problems.push("progress: draw the native step's state with StepGlyph");
    for (const f of jsFiles) {
      const file = path.join(web, f);
      const base = path.basename(f);
      const lines = readLines(file);
      let owner = "";
      lines.forEach((l, i) => {
        const fn = /^\s*(?:export\s+)?function (\w+)\(/.exec(l);
        if (fn) owner = fn[1];
        if (/class=\\?"progress-(?:title|chip)/.test(l) && !((base === "app.js" || base === "phases.ts") && owner === "progressRowHtml"))
          report(file, i + 1, l, "a second progress renderer: draw steps with progressRowHtml (the Overview's card), not your own");
      });
    }
  }
}

// Mac type: comfortable desktop scale replacing the old blanket 0.8x
// rule (Mac 15/13.5/12/13/13 px vs iOS 16/15/13/13.5/14 px), synced with ComposerMetrics on Mac.
const appCssPath = path.join(web, "app.css");
if (fs.existsSync(appCssPath)) {
  const app = fs.readFileSync(appCssPath, "utf8");
  const block = (re) => { const m = re.exec(app); return m ? m[1] : ""; };
  const sizes = (b) => Object.fromEntries([...b.matchAll(/--(font-[a-z]+):\s*(?:calc\()?([\d.]+)px/g)].map((m) => [m[1], +m[2]]));
  const phone = sizes(block(/:root\s*\{([\s\S]*?)\n\}/)), mac = sizes(block(/html\[data-platform="mac"\]\s*\{([\s\S]*?)\n\}/));
  const MAC_WANT = { "font-body": 15, "font-ui": 13.5, "font-sub": 12, "font-code": 13, "font-table": 13 };
  for (const [k, want] of Object.entries(MAC_WANT)) {
    if (k in mac && mac[k] !== want)
      problems.push(`tokens: Mac --${k} is ${mac[k]}px, DESIGN.md expects ${want}px (iPhone ${phone[k] ?? "?"}px)`);
  }
  const composerPath = path.join(root, "Composer.swift");
  if (fs.existsSync(composerPath) && Object.keys(mac).length) {
    const comp = fs.readFileSync(composerPath, "utf8");
    const macBlock = /enum ComposerMetrics\s*\{\s*#if targetEnvironment\(macCatalyst\)([\s\S]*?)#else/.exec(comp)?.[1] || "";
    if (macBlock) {
      for (const [swiftKey, cssKey] of [["baseFont", "font-body"], ["uiFont", "font-ui"], ["subFont", "font-sub"]]) {
        const m = new RegExp(`static let ${swiftKey}: CGFloat = ([\\d.]+)`).exec(macBlock);
        if (m && cssKey in mac && +m[1] !== mac[cssKey])
          problems.push(`tokens: Mac ComposerMetrics.${swiftKey} (${m[1]}) must match app.css --${cssKey} (${mac[cssKey]})`);
      }
    }
  }
}

// Shared Web motion layer (DESIGN.md "Motion"): every in-app HTML entry loads motion.js before its
// page script, and managed floating overlays route visibility through SwarmMotion.present(...)
// instead of snapping `.hidden = ...` directly.
{
  for (const [htmlName, pageScript] of [
    ["index.html", "app.js"],
    ["pages.html", "pages.js"],
    ["channels.html", "channels.js"],
  ]) {
    const htmlPath = path.join(web, htmlName);
    if (!fs.existsSync(htmlPath)) continue;
    const html = fs.readFileSync(htmlPath, "utf8");
    const motionIdx = html.indexOf('src="motion.js"');
    const pageIdx = html.indexOf(`src="${pageScript}"`);
    if (motionIdx < 0 || (pageIdx >= 0 && motionIdx > pageIdx)) {
      problems.push(`Web/${htmlName}: must load motion.js before ${pageScript} (shared SwarmMotion layer)`);
    }
  }
  const RAW_OVERLAY_HIDDEN = /\b(?:dropRing|connPill|msgContextMenu|gcard)\s*\.\s*hidden\s*=/;
  for (const name of jsFiles.filter((f) => f !== "motion.js")) {
    const file = path.join(web, name);
    readLines(file).forEach((line, i) => {
      if (line.includes("design-lint: allow") || isCommentLine(line, "js")) return;
      const code = stripInlineComment(line, "js");
      if (RAW_OVERLAY_HIDDEN.test(code)) {
        report(file, i + 1, line, "raw `.hidden =` toggle on a floating overlay: use SwarmMotion.present(el, open, variant)");
      }
    });
  }
}

return problems;
}

if (require.main === module) {
  const problems = lint();
  if (problems.length) {
    console.error(problems.join("\n"));
    console.error(`\n${problems.length} design-lint problem(s). Tokens: Swarm/Web/tokens.css and Swarm/Theme.swift; rules: app/DESIGN.md.`);
    process.exit(1);
  }
  console.log("design-lint: ok");
}

module.exports = { lint };
