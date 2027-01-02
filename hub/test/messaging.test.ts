import { startAgent } from "./fixtures";
// @ts-ignore: node:sqlite has no types here; the test only needs a real SQLite.
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { Board, closedTurnError } from "../src/board";
import { acceptDirectInput } from "../src/board/runner";
import { normalizeSuggestedReplies as validateSuggestedReplies } from "@agentix/protocol";
import { buildReplyGateBounce, extractSentAtMessageId, splitMessageBubbles, stripHiddenBlocks } from "../src/messages";
import { isVisiblePageItem } from "../src/archive";
import { seedHistory } from "./history-fixtures";
import { testHub } from "./node-host";
import { search } from "../src/board/search";
import { instructions, tools } from "../src/prompts";

function setup(messaging = 2, progress = 0) {
  const db = new DatabaseSync(":memory:");
  const sql = {
    exec(query: string, ...bindings: any[]) {
      if (bindings.length > 100) throw new Error(`too many SQL variables (${bindings.length} > 100)`);
      if (!bindings.length && query.includes(";")) { db.exec(query); return { toArray: () => [] }; }
      const statement = db.prepare(query);
      const rows = /^\s*(SELECT|INSERT[^;]*RETURNING)/i.test(query) ? statement.all(...bindings) : (statement.run(...bindings), []);
      return { toArray: () => rows as any[] };
    },
  };
  const sent: any[] = [];
  const namesMsgs: any[] = [];
  const alarms: number[] = [];
  let clock = 1_800_000_000_000;
  const board = new Board(sql, {
    connected: () => true,
    send: (_m, message: any) => {
      if (message.type === "names") namesMsgs.push(message);
      else sent.push(message);
      return true;
    },
    repos: () => ["infra"],
    alarm: (at) => alarms.push(at),
  }, () => (clock += 1000));
  const engines = {
    antigravity: { models: ["gemini-4-neon-high"], default: "gemini-4-neon-high" },
    "claude-code": { models: ["opus"], default: "opus" },
  };
  board.receive("mac", { type: "hello", home: "~", engines, busy: [], messaging, progress });
  const end = (agent: string, stop = "end_turn", error?: string, undelivered = false) =>
    board.receive("mac", { type: "turn_end", agent, turn: board.agent(agent)!.turn, stop, error, undelivered });
  const call = (agent: string, tool: string, args: any = {}) => board.call(board.agent(agent)!, tool, args);
  const tick = (ms: number) => { clock += ms; };
  return { board, db, sql, sent, namesMsgs, alarms, end, call, tick, now: () => clock };
}

