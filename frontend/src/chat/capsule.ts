// Collapsed Capsule Phrase: concise verb + concrete object labels for the live status capsule.
// Keeps meaningful targets (filenames, domains, @agent/#channel recipients, and high-signal command
// categories such as git/tests/build/named scripts) while dropping raw command args, inline Python,
// paths, line ranges, search regexes, UUIDs, and thought headings.
import { failureLabel, L as LBase, stepParts, type Lang } from "./format";
import type { ChatItem, PhaseEntry, ToolInfo } from "./types";

type CapsuleInput =
  | Partial<ChatItem>
  | Partial<PhaseEntry>;

const GERUND_IRREGULAR: Record<string, string> = {
  run: "Running",
  get: "Getting",
  set: "Setting",
  put: "Putting",
  stop: "Stopping",
  plan: "Planning",
  pin: "Pinning",
  unpin: "Unpinning",
  log: "Logging",
  tag: "Tagging",
  map: "Mapping",
  chat: "Chatting",
  edit: "Editing",
  open: "Opening",
  listen: "Listening",
  wait: "Waiting",
  read: "Reading",
  check: "Checking",
  search: "Searching",
  find: "Finding",
  list: "Listing",
  fetch: "Fetching",
  call: "Calling",
  send: "Sending",
  post: "Posting",
  start: "Starting",
  watch: "Watching",
  ask: "Asking",
  view: "Viewing",
  load: "Loading",
  build: "Building",
  kill: "Stopping",
  sync: "Syncing",
  test: "Testing",
  show: "Showing",
  add: "Adding",
  use: "Using",
  write: "Writing",
  create: "Creating",
  update: "Updating",
  delete: "Deleting",
  remove: "Removing",
  merge: "Merging",
  move: "Moving",
  save: "Saving",
  make: "Making",
  take: "Taking",
  close: "Closing",
  parse: "Parsing",
  scrape: "Scraping",
  browse: "Browsing",
  resolve: "Resolving",
  schedule: "Scheduling",
  subscribe: "Subscribing",
  message: "Messaging",
  rename: "Renaming",
  switch: "Switching",
  spawn: "Starting",
  propose: "Proposing",
  rewrite: "Editing",
  append: "Editing",
  click: "Clicking",
  type: "Typing",
  scroll: "Scrolling",
  observe: "Observing",
  inspect: "Inspecting",
  compare: "Comparing",
  query: "Querying",
  copy: "Copying",
  apply: "Applying",
  reply: "Replying",
  retry: "Retrying",
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?:\.[^.]+)?$/i;
const OPAQUE_ID_RE = /^(?:[0-9a-f]{16,}|\d{10,})(?:\.[^.]+)?$/i;
const AGENT_ID_RE = /^[A-Za-z0-9](?:[A-Za-z0-9_-]*[A-Za-z0-9])?$/;
const SCRIPT_EXT_RE = /\.(?:js|mjs|cjs|ts|mts|cts|sh|bash|zsh)$/i;
const GENERIC_TARGETS = new Set([
  "the board",
  "board",
  "an agent",
  "agent",
  "subagent",
  "subagents",
  "the parent agent",
  "user",
]);
const SHELL_SKIP_BINS = new Set(["cd", "pushd", "popd", "export", "set", "unset", "source", ".", "mkdir", "pwd", "true", ":"]);
const SHELL_WRAPPER_BINS = new Set(["env", "sudo", "time", "nohup", "nice", "command", "exec"]);
const TEST_BINS = new Set(["pytest", "py.test", "vitest", "jest", "mocha", "playwright", "rspec", "phpunit"]);
const BUILD_BINS = new Set(["tsc", "esbuild", "webpack", "rollup", "make", "cmake", "ninja", "xcodegen"]);
const MCP_NAMED_OBJECTS = new Set(["chat", "doc", "docs", "page", "note", "file", "project", "repo", "channel", "thread"]);

