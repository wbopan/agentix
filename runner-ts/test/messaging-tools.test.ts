import { describe, expect, it } from "vitest";
import { bubbleCountNote } from "@agentix/protocol";
import { splitMessageBubbles as hubSplit } from "../../hub/src/messages";
import { claudeTool } from "../src/engines/jsonl-session";
import {
  buildNoReplyPayload,
  buildUpdateMessagePayload,
  buildUserMessagePayload,
  extractSentAtMessageId,
  formatSentAt,
  isNoReplyItem,
  isTerminalMessagingItem,
  isUserMessageItem,
  normalizeReferencedAgentIds,
  parseSendMessageIds,
  splitMessageBubbles,
  userMessageText,
  validateSuggestedReplies,
} from "../src/transcript/messaging";
import {
  classifyMidstream400,
  commentaryIds,
  dropMidTurnNoReply,
  explicitCutoffIndex,
  isNoReply,
  newStreamState,
  recordStreamUpdate,
  resolveModelId,
  selectPageItems,
  stripNoReplyLines,
} from "../src/transcript/shape";
import { boardInput, boardResult } from "../src/transcript/board";
import { boardDetail, claudeRow, codexRow, extractCodexExec, row, sentence } from "../src/text/tools";
import { buildOfferedEngines } from "../src/link/env-ops";
import { stripHiddenBlocks } from "../src/transcript/text";