describe("explicit messaging protocol (send_message / no_reply_needed / update_message)", () => {
  it("always exposes explicit messaging tools and excludes voice_offer, react, status_nudge", () => {
    const byName = Object.fromEntries(tools().map((t) => [t.name, t]));
    expect(byName).toHaveProperty("send_message");
    expect(byName).toHaveProperty("no_reply_needed");
    expect(byName).toHaveProperty("update_message");
    expect(byName).toHaveProperty("report_issue");
    expect(byName).not.toHaveProperty("react");
    expect(byName).not.toHaveProperty("unreact");
    const edit = byName.update_message.inputSchema;
    expect(Object.keys(edit.properties)).toEqual(["message_id", "text"]);
    expect(edit.required).toEqual(["message_id", "text"]);
    const smProps = byName.send_message.inputSchema.properties;
    for (const kept of ["decision_ids", "text", "last_message", "referenced_agent_ids", "suggested_replies", "attached_outputs", "notify"]) {
      expect(smProps).toHaveProperty(kept);
    }
    for (const excluded of ["voice_offer", "react", "status_nudge", "card", "card_design", "card_as_is"]) {
      expect(smProps).not.toHaveProperty(excluded);
    }
    expect(instructions(null)).toContain("send_message(last_message=true)");
    expect(instructions(null)).not.toContain("NO_REPLY");
  });

  it("P0-1: activates explicit messaging unconditionally for all sessions and enforces Reply Gate", () => {
    const t = setup(2);
    startAgent(t.board, { name: "fresh", text: "新会话测试", model: "claude-code/opus" });
    t.board.receive("mac", { type: "session", agent: "fresh", session_id: "s-fresh" });
    expect(t.board.agent("fresh")!.messaging_active).toBe(1);

    // Unclosed turn gets Reply Gate protection.
    t.board.receive("mac", { type: "step", agent: "fresh", role: "assistant", text: "忘了调工具" });
    t.end("fresh");
    expect(t.board.agent("fresh")!.working).toBe(1);
    expect(t.sent.at(-1).text).toContain("[agentix] [System check]");

    // Directory payload exposes explicit_messaging flag for new sessions and omits it for pre-cutover legacy rows
    // (messaging_active = 0) until they actually emit an explicit messaging call, preserving old visible replies.
    expect(t.namesMsgs.at(-1)).toMatchObject({ explicit_messaging_default: true });
    expect(t.namesMsgs.at(-1).agents.fresh.explicit_messaging).toBe(true);

    startAgent(t.board, { name: "legacy", text: "老会话", model: "claude-code/opus" });
    t.board.receive("mac", { type: "session", agent: "legacy", session_id: "s-legacy" });
    t.sql.exec("UPDATE agents SET messaging_active = 0 WHERE name = 'legacy'");
    t.board.names("mac");
    expect(t.namesMsgs.at(-1).agents.legacy.explicit_messaging).toBeUndefined();
    expect(t.namesMsgs.at(-1).agents.fresh.explicit_messaging).toBe(true);
    // Once the legacy session calls send_message, messaging_active flips to 1 and names updates immediately.
    expect(t.call("legacy", "send_message", { text: "新回复", last_message: true }).isError).toBe(false);
    expect(t.board.agent("legacy")!.messaging_active).toBe(1);
    expect(t.namesMsgs.at(-1).agents.legacy.explicit_messaging).toBe(true);
  });

  it("P0-4: migrates pre-PR-#2077 SQLite schema cleanly without pragma_table_info and is idempotent on re-init", () => {
    const db = new DatabaseSync(":memory:");
    // Create old pre-PR-#2077 tables (missing new agent columns, machine caps, and user_messages).
    db.exec(`
      CREATE TABLE agents (
        name TEXT PRIMARY KEY, token TEXT NOT NULL, channel TEXT NOT NULL DEFAULT '',
        machine TEXT NOT NULL, cwd TEXT NOT NULL, engine TEXT NOT NULL, model TEXT NOT NULL,
        repo TEXT NOT NULL DEFAULT '', session_id TEXT, display_name TEXT NOT NULL DEFAULT '',
        brief_title TEXT NOT NULL DEFAULT '', look TEXT NOT NULL DEFAULT '{}',
        compact_at INTEGER NOT NULL DEFAULT 500000, working INTEGER NOT NULL DEFAULT 0,
        turn INTEGER NOT NULL DEFAULT 0, delivered INTEGER NOT NULL DEFAULT 0,
        last_post INTEGER NOT NULL DEFAULT 0, chat_step INTEGER NOT NULL DEFAULT 0,
        retries INTEGER NOT NULL DEFAULT 0, retry_at INTEGER NOT NULL DEFAULT 0,
        taken TEXT, created INTEGER NOT NULL, stopped_at INTEGER NOT NULL DEFAULT 0,
        pin TEXT NOT NULL DEFAULT 'none', pin_order REAL NOT NULL DEFAULT 0,
        pin_folded INTEGER NOT NULL DEFAULT 0, turn_targets TEXT NOT NULL DEFAULT '[]'
      );
      CREATE TABLE machines (
        name TEXT PRIMARY KEY, home TEXT NOT NULL, engines TEXT NOT NULL, seen INTEGER NOT NULL, is_default INTEGER NOT NULL DEFAULT 0
      );
    `);
    const sql = {
      exec(query: string, ...bindings: any[]) {
        if (/pragma_table_info/i.test(query)) throw new Error("SQLITE_AUTH: pragma_table_info is forbidden on Cloudflare DO");
        if (!bindings.length && query.includes(";")) { db.exec(query); return { toArray: () => [] }; }
        const s = db.prepare(query);
        const rows = /^\s*(SELECT|INSERT[^;]*RETURNING)/i.test(query) ? s.all(...bindings) : (s.run(...bindings), []);
        return { toArray: () => rows as any[] };
      },
    };
    const link = { connected: () => true, send: () => true };
    const b1 = new Board(sql, link, () => 1_800_000_000_000);
    // Second cold start on already-migrated DB must succeed idempotently.
    const b2 = new Board(sql, link, () => 1_800_000_000_000);
    b2.receive("cloud", { type: "hello", home: "~", engines: { "claude-code": { models: ["opus"], default: "opus" } }, busy: [], messaging: 2 });
    startAgent(b2, { name: "migrated", text: "hi", model: "claude-code/opus" });
    const res = b2.call(b2.agent("migrated")!, "send_message", { text: "迁移成功", last_message: true });
    expect(res.isError).toBe(false);
    expect(b1.userMessages("migrated")).toHaveLength(1);
    const idx = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'user_messages_seq'").all();
    expect(idx).toHaveLength(1);
  });

  it("splits conversational paragraphs on blank lines while keeping lead-in + list, code fences, and headings together", () => {
    const reply = [
      "查清了，草稿也写好了。",
      "- **第一点**：原因已定位。",
      "- **第二点**：测试已补齐。",
    ].join("\n") + "\n\n还剩一件事需要确认。";
    const withLeadBlank = "查清了，草稿也写好了。\n\n- **第一点**：原因已定位。\n- **第二点**：测试已补齐。\n\n还剩一件事需要确认。";
    expect(splitMessageBubbles(withLeadBlank)).toEqual([withLeadBlank]);
    expect(splitMessageBubbles(reply)).toEqual([reply]);
    const withFence = "示例：\n\n```python\na = 1\n\nb = 2\n```\n\n收尾一句。";
    expect(splitMessageBubbles(withFence)).toEqual([
      "示例：",
      "```python\na = 1\n\nb = 2\n```",
      "收尾一句。",
    ]);
    expect(splitMessageBubbles("段一\n\n段二", true)).toEqual(["段一\n\n段二"]);
    expect(splitMessageBubbles("1\n\n2\n\n3\n\n4\n\n5\n\n6")).toEqual(["1", "2", "3", "4\n\n5\n\n6"]);
  });

  it("keeps structured blocks separate from lists and headings attached to their content", () => {
    const nested = "- item\n\n  + child\n\nSummary";
    expect(splitMessageBubbles(`${nested}\n\nNext`)).toEqual([nested, "Next"]);
    for (const block of ["~~~ts\n- example\n\nmore\n~~~", "| A |\n| - |\n| B |", "> quote"]) {
      expect(splitMessageBubbles(`- item\n\n${block}\n\n1. next`)).toEqual(["- item", block, "1. next"]);
    }
    expect(splitMessageBubbles("- item\n\n# Heading\n\nBody\n\nNext")).toEqual(["- item", "# Heading\n\nBody", "Next"]);
    expect(splitMessageBubbles("# Heading\n\n- item\n\nBody\n\nNext")).toEqual(["# Heading\n\n- item\n\nBody", "Next"]);
  });

  it("uses thematic breaks as hard bubble boundaries", () => {
    const text = "---\n\nFirst\n\n***\n___\n- item\n---\n- next\n<hr />\nLast\n\n- - -";
    expect(splitMessageBubbles(text)).toEqual(["First", "- item", "- next", "Last"]);
    expect(splitMessageBubbles("A\n***\nB\n\n___\n\nC", false, 2)).toEqual(["A", "B\n\nC"]);
    expect(splitMessageBubbles("A\n***\nB", false, 1)).toEqual(["A\n\nB"]);
    expect(splitMessageBubbles("---\n\n* * *\n\n<hr>")).toEqual([]);
    expect(splitMessageBubbles("A\n\n> ---\n>\n> ***\n\nB")).toEqual(["A", "B"]);
    expect(splitMessageBubbles("A\n\n>\n> ---\n>\n\nB")).toEqual(["A", "B"]);
    expect(splitMessageBubbles("---\nStatus: OK\n\n- ~~~yaml\n  key: a\n  ---\n  key: b\n  ~~~\n\n---"))
      .toEqual(["Status: OK\n\n- ~~~yaml\n  key: a\n  ---\n  key: b\n  ~~~"]);
    expect(splitMessageBubbles("1. ---\n- ***\n- <hr>")).toEqual([]);
    expect(splitMessageBubbles("---\nStatus: OK\n\n| A | B |\n|---|---|\n| 1 | 2 |\n\n---\n\nDone"))
      .toEqual(["Status: OK", "| A | B |\n|---|---|\n| 1 | 2 |", "Done"]);
    expect(splitMessageBubbles("---\nResult: OK\n\nTitle\n---\nBody")).toEqual(["Result: OK", "Title\n---\nBody"]);
    for (const block of [
      "---\ntitle: Example\ntags:\n  - alpha\n  - beta\nauthor:\n  name: Example\n---",
      "~~~text\n    ~~~\n---\nrest\n~~~", "• ~~~yaml\n  # comment\n  ---\n  key: value\n  ~~~",
      "- Title\n  ---", "> Title\n> ---", "- - ~~~yaml\n    ---\n    key: value\n    ~~~",
      "Title\n---", "| A | B |\n|---|---|\n| x | y |",
      "```yaml\n---\n\n***\n<hr>\n```", "---\ntitle: Example\n\ntags: []\n---",
    ]) {
      expect(splitMessageBubbles(block + "\n\n___\n\nNext")).toEqual([block, "Next"]);
    }
  });

  it("keeps the attachment ID when the preview is just a divider", () => {
    const t = setup();
    startAgent(t.board, { name: "lead", text: "go", model: "claude-code/opus" });
    const link = { kind: "link", ref: "https://example.org" };
    const sent = t.call("lead", "send_message", { text: "---", attached_outputs: [link] });
    expect(sent.text).toContain("Sent interim msg_1.");
    expect(t.board.userMessages("lead")).toMatchObject([{ id: "msg_1", attached_outputs: [link] }]);
  });

  it("P1-6: strips <agentix-reminder> and <sent-at> while preserving user-pasted <system-reminder>", () => {
    expect(validateSuggestedReplies(["好，发吧", "这条建议回复超过了二十四个字的上限应该会被直接过滤掉", "bad\nline", "bad `code`", "再改改", "好，发吧", "第三条", "第四条"])).toEqual([
      "好，发吧",
      "再改改",
      "第三条",
    ]);
    const wrapped = "请看这段日志：<system-reminder>user pasted literal</system-reminder>\n\n<sent-at>2026-12-18 13:47 (Asia/Shanghai), iPhone</sent-at>\n<agentix-reminder>Plain text is not delivered.</agentix-reminder>";
    expect(stripHiddenBlocks(wrapped)).toBe("请看这段日志：<system-reminder>user pasted literal</system-reminder>");
  });

  it("keeps widgets and decision cards together even at the highest bubble limit", () => {
    const t = setup();
    startAgent(t.board, { name: "lead", text: "go", model: "claude-code/opus" });
    t.board.policies.maxBubbles = 6;
    const text = "First\n\nSecond";
    const widget = { type: "ui-card", widget_code: "<ui-card>Data</ui-card>" };
    expect(t.call("lead", "post_widget", { text, widget }).text).toContain("Sent interim msg_1.");
    const decision = { question: text, options: [{ label: "A" }, { label: "B" }], recommended: 0, reason: "Cost" };
    expect(t.call("lead", "request_decision", decision).text).toContain("Sent interim msg_2.");
    expect(t.board.userMessages("lead").map(m => m.text)).toEqual([text, text]);
  });

  it("applies the current bubble cap and retains edit targets after a policy change", () => {
    const t = setup();
    startAgent(t.board, { name: "lead", text: "go", model: "claude-code/opus" });
    const text = "A\n\nB\n\nC\n\nD\n\nE";
    t.board.policies.maxBubbles = 1;
    expect(t.call("lead", "send_message", { text }).text).toContain("Sent interim msg_1.");
    t.board.policies.maxBubbles = 6;
    expect(t.call("lead", "send_message", { text }).text).toContain("msg_2, msg_3, msg_4, msg_5, msg_6 (5 bubbles)");
    t.board.policies.maxBubbles = 1;
    expect(t.call("lead", "update_message", { message_id: "msg_6", text: "Edited" }).isError).toBe(false);
    expect(t.board.userMessages("lead").map(m => m.text)).toEqual([text, "A", "B", "C", "D", "Edited"]);
    t.board.policies.holdingQuietMinutes = 3;
    t.board.policies.holdingMaxMinutes = 12;
    expect(t.call("lead", "no_reply_needed", { reason: "holding_updates" }).text).toMatch(/3 min.*12 min/);
  });

  it("send_message, update_message, and P2-1 card/attachment/byte limits work end to end", () => {
    const t = setup(2);
    startAgent(t.board, { name: "lead", text: "总结进展", model: "claude-code/opus" });
    t.board.receive("mac", { type: "session", agent: "lead", session_id: "s-lead" });
    t.call("lead", "spawn", { id: "worker-a", name: "Worker A", channel: "work", brief_title: "Work", brief: "do work", repo: "none" });
    t.board.receive("mac", { type: "session", agent: "worker-a", session_id: "s-wa" });

    // Interim message: no endTurn meta, outcome = interim_sent.
    const interim = t.call("lead", "send_message", {
      text: "收到，我先核对一下。",
      referenced_agent_ids: ["@worker-a", "worker-a"],
    });
    expect(interim.isError).toBe(false);
    expect(interim._meta).toBeUndefined();
    expect(interim.text).toContain("Sent interim msg_1");
    expect(t.board.agent("lead")!.turn_outcome).toBe("interim_sent");

    // Final multi-bubble message with attachments/chips: returns _meta["claude/endTurn"] = true.
    const finalRes = t.call("lead", "send_message", {
      text: "核对完了。\n\n还有一处需要确认。",
      last_message: true,
      referenced_agent_ids: ["Worker A"],
      suggested_replies: ["直接合入", "先等等"],
      attached_outputs: [
        { kind: "link", ref: "https://example.com/pr/1", title: "PR #1" },
        { kind: "file", ref: "/home/user/report.md", title: "Report" },
      ],
    });
    expect(finalRes.isError).toBe(false);
    expect(finalRes._meta).toEqual({ "claude/endTurn": true });
    expect(finalRes.text).toContain("msg_2, msg_3 (2 bubbles)");
    expect(t.board.agent("lead")!.turn_outcome).toBe("answered");

    // P2-1 validation: reject >6 attachments, relative file path, unknown card_design key, >2048B update with card, >32KB card.
    const sevenFiles = Array.from({ length: 7 }, (_, i) => ({ kind: "file", ref: `/tmp/f${i}.txt` }));
    expect(t.call("lead", "send_message", { text: "too many", attached_outputs: sevenFiles }).isError).toBe(true);
    expect(t.call("lead", "send_message", { text: "rel file", attached_outputs: [{ kind: "file", ref: "relative/path.txt" }] }).isError).toBe(true);
    expect(t.call("lead", "send_message", { text: "bad design", card_design: { unknownKey: "x" } }).isError).toBe(true);

    // update_message enforces ownership and 2048B card text cap.
    expect(t.call("worker-a", "update_message", { message_id: "msg_3", text: "hijack" }).isError).toBe(true);
    const card = {
      blocks: [
        { type: "header", text: "确认合入" },
        { type: "time", iso: "2026-12-18T18:00:00+08:00", style: "countdown" },
        { type: "actions", elements: [{ type: "button", id: "merge", label: "合入 PR", done_label: "已合入", style: "primary" }] },
      ],
    };
    expect(t.call("lead", "update_message", { message_id: "msg_3", text: "x".repeat(2100), card }).isError).toBe(true);
    const hugeBlocks = Array.from({ length: 8 }, () => ({ type: "section", text: "a".repeat(4800) }));
    expect(t.call("lead", "update_message", { message_id: "msg_3", card: { blocks: hugeBlocks } }).isError).toBe(true);

    t.sql.exec("UPDATE user_messages SET card=?, card_design=? WHERE id='msg_3'", JSON.stringify(card), '{"theme":"warm"}');
    expect(t.call("lead", "update_message", { message_id: "msg_3", text: "\u00e9".repeat(1025) }).isError).toBe(true);
    expect(t.call("lead", "update_message", { message_id: "msg_3", text: "\u00e9".repeat(1024) }).isError).toBe(false);
    const upd = t.call("lead", "update_message", { message_id: "msg_3", text: "Updated report." });
    expect(upd.isError).toBe(false);
    expect(upd._meta).toBeUndefined();
    const after = t.board.userMessages("lead").find((m) => m.id === "msg_3")!;
    expect(after.text).toBe("Updated report.");
    expect(after.card.blocks).toHaveLength(3);
  });

  it("keeps the first close through parallel calls and resets on a new board delivery", () => {
    const t = setup();
    startAgent(t.board, { name: "lead", text: "Start", model: "claude-code/opus" });
    const lead = () => t.board.agent("lead")!;
    expect(t.call("lead", "send_message", { text: "interim" }).isError).toBe(false);
    expect(lead().closed_at).toBeNull();
    expect(t.call("lead", "send_message", { text: "done", last_message: true }).isError).toBe(false);
    const closed = lead().closed_at;
    expect(closedTurnError(lead(), closed + 2999)).toBeUndefined();
    expect(t.call("lead", "no_reply_needed").isError).toBe(false);
    expect(lead().closed_at).toBe(closed);
    expect(closedTurnError(lead(), closed + 3000)?.isError).toBe(true);
    expect(closedTurnError({ ...lead(), machine: "external" }, closed + 3000)).toBeUndefined();
    const turn = lead().turn;
    t.board.say("lead", "Next");
    expect(lead().closed_at).toBe(closed);
    t.end("lead");
    expect(lead()).toMatchObject({ working: 1, turn: turn + 1, closed_at: null });
  });

  it("keeps a fast close when own_turn beats the direct acknowledgement", () => {
    const t = setup();
    const session_id = "local";
    const { name } = t.board.adopt("mac", { session_id });
    const reserved = t.board.reserveUserChat(session_id, "First")!;
    t.board.receive("mac", { type: "own_turn", session_id });
    expect(t.call(name, "send_message", { text: "Done", last_message: true }).isError).toBe(false);
    const closed = t.board.agent(name)!.closed_at;
    acceptDirectInput(t.board, reserved, { kind: "user", message_id: reserved.ref });
    expect(t.board.agent(name)!.turn_message_id).toBe(reserved.ref);
    t.board.receive("mac", { type: "step", session_id, role: "user", text: "First", key: "u1", message_id: reserved.ref });
    expect(closedTurnError(t.board.agent(name)!, closed + 3000)?.isError).toBe(true);
    t.board.receive("mac", { type: "step", session_id, role: "user", text: "Next", key: "u2" });
    expect(t.board.agent(name)!.closed_at).toBeNull();
  });

  it("distinguishes new direct and local inputs from echoes with the same turn number", () => {
    const t = setup();
    const session_id = "local";
    const { name } = t.board.adopt("mac", { session_id });
    const agent = () => t.board.agent(name)!;
    const close = () => {
      expect(t.call(name, "no_reply_needed").isError).toBe(false);
      t.tick(4000);
      expect(closedTurnError(agent(), t.now())?.isError).toBe(true);
    };
    t.board.receive("mac", { type: "own_turn", session_id });
    expect(agent()).toMatchObject({ working: 2, turn: 0 });
    close();
    const steer = t.board.reserveUserChat(session_id, "Continue")!;
    const item = { kind: "user", message_id: steer.ref, behind: true, turn_start: false };
    acceptDirectInput(t.board, steer, { ...item, queued: true });
    expect(agent().closed_at).not.toBeNull();
    acceptDirectInput(t.board, steer, item);
    expect(agent()).toMatchObject({ closed_at: null, turn_message_id: steer.ref });
    close();
    acceptDirectInput(t.board, steer, item);
    t.board.receive("mac", { type: "step", session_id, role: "user", text: "Continue", key: "u", message_id: steer.ref });
    t.board.receive("mac", { type: "session_held", session_id, held: true });
    expect(closedTurnError(agent(), t.now())?.isError).toBe(true);
    const wake = { type: "step", session_id, role: "wake", text: "Local wake", key: "w" } as const;
    t.board.receive("mac", wake);
    expect(agent()).toMatchObject({ closed_at: null, turn_message_id: "" });
    close();
    t.board.receive("mac", wake);
    expect(closedTurnError(agent(), t.now())?.isError).toBe(true);
    t.board.receive("mac", { type: "own_end", session_id, stop: "end_turn" });
    t.board.receive("mac", wake);
    expect(closedTurnError(agent(), t.now())?.isError).toBe(true);
    expect(agent().working).toBe(0);
    t.board.receive("mac", { type: "own_turn", session_id });
    expect(agent()).toMatchObject({ working: 2, turn: 0, closed_at: null });
  });

  it("Reply Gate bounces with [agentix] [System check], respects P1-1 ask_question re-arming, P1-3 taken clear, and P1-5 concurrent user step", () => {
    const t = setup(2);
    startAgent(t.board, { name: "lead", text: "帮我查一下", model: "claude-code/opus" });
    t.board.receive("mac", { type: "session", agent: "lead", session_id: "s-lead" });

    // 1. Ends turn with plain text only -> Reply Gate bounces with [agentix] [System check] and clears taken.
    t.board.receive("mac", { type: "step", agent: "lead", role: "assistant", text: "我写在了纯文本里" });
    t.end("lead");
    expect(t.board.agent("lead")!.working).toBe(1);
    expect(t.board.agent("lead")!.turn_nudge_count).toBe(1);
    expect(t.board.agent("lead")!.taken).toBeNull();
    expect(t.sent.at(-1).text.startsWith("[agentix] [System check]")).toBe(true);

    // P1-3: if Reply Gate bounce fails with undelivered=true, it must NOT rewind old taken/inbox.
    t.end("lead", "error", "connection refused", true);
    expect(t.sql.exec("SELECT count(*) AS n FROM inbox WHERE agent = 'lead'").toArray()[0].n).toBe(0);

    // P1-1: ask_question holds while unanswered, then re-arms Reply Gate as soon as agent resumes generating.
    t.board.say("lead", "需要确认选项");
    t.board.receive("mac", { type: "step", agent: "lead", role: "tool", tool: "ask_question", text: "A or B?" });
    expect(t.board.agent("lead")!.turn_outcome).toBe("held");
    // User answered ask_question in the same turn and agent wrote plain text without calling send_message:
    t.board.receive("mac", { type: "step", agent: "lead", role: "assistant", text: "好的我按 A 处理完了" });
    expect(t.board.agent("lead")!.turn_outcome).toBe("pending");
    t.end("lead");
    expect(t.board.agent("lead")!.working).toBe(1);
    expect(t.sent.at(-1).text).toContain("[agentix] [System check]");

    // P1-5: concurrent user step arriving after send_message(last_message=true) before turn_end does NOT trigger false Reply Gate.
    const ok = t.call("lead", "send_message", { text: "已处理完毕", last_message: true });
    expect(ok.isError).toBe(false);
    expect(ok.text).toMatch(/This ends your turn—stop now without calling more tools\.$/);
    t.board.receive("mac", { type: "step", session_id: "s-lead", role: "user", text: "顺便再看一个" });
    const sendsBeforeEnd = t.sent.length;
    t.end("lead");
    expect(t.sent.length).toBe(sendsBeforeEnd);
    expect(t.board.agent("lead")!.working).toBe(0);

    // Regression: two consecutive own_turn rounds — round 1 closes with send_message(last_message=true),
    // round 2 arrives via own_turn (which does not increment `turn`) and forgets send_message -> Reply Gate MUST still fire!
    t.board.receive("mac", { type: "own_turn", session_id: "s-lead" });
    expect(t.call("lead", "send_message", { text: "第一轮答复", last_message: true }).isError).toBe(false);
    t.board.receive("mac", { type: "own_end", session_id: "s-lead", stop: "end_turn" });
    expect(t.board.agent("lead")!.working).toBe(0);

    t.board.receive("mac", { type: "own_turn", session_id: "s-lead" });
    t.board.receive("mac", { type: "step", session_id: "s-lead", role: "user", text: "第二轮问题" });
    t.board.receive("mac", { type: "step", session_id: "s-lead", role: "assistant", text: "忘了调 send_message" });
    t.board.receive("mac", { type: "own_end", session_id: "s-lead", stop: "end_turn" });
    expect(t.board.agent("lead")!.working).toBe(1);
    expect(t.sent.at(-1).text).toContain("[agentix] [System check]");

    // Regression (duet-messaging#65 / #75): an adopted own_turn on an already-closed idle agent
    // must set turn_outcome='idle' (never firing a false [System check]), while a genuine new user
    // step arriving during that adopted turn MUST still re-arm Reply Gate.
    const quiet = t.call("lead", "no_reply_needed", { reason: "duplicate" });
    expect(quiet.isError).toBe(false);
    expect(quiet.text).toMatch(/^Confirmed \(no_reply_needed: duplicate\)\. Stop now without calling more tools\.$/);
    t.end("lead");
    expect(t.board.agent("lead")!.working).toBe(0);
    const sentBeforeAdopt = t.sent.length;
    t.board.receive("mac", { type: "own_turn", session_id: "s-lead", adopted: true });
    expect(t.board.agent("lead")!.turn_outcome).toBe("idle");
    t.board.receive("mac", { type: "own_end", session_id: "s-lead", stop: "end_turn" });
    expect(t.board.agent("lead")!.working).toBe(0);
    expect(t.sent.length).toBe(sentBeforeAdopt);

    // Genuine user step arriving mid-adopted-turn re-arms Reply Gate (not blocked by stale 'no_reply').
    t.board.receive("mac", { type: "own_turn", session_id: "s-lead", adopted: true });
    t.board.receive("mac", { type: "step", session_id: "s-lead", role: "user", text: "中途追问" });
    expect(t.board.agent("lead")!.turn_outcome).toBe("pending");
    t.board.receive("mac", { type: "step", session_id: "s-lead", role: "assistant", text: "纯文本忘了发工具" });
    t.board.receive("mac", { type: "own_end", session_id: "s-lead", stop: "end_turn" });
    expect(t.board.agent("lead")!.working).toBe(1);
    expect(t.sent.at(-1).text).toContain("[agentix] [System check]");

    // Adopted own_turn preserves 'held' when the agent is waiting on ask_question.
    expect(t.call("lead", "no_reply_needed", { reason: "duplicate" }).isError).toBe(false);
    t.end("lead");
    t.board.say("lead", "选一下");
    t.board.receive("mac", { type: "step", agent: "lead", role: "tool", tool: "ask_question", text: "A or B?" });
    t.end("lead");
    expect(t.board.agent("lead")!.turn_outcome).toBe("held");
    t.board.receive("mac", { type: "own_turn", session_id: "s-lead", adopted: true });
    expect(t.board.agent("lead")!.turn_outcome).toBe("held");
    t.board.receive("mac", { type: "own_end", session_id: "s-lead", stop: "end_turn" });
    expect(t.board.agent("lead")!.working).toBe(0);
  });

  it("P1-2: holding_updates slides 1-min quiet window, delivers privately without waking subscribers, and clears on kill()", () => {
    const t = setup(2);
    startAgent(t.board, { name: "lead", text: "盯一下", model: "claude-code/opus" });
    t.board.receive("mac", { type: "session", agent: "lead", session_id: "s-lead" });
    t.call("lead", "spawn", { id: "watcher", name: "Watcher", channel: "lead", brief_title: "Watch", brief: "watch", repo: "none" });
    t.board.receive("mac", { type: "session", agent: "watcher", session_id: "s-w" });
    t.end("watcher");
    t.call("watcher", "subscribe", { channel: "lead" });

    const nr = t.call("lead", "no_reply_needed", { reason: "holding_updates" });
    expect(nr.isError).toBe(false);
    expect(nr._meta).toEqual({ "claude/endTurn": true });
    t.end("lead");

    // User sends msg 1 at t0 -> holding_due = t0 + 60s.
    t.board.receive("mac", { type: "step", session_id: "s-lead", role: "user", text: "第一句" });
    const due1 = Number(t.board.agent("lead")!.holding_due);
    t.call("lead", "no_reply_needed", { reason: "nothing_to_add" });
    t.board.receive("mac", { type: "own_end", session_id: "s-lead", stop: "end_turn" });

    // 45s later user sends msg 2 -> quiet window MUST slide forward past due1!
    t.tick(45_000);
    t.board.receive("mac", { type: "step", session_id: "s-lead", role: "user", text: "第二句" });
    const due2 = Number(t.board.agent("lead")!.holding_due);
    expect(due2).toBeGreaterThan(due1 + 30_000);
    t.call("lead", "no_reply_needed", { reason: "nothing_to_add" });
    t.board.receive("mac", { type: "own_end", session_id: "s-lead", stop: "end_turn" });

    // Settle watcher from earlier user messages so watcher is idle right before due().
    while (t.board.agent("watcher")!.working) {
      t.call("watcher", "no_reply_needed", { reason: "nothing_to_add" });
      t.end("watcher");
    }
    expect(t.board.agent("watcher")!.working).toBe(0);

    // Advance past due2 -> due() wakes ONLY lead privately (no public post, watcher stays idle!).
    const postsBefore = t.sql.exec("SELECT count(*) AS n FROM posts").toArray()[0].n;
    const watcherSendsBefore = t.sent.filter((m) => m.agent === "watcher").length;
    t.tick(65_000);
    t.board.due();
    expect(t.sql.exec("SELECT count(*) AS n FROM posts").toArray()[0].n).toBe(postsBefore);
    expect(t.sent.at(-1).agent).toBe("lead");
    expect(t.sent.at(-1).text).toContain("holding_updates timer fired");
    expect(t.sent.filter((m) => m.agent === "watcher").length).toBe(watcherSendsBefore);
    expect(t.board.agent("watcher")!.working).toBe(0);

    // kill() clears holding_due and holding_max so due() never wakes a killed agent.
    t.call("lead", "no_reply_needed", { reason: "holding_updates" });
    t.end("lead");
    expect(Number(t.board.agent("lead")!.holding_due)).toBeGreaterThan(0);
    t.board.kill(t.board.agent("lead")!);
    expect(Number(t.board.agent("lead")!.holding_due)).toBe(0);
    expect(Number(t.board.agent("lead")!.holding_max)).toBe(0);
    const sendsAfterKill = t.sent.length;
    t.tick(15 * 60_000);
    t.board.due();
    expect(t.sent.length).toBe(sendsAfterKill);
  });

  it("recognizes an imported user_message as visible and indexes its bubble text in search", async () => {
    const item = {
      id: "t1",
      kind: "tool",
      ts: 1700000000,
      tool: {
        name: "user_message",
        status: "done",
        msg: { ids: ["msg_1"], head_id: "msg_1", bubbles: ["关键排查结论：token 过期"], last_message: true },
      },
    };
    expect(isVisiblePageItem(item)).toBe(true);
    expect(isVisiblePageItem({ id: "ev:1", kind: "event", event: "compacted", text: "上下文已压缩" })).toBe(true);
    expect(isVisiblePageItem({ id: "t1r", kind: "tool", tool: { name: "user_message", status: "running" } })).toBe(false);
    expect(isVisiblePageItem({ id: "t2", kind: "tool", tool: { name: "user_message", status: "failed" } })).toBe(false);
    expect(isVisiblePageItem({ id: "t3", kind: "tool", tool: { name: "no_reply_needed", status: "done" } })).toBe(false);

    const { hub } = await testHub();
    seedHistory(hub.board.sql, {
      machine: "cloud",
      id: "s1",
      summary: { id: "s1", title: "排错", updated: 100 },
      detail: { id: "s1", title: "排错" },
      items: [item],
    });
    const hits = await search(hub.board, { q: "token 过期" }, new AbortController().signal);
    expect(hits).toHaveLength(1);
    expect(hits[0].snippet).toContain("token 过期");
  });

  it("treats context_message_ids posts as binary user messages (turn_source=person, 2 Reply Gate bounces, parallel first-batch prompt) and deduplicates <sent-at> message_id on step", () => {
    const t = setup(2);
    startAgent(t.board, { name: "lead", text: "帮我查一下线上错误日志", model: "claude-code/opus" });
    t.end("lead");
    t.call("lead", "spawn", {
      id: "worker", name: "Worker", channel: "ops", brief_title: "排查", brief: "待命", repo: "none",
    });
    t.board.receive("mac", { type: "session", agent: "worker", session_id: "s-worker" });
    t.end("worker");
    // Activate explicit messaging on worker
    t.call("worker", "no_reply_needed", { reason: "nothing_to_add" });
    t.end("worker");

    // 1. Direct post citing Ada's message (lead#1) sets turn_source='person' and uses unified user-message wake header.
    const postRes = t.call("lead", "post", {
      channel: "ops", title: "查线上错误日志", text: "直接处理并回复", to: ["worker"], context_message_ids: ["lead#1"],
    });
    expect(postRes.isError).toBe(false);
    expect(t.board.agent("worker")!.turn_source).toBe("person");
    const wake = t.sent.filter((m) => m.type === "send" && m.agent === "worker").pop();
    expect(wake.person_turn).toBe(true);
    expect(wake.text).toContain("[Message from Ada]");
    expect(wake.text).toContain("reply to Ada here via send_message(last_message=true)");
    expect(wake.text).toContain("interim send_message");

    // 2. Reply Gate gives cited user-message turns 2 bounces (identical to direct user messages).
    const before1 = t.sent.length;
    t.end("worker");
    expect(t.sent.length).toBe(before1 + 1);
    expect(t.sent.at(-1).text).toContain("[System check]");
    const before2 = t.sent.length;
    t.end("worker");
    expect(t.sent.length).toBe(before2 + 1);
    expect(t.sent.at(-1).text).toContain("[System check]");
    const before3 = t.sent.length;
    t.end("worker");
    expect(t.sent.length).toBe(before3);
    expect(t.board.agent("worker")!.turn_outcome).toBe("not_given");

    // 3. extractSentAtMessageId extracts channel#n from <sent-at> (ignoring <agentix-handoff> and preferring the last tag)
    //    and prevents duplicate posts on step replay, including when runner strips <sent-at> and passes m.message_id explicitly.
    const rawUserStep = "帮我查一下线上错误日志\n\n<sent-at>2026-12-18 23:05 (Asia/Shanghai), Mac, message_id: lead#1</sent-at>\n<agentix-reminder>Plain text</agentix-reminder>";
    expect(extractSentAtMessageId(rawUserStep)).toBe("lead#1");
    expect(stripHiddenBlocks(rawUserStep)).toBe("帮我查一下线上错误日志");
    const handoffWithQuotedSentAt = "<agentix-handoff>\n<sent-at>2026-12-18 01:00 (Asia/Shanghai), Mac, message_id: old#9</sent-at>\n</agentix-handoff>\n\nQuoted <sent-at>2026-12-18 02:00 (Asia/Shanghai), Mac, message_id: fake#2</sent-at>\n\n<sent-at>2026-12-19 07:52 (Asia/Shanghai), iPhone, message_id: lead#1</sent-at>";
    expect(extractSentAtMessageId(handoffWithQuotedSentAt)).toBe("lead#1");
    const beforeCount = t.board.head("lead");
    t.board.receive("mac", { type: "step", agent: "lead", role: "user", text: rawUserStep, key: "u-dedup-1" });
    expect(t.board.head("lead")).toBe(beforeCount);

    // Real runner path: runner strips <sent-at> from item.text and echoes item.message_id on the step event.
    // Neither a duplicate post nor a duplicate subscriber wake should occur.
    t.call("worker", "subscribe", { channel: "lead", from: "ada" });
    t.sent.length = 0;
    t.board.receive("mac", {
      type: "step",
      agent: "lead",
      role: "user",
      text: "帮我查一下线上错误日志",
      message_id: "lead#1",
      key: "u-dedup-stripped",
    });
    expect(t.board.head("lead")).toBe(beforeCount);
    expect(t.sent).toHaveLength(0);

    // Cross-channel message_id (even if it exists in another channel) must NOT suppress recording in this agent's channel.
    const workerReserved = t.board.reserveUserChat(String(t.board.agent("worker")!.session_id), "worker 直发");
    expect(workerReserved?.ref).toBe("ops#3");
    t.board.receive("mac", {
      type: "step",
      agent: "lead",
      role: "user",
      text: "另一条发给 lead 的消息",
      message_id: workerReserved!.ref,
      key: "u-dedup-cross-channel",
    });
    expect(t.board.head("lead")).toBe(beforeCount + 1);

    // A step without a matching pre-recorded message_id still records normally.
    const freshStep = "第二条消息\n\n<sent-at>2026-12-18 23:06 (Asia/Shanghai), Mac</sent-at>";
    t.board.receive("mac", { type: "step", agent: "lead", role: "user", text: freshStep, key: "u-dedup-2" });
    expect(t.board.head("lead")).toBe(beforeCount + 2);
  });
});

