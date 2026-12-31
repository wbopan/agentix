// The bridge between the app's native side (Swift WKWebView hosts) and its web pages, which the browser shell
// (web/shell.js + web/bridge.js) also plays for the same pages:
//
//   page → native   window.webkit.messageHandlers.swarm.postMessage(SwarmAction)   the transcript (app.js, fileview.js)
//                   window.webkit.messageHandlers.page.postMessage(PageOp)         Memory, Plugins, Channels pages
//   native → page   window.SwarmChat.receive(ChatMessage)
//                   window.Page.init(PageInit), Page.reply(id, status, text), …
//
// Native hosts drop a message whose `action` (or `op`) they do not know, so both sides can grow one at a time. Item,
// peer and artifact payloads are kept loose: Swift sends a whitelist, the shell passes the hub's objects camel-cased.

import { z } from "zod";

const Rect = z.object({ x: z.number(), y: z.number(), w: z.number(), h: z.number() });
const MenuItem = z.looseObject({ id: z.string(), title: z.string(), icon: z.string() });
const loose = z.record(z.string(), z.unknown());

// Page → native: the transcript (`swarm` handler, discriminated by `action`) ---------------------------------------

const act = <A extends string, S extends z.ZodRawShape>(action: A, shape: S) => z.object({ action: z.literal(action), ...shape });

export const SwarmAction = z.discriminatedUnion("action", [
  act("ready", {}),
  act("arrived", { sessionId: z.string(), loading: z.boolean() }),
  /** `mode`: the page sends `steer`; native also takes `queue`. Attachments: `{id?, name?, mime?, dataBase64?|data?}`. */
  act("send", { sessionId: z.string().nullable(), text: z.string(), mode: z.enum(["steer", "queue"]), attachments: z.array(loose) }),
  act("decisionAnswer", { id: z.string(), payload: z.string(), requestId: z.string() }),
  act("localRequest", { route: z.enum(["drafts", "artifact-state"]), payload: z.string(), requestId: z.string() }),
  act("stop", { sessionId: z.string().nullable().optional() }),
  act("retry", { itemId: z.string() }),
  act("discard", { itemId: z.string() }),
  act("loadOlder", { sessionId: z.string() }),
  /** `payload` is JSON text of the answer. */
  act("answer", { questionId: z.string(), payload: z.string() }),
  act("openSession", { sessionId: z.string() }),
  act("openMember", { sessionId: z.string() }),
  act("openReasoning", { fromId: z.string() }),
  act("openBoardMessage", {
    message: z.object({ dir: z.string(), who: z.array(z.string()), seq: z.number(), done: z.boolean(), ts: z.number(), title: z.string(), text: z.string() }),
  }),
  act("openArtifact", { sessionId: z.string(), relPath: z.string(), url: z.string().optional() }),
  act("openSwarmPane", { target: z.string(), seq: z.number().optional(), channel: z.string().optional(), focus: z.string().optional() }),
  act("openFileLink", { path: z.string(), href: z.string().optional(), lineStart: z.number().optional(), lineEnd: z.number().optional() }),
  act("fileState", {
    viewKind: z.string(), mode: z.enum(["preview", "source"]), canToggleMode: z.boolean(), wrap: z.boolean(), headingCount: z.number(), source: z.string(),
  }),
  act("loadFileChunk", { kind: z.string(), offset: z.number(), nextOffset: z.number() }),
  act("openArchiveMember", { archivePath: z.string(), member: z.string() }),
  act("previewImage", { urls: z.array(z.string()), index: z.number() }),
  act("copyText", { text: z.string() }),
  act("showMarkdown", { text: z.string() }),
  act("haptic", { style: z.string().optional() }),
  act("retryLoad", {}),
  act("selectionState", { canReply: z.boolean(), actions: z.array(MenuItem) }),
  act("selectionAnchor", {
    visible: z.boolean(),
    scrolling: z.boolean().optional(),
    reason: z.string().optional(),
    sessionId: z.string().nullable().optional(),
    rect: Rect.optional(),
    firstLineHeight: z.number().optional(),
    gutterEdgeX: z.number().optional(),
    preferLeftGutter: z.boolean().optional(),
    topLimit: z.number().optional(),
    bottomLimit: z.number().optional(),
    text: z.string().optional(),
    sourceKind: z.string().optional(),
    sourceLabel: z.string().optional(),
    sourceLocation: z.string().optional(),
    sourceLines: z.string().optional(),
    preserveWhitespace: z.boolean().optional(),
    pointerType: z.string().optional(),
  }),
  act("selectionAnchorKey", { key: z.string() }),
  act("pageKeyFocus", { owned: z.boolean() }),
  act("composerState", {
    canContinue: z.boolean(),
    stopping: z.boolean(),
    progress: z.object({ count: z.string(), expanded: z.boolean(), wide: z.boolean() }).nullable(),
    history: z.array(z.string()),
    below: z.string().nullable(),
  }),
  act("composerQuote", {
    draftId: z.string().optional(),
    text: z.string(),
    note: z.string().optional(),
    sourceKind: z.string().optional(),
    sourceLabel: z.string().optional(),
    sourceLocation: z.string().optional(),
    sourceLines: z.string().optional(),
    before: z.string().optional(),
    after: z.string().optional(),
    focus: z.boolean(),
    unique: z.boolean(),
    preserveWhitespace: z.boolean().optional(),
  }),
  /** `data` is base64 without a `data:` prefix. */
  act("composerFiles", { draftId: z.string().optional(), files: z.array(z.object({ name: z.string(), mime: z.string(), data: z.string() })) }),
  act("composerKey", { key: z.enum(["enter", "escape", "queue"]) }),
  act("menu", { menu: z.literal("message"), rect: Rect, title: z.string().optional(), items: z.array(MenuItem) }),
  act("agentMenu", { sessionId: z.string(), tab: z.enum(["status", "steps"]), rect: Rect }),
  act("telemetry", { events: z.array(z.looseObject({ kind: z.string(), src: z.string(), t: z.number(), ms: z.number().optional() })) }),
  act("perf", { stats: z.record(z.string(), z.number()) }),
  act("motionProbe", { line: z.string() }),
]);
export type SwarmAction = z.infer<typeof SwarmAction>;
export type SwarmActionName = SwarmAction["action"];

