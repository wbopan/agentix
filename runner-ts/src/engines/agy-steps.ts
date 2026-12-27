// Antigravity protobuf step -> transcript items converter (port of runner/runner.py step_items).

import { existsSync, statSync } from "node:fs";
import { basename } from "node:path";
import { artifactKind, extractBrainRel, guessMime, parseArtifactMetadata } from "../api/local-files";
import { toolIO } from "../transcript/tool-io";
import * as tools from "../text/tools";
import { BOARD_POST_MAX, boardArgs, boardCall, boardInput, boardResult } from "../transcript/board";
import { extractSentAtMessageId } from "../transcript/messaging";
import { isCompactCommand, STEP_STATUS_CLEARED, STEP_STATUS_DONE, STEP_TYPE_CHECKPOINT, stripNoReplyLines, type Item } from "../transcript/shape";
import { checklistSteps, cleanFilename, clipText, imageFileMeta, imageMeta, mimeExt, pyBasename, serializeBoundedJson, sniffMime, stripCliHints, stripHiddenBlocks } from "../transcript/text";
import { firstText, Msg } from "./agy-proto";

export const STEP_STATUS: Record<number, string> = {
  3: "done",
  4: "failed",
  5: "done",
  6: "canceled",
  7: "failed",
  12: "canceled",
};

export const TOOL_ICONS: Record<string, string> = {
  run_command: "terminal",
  read_file: "description",
  write_file: "edit",
  edit_file: "edit",
  search_web: "search",
  read_url: "globe",
  execute_url: "globe",
  webview_browser: "globe",
  swarm: "robot_2",
  invoke_subagent: "robot_2",
  manage_subagents: "robot_2",
  post_message: "send",
  send_message: "send",
  user_message: "chat",
  update_message: "edit",
  no_reply_needed: "notifications_off",
  read_board: "forum",
  schedule: "schedule",
  manage_task: "task_alt",
  ask_question: "help",
};

export const QUIET_TOOLS = new Set(["schedule"]);
export const DETAIL_SHORT = 600;
export const DETAIL_FULL = 60_000;
export const INSTRUCTIONS_TAGS = ["<mcp-instructions>", "<agentix-instructions>"] as const;

function quotePath(s: string): string {
  return s.split("/").map((seg) => encodeURIComponent(seg)).join("/");
}

function isFile(p: string): boolean {
  try { return existsSync(p) && statSync(p).isFile(); } catch { return false; }
}

