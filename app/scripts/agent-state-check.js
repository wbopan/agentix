#!/usr/bin/env node
// Every agent mark reads one state: AppModel.agentState (rules in Swarm/AgentStates.swift). This
// fails when a view or a page payload works a state out of a member row or a session summary on
// its own again, which is how the same agent ended up working in one place and idle in another.
// It also checks that every place names an agent by its label, never its id (see NAME_RULES).
// With swiftc on PATH (the build Mac), it also runs scripts/agent-states-tests.swift and
// scripts/palette-rank-tests.swift.
//
//   node app/scripts/agent-state-check.js
"use strict";
const fs = require("fs");
const path = require("path");
const os = require("os");
const { execFileSync } = require("child_process");

const dir = path.resolve(__dirname, "../Swarm");
// Where state may be read from the raw copies: the store and its feeders, and structural uses
// (a member that is gone: archived in the menu, laid out gray in Looks).
const ALLOWED = new Set(["AgentStates.swift", "AppModel.swift", "Models.swift", "API.swift"]);
const RULES = [
  [/AgentState\((member|peer|session):/, "build AgentState from a row: ask model.agentState"],
  [/AgentState\.live\(/, "derive a live state: ask model.agentState"],
  [/\.state\s*[!=]=\s*"(working|asking|waiting)"/, "compare a peer's raw state: ask model.agentState"],
  [/"state":\s*(m|member|p|peer)\.state\b/, "send a peer's raw state to a page: use serializePeer(state:)"],
  [/(\bsummary|\bcoord|\bs|\$0)\??\.(working|waitingOnYou)\s*(==|\?|\|\||&&|\))/, "read a session's working flag for a mark: ask model.agentState"],
  [/state:\s*nil\b/, "draw an agent without its state"],
];
const problems = [];
for (const f of fs.readdirSync(dir).filter((f) => f.endsWith(".swift"))) {
  if (ALLOWED.has(f)) continue;
  fs.readFileSync(path.join(dir, f), "utf8").split("\n").forEach((line, i) => {
    if (/^\s*\/\//.test(line)) return;
    for (const [re, why] of RULES) if (re.test(line)) problems.push(`${f}:${i + 1}: ${why}\n    ${line.trim()}`);
  });
}
if (problems.length) {
  console.error(`agent state check: ${problems.length} place(s) work out a state on their own:\n` + problems.join("\n"));
  process.exit(1);
}
console.log("agent state lint: PASSED");

// Every agent is called by one name: Member.label (the user's rename, the board's name, its brief title,
// and only then its id), AppModel.agentLabel for an id alone, `label` on pages. the user never knows the
// ids, and banners, map labels and mentions showed them (2026-11-30). This fails when a view shows a
// member's id (`name`) or a runner-made title (which carries the id) as text again.
const NAME_RULES = [
  [/\b(Text|Button|Label)\((m|member|w|worker)\.name\b(?!\s*[!=]=)/, "show a member's id: use .label"],
  [/\\\((m|member|item|w)\.(name|agent)\)( [a-z]|"\))/, "put a member's id in copy: use .label or model.agentLabel"],
  [/Text\([^)]*\b(item|primary)\.title\b/, "show the runner's attention title (it names the agent by id): use attentionTitle"],
];
const WEB_NAME_RULES = [
  [/>\$\{(k\.|kit\(\)\.)?esc\((m|member|nd|it|who)\.name\)\}</, "show a member's id as text: use .label"],
  [/aria-label="\$\{(k\.)?esc\((m|member|nd)\.name\)\}"/, "read a member's id aloud: use .label"],
  [/(title|insert)\s*=\s*`@\$\{it\.name\}/, "complete a member by its id: show and insert its label"],
  [/labelLines\(nm\b/, "size a map label from the id: use the member's label"],
];
const nameProblems = [];
for (const f of fs.readdirSync(dir).filter((f) => f.endsWith(".swift"))) {
  if (f === "Models.swift" || f === "AppModel.swift") continue;
  fs.readFileSync(path.join(dir, f), "utf8").split("\n").forEach((line, i) => {
    if (/^\s*\/\//.test(line)) return;
    for (const [re, why] of NAME_RULES) if (re.test(line)) nameProblems.push(`${f}:${i + 1}: ${why}\n    ${line.trim()}`);
  });
}
// The pages' scripts: Web/*.js written by hand and the TypeScript in frontend/src that builds the rest
// (bundles generated from it are not read).
const web = path.join(dir, "Web");
const frontendSrc = path.resolve(dir, "../../frontend/src");
const webSources = [
  ...fs.readdirSync(web).filter((f) => f.endsWith(".js")).map((f) => path.join(web, f))
    .filter((f) => !fs.readFileSync(f, "utf8").startsWith("// Generated from frontend/src")),
  ...(fs.existsSync(frontendSrc) ? fs.readdirSync(frontendSrc, { recursive: true }).filter((f) => /\.tsx?$/.test(f)).map((f) => path.join(frontendSrc, f)) : []),
];
for (const file of webSources) {
  const rel = path.relative(path.resolve(dir, "../.."), file);
  fs.readFileSync(file, "utf8").split("\n").forEach((line, i) => {
    if (/^\s*\/\//.test(line)) return;
    for (const [re, why] of WEB_NAME_RULES) if (re.test(line)) nameProblems.push(`${rel}:${i + 1}: ${why}\n    ${line.trim()}`);
  });
}
if (nameProblems.length) {
  console.error(`agent name check: ${nameProblems.length} place(s) show an agent's id:\n` + nameProblems.join("\n"));
  process.exit(1);
}
console.log("agent name lint: PASSED");

// Keyboard shortcuts (Swarm/Shortcuts.swift): no duplicate keybindings, and the user's decided bindings stay intact.
{
  const src = fs.readFileSync(path.join(dir, "Shortcuts.swift"), "utf8");
  const bindings = new Map();
  const seenKeys = new Map();
  const keyProblems = [];
  const re = /make\("([^"]+)",[^)]*?\.(?:general|chats|swarm|message),\s*("(?:[^"\\]|\\.)*"|\.[A-Za-z]+)(?:,\s*(\[[^\]]+\]|\.[A-Za-z]+))?/g;
  for (const m of src.matchAll(re)) {
    const [, id, rawKey, rawMods] = m;
    const mods = (rawMods || ".command").replace(/[\[\]\s]/g, "").split(",").filter(Boolean).sort().join("+");
    const combo = `${mods}:${rawKey}`;
    bindings.set(id, combo);
    if (seenKeys.has(combo)) keyProblems.push(`duplicate shortcut ${combo}: ${seenKeys.get(combo)} and ${id}`);
    else seenKeys.set(combo, id);
  }
  const expected = {
    commandCenter: '.command:"p"',
    showCommands: '.command+.shift:"p"',
    goToAgent: '.command:"o"',
    searchChats: '.command:"f"',
    members: '.command:"i"',
    pin: '.command+.option:"p"',
    rename: '.command+.shift:"r"',
    archive: '.command+.shift:"a"',
    copyID: '.command+.shift:"c"',
    closeTab: '.command:"w"',
  };
  for (const [id, want] of Object.entries(expected)) {
    if (bindings.get(id) !== want) keyProblems.push(`shortcut ${id}: expected ${want}, got ${bindings.get(id) || "missing"}`);
  }
  if (keyProblems.length) {
    console.error("shortcut check FAILED:\n  " + keyProblems.join("\n  "));
    process.exit(1);
  }
  console.log(`shortcut check: PASSED (${bindings.size} bindings)`);
}

// Every Copy ID goes through AgentFacts.copyableBoardID: nothing puts a raw board id on the pasteboard.
let bad = false;
for (const f of fs.readdirSync(dir).filter((f) => f.endsWith(".swift"))) {
  fs.readFileSync(path.join(dir, f), "utf8").split("\n").forEach((line, i) => {
    if (/Pasteboard/.test(line) && /\bboardID\(|boardIDs\[/.test(line)) {
      console.error(`${f}:${i + 1}: Copy ID must copy copyableBoardID (the @ mention), not the raw board id`);
      bad = true;
    }
  });
}
if (bad) process.exit(1);

// Pure 2-level Pin tree sidebar (flat-agent-model RFC): no Pinned/Recent/Section/Archived headers,
// and top-level pinned hosts with children fold from their row via RowFold / FoldControl.
{
  const tv = fs.readFileSync(path.join(dir, "ThreadsView.swift"), "utf8");
  const foldProblems = [];
  if (/\bfoldable\(\s*"Archived"/.test(tv)) foldProblems.push("Archived foldable section must not exist in flat pin sidebar");
  for (const t of ["Pinned", "Recent"]) if (new RegExp(`titled\\("${t}"`).test(tv)) foldProblems.push(`${t} section header must not exist in flat pin sidebar`);
  if (!/fold:[^\n]*RowFold\(/.test(tv)) foldProblems.push("a top-level pinned host with children lost its RowFold");
  for (const file of ["AgentMenu.swift", "Shortcuts.swift"]) {
    const src = fs.readFileSync(path.join(dir, file), "utf8");
    if (!src.includes("model.togglePin(id, pinned:")) foldProblems.push(file + ": Pin must use the shared default placement");
  }
  const api = fs.readFileSync(path.join(dir, "API.swift"), "utf8");
  if (!api.includes('["pin_default": true]')) foldProblems.push("Pin must request the current creator group from the hub");
  if (foldProblems.length) {
    console.error("sidebar fold check FAILED:\n  " + foldProblems.join("\n  "));
    process.exit(1);
  }
  console.log("sidebar fold check: PASSED");
}

// WKWebView scroll-indicator left-flash guards: pin LTR semantics, disable automatic
// scroll-indicator insets, skip zero-width adoption frames, and suppress vertical indicators during swaps.
{
  const hostSrc = fs.readFileSync(path.join(dir, "ChatWebHost.swift"), "utf8");
  const pagesSrc = fs.readFileSync(path.join(dir, "PagesWeb.swift"), "utf8");
  const indexHtml = fs.readFileSync(path.join(dir, "Web", "index.html"), "utf8");
  const scrollProblems = [];
  if (!/scroll\.semanticContentAttribute\s*=\s*\.forceLeftToRight/.test(hostSrc)) {
    scrollProblems.push("ChatWebHost.swift: must pin scroll.semanticContentAttribute = .forceLeftToRight");
  }
  if (!/scroll\.automaticallyAdjustsScrollIndicatorInsets\s*=\s*false/.test(hostSrc)) {
    scrollProblems.push("ChatWebHost.swift: must set scroll.automaticallyAdjustsScrollIndicatorInsets = false");
  }
  if (!/ScrollIndicatorPolicy\.canAdoptFrame\(target\)/.test(hostSrc)) {
    scrollProblems.push("ChatWebHost.swift: HostContainerView.adopt() must guard with ScrollIndicatorPolicy.canAdoptFrame(target)");
  }
  if (!/scrollIndicatorPolicy\.beginSwap\(\)/.test(hostSrc) || !/scrollIndicatorPolicy\.endSwap\(/.test(hostSrc)) {
    scrollProblems.push("ChatWebHost.swift: swap(to:) / endSwap() must suppress vertical scroll indicator via ScrollIndicatorPolicy");
  }
  if (!/showsVerticalScrollIndicator\s*=\s*false/.test(pagesSrc) || !/automaticallyAdjustsScrollIndicatorInsets\s*=\s*false/.test(pagesSrc)) {
    scrollProblems.push("PagesWeb.swift: PageWebHost must disable vertical scroll indicators and automatic indicator insets");
  }
  if (!/<html\b[^>]*\bdir="ltr"/.test(indexHtml)) {
    scrollProblems.push('Web/index.html: must declare dir="ltr" on <html>');
  }
  if (scrollProblems.length) {
    console.error("scroll indicator check FAILED:\n  " + scrollProblems.join("\n  "));
    process.exit(1);
  }
  console.log("scroll indicator lint: PASSED");
}

// iPhone right-drawer top-edge blur & horizontal-only clip guards:
// 1. MembersView must never re-introduce all-edges `.clipped`, which hard-slices scrolled content
//    and TopEdgeBlur at the status bar bottom (y ~= 62pt); use HorizontalBoundsClip instead.
// 2. MembersView.topBar and the standalone floating-bar phone pages (PhoneArtifactPage, PhoneFilePage,
//    PhoneReelPage) must render TopEdgeBlur behind their floating bars, and scrollable web pages in
//    the drawer must pass minTopClearance while extending into the top safe area.
{
  const stripComments = (src) =>
    src
      .split("\n")
      .filter((line) => !/^\s*\/\//.test(line))
      .map((line) => line.replace(/(^|[^:\\])\/\/.*$/, "$1"))
      .join("\n");
  const membersSrc = stripComments(fs.readFileSync(path.join(dir, "MembersView.swift"), "utf8"));
  const artifactSrc = stripComments(fs.readFileSync(path.join(dir, "ArtifactPaneView.swift"), "utf8"));
  const fileSrc = stripComments(fs.readFileSync(path.join(dir, "FileViewer.swift"), "utf8"));
  const drawerProblems = [];

  if (/\.clipped\s*\(\s*\)/.test(membersSrc)) {
    drawerProblems.push("MembersView.swift: must not use all-edges .clipped() (hard-clips status bar & TopEdgeBlur at y ~= 62pt); use .clipShape(HorizontalBoundsClip())");
  }
  if (!/\.clipShape\(\s*HorizontalBoundsClip\s*\(\s*\)\s*\)/.test(membersSrc) || !/struct\s+HorizontalBoundsClip\s*:\s*Shape\b/.test(membersSrc)) {
    drawerProblems.push("MembersView.swift: must clip push-stack layers horizontally with HorizontalBoundsClip");
  }
  const topBarStart = membersSrc.indexOf("private func topBar");
  const topBarSlice = topBarStart >= 0 ? membersSrc.slice(topBarStart, topBarStart + 1800) : "";
  if (!/TopEdgeBlur\s*\(/.test(topBarSlice)) {
    drawerProblems.push("MembersView.swift: topBar must render TopEdgeBlur behind its floating controls");
  }
  if (!/paneHost\.minTopClearance\s*=\s*Double\(\s*windowTopInset\s*\+\s*MembersView\.topBarHeight/.test(membersSrc)) {
    drawerProblems.push("MembersView.swift: PhoneMemberPane must keep minTopClearance = windowTopInset + MembersView.topBarHeight + ...");
  }

  const checkPhonePage = (file, src, marker, needsMinTop) => {
    const idx = src.indexOf(marker);
    if (idx < 0) {
      drawerProblems.push(`${file}: missing ${marker}`);
      return;
    }
    const slice = src.slice(idx);
    if (!/TopEdgeBlur\s*\(/.test(slice)) {
      drawerProblems.push(`${file}: ${marker} must render TopEdgeBlur behind its floating top bar`);
    }
    if (needsMinTop && !/minTopClearance:/.test(slice)) {
      drawerProblems.push(`${file}: ${marker} must pass minTopClearance so web content scrolls under the status bar without hiding under the top bar`);
    }
  };
  checkPhonePage("ArtifactPaneView.swift", artifactSrc, "struct PhoneArtifactPage", true);
  checkPhonePage("FileViewer.swift", fileSrc, "struct PhoneFilePage", true);

  if (drawerProblems.length) {
    console.error("phone drawer top-edge blur check FAILED:\n  " + drawerProblems.join("\n  "));
    process.exit(1);
  }
  console.log("phone drawer top-edge blur lint: PASSED");
}

// BugReportSheet must present above any active modal/fullScreenCover via BugReportPresenter,
// never via a RootView SwiftUI `.sheet(item: $model.bugDraft)`, and Help > Report a Bug
// must stay enabled even when no chat window Nav is focused (e.g. MacSettingsWindow).
{
  const bugSrc = fs.readFileSync(path.join(dir, "BugReport.swift"), "utf8");
  const shortcutsSrc = fs.readFileSync(path.join(dir, "Shortcuts.swift"), "utf8");
  const bugProblems = [];

  if (/\.sheet\s*\(\s*item:\s*\$model\.bugDraft\b/.test(bugSrc)) {
    bugProblems.push("BugReport.swift: BugReportSheetHost must not use `.sheet(item: $model.bugDraft)` on RootView (blocked by active modals); present via BugReportPresenter");
  }
  if (!/final\s+class\s+BugReportPresenter\b/.test(bugSrc) || !/UIAdaptivePresentationControllerDelegate/.test(bugSrc)) {
    bugProblems.push("BugReport.swift: must present via BugReportPresenter conforming to UIAdaptivePresentationControllerDelegate");
  }
  if (!/BugReportPresentationPolicy\.shouldCaptureWebView/.test(bugSrc)) {
    bugProblems.push("BugReport.swift: fillBlankPages must guard occluded background webviews via BugReportPresentationPolicy.shouldCaptureWebView");
  }
  if (/CommandGroup\s*\(\s*replacing:\s*\.help\s*\)\s*\{\s*item\s*\(\s*Cmd\.reportBug\s*\)/.test(shortcutsSrc)) {
    bugProblems.push("Shortcuts.swift: Help > Report a Bug must not go through `item(Cmd.reportBug)` (disabled when Settings window has focus and nav == nil)");
  }

  if (bugProblems.length) {
    console.error("bug report presenter check FAILED:\n  " + bugProblems.join("\n  "));
    process.exit(1);
  }
  console.log("bug report presenter lint: PASSED");
}

// New-chat avatar stability guards:
// 1. API.create decodes the adopted board `agent` id from POST /v1/sessions.
// 2. AppModel.runCreate writes boardIDs[s.id] from created.agent before appending/opening the real session.
// 3. ChatView sends ChatWebHost.pendingLook (not a hashed new-* badge) while AppModel.isPendingNew(sessionID).
{
  const apiSrc = fs.readFileSync(path.join(dir, "API.swift"), "utf8");
  const modelSrc = fs.readFileSync(path.join(dir, "AppModel.swift"), "utf8");
  const chatSrc = fs.readFileSync(path.join(dir, "ChatView.swift"), "utf8");
  const avatarProblems = [];
  if (!/struct\s+CreatedSession\s*:\s*Decodable/.test(apiSrc) || !/var\s+agent\s*:\s*String\?/.test(apiSrc)) {
    avatarProblems.push("API.swift: create() must decode CreatedSession with optional `agent` board id");
  }
  const runCreateSlice = modelSrc.slice(modelSrc.indexOf("private func runCreate"), modelSrc.indexOf("func organize("));
  const boardWriteIdx = runCreateSlice.indexOf("self.boardIDs[s.id] = agent");
  const appendIdx = runCreateSlice.indexOf("self.sessions.append(s)");
  if (boardWriteIdx < 0 || appendIdx < 0 || boardWriteIdx > appendIdx) {
    avatarProblems.push("AppModel.swift: runCreate must write boardIDs[s.id] = agent before appending s to sessions");
  }
  if (!/AppModel\.isPendingNew\(sessionID\)\s*\?\s*nil/.test(chatSrc) || !/ChatWebHost\.pendingLook/.test(chatSrc)) {
    avatarProblems.push("ChatView.swift: pending new-* sessions must pass ChatWebHost.pendingLook instead of hashing new-UUID");
  }
  if (avatarProblems.length) {
    console.error("new-chat avatar check FAILED:\n  " + avatarProblems.join("\n  "));
    process.exit(1);
  }
  console.log("new-chat avatar lint: PASSED");
}

// Agent Detail card presentation guard:
// iPhone and compact iPad must present AgentScanCard in a native iOS bottom sheet (SwiftUI `.sheet`
// with content-fitted detent + `.large` and `.presentationDragIndicator(.visible)`), never as a
// phone popover; follow-up modal actions (Rename, Change Avatar, Archive) run in `.sheet`'s onDismiss.
{
  const cardSrc = fs.readFileSync(path.join(dir, "AgentScanCard.swift"), "utf8");
  const chatSrc = fs.readFileSync(path.join(dir, "ChatView.swift"), "utf8");
  const cardProblems = [];

  if (!/struct\s+AgentCardSheet\s*:\s*View/.test(cardSrc)) {
    cardProblems.push("AgentScanCard.swift: missing AgentCardSheet for native iOS bottom sheet presentation");
  }
  if (!/\.presentationDetents\s*\(\s*\[[^\]]*\.large/.test(cardSrc) || !/\.presentationDragIndicator\s*\(\s*\.visible\s*\)/.test(cardSrc)) {
    cardProblems.push("AgentScanCard.swift: AgentCardSheet must use .presentationDetents([..., .large]) and .presentationDragIndicator(.visible)");
  }
  if (/enum\s+AgentCardPresenter\b|AgentCardPresenter\.present/.test(cardSrc + "\n" + chatSrc)) {
    cardProblems.push("AgentScanCard.swift/ChatView.swift: Agent Detail must use AgentCardSheet (not popover AgentCardPresenter) across iPhone, iPad, and Mac");
  }
  if (!/\.sheet\s*\(\s*item:\s*\$agentCard\b/.test(chatSrc) || !/AgentCardSheet\s*\(/.test(chatSrc)) {
    cardProblems.push("ChatView.swift: must present AgentCardSheet via `.sheet(item: $agentCard, ...)`");
  }
  const openMenuSlice = chatSrc.split("case .openAgentMenu(")[1]?.split("case .")[0] || "";
  if (!openMenuSlice.includes("agentCard =")) {
    cardProblems.push("ChatView.swift: openAgentMenu must route directly to AgentCardSheet");
  }

  if (cardProblems.length) {
    console.error("agent card sheet check FAILED:\n  " + cardProblems.join("\n  "));
    process.exit(1);
  }
  console.log("agent card sheet lint: PASSED");
}

// Agent navigation depends on where the user tapped, never on peer membership.
{
  const source = name => fs.readFileSync(path.join(dir, name + ".swift"), "utf8");
  const problems = [];
  for (const file of ["CommandCenter", "Shortcuts", "PagesWeb", "ThreadsView"]) {
    if (/\b(?:openMember|openBeside)\(/.test(source(file))) problems.push(file + " opens a global result in the pane");
  }
  const mention = source("ChatView").split("case .openMember(let sid):")[1]?.split("case .")[0] || "";
  if (!mention.includes("inPane") || !mention.includes("nav.open(sid)") || !mention.includes("nav.openBeside(sid)")) {
    problems.push("ChatView must distinguish main and pane mentions");
  }
  if (problems.length) throw Error(problems.join("\n"));
  console.log("agent navigation lint: PASSED");
}

// SwiftUI can deliver the transcript watch before the parent changes session.
{
  const chat = fs.readFileSync(path.join(dir, "ChatView.swift"), "utf8");
  const sync = chat.slice(chat.indexOf("private func syncHost"), chat.indexOf("private func runSyncHost"));
  if (!sync.includes("guard trackedVisibleID == sessionID") || chat.includes("model.shownItems") ||
      chat.includes("|| prependedOlder")) {
    throw Error("Only sync the bound session, open at the tail and prepend via patches");
  }
  console.log("chat window lint: PASSED");
}

// Command Center typing stays light with ~1,000 board agents: the agent rows are built
// in `buildIndex` only (never per key in `rows`/`body`), the caret's `selection` lives in
// `PaletteField` (not on the list's view), and agent state is read per row in `RowView`.
{
  const cc = fs.readFileSync(path.join(dir, "CommandCenter.swift"), "utf8")
    .split("\n")
    .filter((line) => !/^\s*\/\//.test(line))
    .map((line) => line.replace(/(^|[^:\\])\/\/.*$/, "$1"))
    .join("\n");
  const problems = [];
  const between = (from, to) => {
    const a = cc.indexOf(from);
    const b = to ? cc.indexOf(to, a + from.length) : cc.length;
    return a < 0 || b < 0 ? "" : cc.slice(a, b);
  };
  const calls = (src, re) => (src.match(re) || []).length;
  const build = between("private func buildIndex()", "\n    }\n");
  if (calls(cc, /\bagentRows\(place\)/g) !== 1 || calls(build, /\bagentRows\(place\)/g) !== 1) {
    problems.push("CommandCenter.swift: agentRows(...) must be called from buildIndex() only, never per key");
  }
  const rowsVar = between("private var rows: [Row] {", "private func item(");
  if (!rowsVar || /model\.|agentRows|Mentions\.Ranking/.test(rowsVar)) {
    problems.push("CommandCenter.swift: `rows` must rank the cached index without reading AppModel");
  }
  const field = between("private struct PaletteField", "#if targetEnvironment(macCatalyst)");
  const outsideField = cc.replace(field, "");
  if (!/selection:\s*\$selection/.test(field) || /\bselection\b/.test(outsideField)) {
    problems.push("CommandCenter.swift: the TextField's selection must live in PaletteField only");
  }
  const rowView = between("private struct RowView", "private var isInput");
  if (calls(cc, /model\.agentState\(/g) !== calls(rowView, /model\.agentState\(/g)) {
    problems.push("CommandCenter.swift: agent state must be read in RowView only");
  }
  if (problems.length) {
    console.error("command center typing check FAILED:\n  " + problems.join("\n  "));
    process.exit(1);
  }
  console.log("command center typing lint: PASSED");
}

// Composer: the progress capsule lays out its checklist and tally by hand (a
// UIButton.Configuration in the fixed 68×38 frame drew the "1" over the checklist), and the field
// keeps its own fill apart from the panel on every device.
{
  const src = fs.readFileSync(path.join(dir, "Composer.swift"), "utf8");
  const problems = [];
  if (!/private let progressButton = ProgressCapsule\(\)/.test(src) || !/final class ProgressCapsule: UIControl/.test(src)) {
    problems.push("Composer.swift: progressButton must be the hand-laid ProgressCapsule, not a configured UIButton");
  }
  // Catalyst's default viewport layout re-typesets the active paragraph when revealing the caret.
  if (!/#if targetEnvironment\(macCatalyst\)\s+private let textView = ComposerTextView\(usingTextLayoutManager: false\)\s+#else\s+private let textView = ComposerTextView\(\)\s+#endif/.test(src)) {
    problems.push("Composer.swift: use incremental TextKit 1 layout on Catalyst and keep the default editor on iOS");
  }
  const tokenizer = src.slice(src.indexOf("class ComposerTokenizer:"), src.indexOf("final class ComposerTextView:"));
  if (!src.includes("override var tokenizer: UITextInputTokenizer") ||
      !tokenizer.includes("unit == .word") || !tokenizer.includes("system.position(from:") ||
      !tokenizer.includes("NSTextStorage.willProcessEditingNotification") ||
      !tokenizer.includes("ComposerWords()") || !tokenizer.includes("UITextStorageDirection.backward.rawValue")) {
    problems.push("Composer.swift: answer word boundaries in text order from ComposerWords, the rest from UIKit");
  }
  // UIKit's tokenizer makes a CFStringTokenizer per question, and each one reloads MeCab for Chinese
  //: ComposerWords makes one and only hands it new text.
  const wordsPath = path.join(dir, "ComposerWords.swift");
  const words = fs.existsSync(wordsPath) ? fs.readFileSync(wordsPath, "utf8") : "";
  if ((words.match(/CFStringTokenizerCreate\(/g) || []).length !== 1 ||
      !/private let tokenizer = CFStringTokenizerCreate\(/.test(words) || !words.includes("CFStringTokenizerSetString(")) {
    problems.push("ComposerWords.swift: keep one CFStringTokenizer for the draft and reset its string after an edit");
  }
  // A quick Shift-Return sent the draft: Return goes by the keys held on the press.
  const sendOrPick = src.slice(src.indexOf("@objc private func sendOrPick()"), src.indexOf("@objc private func queueDraft()"));
  if (!src.includes("ReturnPress.start()") || !sendOrPick.includes("ReturnPress.held") || !sendOrPick.includes("case .lineBreak")) {
    problems.push("Composer.swift: decide Return from the modifiers held on the press (ReturnPress), not when the command runs");
  }
  // @ and / anywhere; only typing opens a menu.
  if (!src.includes("ComposerTrigger.token(in:") || !src.includes("ComposerTrigger.typed(") || /\(\^\|\\\\s\)@/.test(src) || src.includes("A slash command only as the message's first word")) {
    problems.push("Composer.swift: find @ and / tokens with ComposerTrigger, anywhere in the draft");
  }
  const fills = src.match(/field\.backgroundColor = [^\n]*/g) || [];
  if (fills.length !== 1 || !/= ComposerFill\.field$/.test(fills[0])) {
    problems.push("Composer.swift: the field keeps one ComposerFill.field on every device, at rest and recording");
  }
  // Neutral light grays (the user picked option B, 2026-12-16): no system fills on the composer's chrome.
  if (/\.(tertiary|quaternary|secondary)?[sS]ystemFill\b/.test(src.replace(/\/\/[^\n]*/g, "")) ||
      !/static let field = UIColor \{ \$0\.userInterfaceStyle == \.dark \? UIColor\.white\.withAlphaComponent\(0\.07\) : UIColor\.black\.withAlphaComponent\(0\.035\) \}/.test(src) ||
      !/static let control = UIColor \{ \$0\.userInterfaceStyle == \.dark \? UIColor\.white\.withAlphaComponent\(0\.1\) : UIColor\.black\.withAlphaComponent\(0\.05\) \}/.test(src)) {
    problems.push("Composer.swift: the composer's grays are ComposerFill (neutral 3.5%/5% black, 7%/10% white), never a system fill");
  }
  if (!/glass\.isInteractive = interactive/.test(src) || !/updateGlassPress\(\)/.test(src.slice(src.indexOf("func textViewDidBeginEditing"), src.indexOf("func textViewDidBeginEditing") + 200))) {
    problems.push("Composer.swift: the panel's glass must be interactive while the text has no focus");
  }
  if (/\.systemBackground\b/.test(src.replace(/\/\/[^\n]*/g, ""))) {
    problems.push("Composer.swift: no .systemBackground glyphs on the glass (it drew Stop as an empty circle); use ComposerActionButton.onLabel");
  }
  // One text style for the draft (the user: dictating changed the text's size and
  // weight): the preview draws with the field's bodyAttributes, and Text Size restyles both.
  const preview = src.slice(src.indexOf("private func renderVoicePreview"), src.indexOf("private func splitVoicePreview"));
  if ((src.match(/ComposerMetrics\.bodyFont/g) || []).length !== 1 || !/let base = bodyAttributes/.test(preview) ||
      /UIFont|NSMutableParagraphStyle|ComposerMetrics\.|foregroundColor|UIColor/.test(preview)) {
    problems.push("Composer.swift: the voice preview must draw with the field's bodyAttributes, built once in applyTextStyle");
  }
  if (!/UserDefaults\.didChangeNotification/.test(src) || !/storage\.setAttributes\(bodyAttributes/.test(src)) {
    problems.push("Composer.swift: a Text Size change must restyle the draft and the preview together");
  }
  if (/voiceSend\.fill = \.tintColor/.test(src)) {
    problems.push("Composer.swift: voiceSend.fill = .tintColor resolves to the button's white tint; use the accent itself");
  }
  // Voice mode crossfades full-width bars in place without scaling or corrupting transformed bounds
  //.
  const panelLayout = src.slice(src.indexOf("private func layoutPanel"), src.indexOf("private func layoutToolbar"));
  if (/\b(?:toolbar|voiceBar|textView|voicePreview)\.frame\s*=/.test(panelLayout)) {
    problems.push("Composer.swift: layoutPanel must use setUnscaledFrame (bounds + center) for textView/voicePreview/toolbar/voiceBar, never .frame =");
  }
  const renderVoiceSrc = src.slice(src.indexOf("private func renderVoice()"), src.indexOf("private func renderVoicePreview()"));
  for (const name of ["textView", "voicePreview", "toolbar", "voiceBar"]) {
    if (!new RegExp(`Motion\\.setVisible\\(${name},[^\\n]*scale:\\s*1(?:\\.0)?\\b`).test(renderVoiceSrc)) {
      problems.push(`Composer.swift: renderVoice must crossfade ${name} with scale: 1 (no full-width bar shrink flash)`);
    }
  }
  if (!/UIView\.performWithoutAnimation[\s\S]*layoutVoiceBar\(\)/.test(renderVoiceSrc)) {
    problems.push("Composer.swift: renderVoice must lay out voiceBar without animation before revealing it");
  }
  if (!/private let voicePreview = UITextView\(\)/.test(src)) {
    problems.push("Composer.swift: voicePreview must be a read-only UITextView, not UILabel (UIGlassEffect thickens UILabel glyphs)");
  }
  const layoutSub = src.slice(src.indexOf("override func layoutSubviews()"), src.indexOf("private static func setUnscaledFrame"));
  if (/var y = contentHeight\b/.test(layoutSub) || !/bounds\.height - bottomPad/.test(layoutSub)) {
    problems.push("Composer.swift: layoutSubviews must anchor from bounds.height - bottomPad (not top-anchored contentHeight)");
  }
  if (!/owner\?\.syncFieldHeight\(animated: true\)/.test(src)) {
    problems.push("Composer.swift: ComposerTextView.contentSize must call owner?.syncFieldHeight(animated: true) so composer and panel animate in one transaction");
  }
  if (!/#if targetEnvironment\(macCatalyst\)[\s\S]*?textView\.layoutManager\.allowsNonContiguousLayout\s*=\s*false[\s\S]*?#endif/.test(src)) {
    problems.push("Composer.swift: Mac Catalyst TextKit 1 textView must set layoutManager.allowsNonContiguousLayout = false so keystrokes do not emit mid-edit layout-hole contentSize dips");
  }
  if (!/private let quotePill = ComposerQuotePill\(\)/.test(src) ||
      !/Self\.setUnscaledFrame\(quotePill,/.test(panelLayout) ||
      !/quotePill\.frame\.contains\(/.test(src)) {
    problems.push("Composer.swift: single embedded reply quote must live in ComposerQuotePill, laid out with setUnscaledFrame in layoutPanel and excluded from holdRecognizer");
  }
  const hostSrc = fs.readFileSync(path.join(dir, "ChatWebHost.swift"), "utf8");
  const syncCoversStart = hostSrc.indexOf("private func syncComposerCovers(");
  const syncCoversSrc = hostSrc.slice(syncCoversStart, syncCoversStart + 900);
  if (/next\s*!=\s*sentCovers\s*\|\|\s*animated\s*!=\s*nil/.test(syncCoversSrc)) {
    problems.push("ChatWebHost.swift: syncComposerCovers must not bypass dedup on bare animated != nil (use keyboardMoving || settled)");
  }
  if (problems.length) {
    console.error("composer chrome check FAILED:\n  " + problems.join("\n  "));
    process.exit(1);
  }
  console.log("composer chrome lint: PASSED");
}

// Right-pane `.web` tabs must keep `WebView` out of the titlebar safe area so sticky page headers
// render below `PaneSafariBar`, and register their backing WKWebView with `BugReport.watch`
//.
{
  const tabs = fs.readFileSync(path.join(dir, "PaneTabs.swift"), "utf8");
  const problems = [];
  if (!/PinnedWebView\(page:\s*page,\s*backForward:\s*nav\.split\)/.test(tabs)) {
    problems.push("PaneTabs.swift: PageView must host WebView via PinnedWebView so it does not bleed upward under PaneSafariBar");
  }
  if (!/\.safeAreaRegions\s*=\s*\.keyboard/.test(tabs)) {
    problems.push("PaneTabs.swift: PinnedWebView must strip container safe areas with safeAreaRegions = .keyboard");
  }
  if (!/BugReport\.watch\(webView,\s*name:\s*"web"\)/.test(tabs)) {
    problems.push('PaneTabs.swift: WebTab.makePage must register backing WKWebView with BugReport.watch(webView, name: "web")');
  }
  if (problems.length) {
    console.error("web pane check FAILED:\n  " + problems.join("\n  "));
    process.exit(1);
  }
  console.log("web pane lint: PASSED");
}

// Media & Quick Look preview sheets must scale with the presenting Mac window via PresentationSizing
// rather than pinning to a narrow fixed form sheet (e.g. 640x680 on a 2560px monitor).
{
  const theme = fs.readFileSync(path.join(dir, "Theme.swift"), "utf8");
  const problems = [];
  if (!/struct LargeSheetSizing:\s*PresentationSizing/.test(theme)) {
    problems.push("Theme.swift: missing LargeSheetSizing: PresentationSizing for window-proportional Mac preview sheets");
  }
  const sheetFn = theme.slice(theme.indexOf("func sheetSize()"), theme.indexOf("extension Font"));
  if (!/presentationSizing\(LargeSheetSizing\(\)\)/.test(sheetFn)) {
    problems.push("Theme.swift: sheetSize() on Mac Catalyst must apply presentationSizing(LargeSheetSizing())");
  }
  if (/minWidth:\s*640\b/.test(sheetFn)) {
    problems.push("Theme.swift: sheetSize() must not pin Mac media previews to a 640pt form sheet");
  }
  if (!/presentationSizing\(\.page\)/.test(sheetFn)) {
    problems.push("Theme.swift: sheetSize() on iPad should apply presentationSizing(.page)");
  }
  if (problems.length) {
    console.error("media preview sheet sizing check FAILED:\n  " + problems.join("\n  "));
    process.exit(1);
  }
  console.log("media preview sheet sizing lint: PASSED");
}

// SplitDetail right-pane visibility must use declarative `.animation(..., value: visible)` driven
// via `Nav.setShowPane(_:animated:)` rather than imperative `withAnimation { showPane = ... }`.
// On Mac Catalyst / SwiftUI, mutating an `@Observable` `showPane` inside `withAnimation` right
// after an un-animated mutation (`pane = agent`, SSE `model` updates) triggers a synchronous
// re-entrant `GraphHost.flushTransactions()` inside `ObservationRegistrar.willSet(\.showPane)`
// while `_showPane` is still false, swallowing `SplitDetail`'s invalidation and leaving the pane
// permanently stuck closed.
{
  const appSrc = fs.readFileSync(path.join(dir, "SwarmApp.swift"), "utf8");
  const paneSrc = fs.readFileSync(path.join(dir, "SwarmPane.swift"), "utf8");
  const problems = [];
  if (!/private\(set\)\s+var\s+showPane\s*=\s*true/.test(appSrc)) {
    problems.push("SwarmApp.swift: Nav.showPane must be private(set) so all writes route through setShowPane(_:animated:)");
  }
  if (!/func\s+setShowPane\(_\s+shown:\s*Bool,\s*animated:\s*Bool\)/.test(appSrc)) {
    problems.push("SwarmApp.swift: Nav must expose setShowPane(_:animated:)");
  }
  if (/withAnimation\([^)]*\)\s*\{[^}]*\b(showPane|setShowPane)\b/.test(appSrc)) {
    problems.push("SwarmApp.swift: never mutate showPane inside imperative withAnimation (use setShowPane(_:animated:))");
  }
  if (/withAnimation\([^)]*\)\s*\{[^}]*\b(showPane|setShowPane)\b/.test(paneSrc)) {
    problems.push("SwarmPane.swift: never mutate showPane inside imperative withAnimation (use setShowPane(_:animated:))");
  }
  const splitBodyStart = paneSrc.indexOf("struct SplitDetail");
  const geoIdx = paneSrc.indexOf("GeometryReader {", splitBodyStart);
  const splitHeader = paneSrc.slice(splitBodyStart, geoIdx);
  if (!/\bnav\.showPane\b/.test(splitHeader)) {
    problems.push("SwarmPane.swift: SplitDetail.body must read nav.showPane unconditionally before GeometryReader");
  }
  if (!/\.animation\(reduceMotion\s*\|\|\s*!nav\.paneTransitionAnimated\s*\?\s*nil\s*:\s*Motion\.slow,\s*value:\s*visible\)/.test(paneSrc)) {
    problems.push("SwarmPane.swift: SplitDetail must animate right-pane visibility declaratively via .animation(..., value: visible)");
  }
  if (problems.length) {
    console.error("split pane visibility check FAILED:\n  " + problems.join("\n  "));
    process.exit(1);
  }
  console.log("split pane visibility lint: PASSED");
}

// The page reads behind/held and the send times off your message: serializeItem must pass them on
//.
{
  const host = fs.readFileSync(path.join(dir, "ChatWebHost.swift"), "utf8");
  const models = fs.readFileSync(path.join(dir, "Models.swift"), "utf8");
  const problems = [];
  if (!/out\.merge\(item\.sendPhaseFields\)/.test(host)) problems.push("ChatWebHost.serializeItem must merge item.sendPhaseFields");
  for (const k of ["behind", "held"]) {
    if (!new RegExp(`var ${k}: Bool\\?`).test(models)) problems.push(`Models.swift: Item needs var ${k}: Bool?`);
    if (!new RegExp(`out\\["${k}"\\] = true`).test(models)) problems.push(`Models.swift: sendPhaseFields must pass ${k}`);
  }
  if (problems.length) {
    console.error("send phase bridge check FAILED:\n  " + problems.join("\n  "));
    process.exit(1);
  }
  console.log("send phase bridge lint: PASSED");
}

let swiftc = null;
try { swiftc = execFileSync("which", ["swiftc"], { encoding: "utf8" }).trim(); } catch (_) {}
if (!swiftc || process.platform !== "darwin") { console.log(`agent states tests: skipped (${!swiftc ? "no swiftc" : "non-macOS"})`); process.exit(0); }
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agent-states-"));
fs.copyFileSync(path.join(__dirname, "agent-states-tests.swift"), path.join(tmp, "main.swift"));
const bin = path.join(tmp, "t");
execFileSync(swiftc, ["-o", bin, path.join(dir, "AgentStates.swift"), path.join(dir, "Models.swift"), path.join(tmp, "main.swift")], { stdio: "inherit" });
execFileSync(bin, { stdio: "inherit" });

// The command center's order (Swarm/PaletteRank.swift).
const rankTmp = fs.mkdtempSync(path.join(os.tmpdir(), "palette-rank-"));
fs.copyFileSync(path.join(__dirname, "palette-rank-tests.swift"), path.join(rankTmp, "main.swift"));
const rankBin = path.join(rankTmp, "t");
execFileSync(swiftc, ["-o", rankBin, path.join(dir, "PaletteRank.swift"), path.join(dir, "Fuzzy.swift"), path.join(dir, "AgentOrder.swift"), path.join(dir, "Models.swift"), path.join(dir, "RecentUse.swift"), path.join(rankTmp, "main.swift")], { stdio: "inherit" });
execFileSync(rankBin, { stdio: "inherit" });

// Your message never shows twice once its saved copy lands (SessionDetail.dropEchoes).
const echoTmp = fs.mkdtempSync(path.join(os.tmpdir(), "echo-"));
fs.copyFileSync(path.join(__dirname, "echo-tests.swift"), path.join(echoTmp, "main.swift"));
const echoBin = path.join(echoTmp, "t");
execFileSync(swiftc, ["-o", echoBin, path.join(dir, "Models.swift"), path.join(echoTmp, "main.swift")], { stdio: "inherit" });
execFileSync(echoBin, { stdio: "inherit" });

// What the send card reads off your message reaches the page.
const phaseTmp = fs.mkdtempSync(path.join(os.tmpdir(), "send-phase-"));
fs.copyFileSync(path.join(__dirname, "send-phase-tests.swift"), path.join(phaseTmp, "main.swift"));
const phaseBin = path.join(phaseTmp, "t");
execFileSync(swiftc, ["-o", phaseBin, path.join(dir, "Models.swift"), path.join(phaseTmp, "main.swift")], { stdio: "inherit" });
execFileSync(phaseBin, { stdio: "inherit" });

// What Copy ID copies: the board id as a mention, never "@@" (Swarm/BoardID.swift).
const boardIdTmp = fs.mkdtempSync(path.join(os.tmpdir(), "board-id-"));
fs.copyFileSync(path.join(__dirname, "board-id-tests.swift"), path.join(boardIdTmp, "main.swift"));
const boardIdBin = path.join(boardIdTmp, "t");
execFileSync(swiftc, ["-o", boardIdBin, path.join(dir, "BoardID.swift"), path.join(boardIdTmp, "main.swift")], { stdio: "inherit" });
execFileSync(boardIdBin, { stdio: "inherit" });

// Swarm ownership & main-column vs pane routing (Swarm/SwarmRouting.swift).
const routingTmp = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-routing-"));
fs.copyFileSync(path.join(__dirname, "swarm-routing-tests.swift"), path.join(routingTmp, "main.swift"));
const routingBin = path.join(routingTmp, "t");
execFileSync(swiftc, ["-o", routingBin, path.join(dir, "SwarmRouting.swift"), path.join(dir, "Models.swift"), path.join(routingTmp, "main.swift")], { stdio: "inherit" });
execFileSync(routingBin, { stdio: "inherit" });

// Where a web pane loads from and what it shows back (Swarm/PageRoute.swift): a file:// page through
// swarmd's /__fs, a localhost page through the ports site.
const pageTmp = fs.mkdtempSync(path.join(os.tmpdir(), "page-route-"));
fs.copyFileSync(path.join(__dirname, "page-route-tests.swift"), path.join(pageTmp, "main.swift"));
const pageBin = path.join(pageTmp, "t");
execFileSync(swiftc, ["-o", pageBin, path.join(dir, "PageRoute.swift"), path.join(pageTmp, "main.swift")], { stdio: "inherit" });
execFileSync(pageBin, { stdio: "inherit" });

// Where a tapped link opens: viewer or system browser (Swarm/LinkRoute.swift).
const linkTmp = fs.mkdtempSync(path.join(os.tmpdir(), "link-route-"));
fs.copyFileSync(path.join(__dirname, "link-route-tests.swift"), path.join(linkTmp, "main.swift"));
const linkBin = path.join(linkTmp, "t");
execFileSync(swiftc, ["-o", linkBin, path.join(dir, "LinkRoute.swift"), path.join(linkTmp, "main.swift")], { stdio: "inherit" });
execFileSync(linkBin, { stdio: "inherit" });

// SSE sequence watermarks & batching (Swarm/StreamSync.swift).
const streamTmp = fs.mkdtempSync(path.join(os.tmpdir(), "stream-sync-"));
fs.copyFileSync(path.join(__dirname, "stream-sync-tests.swift"), path.join(streamTmp, "main.swift"));
const streamBin = path.join(streamTmp, "t");
execFileSync(swiftc, ["-o", streamBin, path.join(dir, "StreamSync.swift"), path.join(streamTmp, "main.swift")], { stdio: "inherit" });
execFileSync(streamBin, { stdio: "inherit" });

// Overview Agents list ordering & unified worker/subagent inclusion (Swarm/AgentOrder.swift).
const orderTmp = fs.mkdtempSync(path.join(os.tmpdir(), "agent-order-"));
fs.copyFileSync(path.join(__dirname, "agent-order-tests.swift"), path.join(orderTmp, "main.swift"));
const orderBin = path.join(orderTmp, "t");
execFileSync(swiftc, ["-o", orderBin, path.join(dir, "AgentOrder.swift"), path.join(dir, "RecentUse.swift"), path.join(dir, "Models.swift"), path.join(orderTmp, "main.swift")], { stdio: "inherit" });
execFileSync(orderBin, { stdio: "inherit" });

// Settings' runner data: a view going away never cancels the shared request, concurrent loads join,
// cancellations are never shown as errors.
const fetchTmp = fs.mkdtempSync(path.join(os.tmpdir(), "shared-fetch-"));
fs.copyFileSync(path.join(__dirname, "shared-fetch-tests.swift"), path.join(fetchTmp, "main.swift"));
const fetchBin = path.join(fetchTmp, "t");
execFileSync(swiftc, ["-swift-version", "6", "-o", fetchBin, path.join(dir, "SharedFetch.swift"), path.join(fetchTmp, "main.swift")], { stdio: "inherit" });
execFileSync(fetchBin, { stdio: "inherit" });

// Only a deliberate back-and-forth shake opens a bug report, never a pocket, a knock or walking
//.
const shakeTmp = fs.mkdtempSync(path.join(os.tmpdir(), "shake-detector-"));
fs.copyFileSync(path.join(__dirname, "shake-detector-tests.swift"), path.join(shakeTmp, "main.swift"));
const shakeBin = path.join(shakeTmp, "t");
execFileSync(swiftc, ["-swift-version", "6", "-o", shakeBin, path.join(dir, "ShakeDetector.swift"), path.join(shakeTmp, "main.swift")], { stdio: "inherit" });
execFileSync(shakeBin, { stdio: "inherit" });

// Hold to talk: the three targets of a held finger, with hysteresis (Swarm/VoiceZone.swift).
const voiceZoneTmp = fs.mkdtempSync(path.join(os.tmpdir(), "voice-zone-"));
fs.copyFileSync(path.join(__dirname, "voice-zone-tests.swift"), path.join(voiceZoneTmp, "main.swift"));
const voiceZoneBin = path.join(voiceZoneTmp, "t");
execFileSync(swiftc, ["-swift-version", "6", "-o", voiceZoneBin, path.join(dir, "VoiceZone.swift"), path.join(voiceZoneTmp, "main.swift")], { stdio: "inherit" });
execFileSync(voiceZoneBin, { stdio: "inherit" });

// What folds in the chat list and where the highlight goes.
const foldsTmp = fs.mkdtempSync(path.join(os.tmpdir(), "sidebar-folds-"));
fs.copyFileSync(path.join(__dirname, "sidebar-folds-tests.swift"), path.join(foldsTmp, "main.swift"));
const foldsBin = path.join(foldsTmp, "t");
execFileSync(swiftc, ["-o", foldsBin, path.join(dir, "SidebarFolds.swift"), path.join(foldsTmp, "main.swift")], { stdio: "inherit" });
execFileSync(foldsBin, { stdio: "inherit" });


// WKWebView scroll-indicator suppression across zero-width mounts, page swaps, and drawer slides.
const scrollIndTmp = fs.mkdtempSync(path.join(os.tmpdir(), "scroll-indicator-"));
fs.copyFileSync(path.join(__dirname, "scroll-indicator-tests.swift"), path.join(scrollIndTmp, "main.swift"));
const scrollIndBin = path.join(scrollIndTmp, "t");
execFileSync(swiftc, ["-swift-version", "6", "-o", scrollIndBin, path.join(dir, "ScrollIndicatorPolicy.swift"), path.join(scrollIndTmp, "main.swift")], { stdio: "inherit" });
execFileSync(scrollIndBin, { stdio: "inherit" });

// Top-level BugReportPresenter policy, controller-chain resolution, and anti-stuck state machine.
const bugPresTmp = fs.mkdtempSync(path.join(os.tmpdir(), "bug-report-presentation-"));
fs.copyFileSync(path.join(__dirname, "bug-report-presentation-tests.swift"), path.join(bugPresTmp, "main.swift"));
const bugPresBin = path.join(bugPresTmp, "t");
execFileSync(swiftc, ["-swift-version", "6", "-o", bugPresBin, path.join(dir, "BugReportPresentation.swift"), path.join(bugPresTmp, "main.swift")], { stdio: "inherit" });
execFileSync(bugPresBin, { stdio: "inherit" });

// Settings > Usage draws one row per real account: same-named accounts never share an id.
const usageAccTmp = fs.mkdtempSync(path.join(os.tmpdir(), "usage-account-"));
fs.copyFileSync(path.join(__dirname, "usage-account-tests.swift"), path.join(usageAccTmp, "main.swift"));
const usageAccBin = path.join(usageAccTmp, "t");
execFileSync(swiftc, ["-o", usageAccBin, path.join(dir, "Models.swift"), path.join(usageAccTmp, "main.swift")], { stdio: "inherit" });
execFileSync(usageAccBin, { stdio: "inherit" });

// Catalyst composer word boundaries: one reused tokenizer answers as UIKit's did.
const wordsTmp = fs.mkdtempSync(path.join(os.tmpdir(), "composer-words-"));
fs.copyFileSync(path.join(__dirname, "composer-words-tests.swift"), path.join(wordsTmp, "main.swift"));
const wordsBin = path.join(wordsTmp, "t");
execFileSync(swiftc, ["-swift-version", "6", "-o", wordsBin, path.join(dir, "ComposerWords.swift"), path.join(wordsTmp, "main.swift")], { stdio: "inherit" });
execFileSync(wordsBin, { stdio: "inherit" });

// @ and / tokens anywhere in the draft, and Return by the keys held on the press.
const triggerTmp = fs.mkdtempSync(path.join(os.tmpdir(), "composer-trigger-"));
fs.copyFileSync(path.join(__dirname, "composer-trigger-tests.swift"), path.join(triggerTmp, "main.swift"));
const triggerBin = path.join(triggerTmp, "t");
execFileSync(swiftc, ["-swift-version", "6", "-o", triggerBin, path.join(dir, "ComposerTrigger.swift"), path.join(dir, "ReturnPress.swift"), path.join(triggerTmp, "main.swift")], { stdio: "inherit" });
execFileSync(triggerBin, { stdio: "inherit" });

// Single embedded reply quote normalization, preview, Markdown serialization and draft round-trip.
const quoteTmp = fs.mkdtempSync(path.join(os.tmpdir(), "composer-quote-"));
fs.copyFileSync(path.join(__dirname, "composer-quote-tests.swift"), path.join(quoteTmp, "main.swift"));
const quoteBin = path.join(quoteTmp, "t");
execFileSync(swiftc, ["-swift-version", "6", "-o", quoteBin, path.join(dir, "ComposerQuote.swift"), path.join(quoteTmp, "main.swift")], { stdio: "inherit" });
execFileSync(quoteBin, { stdio: "inherit" });

// Anti-snapback optimistic sidebar/session mutations & failure rollback (Swarm/OptimisticMutations.swift).
const optTmp = fs.mkdtempSync(path.join(os.tmpdir(), "optimistic-mutations-"));
fs.copyFileSync(path.join(__dirname, "optimistic-mutations-tests.swift"), path.join(optTmp, "main.swift"));
const optBin = path.join(optTmp, "t");
execFileSync(swiftc, ["-swift-version", "6", "-o", optBin, path.join(dir, "Models.swift"), path.join(dir, "OptimisticMutations.swift"), path.join(optTmp, "main.swift")], { stdio: "inherit" });
execFileSync(optBin, { stdio: "inherit" });

// Outgoing message auto-retry backoff & duplicate-delivery guard.
const retryTmp = fs.mkdtempSync(path.join(os.tmpdir(), "send-retry-"));
fs.copyFileSync(path.join(__dirname, "send-retry-tests.swift"), path.join(retryTmp, "main.swift"));
const retryBin = path.join(retryTmp, "t");
execFileSync(swiftc, ["-swift-version", "6", "-o", retryBin, path.join(dir, "SendRetry.swift"), path.join(retryTmp, "main.swift")], { stdio: "inherit" });
execFileSync(retryBin, { stdio: "inherit" });