describe("explicit messaging", () => {
  it.each(["'", '"', "`"])("decodes Codex %s literals once before splitting messages", (quote) => {
    const bubbles = ["First", "Use `\\n` here.", "```js\nconst s = 'x\\n';\n```"];
    const body = JSON.stringify(bubbles.join("\n\n")).slice(1, -1).replaceAll(quote, "\\" + quote);
    const input = `await tools.mcp__agentix__send_message({text: ${quote}${body}${quote}, last_message: true})`;
    const tool = claudeTool("exec", { input }, 3, "Sent msg_1, msg_2, msg_3 (3 bubbles).");
    expect(tool.msg).toMatchObject({
      ids: ["msg_1", "msg_2", "msg_3"],
      bubbles,
    });
  });

  it.each(["body", "header"])("keeps a card with an escaped placeholder in its %s", (where) => {
    const placeholder = "\\${HOME}";
    const body = (where === "body" ? placeholder : "A") + "\\n\\n" + "B".repeat(525) + "TAIL";
    const header = where === "header" ? placeholder : "Title";
    const input = "await tools.mcp__agentix__send_message({text:`" + body +
      "`,card:{blocks:[{type:'header',text:`" + header + "`}]},suggested_replies:['yes','no']})";
    expect(claudeTool("exec", { input }, 3, "Sent msg_1").msg).toMatchObject({
      ids: ["msg_1"],
      bubbles: [(where === "body" ? "${HOME}" : "A") + "\n\n" + "B".repeat(525) + "TAIL"],
      card: { blocks: [{ type: "header", text: where === "header" ? "${HOME}" : "Title" }] },
      suggested_replies: ["yes", "no"],
    });
  });

  it("does not treat an interpolation after an escaped backtick as a static value", () => {
    const input = "tools.mcp__agentix__send_message({text:'Hi',suggested_replies:['yes',`a\\` ${name}`]})";
    expect(claudeTool("exec", { input }, 3).msg).toMatchObject({ bubbles: ["Hi"], suggested_replies: [] });
  });

  it.each(["\\u0041", "\\x41"])("preserves %s across the preview boundary in messages only", (escape) => {
    const prefix = "a".repeat(510);
    const input = `tools.mcp__agentix__send_message({text:'${prefix}${escape}\\n\\nB',last_message:flag})`;
    expect(claudeTool("exec", { input }, 3).msg).toMatchObject({ bubbles: [prefix + "A", "B"] });
    const command = `tools.exec_command({cmd:'${prefix}${escape}\\n\\nB'})`;
    expect(extractCodexExec({ input: command })).toEqual([prefix + escape.slice(0, 2), "exec"]);
  });

  it("retains all four bubbles when a late interpolation forces scalar fallback", () => {
    const body = "First\n\nSecond\n\n" + "x".repeat(500) + " end\n\nSee ${link}";
    const input = "tools.mcp__agentix__send_message({text:`" + body + "`,last_message:true})";
    const receipt = "Sent msg_1, msg_2, msg_3, msg_4 (4 bubbles).";
    expect(claudeTool("exec", { input }, 3, receipt).msg).toMatchObject({
      bubbles: body.split("\n\n"), last_message: true,
    });
  });

  it("keeps the full edit when another field is dynamic", () => {
    const text = "🚲".repeat(530) + " end";
    const input = `tools.mcp__agentix__update_message({message_id:'msg_1',text:'${text}',card:card})`;
    expect(claudeTool("exec", { input }, 3).msg).toEqual({ message_id: "msg_1", text });
  });

  it.each(["", "'})"])("preserves malformed escapes in a complete or partial call", (suffix) => {
    const raw = "\\x4|\\u123|\\u{}|\\u{110000}";
    const input = "tools.mcp__agentix__send_message({text:'A\\n\\n" + raw + suffix;
    expect(claudeTool("exec", { input }, 3).msg).toMatchObject({ bubbles: ["A", raw] });
  });

  it("splits prose into bubbles while keeping lead-in lines with lists and fences intact", () => {
    const text = "First paragraph.\n\nHere are the items:\n- one\n- two\n\n```ts\nconst a = 1;\n\nconst b = 2;\n```";
    const bubbles = splitMessageBubbles(text);
    expect(bubbles.length).toBe(3);
    expect(bubbles[0]).toBe("First paragraph.");
    expect(bubbles[1]).toContain("Here are the items:\n- one");
    expect(bubbles[2]).toContain("const b = 2;");
  });

  it.each(["-", "*", "+", "1.", "2)"])("replays Hub list boundaries for %s", marker => {
    const list = `${marker} item\n  - child`;
    for (const expected of [
      [`A:\n${list}\n\n  - nested\n\nB`, "C"],
      [`${marker} one\n\n   Detail\n\nB`, "C"],
      [`A\n\n${list}\n\nB`, "C"],
      [`${list}\n\nA`, "B"],
      ["A", `B\n\n${list}\n\nC`],
    ]) {
      const text = expected.join("\n\n");
      const bubbles = hubSplit(text);
      expect(bubbles).toEqual(expected);
      expect(splitMessageBubbles(text)).toEqual(bubbles);
      const receipt = `Sent msg_1, msg_2${bubbleCountNote(text, bubbles.length)}.`;
      expect(claudeTool("mcp__agentix__send_message", { text }, 3, receipt).msg).toMatchObject({
        ids: ["msg_1", "msg_2"], bubbles,
      });
    }
  });

  it("keeps original edit targets even when old and new caps yield the same ID count", () => {
    const text = "Intro\n\n- item\n\nSummary\n\nNext\n\nLast";
    const old = buildUserMessagePayload({ text }, "Sent msg_1, msg_2 (2 bubbles).");
    expect(old.bubbles).toEqual(["Intro\n\n- item", "Summary\n\nNext\n\nLast"]);
    const current = buildUserMessagePayload({ text }, `Sent interim msg_3, msg_4${bubbleCountNote(text, 2)}.`);
    expect(current.bubbles).toEqual(["Intro\n\n- item\n\nSummary", "Next\n\nLast"]);
    expect(current.bubbles).toEqual(hubSplit(text, false, 2));
    const uncapped = buildUserMessagePayload({ text }, "Sent msg_1, msg_2, msg_3, msg_4 (4 bubbles).");
    expect(uncapped.bubbles).toEqual(["Intro\n\n- item", "Summary", "Next", "Last"]);
  });

  it("merges beyond MAX_BUBBLES and disables splitting when a card is attached", () => {
    const many = "A\n\nB\n\nC\n\nD\n\nE\n\nF";
    expect(splitMessageBubbles(many).length).toBe(4);
    expect(splitMessageBubbles(many, true)).toEqual([many]);
  });

  it("parses message ids, referenced agents, suggested replies, and payloads", () => {
    expect(parseSendMessageIds("Sent msg_12, msg_13 (2 bubbles).")).toEqual(["msg_12", "msg_13"]);
    expect(normalizeReferencedAgentIds(["@alice", "bob", "alice", "charlie", "dave"])).toEqual([
      "alice",
      "bob",
      "charlie",
    ]);
    expect(validateSuggestedReplies(["Yes", "OK", "line1\nline2", "this reply chip is way too long to fit"])).toEqual(["Yes", "OK"]);

    const payload = buildUserMessagePayload(
      { text: "Hello\n\nWorld", last_message: true, notify: false, referenced_agent_ids: ["@worker"] },
      "Sent msg_1, msg_2",
    );
    expect(payload.bubbles).toEqual(["Hello", "World"]);
    expect(payload.ids).toEqual(["msg_1", "msg_2"]);
    expect(payload.last_message).toBe(true);
    expect(payload.notify).toBe(false);
    expect(payload.referenced_agent_ids).toEqual(["worker"]);

    const item = { kind: "tool", tool: { name: "user_message", status: "done", msg: payload } };
    expect(isUserMessageItem(item)).toBe(true);
    expect(isTerminalMessagingItem(item)).toBe(true);
    expect(userMessageText(item)).toBe("Hello\n\nWorld");

    const upd = buildUpdateMessagePayload({ message_id: "msg_1", text: "Updated" });
    expect(upd.message_id).toBe("msg_1");

    const nr = buildNoReplyPayload({ reason: "nothing_to_add", note: "done" });
    const nrItem = { kind: "tool", tool: { name: "no_reply_needed", status: "done", no_reply: nr } };
    expect(isNoReplyItem(nrItem)).toBe(true);
    expect(isTerminalMessagingItem(nrItem)).toBe(true);
  });

  it("formats and extracts <sent-at> message IDs", () => {
    const tag = formatSentAt(1700000000, "UTC", "iPhone", "general#42");
    expect(tag).toContain("<sent-at>");
    expect(tag).toContain("message_id: general#42");
    expect(extractSentAtMessageId(`${tag}\nHi there`)).toBe("general#42");
  });
});