function toGerund(word: string): string {
  const lower = word.toLowerCase();
  if (GERUND_IRREGULAR[lower]) return GERUND_IRREGULAR[lower];
  if (lower.endsWith("ing")) return word[0].toUpperCase() + word.slice(1);
  if (lower.endsWith("ie")) return word[0].toUpperCase() + lower.slice(1, -2) + "ying";
  if (lower.endsWith("e") && !lower.endsWith("ee") && lower.length > 2) {
    return word[0].toUpperCase() + lower.slice(1, -1) + "ing";
  }
  return word[0].toUpperCase() + lower.slice(1) + "ing";
}

function toolShortName(item: CapsuleInput): string {
  const raw = String((item as Partial<ChatItem>).tool?.name || "").trim();
  if (!raw) return "";
  const base = raw.split("/").pop() || raw;
  return base.startsWith("collaboration.") || base.startsWith("clock.")
    ? base.slice(base.indexOf(".") + 1)
    : base;
}

function unquote(s: string): string {
  const t = s.trim();
  if (t.length >= 2 && ((t[0] === '"' && t.at(-1) === '"') || (t[0] === "'" && t.at(-1) === "'") || (t[0] === "`" && t.at(-1) === "`"))) {
    return t.slice(1, -1).trim();
  }
  return t;
}

function cleanFilename(raw: string): string {
  let s = unquote(raw)
    .replace(/,\s*(?:lines?\s+\d+[^,]*|first\s+\d+\s+lines?|from\s+line\s+\d+).*$/i, "")
    .replace(/\/+$/, "")
    .trim();
  if (!s) return "";
  const slash = Math.max(s.lastIndexOf("/"), s.lastIndexOf("\\"));
  if (slash >= 0) s = s.slice(slash + 1);
  s = s.replace(/:\d+(?:[-–]\d+)?$/, "").trim();
  const lower = s.toLowerCase();
  if (!s || lower === "a file" || lower === "file" || lower === "an image" || lower === "image") return "";
  if (UUID_RE.test(s) || OPAQUE_ID_RE.test(s)) return "";
  if (/[\r\n\t]/.test(s)) return "";
  const hasExt = /\.[A-Za-z0-9]{1,8}$/.test(s);
  if (hasExt) return s.length <= 36 ? s : "";
  return !/\s/.test(s) && s.length <= 28 && /^[A-Za-z0-9._-]+$/.test(s) ? s : "";
}

function cleanFileList(raw: string): string {
  const stripped = String(raw || "")
    .replace(/,\s*(?:lines?\s+\d+[^,]*|first\s+\d+\s+lines?|from\s+line\s+\d+).*$/i, "")
    .trim();
  if (!stripped) return "";
  const parts = stripped.includes(", ") ? stripped.split(/\s*,\s*/) : [stripped];
  const valid = parts.map(cleanFilename).filter(Boolean);
  if (!valid.length) return "";
  return valid.length > 1 ? `${valid[0]} +${valid.length - 1}` : valid[0];
}