it("rejects legacy fields even when paired with a valid edit and leaves the message intact", () => {
  const t = setup();
  startAgent(t.board, { name: "lead", text: "Choose", model: "claude-code/opus" });
  const options = [{ id: "a", label: "First" }, { id: "b", label: "Second" }];
  const card_design = { layout: "decision", answers: "buttons", options, pick_button_id: "a" };
  const card = { blocks: [{ type: "actions", elements: options }] };
  const send = (extra: object) => t.call("lead", "send_message", { text: "Choose", ...extra });
  expect(send({ card_design }).isError).toBe(true);
  expect(send({ card, card_design }).isError).toBe(true);
  expect(send({}).isError).toBe(false);
  const edit = (extra: object) => t.call("lead", "update_message", { message_id: "msg_1", ...extra });
  const before = t.board.userMessages("lead");
  const progress = { type: "progress", value: 1 };
  for (const extra of [
    { card }, { card_design }, { card_as_is: true }, { card_as_is: false }, { card_as_is: "true" },
    { card: null }, { card_design: null }, { card, card_design },
    { card_design: { ...card_design, options: options.slice().reverse() }, card_as_is: true },
    { card: { blocks: [progress, progress] }, card_as_is: true },
    { card: { blocks: Array(6).fill({ type: "context", text: "detail" }) } },
    { card: { blocks: Array(13).fill(progress) }, card_as_is: true },
  ]) {
    expect(edit(extra).isError).toBe(true);
    expect(edit({ text: "No partial edit", ...extra }).isError).toBe(true);
  }
  for (const text of [undefined, "  ", null, false, 42, {}, []]) expect(edit({ text }).isError).toBe(true);
  expect(t.board.userMessages("lead")).toEqual(before);
  expect(edit({ text: "x".repeat(2049) }).isError).toBe(false);
  expect(t.board.userMessages("lead")[0].text).toBe("x".repeat(2049));
});