describe("transcript shaping & midstream 400", () => {
  it("handles NO_REPLY stripping, mid-turn dropping, explicit cutoffs, and commentary folding", () => {
    expect(isNoReply("NO_REPLY")).toBe(true);
    expect(isNoReply("  NO_REPLY.  ")).toBe(true);
    expect(isNoReply("Hello world")).toBe(false);
    expect(stripNoReplyLines("line 1\nNO_REPLY\nline 2")).toBe("line 1\nline 2");

    const items = [
      { id: "u1", kind: "user", text: "do work" },
      { id: "a1", kind: "agent", text: "scratchpad" },
      { id: "t1", kind: "tool", tool: { name: "user_message", args: { text: "Done!", last_message: true } } },
    ];
    expect(explicitCutoffIndex(items, true, true)).toBe(0);
    const folded = commentaryIds(items, { active: false, explicit: true, explicitOrigin: true });
    expect(folded.has("a1")).toBe(true);
    expect(folded.has("t1")).toBe(false);

    const midNr = [
      { id: "u1", kind: "user", text: "check" },
      { id: "nr1", kind: "agent", text: "NO_REPLY" },
      { id: "t1", kind: "tool", tool: { name: "Bash" } },
      { id: "a2", kind: "agent", text: "Actually found an issue." },
    ];
    expect(dropMidTurnNoReply(midNr).map((i) => i.id)).toEqual(["u1", "t1", "a2"]);
  });

  it("classifies midstream HTTP 400 and transient 404 retryability", () => {
    const st = newStreamState(100);
    recordStreamUpdate(st, "agent_thought_chunk", {}, 101, "thinking...");
    const [ok400, reason400] = classifyMidstream400("HTTP 400 invalid argument", st, {
      prevProgress: false,
      cancelled: false,
      detached: false,
      alreadyRetried: false,
    });
    expect(ok400).toBe(true);
    expect(reason400).toBe("midstream_400");

    const stEmpty = newStreamState(100);
    const [ok404, reason404] = classifyMidstream400("HTTP 404 NOT_FOUND: Requested entity was not found", stEmpty, {
      prevProgress: false,
      cancelled: false,
      detached: false,
      alreadyRetried: false,
    });
    expect(ok404).toBe(true);
    expect(reason404).toBe("transient_404");

    const [blocked] = classifyMidstream400("HTTP 400 invalid argument", st, {
      prevProgress: false,
      cancelled: false,
      detached: false,
      alreadyRetried: true,
    });
    expect(blocked).toBe(false);
  });

  it("resolves model IDs and pages transcript items cleanly", () => {
    const models = [
      { id: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
      { id: "claude-opus-5-5", name: "Claude Opus 5.5" },
    ];
    expect(resolveModelId("gemini-4-neon-high", models)).toBe("gemini-4-neon-high");
    expect(resolveModelId("Gemini 4 Neon (High)", models)).toBe("gemini-4-neon-high");

    const win = Array.from({ length: 10 }, (_, i) => ({
      id: `m${i}`,
      kind: i % 2 === 0 ? "user" : "agent",
      text: `msg ${i}`,
    }));
    const [paged, hasOlder] = selectPageItems(win, 4);
    expect(hasOlder).toBe(true);
    expect(paged.length).toBeGreaterThanOrEqual(4);
    expect(paged[paged.length - 1].id).toBe("m9");
  });

  it("renders private wakes without public post numbers and keeps bodyless read headers", () => {
    const [wake] = boardInput({
      id: "timer", kind: "user", by: "board",
      text: "New posts for you on the board, worker (scheduled wake-up). Note.\n\n## Private wake in dev: check\n\nverify",
    });
    expect(wake).toMatchObject({ kind: "inbox", source: "wake", sender: "worker", text: "## Private wake in dev: check\n\nverify" });
    expect(wake).not.toHaveProperty("seq");
    const shown = {};
    boardResult("read", shown, { titles_only: true }, "## #3 Plan\nFrom lead, 2026-12-19 10:00\n\n## #4\nFrom worker, 2026-12-19 10:01");
    expect(shown).toMatchObject({ posts: [{ seq: 3, title: "Plan", text: "" }, { seq: 4, text: "" }] });
    expect(boardDetail([{ agent: "worker", text: "" }])).toBe("@worker");
    expect(boardDetail([{ agent: "lead", text: "", title: "Plan" }])).toBe("@lead: Plan");
    expect(row("mcp__agentix__cancel_scheduled", "", "", { replace_key: "watch" }).act[0]).toBe("Cancel scheduled post");
  });

  it("formats board inputs and tool rows", () => {
    const inbox = boardInput({
      id: "u1",
      kind: "user",
      text: "New posts for you on the board, worker.\n## dev#5 Fix bug\nFrom lead to worker, 2026-12-19 10:00\nBody text",
    });
    expect(inbox).not.toBeNull();
    expect(inbox![0].kind).toBe("inbox");
    expect(inbox![0].channel).toBe("dev");

    const r = row("Read", "Read", "/tmp/demo.ts", { file_path: "/tmp/demo.ts" });
    expect(sentence(r)).toBeTruthy();
    expect(claudeRow("Bash", { command: "ls -la" })).not.toBeNull();
    expect(codexRow("exec_command", { cmd: "git status" })).not.toBeNull();

    const postTo = row("mcp__agentix__post", "", "", { channel: "dev", to: ["reviewer"], title: "PR ready" });
    expect(postTo.act[0]).toBe("Post to @reviewer");
    const postChannel = row("mcp__agentix__post", "", "", { channel: "dev", title: "FYI" });
    expect(postChannel.act[0]).toBe("Post to #dev");
    const codexPost = codexRow("exec", { input: 'await tools.mcp__agentix__post({channel:"dev",to:["reviewer","lead"],title:"Ready"})' });
    expect(codexPost?.[1][0]).toBe("Post to @reviewer +1");

    // Real claudeTool entry point routes mcp__agentix__post through boardCall -> post_message -> builtinRow.
    const claudePostTo = claudeTool("mcp__agentix__post", { channel: "dev", to: ["reviewer"], title: "PR ready", text: "Looks good" }, 3);
    expect(claudePostTo.act[0]).toBe("Post to @reviewer");
    const claudePostChannel = claudeTool("mcp__agentix__post", { channel: "release", title: "Shipped", text: "v1.0 is out" }, 3);
    expect(claudePostChannel.act[0]).toBe("Post to #release");
    const claudeBash = claudeTool("Bash", { command: "git status --short", description: "Check working tree status" }, 3);
    expect(claudeBash.command).toBe("git status --short");
  });

  it("strips legacy <agentix-reminder> tags from old transcripts and picks real flagship defaults", () => {
    const legacy = "Hello\n\n<sent-at>2026-12-20 10:00 (UTC), Mac</sent-at>\n<agentix-reminder>Old reminder</agentix-reminder>";
    expect(stripHiddenBlocks(legacy)).toBe("Hello");

    const offered = buildOfferedEngines([
      {
        id: "claude-code",
        family: "claude-code",
        account_id: "",
        name: "Claude",
        email: "",
        models: [{ id: "sonnet@high" }, { id: "opus@high" }, { id: "haiku" }],
        model: "default",
      },
    ]);
    expect(offered["claude-code"].default).toBe("opus@high");
  });
});

it("accepts real receipts only and normalizes wrapper calls", () => {
  const args = { text: "Test", widget: { type: "ui-card", widget_code: "<ui-card>Data</ui-card>" } };
  const wrap = { ServerName: "agentix", ToolName: "post_widget", Arguments: JSON.stringify(args) };
  expect(claudeTool("call_mcp_tool", wrap, 3, "Sent interim msg_1.")).toMatchObject({
    name: "user_message", status: "done", msg: { widget: args.widget, head_id: "msg_1" },
  });
  expect(claudeTool("mcp__agentix__post_widget", args, 3, "Rejected").status).toBe("failed");
  expect(claudeTool("mcp__agentix__post_widget", args, 7, "msg_1").msg).toBeUndefined();
  expect(claudeTool("mcp__agentix__request_decision", {}, 3, "msg_1").msg).toBeUndefined();
});

it("requires a completed send receipt to replay historical decisions", () => {
  const card = { question: "Choose", options: [{ label: "A", pro: "Fast" }, { label: "B" }] };
  const replay = (status: number, output: string) => claudeTool("mcp__agentix__request_decision", card, status, output);
  expect(replay(3, "Sent msg_2.")).toMatchObject({ status: "done", msg: { decision_ids: ["msg_2"] } });
  expect(replay(7, "Sent msg_2.").msg).toBeUndefined();
  expect(replay(3, "Cannot revise msg_1.").msg).toBeUndefined();
});

it("matches hub newline normalization for widget previews and shows questions in summaries", () => {
  const widget = { type: "ui-card", widget_code: "<ui-card>Data</ui-card>" };
  const tool = claudeTool("mcp__agentix__post_widget", { text: "A\r\n\r\nB\rC", widget }, 3, "Sent interim msg_2.");
  expect.soft(tool.msg.bubbles).toEqual(["A\n\nB\nC"]);
  expect(row("user_message", "", "", { question: "Which?" }).detail).toBe("Which?");
});

it("recognizes final widget and decision receipts as terminal messages", () => {
  for (const [name, args] of [
    ["post_widget", { text: "Ready", widget: { type: "ui-card", widget_code: "<ui-card>Data</ui-card>" } }],
    ["request_decision", { question: "Choose", options: [{ label: "A" }, { label: "B" }], recommended: 0, reason: "Cost" }],
  ] as const) {
    for (const last_message of [false, true]) {
      const tool = claudeTool("mcp__agentix__" + name, { ...args, last_message }, 3,
        last_message ? "Sent msg_1. This ends your turn." : "Sent interim msg_1.");
      expect(tool.msg).toMatchObject({ last_message, head_id: "msg_1" });
      expect(isTerminalMessagingItem({ kind: "tool", tool })).toBe(last_message);
    }
  }
});

it("keeps decision references in transcripts and ignores private widget help", () => {
  const card = { question: "Pick", options: [{ label: "A", warn: "Final" }, { label: "B" }], recommended: 0, reason: "Fast" };
  expect(claudeTool("mcp__agentix__request_decision", card, 3, "Sent msg_1.").msg).toMatchObject({ decision_ids: ["msg_1"] });
  expect(claudeTool("mcp__agentix__send_message", { text: "Pick", decision_ids: ["msg_1"] }, 3, "Sent msg_2.").msg)
    .toMatchObject({ ids: ["msg_2"], decision_ids: ["msg_1"] });
  expect(claudeTool("mcp__agentix__post_widget", {}, 3, "<ui-card>").name).not.toBe("user_message");
});