function cleanHost(raw: string): string {
  let s = unquote(raw).trim();
  if (!s || /\s/.test(s)) return "";
  s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "");
  s = s.split(/[/?#]/)[0].replace(/^www\./i, "").trim();
  if (!s || s.length > 36) return "";
  if (/^localhost(?::\d+)?$/i.test(s)) return s;
  return s.includes(".") && /^[A-Za-z0-9.-]+(?::\d+)?$/.test(s) ? s : "";
}

function formatMemberRef(raw: string): string {
  const t = raw.trim();
  if (!t) return "";
  const bare = t.startsWith("@") ? t.slice(1) : t;
  return AGENT_ID_RE.test(bare) ? "@" + bare : t;
}

function cleanBoardTarget(rawAct: string, detail: string, tool?: ToolInfo): string {
  if (Array.isArray(tool?.to) && tool.to.length) {
    const refs = tool.to.map((x) => formatMemberRef(String(x || ""))).filter(Boolean);
    if (refs.length) return refs.length > 1 ? `${refs[0]} +${refs.length - 1}` : refs[0];
  }
  const m = /^(?:Post to|Message|Send to)\s+(.+)$/i.exec(rawAct);
  if (m) {
    const target = m[1].trim();
    if (target && !GENERIC_TARGETS.has(target.toLowerCase())) {
      if (target.startsWith("@") || target.startsWith("#") || target.length <= 24) return target;
    }
  }
  const dm = /^([@#][A-Za-z0-9_.-]+(?:\s*\+\d+)?)/.exec(detail.trim());
  if (dm) return dm[1];
  if (tool?.channel) {
    const ch = String(tool.channel).trim().replace(/^#/, "");
    if (ch && !/\s/.test(ch)) return `#${ch}`;
  }
  return "";
}

function splitShellOutsideQuotes(src: string, sep: "seq" | "pipe"): string[] {
  const out: string[] = [];
  let buf = "";
  let quote = "";
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quote) {
      buf += ch;
      if (ch === "\\" && quote === '"' && i + 1 < src.length) {
        buf += src[++i];
      } else if (ch === quote) {
        quote = "";
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      buf += ch;
      continue;
    }
    if (ch === "\\" && i + 1 < src.length) {
      buf += ch + src[++i];
      continue;
    }
    if (sep === "seq") {
      if (ch === ";" || ch === "\n") {
        if (buf.trim()) out.push(buf.trim());
        buf = "";
        continue;
      }
      if ((ch === "&" && src[i + 1] === "&") || (ch === "|" && src[i + 1] === "|")) {
        if (buf.trim()) out.push(buf.trim());
        buf = "";
        i++;
        continue;
      }
    } else if (ch === "|" && src[i + 1] !== "|" && src[i - 1] !== "|") {
      if (buf.trim()) out.push(buf.trim());
      buf = "";
      continue;
    }
    buf += ch;
  }
  if (buf.trim()) out.push(buf.trim());
  return out;
}

function tokenizeSimple(seg: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote = "";
  for (let i = 0; i < seg.length; i++) {
    const ch = seg[i];
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < seg.length) {
        cur += seg[++i];
      } else if (ch === quote) {
        quote = "";
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur) {
        out.push(cur);
        cur = "";
      }
      continue;
    }
    cur += ch;
  }
  if (cur) out.push(cur);
  return out;
}

function classifyShellSegment(segment: string): string | null {
  const head = splitShellOutsideQuotes(segment, "pipe")[0] || "";
  const hasHeredoc = /<</.test(head);
  const tokens = tokenizeSimple(head);
  let i = 0;
  while (i < tokens.length) {
    const tok = tokens[i];
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
      i++;
      continue;
    }
    const base = tok.slice(tok.lastIndexOf("/") + 1).toLowerCase();
    if (SHELL_WRAPPER_BINS.has(base)) {
      i++;
      continue;
    }
    if (base === "timeout") {
      i++;
      while (i < tokens.length && tokens[i].startsWith("-")) i++;
      if (i < tokens.length) i++;
      continue;
    }
    if (base === "stdbuf") {
      i++;
      while (i < tokens.length && tokens[i].startsWith("-")) i++;
      continue;
    }
    if ((base === "uv" || base === "poetry") && tokens[i + 1] === "run") {
      i += 2;
      continue;
    }
    if (base === "npx" || (base === "pnpm" && tokens[i + 1] === "exec") || (base === "yarn" && tokens[i + 1] === "exec") || (base === "bundle" && tokens[i + 1] === "exec")) {
      i += base === "npx" ? 1 : 2;
      while (i < tokens.length && tokens[i].startsWith("-")) i++;
      continue;
    }
    break;
  }
  if (i >= tokens.length) return "__skip__";
  const cmdTok = tokens[i];
  const bin = cmdTok.slice(cmdTok.lastIndexOf("/") + 1).toLowerCase();
  const rest = tokens.slice(i + 1);

  if (SHELL_SKIP_BINS.has(bin)) return "__skip__";
  if (bin === "git") return "git";
  if (TEST_BINS.has(bin)) return "tests";
  if (BUILD_BINS.has(bin)) return "build";

  if (bin === "xcodebuild") {
    return rest.some((t) => t === "test" || t === "test-without-building") ? "tests" : "build";
  }
  if (bin === "swift" || bin === "cargo" || bin === "go") {
    const sub = rest.find((t) => !t.startsWith("-")) || "";
    if (sub === "test") return "tests";
    if (sub === "build" || sub === "check") return "build";
    return null;
  }
  if (bin === "npm" || bin === "pnpm" || bin === "yarn" || bin === "bun") {
    const args = rest.filter((t) => !t.startsWith("-"));
    const sub = args[0] || "";
    const script = sub === "run" ? (args[1] || "") : sub;
    if (script === "test" || script.startsWith("test:")) return "tests";
    if (script === "build" || script.startsWith("build:") || script === "check" || script === "typecheck") return "build";
    if (bin === "bun" && sub && SCRIPT_EXT_RE.test(sub)) {
      const f = cleanFilename(sub);
      return f ? `script:${f}` : null;
    }
    return null;
  }
  if (bin === "vite") {
    return rest[0] === "build" ? "build" : null;
  }
  if (bin === "python" || bin === "python3" || bin === "py") {
    if (hasHeredoc) return null;
    for (let j = 0; j < rest.length; j++) {
      const arg = rest[j];
      if (arg === "-c" || arg === "-") return null;
      if (arg === "-m") {
        const mod = (rest[j + 1] || "").toLowerCase();
        if (mod === "pytest" || mod === "unittest") return "tests";
        return null;
      }
      if (arg.startsWith("-")) continue;
      if (/\.py$/i.test(arg)) {
        const f = cleanFilename(arg);
        return f ? `script:${f}` : null;
      }
      return null;
    }
    return null;
  }
  if (bin === "node" || bin === "tsx" || bin === "ts-node" || bin === "deno" || bin === "bash" || bin === "sh" || bin === "zsh") {
    if (hasHeredoc) return null;
    for (const arg of rest) {
      if (arg === "-e" || arg === "--eval" || arg === "-p" || arg === "-c" || arg === "-") return null;
      if (arg.startsWith("-")) continue;
      if (SCRIPT_EXT_RE.test(arg)) {
        const f = cleanFilename(arg);
        return f ? `script:${f}` : null;
      }
      return null;
    }
    return null;
  }
  if (cmdTok.includes("/") && (SCRIPT_EXT_RE.test(cmdTok) || /\.py$/i.test(cmdTok))) {
    const f = cleanFilename(cmdTok);
    return f ? `script:${f}` : null;
  }
  return null;
}

