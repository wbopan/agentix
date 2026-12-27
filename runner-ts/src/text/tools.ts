// How a tool step reads in one row: an icon, a short action and the one detail that tells you what the step is about.
//
//     [icon] Read chat  Team chat, last 40 messages
//     [icon] Run on build-mac  xcrun altool --list-builds
//
// `row()` returns {icon, act: [act, act], detail}. `act` is a verb phrase of two or three words in the plain
// (imperative) form, the same while the step runs and once it has finished: the row's shimmer and time say which. The
// pair keeps the shape older app builds read. `detail` is the key argument (a file, a query, a contact, a machine, a
// command, a date range), possibly empty. MCP tools carry their plugin's own icon as "plugin:<plugin dir>" (the app
// ships those PNGs); built-in tools carry a Material Symbol name.
//
// Every built-in agy, Claude Code and Codex tool has an entry. Plugin tools get theirs from the deployment overlay
// (`overlay.toolRows`); anything else falls back to a verb found in its name.
//
// Port of runner/tools.py: same rows for the same inputs. Python's `str()`, truthiness and code-point lengths are kept
// where they reach the row (see pyStr, truthy, cpLen).

import { eagerMcp } from "../engines/agy-mcp";
import { overlay } from "../overlay";
import { VERBS, base, clip, cronWords, isVerb, num, quote, span as secondsSpan, squash, tag } from "./phrases";
import {
  A,
  ACT_MAX,
  at,
  cap,
  cmd,
  count,
  countOf,
  cpHead,
  cpLen,
  dateSpan,
  day,
  DETAIL_MAX,
  fname,
  hasOwn,
  host,
  isDict,
  J,
  last,
  member,
  nothing,
  or,
  pyIter,
  pyStr,
  q,
  rowHelpers,
  s,
  same,
  splitMax,
  str0,
  truthy,
  type Act,
  type Args,
  type Hit,
  type Row,
  type RowHelpers,
} from "./tools-helpers";

export {
  A,
  ACT_MAX,
  at,
  cap,
  cmd,
  count,
  cpLen,
  dateSpan,
  day,
  DETAIL_MAX,
  fname,
  host,
  J,
  last,
  member,
  or,
  pyStr,
  q,
  rowHelpers,
  s,
  same,
  truthy,
  type Act,
  type Row,
  type RowHelpers,
};

// ---- MCP tools ----------------------------------------------------------------------------------------------------
// Rows for plugin tools come from the deployment overlay: `toolRows` maps a tool to f(args, helpers) -> [act, detail];
// `rowsFromOutput` names what the arguments only number, from the result; `argsFromOutput` rewrites the arguments from
// the result before the row is made (a chat id becomes the chat's name); `plugins` are the plugin directories whose
// icons the app ships. A tool in none of them falls back to `guess`.

/** Numbers and hashes (a doc id, a chat gid, an exec id) say nothing on a row. */
const bareId = (v: unknown) => /^(?:[0-9a-fx]{8,}|\p{Nd}{6,})$/u.test(str0(v).trim());

/** ServerName "acme-search_search" -> "search" (the plugin directory); "" when not ours. */
export function pluginOf(server: unknown): string {
  const key = str0(server).split("_").at(-1)!.toLowerCase(); // Claude Code's "plugin_acme-search_search" too
  return (overlay.plugins ?? []).includes(key) ? key : "";
}

/** A tool not in any table: the verb in its name first ("things_find_tasks" -> "Find tasks"). */
export function guess(tool: unknown, server: unknown = ""): Act {
  let words = pyStr(tool).toLowerCase().split("_").filter(Boolean);
  const prefix = str0(server).toLowerCase().split("_").at(-1)!.split("-").at(-1)!;
  if (words.length > 1 && (words[0] === prefix || words[0] === "mcp")) words = words.slice(1);
  if (words.length && words.at(-1) === "status") return A("check", words.slice(0, -1).join(" ") || "status");
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (VERBS.has(w) || w === "exec") {
      const rest = [...words.slice(0, i), ...words.slice(i + 1)].join(" ");
      if (w === "get") return A("fetch", rest);
      return A(w === "exec" ? "run" : w, rest);
    }
  }
  return A("call", pyStr(tool));
}

function firstScalar(a: unknown): string {
  if (!isDict(a)) return "";
  for (const k of ["query", "q", "keyword", "name", "title", "path", "url", "id"]) {
    const v = a[k];
    // Python's isinstance(v, (str, int)): bool is an int there.
    const scalar = typeof v === "string" || typeof v === "boolean" || (typeof v === "number" && Number.isInteger(v));
    if (scalar && pyStr(v).trim() && !(k === "id" && bareId(v))) {
      return ["query", "q", "keyword", "title"].includes(k) ? q(v) : s(v, 40);
    }
  }
  return "";
}