it("edits only the preview without rewriting historical card bytes or scalar actions", () => {
  const t = setup();
  startAgent(t.board, { name: "lead", text: "Choose", model: "claude-code/opus" });
  const options = [{ id: " a ", label: " First " }, { id: "1", label: "1" }];
  const card = { blocks: [{ type: "actions", elements: [options[0], { id: 1, label: 1 }] }] };
  expect(t.call("lead", "send_message", { text: "Choose" }).isError).toBe(false);
  const stored = { card: JSON.stringify(card, null, 2), card_design: JSON.stringify({ options }, null, 2) };
  t.sql.exec("UPDATE user_messages SET card=?, card_design=? WHERE id='msg_1'", stored.card, stored.card_design);
  t.db.exec(`CREATE TRIGGER immutable_card BEFORE UPDATE OF card, card_design ON user_messages
    BEGIN SELECT RAISE(ABORT, 'rewrote historical card'); END`);
  expect(t.call("lead", "update_message", { message_id: "msg_1", text: "New preview" }).isError).toBe(false);
  expect(t.board.one("SELECT card, card_design FROM user_messages WHERE id='msg_1'")).toEqual(stored);
  expect(t.board.userMessages("lead")[0]).toMatchObject({ text: "New preview", card, card_design: { options } });
});