function classifyCommand(detail: string, command: string, lang: Lang): string {
  const L = (en: string, zh: string) => LBase(lang, en, zh);
  const raw = (command && !/^\s*(?:await\s+)?tools\./.test(command) ? command : detail).trim();
  if (!raw) return L("Running command", "执行命令");
  const firstLine = raw.split(/\r?\n/, 1)[0] || "";
  const source = /<</.test(firstLine) ? firstLine : raw;
  const segments = splitShellOutsideQuotes(source, "seq");
  const kinds = segments.map(classifyShellSegment).filter((k) => k !== "__skip__");
  if (!kinds.length || kinds.some((k) => k === null)) {
    return L("Running command", "执行命令");
  }
  const first = kinds[0]!;
  if (!kinds.every((k) => k === first)) return L("Running command", "执行命令");
  if (first === "git") return L("Running git", "执行 git");
  if (first === "tests") return L("Running tests", "运行测试");
  if (first === "build") return L("Building", "构建中");
  if (first.startsWith("script:")) {
    const file = first.slice(7);
    return L(`Running ${file}`, `运行 ${file}`);
  }
  return L("Running command", "执行命令");
}

export function capsuleSummaryPhrase(raw: unknown, lang: Lang = "en"): string {
  const s = String(raw || "").trim();
  if (/\b(?:retry|retrying|backoff|rate[\s-]?limit|429|throttle)\b|重试|退避|限流/i.test(s)) {
    return LBase(lang, "Retrying", "重试中");
  }
  return LBase(lang, "Working", "处理中");
}