/** Transcript items for one Antigravity step (`payload` is raw bytes or a Msg). `full` keeps long tool output. */
export function stepItems(
  idx: number,
  kind: number,
  status: number,
  payload: Uint8Array | Msg,
  full: boolean | "board" = false,
  sid?: string | null,
): Item[] {
  const m = payload instanceof Msg ? payload : new Msg(payload);
  const ts = m.int(5, 1, 1);
  const base = { ts, ord: idx * 4 };
  let limit = full ? DETAIL_FULL : DETAIL_SHORT;

  if (kind === 14) {
    const u = m.msg(19);
    const rawText = u.str(2).trim();
    const messageId = extractSentAtMessageId(rawText);
    const text = stripHiddenBlocks(rawText);
    const media: Item[] = [];
    const mediaMsgs = u.msgs(9);
    for (let i = 0; i < mediaMsgs.length; i++) {
      const mm = mediaMsgs[i];
      const diskPath = mm.str(5).trim();
      const rawName = mm.str(4) || pyBasename(diskPath);
      const rawInlineVal = mm.raw(2);
      const rawThumbVal = mm.raw(6);
      const rawInline = rawInlineVal instanceof Uint8Array ? rawInlineVal : null;
      const rawThumb = rawThumbVal instanceof Uint8Array ? rawThumbVal : null;
      const rawBytes = rawInline && rawInline.length ? Buffer.from(rawInline) : rawThumb ? Buffer.from(rawThumb) : Buffer.alloc(0);
      const mime =
        mm.str(1).trim() ||
        sniffMime(rawBytes, "") ||
        (rawName ? guessMime(rawName) : "") ||
        "application/octet-stream";
      let name = cleanFilename(rawName, "");
      if (!name) name = `image-${i + 1}.${mimeExt(mime)}`;
      const baseUrl = sid ? `/v1/sessions/${encodeURIComponent(sid)}/media/s${idx}/${i}` : "";
      let meta: Record<string, unknown> = {};
      if (mime.startsWith("image/")) {
        if (diskPath && isFile(diskPath)) meta = imageFileMeta(diskPath);
        if (!meta.key && rawInline && rawInline.length) meta = imageMeta(Buffer.from(rawInline), `inline:${sid}:${idx}:${i}:${rawInline.length}`);
        if (!meta.key && rawBytes.length) meta = imageMeta(rawBytes, `thumb:${sid}:${idx}:${i}:${rawBytes.length}`);
      }
      media.push({
        id: `s${idx}-${i}`,
        name,
        mime,
        url: baseUrl,
        thumbUrl: baseUrl ? `${baseUrl}?thumb=1` : "",
        ...meta,
      });
    }
    if (!text && !media.length) return [];
    if (!media.length && isCompactCommand(text)) return [];
    const item: Item = { ...base, id: `s${idx}`, kind: "user", text };
    if (messageId) item.message_id = messageId;
    if (media.length) {
      item.media = media;
      item.attachments = media.map((x) => x.name);
    }
    return boardInput(item, sid);
  }

  if (kind === 15) {
    const out: Item[] = [];
    const thought = m.str(20, 3).trim();
    const answer = stripNoReplyLines(stripCliHints(m.str(20, 1)));
    if (thought) out.push({ ...base, id: `s${idx}t`, kind: "thought", text: thought });
    if (answer) {
      const item: Item = { ...base, id: `s${idx}a`, ord: idx * 4 + 1, kind: "agent", text: answer };
      if (m.msg(20).raw(7)) item.phase = "commentary";
      out.push(item);
    }
    return out;
  }

  if (kind === 132) {
    const call = m.msg(5, 4);
    let name = call.str(2);
    if (name === "mcp" || !name) name = m.str(133, 2, 6) || name || "tool";
    if (name === "ask_question") limit = DETAIL_FULL;
    let args: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(call.str(3) || "{}");
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) args = parsed;
    } catch { /* ignore */ }
    const board = boardCall(name, args);
    let given = args;
    if (board) {
      const ba = boardArgs(name, args);
      if (ba) given = ba[1];
      name = board[1];
      args = board[2];
    }
    const result = m.msg(140, 2);
    const render = result.msg(3);
    const cmd = render.msg(10, 3);
    const error = m.str(31, 2);
    const command = cmd.fields.length ? cmd.str(1) : undefined;
    let output = cmd.fields.length ? cmd.str(4) : render.str(10, 1);
    if (!cmd.fields.length && (!output || output.startsWith("**Arguments**"))) {
      output = result.str(1).replace(/^(Created At: .*\n)?(Completed At: .*\n)?/, "");
    }
    if (full === "board") {
      const hasExit = cmd.fields.length && (cmd.raw(3) !== undefined || (!error && STEP_STATUS[status] === "done"));
      const io = toolIO(given, command, error || output, { exit_code: hasExit ? cmd.int(3) : undefined });
      return [{ ...base, id: `s${idx}`, kind: "tool", text: "", tool: { io } }];
    }
    const rawSummary = render.raw(9);
    let summary = firstText(rawSummary instanceof Uint8Array ? rawSummary : undefined);
    if (summary.startsWith("file://")) summary = pyBasename(summary.split("\n")[0]);
    if (!summary) {
      summary = String(
        args.toolSummary ||
          args.Role ||
          args.Description ||
          args.CommandLine ||
          args.Path ||
          args.Query ||
          args.ToolName ||
          args.action ||
          "",
      );
      if (summary.startsWith("/")) summary = pyBasename(summary);
    }
    const baseName = name.split("/").pop() || name;
    const tool: Item = {
      name,
      status: STEP_STATUS[status] ?? "running",
      verb: render.str(5),
      icon: render.str(6) || TOOL_ICONS[baseName] || "build",
      summary: summary.split(/\s+/).filter(Boolean).join(" ").slice(0, 200),
    };
    const desc = String(args.toolSummary || args.Role || args.Description || args.description || "")
      .split(/\s+/)
      .filter(Boolean)
      .join(" ");
    if (desc) tool.desc = desc.slice(0, 100);
    tool.output = clipText(command !== undefined ? output.replace(/\r\n/g, "\n") : output, limit);
    if (command !== undefined) {
      tool.command = clipText(command, limit);
      tool.cwd = cmd.str(2);
      if (tool.status === "done") tool.exit = cmd.int(3);
      if (full && Object.keys(given).length) {
        tool.args = serializeBoundedJson(given, limit);
      }
    } else {
      if (baseName === "run_command" && typeof args.CommandLine === "string" && args.CommandLine.trim()) {
        tool.command = clipText(args.CommandLine, limit);
      }
      const shown: Record<string, unknown> = full ? given : {};
      if (!full) {
        for (const [k, v] of Object.entries(given)) {
          if (k !== "toolSummary" && k !== "WaitMsBeforeAsync") shown[k] = v;
        }
      }
      if (Object.keys(shown).length) tool.args = serializeBoundedJson(shown, limit);
    }
    if (name === "update_steps") {
      const steps = checklistSteps(args.steps);
      if (steps.length) tool.steps = steps;
    }
    if (name === "post_message") {
      tool.post = clipText(String(args.text || ""), Math.max(limit, BOARD_POST_MAX));
      if (Array.isArray(args.to) && args.to.length) tool.to = [...args.to];
      if (args.at) tool.at = String(args.at);
    }
    if (name === "swarm" && args.action === "add") {
      tool.member = String(args.name || "");
      tool.post = clipText(String(args.brief || ""), Math.max(limit, BOARD_POST_MAX));
    }
    if (board) boardResult(board[0], tool, args, String(tool.output || ""), Math.max(limit, BOARD_POST_MAX));
    if (["write_file", "edit_file", "Write", "Edit"].includes(baseName)) {
      const fpath = args.Path || args.path || args.file_path || args.TargetFile;
      if (typeof fpath === "string" && fpath.trim()) tool.path = fpath.trim();
    }
    if (["write_file", "edit_file"].includes(baseName) && "ArtifactMetadata" in args) {
      const am = parseArtifactMetadata(args.ArtifactMetadata);
      const rel = extractBrainRel(args.Path || args.path, sid);
      if (am !== null && rel) {
        tool.artifact = {
          name: basename(rel),
          relPath: rel,
          kind: artifactKind(rel),
          summary: String(am.summary || ""),
          userFacing: Boolean(am.userFacing ?? true),
          requestFeedback: Boolean(am.requestFeedback ?? false),
          url: sid ? `/v1/sessions/${encodeURIComponent(sid)}/brain/${quotePath(rel)}` : "",
        };
      }
    }
    const start = m.msg(5, 6);
    const end = m.msg(5, 8);
    if (tool.status !== "running" && start.int(1) && end.int(1)) {
      const secs = end.int(1) - start.int(1) + (end.int(2) - start.int(2)) / 1e9;
      if (secs >= 0) tool.secs = Math.round(secs * 100) / 100;
    }
    try {
      const r = tools.row(name, tool.verb, tool.summary, args, String(args.text || ""), String(tool.output || ""));
      tool.icon = r.icon;
      tool.act = r.act;
      tool.detail = r.detail;
      if (tool.posts) {
        r.detail = tools.boardDetail(tool.posts);
        tool.detail = r.detail;
      }
      tool.doing = tools.sentence(r);
      tool.done = tools.sentence(r);
    } catch { /* fallback to agy's verb & summary */ }
    if (error) {
      tool.output = clipText(error, limit);
      tool.status = "failed";
    }
    return [{ ...base, id: `s${idx}`, kind: "tool", text: "", tool }];
  }

  if (kind === 101) {
    const note = m.msg(114);
    const title = note.str(2, 1);
    const body = note.str(2, 10, 1) || note.str(4, 4);
    if (INSTRUCTIONS_TAGS.some((tag) => body.includes(tag))) return [];
    if (note.str(4, 3) === "system" || title === "System Message") {
      const stripped = body.trim().replace(/^\[\w+\]\s*/, "");
      const text = stripped.split(/(?<=[.。])\s/, 2)[0];
      if (!text) return [];
      const item: Item = { ...base, id: `s${idx}`, kind: "note", text };
      if (title === "Outstanding background tasks") item._task_wake = true;
      return [item];
    }
    if (note.str(3) === "agent_message" || title.startsWith("Message from")) {
      let sender = (title.startsWith("Message from") ? title.slice("Message from".length).trim() : "") || note.str(4, 3);
      const named = /^(.+) \([\w.-]+\)$/.exec(sender);
      if (named) sender = named[1];
      const item: Item = { ...base, id: `s${idx}`, kind: "inbox", text: body, sender };
      if (named) item.subagent = true;
      return [item];
    }
    const isTask =
      body.startsWith('Task id "') ||
      body.startsWith("Background command ") ||
      (note.str(3) === "task_notification" &&
        !title.includes("Timer has expired") &&
        !title.startsWith("cron") &&
        !title.includes("Cron trigger"));
    if (!isTask && title && (title.includes("Cron") || title.startsWith("cron") || title.includes("Timer has expired"))) {
      return [{ ...base, id: `s${idx}`, kind: "wake", text: "", source: "timer" }];
    }
    if (title) return [{ ...base, id: `s${idx}`, kind: "note", text: title, _task_wake: true }];
    return [];
  }

  if (kind === 17) {
    const err = m.msg(24, 3);
    return [{ ...base, id: `s${idx}`, kind: "error", text: err.str(2) || err.str(1) || "Error" }];
  }

  if (kind === STEP_TYPE_CHECKPOINT) {
    if (status === STEP_STATUS_DONE || status === STEP_STATUS_CLEARED) {
      return [{ ...base, id: `s${idx}`, kind: "event", event: "compacted", text: "Context compacted" }];
    }
    return [];
  }

  return [];
}