it("authorizes progress on real inputs and emits only successful send receipts", () => {
  const t = setup(2, 1);
  startAgent(t.board, { name: "lead", text: "check", model: "claude-code/opus" });
  expect(t.sent.at(-1)).toMatchObject({ type: "send", person_turn: true });
  t.board.receive("mac", { type: "session", agent: "lead", session_id: "main" });
  const events = () => t.sent.filter(m => m.type === "progress").map(m => m.event);
  t.board.receive("mac", { type: "step", agent: "lead", role: "tool", tool: "ask_question", text: "which?" });
  t.board.receive("mac", { type: "step", agent: "lead", role: "assistant", text: "ok" });
  expect(t.call("lead", "send_message", { text: "" }).isError).toBe(true);
  expect(events()).toEqual(["held", "resume"]);
  t.call("lead", "send_message", { text: "working", notify: false });
  t.call("lead", "send_message", { text: "done", last_message: true });
  expect(t.board.userMessages("lead").map(m => m.notify)).toEqual([false, true]);
  t.end("lead");
  t.board.say("lead", "[agentix] maintenance");
  expect(t.sent.at(-1).person_turn).toBeUndefined();
  t.call("lead", "no_reply_needed");
  t.end("lead");
  expect(events()).toEqual(["held", "resume", "interim", "answered"]);
  t.board.receive("mac", { type: "own_turn", session_id: "main" });
  const user = { type: "step", session_id: "main", role: "user" } as const;
  t.board.receive("mac", { ...user, text: "[agentix] <agentix-nudge>hidden</agentix-nudge>" });
  t.board.receive("mac", { ...user, text: "/compact" });
  t.board.receive("mac", { ...user, text: "another request" });
  t.call("lead", "no_reply_needed");
  expect(events()).toEqual(["held", "resume", "interim", "answered", "person", "no_reply"]);
});

