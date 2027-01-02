#!/usr/bin/env node
// Every agent mark reads one state: AppModel.agentState (rules in Packages/AgentixCore/Sources/AgentixCore/AgentStates.swift). This
// fails when a view or a page payload works a state out of a member row or a session summary on
// its own again, which is how the same agent ended up working in one place and idle in another.
// It also checks that every place names an agent by its label, never its id (see NAME_RULES).
// The Swift unit tests live in Packages/AgentixCore and run with `swift test`.
//
//   node app/scripts/agent-state-check.js
"use strict";
const fs = require("fs");
const path = require("path");

const dir = path.resolve(__dirname, "../Swarm");
// The app's Swift sources: the app target and its platform-neutral core package.
const swiftDirs = [dir, path.resolve(__dirname, "../Packages/AgentixCore/Sources/AgentixCore")];
const walkSwift = (root) => {
  const out = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (entry.name === "Web") continue;
      out.push(...walkSwift(path.join(root, entry.name)).map((f) => path.join(entry.name, f)));
    } else if (entry.name.endsWith(".swift")) {
      out.push(entry.name);
    }
  }
  return out;
};
const swiftNames = () => swiftDirs.flatMap((d) => walkSwift(d));
const swiftPath = (name) => swiftDirs.map((d) => path.join(d, name)).find((p) => fs.existsSync(p)) || path.join(dir, name);
// Where state may be read from the raw copies: the store and its feeders, and structural uses
// (a member that is gone: archived in the menu, laid out gray in Looks).
const ALLOWED = new Set([
  "AgentStates.swift", "AppModel.swift", "Models.swift", "API.swift",
  "Model/AppModelActions.swift", "Model/AppModelConnection.swift", "Model/AppModelPicker.swift", "Model/AppModelStream.swift",
]);
const RULES = [
  [/AgentState\((member|peer|session):/, "build AgentState from a row: ask model.agentState"],
  [/AgentState\.live\(/, "derive a live state: ask model.agentState"],
  [/\.state\s*[!=]=\s*"(working|asking|waiting)"/, "compare a peer's raw state: ask model.agentState"],
  [/"state":\s*(m|member|p|peer)\.state\b/, "send a peer's raw state to a page: use serializePeer(state:)"],
  [/(\bsummary|\bcoord|\bs|\$0)\??\.(working|waitingOnYou)\s*(==|\?|\|\||&&|\))/, "read a session's working flag for a mark: ask model.agentState"],
  [/state:\s*nil\b/, "draw an agent without its state"],
];
const problems = [];
for (const f of swiftNames()) {
  if (ALLOWED.has(f)) continue;
  fs.readFileSync(swiftPath(f), "utf8").split("\n").forEach((line, i) => {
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
for (const f of swiftNames()) {
  if (f === "Models.swift" || f === "AppModel.swift" || f.startsWith("Model/AppModel")) continue;
  fs.readFileSync(swiftPath(f), "utf8").split("\n").forEach((line, i) => {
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
  const src = fs.readFileSync(swiftPath("Shortcuts.swift"), "utf8");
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
    goToEverything: '.command:"n"',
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
  if (!/CommandGroup\(replacing: \.newItem\) \{[^}]*item\(Cmd\.goToEverything\)/.test(src)) {
    keyProblems.push("File menu must register Go to Everything (⌘N)");
  }
  const chat = fs.readFileSync(swiftPath("ChatView.swift"), "utf8");
  const media = fs.readFileSync(swiftPath("MediaPreviewSheet.swift"), "utf8");
  for (const name of ["selectedStep", "reasoningTurn", "selectedBoard", "markdown", "agentCard"]) {
    const sheet = chat.split(`.sheet(item: $${name}`)[1]?.split(".sheet(item:")[0] || "";
    if (!sheet.includes(".modifier(PreviewShortcut(nav: nav))")) keyProblems.push(`⌘N must dismiss ${name}`);
  }
  const mediaPres = media.split("struct MediaPreviewPresentation:")[1]?.split("struct ZoomableImageView:")[0] || "";
  const mediaShortcutHits = (mediaPres.match(/\.modifier\(PreviewShortcut\(nav: nav\)\)/g) || []).length;
  if (!chat.includes("MediaPreviewPresentation(\n                request: $previewImages") || mediaShortcutHits < 2) {
    keyProblems.push("⌘N must dismiss previewImages (both macOS sheet and iOS zoom cover)");
  }
  if (!chat.includes("composer.draftID == req.draftID")) keyProblems.push("Preview captures must stay with the originating draft");
  if (keyProblems.length) {
    console.error("shortcut check FAILED:\n  " + keyProblems.join("\n  "));
    process.exit(1);
  }
  console.log(`shortcut check: PASSED (${bindings.size} bindings)`);
}

// macOS and iOS/iPadOS File > Close (⌘W) must remain wired in SwarmCommands (never replaced with an
// empty CommandGroup(replacing: .saveItem) {} that drops ⌘W when no subpage is open), route through
// MacWindows.performClose + SwarmRouting.closeAction on macOS and performIOSClose +
// SwarmRouting.iosCloseAction on iOS/iPadOS, flush drafts/Wiki saves, and avoid a duplicate ⌘W item
// in Agents.
{
  const shortcutsSrc = fs.readFileSync(swiftPath("Shortcuts.swift"), "utf8");
  const macWindowSrc = fs.readFileSync(swiftPath("Platform/Mac/MacWindow.swift"), "utf8");
  const appSrcForClose = fs.readFileSync(swiftPath("SwarmApp.swift"), "utf8");
  const chatViewSrc = fs.readFileSync(swiftPath("ChatView.swift"), "utf8");
  const pagesWebSrc = fs.readFileSync(swiftPath("PagesWeb.swift"), "utf8");
  const closeProblems = [];
  const saveGroupMatch = shortcutsSrc.match(/#if\s+os\(macOS\)\s*\n\s*CommandGroup\(replacing:\s*\.saveItem\)\s*\{([\s\S]*?)\n\s*\}\s*\n#else\s*\n\s*CommandGroup\(replacing:\s*\.saveItem\)\s*\{([\s\S]*?)\n\s*\}\s*\n#endif/);
  if (!saveGroupMatch || !/MacWindows\.performClose\([\s\S]*?\.keyboardShortcut\("w",\s*modifiers:\s*\.command\)/.test(saveGroupMatch[1])) {
    closeProblems.push("Shortcuts.swift: macOS CommandGroup(replacing: .saveItem) must provide File > Close (⌘W) routed through MacWindows.performClose");
  } else if (/\.disabled\s*\(/.test(saveGroupMatch[1])) {
    closeProblems.push("Shortcuts.swift: macOS File > Close (⌘W) must not use .disabled(...) (AppKit swallows ⌘W on disabled menu items)");
  }
  if (!saveGroupMatch || !/performIOSClose\(\)[\s\S]*?\.keyboardShortcut\("w",\s*modifiers:\s*\.command\)/.test(saveGroupMatch[2])) {
    closeProblems.push("Shortcuts.swift: iOS/iPadOS CommandGroup(replacing: .saveItem) must provide layered File > Close (⌘W) routed through performIOSClose()");
  } else if (/\.disabled\s*\(/.test(saveGroupMatch[2])) {
    closeProblems.push("Shortcuts.swift: iOS/iPadOS File > Close (⌘W) must not use .disabled(...)");
  }
  if (!shortcutsSrc.includes("SwarmRouting.iosCloseAction(")) {
    closeProblems.push("Shortcuts.swift: performIOSClose() must route layered ⌘W through SwarmRouting.iosCloseAction");
  }
  if (/item\(Cmd\.closeTab\)/.test(shortcutsSrc)) {
    closeProblems.push("Shortcuts.swift: Agents menu must not duplicate item(Cmd.closeTab) now that File > Close (⌘W) handles layered close on both macOS and iOS/iPadOS");
  }
  if (!macWindowSrc.includes("SwarmRouting.closeAction(") ||
      !macWindowSrc.includes("func bringChatWindowToFront()") ||
      !macWindowSrc.includes("ModelPickerPresenter.hasShownPopover(") ||
      !appSrcForClose.includes("MacWindows.bind(window:")) {
    closeProblems.push("MacWindow.swift / SwarmApp.swift: MacWindows must bind per-window Nav, route ⌘W via SwarmRouting.closeAction, dismiss ModelPicker popovers, and expose bringChatWindowToFront()");
  }
  if (!/\.onDisappear\s*\{\s*host\.flushDraft\(\)\s+host\.suspendVoiceInput\(\)\s+host\.releaseOwner\(/.test(chatViewSrc)) {
    closeProblems.push("ChatView.swift: onDisappear must flush pending composer drafts before releaseOwner clears onAction");
  }
  if (!pagesWebSrc.includes("func flushPendingSaves() async -> Bool") || !pagesWebSrc.includes("MacWindows.setCloseGuard(")) {
    closeProblems.push("PagesWeb.swift: MemoryView must register a MacWindows close guard calling PageWebHost.flushPendingSaves()");
  }
  if (closeProblems.length) {
    console.error("macOS Cmd+W check FAILED:\n  " + closeProblems.join("\n  "));
    process.exit(1);
  }
  console.log("macOS Cmd+W lint: PASSED");
}

// Every Copy ID goes through AgentFacts.copyableBoardID: nothing puts a raw board id on the pasteboard.
let bad = false;
for (const f of swiftNames()) {
  fs.readFileSync(swiftPath(f), "utf8").split("\n").forEach((line, i) => {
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
  const tv = fs.readFileSync(swiftPath("ThreadsView.swift"), "utf8");
  const foldProblems = [];
  if (/\bfoldable\(\s*"Archived"/.test(tv)) foldProblems.push("Archived foldable section must not exist in flat pin sidebar");
  for (const t of ["Pinned", "Recent"]) if (new RegExp(`titled\\("${t}"`).test(tv)) foldProblems.push(`${t} section header must not exist in flat pin sidebar`);
  if (!/fold:[^\n]*RowFold\(/.test(tv)) foldProblems.push("a top-level pinned host with children lost its RowFold");
  for (const file of ["AgentMenu.swift", "Shortcuts.swift"]) {
    const src = fs.readFileSync(swiftPath(file), "utf8");
    if (!src.includes("model.togglePin(id, pinned:")) foldProblems.push(file + ": Pin must use the shared default placement");
  }
  const api = fs.readFileSync(swiftPath("API.swift"), "utf8");
  if (!api.includes('["pin_default": true]')) foldProblems.push("Pin must request the current creator group from the hub");
  const fillSlice = tv.split("static func fill(")[1]?.split("private struct RowSelectionBackground")[0] || "";
  const selBgSlice = tv.split("private struct RowSelectionBackground:")[1]?.split("private struct FoldChevron:")[0] || "";
  const dropHighlightSlice = tv.split("case .highlight(let id) where id == surface.id:")[1]?.split("case .before(")[0] || "";
  if (fillSlice.includes("Color.accentColor") || !fillSlice.includes("Color(.systemFill)") || !fillSlice.includes("Color(.tertiarySystemFill)")) {
    foldProblems.push("ThreadsView.swift: RowMetrics.fill must use neutral gray selection fills (systemFill active, tertiarySystemFill inactive), not Color.accentColor");
  }
  if (selBgSlice.includes("Capsule(") || !selBgSlice.includes("RoundedRectangle(cornerRadius: RowMetrics.radius, style: .continuous)")) {
    foldProblems.push("ThreadsView.swift: RowSelectionBackground must use continuous RoundedRectangle(cornerRadius: RowMetrics.radius) instead of Capsule()");
  }
  if (dropHighlightSlice.includes("Capsule(")) {
    foldProblems.push("ThreadsView.swift: PinRowChrome drop highlight must match RoundedRectangle row shape instead of Capsule()");
  }
  if (foldProblems.length) {
    console.error("sidebar fold check FAILED:\n  " + foldProblems.join("\n  "));
    process.exit(1);
  }
  console.log("sidebar fold check: PASSED");
}

// WKWebView scroll-indicator left-flash guards: pin LTR semantics, disable automatic
// scroll-indicator insets, skip zero-width adoption frames, and suppress vertical indicators during swaps.
{
  const hostSrc = fs.readFileSync(swiftPath("ChatWebHost.swift"), "utf8")
    + "\n" + fs.readFileSync(swiftPath("WebHost/IOSChatWebHost.swift"), "utf8");
  const pagesSrc = fs.readFileSync(swiftPath("PagesWeb.swift"), "utf8");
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
  const membersSrc = stripComments(fs.readFileSync(swiftPath("MembersView.swift"), "utf8"));
  const artifactSrc = stripComments(fs.readFileSync(swiftPath("ArtifactPaneView.swift"), "utf8"));
  const fileSrc = stripComments(fs.readFileSync(swiftPath("FileViewer.swift"), "utf8"));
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

  const safariBarSrc = stripComments(fs.readFileSync(swiftPath("PaneSafariBar.swift"), "utf8"));
  const tabsSrc = stripComments(fs.readFileSync(swiftPath("PaneTabs.swift"), "utf8"));
  const appSrcForTabs = stripComments(fs.readFileSync(swiftPath("SwarmApp.swift"), "utf8"));
  const overviewSrc = stripComments(fs.readFileSync(swiftPath("PaneOverviewView.swift"), "utf8"));
  const retiredTabUI = /\b(PhonePaneTabStrip|PhoneTabSwitcherDropdown|PhoneTrailingGlassCluster|PaneInlineTabStrip|PaneOverviewHomeButton)\b/;
  if (retiredTabUI.test(membersSrc + "\n" + safariBarSrc + "\n" + artifactSrc + "\n" + fileSrc + "\n" + tabsSrc)) {
    drawerProblems.push("Right pane must use standard Overview + `<` Back hierarchy (multi-tab bar and iPhone tab switcher are retired)");
  }
  if (/\bOverviewDeliverableCard\b/.test(overviewSrc)) {
    drawerProblems.push("PaneOverviewView.swift: thread rows and Overview must not render retired inline image cards (OverviewDeliverableCard)");
  }
  const themeSrc = stripComments(fs.readFileSync(swiftPath("Theme.swift"), "utf8"));
  const paneSrc = stripComments(fs.readFileSync(swiftPath("SwarmPane.swift"), "utf8"));
  const filterStripStart = overviewSrc.indexOf("private func filterStrip(");
  const filterStripEnd = filterStripStart >= 0 ? overviewSrc.indexOf("private var allContent:", filterStripStart) : -1;
  const filterStripSlice = filterStripStart >= 0 && filterStripEnd > filterStripStart
    ? overviewSrc.slice(filterStripStart, filterStripEnd)
    : "";
  if (
    !filterStripSlice.includes("Picker(") ||
    !filterStripSlice.includes(".pickerStyle(.segmented)") ||
    !filterStripSlice.includes(".pickerStyle(.tabs)") ||
    !filterStripSlice.includes("filterSyncNonce &+= 1") ||
    !filterStripSlice.includes(".id(filterSyncNonce)") ||
    filterStripSlice.includes(".glassControl(") ||
    /\bsegThumb(?:Fill|Border)\b/.test(overviewSrc + "\n" + themeSrc)
  ) {
    drawerProblems.push("PaneOverviewView.swift: filterStrip must use native SwiftUI Picker (.tabs on macOS fallback, .segmented on iOS) with drawer-tap resync instead of a custom glass capsule");
  }
  const macToolbarPickerStart = paneSrc.indexOf("private func overviewToolbarPicker(");
  const macToolbarPickerEnd = macToolbarPickerStart >= 0 ? paneSrc.indexOf("private var toolbarWidth:", macToolbarPickerStart) : -1;
  const macToolbarPickerSlice = macToolbarPickerStart >= 0 && macToolbarPickerEnd > macToolbarPickerStart
    ? paneSrc.slice(macToolbarPickerStart, macToolbarPickerEnd)
    : "";
  if (
    !paneSrc.includes("OverviewToolbarLayout.resolve(") ||
    !paneSrc.includes("OverviewToolbarLayout.measuredRightOverhead(") ||
    !macToolbarPickerSlice.includes("Picker(") ||
    !macToolbarPickerSlice.includes(".pickerStyle(.tabs)") ||
    !macToolbarPickerSlice.includes(".fixedSize()") ||
    /\.frame\s*\(\s*width\s*:/.test(macToolbarPickerSlice) ||
    !macToolbarPickerSlice.includes("overviewFilterSyncNonce &+= 1") ||
    !macToolbarPickerSlice.includes(".id(overviewFilterSyncNonce)") ||
    macToolbarPickerSlice.includes(".glassControl(") ||
    /titlebarInteractive\s*&&\s*shown\s*==\s*\.members/.test(paneSrc) ||
    /ToolbarItem\s*\(\s*placement:\s*\.primaryAction\s*\)\s*\{\s*overviewToolbarPicker\([^}]*\}\s*\.sharedBackgroundVisibility\s*\(\s*\.hidden\s*\)/.test(paneSrc)
  ) {
    drawerProblems.push("SwarmPane.swift: macOS Overview filter Picker must live in a standalone ToolbarItem without .sharedBackgroundVisibility(.hidden), use intrinsic .fixedSize() (never .frame(width:), which breaks concentric glass capsules), measure live rightOverhead, compute overviewToolbarState only on Overview without gating content layout on titlebarInteractive, and keep overviewFilterSyncNonce resync");
  }
  if (/\bpoppingPage\b/.test(appSrcForTabs) || /\bdropsPage\b/.test(appSrcForTabs)) {
    drawerProblems.push("SwarmApp.swift: iPhone right-drawer swipe must slide directly back to main chat while preserving the active subpage (never pop subpage-to-Overview or reset pane on swipe-close)");
  }
  if (
    !appSrcForTabs.includes("SwarmRouting.canonicalSessionID(") ||
    !appSrcForTabs.includes("func reconcilePaneTabs(") ||
    !tabsSrc.includes("PaneTab.canonicalWebKey(") ||
    !tabsSrc.includes("func navigateWebTab(")
  ) {
    drawerProblems.push("SwarmApp.swift / PaneTabs.swift: must canonicalize sessions via SwarmRouting.canonicalSessionID, reconcile tabs via reconcilePaneTabs, and deduplicate web tabs via PaneTab.canonicalWebKey + navigateWebTab");
  }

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
  const bugSrc = fs.readFileSync(swiftPath("BugReport.swift"), "utf8");
  const shortcutsSrc = fs.readFileSync(swiftPath("Shortcuts.swift"), "utf8");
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

// First-send avatar stability: the home identity precedes the engine conversation.
{
  const apiSrc = fs.readFileSync(swiftPath("API.swift"), "utf8");
  const modelSrc = fs.readFileSync(swiftPath("Model/AppModelPicker.swift"), "utf8");
  const chatSrc = fs.readFileSync(swiftPath("ChatView.swift"), "utf8");
  const avatarProblems = [];
  if (!/struct SendResult: Decodable[^}]*var recycledTo: String\?[^}]*var agent: String\?[^}]*var session: SessionSummary\?/.test(apiSrc)) {
    avatarProblems.push("API.swift: send must decode the replacement session and its board id");
  }
  const boardWriteIdx = modelSrc.indexOf("boardIDs[newID] = agentName");
  const connection = fs.readFileSync(swiftPath("Model/AppModelConnection.swift"), "utf8");
  if (!connection.includes("recordReplacement(from: oldID, to: newID)") ||
      connection.indexOf("recordReplacement(from: oldID, to: newID)") > connection.indexOf("sessions = pinnedRows") ||
      !modelSrc.includes("recordReplacement(from: oldID, to: newID)") ||
      modelSrc.indexOf("recordReplacement(from: oldID, to: newID)") > modelSrc.indexOf("sessions[idx] = nextSummary")) {
    avatarProblems.push("Record home promotion before publishing the replacement row on either list refresh or send");
  }
  for (const update of ["sessions[idx] = nextSummary", "sessions.append(nextSummary)", "createdNew[oldID] = newID"]) {
    if (boardWriteIdx < 0 || boardWriteIdx >= modelSrc.indexOf(update)) {
      avatarProblems.push("AppModelPicker.swift: bind the board id before " + update);
    }
  }
  if (!chatSrc.includes("model.look(of: sessionID)") || !chatSrc.includes("promotedFrom: promotedFrom") ||
      !modelSrc.includes("nextSummary.color = oldSummary?.color") || !modelSrc.includes("nextSummary.shape = oldSummary?.shape")) {
    avatarProblems.push("Keep the home agent's existing badge when its first send supplies a runner id");
  }
  if (avatarProblems.length) {
    console.error("home avatar check FAILED:\n  " + avatarProblems.join("\n  "));
    process.exit(1);
  }
  console.log("home avatar lint: PASSED");
}

// Agent Detail card presentation guard:
// iPhone and compact iPad must present AgentScanCard in a native iOS bottom sheet (SwiftUI `.sheet`
// with content-fitted detent + `.large` and `.presentationDragIndicator(.visible)`), never as a
// phone popover; follow-up modal actions (Rename, Change Avatar, Archive) run in `.sheet`'s onDismiss.
{
  const cardSrc = fs.readFileSync(swiftPath("AgentScanCard.swift"), "utf8");
  const chatSrc = fs.readFileSync(swiftPath("ChatView.swift"), "utf8");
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

// Entry points share Nav.open. AgentDestinationTests covers the pin and layout matrix.
{
  const source = name => fs.readFileSync(swiftPath(name + ".swift"), "utf8");
  const problems = [];
  const selections = {
    CommandCenter: ["nav.open(row.id)"],
    PagesWeb: ["nav.open(c)"],
    SwarmPane: ["onOpenPeer: { nav.open($0) }"],
    SwarmApp: ["SwarmRouting.agentDestination(", "nav.open(conv)", "nav.open(targetID)", "nav.open(id)",
      "if let current { lastMainChat = current }", "lastMainChat.map(resolvedSessionID)"],
    Shortcuts: ["nav.open(entry.id)", "nav.open(conv)", "open(crew[n])", "open(crew[next])"],
    AgentMenu: ["nav.open(parent)"],
    "AgentDetail/ContextAndTriggersPanel": ["dismissAndRun { [nav] in nav.open(conv) }"],
    "AgentDetail/UnifiedTraceStudioView": ["nav.open(parent)"],
  };
  for (const [file, calls] of Object.entries(selections)) {
    const swift = source(file);
    for (const call of calls) if (!swift.includes(call)) problems.push(file + " missing " + call);
  }
  for (const file of ["CommandCenter", "Shortcuts", "PagesWeb", "ThreadsView", "ChatView", "SwarmPane"]) {
    if (/\b(?:openMember|openBeside)\((?!let )/.test(source(file))) {
      problems.push(file + " bypasses agent selection");
    }
  }
  for (const file of ["ChatView", "ArtifactPaneView", "FileViewer"]) {
    const mention = source(file).split("case .openSession(let sid), .openMember(let sid):")[1]?.split("case .")[0] || "";
    if (mention.trim() !== "nav.open(sid)") problems.push(file + " must route links through Nav.open");
  }
  if (!source("ChatView").includes("if handlesCommands, HardwareKeyboard.isConnected")
      || !source("SwarmApp").includes("transferChatFocus(toPane: true)")
      || !source("SwarmApp").includes("transferChatFocus(toPane: false)")
      || /onChange\(of: nav.current\)[^{]*\{[^}]*keys.paneFocused = false/.test(source("Shortcuts"))) {
    problems.push("Only the selected chat may claim keyboard focus after navigation");
  }
  if (problems.length) throw Error(problems.join("\n"));
  console.log("agent navigation lint: PASSED");
}

// SwiftUI can deliver the transcript watch before the parent changes session.
{
  const chat = fs.readFileSync(swiftPath("ChatView.swift"), "utf8");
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
  const cc = fs.readFileSync(swiftPath("CommandCenter.swift"), "utf8")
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
  const field = between("private struct PaletteField", "#if os(macOS)");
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
// shares the panel background on every device.
{
  const src = fs.readFileSync(swiftPath("Composer.swift"), "utf8");
  const controlsSrc = fs.readFileSync(swiftPath("Composer/IOSComposerControls.swift"), "utf8");
  const composerAll = src + "\n" + controlsSrc;
  const modelSrc = fs.readFileSync(swiftPath("ComposerModel.swift"), "utf8");
  const macSrc = ["MacComposer.swift", "MacComposerState.swift", "MacComposerViews.swift", "MacComposerTextField.swift"]
    .map((f) => fs.readFileSync(path.join(dir, "Platform/Mac", f), "utf8"))
    .join("\n");
  const problems = [];
  if (!/private let progressButton = ProgressCapsule\(\)/.test(src) || !/final class ProgressCapsule: UIControl/.test(src)) {
    problems.push("Composer.swift: progressButton must be the hand-laid ProgressCapsule, not a configured UIButton");
  }
  // Native Mac NSTextView decides Return directly from NSEvent modifier flags (`ReturnIntent.of(flags:)`)
  // and never intercepts keys while IME composition (`hasMarkedText()`) is active.
  if (!macSrc.includes("ReturnIntent.of(flags:") || !macSrc.includes("hasMarkedText()")) {
    problems.push("MacComposer.swift: native Mac NSTextView must check hasMarkedText() and ReturnIntent.of(flags:)");
  }
  // NSTextView accepts file URLs itself and inserts local paths before the parent sees a drop.
  const field = macSrc.slice(macSrc.indexOf("final class MacComposerTextView:"));
  if (!/override func performDragOperation\b[\s\S]*?sender\.draggingPasteboard[\s\S]*?onAttachments\?\([\s\S]*?super\.performDragOperation/.test(field)
      || !field.includes("onAttachments?(.general)")) {
    problems.push("MacComposerTextView: import dropped and pasted files as attachments, keeping text drops native");
  }
  const trace = fs.readFileSync(swiftPath("BugReport.swift"), "utf8");
  if (/let p = event\.locationInWindow[\s\S]{0,250}Int\(p\.[xy]\)/.test(trace)) {
    problems.push("BugReport.swift: system panels can send non-finite pointer coordinates");
  }
  // @ and / anywhere; only typing opens a menu (both iOS and Mac).
  if (!src.includes("ComposerTrigger.token(in:") || !src.includes("ComposerTrigger.typed(") || /\(\^\|\\\\s\)@/.test(src) || src.includes("A slash command only as the message's first word")) {
    problems.push("Composer.swift: find @ and / tokens with ComposerTrigger, anywhere in the draft");
  }
  if (!macSrc.includes("ComposerTrigger.token(in:") || !macSrc.includes("ComposerTrigger.typed(")) {
    problems.push("MacComposer.swift: find @ and / tokens with ComposerTrigger, anywhere in the draft");
  }
  if (!macSrc.includes("AnnotationCodec.compose(") || !macSrc.includes("AnnotationCodec.split(")) {
    problems.push("MacComposer.swift: unified annotations must reuse AnnotationCodec from AgentixCore");
  }
  const macViewsSrc = fs.readFileSync(path.join(dir, "Platform/Mac", "MacComposerViews.swift"), "utf8");
  const macFieldSrc = fs.readFileSync(path.join(dir, "Platform/Mac", "MacComposerTextField.swift"), "utf8");
  const macComposerSrc = fs.readFileSync(path.join(dir, "Platform/Mac", "MacComposer.swift"), "utf8");
  if (/if\s+state\.voicePhase\s*!=\s*\.idle\s*\{[\s\S]*?ScrollView[\s\S]*?voicePreviewText/.test(macViewsSrc) ||
      /min\(\s*140\s*,\s*state\.measuredFieldHeight\s*\)/.test(macSrc)) {
    problems.push("MacComposer*.swift: keep MacComposerTextField mounted during voice without a separate 140pt SwiftUI preview cap (prevents multiline height jump)");
  }
  const extractClampedCalls = (s) => {
    const marker = "ComposerFieldHeight.clamped(";
    const calls = [];
    let pos = 0;
    while ((pos = s.indexOf(marker, pos)) !== -1) {
      let depth = 1;
      let i = pos + marker.length;
      while (i < s.length && depth > 0) {
        if (s[i] === "(") depth += 1;
        else if (s[i] === ")") depth -= 1;
        i += 1;
      }
      calls.push(s.slice(pos, i));
      pos = i;
    }
    return calls;
  };
  const macClampCalls = extractClampedCalls(macFieldSrc);
  if (macClampCalls.length < 1 || !macClampCalls.every((c) => /\bmaxLines:\s*m\.maxLines\b/.test(c)) ||
      !macFieldSrc.includes("ComposerFieldHeight.usableTextContainerWidth(")) {
    problems.push("MacComposerTextField.swift: measure height through ComposerFieldHeight.clamped(..., maxLines: m.maxLines) and guard width with usableTextContainerWidth");
  }
  const iosMeasureSlice = src.slice(src.indexOf("private func measureFieldHeight("), src.indexOf("private var stripHeight:"));
  const iosClampCalls = extractClampedCalls(iosMeasureSlice);
  if (iosClampCalls.length !== 2 || !iosClampCalls.every((c) => /\bmaxLines:\s*m\.maxLines\b/.test(c)) ||
      /line\s*\*\s*6\s*\+\s*2\s*\*\s*inset/.test(src)) {
    problems.push("Composer.swift: both idle and voice branches of measureFieldHeight must call ComposerFieldHeight.clamped(..., maxLines: m.maxLines)");
  }
  const macSubmitSlice = macComposerSrc.slice(macComposerSrc.indexOf("func submit(_ mode: String)"), macComposerSrc.indexOf("func submit(_ mode: String)") + 180);
  const iosSubmitSlice = src.slice(src.indexOf("func submit(_ mode: String)"), src.indexOf("func submit(_ mode: String)") + 180);
  if (!macSubmitSlice.includes("state.voicePhase == .idle") || !iosSubmitSlice.includes("voice.phase == .idle")) {
    problems.push("MacComposer.swift / Composer.swift: submit(_:) must reject submissions while voice dictation is active (prevents Cmd+Return sending pre-voice draft)");
  }
  const iosFinalSlice = src.slice(src.indexOf('case "final":'), src.indexOf('case "cancelled":'));
  const macFinalSlice = macComposerSrc.slice(macComposerSrc.indexOf('case "final":'), macComposerSrc.indexOf('case "cancelled":'));
  if (iosFinalSlice.includes("exitVoice(restore: false)") || macFinalSlice.includes("exitVoice(restore: false)") ||
      !iosFinalSlice.includes("exitVoice(finalText:") || !macFinalSlice.includes("exitVoice(finalText:")) {
    problems.push("MacComposer.swift / Composer.swift: voice final must commit combined text atomically in exitVoice(finalText:) before relayout");
  }
  for (const view of ["field", "textView", "voicePreview"]) {
    const fills = src.match(new RegExp("\\b" + view + "\\.backgroundColor = [^\\n]*", "g")) || [];
    if (fills.length !== 1 || !/= \.clear$/.test(fills[0])) {
      problems.push(`Composer.swift: ${view} must stay transparent over the glass panel`);
    }
  }
  const macInput = macViewsSrc.slice(macViewsSrc.indexOf("MacComposerTextField(state:"), macViewsSrc.indexOf("Spacer().frame(height: m.rowGap)"));
  if (!macInput || macInput.includes(".background") || !macFieldSrc.includes("scroll.drawsBackground = false") ||
      !macFieldSrc.includes("tv.drawsBackground = false")) {
    problems.push("MacComposer: keep the input, scroll view and text view transparent over the glass panel");
  }
  // Neutral light grays (the user picked option B, 2026-12-16): no system fills on the composer's chrome.
  if (/\.(tertiary|quaternary|secondary)?[sS]ystemFill\b/.test(composerAll.replace(/\/\/[^\n]*/g, "")) ||
      /static let field = PlatformColor\.dynamic/.test(modelSrc) ||
      !/static let control = PlatformColor\.dynamic\(light: PlatformColor\.black\.withAlphaComponent\(0\.05\), dark: PlatformColor\.white\.withAlphaComponent\(0\.1\)\)/.test(modelSrc)) {
    problems.push("ComposerModel.swift: the composer's grays are ComposerFill (transparent field, controls at 5% black or 10% white), never a system fill");
  }
  if (!/glass\.isInteractive = interactive/.test(src) || !/updateGlassPress\(\)/.test(src.slice(src.indexOf("func textViewDidBeginEditing"), src.indexOf("func textViewDidBeginEditing") + 200))) {
    problems.push("Composer.swift: the panel's glass must be interactive while the text has no focus");
  }
  if (/\.systemBackground\b/.test(composerAll.replace(/\/\/[^\n]*/g, ""))) {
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
  if (!/private let annotationShelf = ComposerAnnotationShelf\(\)/.test(src) ||
      !/Self\.setUnscaledFrame\(annotationShelf,/.test(panelLayout) ||
      !/annotationShelf\.frame\.contains\(/.test(src)) {
    problems.push("Composer.swift: unified annotations must live in ComposerAnnotationShelf, laid out with setUnscaledFrame in layoutPanel and excluded from holdRecognizer");
  }
  const hostSrc = fs.readFileSync(swiftPath("ChatWebHost.swift"), "utf8")
    + "\n" + fs.readFileSync(swiftPath("WebHost/IOSChatWebHost.swift"), "utf8");
  if (!/composer\.configure\(next, draft: draft\)\s+composerConfig = next/.test(hostSrc)) {
    problems.push("ChatWebHost.swift: let configure flush the outgoing draft before switching session IDs");
  }
  const composerModel = fs.readFileSync(swiftPath("ComposerModel.swift"), "utf8");
  if (!/await load\(\)\s+guard let self, draftID == destination/.test(composerModel)) {
    problems.push("ComposerModel.swift: recheck the destination after loading attachments");
  }
  // A chat switch shows its composer at once: one gate (`canMove`) for every animation, held from the
  // tap (`motionHeld`) until the transcript has arrived.
  for (const [name, code] of [["Composer.swift", src], ["MacComposer.swift", macComposerSrc]]) {
    if (!/var motionHeld = false/.test(code) || !/private var canMove: Bool \{ !motionHeld && /.test(code) ||
        (code.match(/!(self\.)?suppressChromeAnimation/g) || []).length !== 1) {
      problems.push(`${name}: every animation must go through canMove, which motionHeld closes during a chat switch`);
    }
  }
  if ((macComposerSrc.match(/animateTransitions = true/g) || []).length !== 1) {
    problems.push("MacComposer.swift: set state.animateTransitions from canMove, never to a bare true (voice drafts re-enabled motion on every chat switch)");
  }
  if (!/if swapping \{ (?:composer\?\.motionHeld = true|holdComposerMotion\(\)) \}[\s\S]*configureComposer\(next, draft:/.test(hostSrc)
      || !hostSrc.includes("composer?.motionHeld = true")
      || !hostSrc.includes("func releaseComposerMotion()")) {
    problems.push("ChatWebHost.swift: setSession must hold the composer's motion before configuring it for another chat, and release it on arrival");
  }
  // The toolbar and the placeholders animate on other curves than the panel: they need their own geometry.
  if (!/\.animation\(standardAnim, value: voiceActive\)\s*(\/\/[^\n]*\s*)*\.geometryGroup\(\)/.test(macViewsSrc) ||
      !/\.transaction \{ \$0\.animation = nil \}\s*\.geometryGroup\(\)/.test(macViewsSrc)) {
    problems.push("MacComposerViews.swift: the toolbar and the placeholder need .geometryGroup(), or they drop below the panel and spring back when it grows");
  }
  const syncCoversStart = hostSrc.indexOf("func syncComposerCovers(");
  if (syncCoversStart < 0) {
    problems.push("ChatWebHost.swift: syncComposerCovers(_:) not found");
  } else {
    const syncCoversSrc = hostSrc.slice(syncCoversStart, syncCoversStart + 900);
    if (/next\s*!=\s*sentCovers\s*\|\|\s*animated\s*!=\s*nil/.test(syncCoversSrc)) {
      problems.push("ChatWebHost.swift: syncComposerCovers must not bypass dedup on bare animated != nil (use keyboardMoving || settled)");
    }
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
  const tabs = fs.readFileSync(swiftPath("PaneTabs.swift"), "utf8");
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
  const theme = fs.readFileSync(swiftPath("Theme.swift"), "utf8");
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
  const appSrc = fs.readFileSync(swiftPath("SwarmApp.swift"), "utf8");
  const paneSrc = fs.readFileSync(swiftPath("SwarmPane.swift"), "utf8");
  const problems = [];
  // AppKit handles pointer events in the title bar even when a SwiftUI button
  // underneath it is visible. Both states belong in the toolbar itself.
  const split = paneSrc.slice(paneSrc.indexOf("struct SplitDetail"), paneSrc.indexOf(".animation(reduceMotion"));
  if (/\.ignoresSafeArea\(\.container, edges: \.top\)/.test(split)) {
    problems.push("SwarmPane.swift: never put split controls underneath the window toolbar");
  }
  const pane = paneSrc.slice(paneSrc.indexOf("struct SwarmPane:"));
  const chat = fs.readFileSync(swiftPath("ChatView.swift"), "utf8");
  const bar = fs.readFileSync(swiftPath("PaneSafariBar.swift"), "utf8");
  // Main Mac chat extends under its fading header bar (`MacChatHeaderBar`), suppressing the
  // CSS `.top-fade` wash while keeping the shared window toolbar transparent for the right pane.
  const chatLayout = chat.slice(chat.indexOf("private var mainChatContent:"), chat.indexOf("private let headerRoom:"));
  const macLayout = chatLayout.replace(/#if os\(macOS\)([\s\S]*?)#else[\s\S]*?#endif/g, "$1");
  if (!chat.includes(".toolbarBackgroundVisibility(.hidden, for: .windowToolbar)") ||
      !/ignoresSafeArea\(\.container, edges: \[\.top, \.bottom\]\)/.test(macLayout) ||
      !macLayout.includes("MacChatHeaderBar(") ||
      /TopEdgeBlur\(/.test(macLayout) ||
      !chat.includes("host.suppressTopFade = true")) {
    problems.push("ChatView.swift: Mac main chat must extend under MacChatHeaderBar with suppressTopFade = true and a transparent window toolbar");
  }
  // Mac right pane shares `MacChatHeaderBar` (a gradient, no opaque paper backdrop) and
  // suppresses the web `.top-fade` mask across Member, Artifact, and document File views while
  // letting Overview scroll unclipped behind the bar.
  const paneBody = pane.slice(pane.indexOf("var body: some View {"), pane.indexOf("private var toolbarWidth:"));
  const memberPane = pane.slice(pane.indexOf("private struct MemberPane:"));
  const inPaneSlice = chat.slice(chat.indexOf("if inPane {"), chat.indexOf("} else {"));
  const inPaneMac = inPaneSlice.match(/#if os\(macOS\)([\s\S]*?)#else/)?.[1] || "";
  const artifactInsets = fs.readFileSync(swiftPath("ArtifactPaneView.swift"), "utf8")
    .match(/private func applyHostInsets\(\)\s*\{([\s\S]*?)\n    \}/)?.[1] || "";
  const fileInsets = fs.readFileSync(swiftPath("FileViewer.swift"), "utf8")
    .match(/private func applyHostInsets\(\)\s*\{([\s\S]*?)\n    \}/)?.[1] || "";
  const overviewBody = fs.readFileSync(swiftPath("PaneOverviewView.swift"), "utf8");
  const overviewMacEdge = overviewBody.match(/\.refreshable[\s\S]*?#if os\(macOS\)([\s\S]*?)#else/)?.[1] || "";
  if (!paneBody.includes("MacChatHeaderBar(height: topSafeInset)") ||
      /Color\.paper\s*\n\s*\.frame\(height:\s*topSafeInset\)/.test(paneBody)) {
    problems.push("SwarmPane.swift: Mac right pane must use MacChatHeaderBar(height: topSafeInset) without an opaque Color.paper top backdrop");
  }
  if (!/ignoresSafeArea\(\.container, edges: \[\.top, \.bottom\]\)/.test(inPaneMac) ||
      !inPaneMac.includes("applyMacPaneHeaderChrome()") ||
      !memberPane.includes("nav.paneHost.suppressTopFade = true") ||
      !/topSafeInset > 0/.test(memberPane)) {
    problems.push("ChatView.swift / SwarmPane.swift: Mac MemberPane must extend under the top bar with topSafeInset clearance and suppressTopFade = true");
  }
  if (!/#if os\(macOS\)[\s\S]*?host\.inner\.suppressTopFade = true/.test(artifactInsets) ||
      !/#if os\(macOS\)[\s\S]*?host\.inner\.suppressTopFade = true/.test(fileInsets)) {
    problems.push("ArtifactPaneView.swift / FileViewer.swift: Mac right-pane web subpages must set suppressTopFade = true in applyHostInsets()");
  }
  if (/\.clipped\(\)/.test(overviewMacEdge)) {
    problems.push("PaneOverviewView.swift: Mac Overview ScrollView must not clip at the top safe area behind MacChatHeaderBar");
  }
  const pdfSrc = fs.readFileSync(swiftPath("FilePDFView.swift"), "utf8");
  if (!pane.includes("ref.isPDF ? topSafeInset : 0") ||
      !pane.includes("overlayTopInset: pdfOverlayTopInset") ||
      !pdfSrc.includes("topLimit: overlayTopInset + 8") ||
      !pdfSrc.includes("topInset: overlayTopInset")) {
    problems.push("SwarmPane.swift / FilePDFView.swift: Mac PDF overlays must respect overlayTopInset (topSafeInset) so selection orbs and region bars stay clear of MacChatHeaderBar");
  }
  // A named return button and inline history can crowd the address out of a narrow toolbar.
  if (!/let agent = stackedAgent, availableWidth >=/.test(bar) ||
      !bar.includes("nav.pane = stackedAgent ?? .members") ||
      !bar.includes("historyInMenu: availableWidth <") ||
      !/if historyInMenu \{[\s\S]*?Button\("Back"[\s\S]*?Button\("Forward"/.test(bar)) {
    problems.push("PaneSafariBar.swift: preserve the return destination and page history in narrow panes");
  }
  // Without a flexible spacer AppKit packs actions against the leading controls,
  // shifting the right toggle away from the edge whenever the sidebar opens.
  if (!/ToolbarSpacer\(\.flexible, placement: \.primaryAction\)/.test(chat) ||
      !/var effectiveBarHeight: CGFloat \{\s*#if os\(macOS\)\s*(?:\/\/[^\n]*\s*)*0\b/.test(pane)) {
    problems.push("Mac pane controls must align to the trailing edge without reserving a second row");
  }
  if (!/ToolbarItem\(placement: \.primaryAction\)\s*\{\s*PaneSidebarToggle\(/.test(split) ||
      !/ToolbarItem\(placement: \.primaryAction\)\s*\{\s*paneBar\b/.test(pane)) {
    problems.push("SwarmPane.swift: host both the closed toggle and open pane bar in native toolbar items on Mac");
  }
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
  if (!/private\(set\)\s+var\s+drawer:\s*Drawer\s*=\s*\.none/.test(appSrc)) {
    problems.push("SwarmApp.swift: Nav.drawer must be private(set) so all writes route through setDrawer(_:animated:)");
  }
  if (!/func\s+setDrawer\(_\s+next:\s*Drawer,\s*animated:\s*Bool\)/.test(appSrc)) {
    problems.push("SwarmApp.swift: Nav must expose setDrawer(_:animated:)");
  }
  const drawerWriteSrc = [appSrc, fs.readFileSync(swiftPath("AgentMenu.swift"), "utf8"), fs.readFileSync(swiftPath("Shortcuts.swift"), "utf8")].join("\n");
  if (/withAnimation\([^)]*\)\s*\{[^}]*\b(drawer|setDrawer)\b/.test(drawerWriteSrc)) {
    problems.push("SwarmApp.swift / AgentMenu.swift / Shortcuts.swift: never mutate drawer inside imperative withAnimation (use setDrawer(_:animated:))");
  }
  const compactBranchStart = appSrc.indexOf("if compact ?? (sizeClass == .compact)");
  const compactGeoIdx = appSrc.indexOf("GeometryReader {", compactBranchStart);
  const compactHeader = appSrc.slice(compactBranchStart, compactGeoIdx);
  if (!/\bnav\.drawer\b/.test(compactHeader)) {
    problems.push("SwarmApp.swift: compact columns must read nav.drawer unconditionally before GeometryReader");
  }
  const selectMainSlice = appSrc.slice(appSrc.indexOf("private func selectMain("), appSrc.indexOf("func openPage("));
  if (/\bwithoutAnimation\b/.test(selectMainSlice)) {
    problems.push("SwarmApp.swift: selectMain must keep chat selection and drawer dismissal in one plain transaction (no withoutAnimation transaction split)");
  }
  const tabsSrc = fs.readFileSync(swiftPath("PaneTabs.swift"), "utf8");
  const combinedPaneSrc = appSrc + "\n" + paneSrc + "\n" + bar + "\n" + tabsSrc;
  if (/\b(?:threeColumns|threeColumnMinWidth|PaneColumn|columnMainShare|columnContentShare)\b/.test(combinedPaneSrc)) {
    problems.push("SplitDetail must remain single right pane beside main chat (three-column detail mode removed)");
  }
  const hstackSlice = split.slice(split.indexOf("HStack(spacing: 0)"), split.indexOf(".offset(x: over"));
  if ((hstackSlice.match(/\bSwarmPane\(/g) || []).length !== 1) {
    problems.push("SwarmPane.swift: SplitDetail HStack must render exactly one SwarmPane beside the main chat");
  }
  const paneBarSlice = pane.slice(pane.indexOf("private var paneBar:"), pane.indexOf("@ViewBuilder private var content:"));
  if (/CGFloat\.infinity/.test(paneBarSlice) || !/let availableWidth = barWidth\b/.test(paneBarSlice)) {
    problems.push("SwarmPane.swift: paneBar must pass barWidth (not CGFloat.infinity) on iOS/iPadOS so narrow panes fold controls");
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
  const host = fs.readFileSync(swiftPath("WebHost/ChatWebHostSerialization.swift"), "utf8");
  const models = fs.readFileSync(swiftPath("Models.swift"), "utf8");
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

// Native AppKit hygiene: zero Mac Catalyst branches and zero AppKit private-class / runtime reflection
// hacks (`NSClassFromString`, `UINSWindow`, `UINSMouseEventTranslator`, `NSTitlebarContainerView`).
{
  const allSwarmSwift = fs.readdirSync(dir, { recursive: true })
    .filter((f) => f.endsWith(".swift") && f !== "Web" && !f.startsWith("Web" + path.sep));
  const problems = [];
  const monitor = fs.readFileSync(swiftPath("Platform/Mac/MacKeyMonitor.swift"), "utf8");
  if (!monitor.includes("event.window === window")) {
    problems.push("MacKeyMonitor.swift: local key monitors must only intercept events in the originating window");
  }
  for (const rel of allSwarmSwift) {
    const file = path.join(dir, rel);
    fs.readFileSync(file, "utf8").split("\n").forEach((line, i) => {
      if (/^\s*\/\//.test(line)) return;
      if (/\btargetEnvironment\(\s*macCatalyst\s*\)/.test(line)) {
        problems.push(`${rel}:${i + 1}: Mac Catalyst branch remaining (use os(macOS) / os(iOS))`);
      }
      if (/\b(?:NSClassFromString|UINSWindow|UINSMouseEventTranslator|UINSInputView|NSTitlebarContainerView|NSThemeFrame)\b/.test(line)) {
        problems.push(`${rel}:${i + 1}: private AppKit/Catalyst runtime reflection remaining (use public AppKit APIs)`);
      }
      if (/\bNSImage\s*\(\s*size\s*:[^)]*flipped\s*:/.test(line)) {
        problems.push(`${rel}:${i + 1}: lazy NSImage(size:flipped:drawingHandler:) crashes under Swift 6 when rasterized off MainActor (render eagerly into CGContext -> NSImage(cgImage:size:))`);
      }
    });
  }
  if (problems.length) {
    console.error("native AppKit hygiene check FAILED:\n  " + problems.join("\n  "));
    process.exit(1);
  }
  console.log("native AppKit hygiene lint: PASSED");
}

// Recycled member sessions must update the iPhone drawer stack in place (never push a duplicate
// page on top of the retired session ID, which traps Back in a recycle loop).
{
  const appSrc = fs.readFileSync(swiftPath("SwarmApp.swift"), "utf8");
  const membersSrc = fs.readFileSync(swiftPath("MembersView.swift"), "utf8");
  const problems = [];
  const applySlice = appSrc.split("func applyRecycledMembers(")[1]?.split("func followRecycledMember(")[0] || "";
  if (!applySlice.includes("phoneDrawer.mapPagesInPlace") || !applySlice.includes("replacingTop = true")) {
    problems.push("SwarmApp.swift: applyRecycledMembers must rewrite phoneDrawer in place with replacingTop = true");
  }
  if (!appSrc.includes("nav.recycledPaneReplacements(in: model.createdNew)") ||
      !appSrc.includes("nav.applyRecycledMembers(updates)")) {
    problems.push("SwarmApp.swift: Detail must watch recycledPaneReplacements across pane, agentPane, and phoneStack");
  }
  if (!appSrc.includes("nav.followRecycledCurrent(from: current, to: target)")) {
    problems.push("SwarmApp.swift: Detail must route main-chat recycles through followRecycledCurrent");
  }
  if (!membersSrc.includes("SwarmRouting.resolvedSession(oldScope, replacements: model.createdNew) == newScope")) {
    problems.push("MembersView.swift: scopeID onChange must not reset the iPhone drawer on main-chat recycle");
  }
  if (problems.length) {
    console.error("recycled pane navigation check FAILED:\n  " + problems.join("\n  "));
    process.exit(1);
  }
  console.log("recycled pane navigation lint: PASSED");
}

// Inline agentText must combine SwiftUI Text runs via BalancedReduce (O(log n) tree depth) so
// dense mention strings never overflow iOS Thread 0's 1 MB stack, and single-line Agent Detail
// previews must bound input without stripping literal tool paths/globs.
{
  const spanSrc = fs.readFileSync(swiftPath("AgentSpan.swift"), "utf8");
  const explorerSrc = fs.readFileSync(swiftPath("AgentDetail/TraceExplorerView.swift"), "utf8");
  const readerSrc = fs.readFileSync(swiftPath("AgentDetail/TraceItemReader.swift"), "utf8");
  const problems = [];
  if (!spanSrc.includes("BalancedReduce.combine") || /out\s*=\s*Text\("\\\(out\)/.test(spanSrc)) {
    problems.push("AgentSpan.swift: agentText must combine runs with BalancedReduce.combine instead of a linear Text fold");
  }
  const partsSlice = explorerSrc.split("private func stepRowParts(")[1]?.split("private func turnOriginLabel(")[0] || "";
  const branch = (label, nextLabel) => {
    const after = partsSlice.split(label)[1] || "";
    return nextLabel ? (after.split(nextLabel)[0] || "") : after;
  };
  const userBranch = branch("case .user:", "case .peer:");
  const peerBranch = branch("case .peer:", "case .reply:");
  const replyBranch = branch("case .reply:", "case .thought:");
  const thoughtBranch = branch("case .thought:", "case .error:");
  const errorBranch = branch("case .error:", "case .tool, .live:");
  const toolBranch = branch("case .tool, .live:", null);

  if (!/return\s*\(\s*""\s*,\s*plainPreview\(/.test(userBranch)) {
    problems.push("TraceExplorerView.swift: stepRowParts .user branch must return plainPreview(...)");
  }
  if (!peerBranch.includes("literalPreview(") || !peerBranch.includes("boundedInboxPreview(")) {
    problems.push("TraceExplorerView.swift: stepRowParts .peer branch must bound sender with literalPreview and body with boundedInboxPreview");
  }
  if (!/return\s*\(\s*""\s*,\s*plainPreview\(/.test(replyBranch)) {
    problems.push("TraceExplorerView.swift: stepRowParts .reply branch must return plainPreview(...)");
  }
  if (!thoughtBranch.includes("limitedBy: trimmed.endIndex") || !thoughtBranch.includes("plainPreview(")) {
    problems.push("TraceExplorerView.swift: stepRowParts .thought branch must slice prefix with limitedBy before splitting and return plainPreview(...)");
  }
  if (!/return\s*\(\s*"Error"\s*,\s*plainPreview\(/.test(errorBranch)) {
    problems.push("TraceExplorerView.swift: stepRowParts .error branch must return plainPreview(...)");
  }
  const actAssignments = toolBranch.match(/\bact\s*=\s*[^\n]+/g) || [];
  const detailAssignments = toolBranch.match(/\bdetail\s*=\s*[^\n]+/g) || [];
  if (actAssignments.length < 3 || actAssignments.some((line) => !line.includes("literalPreview("))) {
    problems.push("TraceExplorerView.swift: every act assignment in .tool/.live must be bounded with literalPreview(...)");
  }
  if (detailAssignments.length < 3 || detailAssignments.some((line) => !line.includes("literalPreview("))) {
    problems.push("TraceExplorerView.swift: every detail assignment in .tool/.live must be bounded with literalPreview(...)");
  }
  if (toolBranch.includes("plainPreview(")) {
    problems.push("TraceExplorerView.swift: tool rows must use literalPreview (never plainPreview) to preserve paths/globs");
  }
  const boundedHelper = readerSrc.split("func boundedInboxPreview(")[1]?.split("// MARK:")[0] || "";
  if (!boundedHelper.includes("limitedBy: body.endIndex") || !boundedHelper.includes("plainPreview(StepText.inbox(rawHead)")) {
    problems.push("TraceItemReader.swift: boundedInboxPreview must slice rawHead with limitedBy: body.endIndex before StepText.inbox");
  }
  const multilineRow = readerSrc.split("private func multilinePropertyRow(")[1]?.split("private func dottedKeyLabel(")[0] || "";
  if (
    !multilineRow.includes("TraceContentPresentation.style(") ||
    !multilineRow.includes("TraceContentPresentation.clampBudget(") ||
    !multilineRow.includes("TraceContentPresentation.clamp(")
  ) {
    problems.push("TraceItemReader.swift: multilinePropertyRow must delegate prose/uncollapsed styling and half-screen clamping to TraceContentPresentation");
  }
  const readerBody = readerSrc.split("var body: some View")[1]?.split("private func desktopHeader(")[0] || "";
  if (!readerBody.includes(".onGeometryChange(for: CGSize.self)")) {
    problems.push("TraceItemReader.swift: body ScrollView must measure viewport size via .onGeometryChange(for: CGSize.self) for half-screen clamping");
  }
  if (problems.length) {
    console.error("agent detail stack-safety check FAILED:\n  " + problems.join("\n  "));
    process.exit(1);
  }
  console.log("agent detail stack-safety lint: PASSED");
}

// Native macOS activity must not let a stale `App`-level `scenePhase` captured in `rootView.onAppear`
// poison `NotificationManager.isAppActive` and silently block read-acks and presence, must serialize
// presence updates without flashing an old session on idle A -> B switches, and must scope focus and
// read-acks to visible non-miniaturized windows.
{
  const appSrc = fs.readFileSync(swiftPath("SwarmApp.swift"), "utf8");
  const notifSrc = fs.readFileSync(swiftPath("Notifications.swift"), "utf8");
  const winSrc = fs.readFileSync(swiftPath("Platform/Mac/MacWindow.swift"), "utf8");
  const chatSrc = fs.readFileSync(swiftPath("ChatView.swift"), "utf8");
  const modelSrc = fs.readFileSync(swiftPath("AppModel.swift"), "utf8");
  const problems = [];
  const rootViewSlice = appSrc.split("private var rootView:")[1]?.split("var body: some Scene")[0] || "";
  if (rootViewSlice.includes("updateScenePhase(")) {
    problems.push("SwarmApp.swift: rootView.onAppear must not call updateScenePhase(scenePhase) with a captured App scenePhase");
  }
  if (!appSrc.includes(".onChange(of: scenePhase, initial: true)")) {
    problems.push("SwarmApp.swift: WindowGroup must seed scenePhase via .onChange(of: scenePhase, initial: true)");
  }
  const phaseSlice = appSrc.split(".onChange(of: scenePhase, initial: true)")[1]?.split("if phase == .background")[0] || "";
  if (!phaseSlice.includes("NotificationManager.shared.isAppActive") || !phaseSlice.includes("activelyVisibleSessionIDs")) {
    problems.push("SwarmApp.swift: scenePhase .active handler must guard markRead on isAppActive and activelyVisibleSessionIDs");
  }
  const sidebarOpens = appSrc.match(/ThreadsView\s*\(\s*open:\s*\{[\s\S]*?\}\s*(?:,\s*sidebar:\s*true)?\)/g) || [];
  if (sidebarOpens.length < 3 || sidebarOpens.some((call) => !call.includes("openFromSidebar(") || call.includes("nav.open("))) {
    problems.push("SwarmApp.swift: every ThreadsView(open:) call site must route through openFromSidebar instead of raw nav.open");
  }
  const openHelperSlice = appSrc.split("private func openFromSidebar(")[1]?.split("private func handleNotificationRoute(")[0] || "";
  const openPos = openHelperSlice.indexOf("nav.open(id)");
  const interactPos = openHelperSlice.search(/recordInteraction\s*\(\s*activeSession:/);
  if (openPos < 0 || interactPos < 0 || interactPos < openPos) {
    problems.push("SwarmApp.swift: openFromSidebar must navigate via nav.open(id) before recordInteraction(activeSession:windowID:)");
  }
  if (!notifSrc.includes("AppActivityState(isMac: true)") || !notifSrc.includes("NSWindow.willCloseNotification") || !notifSrc.includes("PresenceDeliveryQueue") || !notifSrc.includes("newlyVisibleSessions(") || !notifSrc.includes("ensurePresenceBackgroundTask()")) {
    problems.push("Notifications.swift: macOS activity must use AppActivityState, observe NSWindow visibility, mark newly restored windows read, serialize presence via PresenceDeliveryQueue, and acquire iOS background assertions on enqueue");
  }
  if (!winSrc.includes("func visibleChatWindowIDs(") || !winSrc.includes("NotificationManager.shared.syncMacActivityState()")) {
    problems.push("MacWindow.swift: chat window adoption and visibleChatWindowIDs must feed NotificationManager.syncMacActivityState()");
  }
  const viewingSlice = notifSrc.split("private func isCurrentlyViewing(")[1]?.split("func isWindowActive(")[0] || "";
  if (!viewingSlice || /model\??\.visibleSessionIDs/.test(viewingSlice) || !viewingSlice.includes("activity.effectiveVisibleSessions(visibleWindowOrder: [])")) {
    problems.push("Notifications.swift: iOS/iPadOS viewing helpers must delegate to AppActivityState (never model.visibleSessionIDs, which includes offscreen closed drawers/panes)");
  }
  const updateVisibleSlice = chatSrc.split("private func updateVisibleSession(")[1]?.split("private func bindHost(")[0] || "";
  if (!updateVisibleSlice.includes("allowMarkRead: !inPane || nav.isRightPaneVisible")) {
    problems.push("ChatView.swift: updateVisibleSession must gate retainVisible markRead on `!inPane || nav.isRightPaneVisible`");
  }
  const retainVisibleSlice = modelSrc.split("func retainVisible(")[1]?.split("func releaseVisible(")[0] || "";
  if (!retainVisibleSlice.includes("allowMarkRead") || !retainVisibleSlice.includes("if allowMarkRead && NotificationManager.shared.isWindowActive(windowID)")) {
    problems.push("AppModel.swift: retainVisible must gate markRead on allowMarkRead and isWindowActive");
  }
  if (problems.length) {
    console.error("macOS activity and read-ack check FAILED:\n  " + problems.join("\n  "));
    process.exit(1);
  }
  console.log("macOS activity and read-ack lint: PASSED");
}

// REST connection health & pane load recovery: single-connection HTTP/2 stalls must rotate the
// REST URLSession safely (finishTasksAndInvalidate, never cancelling in-flight POSTs), supersede
// stuck detail loads on retired generations / app activation / reconnect, and avoid a 120s blind
// spinner timeout on GET /v1/sessions/<id>.
{
  const apiSrc = fs.readFileSync(swiftPath("API.swift"), "utf8");
  const modelSrc = fs.readFileSync(swiftPath("AppModel.swift"), "utf8");
  const connSrc = fs.readFileSync(swiftPath("Model/AppModelConnection.swift"), "utf8");
  const chatSrc = fs.readFileSync(swiftPath("ChatView.swift"), "utf8");
  const problems = [];
  if (!apiSrc.includes("RestConnectionHealth()") || !apiSrc.includes("finishTasksAndInvalidate()")) {
    problems.push("API.swift: restSession must track RestConnectionHealth and retire stalled sessions via finishTasksAndInvalidate()");
  }
  if (apiSrc.includes("invalidateAndCancel()")) {
    problems.push("API.swift: never call invalidateAndCancel() on restSession (would abort in-flight non-idempotent POSTs)");
  }
  const detailSlice = apiSrc.split("func detail(")[1]?.split("\n    func ")[0] || "";
  if (!detailSlice.includes("DetailLoadPolicy.") || /\btimeout:\s*120\b/.test(detailSlice)) {
    problems.push("API.swift: detail() must use DetailLoadPolicy bounded timeouts rather than hardcoded 120s");
  }
  if (!modelSrc.includes("PlatformApp.didBecomeActive") || !modelSrc.includes("handleAppDidBecomeActive()")) {
    problems.push("AppModel.swift: must observe PlatformApp.didBecomeActive to recover stalled visible loads");
  }
  if (!connSrc.includes("API.onRestSessionRotated") || !connSrc.includes("handleRestSessionRotated(") || !connSrc.includes("DetailLoadPolicy.timeout(") || !connSrc.includes("detailLoads.plansForRotation(") || !connSrc.includes("DetailLoadTracker.shouldIgnoreCancellation(")) {
    problems.push("AppModelConnection.swift: must wire API.onRestSessionRotated, bound retries via DetailLoadTracker, and guard unexpected URLSession cancellation");
  }
  if (!chatSrc.includes('API.resetRestSession(reason: "manual_retry")')) {
    problems.push("ChatView.swift: manual .retryLoad must rotate restSession so Retry never reuses a wedged HTTP/2 connection");
  }
  if (problems.length) {
    console.error("REST load recovery check FAILED:\n  " + problems.join("\n  "));
    process.exit(1);
  }
  console.log("REST load recovery lint: PASSED");
}

// Unified Floating Liquid Glass modal chrome (Proposal A): native sheets across macOS and iOS must
// share ModalChrome.swift controls placed via native `.safeAreaBar(edge: .top, spacing: 0)` instead
// of legacy macOS Form dialogs, hardcoded top-fade overlays, or plain unstyled close buttons.
{
  const chromeSrc = fs.readFileSync(swiftPath("ModalChrome.swift"), "utf8");
  const bugSrc = fs.readFileSync(swiftPath("BugReport.swift"), "utf8");
  const studioSrc = fs.readFileSync(swiftPath("AgentDetail/UnifiedTraceStudioView.swift"), "utf8");
  const cardSrc = fs.readFileSync(swiftPath("AgentScanCard.swift"), "utf8");
  const iconSrc = fs.readFileSync(swiftPath("IconPicker.swift"), "utf8");
  const mediaSrc = fs.readFileSync(swiftPath("MediaPreviewSheet.swift"), "utf8");
  const transcriptSrc = fs.readFileSync(swiftPath("Transcript.swift"), "utf8");
  const reasoningSrc = fs.readFileSync(swiftPath("ReasoningView.swift"), "utf8");
  const problems = [];
  for (const sym of ["ModalGlassCloseButton", "ModalGlassPrimaryButton", "ModalGlassCluster", "ModalFormHeader", "ModalInspectorHeader"]) {
    if (!chromeSrc.includes(`struct ${sym}`)) problems.push(`ModalChrome.swift: missing ${sym}`);
  }
  const bugSheetSlice = bugSrc.split("struct BugReportSheet:")[1]?.split("// MARK: Top-level Presenter")[0] || "";
  if (!bugSheetSlice.includes("ModalFormHeader(") || !bugSheetSlice.includes("ModalGlassPrimaryButton(") || !bugSheetSlice.includes(".safeAreaBar(edge: .top")) {
    problems.push("BugReport.swift: BugReportSheet must use ModalFormHeader, ModalGlassPrimaryButton, and .safeAreaBar(edge: .top)");
  }
  if (/\bForm\s*\{/.test(bugSheetSlice) || bugSheetSlice.includes(".cancellationAction")) {
    problems.push("BugReport.swift: BugReportSheet must not regress to legacy macOS Form / cancellationAction toolbar");
  }
  if (!studioSrc.includes("ModalInspectorHeader") || !studioSrc.includes("ModalGlassCluster") || !studioSrc.includes("ModalGlassCloseButton")) {
    problems.push("UnifiedTraceStudioView.swift: Agent Detail header must use ModalInspectorHeader, ModalGlassCluster, and ModalGlassCloseButton");
  }
  if (!studioSrc.includes(".hitArea(.capsule)") || !studioSrc.includes(".hitArea(.circle)")) {
    problems.push("UnifiedTraceStudioView.swift: clustered glass sub-buttons must use .hitArea(...) so transparent pixels accept Mac clicks");
  }
  if (!cardSrc.includes("ModalInspectorHeader") || !cardSrc.includes("ModalGlassCloseButton") || !cardSrc.includes(".safeAreaBar(edge: .top")) {
    problems.push("AgentScanCard.swift: phone Agent Detail and Triggers sheets must use ModalInspectorHeader, ModalGlassCloseButton, and .safeAreaBar(edge: .top)");
  }
  if (!iconSrc.includes("ModalInspectorHeader") || !iconSrc.includes("ModalGlassCloseButton") || !iconSrc.includes(".safeAreaBar(edge: .top")) {
    problems.push("IconPicker.swift: IconPicker must use ModalInspectorHeader, ModalGlassCloseButton, and .safeAreaBar(edge: .top)");
  }
  if (!mediaSrc.includes("ModalInspectorHeader") || !mediaSrc.includes("ModalGlassCluster") || !mediaSrc.includes("ModalGlassCloseButton") || !mediaSrc.includes(".safeAreaBar(edge: .top")) {
    problems.push("MediaPreviewSheet.swift: MediaPreviewSheet must use ModalInspectorHeader, ModalGlassCluster, ModalGlassCloseButton, and .safeAreaBar(edge: .top)");
  }
  const mediaCluster = mediaSrc.split("ModalGlassCluster {")[1]?.split("ModalGlassCloseButton")[0] || "";
  if ((mediaCluster.match(/\.hitArea\(\.circle\)/g) || []).length < 3) {
    problems.push("MediaPreviewSheet.swift: all clustered Copy/Share/Region sub-buttons must use .hitArea(.circle)");
  }
  for (const sym of ["struct BoardMessageDetail:", "struct StepDetail:", "struct MarkdownSourceView:"]) {
    const slice = transcriptSrc.split(sym)[1]?.split("\nstruct ")[0] || "";
    if (!slice.includes("ModalInspectorHeader") || !slice.includes("ModalGlassCloseButton") || !slice.includes(".safeAreaBar(edge: .top")) {
      problems.push(`Transcript.swift: ${sym} must use ModalInspectorHeader, ModalGlassCloseButton, and .safeAreaBar(edge: .top)`);
    }
  }
  const closeSlice = reasoningSrc.split("private struct CloseButton:")[1] || "";
  if (!closeSlice.includes(".sharedBackgroundVisibility(.hidden)")) {
    problems.push("ReasoningView.swift: macOS CloseButton ToolbarItem must hide shared toolbar background to prevent double-glass");
  }
  if (problems.length) {
    console.error("unified modal chrome check FAILED:\n  " + problems.join("\n  "));
    process.exit(1);
  }
  console.log("unified modal chrome lint: PASSED");
}

// Native macOS Composer & MacChatWebHost motion guards: composerChanged(animated:) must route
// through ComposerView.syncLayout(animated:), MacComposerViews must drive panel/toolbar/voice/
// overlay transitions with Motion.* tokens while respecting Reduce Motion, and hit-testing must
// follow logical visibility rather than delayed fade-out host visibility.
{
  const hostSrc = fs.readFileSync(swiftPath("Platform/Mac/MacChatWebHost.swift"), "utf8");
  const composerSrc = fs.readFileSync(swiftPath("Platform/Mac/MacComposer.swift"), "utf8");
  const viewsSrc = fs.readFileSync(swiftPath("Platform/Mac/MacComposerViews.swift"), "utf8");
  const fieldSrc = fs.readFileSync(swiftPath("Platform/Mac/MacComposerTextField.swift"), "utf8");
  const problems = [];
  const changedSlice = hostSrc.split("func composerChanged(")[1]?.split("private func adopt(")[0] || "";
  if (!changedSlice.includes("composer.syncLayout(animated: animated)")) {
    problems.push("MacChatWebHost.swift: composerChanged(animated:) must forward to composer.syncLayout(animated: animated)");
  }
  if (hostSrc.includes("autoresizingMask = [.width, .height]") || !hostSrc.includes("lastAdoptedBounds")) {
    problems.push("MacChatWebHost.swift: must disable autoresizingMask and track lastAdoptedBounds so window/split resizes always fire onLayoutChange and syncComposerCovers");
  }
  if (!composerSrc.includes("func syncLayout(animated: Bool = false)") ||
      !composerSrc.includes("Motion.animateFrame(") ||
      !composerSrc.includes("state.completionVisible") ||
      !composerSrc.includes("state.showDown")) {
    problems.push("MacComposer.swift: must expose syncLayout(animated:), animate overlays with Motion.animateFrame, and gate hit-testing/keys on state.showDown and state.completionVisible");
  }
  const panelFrameSlice = composerSrc.split("let targetPanelFrame = CGRect(")[1]?.split("panelHitFrame =")[0] || "";
  if (!panelFrameSlice.includes("y: 0") || !panelFrameSlice.includes("bounds.height - bottomPad") ||
      panelFrameSlice.includes("stackTop") || panelFrameSlice.includes("stackH")) {
    problems.push("MacComposer.swift: keep panelHost frame anchored at y: 0 with height bounds.height - bottomPad so multiline growth never shifts the NSHostingView top origin");
  }
  const bottomFrameIdx = viewsSrc.indexOf(".frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottom)");
  const layoutAnimIdx = viewsSrc.indexOf(".animation(surfaceAnim, value: state.panelLayoutSignature)");
  if (bottomFrameIdx === -1 || layoutAnimIdx === -1 || bottomFrameIdx > layoutAnimIdx) {
    problems.push("MacComposerViews.swift: apply .frame(..., alignment: .bottom) before .animation(surfaceAnim, value: state.panelLayoutSignature) so bottom-anchored growth animates in one transaction");
  }
  if (!fieldSrc.includes("override func scrollToVisible(_ rect: NSRect) -> Bool") ||
      !fieldSrc.includes("contentFitsWithoutScrolling()")) {
    problems.push("MacComposerTextField.swift: override scrollToVisible(_:) with contentFitsWithoutScrolling() so newlines within maxLines do not scroll line 1 out of view before SwiftUI expands the box");
  }
  for (const token of ["Motion.surface", "Motion.standard", "Motion.quick", "Motion.press", "accessibilityReduceMotion"]) {
    if (!viewsSrc.includes(token)) {
      problems.push(`MacComposerViews.swift: missing ${token} for native macOS composer motion`);
    }
  }
  if (problems.length) {
    console.error("macOS composer motion check FAILED:\n  " + problems.join("\n  "));
    process.exit(1);
  }
  console.log("macOS composer motion lint: PASSED");
}

// Mac titlebar gap handler must recognize double-clicks via an NSClickGestureRecognizer attached
// directly to DragView (not in mouseDown:) and guard mouseDown: with direct hit-testing so clicks
// owned by AppKit's toolbar items never trigger a second zoom right after native titlebar zoom.
{
  const paneViewsSrc = fs.readFileSync(swiftPath("Platform/Mac/MacPaneViews.swift"), "utf8");
  const dragSlice = paneViewsSrc.split("struct TitlebarBackground:")[1]?.split("struct PaneResizeHandle:")[0] || "";
  const mouseDownSlice = dragSlice.split("override func mouseDown(")[1]?.split("override func mouseDragged(")[0] || "";
  const problems = [];
  if (!dragSlice.includes("NSClickGestureRecognizer") || !dragSlice.includes("numberOfClicksRequired = 2")) {
    problems.push("MacPaneViews.swift: TitlebarBackground.DragView must use a 2-click NSClickGestureRecognizer for gap double-clicks");
  }
  if (mouseDownSlice.includes("performZoom") || mouseDownSlice.includes("performMiniaturize")) {
    problems.push("MacPaneViews.swift: TitlebarBackground.DragView.mouseDown must not invoke performZoom/performMiniaturize (AppKit forwards toolbar mouseDown: after native double-click zoom)");
  }
  if (!mouseDownSlice.includes("isDirectHit(") || !mouseDownSlice.includes("super.mouseDown(with: event)")) {
    problems.push("MacPaneViews.swift: TitlebarBackground.DragView.mouseDown must gate dragging on direct hit-testing and forward non-direct events to super");
  }
  if (problems.length) {
    console.error("macOS titlebar double-click check FAILED:\n  " + problems.join("\n  "));
    process.exit(1);
  }
  console.log("macOS titlebar double-click lint: PASSED");
}

// Native macOS trackpad back/forward navigation guards: respects System Settings
// (`isSwipeTrackingFromScrollEventsEnabled`), uses AppKit `trackSwipeEvent`, binds per-window via
// `MacWindows.bind`, and backs both main-column and right-pane history with `NavigationHistory`.
{
  const swipeSrc = fs.readFileSync(swiftPath("Platform/Mac/MacSwipeNavigation.swift"), "utf8");
  const winSrc = fs.readFileSync(swiftPath("Platform/Mac/MacWindow.swift"), "utf8");
  const appSrc = fs.readFileSync(swiftPath("SwarmApp.swift"), "utf8");
  const chatSrc = fs.readFileSync(swiftPath("ChatView.swift"), "utf8");
  const hostSrc = fs.readFileSync(swiftPath("ChatWebHost.swift"), "utf8");
  const mediaSrc = fs.readFileSync(swiftPath("MediaPreviewSheet.swift"), "utf8");
  const problems = [];
  if (!swipeSrc.includes("NSEvent.isSwipeTrackingFromScrollEventsEnabled") ||
      !swipeSrc.includes("event.trackSwipeEvent(") ||
      !swipeSrc.includes("NSHapticFeedbackManager.defaultPerformer.perform(.alignment") ||
      !swipeSrc.includes("SwipeNavigationPolicy.") ||
      !swipeSrc.includes("scaleFactorForSizeToFit") ||
      !swipeSrc.includes("scroll.documentVisibleRect") ||
      !swipeSrc.includes("MacWindows.frontmostModal(for: window)")) {
    problems.push("MacSwipeNavigation.swift: must gate on isSwipeTrackingFromScrollEventsEnabled, track via trackSwipeEvent, use SwipeNavigationPolicy, guard zoomed PDFView & documentVisibleRect & frontmostModal, and fire .alignment haptic");
  }
  if (!winSrc.includes("MacSwipeNavigationController(") ||
      !winSrc.includes("swipeControllers.removeValue(") ||
      !winSrc.includes("registerSwipeAnchor(")) {
    problems.push("MacWindow.swift: must attach, buffer early anchors for, and tear down MacSwipeNavigationController per chat window");
  }
  if (!appSrc.includes("NavigationHistory<MainDestination>") ||
      !appSrc.includes("NavigationHistory<Pane>") ||
      !appSrc.includes("MacSwipeRegionAnchor(region: .main)") ||
      !appSrc.includes("MacSwipeRegionAnchor(region: .detailContainer)")) {
    problems.push("SwarmApp.swift: Nav must maintain mainHistory and per-scope paneHistories and mount MacSwipeRegionAnchor for main and detailContainer");
  }
  if (chatSrc.includes("if inPane { nav.keys.paneFocused = false }")) {
    problems.push("ChatView.swift: pane ChatView.onDisappear must not clear paneFocused while the right pane stays visible (breaks Back->Forward focus continuity)");
  }
  if (!hostSrc.includes("trackpad?.('cancel')")) {
    problems.push("ChatWebHost.swift: resetTrackpadGesture must cancel in-flight swipe-to-quote via trackpad('cancel'), not commit via 'rest'");
  }
  if (!mediaSrc.includes("MacMediaSwipeHost(")) {
    problems.push("MediaPreviewSheet.swift: macOS multi-image paging must use persistent MacMediaSwipeHost without tearing down tracker on index change");
  }
  if (problems.length) {
    console.error("macOS trackpad swipe navigation check FAILED:\n  " + problems.join("\n  "));
    process.exit(1);
  }
  console.log("macOS trackpad swipe navigation lint: PASSED");
}

// Restrained cross-platform haptics and iOS/iPadOS native parity guards:
// - WebView haptic bridge routes through centralized Haptics.trigger(webStyle:).
// - iPhone and narrow-iPad drawer pans drive threshold haptics via DrawerDetentPolicy.
// - Overview and Runtime expose .refreshable, and iOS ZoomableImageView keeps drag-out + context menu.
{
  const hapticsSrc = fs.readFileSync(swiftPath("Haptics.swift"), "utf8");
  const deliverySrc = fs.readFileSync(swiftPath("WebHost/ChatWebHostDelivery.swift"), "utf8");
  const appSrc = fs.readFileSync(swiftPath("SwarmApp.swift"), "utf8");
  const paneSrc = fs.readFileSync(swiftPath("SwarmPane.swift"), "utf8");
  const overviewSrc = fs.readFileSync(swiftPath("PaneOverviewView.swift"), "utf8");
  const runtimeSrc = fs.readFileSync(swiftPath("Runtime/RuntimeView.swift"), "utf8");
  const mediaSrc = fs.readFileSync(swiftPath("MediaPreviewSheet.swift"), "utf8");
  const composerControlsSrc = fs.readFileSync(swiftPath("Composer/IOSComposerControls.swift"), "utf8");
  const composerSrc = fs.readFileSync(swiftPath("Composer.swift"), "utf8");
  const iosSwipeSrc = fs.readFileSync(swiftPath("IOSSwipeNavigation.swift"), "utf8");
  const pdfSrc = fs.readFileSync(swiftPath("FilePDFView.swift"), "utf8");
  const fileViewerSrc = fs.readFileSync(swiftPath("FileViewer.swift"), "utf8");
  const shortcutsSrc = fs.readFileSync(swiftPath("Shortcuts.swift"), "utf8");
  const problems = [];

  const hapticsCode = hapticsSrc
    .split("\n")
    .filter((line) => !/^\s*\/\//.test(line))
    .join("\n");
  if (!hapticsSrc.includes("enum Haptics") || !hapticsSrc.includes("static func trigger(webStyle:")) {
    problems.push("Haptics.swift: must define centralized Haptics enum with trigger(webStyle:)");
  }
  if (!/UIImpactFeedbackGenerator\(style:\s*\.soft\)/.test(hapticsCode) ||
      /UIImpactFeedbackGenerator\(style:\s*\.(light|medium|heavy|rigid)\)/.test(hapticsCode) ||
      /\.impactOccurred\(\s*\)/.test(hapticsCode)) {
    problems.push("Haptics.swift: iOS impact haptics must use UIImpactFeedbackGenerator(style: .soft) with explicit calibrated intensity (no .light/.medium/.heavy/.rigid or unattenuated impactOccurred())");
  }
  if (/\bstatic func send\(/.test(hapticsSrc) || /\bHaptics\.send\(/.test(composerSrc)) {
    problems.push("Haptics.swift / Composer.swift: sending messages must stay silent (no Haptics.send())");
  }
  if (!hapticsSrc.includes("static func voiceStop()") || !composerSrc.includes("Haptics.voiceStop()")) {
    problems.push("Haptics.swift / Composer.swift: voice stop-to-edit must route through Haptics.voiceStop()");
  }
  const chatSrc = fs.readFileSync(swiftPath("ChatView.swift"), "utf8");
  const iconsSrc = fs.readFileSync(swiftPath("Icons.swift"), "utf8");
  const macComposerViewsSrc = fs.readFileSync(swiftPath("Platform/Mac/MacComposerViews.swift"), "utf8");
  const paneStatusSlice = chatSrc.slice(chatSrc.indexOf("struct PaneStatusDot"), chatSrc.indexOf("struct ChatView:"));
  const closedStatusSlice = paneSrc.slice(paneSrc.indexOf("let closedStatusColor"), paneSrc.indexOf("let overlayCloseMaxX"));
  const downBtnSlice = iconsSrc.slice(iconsSrc.indexOf("class ComposerDownButton"));
  const macDownSlice = macComposerViewsSrc.slice(macComposerViewsSrc.indexOf("struct MacComposerDownView"));
  if (/\.green\b/.test(paneStatusSlice) || /\.green\b/.test(closedStatusSlice)
      || /\.systemGreen\b/.test(downBtnSlice) || /\.green\b/.test(macDownSlice)) {
    problems.push("ChatView / SwarmPane / Icons / MacComposerViews: right-pane and scroll-to-bottom buttons must not show green working dots");
  }
  if (!deliverySrc.includes("Haptics.trigger(webStyle:")) {
    problems.push("ChatWebHostDelivery.swift: web haptic bridge must route through Haptics.trigger(webStyle:)");
  }
  if (!appSrc.includes("DrawerDetentPolicy.step(") || !paneSrc.includes("DrawerDetentPolicy.step(")) {
    problems.push("SwarmApp.swift / SwarmPane.swift: drawer and overlay pans must use DrawerDetentPolicy for threshold detents");
  }
  if (!overviewSrc.includes(".refreshable") || !overviewSrc.includes("deliverableContextMenu(")) {
    problems.push("PaneOverviewView.swift: must provide .refreshable pull-to-refresh and deliverableContextMenu");
  }
  if (!overviewSrc.includes("item.externalWebURL") || !overviewSrc.includes("WebTab(url: externalURL")) {
    problems.push("PaneOverviewView.swift: deliverableContextMenu must gate Copy Link / Open in Browser on externalWebURL and route via WebTab.browserURL");
  }
  if (!runtimeSrc.includes(".refreshable")) {
    problems.push("RuntimeView.swift: must provide .refreshable pull-to-refresh");
  }
  if (!mediaSrc.includes("UIDragInteraction(") || !mediaSrc.includes("UIContextMenuInteraction(")) {
    problems.push("MediaPreviewSheet.swift: iOS ZoomableImageView must keep UIDragInteraction and UIContextMenuInteraction");
  }
  if (!mediaSrc.includes("scrollView?.zoomScale") || !mediaSrc.includes("PreviewFilename.")) {
    problems.push("MediaPreviewSheet.swift: ZoomableImageView must guard zoomed drag start and sanitize filenames via PreviewFilename");
  }
  if (!composerControlsSrc.includes("view.window != nil") || !composerControlsSrc.includes("to: preview.target.container")) {
    problems.push("IOSComposerControls.swift: CirclePointerDelegate must guard view.window != nil and convert the circular pointer shape into preview.target.container");
  }
  if (!iosSwipeSrc.includes("allowedScrollTypesMask = .continuous")
      || !iosSwipeSrc.includes("IOSTrackpadSwipePolicy.classifyPan(")
      || !iosSwipeSrc.includes("IOSPaneEdgeBackHost")
      || !iosSwipeSrc.includes("IOSWebScrollProbeRegistry")
      || !iosSwipeSrc.includes("IOSMediaTrackpadSwipeHost")) {
    problems.push("IOSSwipeNavigation.swift: must provide consistent-unit continuous iPad trackpad swipe navigation, DOM scroll probe registry, local-coordinate split right-pane edge swipe-back, and media trackpad paging");
  }
  if (!appSrc.includes("IOSSwipeRegionAnchor(region: .main")
      || !appSrc.includes("IOSSwipeRegionAnchor(region: .detailContainer")
      || !appSrc.includes("IOSSwipeRegionAnchor(region: .sidebar")
      || !paneSrc.includes("IOSPaneEdgeBackHost(")) {
    problems.push("SwarmApp.swift / SwarmPane.swift: iPad split layout must mount IOSSwipeRegionAnchor (.main/.detailContainer/.sidebar) and IOSPaneEdgeBackHost");
  }
  if (!shortcutsSrc.includes("TextScalePolicy.step(")
      || !shortcutsSrc.includes("TextScalePolicy.reset(")
      || !shortcutsSrc.includes("previewViewport")) {
    problems.push("Shortcuts.swift: must expose ⌘+/⌘-/⌘0 text scaling via TextScalePolicy and route preview zoom through previewViewport");
  }
  if (!pdfSrc.includes("PDFZoomPolicy.doubleTapTarget(") || !pdfSrc.includes("PDFZoomPolicy.pinchDetentTransition(")) {
    problems.push("FilePDFView.swift: iOS/iPadOS PDF viewer must wire PDFZoomPolicy smart double-tap zoom and pinch fit-width detent");
  }
  if (!deliverySrc.includes("ChatWebMediaDragDelegate") || !composerSrc.includes("AttachmentQuickLookSession") || !fileViewerSrc.includes("enum FileDragProvider")) {
    problems.push("ChatWebHostDelivery.swift / Composer.swift / FileViewer.swift: must keep chat image drag-out, composer attachment Quick Look/drag, and FileDragProvider");
  }
  if (problems.length) {
    console.error("iOS native parity & haptics check FAILED:\n  " + problems.join("\n  "));
    process.exit(1);
  }
  console.log("iOS native parity & haptics lint: PASSED");
}

// macOS session-switch zero-white-flash guard:
// - ChatWebHost must not lay a solid paper VeilView over macOS WKWebView during session swaps,
//   must keep swapAwaitsArrived = key.hasPrefix("session:") on macOS, and must set
//   underPageBackgroundColor = .systemBackground to match paper across appearances.
// - macOS NavigationSplitView detail must not overlay `.splitCover(nav.pendingSplit)` across the
//   entire split detail (chat + composer + right pane).
{
  const hostSrc = fs.readFileSync(swiftPath("ChatWebHost.swift"), "utf8");
  const appSrc = fs.readFileSync(swiftPath("SwarmApp.swift"), "utf8");
  const ptSrc = fs.readFileSync(swiftPath("PageTransition.swift"), "utf8");
  const problems = [];

  if (!hostSrc.includes("webView.underPageBackgroundColor = .systemBackground")) {
    problems.push("ChatWebHost.swift: macOS WKWebView must set underPageBackgroundColor = .systemBackground");
  }
  const swapSlice = hostSrc.split("private func swap(to key: String)")[1]?.split("func armSwap()")[0] || "";
  if (swapSlice.includes("swapAwaitsArrived = swapCover == nil")) {
    problems.push("ChatWebHost.swift: macOS swap(to:) must not disable swapAwaitsArrived when swapCover != nil");
  }
  const macSwapElse = swapSlice.split("#else")[1]?.split("#endif")[0] || "";
  if (macSwapElse.includes("PageTransition.cover(") || !macSwapElse.includes('swapAwaitsArrived = key.hasPrefix("session:")')) {
    problems.push("ChatWebHost.swift: macOS swap(to:) must skip solid VeilView cover and set swapAwaitsArrived = key.hasPrefix(\"session:\")");
  }
  const macDetailSlice = appSrc.split("NavigationSplitView(columnVisibility: sidebarColumns)")[1]?.split("#else")[0] || "";
  if (macDetailSlice.includes(".splitCover(nav.pendingSplit)")) {
    problems.push("SwarmApp.swift: macOS detail view must not overlay .splitCover(nav.pendingSplit) across the full split column");
  }
  if (!ptSrc.includes("override func viewDidMoveToWindow()")) {
    problems.push("PageTransition.swift: macOS VeilView must refresh its appearance color in viewDidMoveToWindow()");
  }

  if (problems.length) {
    console.error("macOS session-switch white-flash guard FAILED:\n  " + problems.join("\n  "));
    process.exit(1);
  }
  console.log("macOS session-switch white-flash lint: PASSED");
}

// Selection annotator overlay safe-area parity guard:
// Both MacSelectionAnnotatorHostView and IOSSelectionAnnotatorHostView must strip container
// safeAreaRegions so SwiftUI coordinates match full-bleed WKWebView JS getBoundingClientRect()
// without shifting the inline Reply capsule downward by the window toolbar / status bar inset.
{
  const macHostSrc = fs.readFileSync(swiftPath("Platform/Mac/MacChatWebHost.swift"), "utf8");
  const iosHostSrc = fs.readFileSync(swiftPath("WebHost/IOSChatWebHost.swift"), "utf8");
  const problems = [];
  if (!/hostingView\.safeAreaRegions\s*=\s*\[\s*\]/.test(macHostSrc)) {
    problems.push("MacChatWebHost.swift: MacSelectionAnnotatorHostView must set hostingView.safeAreaRegions = []");
  }
  if (!/hostingController\.safeAreaRegions\s*=\s*\[\s*\]/.test(iosHostSrc)) {
    problems.push("IOSChatWebHost.swift: IOSSelectionAnnotatorHostView must set hostingController.safeAreaRegions = []");
  }
  if (problems.length) {
    console.error("selection annotator safe-area parity guard FAILED:\n  " + problems.join("\n  "));
    process.exit(1);
  }
  console.log("selection annotator safe-area parity lint: PASSED");
}

// Unfocused Return-to-send guard:
// Submitting sendable composer content on unmodified Return when focus is outside the composer
// must route through SwarmRouting.unfocusedEnterTarget, classify native responders safely
// (never stealing Return from text inputs, IME, controls, WKWebView, or Remote Desktop),
// release inline Reply first responder cleanly to the window on dismiss, and gate WebView
// `composerKey: enter` on `selectionAnchor.current == nil`.
{
  const keyMonSrc = fs.readFileSync(swiftPath("Platform/Mac/MacKeyMonitor.swift"), "utf8");
  const shortcutsSrc = fs.readFileSync(swiftPath("Shortcuts.swift"), "utf8");
  const chatViewSrc = fs.readFileSync(swiftPath("ChatView.swift"), "utf8");
  const chatWebHostSrc = fs.readFileSync(swiftPath("ChatWebHost.swift"), "utf8");
  const previewAnnotSrc = fs.readFileSync(swiftPath("PreviewAnnotator.swift"), "utf8");
  const macComposerSrc = fs.readFileSync(swiftPath("Platform/Mac/MacComposer.swift"), "utf8");
  const macHostSrc = fs.readFileSync(swiftPath("Platform/Mac/MacChatWebHost.swift"), "utf8");
  const replySrc = fs.readFileSync(swiftPath("InlineReplyCapsule.swift"), "utf8");
  const deliverySrc = fs.readFileSync(swiftPath("WebHost/ChatWebHostDelivery.swift"), "utf8");
  const gesturesSrc = fs.readFileSync(path.join(dir, "../../frontend/src/chat/gestures.ts"), "utf8");
  const problems = [];

  if (!keyMonSrc.includes("func startUnfocusedEnter(")
      || !keyMonSrc.includes("func classifyUnfocusedEnterResponder(")
      || !keyMonSrc.includes("event.isReturn, !event.hasEditingModifiers, !event.isARepeat")
      || !keyMonSrc.includes("hasMarkedText()")
      || !keyMonSrc.includes("current is WKWebView")
      || !keyMonSrc.includes("responder is NSText")
      || !keyMonSrc.includes("table.editedRow >= 0 || table.numberOfSelectedRows > 0")
      || !keyMonSrc.includes("NSMenu.didBeginTrackingNotification")
      || !keyMonSrc.includes("NSMenu.didEndTrackingNotification")
      || !keyMonSrc.includes("static var isMenuTracking: Bool")
      || !keyMonSrc.includes("responder is NSButton")) {
    problems.push("MacKeyMonitor.swift: must expose startUnfocusedEnter, isMenuTracking (NSMenu tracking notifications), and classifyUnfocusedEnterResponder guarding modifiers, repeats, IME, NSText, NSButton, selected/editing NSTableView, and WKWebView");
  }
  if (!shortcutsSrc.includes("SwarmRouting.unfocusedEnterTarget(")
      || !shortcutsSrc.includes("unfocusedEnterKeys.startUnfocusedEnter")
      || !shortcutsSrc.includes("ModelPickerPresenter.hasShownPopover(in: window)")
      || !shortcutsSrc.includes("SwarmRouting.allowsUnfocusedEnterRunLoop(")
      || !shortcutsSrc.includes("MacKeyMonitor.isMenuTracking")
      || shortcutsSrc.includes("inDefaultRunLoopMode: RunLoop.current.currentMode == .default")
      || !shortcutsSrc.includes("hasActiveInlineReply")) {
    problems.push("Shortcuts.swift: KeyboardHost/Nav must route unfocused Return through SwarmRouting.unfocusedEnterTarget and SwarmRouting.allowsUnfocusedEnterRunLoop (never raw RunLoop.current.currentMode == .default, which is nil in NSEvent local monitors)");
  }
  const unfocusedCase = chatViewSrc.split("case .unfocusedEnter:")[1]?.split("case .")[0] || "";
  if (!unfocusedCase.includes("!host.isHidden")
      || !unfocusedCase.includes("nav.isRightPaneVisible")
      || !unfocusedCase.includes("nav.paneMember == sessionID")
      || !unfocusedCase.includes("nav.handleUnfocusedEnter(")) {
    problems.push("ChatView.swift: case .unfocusedEnter must guard !host.isHidden, pane visibility/member match, and route through nav.handleUnfocusedEnter");
  }
  const setHiddenSlice = chatWebHostSrc.split("func setHidden(")[1]?.split("private func reloadIfNeededOnAttach")[0] || "";
  if (!setHiddenSlice.includes("webView.containsFirstResponder") || !setHiddenSlice.includes("makeFirstResponder(nil)")) {
    problems.push("ChatWebHost.swift: setHidden(true) on macOS must resign first responder when hiding a focused host");
  }
  const floatingRegionSlice = previewAnnotSrc.split("struct FloatingRegionNoteBar:")[1]?.split("struct OptionKeyMonitorView:")[0] || "";
  if (!floatingRegionSlice.includes("inlineReplyOpenCount")) {
    problems.push("PreviewAnnotator.swift: FloatingRegionNoteBar must track nav.keys.inlineReplyOpenCount");
  }
  if (!macComposerSrc.includes("var canHandleUnfocusedEnter: Bool")
      || !macComposerSrc.includes("state.inspectedAnnotationID == nil")
      || !macComposerSrc.includes("state.completion == nil")) {
    problems.push("MacComposer.swift: canHandleUnfocusedEnter must guard inspectedAnnotationID, completion, modals, and canSendNow");
  }
  if (!macHostSrc.includes("win.makeFirstResponder(nil)")
      || !replySrc.includes("override func viewWillMove(toWindow newWindow: NSWindow?)")
      || !replySrc.includes("win.makeFirstResponder(nil)")) {
    problems.push("MacChatWebHost.swift / InlineReplyCapsule.swift: inline Reply dismissal must resign first responder cleanly via makeFirstResponder(nil)");
  }
  const commitFocusSlice = replySrc.split("private func commitFocusNow(token: String)")[1]?.split("override func mouseDown(")[0] || "";
  const willFocusIdx = commitFocusSlice.indexOf("onWillFocus?()");
  const makeFirstIdx = commitFocusSlice.indexOf("win.makeFirstResponder(self)");
  if (willFocusIdx < 0 || makeFirstIdx < 0 || willFocusIdx > makeFirstIdx) {
    problems.push("InlineReplyCapsule.swift: commitFocusNow must invoke onWillFocus?() before win.makeFirstResponder(self) so WebKit arms persistent highlight before resignFirstResponder clears DOM selection");
  }
  const replyMouseDownSlice = replySrc.split("override func mouseDown(with event: NSEvent)")[1]?.split("override func shouldChangeText(")[0] || "";
  const mdWillFocusIdx = replyMouseDownSlice.indexOf("onWillFocus?()");
  const mdSuperIdx = replyMouseDownSlice.indexOf("super.mouseDown(with: event)");
  if (mdWillFocusIdx < 0 || mdSuperIdx < 0 || mdWillFocusIdx > mdSuperIdx) {
    problems.push("InlineReplyCapsule.swift: mouseDown must invoke onWillFocus?() before super.mouseDown(with: event)");
  }
  const webOverlaySlice = previewAnnotSrc.split("struct WebSelectionAnnotatorOverlay:")[1]?.split("struct InlineReplyAnchor:")[0] || "";
  if (!webOverlaySlice.includes("anchor.setHighlight(active)")) {
    problems.push("PreviewAnnotator.swift: WebSelectionAnnotatorOverlay must route onHighlightChanged through anchor.setHighlight(active)");
  }
  const inlineAnchorSlice = previewAnnotSrc.split("struct InlineReplyAnchor:")[1]?.split("extension Nav")[0] || "";
  if (!inlineAnchorSlice.includes("onWillFocus:")
      || !inlineAnchorSlice.includes("clearDraftForNewSelection()")
      || !inlineAnchorSlice.includes("isInputFocused || voice.isActive || hasNote")
      || !inlineAnchorSlice.includes("!focused && !voice.isActive && !hasNote")) {
    problems.push("PreviewAnnotator.swift: InlineReplyAnchor must wire onWillFocus, keep highlight alive while hasNote is true, and preserve focus highlight across in-place selection updates");
  }
  const applyBridgeSlice = previewAnnotSrc.split("func applyBridgeMessage(")[1]?.split("func handleKey(")[0] || "";
  if (applyBridgeSlice.includes("sentHighlight = false")) {
    problems.push("PreviewAnnotator.swift: applyBridgeMessage must not desync sentHighlight from JS on in-place selection updates");
  }
  const anchorClearSlice = previewAnnotSrc.split("func clear()")[1]?.split("struct WebSelectionAnnotatorOverlay:")[0] || "";
  if (!anchorClearSlice.includes("sentHighlight = false") || !anchorClearSlice.includes("onHighlightChanged?(false)")) {
    problems.push("PreviewAnnotator.swift: SelectionAnchorModel.clear must reset sentHighlight and emit onHighlightChanged?(false) directly");
  }
  const resignKeySlice = previewAnnotSrc.split("func handleWindowResignedKey()")[1]?.split("func clear()")[0] || "";
  if (!resignKeySlice.includes("onClearSelection?()")) {
    problems.push("PreviewAnnotator.swift: handleWindowResignedKey must invoke onClearSelection?() so JS resets deduplicated selectionAnchor state");
  }
  const syncSelectionSlice = gesturesSrc.split("function syncSelectionUI()")[1]?.split("function scheduleSelectionSync()")[0] || "";
  if (!syncSelectionSlice.includes("nativeAnchor.highlightActive") || !syncSelectionSlice.includes("syncNativeReplyHighlight(true)")) {
    problems.push("frontend/src/chat/gestures.ts: syncSelectionUI must preserve savedSelectionRange and persistent highlight on macOS while nativeAnchor.highlightActive is true");
  }
  const enterCase = deliverySrc.split('case "enter":')[1]?.split('case "escape":')[0] || "";
  if (!enterCase.includes("selectionAnchor.current == nil") || !enterCase.includes(".unfocusedEnter")) {
    problems.push("ChatWebHostDelivery.swift: composerKey enter must guard selectionAnchor.current == nil and route through .unfocusedEnter");
  }
  if (!gesturesSrc.includes('[role="button"]') || !gesturesSrc.includes("!e.repeat && !e.defaultPrevented && !pageOwnsKey()")) {
    problems.push("frontend/src/chat/gestures.ts: pageOwnsKey must cover ARIA [role=\"button\"] and Enter handler must guard !e.repeat && !e.defaultPrevented");
  }
  if (problems.length) {
    console.error("unfocused Return-to-send guard FAILED:\n  " + problems.join("\n  "));
    process.exit(1);
  }
  console.log("unfocused Return-to-send lint: PASSED");
}

// Agent Detail TraceExplorerView must flatten turn headers, steps, and thinking rows directly into
// its LazyVStack via TraceRowLayout so macOS LazyVStack never overshoots past a tall final turn
// card into blank space when anchoring or scrolling to bottom.
{
  const explorerSrc = fs.readFileSync(swiftPath("AgentDetail/TraceExplorerView.swift"), "utf8");
  const problems = [];
  if (!explorerSrc.includes("TraceRowLayout.flatten(")
      || !explorerSrc.includes("TraceRowLayout.bottomTargetID(")
      || !explorerSrc.includes("TraceRowLayout.turnHeaderTargetID(")) {
    problems.push("TraceExplorerView.swift: must flatten rows and resolve bottom/turn scroll targets via TraceRowLayout");
  }
  if (/ForEach\(\s*turn\.steps\s*\)/.test(explorerSrc)) {
    problems.push("TraceExplorerView.swift: must not nest ForEach(turn.steps) inside a monolithic LazyVStack turn card");
  }
  if (explorerSrc.includes('"trace-bottom"')) {
    problems.push("TraceExplorerView.swift: must scroll to TraceRowLayout.bottomTargetID instead of a trailing \"trace-bottom\" spacer");
  }
  if (!explorerSrc.includes("lastAutoScrolledBottomID")
      || !explorerSrc.includes(".onChange(of: bottomRowID)")
      || !explorerSrc.includes(".contentMargins(.vertical, 12, for: .scrollContent)")) {
    problems.push("TraceExplorerView.swift: must gate live auto-follow in .onChange(of: bottomRowID) with lastAutoScrolledBottomID (avoiding iOS NavigationStack pop re-scroll) and keep .contentMargins(.vertical, 12, for: .scrollContent)");
  }
  if (problems.length) {
    console.error("agent detail trace scroll guard FAILED:\n  " + problems.join("\n  "));
    process.exit(1);
  }
  console.log("agent detail trace scroll lint: PASSED");
}

// Inline Reply submit highlight, voice shortcut routing, and hold-Spacebar dictation guard:
// 1. InlineReplyBar must highlight its submit button with Color.accentColor + Color.white over
//    .glassPanel(.capsule) (never Color.primary + Color.paper inside .glassControl, which washes out
//    on macOS 27 Light Mode Liquid Glass).
// 2. Keyboard dictation shortcuts (⌘D and hold-Spacebar) must route through
//    SwarmRouting.voiceShortcutTarget so a visible Reply capsule always wins over the bottom composer.
// 3. MacSpaceHoldMonitor must stay window/sheet-scoped, guard IME hasMarkedText() and DOM pageKeyFocus,
//    and drive transitions via SpaceHoldVoiceMachine.
{
  const replySrc = fs.readFileSync(swiftPath("InlineReplyCapsule.swift"), "utf8");
  const annotSrc = fs.readFileSync(swiftPath("PreviewAnnotator.swift"), "utf8");
  const keyMonSrc = fs.readFileSync(swiftPath("Platform/Mac/MacKeyMonitor.swift"), "utf8");
  const shortcutsSrc = fs.readFileSync(swiftPath("Shortcuts.swift"), "utf8");
  const appSrc = fs.readFileSync(swiftPath("SwarmApp.swift"), "utf8");
  const gesturesSrc = fs.readFileSync(path.join(dir, "../../frontend/src/chat/gestures.ts"), "utf8");
  const annotatorTsSrc = fs.readFileSync(path.join(dir, "../../frontend/src/chat/annotator.ts"), "utf8");
  const problems = [];

  const barSlice = replySrc.split("struct InlineReplyBar:")[1]?.split("// MARK: - Native Multiline")[0] || "";
  const themeSrcForReply = fs.readFileSync(swiftPath("Theme.swift"), "utf8");
  if (!barSlice.includes("activeSubmit ? Color.accentColor : Color(platform: ComposerFill.control)")
      || !barSlice.includes("activeSubmit ? Color.white : Color.secondary")
      || !barSlice.includes(".replyCapsuleChrome(isTouch: isTouch)")
      || !themeSrcForReply.includes("static let replyCapsuleSurface")
      || !themeSrcForReply.includes("func replyCapsuleChrome(isTouch: Bool)")
      || !themeSrcForReply.includes("InlineReplyLayout.cornerRadius(isTouch: isTouch)")
      || barSlice.includes("Color.paper")
      || barSlice.includes(".glassControl(.capsule)")) {
    problems.push("InlineReplyCapsule.swift / Theme.swift: InlineReplyBar must use Color.accentColor + Color.white on active submit over .replyCapsuleChrome(isTouch: isTouch) (high-opacity surface + shadow, no Color.paper / .glassControl washout)");
  }
  if (!replySrc.includes("final class InlineReplyVoiceHandle")
      || !replySrc.includes("enum Surface")
      || !annotSrc.includes("unregisterVoiceHandle(_ id: UUID)")
      || !annotSrc.includes("registerInlineReply(")) {
    problems.push("InlineReplyCapsule.swift / PreviewAnnotator.swift: InlineReplyAnchor and FloatingRegionNoteBar must register surface-tagged InlineReplyVoiceHandle and unregister strictly by handle.id");
  }
  if (!shortcutsSrc.includes("SwarmRouting.voiceShortcutTarget(")
      || !shortcutsSrc.includes("SwarmRouting.allowsVoiceShortcutRunLoop(")
      || !shortcutsSrc.includes("hasModalInlineReply:")
      || !shortcutsSrc.includes("toggleVoiceShortcut(model:")
      || !shortcutsSrc.includes("MacSpaceHoldMonitor()")
      || !shortcutsSrc.includes("interruptForOverlay()")
      || !appSrc.includes("func activeInlineReplyHandle(forModal:")) {
    problems.push("Shortcuts.swift / SwarmApp.swift: ⌘D and hold-Spacebar must route through surface-aware SwarmRouting.voiceShortcutTarget, allowsVoiceShortcutRunLoop, and Nav.activeInlineReplyHandle(forModal:)");
  }
  if (!keyMonSrc.includes("final class MacSpaceHoldMonitor")
      || !keyMonSrc.includes("SpaceHoldVoiceMachine")
      || !keyMonSrc.includes("func classifySpaceHoldResponder(")
      || !keyMonSrc.includes("func interruptForOverlay()")
      || !keyMonSrc.includes("NSMenu.didBeginTrackingNotification")
      || !keyMonSrc.includes("SwarmRouting.allowsVoiceShortcutRunLoop(")
      || !keyMonSrc.includes("eventWindow === window || eventWindow.sheetParent === window")
      || !keyMonSrc.includes("swarmWeb.domOwnsKey")) {
    problems.push("MacKeyMonitor.swift: MacSpaceHoldMonitor must use SpaceHoldVoiceMachine, classifySpaceHoldResponder, NSMenu tracking + allowsVoiceShortcutRunLoop, window/sheet scoping, interruptForOverlay, and SwarmWebView.domOwnsKey");
  }
  if (!annotatorTsSrc.includes('action: "pageKeyFocus"')
      || !annotatorTsSrc.includes('tagName === "IFRAME"')
      || !gesturesSrc.includes("installPageKeyFocusBridge(")
      || !gesturesSrc.includes(":focus-visible")) {
    problems.push("frontend/src/chat/annotator.ts / gestures.ts: must emit deduplicated pageKeyFocus events covering editable inputs, sandboxed iframes, and :focus-visible controls");
  }
  if (problems.length) {
    console.error("reply capsule voice & space-hold guard FAILED:\n  " + problems.join("\n  "));
    process.exit(1);
  }
  console.log("reply capsule voice & space-hold lint: PASSED");
}

// Custom placeholder overlays over NSTextView / UITextView / UITextField must hide immediately
// during IME pre-edit composition (marked text) and restore immediately when composition is
// canceled or deleted back to empty. AppKit NSTextView does not post textDidChange during
// setMarkedText / setMarkedText(""), so every native input must sync marked-text state across
// setMarkedText, unmarkText, insertText, and doCommand(by:) / deleteBackward.
{
  const macStateSrc = fs.readFileSync(swiftPath("Platform/Mac/MacComposerState.swift"), "utf8");
  const macViewsSrc = fs.readFileSync(swiftPath("Platform/Mac/MacComposerViews.swift"), "utf8");
  const macFieldSrc = fs.readFileSync(swiftPath("Platform/Mac/MacComposerTextField.swift"), "utf8");
  const iosComposerSrc = fs.readFileSync(swiftPath("Composer.swift"), "utf8");
  const bugSrc = fs.readFileSync(swiftPath("BugReport.swift"), "utf8");
  const problems = [];

  if (!macStateSrc.includes("var hasMarkedText = false")) {
    problems.push("MacComposerState.swift: must track var hasMarkedText = false for IME placeholder visibility");
  }
  if (!macViewsSrc.includes("ComposerPlaceholderVisibility.shouldShow(")
      || !macViewsSrc.includes("hasMarkedText: state.hasMarkedText")) {
    problems.push("MacComposerViews.swift: showPlaceholder must gate on ComposerPlaceholderVisibility.shouldShow(..., hasMarkedText: state.hasMarkedText, ...)");
  }
  if (macViewsSrc.includes(".animation(quickAnim, value: showPlaceholder)")
      || !macViewsSrc.includes(".transaction { $0.animation = nil }")) {
    problems.push("MacComposerViews.swift: placeholder opacity must toggle immediately with .transaction { $0.animation = nil } and no fade overlap");
  }
  for (const sig of [
    "_ = tv.layoutManager",
    "private var imeUpdateDepth = 0",
    "inputContext?.discardMarkedText()",
    "func syncMarkedTextState()",
    "override func setMarkedText(",
    "override func unmarkText()",
    "override func insertText(",
    "override func doCommand(by selector: Selector)",
    "override func resignFirstResponder()",
  ]) {
    if (!macFieldSrc.includes(sig)) {
      problems.push(`MacComposerTextField.swift: MacComposerTextView missing ${sig}`);
    }
  }

  if (!iosComposerSrc.includes("func syncPlaceholderVisibility()")
      || !iosComposerSrc.includes("ComposerPlaceholderVisibility.shouldShow(")
      || !iosComposerSrc.includes("hasMarkedText: textView.markedTextRange != nil")) {
    problems.push("Composer.swift: iOS ComposerView must sync placeholder via ComposerPlaceholderVisibility.shouldShow(..., hasMarkedText: textView.markedTextRange != nil, ...)");
  }
  const iosFieldSlice = iosComposerSrc.slice(iosComposerSrc.indexOf("final class ComposerTextView:"));
  for (const sig of [
    "override func setMarkedText(",
    "override func setAttributedMarkedText(",
    "override func unmarkText()",
    "override func insertText(",
    "override func deleteBackward()",
  ]) {
    if (!iosFieldSlice.includes(sig)) {
      problems.push(`Composer.swift: ComposerTextView missing ${sig}`);
    }
  }

  const bugNoteSlice = bugSrc.split("// MARK: Sheet")[1]?.split("private struct BugReportPreview:")[0] || "";
  if (bugNoteSlice.includes("TextEditor(text:")) {
    problems.push("BugReport.swift: macOS BugNoteField must use native NSTextView instead of SwiftUI TextEditor overlay (which overlaps IME marked text)");
  }
  for (const sig of [
    "private final class BugNoteNSTextView:",
    "private var imeUpdateDepth = 0",
    "inputContext?.discardMarkedText()",
    "ComposerPlaceholderVisibility.shouldShow(",
    "override func setMarkedText(_ string: Any",
    "override func setMarkedText(_ markedText: String?",
    "override func setAttributedMarkedText(",
    "override func doCommand(by selector: Selector)",
    "override func deleteBackward()",
  ]) {
    if (!bugNoteSlice.includes(sig)) {
      problems.push(`BugReport.swift: missing ${sig} for IME placeholder sync`);
    }
  }

  if (problems.length) {
    console.error("IME placeholder visibility guard FAILED:\n  " + problems.join("\n  "));
    process.exit(1);
  }
  console.log("IME placeholder visibility lint: PASSED");
}

// Archive Undo & Unarchive guard: archiving must snapshot prior pin placement, register UndoManager
// synchronously with a dedicated target + ArchiveUndoGate, isolate macOS text undo stacks, protect
// archivedSessions through OptimisticStore, and offer Unarchive across every archived surface.
{
  const shortcutsSrc = fs.readFileSync(swiftPath("Shortcuts.swift"), "utf8");
  const actionsSrc = fs.readFileSync(swiftPath("Model/AppModelActions.swift"), "utf8");
  const connSrc = fs.readFileSync(swiftPath("Model/AppModelConnection.swift"), "utf8");
  const detailSrc = fs.readFileSync(swiftPath("AgentDetail/UnifiedTraceStudioView.swift"), "utf8");
  const chatSrc = fs.readFileSync(swiftPath("ChatView.swift"), "utf8");
  const overviewSrc = fs.readFileSync(swiftPath("PaneOverviewView.swift"), "utf8");
  const macFieldSrc = fs.readFileSync(swiftPath("Platform/Mac/MacComposerTextField.swift"), "utf8");
  const replySrc = fs.readFileSync(swiftPath("InlineReplyCapsule.swift"), "utf8");
  const problems = [];
  if (!shortcutsSrc.includes("ArchiveUndoToast(")
      || !shortcutsSrc.includes("ArchiveUndoGate()")
      || !shortcutsSrc.includes("archiveUndoTarget")
      || !shortcutsSrc.includes("registerArchiveRedoInManager(")
      || !shortcutsSrc.includes("Cmd.archivedAgents")
      || !shortcutsSrc.includes("ctx.nav.unarchive(")) {
    problems.push("Shortcuts.swift: must wire ArchiveUndoToast, ArchiveUndoGate, dedicated archiveUndoTarget, synchronous redo registration, Cmd.archivedAgents, and Cmd.archive Unarchive toggle");
  }
  if (!actionsSrc.includes("func undoArchive(")
      || !actionsSrc.includes("func startArchiveAgent(")
      || !actionsSrc.includes("ArchiveUndo.resolve(")
      || !actionsSrc.includes("ArchiveUndo.shouldFallbackToTopLevel(")) {
    problems.push("AppModelActions.swift: must serialize archiveTasks via startArchiveAgent and restore via ArchiveUndo.resolve + shouldFallbackToTopLevel");
  }
  if (!connSrc.includes("optimistic.applyToArchivedSessions(")) {
    problems.push("AppModelConnection.swift: refreshList must project archivedSessions through optimistic.applyToArchivedSessions");
  }
  if (!macFieldSrc.includes("func undoManager(for view: NSTextView)")
      || !replySrc.includes("func undoManager(for view: NSTextView)")) {
    problems.push("MacComposerTextField.swift / InlineReplyCapsule.swift: macOS NSTextView delegates must isolate undoManager(for:) from NSWindow.undoManager");
  }
  const detailMenuSlice = detailSrc.split("struct AgentDetailMoreMenu:")[1] || "";
  if (!detailMenuSlice.includes("model.archivedSessions.contains(id)")
      || !detailMenuSlice.includes('Label("Unarchive", systemImage: "arrow.up.bin")')) {
    problems.push("UnifiedTraceStudioView.swift: AgentDetailMoreMenu must offer Unarchive (and hide Archive/Recycle) for archived sessions");
  }
  if (!chatSrc.includes("ArchivedSessionBanner(")) {
    problems.push("ChatView.swift: must show ArchivedSessionBanner with Unarchive/Pin when viewing an archived session");
  }
  if (!overviewSrc.includes("OverviewArchivedRow(") || !overviewSrc.includes("nav.unarchive(")) {
    problems.push("PaneOverviewView.swift: archived tracks must expose an inline Unarchive action via OverviewArchivedRow");
  }
  if (problems.length) {
    console.error("archive undo/unarchive guard FAILED:\n  " + problems.join("\n  "));
    process.exit(1);
  }
  console.log("archive undo/unarchive lint: PASSED");
}

// Native macOS UNNotificationServiceExtension bundles must declare NSExtensionService_Subsystem in
// NSExtension.Subsystems (via macOS-only Info-Mac.plist). Without it, PlugInKit only attempts
// UIKit_PKSubsystem (which refuses setup on native AppKit macOS), never opens apple-extension-service,
// and usernoted kills the extension after 2s for sluggish startup—falling back to the app icon.
{
  const appRoot = path.resolve(__dirname, "..");
  const projectYml = fs.readFileSync(path.join(appRoot, "project.yml"), "utf8");
  const macInfoPlist = fs.readFileSync(path.join(appRoot, "NotificationService/Info-Mac.plist"), "utf8");
  const iosInfoPlist = fs.readFileSync(path.join(appRoot, "NotificationService/Info.plist"), "utf8");
  const nseSwift = fs.readFileSync(path.join(appRoot, "NotificationService/NotificationService.swift"), "utf8");
  const problems = [];

  const nseTargetSlice = projectYml.split("  NotificationService:")[1]?.split("\nschemes:")[0] || "";
  if (!nseTargetSlice.includes('excludes: ["Info*.plist", "*.entitlements"]')) {
    problems.push("app/project.yml: NotificationService sources must exclude Info*.plist so Info-Mac.plist is not bundled as a resource");
  }
  if (!nseTargetSlice.includes('"INFOPLIST_FILE[sdk=macosx*]": NotificationService/Info-Mac.plist')) {
    problems.push("app/project.yml: NotificationService must set INFOPLIST_FILE[sdk=macosx*] to NotificationService/Info-Mac.plist");
  }
  if (!macInfoPlist.includes("<string>com.apple.usernotifications.service</string>")
      || !macInfoPlist.includes("<key>Subsystems</key>")
      || !macInfoPlist.includes("<string>NSExtensionService_Subsystem</string>")) {
    problems.push("app/NotificationService/Info-Mac.plist: must declare com.apple.usernotifications.service and NSExtensionService_Subsystem under NSExtension.Subsystems");
  }
  if (iosInfoPlist.includes("<key>Subsystems</key>") || iosInfoPlist.includes("NSExtensionService_Subsystem")) {
    problems.push("app/NotificationService/Info.plist: keep Subsystems / NSExtensionService_Subsystem scoped to Info-Mac.plist so iOS stays untouched");
  }
  const didReceiveSlice = nseSwift.split("override func didReceive(")[1]?.split("override func serviceExtensionTimeWillExpire(")[0] || "";
  const clearSubIdx = didReceiveSlice.indexOf('base.subtitle = ""');
  const updateIdx = didReceiveSlice.indexOf("base.updating(from: intent)");
  const postUpdateSlice = updateIdx >= 0 ? didReceiveSlice.slice(updateIdx) : "";
  if (clearSubIdx < 0 || updateIdx < 0 || clearSubIdx > updateIdx
      || !postUpdateSlice.includes("self.finish(updated)")
      || postUpdateSlice.includes("mutableCopy")) {
    problems.push("app/NotificationService/NotificationService.swift: didReceive must clear subtitle before calling updating(from: intent) and deliver the returned content unmutated via self.finish(updated)");
  }
  if (problems.length) {
    console.error("macOS NotificationService guard FAILED:\n  " + problems.join("\n  "));
    process.exit(1);
  }
  console.log("macOS NotificationService lint: PASSED");
}

// Voice dictation text fade guard: streaming voice partials, finalization, and cancellations
// must animate only newly inserted/revised ranges (or fade out pure removals) via the shared
// VoiceTextTransition + VoiceTextFadeAnimator controllers across macOS composer, iOS composer,
// and InlineReplyCapsule while honoring PlatformApp.reduceMotion / accessibilityReduceMotion and
// never mutating macOS NSTextStorage/UndoManager during fade frames.
{
  const transitionSrc = fs.readFileSync(swiftPath("VoiceTextTransition.swift"), "utf8");
  const fadeSrc = fs.readFileSync(swiftPath("Voice/VoiceTextFadeAnimator.swift"), "utf8");
  const macFieldSrc = fs.readFileSync(swiftPath("Platform/Mac/MacComposerTextField.swift"), "utf8");
  const macViewsSrc = fs.readFileSync(swiftPath("Platform/Mac/MacComposerViews.swift"), "utf8");
  const iosComposerSrc = fs.readFileSync(swiftPath("Composer.swift"), "utf8");
  const replySrc = fs.readFileSync(swiftPath("InlineReplyCapsule.swift"), "utf8");
  const problems = [];

  if (!transitionSrc.includes(".utf16.elementsEqual(")) {
    problems.push("VoiceTextTransition.swift: diff must compare UTF-16 code units via .utf16.elementsEqual so NFC/NFD mixtures cannot misalign or split surrogate pairs");
  }
  if (!fadeSrc.includes("VoiceTextFadeTimeline(fadeInDuration: Motion.arriveTime)")
      || !fadeSrc.includes("PlatformApp.reduceMotion")
      || !fadeSrc.includes("Motion.leaveTime")
      || !fadeSrc.includes("addTemporaryAttribute(.foregroundColor")
      || !fadeSrc.includes("disableUndoRegistration()")
      || !fadeSrc.includes("restoreTypingInk(on:")
      || !fadeSrc.includes("func detachFromWindow() {\n        finishImmediately()")) {
    problems.push("VoiceTextFadeAnimator.swift: must use VoiceTextFadeTimeline(Motion.arriveTime), Motion.leaveTime, PlatformApp.reduceMotion, AppKit temporary attributes + detach cleanup, and UIKit undo-safe storage attributes + typingAttributes ink restore");
  }
  if (!macFieldSrc.includes("MacVoiceTextFadeController(") || !macFieldSrc.includes("finishVoiceFadeIfNeeded()")) {
    problems.push("MacComposerTextField.swift: must wire MacVoiceTextFadeController and finishVoiceFadeIfNeeded() on user/IME edits");
  }
  if (!macViewsSrc.includes("VoiceListeningPlaceholder.shouldShow(")
      || !macViewsSrc.includes("let animateListening = !reduceMotion && (showListening || voiceActive)")) {
    problems.push("MacComposerViews.swift: must gate Listening… via VoiceListeningPlaceholder.shouldShow and hide without overlap when exiting empty voice");
  }
  if (!iosComposerSrc.includes("IOSVoiceTextFadeController(")
      || !iosComposerSrc.includes("VoiceListeningPlaceholder.shouldShow(")
      || !iosComposerSrc.includes("textViewFade.handoff(from: voicePreviewFade")
      || !iosComposerSrc.includes("finishVoiceTextFadeIfNeeded()")) {
    problems.push("Composer.swift: must wire IOSVoiceTextFadeController with voicePreview -> textView handoff, VoiceListeningPlaceholder, and finishVoiceTextFadeIfNeeded()");
  }
  const replyBarSlice = replySrc.split("struct InlineReplyBar:")[1]?.split("// MARK: - Native Multiline")[0] || "";
  const txIdx = replyBarSlice.indexOf(".transaction { if !animateBasePlaceholder { $0.animation = nil } }");
  const animIdx = replyBarSlice.indexOf(".animation(\n                        animateBasePlaceholder");
  if (!replySrc.includes("MacVoiceTextFadeController(")
      || !replySrc.includes("IOSVoiceTextFadeController(")
      || !replySrc.includes("VoiceListeningPlaceholder.shouldShow(")
      || !replySrc.includes("tv.endVoiceMode()")
      || txIdx < 0 || animIdx < 0 || txIdx > animIdx) {
    problems.push("InlineReplyCapsule.swift: must wire MacVoiceTextFadeController, IOSVoiceTextFadeController with endVoiceMode(), VoiceListeningPlaceholder, and place .transaction inside .animation on the Reply placeholder so IME composition hides it immediately");
  }
  if (problems.length) {
    console.error("voice text fade guard FAILED:\n  " + problems.join("\n  "));
    process.exit(1);
  }
  console.log("voice text fade lint: PASSED");
}

// iOS/iPadOS inline Reply box overflow and focus-transfer guard:
// InlineReplyTextField on iOS must wrap a bounded scrollable UITextView with explicit sizeThatFits
// and low horizontal compression resistance so long comments never push buttons off-screen, must
// notify onWillFocus before becomeFirstResponder, and gestures.ts must keep native Reply alive
// across iOS WKWebView focus transfer when selectionHighlight(true) is active.
{
  const replySrc = fs.readFileSync(swiftPath("InlineReplyCapsule.swift"), "utf8");
  const iosReplySlice = replySrc.split("#else\nprivate struct InlineReplyTextField: UIViewRepresentable")[1] || "";
  const annotSrc = fs.readFileSync(swiftPath("PreviewAnnotator.swift"), "utf8");
  const gesturesSrc = fs.readFileSync(path.join(dir, "../../frontend/src/chat/gestures.ts"), "utf8");
  const annotatorTsSrc = fs.readFileSync(path.join(dir, "../../frontend/src/chat/annotator.ts"), "utf8");
  const pdfSrc = fs.readFileSync(swiftPath("FilePDFView.swift"), "utf8");
  const paneTabsSrc = fs.readFileSync(swiftPath("PaneTabs.swift"), "utf8");
  const problems = [];

  if (!iosReplySlice.includes("func sizeThatFits(")
      || !iosReplySlice.includes("setContentCompressionResistancePriority(.defaultLow, for: .horizontal)")
      || !iosReplySlice.includes("override func becomeFirstResponder() -> Bool")
      || !iosReplySlice.includes("onWillFocus?()")
      || !iosReplySlice.includes("defer { allowNextShiftNewline = false }")) {
    problems.push("InlineReplyCapsule.swift (iOS): InlineReplyTextField must bound width via sizeThatFits + defaultLow horizontal compression resistance, call onWillFocus?() inside becomeFirstResponder(), and reset allowNextShiftNewline via defer");
  }
  if (!annotSrc.includes("IOSInlineKeyboardOverlapProbe")
      || !annotSrc.includes("func markFocusTransfer()")
      || !annotSrc.includes("InlineReplyLayout.shouldIgnoreDismiss(")) {
    problems.push("PreviewAnnotator.swift: InlineReplyAnchor/FloatingRegionNoteBar must observe iOS keyboard overlap and route hide gating through InlineReplyLayout.shouldIgnoreDismiss");
  }
  if (!gesturesSrc.includes('deps.getPlatform() === "ios"')
      || !gesturesSrc.includes("keepNativeReply")
      || !gesturesSrc.includes("installOutsideTouchDismiss(")
      || !annotatorTsSrc.includes('opts?.reason === "outside"')) {
    problems.push("frontend/src/chat/{gestures,annotator}.ts: must keep native Reply across iOS focus transfer, distinguish touch scroll from outside tap via installOutsideTouchDismiss, and send explicit reason:'outside'");
  }
  if (!pdfSrc.includes("onOutsideTap") || !paneTabsSrc.includes("outside: true")) {
    problems.push("FilePDFView.swift / PaneTabs.swift: iOS PDF and webpage previews must dismiss a focused Reply box on outside tap without cancelling scroll");
  }
  if (problems.length) {
    console.error("iOS inline Reply overflow & focus guard FAILED:\n  " + problems.join("\n  "));
    process.exit(1);
  }
  console.log("iOS inline Reply overflow & focus lint: PASSED");
}

// macOS Command Center must own focus via a native AppKit NSTextView (`MacPaletteTextField` /
// `MacPaletteTextView`) rather than relying on SwiftUI `@FocusState`, which silently fails to
// pull first responder away from AppKit `WKWebView`, `MacComposerTextView`, or sidebar
// `NSOutlineView` inside `.glassEffect` `.overlay` transitions. Sub-steps must bump `focusToken`,
// `MacPaletteTextField.Coordinator` must isolate `undoManager(for:)`, and background chat loads
// must not steal focus while `nav.keys.palette != nil`.
{
  const ccSrc = fs.readFileSync(swiftPath("CommandCenter.swift"), "utf8");
  const chatSrc = fs.readFileSync(swiftPath("ChatView.swift"), "utf8");
  const macWinSrc = fs.readFileSync(swiftPath("Platform/Mac/MacWindow.swift"), "utf8");
  const problems = [];

  const macPaletteTV = ccSrc.split("private final class MacPaletteTextView:")[1]?.split("private extension MacKeyMonitor")[0] || "";
  const attemptFocusBody = macPaletteTV.split("private func attemptFocus()")[1]?.split("private func scheduleRetry(")[0] || "";
  const viewWillMoveBody = macPaletteTV.split("override func viewWillMove(toWindow")[1]?.split("override func viewDidMoveToWindow()")[0] || "";
  if (!attemptFocusBody.includes("SwarmRouting.paletteFocusAction(")
      || !attemptFocusBody.includes("isActive: isPaletteActive")
      || !attemptFocusBody.includes("win.makeFirstResponder(self)")
      || !viewWillMoveBody.includes("win.makeFirstResponder(nil)")
      || !macPaletteTV.includes("NSMenu.didEndTrackingNotification")
      || !macPaletteTV.includes("imeUpdateDepth")
      || !macPaletteTV.includes("override func resignFirstResponder()")
      || !macPaletteTV.includes("override func pasteAsPlainText(")) {
    problems.push("CommandCenter.swift: MacPaletteTextView must gate focus by isPaletteActive via SwarmRouting.paletteFocusAction + win.makeFirstResponder(self), observe NSMenu.didEndTrackingNotification, guard IME updates with shared imeUpdateDepth + resignFirstResponder, sanitize pasteAsPlainText, and release firstResponder cleanly in viewWillMove(toWindow:)");
  }
  const macPaletteField = ccSrc.split("private struct MacPaletteTextField:")[1]?.split("private final class MacPaletteScrollView:")[0] || "";
  if (!macPaletteField.includes("func undoManager(for view: NSTextView)")) {
    problems.push("CommandCenter.swift: MacPaletteTextField.Coordinator must isolate undoManager(for:) from NSWindow.undoManager");
  }
  const pushBody = ccSrc.split("private func push(_ next: CommandStep)")[1]?.split("private func back(closing: Bool)")[0] || "";
  if (!pushBody.includes("focusToken &+= 1")) {
    problems.push("CommandCenter.swift: push(_:) must bump focusToken so sub-steps (Archived Agents, Change Model, Rename) keep keyboard focus");
  }
  const startPaletteBody = ccSrc.split("func startPalette(")[1] || "";
  if (!startPaletteBody.includes("SwarmRouting.paletteControlMove(")
      || !startPaletteBody.includes("SwarmRouting.paletteEscapeMatches(")
      || !startPaletteBody.includes("isActive()")
      || !startPaletteBody.includes("!MacKeyMonitor.isMenuTracking")) {
    problems.push("CommandCenter.swift: MacKeyMonitor.startPalette must gate on isActive() && !MacKeyMonitor.isMenuTracking and route ⌃N/⌃P via paletteControlMove and Esc via paletteEscapeMatches");
  }
  const taskBody = chatSrc.split(".task(id: sessionID)")[1]?.split("await model.load(sessionID)")[0] || "";
  if (!taskBody.includes("nav.keys.palette == nil")) {
    problems.push("ChatView.swift: .task(id: sessionID) auto-focus must check nav.keys.palette == nil so background chat loads never steal focus from Command Center");
  }
  const dismissPaletteBody = macWinSrc.split("case .dismissPalette:")[1]?.split("case .closeSubpage:")[0] || "";
  if (!dismissPaletteBody.includes("chatNav?.keys.palette = nil")
      || !dismissPaletteBody.includes("chatNav?.keys.paletteStep = nil")) {
    problems.push("MacWindow.swift: .dismissPalette must clear both palette and paletteStep");
  }
  if (problems.length) {
    console.error("macOS Command Center focus guard FAILED:\n  " + problems.join("\n  "));
    process.exit(1);
  }
  console.log("macOS Command Center focus lint: PASSED");
}

// Settings (12 panes of system form controls, 52-mechanism catalog, no Runtime Settings tab,
// no retired Wiki Sidecar row).
{
  const settingsSrc = fs.readFileSync(swiftPath("SettingsView.swift"), "utf8");
  const catalogSrc = fs.readFileSync(swiftPath("SettingsCatalog.swift"), "utf8");
  const runtimeSrc = fs.readFileSync(swiftPath("Runtime/RuntimeView.swift"), "utf8");
  const wikiPath = path.resolve(dir, "../../frontend/src/pages/Wiki.tsx");
  const problems = [];

  if (!settingsSrc.includes("NavigationSplitView") || settingsSrc.includes("TabView(selection:")) {
    problems.push("SettingsView.swift: MacSettingsWindow must use NavigationSplitView, not legacy TabView");
  }
  if (!settingsSrc.includes(".searchable(text:")) {
    problems.push("SettingsView.swift: iOS SettingsView must provide .searchable across settings and mechanisms");
  }
  if (!settingsSrc.includes(".formStyle(.grouped)") || !settingsSrc.includes("placement: .sidebar")) {
    problems.push("SettingsView.swift: MacSettingsWindow must use a grouped Form and the system sidebar search");
  }
  for (const file of ["Client", "Engine", "Mechanism", "System"]) {
    const src = fs.readFileSync(swiftPath(`Settings/Settings${file}Panes.swift`), "utf8");
    if (/\.background\(|\.padding\(|\.strokeBorder\(|\.monospaced/.test(src)) {
      problems.push(`Settings${file}Panes.swift: panes are system form rows; no hand-drawn backgrounds, borders, paddings or monospaced values`);
    }
  }
  if (runtimeSrc.includes("RuntimeSettingsView") || /Text\("Settings"\)\.tag\("settings"\)/.test(runtimeSrc)) {
    problems.push("RuntimeView.swift: Settings tab is retired from Runtime and lives in main Settings > Environment");
  }
  const mechCount = (catalogSrc.match(/SettingsMechanism\(/g) || []).length;
  if (mechCount !== 52) {
    problems.push(`SettingsCatalog.swift: expected 52 mechanisms in catalog, found ${mechCount}`);
  }
  if (fs.existsSync(wikiPath)) {
    const wikiSrc = fs.readFileSync(wikiPath, "utf8");
    if (/name="Sidecar"|v=\{SIDECAR\}/.test(wikiSrc)) {
      problems.push("frontend/src/pages/Wiki.tsx: retired Sidecar row must remain removed");
    }
  }
  if (problems.length) {
    console.error("settings guard FAILED:\n  " + problems.join("\n  "));
    process.exit(1);
  }
  console.log("settings lint: PASSED");
}

// Spatial native motion & #245 follow-up invariants (iOS concurrent keyboard+attachment dock sync,
// logical attachment-strip visibility, generation-bounded loading motionHold, zoom image preview,
// FoldReveal/edgeSlide, symbolEffect/numericText, and iPhone drawer push stack).
{
  const hostSrc = fs.readFileSync(swiftPath("ChatWebHost.swift"), "utf8");
  const deliverySrc = fs.readFileSync(swiftPath("WebHost/ChatWebHostDelivery.swift"), "utf8");
  const composerSrc = fs.readFileSync(swiftPath("Composer.swift"), "utf8");
  const mediaSrc = fs.readFileSync(swiftPath("MediaPreviewSheet.swift"), "utf8");
  const membersSrc = fs.readFileSync(swiftPath("MembersView.swift"), "utf8");
  const pageTransSrc = fs.readFileSync(swiftPath("PageTransition.swift"), "utf8");
  const overviewSrc = fs.readFileSync(swiftPath("PaneOverviewView.swift"), "utf8");
  const settingsSrc = fs.readFileSync(swiftPath("SettingsView.swift"), "utf8");
  const settingsComponentsSrc = fs.readFileSync(swiftPath("Settings/SettingsComponents.swift"), "utf8");
  const runtimeSrc = fs.readFileSync(swiftPath("Runtime/RuntimeView.swift"), "utf8");
  const problems = [];

  if (!hostSrc.includes("private func syncComposerLayout(animated: Bool)")
      || !hostSrc.includes("keyboardMoving: true")
      || !hostSrc.includes("motionHoldGen")) {
    problems.push("ChatWebHost.swift: must route composer layout through syncComposerLayout (preserving keyboardMoving: true during iOS keyboard moves/drags) and bound loading motionHeld via motionHoldGen");
  }
  if (!deliverySrc.includes("refreshComposerMotionHoldTimeout()")
      || !deliverySrc.includes("lastKeyboardKeepalive")) {
    problems.push("ChatWebHostDelivery.swift: loading=true arrived must refresh motionHold timeout and trackKeyboard must send motionless-drag keepalives");
  }
  const appSrc = fs.readFileSync(swiftPath("SwarmApp.swift"), "utf8");
  const snapBlock = appSrc.split("private func captureActiveDrawerSnapshot(")[1]?.split("#endif")[0] || "";
  if (!appSrc.includes("(.file, .artifact), (.artifact, .file)")
      || !appSrc.includes("phoneUnderSnapshots")
      || !appSrc.includes("private func hostWindow(for page: Pane)")
      || snapBlock.includes("connectedScenes")) {
    problems.push("SwarmApp.swift: sharesSingletonWebHost must include .file <-> .artifact and captureActiveDrawerSnapshot must resolve the Nav's own hostWindow without scanning connectedScenes");
  }
  if (!composerSrc.includes("private var attachmentStripVisible = false")
      || !composerSrc.includes("attachmentTileViews")
      || !composerSrc.includes("labelClip")) {
    problems.push("Composer.swift: must track logical attachmentStripVisible, animate keyed attachmentTileViews, and roll ProgressCapsule counts inside labelClip");
  }
  if (!mediaSrc.includes("struct MediaPreviewPresentation")
      || !mediaSrc.includes(".navigationTransition(.zoom(")
      || !mediaSrc.includes(".matchedTransitionSource(")
      || !mediaSrc.includes(".symbolEffect(.replace)")) {
    problems.push("MediaPreviewSheet.swift: must present iOS/iPadOS previews via MediaPreviewPresentation (.navigationTransition(.zoom) + .matchedTransitionSource) and morph copy/action symbols with .symbolEffect(.replace)");
  }
  if (membersSrc.includes(".fadeSwap(") || !membersSrc.includes("subpageTransition(")) {
    problems.push("MembersView.swift: iPhone right-drawer subpages must use spatial push/pop (subpageTransition) rather than .fadeSwap");
  }
  if (!pageTransSrc.includes("struct FoldReveal") || !pageTransSrc.includes("static func edgeSlide(")) {
    problems.push("PageTransition.swift: must provide shared FoldReveal and AnyTransition.edgeSlide helpers");
  }
  if (!overviewSrc.includes("FoldReveal(isExpanded: showArchived)")
      || !overviewSrc.includes("FoldReveal(isExpanded: showOlderArtifacts)")) {
    problems.push("PaneOverviewView.swift: Archived and Older Artifacts disclosures must use FoldReveal");
  }
  if (!settingsComponentsSrc.includes(".edgeSlide(.bottom")
      || !settingsSrc.includes(".settingsToast(")
      || !runtimeSrc.includes(".edgeSlide(.bottom")) {
    problems.push("SettingsComponents.swift / SettingsView.swift / RuntimeView.swift: bottom toasts must slide from the bottom edge via .edgeSlide(.bottom, ...)");
  }
  if (problems.length) {
    console.error("spatial motion guard FAILED:\n  " + problems.join("\n  "));
    process.exit(1);
  }
  console.log("spatial motion lint: PASSED");
}
