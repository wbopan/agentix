// The Agentix board as a transcript shows it. A board agent's conversation is an ordinary one here; its board tools
// and the posts it is woken with are drawn the way the app draws a swarm: a board card, a spawn card, messages from
// members. Also: who wrote a prompt the runner delivered (the authored ledger), and @id links.

import { PostWidget, RecordedRequestDecision } from "@agentix/protocol";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { readObject, writeJsonAtomic } from "../env/fsx";
import { log } from "../env/log";
import { STATE } from "../env/paths";
import * as messaging from "./messaging";
import { clipText } from "./text";

/** The board's directory as the runner knows it: agent name -> conversation id, and display labels. */
export interface BoardDirectory { names: Record<string, string>; labels: Record<string, string> }
export const directory: BoardDirectory = { names: {}, labels: {} };

// The board's tools as each engine names them: Claude Code's mcp__agentix__post (or through a plugin's server, or the
// claude.ai connector), and agy's mcp_agentix_80ae67c1_post.
export const AGENTIX_TOOL = /^(?:mcp__(?:plugin_[\w-]*_|claude_ai_)?agentix__|mcp_(?:[\w-]+[-_])?agentix_(?:agentix_?|[0-9a-f]{6,}_)?_?)(\w+)$/;
export const TOOL_USE_ERROR = /<tool_use_error>\s*(?:Error:\s*)?([\s\S]*?)\s*(?:<\/tool_use_error>|$)/;
// Standing instructions a hook injects (every MCP server's; before 2026-12-01 also the board's). Never shown.
const INSTRUCTIONS_TAGS = ["<mcp-instructions>", "<agentix-instructions>"];
const INSTRUCTIONS = /\s*<(mcp|agentix)-instructions>[\s\S]*?<\/\1-instructions>\s*/g;
/** How the hub begins the input a board agent is woken with. */
export const AGENTIX_WAKE = "New posts for you on the board";
/** The runner's own notices to an agent begin with this. */
export const RUNNER_NOTE = "[agentix] ";

// Who wrote a prompt -------------------------------------------------------------------------------------------------
// Whatever reaches a conversation is a user turn to its engine, whoever sent it. The runner writes down every prompt it
// delivers for someone else (a board wake, its own notices), by conversation, so the transcript shows them as such.

const AUTHORED_KEEP = 400;
let authored: Record<string, Record<string, string>> | null = null;
let authoredPath = join(STATE, "authored.json");
export function setAuthoredPath(p: string) { authoredPath = p; authored = null; }

export const promptKey = (text: string) => createHash("sha1").update(String(text || "").split(/\s+/).filter(Boolean).join(" ")).digest("hex").slice(0, 20);

function authoredMap() {
  if (!authored) {
    const raw = readObject(authoredPath);
    authored = Object.fromEntries(
      Object.entries(raw).filter(([, v]) => v && typeof v === "object" && !Array.isArray(v)),
    ) as Record<string, Record<string, string>>;
  }
  return authored!;
}

/** `by` sent `text` to conversation `sid`: "board" (the hub waking a board agent) or "runner" (its own notices). */
export function rememberAuthor(sid: string, text: string, by: string | null | undefined): void {
  if (!sid || !by || !text) return;
  const m = authoredMap();
  const mine = (m[sid] ??= {});
  const k = promptKey(text);
  delete mine[k];
  mine[k] = by;
  const keys = Object.keys(mine);
  for (const old of keys.slice(0, Math.max(0, keys.length - AUTHORED_KEEP))) delete mine[old];
  try { writeJsonAtomic(authoredPath, m); } catch (e) { log("authored: write failed", e); }
}
export const authorOf = (sid: string | null | undefined, text: string) => (sid ? authoredMap()[sid]?.[promptKey(text)] ?? null : null);