it("publishes open IDs at turn end, protects ownership and records closures silently", () => {
  const t = setup();
  for (const name of ["lead", "child"]) {
    startAgent(t.board, { name, text: "Choose", model: "claude-code/opus" });
  }
  t.call("lead", "subscribe", { channel: "child", from: "child" });
  t.call("lead", "no_reply_needed");
  t.end("lead");
  const card = { question: "Which?", options: [{ label: "A", consequence: "Fast" }, { label: "B" }], recommended: 0, reason: "Time" };
  expect(t.call("child", "post_widget").text).toContain("<ui-card>");
  expect(t.board.userMessages("child")).toEqual([]);
  expect(t.call("child", "request_decision", card).isError).toBe(false);
  expect(t.call("lead", "request_decision", { ...card, revises_message_id: "msg_1" }).isError).toBe(true);
  expect(t.call("child", "request_decision", { ...card, revises_message_id: "msg_1", last_message: true }).isError).toBe(false);
  expect(t.sent.at(-1).text).not.toContain("Open decision");
  t.end("child");
  expect(t.board.agent("child")?.working).toBe(0);
  expect(t.sent.at(-1)).toMatchObject({ agent: "lead", text: expect.stringContaining("Open decision: msg_2") });
  expect(t.sent.at(-1).text).not.toContain("msg_1");
  expect(t.board.all("SELECT title FROM posts WHERE sender='child' AND chat_batch>0")).toEqual([{ title: "" }, { title: "" }]);
  expect(t.call("lead", "agents").text).toContain("open_decision: msg_2");
  for (const ids of [["msg_1"], ["msg_2", "msg_2"], ["msg_2", "msg_999"]]) {
    expect(t.call("lead", "send_message", { text: "Review", decision_ids: ids }).isError).toBe(true);
  }
  expect(t.board.userMessages("lead")).toEqual([]);
  expect(t.call("lead", "send_message", { text: "Review", decision_ids: ["msg_2"] }).isError).toBe(false);
  expect(t.board.userMessages("lead")[0].decision_ids).toEqual(["msg_2"]);
  expect(t.board.userMessages("child")[0].decision).toMatchObject({ status: "revised", revised_by: "msg_2" });
  expect(t.call("lead", "close_decision", { message_id: "msg_2" }).isError).toBe(true);
  const before = t.sent.length;
  const n = t.board.head("child");
  for (const patch of [{ chose: 0 }, { answer_message_id: "#2" }, { answer_message_id: "lead#1" }, { chose: 3, answer_message_id: "#1" }]) {
    expect(t.call("child", "close_decision", { message_id: "msg_2", ...patch }).isError).toBe(true);
  }
  expect(t.call("child", "close_decision", { message_id: "msg_2" }).isError).toBe(false);
  expect(t.board.head("child")).toBe(n);
  expect(t.sent).toHaveLength(before);
});