function postTarget(a: Args, body = "", fallback = "board"): string {
  const toList = Array.isArray(a.to) ? a.to.map((x) => member(x)).filter(Boolean) : [];
  if (toList.length) return toList.length > 1 ? `${toList[0]} +${toList.length - 1}` : toList[0];
  if (truthy(a.channel)) return "#" + s(a.channel, 24).replace(/^#+/, "");
  const to = body ? AGENT_REF.exec(body) : null;
  return to ? to[1] : fallback;
}

// Agentix MCP tool rows (scoped to the `agentix` server so generic names never collide).
const AGENTIX_MCP: Record<string, (a: Args) => [Act, string]> = {
  post: (a) => [A("post", "to " + postTarget(a, "", "board")), q(a.title, 50)],
  cancel_scheduled: (a) => [A("cancel", "scheduled post"), s(a.replace_key, 50)],
  read: (a) => [A("read", "board"), s(a.channel, 30)],
  spawn: (a) => [A("spawn", "agent"), J(s(or(a.name, a.id), 24), q(or(a.brief_title, a.title), 40))],
  agents: (a) => [A("list", "agents"), s(a.channel, 24)],
  subscribe: (a) => [truthy(a.channel) ? A("subscribe", "to #" + s(a.channel, 24)) : A("subscribe"), ""],
  update: (a) => [A("update", "agent"), s(a.agent, 24)],
  settings: (a) => [A("check", "settings"), s(a.key, 30)],
  configs: (a) => [A("check", "configs"), s(a.name, 24)],
  read_conversation: (a) => [A("read", "conversation"), s(a.agent, 24)],
};

export function mcpRow(server: unknown, tool: unknown, args: unknown, out: unknown = ""): Hit {
  let a: Args = isDict(args) ? args : {};
  const name = pyStr(tool);
  const srv = str0(server).toLowerCase();
  if (srv === "agentix" || srv.endsWith("_agentix") || srv.endsWith("-agentix")) {
    if (hasOwn(AGENTIX_MCP, name)) {
      try {
        const [act, detail] = AGENTIX_MCP[name](a);
        return ["extension", act, detail];
      } catch { /* fall through to the generic row */ }
    }
  }
  const plugin = pluginOf(server);
  const icon = plugin ? "plugin:" + plugin : "extension";
  const rewrite = hasOwn(overlay.argsFromOutput, name) ? overlay.argsFromOutput![name] : null;
  if (rewrite && truthy(out)) a = (or(rewrite(a, pyStr(out)), a) as Args);
  if (hasOwn(overlay.toolRows, name)) {
    try {
      let [rawAct, detail] = overlay.toolRows![name](a, rowHelpers);
      const act: Act = typeof rawAct === "string" ? [rawAct, rawAct] : rawAct;
      const more = hasOwn(overlay.rowsFromOutput, name) ? overlay.rowsFromOutput![name] : null;
      if (more && !truthy(detail) && truthy(out)) detail = more(pyStr(out));
      return [icon, act, detail];
    } catch { /* fall through to the generic row */ }
  }
  let detail = firstScalar(a);
  if (bareId(detail)) detail = "";
  if (!plugin && truthy(server)) detail = J(detail, "on " + pyStr(server).split("_").at(-1));
  return [icon, guess(name, server), detail];
}

// ---- built-in agy tools -------------------------------------------------------------------------------------------

/** A model-written summary ("check skills and CLI tools"): its first word is the action, the rest the detail, as
 *  written ("Check" + "skills and CLI tools"). */
function summaryAct(summary: unknown, verb = "run", obj = "a command"): [Act, string] {
  const t = squash(str0(summary));
  if (!t) return [A(verb, obj), ""];
  const sp = t.indexOf(" ");
  const head = sp < 0 ? t : t.slice(0, sp);
  const rest = sp < 0 ? "" : t.slice(sp + 1);
  const plain = base(head);
  if (!plain) return [A(verb), t];
  return [same(cap(plain)), rest];
}

function readRow(a: Args, summary: string): [Act, string] {
  const path = str0(a.Path);
  if (/\.system_generated\/steps\/\p{Nd}+\/output\.txt(?=\n?$)/u.test(path)) return [A("read", "saved output"), ""];
  if (/\.system_generated\/logs\/transcript/.test(path)) return [A("read", "subagent transcript"), ""];
  const m = /\/antigravity-cli\/mcp\/[^/]*?([a-z]+)\/([\p{L}\p{N}_-]+)\.json(?=\n?$)/u.exec(path);
  if (m) return [A("read", "tool docs"), `${m[1]}/${m[2]}`];
  const name = path ? fname(path) : summary || "a file";
  const start = num(a.StartLine), end = num(a.EndLine);
  if (start && end && start <= 1) return [A("read"), `${name}, first ${end} lines`];
  if (start && end) return [A("read"), `${name}, lines ${start}–${end}`];
  if (start && start > 1) return [A("read"), `${name}, from line ${start}`];
  return [A("read"), name];
}

const AGENT_REF = /^\s*(@[\p{L}\p{N}_.#-]+)/u;
const AGENT_REFS = /^\s*(?:@[\p{L}\p{N}_.#-]+[ \t]*)+/u;

function stepsDetail(list: unknown, doneStatus: string, titleKey: string): string {
  const steps = Array.isArray(list) ? list.filter(isDict) : [];
  const done = steps.filter((x) => x.status === doneStatus).length;
  const cur = steps.find((x) => x.status === "in_progress");
  const now = cur ? str0(cur[titleKey]) : "";
  return J(steps.length ? `${done} of ${steps.length} done` : "", now ? q(now, 60) : "");
}

function firstQuestion(a: Args): unknown {
  const qs = Array.isArray(a.questions) ? a.questions : [];
  return qs.length && isDict(qs[0]) ? qs[0].question : a.question;
}

/** [icon, act, detail] for agy's own tools; null when `tool` is not one. */
export function builtinRow(tool: string, verb: string, summary: unknown, a: Args, post: unknown, output: unknown = ""): Hit | null {
  const t = squash(str0(summary));
  const out = str0(output);
  switch (tool) {
    case "run_command": {
      const [act, detail] = summaryAct(or(t, a.toolSummary));
      return ["terminal", act, detail];
    }
    case "read_file": {
      const [act, detail] = readRow(a, t);
      return ["description", act, detail];
    }
    case "edit_file":
      return ["edit", A("edit"), fname(a.Path) || t];
    case "write_file": {
      const f = fname(a.Path) || t;
      if (truthy(a.Append)) return ["edit", A("append to"), f];
      if (verb === "Edited" || truthy(a.Overwrite)) return ["edit", A("rewrite"), f];
      return ["note_add", A("create"), f];
    }
    case "search_web":
      return ["travel_explore", A("search", or(a.domain, "the web")), q(or(a.query, a.Query, t))];
    case "search_marketplace":
      return ["storefront", A("search", "the marketplace"), J(...pyIter(or(a.queries, [])).filter(truthy).map((x) => q(x, 30)).slice(0, 3))];
    case "read_url":
      return ["globe", A("read"), host(or(a.Url, a.url, t))];
    case "execute_url":
      return ["globe", A("open"), host(or(a.Url, a.url, t))];
    case "webview_browser": {
      const [act, detail] = summaryAct(or(a.intention, ""), "use", "the browser");
      return ["web", act, detail];
    }
    case "read_board":
      return ["forum", A("read", "the board"), /No posts after #/.test(out) ? "no new posts" : ""];
    case "post_message": {
      const body = str0(or(post, a.text, a.message, a.body, ""));
      const where = postTarget(a, body, "the board");
      const text = body.replace(AGENT_REFS, "");
      return ["send", A("post to", where), clip(squash(str0(a.title)) || text, DETAIL_MAX)];
    }
    case "user_message":
      return ["chat", A("message", "user"), clip(str0(a.text), DETAIL_MAX)];
    case "update_message":
      return ["edit", A("update", "message"), s(or(a.message_id, ""), 40)];
    case "no_reply_needed":
      return ["notifications_off", A("stay silent"), clip(str0(or(a.note, a.reason, "")), DETAIL_MAX)];
    case "send_message": {
      const inner = /\(([^)]+)\)\s*$/.exec(t); // "Swarm Worker (hard-env-15)": the name is in the brackets
      let who = inner ? member(inner[1]) : t || "an agent";
      if (who === "Parent Agent") who = "the parent agent";
      return ["send", A("message", who), clip(str0(or(a.Message, a.message, a.text, "")), DETAIL_MAX)];
    }
    case "swarm": {
      const acts = ["add", "kill", "status", "title", "model"];
      const action = or(a.action, acts.includes(t) ? t : "");
      const who = member(or(a.name, acts.includes(t) ? "" : t.replace(/^worker\s+/, "")));
      if (action === "add") return ["person_add", A("start"), truthy(a.title) ? J(who, q(a.title)) : who];
      if (action === "kill") return ["person_remove", A("stop"), who];
      if (action === "status") return ["hive", A("check", "the swarm"), ""];
      if (action === "title") return ["hive", A("rename", "the swarm"), q(a.title)];
      if (action === "model") {
        const model = t.includes(" to ")
          ? splitMax(t, " to ", 1).at(-1)!.replace(/\s*\([\p{L}\p{N}_.-]+\)$/u, "")
          : s(a.model);
        return ["hive", A("switch", who), model ? "to " + model : ""];
      }
      return ["hive", A("update", "the swarm"), who];
    }
    case "read_conversation":
      return ["forum", A("read", "conversation"), member(a.agent)];
    case "invoke_subagent":
      return ["robot_2", A("run", "subagent"), q(or(a.Role, a.TypeName))];
    case "manage_subagents": {
      const action = str0(a.Action).toLowerCase();
      if (action === "kill" || pyStr(verb).toLowerCase().startsWith("kill")) {
        const roles = /Killed roles?: ([^\n]+)/.exec(out);
        const names = roles ? roles[1].split(",").map((x) => x.trim().replace(/^[^\n]*\(([^)]+)\)$/, "$1")) : [];
        const ids: unknown[] = Array.isArray(a.ConversationIds) ? a.ConversationIds : [];
        const n = (names.length ? names : ids).length;
        return ["robot_2", A("stop", n <= 1 ? "subagent" : "subagents"), J(...names) || count(ids, "subagent")];
      }
      const n = /^You have (\p{Nd}+) active/u.exec(out) ?? /^(\p{Nd}+) subagents?/u.exec(t);
      return ["robot_2", A("list", "subagents"), n ? `${n[1]} active` : ""];
    }
    case "manage_task": {
      const action = str0(a.Action).toLowerCase();
      if (action === "list") {
        const n = t ? num(t.split(" ")[0]) : null;
        if (n === 0) return ["task_alt", A("list", "background tasks"), "none"];
        return ["task_alt", A("list", "background tasks"), n ? `${n} running` : ""];
      }
      if (action === "kill") return ["task_alt", A("stop", "background task"), q(t)];
      return ["task_alt", A("check", "background task"), q(t)];
    }
    case "schedule": {
      const label = tag(a.Prompt);
      if (truthy(a.CronExpression)) return ["alarm", A("schedule", "a repeat"), J(q(label), cronWords(pyStr(a.CronExpression)))];
      return ["alarm", A("wake up in"), J(secondsSpan(a.DurationSeconds), q(label))];
    }
    case "update_steps":
      return ["checklist", A("update", "steps"), stepsDetail(a.steps, "done", "title")];
    case "enter_plan_mode":
      return ["map", A("switch", "to planning"), ""];
    case "exit_plan_mode":
      return ["map", A("propose", "a plan"), ""];
    case "ask_question":
      return ["help", A("ask"), q(firstQuestion(a), 60)];
    case "list_resources":
      return ["extension", A("list", "resources"), str0(a.ServerName).split("_").at(-1)!];
    case "list_plugin_accounts":
      return ["extension", A("list", "plugin accounts"), ""];
  }
  return null;
}

// ---- Claude Code's own tools --------------------------------------------------------------------------------------

function claudeRead(a: Args): [Act, string] {
  const name = fname(a.file_path) || "a file";
  const off = num(a.offset), lim = num(a.limit);
  if (off && lim) return [A("read"), `${name}, lines ${off}–${off + lim - 1}`];
  if (lim) return [A("read"), `${name}, first ${lim} lines`];
  return [A("read"), name];
}

/** [icon, act, detail] for Claude Code's built-in tools; null when `tool` is not one. */
export function claudeRow(tool: string, a: Args): Hit | null {
  switch (tool) {
    case "Bash": {
      const desc = squash(str0(a.description));
      if (desc) {
        const [act, detail] = summaryAct(desc);
        return ["terminal", act, detail || cmd(a.command)];
      }
      return ["terminal", A("run", "a command"), cmd(a.command)];
    }
    case "BashOutput":
      return ["terminal", A("check", "a background command"), ""];
    case "KillShell":
    case "KillBash":
      return ["terminal", A("stop", "a background command"), ""];
    case "Read": {
      const [act, detail] = claudeRead(a);
      return ["description", act, detail];
    }
    case "Edit":
    case "MultiEdit":
    case "NotebookEdit":
      return ["edit", A("edit"), fname(or(a.file_path, a.notebook_path))];
    case "Write":
      return ["note_add", A("write"), fname(a.file_path)];
    case "Grep":
      return ["search", A("search", "code"), J(q(a.pattern), fname(a.path))];
    case "Glob":
      return ["search", A("find", "files"), J(q(a.pattern), fname(a.path))];
    case "WebSearch":
      return ["travel_explore", A("search", "the web"), q(a.query)];
    case "WebFetch":
      return ["globe", A("read"), host(a.url)];
    case "Agent":
    case "Task":
      return ["robot_2", A("run", "subagent"), q(or(a.description, a.subagent_type))];
    case "Skill":
      return ["extension", A("use", "a skill"), s(or(a.skill, a.command), 40)];
    case "ToolSearch": {
      const query = str0(a.query);
      if (query.startsWith("select:")) {
        const parts = query.slice(7).split(",");
        const names = parts.filter((x) => x.trim()).map((x) => x.split("__").at(-1)!);
        const servers = new Set(parts.filter((x) => countOf(x, "__") >= 2).map((x) => x.split("__")[1].split("_").at(-1)!));
        const prefix = servers.size === 1 ? [...servers][0] + ": " : "";
        return ["extension", A("load", "tools"), prefix + names.slice(0, 4).join(", ")];
      }
      return ["extension", A("search", "tools"), q(query)];
    }
    case "TaskStop":
      return ["task_alt", A("stop", "background task"), ""];
    case "TaskOutput":
      return ["task_alt", A("check", "background task"), ""];
    case "ExitPlanMode":
      return ["map", A("propose", "a plan"), ""];
    case "EnterPlanMode":
      return ["map", A("switch", "to planning"), ""];
    case "ScheduleWakeup":
    case "CronCreate":
      return ["alarm", A("schedule", "a wakeup"), ""];
    case "Monitor":
      return ["hourglass_empty", A("watch", "a command"), ""];
  }
  return null;
}

// ---- Codex JS code mode -------------------------------------------------------------------------------------------
// Codex runs tools from a JS `exec` snippet (`await tools.exec_command({cmd: "..."})`). These scan it lexically,
// outside strings and comments, without evaluating anything.

const JS_IDENT = /[A-Za-z_$][A-Za-z0-9_$]*/y;
const JS_NUM = /-?[0-9]+(?:\.[0-9]+)?/y;
const JS_ALL_TOOLS_QUERY =
  /ALL_TOOLS(?![\p{L}\p{N}_])[^\n;]{0,160}?(?:includes|startsWith|===|==)\s*\(?\s*["'`]([^"'`]{1,48})["'`]|ALL_TOOLS(?![\p{L}\p{N}_])[^\n;]{0,160}?\/([^/\n]{1,48})\/[a-z]*\.test/u;
const JS_STR_VALUE_CAP = 512;
const JS_LITERAL_VALUE_CAP = 1 << 20;
const QUOTES = "\"'`";

/** The sticky match of `re` at `i`, as [text, end], or null. */
function matchAt(re: RegExp, raw: string, i: number): [string, number] | null {
  re.lastIndex = i;
  const m = re.exec(raw);
  return m ? [m[0], re.lastIndex] : null;
}

// Decode the source of a JS literal once, before Markdown and bubble splitting.
// A doubled backslash consumes both characters, so literal "\\n" stays intact.
const JS_ESCAPES: Record<string, string> = {
  n: "\n", r: "\r", t: "\t", b: "\b", f: "\f", v: "\v", "0": "\0",
  "\n": "", "\r": "", "\r\n": "", "\u2028": "", "\u2029": "",
};

function decodeJsString(body: string): string {
  return body.replace(/\\(\r\n|x[\da-fA-F]{2}|u(?:[\da-fA-F]{4}|\{[\da-fA-F]+\})|[\s\S])/g, (raw, escape: string) => {
    // Incomplete hex/Unicode escapes can occur at the preview cap or in a partial call.
    if (escape === "x" || escape === "u" || /[1-9]/.test(escape[0])) return raw;
    if (escape.length === 1 || escape === "\r\n") return JS_ESCAPES[escape] ?? escape;
    const hex = escape[1] === "{" ? escape.slice(2, -1) : escape.slice(1);
    const value = Number.parseInt(hex, 16);
    return value <= 0x10ffff ? String.fromCodePoint(value) : raw;
  });
}

function jsSkipWsAndComments(raw: string, i: number): number {
  const n = raw.length;
  while (i < n) {
    const ch = raw[i];
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") i++;
    else if (ch === "/" && raw[i + 1] === "/") {
      const nl = raw.indexOf("\n", i + 2);
      i = nl < 0 ? n : nl + 1;
    } else if (ch === "/" && raw[i + 1] === "*") {
      const end = raw.indexOf("*/", i + 2);
      i = end < 0 ? n : end + 2;
    } else break;
  }
  return i;
}

/** Scan to the closing quote even for capped previews. Only unescaped template
 *  interpolations make a string dynamic. Never evaluate the expression. */
function jsReadString(raw: string, i: number, maxChars: number): [value: string, next: number, dynamic: boolean] {
  const quote = raw[i];
  let dynamic = false;
  let j = i + 1;
  for (; j < raw.length; j++) {
    if (raw[j] === "\\") j++;
    else if (raw[j] === quote) break;
    else if (quote === "`" && raw[j] === "$" && raw[j + 1] === "{") dynamic = true;
  }
  const next = Math.min(j + 1, raw.length);
  if (maxChars <= 0) return ["", next, dynamic];
  const body = raw.slice(i + 1, j);
  const prefix = body.length > maxChars ? cpHead(body, maxChars) : body;
  return [decodeJsString(prefix), next, dynamic];
}

/** Skip a balanced {...}, [...] or (...) starting at raw[i], respecting strings and comments. */
function jsSkipBalanced(raw: string, i: number, open: string, close: string): number {
  const n = raw.length;
  let depth = 0;
  while (i < n) {
    i = jsSkipWsAndComments(raw, i);
    if (i >= n) return n;
    const ch = raw[i];
    if (QUOTES.includes(ch)) [, i] = jsReadString(raw, i, 0);
    else if (ch === open) {
      depth++;
      i++;
    } else if (ch === close) {
      depth--;
      i++;
      if (depth <= 0) return i;
    } else i++;
  }
  return n;
}

const setOwn = (o: Args, k: string, v: unknown) =>
  Object.defineProperty(o, k, { value: v, enumerable: true, writable: true, configurable: true });

/** The top-level scalar fields of the JS object literal at `start` (after the call's `(`), without failing on long
 *  string values or reading into string contents. Nested objects and arrays are skipped. */
function parseJsObjectTop(raw: string, start: number, textCap = JS_STR_VALUE_CAP): Args {
  const n = raw.length;
  let i = jsSkipWsAndComments(raw, start);
  if (i >= n || raw[i] !== "{") return {};
  i++;
  const parsed: Args = {};
  while (i < n) {
    i = jsSkipWsAndComments(raw, i);
    if (i >= n || raw[i] === "}") break;
    if (raw[i] === ",") {
      i++;
      continue;
    }
    let key: string;
    if (QUOTES.includes(raw[i])) [key, i] = jsReadString(raw, i, 128);
    else {
      const km = matchAt(JS_IDENT, raw, i);
      if (!km) {
        i++;
        continue;
      }
      [key, i] = km;
    }
    i = jsSkipWsAndComments(raw, i);
    if (i >= n || raw[i] !== ":") {
      // Shorthand property or an unexpected token: go on at the next comma or closing brace.
      while (i < n && raw[i] !== "," && raw[i] !== "}") {
        if (QUOTES.includes(raw[i])) [, i] = jsReadString(raw, i, 0);
        else i++;
      }
      continue;
    }
    i = jsSkipWsAndComments(raw, i + 1);
    if (i >= n) break;
    const ch = raw[i];
    if (QUOTES.includes(ch)) {
      let val: string;
      [val, i] = jsReadString(raw, i, key === "text" ? textCap : JS_STR_VALUE_CAP);
      if (!hasOwn(parsed, key)) setOwn(parsed, key, val);
    } else if (ch === "{") i = jsSkipBalanced(raw, i, "{", "}");
    else if (ch === "[") i = jsSkipBalanced(raw, i, "[", "]");
    else {
      const vm = matchAt(JS_IDENT, raw, i);
      const nm = vm ? null : matchAt(JS_NUM, raw, i);
      if (vm) {
        if ((vm[0] === "true" || vm[0] === "false") && !hasOwn(parsed, key)) setOwn(parsed, key, vm[0] === "true");
        i = vm[1];
      } else if (nm) {
        if (!hasOwn(parsed, key)) setOwn(parsed, key, Number(nm[0]));
        i = nm[1];
      }
      // Consume the rest of a compound expression up to the top-level comma or `}`.
      while (i < n) {
        i = jsSkipWsAndComments(raw, i);
        if (i >= n || raw[i] === "," || raw[i] === "}") break;
        const c2 = raw[i];
        if (QUOTES.includes(c2)) [, i] = jsReadString(raw, i, 0);
        else if (c2 === "{") i = jsSkipBalanced(raw, i, "{", "}");
        else if (c2 === "[") i = jsSkipBalanced(raw, i, "[", "]");
        else if (c2 === "(") i = jsSkipBalanced(raw, i, "(", ")");
        else i++;
      }
    }
  }
  return parsed;
}

/** Scan a Codex JS `exec` snippet outside strings and comments: [the `tools.<name>(` calls as [name, index after the
 *  paren], whether it mentions ALL_TOOLS]. */
function scanCodexExecJs(raw: string): [[string, number][], boolean] {
  const n = raw.length;
  const calls: [string, number][] = [];
  let hasAllTools = false;
  let i = 0;
  while (i < n) {
    const ch = raw[i];
    if (QUOTES.includes(ch)) {
      [, i] = jsReadString(raw, i, 0);
      continue;
    }
    if (ch === "/" && raw[i + 1] === "/") {
      const nl = raw.indexOf("\n", i + 2);
      i = nl < 0 ? n : nl + 1;
      continue;
    }
    if (ch === "/" && raw[i + 1] === "*") {
      const end = raw.indexOf("*/", i + 2);
      i = end < 0 ? n : end + 2;
      continue;
    }
    // Python tests isalpha() first, but only ASCII letters can start an identifier match: any other letter is
    // skipped one position either way.
    const m = matchAt(JS_IDENT, raw, i);
    if (m) {
      const [ident, end] = m;
      i = end;
      if (ident === "ALL_TOOLS") {
        hasAllTools = true;
        continue;
      }
      if (ident === "tools") {
        let j = jsSkipWsAndComments(raw, i);
        if (j < n && raw[j] === ".") {
          j = jsSkipWsAndComments(raw, j + 1);
          const tm = matchAt(JS_IDENT, raw, j);
          if (tm) {
            const k = jsSkipWsAndComments(raw, tm[1]);
            if (k < n && raw[k] === "(") {
              calls.push([tm[0], k + 1]);
              i = k + 1;
            }
          }
        }
      }
      continue;
    }
    i++;
  }
  return [calls, hasAllTools];
}

const isMcpName = (t: string) => t.startsWith("mcp__") && countOf(t, "__") >= 2;

/** Real (not in a string or comment) `tools.mcp__<server>__<tool>(...)` calls in a Codex JS `exec` snippet. */
function extractCodexExecMcp(raw: string): [string, string, Args][] {
  const out: [string, string, Args][] = [];
  for (const [tname, argPos] of scanCodexExecJs(raw)[0]) {
    if (isMcpName(tname)) {
      const [, server, tool] = splitMax(tname, "__", 2);
      const lit = jsLiteral(raw, jsSkipWsAndComments(raw, argPos));
      out.push([server, tool, isDict(lit) ? lit : parseJsObjectTop(raw, argPos)]);
    }
  }
  return out;
}

/** The JS object or array literal at raw[i] as a value (unquoted keys, any quotes, trailing commas), or null when it
 *  holds anything else (a variable, a call, a template with `${}`). */
function jsLiteral(raw: string, i: number): unknown {
  const n = raw.length;
  const out: string[] = [];
  let depth = 0;
  while (i < n) {
    i = jsSkipWsAndComments(raw, i);
    if (i >= n) return null;
    const ch = raw[i];
    if (ch === "{" || ch === "[") {
      depth++;
      out.push(ch);
      i++;
    } else if (ch === "}" || ch === "]") {
      if (out.length && out.at(-1) === ",") out.pop();
      depth--;
      out.push(ch);
      i++;
      if (depth === 0) break;
    } else if (ch === "," || ch === ":") {
      out.push(ch);
      i++;
    } else if (QUOTES.includes(ch)) {
      const [v, next, dynamic] = jsReadString(raw, i, JS_LITERAL_VALUE_CAP);
      if (dynamic) return null;
      i = next;
      out.push(JSON.stringify(v));
    } else {
      const m = matchAt(JS_IDENT, raw, i) ?? matchAt(JS_NUM, raw, i);
      if (!m || depth === 0) return null;
      const [tok, end] = m;
      i = end;
      const k = jsSkipWsAndComments(raw, i);
      if (k < n && raw[k] === ":") out.push(JSON.stringify(tok));
      else if (tok === "true" || tok === "false" || tok === "null" || "-0123456789".includes(tok[0])) out.push(tok);
      else return null;
    }
  }
  try {
    return JSON.parse(out.join(""));
  } catch {
    return null;
  }
}

const execSource = (a: Args) => str0(or(a.input, a.code, a.script, ""));

// Historical rollouts contain the JS source but no evaluated update_plan arguments.
// Recognize only literal titles and constant/indexed status expressions. Never run transcript JS.
function mappedPlan(raw: string, start: number): Args | null {
  if (raw[start] !== "{") return null;
  let keyAt = jsSkipWsAndComments(raw, start + 1);
  const explanation = /^(?:explanation|"explanation"|'explanation')\s*:\s*/.exec(raw.slice(keyAt));
  if (explanation) {
    const valueAt = keyAt + explanation[0].length;
    if (!QUOTES.includes(raw[valueAt])) return null;
    const [, next] = jsReadString(raw, valueAt, 0);
    const comma = jsSkipWsAndComments(raw, next);
    if (raw[comma] !== ",") return null;
    keyAt = jsSkipWsAndComments(raw, comma + 1);
  }
  const prefix = /^(?:plan|"plan"|'plan')\s*:\s*/.exec(raw.slice(keyAt));
  if (!prefix) return null;
  const at = keyAt + prefix[0].length;
  if (raw[at] !== "[") return null;
  const titles = jsLiteral(raw, at);
  if (!Array.isArray(titles) || !titles.every(t => typeof t === "string")) return null;
  const tail = raw.slice(jsSkipBalanced(raw, at, "[", "]"));
  const map = /^\s*\.\s*map\s*\(\s*(?:step|\(\s*step\s*(?:,\s*(\w+)\s*)?\))\s*=>\s*\(\s*\{\s*step\s*,\s*status\s*:([^}]+)\}\s*\)\s*\)\s*(?:\}|,\s*(?:\}|(?:explanation|"explanation"|'explanation')\s*:))/.exec(tail);
  if (!map) return null;
  const [, index, expr] = map;
  const status = expr.trim();
  let values: unknown[];
  if (status.startsWith("[") && index) {
    const end = jsSkipBalanced(status, 0, "[", "]");
    const list = jsLiteral(status, 0);
    if (!Array.isArray(list) || /^\s*\[\s*(\w+)\s*\]$/.exec(status.slice(end))?.[1] !== index) return null;
    values = list;
  } else {
    // Parse a bounded chain of index tests once, without evaluating arbitrary expressions.
    const branches: { matches: (i: number) => boolean; value: string }[] = [];
    let rest = status;
    while (index && branches.length < 8) {
      const branch = /^(\w+)\s*(?:(<|<=|===?)\s*(\d+)\s*)?\?\s*(["'])(pending|in_progress|completed)\4\s*:\s*/.exec(rest);
      if (!branch) break;
      if (branch[1] !== index) return null;
      const op = branch[2], n = Number(branch[3]);
      const matches = (i: number) => !op ? i !== 0 : op === "<" ? i < n : op === "<=" ? i <= n : i === n;
      branches.push({ matches, value: branch[5] });
      rest = rest.slice(branch[0].length);
    }
    const fallback = /^(["'])(pending|in_progress|completed)\1$/.exec(rest)?.[2];
    if (!fallback) return null;
    values = titles.map((_, i) => branches.find(b => b.matches(i))?.value ?? fallback);
  }
  if (titles.some((_, i) => typeof values[i] !== "string" || !["pending", "in_progress", "completed"].includes(values[i]))) return null;
  return { plan: titles.map((step, i) => ({ step, status: values[i] })) };
}

/** The arguments of the last `tools.update_plan({...})` in a Codex JS `exec` snippet, or null. */
export function extractCodexPlan(a: Args): Args | null {
  const raw = execSource(a);
  if (!raw.includes("update_plan")) return null;
  let found: Args | null = null;
  for (const [tname, argPos] of scanCodexExecJs(raw)[0]) {
    if (tname === "update_plan") {
      const start = jsSkipWsAndComments(raw, argPos);
      const obj = jsLiteral(raw, start) ?? mappedPlan(raw, start);
      if (isDict(obj) && Array.isArray(obj.plan)) found = obj;
    }
  }
  return found;
}

const CODEX_MSG_PRIORITY: Record<string, number> = { send_message: 3, no_reply_needed: 2, update_message: 1 };
export type CodexMessaging = [tool: "send_message" | "no_reply_needed" | "update_message", args: Args];

/** The Agentix explicit messaging call (`send_message`, `no_reply_needed`, `update_message`) in a Codex JS `exec`
 *  snippet (including Promise.all batches), the most user-facing one when there are several; null when none. */
export function extractCodexMessaging(a: Args): CodexMessaging | null {
  const raw = execSource(a);
  if (!raw || (!raw.includes("send_message") && !raw.includes("no_reply_needed") && !raw.includes("update_message"))) return null;
  let best: CodexMessaging | null = null;
  let bestPrio = 0;
  for (const [tname, argPos] of scanCodexExecJs(raw)[0]) {
    if (!isMcpName(tname)) continue;
    const [, server, mtool] = splitMax(tname, "__", 2);
    if (!server.includes("agentix") || !hasOwn(CODEX_MSG_PRIORITY, mtool)) continue;
    const lit = jsLiteral(raw, jsSkipWsAndComments(raw, argPos));
    // A dynamic field can force scalar fallback. Message text still needs the
    // literal budget because it supplies the chat bubbles, not a tool preview.
    const obj = isDict(lit) ? lit : parseJsObjectTop(raw, argPos, JS_LITERAL_VALUE_CAP);
    const prio = CODEX_MSG_PRIORITY[mtool];
    if (prio >= bestPrio) {
      best = [mtool as CodexMessaging[0], obj];
      bestPrio = prio;
    }
  }
  return best;
}

export type CodexExecKind = "exec" | "patch" | "stdin" | "mcp" | "tool_search";

const PY_LINE_BREAK = /\r\n|[\n\r\v\f\x1c\x1d\x1e\x85\u2028\u2029]/;

/** The inner shell command of a Codex `exec` call (JS code mode or the `cmd`/`command` keys) and what kind of call it
 *  is; for a snippet with no command, the first meaningful JS line. */
export function extractCodexExec(a: Args): [string, CodexExecKind] {
  let c = or(a.cmd, a.command);
  if (Array.isArray(c)) c = c.map(pyStr).join(" ");
  if (typeof c === "string" && c.trim()) return [c.trim(), "exec"];
  const raw = execSource(a).trim();
  if (!raw) return ["", "exec"];
  const [calls, hasAllTools] = scanCodexExecJs(raw);
  for (const [tname, argPos] of calls) {
    if (tname === "exec_command") {
      const obj = parseJsObjectTop(raw, argPos);
      const v = or(obj.cmd, obj.command);
      if (typeof v === "string" && v.trim()) return [v.trim(), "exec"];
    }
  }
  for (const [tname, argPos] of calls) {
    if (tname === "apply_patch") {
      const files = [...raw.slice(argPos).matchAll(/\*\*\* (?:Update|Add|Delete) File: ([^\n\\"'`]+)/g)].map((m) => m[1]);
      return [files.slice(0, 3).map((p) => fname(p.trim())).join(", "), "patch"];
    }
  }
  if (calls.some(([tname]) => tname === "write_stdin")) return ["", "stdin"];
  const mcp = calls.find(([tname]) => isMcpName(tname));
  if (mcp) {
    const [, srv, mtool] = splitMax(mcp[0], "__", 2);
    return [`${srv}.${mtool}`, "mcp"];
  }
  if (hasAllTools) {
    const qm = JS_ALL_TOOLS_QUERY.exec(raw);
    return [qm ? (qm[1] || qm[2] || "").trim() : "", "tool_search"];
  }
  const first = raw.split(PY_LINE_BREAK).map((ln) => ln.trim()).find((ln) => ln && !ln.startsWith("//"));
  return [first ?? raw, "exec"];
}

const PATCH_FILE = /(?<![^\n])\*\*\* (?:Update|Add|Delete) File: ([^\n]+)(?![^\n])/g;

/** [icon, act, detail] for Codex CLI's built-in tools; null when `tool` is not one. */
export function codexRow(tool: string, a: Args, out: unknown = ""): Hit | null {
  const b = tool.startsWith("collaboration.") || tool.startsWith("clock.") ? splitMax(tool, ".", 1)[1] : tool;
  switch (b) {
    case "exec":
    case "exec_command":
    case "shell_command":
    case "shell":
    case "container_exec": {
      const [extracted, kind] = extractCodexExec(a);
      if (kind === "patch") return ["edit", A("edit"), extracted];
      if (kind === "stdin") return ["terminal", A("send", "input"), ""];
      if (kind === "mcp") {
        const calls = extractCodexExecMcp(execSource(a));
        if (calls.length) {
          const [server, name, args] = calls[0];
          const [icon, act, detail] = mcpRow(server, name, args, out);
          return [icon, act, calls.length > 1 ? J(detail, `+${calls.length - 1}`) : detail];
        }
      }
      if (kind === "tool_search") return ["extension", A("search", "tools"), extracted ? q(extracted) : ""];
      return ["terminal", A("run", "a command"), cmd(extracted)];
    }
    case "wait":
      return ["hourglass_empty", A("wait", "for command"), q(or(a.session_id, a.id, ""))];
    case "write_stdin":
      return truthy(a.chars) ? ["terminal", A("send", "input"), q(a.chars, 40)] : ["terminal", A("check", "command output"), ""];
    case "sleep": {
      const secs = or(a.seconds, a.duration, a.ms);
      return ["timer", A("wait"), truthy(secs) ? `${pyStr(secs)}s` : ""];
    }
    case "apply_patch": {
      const patch = str0(or(a.patch, a.input, ""));
      const files = [...patch.matchAll(PATCH_FILE)].map((m) => m[1]);
      return ["edit", A("edit"), files.slice(0, 3).map((p) => fname(p.trim())).join(", ")];
    }
    case "update_plan":
      return ["checklist", A("update", "steps"), stepsDetail(a.plan, "completed", "step")];
    case "request_user_input":
    case "request_user_input_async":
      return ["help", A("ask"), q(firstQuestion(a), 60)];
    case "send_message_to_user_async":
      return ["chat_bubble", A("update", "status"), q(a.message, 80)];
    case "web_search":
    case "web_search_call":
      return ["travel_explore", A("search", "the web"), q(or(a.query, a.q))];
    case "view_image":
      return ["image", A("view", "an image"), fname(a.path)];
    case "spawn_agent":
    case "spawnAgent":
    case "agent": {
      const task = str0(a.task_name).trim().split("/").at(-1)!;
      let msg = str0(or(a.message, a.prompt, "")).trim();
      if (msg.startsWith("gAAAAA")) msg = "";
      return ["robot_2", A("run", "subagent"), q(or(task, a.role, a.description, msg))];
    }
    case "wait_agent":
      return ["robot_2", A("wait", "for subagent"), ""];
    case "list_agents":
      return ["robot_2", A("check", "subagents"), ""];
    case "close_agent":
    case "interrupt_agent":
      return ["robot_2", A("stop", "subagent"), ""];
    case "send_input":
    case "send_message":
    case "followup_task": {
      let msg = str0(or(a.message, a.prompt, "")).trim();
      if (msg.startsWith("gAAAAA")) msg = str0(or(a.task_name, a.target, "")).trim().split("/").at(-1)!;
      return ["send", A("message", "subagent"), q(msg, 60)];
    }
    case "tool_search":
    case "search_tool_bm25":
      return ["extension", A("search", "tools"), q(a.query)];
  }
  return null;
}

// ---- entry point --------------------------------------------------------------------------------------------------

/** read_board's detail: who wrote the newest post and its title, or how it starts when it has none
 *  ("@exp23: 10042 is at …"). */
export function boardDetail(posts: Args[] | null | undefined): string {
  if (!posts || !posts.length) return "";
  const p = posts[posts.length - 1];
  const more = posts.length > 1 ? ` and ${posts.length - 1} more` : "";
  const line = squash(str0(or(p.title, p.text, "")));
  return clip(`${member(p.agent)}${more}${line ? `: ${line}` : ""}`, DETAIL_MAX);
}

/** The row of a tool step: `name` is the tool, `verb`/`summary` what agy says about it, `post` the board text a post
 *  carries, `out` the tool's result. */
export function row(name: unknown, verb = "", summary: unknown = "", args: unknown = null, post: unknown = "", out: unknown = ""): Row {
  const a: Args = isDict(args) ? args : {};
  const tool = str0(name).split("/").at(-1)!;
  let icon: string, act: Act, detail: unknown;
  const got = tool === "call_mcp_tool" ? null : builtinRow(tool, verb, summary, a, post, out) ?? claudeRow(tool, a) ?? codexRow(tool, a, out);
  if (tool === "call_mcp_tool") {
    [icon, act, detail] = mcpRow(a.ServerName, pyStr(or(a.ToolName, summary, "tool")), a.Arguments, out);
    if (act[0] === "Call tool") act = A("call", "a tool");
  } else if (got) {
    [icon, act, detail] = got;
  } else if (isMcpName(tool)) { // Claude Code: mcp__<server>__<tool>
    const [, server, inner] = splitMax(tool, "__", 2);
    [icon, act, detail] = mcpRow(server, inner, a, out);
  } else if (tool.startsWith("mcp_")) {
    const direct = hasOwn(overlay.toolRows, tool.slice(4)) ? null : eagerMcp(tool);
    [icon, act, detail] = mcpRow(direct?.server ?? "", direct?.tool ?? tool.slice(4), a, out);
  } else if (hasOwn(overlay.toolRows, tool)) {
    [icon, act, detail] = mcpRow("", tool, a, out);
  } else {
    const t = squash(str0(summary));
    icon = "build";
    if (t && isVerb(t.split(" ")[0])) [act, detail] = summaryAct(t);
    else [act, detail] = [A("use"), tool];
  }
  return { icon, act: [clip(act[0], ACT_MAX), clip(act[1], ACT_MAX)], detail: clip(str0(detail), DETAIL_MAX) };
}

/** The row as one line ("Read chat Team chat, last 40 messages"): the tool item's `doing`/`done`, which older app
 *  builds still read. */
export function sentence(r: Row): string {
  const act = r.act[0];
  return r.detail ? `${act} ${r.detail}`.trim() : act;
}
