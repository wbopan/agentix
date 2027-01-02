#!/usr/bin/env node
// Unit tests for app/scripts/design-lint.js.
// Verifies every guardrail catches regressions and stays quiet on valid shared components.
//
//   node app/scripts/design-lint-tests.js
"use strict";
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { lint } = require("./design-lint.js");

function runFixture(files, extraOpts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "design-lint-test-"));
  try {
    const swarmRoot = dir;
    const root = path.join(dir, "ios", "Swarm");
    const web = path.join(root, "Web");
    fs.mkdirSync(web, { recursive: true });
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(dir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, "utf8");
    }
    return lint({ root, web, swarmRoot, ...extraOpts });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const cases = [
  {
    name: "blocks the Chats button as an SF Symbol",
    files: { "ios/Swarm/Bar.swift": "Button { nav.toggle() } label: { RoundIcon(symbol: \"bubble.left.and.bubble.right\") }\n" },
    expect: /use RoundIcon\(glyph:/,
  },
  {
    name: "allows the drawn bar glyphs",
    files: { "ios/Swarm/Bar.swift": "Button { nav.toggle() } label: { RoundIcon(glyph: .chats) }\nRoundIcon(symbol: \"chevron.left\")\n" },
    expectCount: 0,
  },
  {
    name: "blocks a drawer shadow drawn on the sliding page itself",
    files: { "ios/Swarm/Root.swift": "Detail()\n    .shadow(color: .black.opacity(0.18 * leftProgress), radius: 24)\n" },
    expect: /use \.depthShadow/,
  },
  {
    name: "blocks dimming the card that slides over the drawer",
    files: { "ios/Swarm/Root.swift": "Color.black.opacity(0.08 * leftProgress)\n    .hitArea(.rect)\n" },
    expect: /stays paper/,
  },
  {
    name: "allows the drawer depth tokens",
    files: { "ios/Swarm/Root.swift": "DrawerCard(radius: r).fill(Color.paper).depthShadow(edgeProgress, toward: .leading)\n" },
    expectCount: 0,
  },
  {
    name: "blocks restyling the agent span outside tokens.css",
    files: { "ios/Swarm/Web/app.css": ".turn-source .member-ref { background: none; padding: 0; }\n" },
    expect: /restyles the agent span/,
  },
  {
    name: "allows sizing the agent span in a place",
    files: { "ios/Swarm/Web/app.css": ".progress-named .member-ref { height: 26px; padding: 0 9px 0 4px; }\n.member-ref-icon { width: 18px; }\n" },
    expectCount: 0,
  },
  {
    name: "blocks a page drawing a mark and a name by hand",
    files: { "ios/Swarm/Web/channels.js": "const chip = (id, size) => `<span class=\"chip\">${mark(id, size)}${esc(nameOf(id))}</span>`;\n" },
    expect: /mark and name drawn by hand/,
  },
  {
    name: "blocks a native mark and name in a capsule of its own",
    files: { "ios/Swarm/Card.swift": "HStack {\n    AgentIcon(look: look, size: 20)\n    Text(name)\n}\n.background(Color(.tertiarySystemFill), in: Capsule())\n" },
    expect: /use AgentSpan/,
  },
  {
    name: "blocks agentText without its capsule renderer",
    files: { "ios/Swarm/Row.swift": "model.agentText(line, size: 13)\n    .font(.ui(size: 13))\n" },
    expect: /without \.agentSpans\(\)/,
  },
  {
    name: "allows agentText with agentSpans",
    files: { "ios/Swarm/Row.swift": "model.agentText(line, size: 13)\n    .font(.ui(size: 13))\n    .agentSpans()\n" },
    expectCount: 0,
  },
  {
    name: "blocks Composer step sizing drifting from the Overview",
    files: {
      "ios/Swarm/PaneOverviewView.swift": "private enum StepRow {\nstatic let mark: CGFloat = 24\n}\nprivate func progressBody() {}\n",
      "ios/Swarm/Web/app.css": ":root { --step-row: 36px; --step-mark: 22px; }\n",
    },
    expect: /iOS --step-mark \(22\) must match StepRow.mark \(24\)/,
  },
  {
    name: "blocks a second progress renderer outside progressRowHtml",
    files: {
      "ios/Swarm/PaneOverviewView.swift": "",
      "ios/Swarm/Web/app.css": "",
      "ios/Swarm/Web/pages.js": 'function stepHtml(s) { return `<span class="progress-title">${s}</span>`; }\n',
    },
    expect: /a second progress renderer/,
  },
  {
    name: "blocks a horizontal progress bar inside Overview or Agent Detail checklists",
    files: {
      "ios/Swarm/PaneOverviewView.swift":
        "private enum StepRow {\nstatic let glyph: CGFloat = 16\n#if os(macOS)\nstatic let height: CGFloat = 30\nstatic let font: CGFloat = 14\nstatic let mark: CGFloat = 20\n#else\nstatic let height: CGFloat = 36\nstatic let font: CGFloat = 16\nstatic let mark: CGFloat = 24\n#endif\n}\n" +
        "private func progressBody(_ progress: WorkProgress) -> some View {\n  GeometryReader { _ in Capsule().fill(Color.green) }\n}\n" +
        "private func progressStepRow(_ step: WorkProgress.Step) -> some View {\n  StepGlyph(step: step, size: StepRow.glyph)\n  Text(step.title).font(.system(size: StepRow.font)).frame(width: StepRow.mark, minHeight: StepRow.height)\n}\n// MARK: 3.\n",
      "ios/Swarm/AgentDetail/TraceExplorerView.swift":
        "private func activeChecklistCard(_ steps: [WorkProgress.Step]) -> some View {\n  GeometryReader { _ in Capsule().fill(Color.green) }\n}\n",
      "ios/Swarm/Web/app.css":
        ":root { --step-row: 36px; --step-font: 16px; --step-glyph: 16px; --step-mark: 24px; }\n" +
        'html[data-platform="mac"] { --step-row: 30px; --step-font: 14px; --step-mark: 20px; }\n',
    },
    expectCount: 2,
    expect: /must not render a horizontal progress bar/,
  },
  {
    name: "allows plain Overview and Agent Detail checklists without progress bars",
    files: {
      "ios/Swarm/PaneOverviewView.swift":
        "private enum StepRow {\nstatic let glyph: CGFloat = 16\n#if os(macOS)\nstatic let height: CGFloat = 30\nstatic let font: CGFloat = 14\nstatic let mark: CGFloat = 20\n#else\nstatic let height: CGFloat = 36\nstatic let font: CGFloat = 16\nstatic let mark: CGFloat = 24\n#endif\n}\n" +
        "private func progressBody(_ progress: WorkProgress) -> some View {\n  VStack(spacing: 0) { ForEach(progress.groups.flatMap(\\.steps)) { progressStepRow($0) } }\n}\n" +
        "private func progressStepRow(_ step: WorkProgress.Step) -> some View {\n  StepGlyph(step: step, size: StepRow.glyph)\n  Text(step.title).font(.system(size: StepRow.font)).frame(width: StepRow.mark, minHeight: StepRow.height)\n}\n// MARK: 3.\n",
      "ios/Swarm/AgentDetail/TraceExplorerView.swift":
        "private func activeChecklistCard(_ steps: [WorkProgress.Step]) -> some View {\n  VStack(alignment: .leading, spacing: 6) { Text(\"Current Checklist\") }\n}\n",
      "ios/Swarm/Web/app.css":
        ":root { --step-row: 36px; --step-font: 16px; --step-glyph: 16px; --step-mark: 24px; }\n" +
        'html[data-platform="mac"] { --step-row: 30px; --step-font: 14px; --step-mark: 20px; }\n',
    },
    expectCount: 0,
  },
  {
    name: "blocks duplicate CSS .spinner definition outside tokens.css",
    files: { "ios/Swarm/Web/pages.css": ".spinner { border: 2px solid #000; animation: foo 1s infinite; }\n" },
    expect: /custom \.spinner definition outside tokens\.css/,
  },
  {
    name: "allows .spinner offscreen pause override in app.css",
    files: { "ios/Swarm/Web/app.css": ".badge-spin.paused .spinner { animation-play-state: paused; }\n" },
    expectCount: 0,
  },
  {
    name: "blocks CSS rotation @keyframes outside tokens.css",
    files: { "ios/Swarm/Web/pages.css": "@keyframes spin { to { transform: rotate(360deg); } }\n" },
    expect: /rotation @keyframes outside tokens\.css/,
  },
  {
    name: "blocks CSS border-ring spinner",
    files: { "ios/Swarm/Web/pages.css": ".loader { border-radius: 50%; border-top-color: var(--ink3); }\n" },
    expect: /hand-rolled CSS ring spinner/,
  },
  {
    name: "blocks inline SVG spoke spinner in JS",
    files: { "ios/Swarm/Web/app.js": 'const s = `<rect x="10" y="1" transform="rotate(45 12 12)"/>`;\n' },
    expect: /hand-drawn SVG spinner spokes/,
  },
  {
    name: "blocks UIActivityIndicatorView outside Icons.swift",
    files: { "ios/Swarm/OtherView.swift": "let x = UIActivityIndicatorView(style: .medium)\n" },
    expect: /UIActivityIndicatorView outside Icons\.swift/,
  },
  {
    name: "blocks Canvas spinner outside the badge files and TrajectoryTimelineView.swift",
    files: { "ios/Swarm/PaneOverviewView.swift": "Canvas { g, size in }\n" },
    expect: /Canvas outside BadgeMark\.swift\/Marks\.swift\/TrajectoryTimelineView\.swift/,
  },
  {
    name: "allows Canvas in BadgeMark.swift and TrajectoryTimelineView.swift",
    files: {
      "ios/Swarm/BadgeMark.swift": "Canvas { g, size in }\n",
      "ios/Swarm/AgentDetail/TrajectoryTimelineView.swift": "Canvas { g, size in }\n",
    },
    expectCount: 0,
  },
  {
    // Swarm/Marks is compiled into the notification extension too; it is checked like the rest.
    name: "blocks mark code in a Swarm subfolder, allows it in Marks.swift",
    files: {
      "ios/Swarm/Marks/MessageSender.swift": "let c = Badge.autoInk(id)\n",
      "ios/Swarm/Marks/Marks.swift": "let c = Badge.autoInk(id)\nCanvas { g, size in }\n",
    },
    expectCount: 1,
    expect: /MessageSender\.swift.*makes an agent's mark/,
  },
  {
    // Marks follow the agent's id: a walk past teammates' colors repainted agents on a restart or a new parent.
    name: "blocks a palette walk where marks are decided",
    files: {
      "ios/Swarm/Icons.swift": "let first = Badge.palette[Badge.hash(m.name) % 9]\nlet hex = Look.autoColor(m.name)\n",
    },
    expectCount: 1,
    expect: /Icons\.swift.*picks a badge part here/,
  },
  {
    name: "blocks continuous Swift rotation animation",
    files: { "ios/Swarm/OtherView.swift": "Image(systemName: \"circle\").rotationEffect(.degrees(360)).animation(.linear.repeatForever(), value: a)\n" },
    expect: /continuous rotation animation/,
  },
  {
    name: "blocks avatar badge markup outside badge.js",
    files: { "ios/Swarm/Web/app.js": 'const h = `<i class="badge-ask"></i>`;\n' },
    expect: /avatar badge markup outside the badge module/,
  },
  {
    name: "allows avatar badge markup inside badge.js",
    files: { "ios/Swarm/Web/badge.js": 'const h = `<i class="badge-ask"></i>`;\n' },
    expectCount: 0,
  },
  {
    name: "blocks centered .turn-source attribution in app.css",
    files: { "ios/Swarm/Web/app.css": ".turn-source { display: flex; justify-content: center; }\n" },
    expect: /turn source attribution stays left-aligned/,
  },
  {
    name: "allows clock time in centered .time-sep",
    files: { "ios/Swarm/Web/app.js": 'const s = `<div class="time-sep">${formatClock(ts)}</div>`;\n' },
    expectCount: 0,
  },
  {
    name: "blocks middle dot and full-width pipe in UI strings",
    files: { "ios/Swarm/InfoView.swift": 'Text("Done · 3m")\n' },
    expect: /middle dot/,
  },
  {
    name: "blocks spaced vertical bar separator in UI Text",
    files: { "ios/Swarm/InfoView.swift": 'Text("Running | 3m")\n' },
    expect: /vertical bar separator/,
  },
  {
    name: "allows pipe inside non-UI task id",
    files: { "ios/Swarm/InfoView.swift": '.task(id: "\\(id)|\\(state)") { }\n' },
    expectCount: 0,
  },
  {
    name: "blocks instructional UI copy",
    files: { "ios/Swarm/InfoView.swift": 'Text("Tap to open details")\n' },
    expect: /instructional UI copy/,
  },
  {
    name: "blocks hardcoded machine name in Swift/TS production code",
    opts: { hardcodedMachines: "work-laptop,cloud-vm" },
    files: {
      "ios/Swarm/API.swift": 'static let defaultNode = "work-laptop"\n',
      "runner-ts/src/runner.ts": 'const DEFAULT_HOST = "cloud-vm";\n',
    },
    expectCount: 2,
    expect: /hardcoded machine name/,
  },
  {
    name: "allows machine name in comments",
    opts: { hardcodedMachines: "work-laptop,dev-mac,cloud-vm" },
    files: {
      "ios/Swarm/API.swift": "// work-laptop historical note\n",
      "runner-ts/src/runner.ts": "/* Example: Run on dev-mac */\n// cloud-vm note\n",
    },
    expectCount: 0,
  },
  {
    name: "blocks hardcoded agent id and non-empty board.post recipient",
    files: {
      "swarmd/src/hub.ts": 'this.board.post("agentix", "app-bugs", "bug", "body", ["agentix-lead"]);\n',
    },
    expect: /hardcoded board\.post recipient/,
  },
  {
    name: "allows empty recipient list in app-bugs board.post",
    files: {
      "swarmd/src/hub.ts": 'this.board.post("agentix", "app-bugs", "bug", "body", []);\n',
    },
    expectCount: 0,
  },
  {
    name: "blocks per-conversation observed dict in AppModel.swift",
    files: {
      "ios/Swarm/AppModel.swift": "var details: [String: SessionDetail] = [:]\n",
    },
    expect: /use Keyed/,
  },
  {
    name: "allows @ObservationIgnored dict in AppModel.swift",
    files: {
      "ios/Swarm/AppModel.swift": "@ObservationIgnored var details: [String: SessionDetail] = [:]\n",
    },
    expectCount: 0,
  },
  {
    name: "blocks an @id pattern that drifted from the one every reader uses",
    files: { "ios/Swarm/Web/app.js": "const AGENT_ID_RE = /(^|[^\\w@./&#-])(`?)@([A-Za-z][\\w-]*[A-Za-z0-9])\\2/g;\n" },
    expect: /@id pattern drifted/,
  },
  {
    name: "allows the shared @id pattern",
    files: { "ios/Swarm/Web/app.js": "const AGENT_ID_RE = /(^|[^A-Za-z0-9_@./&#-])(`?)@([A-Za-z0-9](?:[A-Za-z0-9_-]*[A-Za-z0-9])?)\\2/g;\nconst M = /@([A-Za-z0-9](?:[A-Za-z0-9_-]*[A-Za-z0-9])?)/y;\n" },
    expectCount: 0,
  },
  {
    name: "blocks Mac typography regressing to cramped 0.8x sizes or drifting from ComposerMetrics",
    files: {
      "ios/Swarm/Web/app.css": ":root {\n  --font-body: 16px;\n  --font-code: 13.5px;\n}\nhtml[data-platform=\"mac\"] {\n  --font-body: 13px;\n  --font-code: 10px;\n}\n",
      "ios/Swarm/ComposerModel.swift": "enum ComposerMetrics {\n#if os(macOS)\n  static let baseFont: CGFloat = 15\n#else\n  static let baseFont: CGFloat = 17\n#endif\n}\n",
    },
    expectCount: 3,
    expect: /Mac --font-code is 10px, DESIGN\.md expects 13px/,
  },
  {
    name: "allows the approved Mac desktop typography scale paired with ComposerMetrics",
    files: {
      "ios/Swarm/Web/app.css": ":root {\n  --font-body: 16px;\n  --font-ui: 15px;\n  --font-sub: 13px;\n  --font-code: 13.5px;\n  --font-table: 14px;\n}\nhtml[data-platform=\"mac\"] {\n  --font-body: 15px;\n  --font-ui: 13.5px;\n  --font-sub: 12px;\n  --font-code: 13px;\n  --font-table: 13px;\n}\n",
      "ios/Swarm/ComposerModel.swift": "enum ComposerMetrics {\n#if os(macOS)\n  static let baseFont: CGFloat = 15\n  static let uiFont: CGFloat = 13.5\n  static let subFont: CGFloat = 12\n#else\n  static let baseFont: CGFloat = 17\n  static let uiFont: CGFloat = 15\n  static let subFont: CGFloat = 13\n#endif\n}\n",
    },
    expectCount: 0,
  },
  {
    name: "blocks in-app HTML entry missing motion.js before its page script",
    files: {
      "ios/Swarm/Web/channels.html": '<script src="channels.js"></script>\n',
    },
    expect: /must load motion\.js before channels\.js/,
  },
  {
    name: "blocks raw .hidden toggle on managed floating overlays outside motion.js",
    files: {
      "ios/Swarm/Web/channels.js": "gcard.hidden = !open;\n",
      "ios/Swarm/Web/app.js": "connPill.hidden = !text;\n",
    },
    expectCount: 2,
    expect: /use SwarmMotion\.present/,
  },
  {
    name: "allows SwarmMotion.present for managed floating overlays",
    files: {
      "ios/Swarm/Web/channels.html": '<script src="motion.js"></script>\n<script src="channels.js"></script>\n',
      "ios/Swarm/Web/channels.js": 'window.SwarmMotion?.present(gcard, open, "pop");\n',
      "ios/Swarm/Web/app.js": 'window.SwarmMotion?.present(connPill, Boolean(text), "pill");\n',
    },
    expectCount: 0,
  },
  {
    name: "blocks bare withAnimation without a Motion token",
    files: { "ios/Swarm/Sheet.swift": "Button(\"Next\") { withAnimation { index += 1 } }\n" },
    expect: /bare withAnimation/,
  },
  {
    name: "blocks unstable UUID() inside SwiftUI .id(...)",
    files: { "ios/Swarm/List.swift": "RowView().id(UUID())\n" },
    expect: /unstable UUID\(\) inside \.id/,
  },
  {
    name: "allows Motion tokens and stable identities in SwiftUI",
    files: { "ios/Swarm/Sheet.swift": "Button(\"Next\") { withAnimation(Motion.standard) { index += 1 } }\nRowView().id(row.id)\n" },
    expectCount: 0,
  },
  {
    name: "blocks raw FeedbackGenerator and sensoryFeedback outside Haptics.swift",
    files: {
      "ios/Swarm/OtherView.swift": "let g = UIImpactFeedbackGenerator(style: .light)\nText(\"x\").sensoryFeedback(.impact, trigger: t)\n",
    },
    expectCount: 2,
    expect: /route tactile feedback through Haptics\.swift/,
  },
  {
    name: "allows FeedbackGenerator inside Haptics.swift and semantic Haptics calls elsewhere",
    files: {
      "ios/Swarm/Haptics.swift": "private static let light = UIImpactFeedbackGenerator(style: .light)\n",
      "ios/Swarm/OtherView.swift": "Button(\"Pick\") { Haptics.selection() }\n",
    },
    expectCount: 0,
  },
  {
    name: "blocks CSS corner-shape: squircle in Web style sheets while allowing explanatory comments",
    files: {
      "ios/Swarm/Web/corners.css": "/* Never use corner-shape: squircle */\n@supports (corner-shape: squircle) {\n  .user-card { corner-shape: squircle; }\n}\n",
    },
    expectCount: 2,
    expect: /CSS corner-shape: squircle halves visual corner roundness/,
  },
  {
    name: "blocks Mac-only corner radius overrides in tokens.css and #if splits in Theme.swift Corner",
    files: {
      "ios/Swarm/Web/tokens.css": ":root {\n  --r-card: 24px; --r-bubble: 22px; --r-block: 14px; --r-tile: 12px; --r-row: 10px; --r-mark: 5px;\n  --t-quick: .15s; --t-standard: .2s; --t-slow: .3s; --t-leave: .15s; --t-arrive: .2s; --t-wait: 1s;\n  --pad-x: 16px; --edge-swipe: 56px;\n}\nhtml[data-platform=\"mac\"] {\n  --r-card: 18px;\n}\n",
      "ios/Swarm/Theme.swift": "enum Corner {\n#if !os(macOS)\n  static let card: CGFloat = 24\n  static let bubble: CGFloat = 22\n  static let block: CGFloat = 14\n  static let tile: CGFloat = 12\n  static let row: CGFloat = 10\n  static let mark: CGFloat = 5\n#else\n  static let card: CGFloat = 18\n#endif\n  static func icon(_ s: CGFloat) -> CGFloat { s }\n}\nenum Motion {\n  static let quick = Animation.easeOut(duration: 0.15)\n  static let standard = Animation.snappy(duration: 0.2)\n  static let slow = Animation.snappy(duration: 0.3)\n  static let leave = Animation.easeIn(duration: 0.15)\n  static let arrive = Animation.easeOut(duration: 0.2)\n  static let leaveTime: TimeInterval = 0.15\n  static let arriveTime: TimeInterval = 0.2\n  static let quickTime: TimeInterval = 0.15\n  static let wait: TimeInterval = 1\n}\nenum Space {\n  static let side: CGFloat = 16\n  static let edgeSwipe: CGFloat = 56\n}\n",
    },
    expectCount: 2,
    expect: /tokens: Mac tokens\.css must not override --r-card/,
  },
  {
    name: "detects unified Corner token parity drift between tokens.css and Theme.swift",
    files: {
      "ios/Swarm/Web/tokens.css": ":root {\n  --r-card: 24px; --r-bubble: 22px; --r-block: 14px; --r-tile: 12px; --r-row: 10px; --r-mark: 5px;\n  --t-quick: .15s; --t-standard: .2s; --t-slow: .3s; --t-leave: .15s; --t-arrive: .2s; --t-wait: 1s;\n  --pad-x: 16px; --edge-swipe: 56px;\n}\n",
      "ios/Swarm/Theme.swift": "enum Corner {\n  static let card: CGFloat = 18\n  static let bubble: CGFloat = 22\n  static let block: CGFloat = 14\n  static let tile: CGFloat = 12\n  static let row: CGFloat = 10\n  static let mark: CGFloat = 5\n  static func icon(_ s: CGFloat) -> CGFloat { s }\n}\nenum Motion {\n  static let quick = Animation.easeOut(duration: 0.15)\n  static let standard = Animation.snappy(duration: 0.2)\n  static let slow = Animation.snappy(duration: 0.3)\n  static let leave = Animation.easeIn(duration: 0.15)\n  static let arrive = Animation.easeOut(duration: 0.2)\n  static let leaveTime: TimeInterval = 0.15\n  static let arriveTime: TimeInterval = 0.2\n  static let quickTime: TimeInterval = 0.15\n  static let wait: TimeInterval = 1\n}\nenum Space {\n  static let side: CGFloat = 16\n  static let edgeSwipe: CGFloat = 56\n}\n",
    },
    expectCount: 1,
    expect: /tokens: --r-card is 24, Corner\.card is 18/,
  },
];

for (const tc of cases) {
  const problems = runFixture(tc.files, tc.opts);
  if (tc.expectCount !== undefined) {
    assert.strictEqual(problems.length, tc.expectCount, `${tc.name}: expected ${tc.expectCount} problems, got ${problems.length}: ${problems.join(" | ")}`);
  } else {
    assert(problems.length > 0, `${tc.name}: expected lint failure, got 0 problems`);
  }
  if (tc.expect) {
    assert(problems.some((p) => tc.expect.test(p)), `${tc.name}: expected ${tc.expect}, got: ${problems.join(" | ")}`);
  }
}
console.log(`design-lint tests: ${cases.length} passed`);