// @id links ---------------------------------------------------------------------------------------------------------
// The characters before an @id that make it something else (a word, a path, an address) are ASCII only: Chinese runs
// straight into a mention (回帖@parser). Code (fenced blocks and inline code) stays literal.
const BOARD_LINK = /\(conversation:\/\/([a-z0-9][a-z0-9-]*)\)|(?<![A-Za-z0-9_/`\[@])@([a-z0-9](?:[a-z0-9-]*[a-z0-9])?)/g;
const CODE_SPAN = /```[\s\S]*?(?:```|$)|`[^`\n]*`/g;

function boardLink(whole: string, ...args: unknown[]): string {
  const conv = typeof args[0] === "string" ? args[0] : undefined;
  const name = typeof args[1] === "string" ? args[1] : undefined;
  if (conv) return `(conversation://${directory.names[conv] ?? conv})`;
  const sid = name ? directory.names[name] : undefined;
  return sid && name ? `[${directory.labels[name] || name}](conversation://${sid})` : whole;
}

/** `text` with every @id of a board agent as a link to its conversation, outside code. */
export function boardLinks(text: string): string {
  let out = "", last = 0;
  for (const m of text.matchAll(CODE_SPAN)) {
    out += text.slice(last, m.index).replace(BOARD_LINK, boardLink) + m[0];
    last = m.index! + m[0].length;
  }
  return out + text.slice(last).replace(BOARD_LINK, boardLink);
}

// Posts in the hub's Markdown ---------------------------------------------------------------------------------------

const POST_HEAD = /^## (?:([\w.-]+))?#(\d+)(?: (.*))?$/;
const POST_FROM = /^From (\S+?)(?: to (.+?))?, \d{4}-\d\d-\d\d \d\d:\d\d$/;
const CITE_OPEN = /^<cited\s+from="([^"]+)"(?:\s+ref="([^"]*)")?\s+lines="(\d+)">$/;

export interface Post {
  seq: number; from: string; to?: string[]; channel?: string; title?: string; text: string;
  cited?: { from: string; ref: string; text: string }[]; cite?: string; cite_ref?: string;
}

/** The posts in the hub's Markdown (a `read` result or a wake-up input), oldest first: `## #12 title` (or
 * `## channel#12 title`), `From a to b, time`, optional `<cited from=.. lines=N>` blocks, a blank line, the text. */
export function mdPosts(text: string, headersOnly = false): Post[] {
  const lines = String(text || "").replace(/\n\nMore posts (?:follow|came)\b[^\n]*$/, "").split("\n");
  const posts: (Post & { body: string[] })[] = [];
  let cur: (Post & { body: string[] }) | null = null;
  let i = 0;
  while (i < lines.length) {
    const head = POST_HEAD.exec(lines[i]);
    const source = head && i + 1 < lines.length ? POST_FROM.exec(lines[i + 1]) : null;
    if (head && source) {
      cur = { seq: Number(head[2]), from: source[1], body: [], text: "" };
      if (source[2]) cur.to = source[2].split(",").map((t) => t.trim()).filter(Boolean);
      if (head[1]) cur.channel = head[1];
      if (head[3]) cur.title = head[3].trim();
      posts.push(cur);
      i += 2;
      const cited: { from: string; ref: string; text: string }[] = [];
      while (i < lines.length) {
        const cm = CITE_OPEN.exec(lines[i]);
        if (!cm) break;
        const end = i + 1 + Number(cm[3]);
        if (end >= lines.length || lines[end] !== "</cited>") break;
        const t = lines.slice(i + 1, end).join("\n").replace(/^\n+|\n+$/g, "");
        if (t) cited.push({ from: cm[1], ref: cm[2] || "", text: t });
        i = end + 1;
      }
      if (cited.length) {
        cur.cited = cited;
        const users = cited.filter((c) => c.from !== cur!.from);
        const peers = cited.filter((c) => c.from === cur!.from);
        const primary = users.length ? users : cited;
        cur.cite = primary.map((c) => c.text).join("\n\n");
        const refs = primary.map((c) => c.ref).filter(Boolean);
        if (refs.length) cur.cite_ref = refs.join(", ");
        if (users.length && peers.length) {
          cur.body.push(peers.map((c) => c.text.split("\n").map((ln) => (ln ? "> " + ln : ">")).join("\n")).join("\n\n"), "");
        }
      }
      continue;
    }
    if (cur) cur.body.push(lines[i]);
    i++;
  }
  return posts.map(({ body, ...p }) => ({ ...p, text: body.join("\n").replace(/^\n+|\n+$/g, "") })).filter((p) => headersOnly || p.text || p.cite);
}

/** A board tool call as [agentix tool, the arguments the agent gave it]; null for any other tool. agy calls the
 * board's plugin through call_mcp_tool. */
export function boardArgs(name: string, args: unknown): [string, Record<string, unknown>] | null {
  let tool: string;
  let parsedArgs: unknown = args;
  const argObj = args && typeof args === "object" && !Array.isArray(args) ? (args as Record<string, unknown>) : null;
  if (name === "call_mcp_tool" && String(argObj?.ServerName ?? "").includes("agentix")) {
    tool = String(argObj?.ToolName ?? "");
    parsedArgs = argObj?.Arguments;
    if (typeof parsedArgs === "string") { try { parsedArgs = JSON.parse(parsedArgs); } catch { parsedArgs = {}; } }
  } else {
    const m = AGENTIX_TOOL.exec(name || "");
    if (!m) return null;
    tool = m[1];
  }
  const a = parsedArgs && typeof parsedArgs === "object" && !Array.isArray(parsedArgs)
    ? Object.fromEntries(Object.entries(parsedArgs as Record<string, unknown>).filter(([k]) => k !== "toolSummary"))
    : {};
  return [tool, a];
}

/** A board tool call as [tool, the swarm tool the app draws it as, that tool's arguments]; null for other tools. */
export function boardCall(name: string, rawArgs: unknown): [string, string, Record<string, unknown>] | null {
  const called = boardArgs(name, rawArgs);
  if (!called) return null;
  const [tool, args] = called;
  const str = (v: unknown) => String(v ?? "");
  switch (tool) {
    case "post": {
      const to = Array.isArray(args.to) ? args.to.filter((x: unknown) => String(x).trim()).map((x: unknown) => String(x).replace(/^@+/, "").trim()) : [];
      let text = str(args.text || "");
      if (!text && args.context_message_ids) text = Array.isArray(args.context_message_ids) ? args.context_message_ids.filter(Boolean).map(String).join(", ") : str(args.context_message_ids);
      else if (!text && args.cite) text = Array.isArray(args.cite) ? args.cite.filter(Boolean).map(String).join("\n\n") : str(args.cite);
      return [tool, "post_message", { text, title: str(args.title || ""), to, channel: str(args.channel || ""), at: str(args.at || "") }];
    }
    case "read": return [tool, "read_board", args.titles_only === true ? { titles_only: true } : {}];
    case "spawn": return [tool, "swarm", { action: "add", name: str(args.id || args.name || ""), brief: str(args.brief || ""), title: str(args.brief_title || "") }];
    case "agents": return [tool, "swarm", { action: "status" }];
    case "update": {
      if (args.stop === true || args.stop === "true") return [tool, "swarm", { action: "kill", name: str(args.agent || "") }];
      if (args.model) return [tool, "swarm", { action: "model", name: str(args.agent || ""), model: str(args.model) }];
      const title = args.brief_title || args.title;
      return [tool, "swarm", title ? { action: "title", title: str(title) } : { action: "update" }];
    }
    case "read_conversation": return [tool, "read_conversation", { agent: str(args.agent || "") }];
    case "post_widget": return Object.keys(args).length ? [tool, "user_message", { ...args }] : null;
    case "request_decision":
    case "send_message": return [tool, "user_message", { ...args }];
    case "update_message": return [tool, "update_message", { ...args }];
    case "no_reply_needed": return [tool, "no_reply_needed", { ...args }];
    default: return null;
  }
}

function resolveBoardAgent(ref: unknown): string | null {
  const clean = String(ref ?? "").trim().replace(/^@+/, "").trim();
  if (!clean) return null;
  if (clean in directory.names) return clean;
  const low = clean.toLowerCase();
  for (const name of Object.keys(directory.names)) if (name.toLowerCase() === low) return name;
  for (const [name, label] of Object.entries(directory.labels)) if (typeof label === "string" && label.trim().toLowerCase() === low) return name;
  return clean;
}

export const BOARD_POST_MAX = 1200;

/** What a board tool's result adds to its row: the posts a read returned, the id a spawned agent got, and the title
 * of a post or of a spawned agent's brief. */
export function boardResult(tool: string, shown: Record<string, unknown>, args: Record<string, unknown>, output: string, limit = BOARD_POST_MAX): void {
  if (tool === "request_decision" || tool === "post_widget") {
    const parsed = (tool === "request_decision" ? RecordedRequestDecision : PostWidget).safeParse(args);
    // A rejected revision can mention the old message ID without sending a card.
    const receipt = tool === "request_decision" ? /\bSent (?:interim )?msg_[1-9]\d*\b/.exec(output)?.[0] : output;
    const ids = messaging.parseSendMessageIds(receipt);
    if (!parsed.success || !ids.length || shown.status !== "done") {
      if (shown.status === "done") shown.status = "failed";
      return;
    }
    const msg = messaging.buildUserMessagePayload(parsed.data, receipt);
    if (tool === "request_decision") msg.decision_ids = ids;
    if ("widget" in parsed.data) {
      msg.widget = parsed.data.widget;
      msg.bubbles = messaging.splitMessageBubbles(parsed.data.text, true);
    }
    shown.msg = msg;
    return;
  }
  if (tool === "send_message") { shown.msg = messaging.buildUserMessagePayload(args, output, resolveBoardAgent); return; }
  if (tool === "update_message") { shown.msg = messaging.buildUpdateMessagePayload(args); return; }
  if (tool === "no_reply_needed") { shown.msg = messaging.buildNoReplyPayload(args); return; }
  if (args.title && (tool === "post" || tool === "spawn")) shown.title = clipText(String(args.title).split(/\s+/).filter(Boolean).join(" "), 160);
  if (tool === "read") {
    const posts = mdPosts(output, args.titles_only === true).map((p) => ({ seq: p.seq, agent: p.from || "", text: clipText(p.text, limit), done: false, ...(p.title ? { title: p.title } : {}) }));
    if (posts.length) shown.posts = posts;
  } else if (tool === "spawn") {
    const named = /\bStarted (\S+) on /.exec(output || "");
    if (named) shown.member = args.name = named[1];
  }
}

/** What a post that woke an agent was: a wake-up the agent set itself (written for later, addressed only to itself). */
export const postSource = (p: Post) => (p.from && p.to?.length === 1 && p.to[0] === p.from ? { source: "wake" } : {});

/** A conversation's input as the transcript shows it. Only what the user wrote stays a user message; the posts a
 * board agent was woken with are messages from their senders, the runner's own notices are inbox notes from the
 * system, and standing instructions are not shown. */
export function boardInput(item: Record<string, unknown>, sid?: string | null): Record<string, unknown>[] {
  let by = item.by;
  if ("by" in item) { const { by: _, ...rest } = item; item = rest; }
  let text = typeof item.text === "string" ? item.text : "";
  if (text.trimStart().startsWith("[agentix] <agentix-nudge>")) return [];
  if (INSTRUCTIONS_TAGS.some((t) => text.includes(t))) text = text.replace(INSTRUCTIONS, "\n\n").trim();
  by = by || authorOf(sid, text);
  if (by === "runner" || text.startsWith(RUNNER_NOTE) || text.startsWith("[System check]")) {
    // The runner's notice is a prompt that opens a turn, so it comes as a System message like the hub's.
    const note = text.startsWith(RUNNER_NOTE) ? text.slice(RUNNER_NOTE.length) : text;
    const { media: _m, attachments: _a, message_id: _i, ...rest } = item;
    return [{ ...rest, kind: "inbox", text: note, sender: "agentix" }];
  }
  if (by !== "board" && !text.startsWith(AGENTIX_WAKE)) return text !== item.text ? [{ ...item, text }] : [item];
  const wake = /^New posts for you on the board, ([\w-]+) \(scheduled wake-up\)\.[^\n]*\n\n(?=## Private wake in )/.exec(text);
  if (wake) {
    return [{ ...item, kind: "inbox", source: "wake", sender: wake[1], text: text.slice(wake[0].length) }];
  }
  const turnMeta = {
    ...("turn_start" in item ? { turn_start: item.turn_start } : {}),
    ...("queued" in item ? { queued: item.queued } : {}),
  };
  const out = mdPosts(text).map((p, i) => ({
    ...("ts" in item ? { ts: item.ts } : {}), ...("ord" in item ? { ord: item.ord } : {}), ...turnMeta,
    id: i ? `${item.id}p${i}` : item.id, kind: "inbox", text: p.text, sender: p.from || "", seq: p.seq,
    ...Object.fromEntries((["title", "channel", "cite", "cite_ref"] as const).filter((k) => p[k]).map((k) => [k, p[k]])),
    ...postSource(p),
  }));
  // A board input whose posts cannot be read (a format this runner does not know yet) is still the board's.
  return out.length ? out : [{ ...Object.fromEntries(["id", "ts", "ord"].filter((k) => k in item).map((k) => [k, item[k]])), ...turnMeta, kind: "inbox", text, sender: "" }];
}