export function capsulePhasePhrase(item: Partial<PhaseEntry> | null | undefined, lang: Lang = "en"): string {
  const L = (en: string, zh: string) => LBase(lang, en, zh);
  if (!item) return L("Working", "处理中");
  if (item.id === "ph:stop") {
    if (item.error) return L("Stop failed", "停止失败");
    return item.running ? L("Stopping", "停止中") : L("Stopped", "已停止");
  }
  if (item.id === "ph:error") {
    return item.quiet ? L("Connection error", "连接异常") : failureLabel(item.act || "", lang) || L("Failed", "执行失败");
  }
  if (item.error || item.quiet) {
    if (item.id === "ph:send") return L("Send failed", "发送失败");
    if (item.id === "ph:start") return L("Start failed", "启动失败");
    return L("Timed out", "等待超时");
  }
  if (item.id === "ph:start") {
    const act = String(item.act || "");
    if (/context|上下文/i.test(act)) return L("Loading context", "载入上下文");
    return L("Starting", "启动中");
  }
  if (item.id === "ph:send" || item.id === "ph:prep" || item.id === "ph:behind") {
    return L("Starting", "启动中");
  }
  if (item.id === "ph:ttft") return L("Thinking", "思考中");
  if (item.id === "ph:work") return L("Working", "处理中");
  return L("Working", "处理中");
}

const CHANNEL_SLUG_RE = /^#?([A-Za-z0-9][A-Za-z0-9._-]{0,31})$/;

function cleanChannel(raw: string): string {
  const m = CHANNEL_SLUG_RE.exec(String(raw || "").trim());
  if (!m) return "";
  const slug = m[1];
  return slug.toLowerCase() === "no" ? "" : `#${slug}`;
}