// Page → native: the other pages (`page` handler, discriminated by `op`) ------------------------------------------

export const PageOp = z.discriminatedUnion("op", [
  z.object({ op: z.literal("ready") }),
  /** An API call the native side (or the shell) makes for the page; answered with `Page.reply(id, …)`. */
  z.object({ op: z.literal("api"), id: z.number(), method: z.enum(["GET", "POST", "PUT", "DELETE"]), path: z.string(), body: loose.nullable() }),
  z.object({ op: z.literal("looks"), id: z.number(), ids: z.array(z.string()) }),
  z.object({ op: z.literal("detail"), title: z.string().nullable() }),
  z.object({ op: z.literal("tab"), tab: z.string() }),
  z.object({ op: z.literal("copy"), text: z.string() }),
  z.object({ op: z.literal("channels"), selected: z.string(), list: z.array(z.object({ name: z.string(), posts: z.number(), last: z.number() })) }),
  z.object({ op: z.literal("open"), conversation: z.string() }),
]);
export type PageOp = z.infer<typeof PageOp>;

// Native → page: `window.SwarmChat.receive(message)` --------------------------------------------------------------

/** The app's display settings as the page reads them (Swift sends 0/1 numbers, the shell booleans). */
export const Display = z.looseObject({
  showEvents: z.union([z.number(), z.boolean()]).optional(),
  hideThinking: z.union([z.number(), z.boolean()]).optional(),
  hideRevive: z.union([z.number(), z.boolean()]).optional(),
  showAgentMessages: z.union([z.number(), z.boolean()]).optional(),
  textScale: z.number().optional(),
});

/** A conversation's state: Swift sends a word (`"loading"`), the shell `{working, question, canSend}`. */
const SessionState = z.union([z.string(), loose]);