it("publishes neutral cards with supporting files and all reply gate exits", () => {
  const t = setup();
  startAgent(t.board, { name: "lead", text: "Compare", model: "claude-code/opus" });
  const output = { kind: "file", ref: "~/report.pdf", title: "Report" };
  const args = { question: "Which?", options: [{ label: "模".repeat(35) }, { label: "B" }], attached_outputs: [output] };
  expect(tools().find(tool => tool.name === "request_decision")!.inputSchema.required).toEqual(["question", "options"]);
  expect(t.call("lead", "request_decision", { ...args, recommended: 0 }).text).toContain("reason");
  expect(t.call("lead", "request_decision", { ...args, last_message: true, notify: false }).isError).toBe(false);
  const [message] = t.board.userMessages("lead");
  expect(message.attached_outputs).toEqual([output]);
  expect(message.card_design).not.toHaveProperty("pick_button_id");
  expect(message.notify).toBe(false);
  for (const kind of ["silent_turn", "interim_sent", "reply_errored"] as const) {
    const bounce = buildReplyGateBounce(kind, "User", "Invalid action");
    for (const name of ["send_message", "request_decision", "post_widget"]) expect(bounce).toContain(name + "(last_message=true)");
    if (kind === "reply_errored") expect(bounce).toContain("Invalid action");
  }
});