function mcpEntityObject(detail: string): string {
  const first = detail.split(",")[0].trim();
  if (!first) return "";
  if (/^["'`]/.test(first)) return "";
  if (/:\/\//.test(first)) return cleanHost(first);
  if (/[\\/]/.test(first)) {
    const file = cleanFilename(first);
    return file && !file.startsWith(".") ? file : "";
  }
  if (first.length > 24) return "";
  if (UUID_RE.test(first) || OPAQUE_ID_RE.test(first)) return "";
  if (/^(?:last\s+\d+|from\s+|until\s+|\d+\s+(?:items?|messages?|results?|rows?))/i.test(first)) return "";
  if (/^(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d+/i.test(first)) return "";
  return first;
}

function mcpActPhrase(rawAct: string, detail: string, command: string, tool: ToolInfo | undefined, lang: Lang): string {
  const L = (en: string, zh: string) => LBase(lang, en, zh);
  const cleaned = rawAct
    .replace(/\b(?:the|a|an)\b\s*/gi, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return L("Using tool", "调用工具");

  if (/^run on\s+/i.test(cleaned)) return classifyCommand(detail, command, lang);
  if (/^(?:post to|message|send to)\s+/i.test(cleaned)) {
    const target = cleanBoardTarget(rawAct, detail, tool);
    if (target) return L(`Messaging ${target}`, `发送给 ${target}`);
    return /^post to\s+/i.test(cleaned) ? L("Messaging board", "发送看板帖") : L("Messaging agent", "联系同伴");
  }
  if (/^subscribe(?:\s+to\s+|$)/i.test(cleaned)) {
    const ch = /(#[^\s]+)/.exec(cleaned)?.[1] || "";
    return ch ? L(`Subscribing ${ch}`, `订阅 ${ch}`) : L("Subscribing", "订阅频道");
  }
  if (/^read\s+(?:the\s+)?board$/i.test(cleaned)) {
    const ch = cleanChannel(detail);
    return ch ? L(`Reading ${ch}`, `查看 ${ch}`) : L("Reading board", "查看看板");
  }
  if (/^read\s+conversation$/i.test(cleaned)) {
    const who = formatMemberRef(detail);
    return who && who.length <= 24 ? L(`Reading ${who}`, `查看 ${who}`) : L("Reading chat", "查看对话");
  }
  if (/^spawn\s+agent$/i.test(cleaned)) {
    const who = formatMemberRef(detail.split(",")[0] || "");
    return who && who.length <= 24 ? L(`Starting ${who}`, `启动 ${who}`) : L("Starting agent", "启动代理");
  }
  if (/^list\s+agents$/i.test(cleaned)) return L("Checking agents", "查看代理");
  if (/^update\s+agent$/i.test(cleaned) || /^switch\s+/i.test(cleaned)) {
    const who = formatMemberRef(detail.split(",")[0] || "");
    return who && who.length <= 24 ? L(`Updating ${who}`, `更新 ${who}`) : L("Updating agent", "更新代理");
  }
  if (/^(?:call|use)\s+(?:tool|mcp\s+tool)$/i.test(cleaned)) return L("Using tool", "调用工具");

  const tokens = cleaned.split(/\s+/);
  if (tokens.length < 2 || tokens.length > 3) return L("Using tool", "调用工具");
  const [head, ...rest] = tokens;
  if (!/^[A-Za-z]+$/.test(head)) return L("Using tool", "调用工具");
  if (rest.some((tok) => /^[@#]/.test(tok) || /[/:.\\]/.test(tok) || /\d{4,}/.test(tok))) {
    return L("Using tool", "调用工具");
  }
  const obj = rest.join(" ").toLowerCase();
  if (obj === "tool" || obj === "mcp tool") return L("Using tool", "调用工具");
  if (MCP_NAMED_OBJECTS.has(obj)) {
    const entity = mcpEntityObject(detail);
    if (entity) return `${toGerund(head)} ${entity}`;
  }
  return `${toGerund(head)} ${obj}`;
}

export function capsulePhrase(
  item: CapsuleInput | null | undefined,
  running: boolean,
  lang: Lang = "en",
): string {
  const L = (en: string, zh: string) => LBase(lang, en, zh);
  if (!item) return L("Working", "处理中");
  if (item.kind === "thought") return L("Thinking", "思考中");
  if (item.kind === "phase") return capsulePhasePhrase(item as Partial<PhaseEntry>, lang);

  const tool = (item as Partial<ChatItem>).tool;
  const name = toolShortName(item);
  const [act0, detail0] = stepParts(item, running);
  const rawAct = String(act0 || "").trim();
  const detail = String(detail0 || tool?.detail || "").trim();
  const command = String(tool?.command || "").trim();

  // Explicit messaging
  if (name === "user_message" || rawAct === "Message user") return L("Sending reply", "回复消息");
  if (name === "update_message" || rawAct === "Update message") return L("Updating reply", "更新回复");
  if (name === "no_reply_needed" || rawAct === "Stay silent") return L("Wrapping up", "收尾中");

  // Codex JS code-mode `exec` already parses inner apply_patch, tool_search, and MCP calls in runner-ts.
  // Respect those parsed rows instead of flattening them to shell commands.
  const isParsedNonShellExec = name === "exec" && (
    rawAct === "Edit" ||
    rawAct === "Search tools" ||
    (tool?.icon && tool.icon !== "terminal")
  );

  // File & image reading
  if (rawAct === "Read tool docs") return L("Reading tool docs", "读取工具文档");
  if (rawAct === "Read saved output") return L("Reading output", "读取输出");
  if (rawAct === "Read subagent transcript") return L("Reading transcript", "读取子代理记录");
  if (name === "read_file" || name === "Read") {
    const file = cleanFilename(detail);
    return file ? L(`Reading ${file}`, `读取 ${file}`) : L("Reading file", "读取文件");
  }
  if (name === "view_image" || rawAct === "View an image") {
    const file = cleanFilename(detail);
    return file ? L(`Viewing ${file}`, `查看 ${file}`) : L("Viewing image", "查看图片");
  }

  // File writing & creating
  if (
    name === "Write" ||
    (name === "write_file" && rawAct !== "Rewrite" && rawAct !== "Append to") ||
    rawAct === "Write" || rawAct === "Create"
  ) {
    const file = cleanFilename(detail);
    return file ? L(`Writing ${file}`, `写入 ${file}`) : L("Writing file", "写入文件");
  }

  // File editing (including Codex `exec` wrapping `apply_patch`)
  if (
    name === "edit_file" || name === "write_file" ||
    name === "Edit" || name === "MultiEdit" || name === "NotebookEdit" ||
    name === "apply_patch" ||
    /^(?:Edit|Rewrite|Append to)$/.test(rawAct)
  ) {
    const files = cleanFileList(detail);
    return files ? L(`Editing ${files}`, `编辑 ${files}`) : L("Editing file", "编辑文件");
  }

  // Code & file search
  if (
    name === "Grep" || name === "Glob" ||
    /^(?:Search code|Find files|Search files|List files)$/.test(rawAct)
  ) {
    return L("Searching files", "搜索文件");
  }

  // Web search & URL reading
  if (
    name === "search_web" || name === "WebSearch" || name === "web_search" || name === "web_search_call" ||
    name === "search_marketplace" ||
    /^Search\s+(?:the\s+)?(?:web|marketplace)\b/i.test(rawAct)
  ) {
    const domain = /^Search\s+(\S+)$/i.exec(rawAct)?.[1] || "";
    const host = cleanHost(domain);
    return host ? L(`Searching ${host}`, `搜索 ${host}`) : L("Searching web", "搜索网页");
  }
  if (name === "read_url" || name === "WebFetch") {
    const host = cleanHost(detail);
    return host ? L(`Reading ${host}`, `浏览 ${host}`) : L("Reading web", "浏览网页");
  }
  if (name === "execute_url" || rawAct === "Open") {
    const host = cleanHost(detail);
    return host ? L(`Opening ${host}`, `打开 ${host}`) : L("Opening web", "打开网页");
  }
  if (name === "webview_browser" || rawAct === "Use the browser") {
    const host = cleanHost(detail);
    return host ? L(`Browsing ${host}`, `浏览 ${host}`) : L("Browsing web", "浏览网页");
  }

  // Board / peer collaboration (including Codex `exec` wrapping Agentix MCP tools)
  if (
    name === "post_message" || name === "send_message" || name === "send_input" || name === "followup_task" ||
    /^(?:Post to|Message|Send to)\s+/i.test(rawAct)
  ) {
    const target = cleanBoardTarget(rawAct, detail, tool);
    if (target) return L(`Messaging ${target}`, `发送给 ${target}`);
    return name === "post_message" || /^Post to\s+/i.test(rawAct)
      ? L("Messaging board", "发送看板帖")
      : L("Messaging agent", "联系同伴");
  }
  if (name === "read_board" || rawAct === "Read the board" || rawAct === "Read board") {
    const ch = cleanChannel(detail);
    return ch ? L(`Reading ${ch}`, `查看 ${ch}`) : L("Reading board", "查看看板");
  }
  if (name === "read_conversation" || rawAct === "Read conversation") {
    const who = formatMemberRef(detail);
    return who && who.length <= 24 ? L(`Reading ${who}`, `查看 ${who}`) : L("Reading chat", "查看对话");
  }
  if (name === "swarm" || rawAct === "Spawn agent" || (tool?.icon === "person_add" && rawAct === "Start")) {
    const who = formatMemberRef(detail.split(",")[0] || "");
    if (tool?.icon === "person_remove" || rawAct === "Stop") {
      return who && who.length <= 24 ? L(`Stopping ${who}`, `停止 ${who}`) : L("Stopping agent", "停止代理");
    }
    if (rawAct === "Check the swarm") return L("Checking agents", "查看代理");
    return who && who.length <= 24 ? L(`Starting ${who}`, `启动 ${who}`) : L("Starting agent", "启动代理");
  }

  // Shell & command execution
  if (
    !isParsedNonShellExec && (
      name === "run_command" || name === "Bash" || name === "BashOutput" || name === "KillShell" || name === "KillBash" ||
      name === "exec" || name === "exec_command" || name === "shell_command" || name === "shell" || name === "container_exec" ||
      name === "write_stdin" || name === "wait" || name === "sleep" || name === "Monitor" ||
      rawAct === "Run a command" || /^Run on\s+/.test(rawAct) ||
      rawAct === "Wait for command" || rawAct === "Check command output" || rawAct === "Send input" ||
      rawAct === "Watch a command"
    )
  ) {
    return classifyCommand(detail, command, lang);
  }

  // Subagents
  if (
    name === "invoke_subagent" || name === "manage_subagents" ||
    name === "Agent" || name === "Task" ||
    name === "spawn_agent" || name === "spawnAgent" || name === "agent" ||
    name === "wait_agent" || name === "list_agents" || name === "close_agent" || name === "interrupt_agent" ||
    /\bsubagents?\b/i.test(rawAct)
  ) {
    return L("Running subagent", "运行子代理");
  }

  // Steps, planning, questions, tasks, schedules
  if (name === "update_steps" || name === "update_plan" || rawAct === "Update steps") {
    return L("Updating steps", "更新步骤");
  }
  if (
    name === "enter_plan_mode" || name === "exit_plan_mode" ||
    name === "EnterPlanMode" || name === "ExitPlanMode" ||
    rawAct === "Switch to planning" || rawAct === "Propose a plan"
  ) {
    return L("Planning", "规划方案");
  }
  if (
    name === "ask_question" || name === "request_user_input" || name === "request_user_input_async" ||
    rawAct === "Ask"
  ) {
    return L("Asking question", "提出问题");
  }
  if (name === "manage_task" || name === "TaskStop" || name === "TaskOutput" || /background task/i.test(rawAct)) {
    return L("Checking tasks", "查看任务");
  }
  if (name === "schedule" || name === "ScheduleWakeup" || name === "CronCreate" || /^(?:Schedule|Wake up)\b/i.test(rawAct)) {
    return L("Scheduling task", "设置定时");
  }
  if (name === "Skill" || rawAct === "Use a skill") {
    const skill = unquote(detail);
    return skill && !/\s/.test(skill) && skill.length <= 24 ? L(`Using ${skill}`, `使用 ${skill}`) : L("Using skill", "使用技能");
  }
  if (name === "ToolSearch" || name === "tool_search" || name === "search_tool_bm25" || rawAct === "Search tools" || rawAct === "Load tools") {
    return L("Loading tools", "加载工具");
  }

  // Fallback for generic Read
  if (rawAct === "Read") {
    const file = cleanFilename(detail);
    return file ? L(`Reading ${file}`, `读取 ${file}`) : L("Reading file", "读取文件");
  }

  // MCP / plugin tools
  return mcpActPhrase(rawAct, detail, command, tool, lang);
}