/** Fields of `setSession` that `patch` may also carry, each optional there. */
const sessionFields = {
  title: z.string(),
  state: SessionState,
  working: z.boolean(),
  loading: z.boolean(),
  question: loose.nullable(),
  error: z.string().nullable(),
  readOnly: z.boolean(),
  readOnlyText: z.string(),
  model: z.string(),
  models: z.array(z.object({ id: z.string(), name: z.string() })),
  engine: z.string(),
  chip: loose.nullable(),
  members: z.array(loose),
  artifacts: z.array(loose),
  progress: loose.nullable(),
  liveSummary: z.object({ turnId: z.string(), entries: z.array(z.object({ seq: z.number(), ts: z.number(), text: z.string() })) }).nullable(),
  hasOlder: z.boolean(),
  refreshing: z.boolean(),
  connection: z.string(),
  look: loose,
  nextWake: z.number().nullable(),
  nextWakeTitle: z.string().nullable(),
  backgroundTasks: z.array(loose),
};

const optionalSessionFields = z.object(sessionFields).partial().shape;

const msg = <T extends string, S extends z.ZodRawShape>(type: T, shape: S) => z.looseObject({ type: z.literal(type), ...shape });

/** Commands to the page (`command.name`); `menuPick` carries `{menu, id}` or `{menu, index}`. */
export const ChatCommandName = z.enum([
  "stop", "stopFailed", "continueTurn", "toggleProgress", "scrollToBottom", "dismissProgress", "submitQueue", "replySelection", "menuPick", "clearSelection", "selectionHighlight",
]);

export const ChatMessage = z.discriminatedUnion("type", [
  msg("init", {
    platform: z.enum(["mac", "ios", "web"]).or(z.string()),
    hardwareKeyboard: z.boolean(),
    lang: z.string(),
    display: Display.optional(),
    phone: z.boolean().optional(),
    screenRadius: z.number().optional(),
    mode: z.string().optional(),
    theme: z.string().optional(),
    perf: z.boolean().optional(),
    nativeAnnotator: z.boolean().optional(),
    windowActive: z.boolean().optional(),
  }),
  msg("inset", { top: z.number().optional(), bottom: z.number().optional(), topFade: z.boolean().optional() }),
  msg("setSession", {
    sessionId: z.string(),
    items: z.array(loose),
    ...optionalSessionFields,
    placeholder: z.string().optional(),
    isWorker: z.boolean().optional(),
    draft: z.string().optional(),
    promotedFrom: z.string().optional(),
    draftId: z.string().optional(),
  }),
  msg("patch", {
    sessionId: z.string(),
    upsert: z.array(loose).optional(),
    remove: z.array(z.string()).optional(),
    ...optionalSessionFields,
  }),
  msg("setArtifact", {
    sessionId: z.string(), relPath: z.string(), name: z.string(), kind: z.enum(["markdown", "html", "image", "text"]),
    content: z.string().optional(), url: z.string().optional(), updatedAt: z.number().optional(), theme: z.string().optional(),
  }),
  msg("setFile", { path: z.string(), name: z.string(), size: z.number(), theme: z.string().optional() }),
  msg("fileCommand", { command: z.enum(["toggleMode", "find", "toc", "toggleWrap", "jumpLines", "closeFind"]), lineStart: z.number().optional(), lineEnd: z.number().optional() }),
  msg("decisionChanged", { id: z.string().optional() }),
  msg("setTheme", { theme: z.string() }),
  msg("setHidden", { hidden: z.boolean() }),
  msg("setWindowActive", { active: z.boolean() }),
  msg("display", { display: Display }),
  msg("hardwareKeyboard", { connected: z.boolean() }),
  msg("dock", {
    height: z.number(), keyboard: z.number(), panel: z.array(z.number()),
    duration: z.number().optional(), keyboardMoving: z.literal(true).optional(), settled: z.literal(true).optional(),
  }),
  msg("composerSent", {}),
  msg("command", { name: ChatCommandName.or(z.string()), payload: z.unknown().optional() }),
]);
export type ChatMessage = z.infer<typeof ChatMessage>;

// Native → page: the other pages (`window.Page`) ------------------------------------------------------------------

export const PageInit = z.looseObject({
  page: z.enum(["memory", "plugins", "channels"]),
  tab: z.string().optional(),
  theme: z.string().optional(),
  platform: z.string(),
  launch: z.looseObject({ file: z.string().optional(), days: z.union([z.string(), z.number()]).optional(), plugin: z.string().optional(), channel: z.string().optional() }),
  top: z.number(),
});
export type PageInit = z.infer<typeof PageInit>;

/** `Page.command(name)` from the native toolbar. */
export const PageCommandName = z.enum(["back", "search", "new", "refresh", "checkAll"]);
