import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { CodexSession } from "../src/engines/codex-session";
import { toolIO } from "../src/transcript/tool-io";
import { stepFrame, stepText, stepVersion } from "../src/link/env-ops";
import { applyPolicies } from "../src/policies";
import { swarmdPushBody } from "../src/store/notifications";
import { Store } from "../src/store/index";
import { onAcpNotify } from "../src/store/turns";
import { newStreamState } from "../src/transcript/shape";
import { extractCodexPlan } from "../src/text/tools";

function rollout() {
  const root = mkdtempSync(join(tmpdir(), "codex-exec-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const store = new Store({ agyDir: root, stateDir: root, readOnly: true });
  const filePath = join(root, "rollout.jsonl");
  const session = new CodexSession("demo", store.sessionBridge(), root);
  Object.assign(session, { filePath });
  const append = (payload: object, type = "response_item") => {
    appendFileSync(filePath, JSON.stringify({ type, timestamp: new Date().toISOString(), payload }) + "\n");
    session.readDb();
  };
  const exec = (input: string) => append({ type: "custom_tool_call", call_id: "c", name: "exec", input });
  const result = (output = "") => append({ type: "custom_tool_call_output", call_id: "c", output });
  const sent = (id: string, text: string, receipt: string, server = "agentix", notify = true, last_message = true) => append({
    type: "item_completed", item: {
      type: "McpToolCall", server, tool: "send_message", id, status: "completed",
      arguments: { text, last_message, notify }, result: { content: [{ type: "text", text: receipt }] },
    },
  }, "event_msg");
  store.sessions.set(session.id, session);
  return { store, session, exec, sent, result, append, filePath };
}

it("replays a mapped checklist and a wrapped send in one exec without evaluating the script", () => {
  const { session, exec, sent, result } = rollout();
  exec(`await tools.update_plan({plan:['Read','Test','Ship'].map(step=>({step,status:'completed'}))})
    text(await eval(load("helper"))("send_message",{text:load("reply")}))`);
  const receipt = "Sent msg_11, msg_12, msg_13, msg_14 (4 bubbles).";
  sent("exec-a", "One\n\nTwo\n\nThree\n\nFour", receipt);
  expect.soft(session.chatItems().some(i => i.tool?.msg?.head_id === "msg_11")).toBe(true);
  result(receipt);
  expect.soft(session.detail().progress).toMatchObject({ groups: [{ steps: ["Read", "Test", "Ship"].map(title => ({ title, status: "completed" })) }] });
  expect(session.detail().items).toMatchObject([
    { tool: { name: "update_steps", steps: [{ status: "done" }, { status: "done" }, { status: "done" }] } },
    { tool: { name: "user_message", status: "done", msg: { ids: ["msg_11", "msg_12", "msg_13", "msg_14"], bubbles: ["One", "Two", "Three", "Four"] } } },
  ]);
  for (const item of session.dbItems) expect(session.fullItem(item.id)?.tool.name).toBe(item.tool.name);
});

it("uses each nested receipt once even when the exec returns no text", () => {
  const { session, exec, sent, result } = rollout();
  exec(`await tools.update_plan({plan:[{step:'Read',status:'in_progress'}]})
    await tools.mcp__agentix__send_message({text:load('message')})`);
  sent("exec-b", "Other", "Sent msg_99.", "other");
  sent("exec-c", "Actual", "Sent msg_2.");
  sent("exec-c", "Actual", "Sent msg_2.");
  sent("exec-d", "More", "Sent msg_3.");
  result();
  expect(session.chatItems().filter(i => i.tool?.steps)).toHaveLength(1);
  expect(session.chatItems().flatMap(i => i.tool?.msg?.ids ?? [])).toEqual(["msg_2", "msg_3"]);
});

it("supports literal index maps but rejects dynamic expressions", () => {
  const plan = (expr: string) => extractCodexPlan({ input: `tools.update_plan({plan:['A','B'].map((step,i)=>({step,status:${expr}}))})` });
  const expected = { plan: [{ step: "A", status: "in_progress" }, { step: "B", status: "pending" }] };
  expect(plan('i?"pending":"in_progress"')).toEqual(expected);
  expect(plan('["in_progress","pending"][i]')).toEqual(expected);
  expect(plan("load('dynamic')")).toBeNull();
});

it("uses evaluated ACP entries for a dynamic plan only during its prompt", () => {
  const { store, session, exec, result } = rollout();
  session.stream = newStreamState(1);
  exec("await tools.update_plan({plan:load('steps')})");
  result();
  session.flushItems(true);
  const now = vi.spyOn(session.bridge, "now").mockReturnValue(10);
  const notify = (update: object) => {
    onAcpNotify(store, "session/update", { sessionId: session.id, update });
    session.flushItems(false);
  };
  notify({ sessionUpdate: "plan", entries: [{ content: "Run", status: "in_progress" }] });
  expect(session.detail().progress).toMatchObject({ groups: [{ steps: [{ title: "Run", status: "working" }] }] });
  notify({ sessionUpdate: "plan_update", plan: { type: "items", entries: [{ content: "Run", status: "completed" }] } });
  expect(session.detail().progress).toMatchObject({ groups: [{ steps: [{ title: "Run", status: "completed" }] }] });
  now.mockReturnValue(11);
  notify({ sessionUpdate: "plan_update", plan: { type: "items", entries: [{ content: "Run", status: "completed" }] } });
  session.stream = newStreamState(2);
  session.flushItems(false);
  expect(store.events.since(0)).toMatchObject([
    { type: "progress", progress: { groups: [{ steps: [{ status: "working" }] }] } },
    { type: "progress", progress: { groups: [{ steps: [{ status: "completed" }] }] } },
    { type: "progress", progress: null },
  ]);
  expect(session.detail().progress).toBeNull();
});

it("does not turn a rejected send into a successful message when the cell succeeds", () => {
  const { session, exec, sent, result } = rollout();
  exec("await tools.mcp__agentix__send_message({text:'Unsent'})");
  sent("exec-e", "Unsent", "Invalid arguments");
  result();
  expect(session.chatItems()[0].tool.status).toBe("failed");
});

it("keeps both literal calls in older rollouts without structured receipts", () => {
  const { session, exec, result } = rollout();
  exec(`await tools.update_plan({plan:[{step:"Test",status:"completed"}]})
    await tools.mcp__agentix__send_message({text:"Ready"})`);
  result("Sent msg_42.");
  expect(session.chatItems().map(i => i.tool.name)).toEqual(["update_steps", "user_message"]);
  expect(session.chatItems()[1].tool.msg.ids).toEqual(["msg_42"]);
  expect(session.detail().items).toMatchObject([{ id: "s1p" }, { id: "s1" }]);
});

it("keeps the live plan out of streaming and queued items and removes only the matching plan", () => {
  const { session } = rollout();
  session.stream = newStreamState(1);
  session.turn = true;
  const wake = vi.spyOn(session.bridge, "wake");
  session.notePlan({ sessionUpdate: "plan_update", plan: { planId: "tasks", entries: [{ content: "Read", status: "pending" }] } });
  expect.soft(wake).toHaveBeenCalledOnce();
  expect(session.chatItems()).toEqual([]);
  session.pending.push({ id: "live50", ord: 2050000050, kind: "user", text: "Later", queued: true });
  expect.soft(session.detail().items).toMatchObject([{ id: "live50" }]);
  session.chunk("thought", "Checking");
  expect.soft(session.detail().items).toMatchObject([{ kind: "thought" }, { id: "live50" }]);
  session.notePlan({ sessionUpdate: "plan_removed", planId: "markdown" });
  expect.soft(session.detail().progress).not.toBeNull();
  session.notePlan({ sessionUpdate: "plan_removed", planId: "tasks" });
  expect(session.detail().progress).toBeNull();
});

it("keeps later tools and reasoning at the tail and restores recorded progress on removal", () => {
  const { store, session, exec, result, append } = rollout();
  exec("await tools.update_plan({plan:[{step:'Read',status:'completed'}]})");
  result();
  session.flushItems(true);
  const recorded = session.detail().progress;
  expect(recorded).toMatchObject({ groups: [{ steps: [{ title: "Read" }] }] });
  session.stream = newStreamState(1);
  session.notePlan({ sessionUpdate: "plan", entries: [{ content: "Test", status: "in_progress" }] });
  session.flushItems(false);
  exec("text(1)");
  result();
  expect(session.chatItems().at(-1)?.id).toBe("s2");
  append({ type: "reasoning", summary: [{ text: "Checking" }] });
  session.flushItems(false);
  expect(session.chatItems().at(-1)?.id).toBe("s3t");
  expect(session.detail(1).items).toMatchObject([{ id: "s3t" }]);
  expect(session.detail(1).progress).toMatchObject({ groups: [{ steps: [{ title: "Test" }] }] });
  session.notePlan({ sessionUpdate: "plan_removed" });
  session.flushItems(false);
  expect(session.detail().progress).toEqual(recorded);
  expect(store.events.since(0)).toMatchObject([
    { type: "progress" }, { type: "items", upsert: [{ id: "s2" }, { id: "s3t" }] },
    { type: "progress", progress: recorded },
  ]);
});

it("does not duplicate a parallel top-level MCP call inside exec", () => {
  const { session, exec, sent, result, append } = rollout();
  exec("text(1)");
  append({ type: "function_call", name: "mcp__agentix__send_message", call_id: "direct", arguments: '{"text":"Ready"}' });
  sent("direct", "Ready", "Sent msg_500.");
  append({ type: "function_call_output", call_id: "direct", output: "Sent msg_500." });
  result();
  expect(session.chatItems().flatMap(i => i.tool?.msg?.ids ?? [])).toEqual(["msg_500"]);
});

it("waits for the actual receipt after an exec yields", () => {
  const { session, exec, sent, result, append } = rollout();
  exec("await tools.mcp__agentix__send_message({text:'Ready'})");
  result("Script running with cell ID a:1\nWall time 0.1 seconds");
  append({ type: "custom_tool_call", name: "wait", call_id: "w", input: '{"cell_id":"a:1"}' });
  sent("exec-y", "Ready", "Sent msg_600.");
  append({ type: "custom_tool_call_output", call_id: "w", output: "Script completed" });
  expect(session.chatItems().filter(i => i.tool?.name === "user_message" && i.tool.status === "done")
    .map(i => i.tool.msg.ids)).toEqual([["msg_600"]]);
});

it("preserves nested updates, cards, empty arguments and transport failures", () => {
  const { session, exec, result, append } = rollout();
  exec("await helper()");
  const call = (tool: string, args?: unknown, error?: string) => append({ type: "item_completed", item: {
    type: "McpToolCall", server: "agentix", tool, arguments: args, status: error ? "failed" : "completed",
    ...(error ? { error: { message: error } } : { result: { content: [{ text: "Sent msg_8." }] } }),
  } }, "event_msg");
  const card = { blocks: [{ type: "context", text: "Sample" }] };
  call("send_message", JSON.stringify({ text: "Ready", card }));
  call("update_message", { message_id: "msg_8", text: "Updated" });
  call("no_reply_needed");
  call("send_message", { text: "Lost" }, "Transport error");
  result();
  expect(session.chatItems().slice(1).map(i => i.tool)).toMatchObject([
    { name: "user_message", msg: { card } }, { name: "update_message", msg: { message_id: "msg_8" } },
    { name: "no_reply_needed" }, { status: "failed", output: "Transport error" },
  ]);
});

it("does not publish a checklist when a combined cell throws before the plan call", () => {
  const { session, exec, append } = rollout();
  exec(`throw Error(); await tools.update_plan({plan:[{step:"Test",status:"completed"}]})
    await tools.mcp__agentix__send_message({text:"Ready"})`);
  expect.soft(session.detail().progress).toBeNull();
  append({ type: "custom_tool_call_output", call_id: "c", is_error: true, output: "Error" });
  expect(session.detail().progress).toBeNull();
});

it("replays indexed progress with an explanation and multiple comparisons", () => {
  const input = `tools.update_plan({explanation:"Next", plan:['A','B','C'].map((step,i)=>({
    step, status:i<1?'completed':i===1?'in_progress':'pending'
  }))})`;
  expect(extractCodexPlan({ input })).toEqual({ plan: [
    { step: "A", status: "completed" }, { step: "B", status: "in_progress" }, { step: "C", status: "pending" },
  ] });
});

it("keeps a receipt arriving between yield and wait without carrying it across turns", () => {
  const { session, exec, sent, result, append } = rollout();
  exec("await helper()");
  result("Script running with cell ID a:2");
  sent("exec-late", "Ready", "Sent msg_601.");
  append({ type: "task_complete" }, "event_msg");
  sent("exec-stale", "Old", "Sent msg_602.");
  expect(session.chatItems().flatMap(i => i.tool?.msg?.ids ?? [])).toEqual(["msg_601"]);
});

it("follows a shell completion even with unchanged summary and recovers both ends before clipping", () => {
  const { session, append, store } = rollout();
  onTestFinished(() => store.telemetry.close());
  const args = { cmd: "run checks" };
  const call = { type: "function_call", name: "exec_command", arguments: JSON.stringify(args) };
  const output = "start" + "😀".repeat(70000) + "end";
  for (const call_id of ["first", "second"]) {
    append({ ...call, call_id });
    const running = session.chatItems().at(-1)!;
    const version = stepVersion(running);
    append({ type: "function_call_output", call_id, output: JSON.stringify({ output, metadata: { exit_code: 7 } }) });
    const item = session.chatItems().at(-1)!;
    expect(stepVersion(item)).not.toBe(version);
    const frame = stepFrame(session, item, stepText(item));
    expect(frame.tool_io).toMatchObject({ input: "run checks", exit_code: 7 });
    expect(frame.tool_io?.output).toMatch(/^start😀+\n…\n😀+end$/u);
    expect(Buffer.byteLength(frame.tool_io!.output!)).toBeLessThanOrEqual(2048);
    expect(item.tool.io).toBeUndefined();
  }
});

it("selects file paths without retaining unrelated inputs and preserves reported zero", () => {
  expect(toolIO({ file_path: "src/main.ts", content: "body", toolSummary: "edit" }, undefined, "ok"))
    .toEqual({ input: "src/main.ts", output: "ok" });
  expect(toolIO({}, "ls", "ok", { exitCode: 0 }).exit_code).toBe(0);
  expect(toolIO({}, "ls", "Exit code 2\nfailed").exit_code).toBe(2);
  expect(toolIO({}, "cat log", "nested\nExit code: 3").exit_code).toBeUndefined();
});

it("previews long commands without constructing UI details and keeps web searches", () => {
  const { session, append, store } = rollout();
  onTestFinished(() => store.telemetry.close());
  const cmd = "start" + "a".repeat(70000) + "end";
  append({ type: "function_call", name: "exec_command", arguments: JSON.stringify({ cmd }), call_id: "long" });
  append({ type: "function_call_output", call_id: "long", output: "Wall time: 0.1 seconds\nProcess exited with code 1\nOutput:\nhello" });
  const item = session.chatItems().at(-1)!;
  const tool = session.fullItem(item.id, "board")?.tool;
  expect.soft(tool.io.input.endsWith("end")).toBe(true);
  expect.soft(tool.io.exit_code).toBe(1);
  expect.soft(Object.keys(tool)).toEqual(["io"]);
  const query = "query ".repeat(50).trim();
  append({ type: "web_search_call", status: "completed", action: { type: "search", query } });
  const search = session.chatItems().at(-1)!;
  expect(stepFrame(session, search, stepText(search)).tool_io).toEqual({ input: query });
});

it("keeps sensitive reads local while retaining ordinary file previews", () => {
  const { session, append, store } = rollout();
  onTestFinished(() => store.telemetry.close());
  for (const file_path of ["~/.env", "project/runtime.env", ".env.local", "cert.pem", "server.key", ".ssh/id_rsa", "id_ed25519_work"]) {
    append({ type: "function_call", name: "Read", arguments: JSON.stringify({ file_path }), call_id: file_path });
    append({ type: "function_call_output", call_id: file_path, output: "local fixture" });
    const item = session.chatItems().at(-1)!;
    expect(session.fullItem(item.id)?.tool.output).toBe("local fixture");
    expect.soft(stepFrame(session, item, stepText(item)).tool_io).toEqual({ input: file_path });
  }
  expect(toolIO({ Path: "src/env.ts" }, undefined, "ok").output).toBe("ok");
  expect(toolIO({}, "cat .env", "local fixture").output).toBeUndefined();
});

it("replays decisions and multiple widgets from the same cell after reopening the rollout", () => {
  const { session, store, exec, append, result, filePath } = rollout();
  const call = (tool: string, args: object, n: number) => append({
    type: "item_completed", item: {
      type: "McpToolCall", server: "agentix", tool, id: "exec-" + n, status: "completed",
      arguments: args, result: { content: [{ type: "text", text: "Sent interim msg_" + n + "." }] },
    },
  }, "event_msg");
  exec("await tools.mcp__agentix__post_widget(load('args'))");
  const widget = { type: "ui-card", widget_code: "<ui-card>One</ui-card>" };
  const visual = { type: "visualize", widget_code: "<svg>" + " ".repeat(12000) + "</svg>" };
  call("post_widget", { text: "A\n\nB", widget }, 1);
  call("post_widget", { text: "Chart", widget: visual }, 2);
  call("request_decision", { question: "Choose?", options: [{ label: "A" }, { label: "B" }], recommended: 1, reason: "Cost" }, 3);
  result("Sent interim msg_3.");
  const fresh = new CodexSession("demo", store.sessionBridge(), session.cwd);
  Object.assign(fresh, { filePath });
  fresh.readDb();
  for (const s of [session, fresh]) {
    const messages = s.chatItems().filter(i => i.tool?.name === "user_message");
    expect(messages.map(i => i.tool.msg)).toMatchObject([
      { ids: ["msg_1"], widget, bubbles: ["A\n\nB"], last_message: false },
      { ids: ["msg_2"], widget: visual },
      { ids: ["msg_3"], card_design: { layout: "decision", pick_button_id: "opt_2" } },
    ]);
  }
});

it("restores historical decision options from the original tool call after reopening", () => {
  const { session, store, exec, append, result, filePath } = rollout();
  onTestFinished(() => store.telemetry.close());
  const notes = { pro: "Fast", con: "Cost", warn: "月".repeat(100) };
  const consequence = "日".repeat(100);
  const receipt = "Sent interim msg_42.";
  exec("await tools.mcp__agentix__request_decision(load('args'))");
  append({
    type: "item_completed", item: {
      type: "McpToolCall", server: "agentix", tool: "request_decision", id: "exec-1", status: "completed",
      arguments: { question: "Choose?", options: [{ label: "A", ...notes, consequence }, { label: "B" }],
        recommended: 0, reason: "Time" },
      result: { content: [{ type: "text", text: receipt }] },
    },
  }, "event_msg");
  result(receipt);
  const fresh = new CodexSession("demo", store.sessionBridge(), session.cwd);
  Object.assign(fresh, { filePath });
  fresh.readDb();
  expect(fresh.chatItems().filter(i => i.tool?.name === "user_message")).toMatchObject([
    { tool: { status: "done", msg: { head_id: "msg_42", decision_ids: ["msg_42"],
      card_design: { options: [{ ...notes, line: consequence }, { label: "B" }] } } } },
  ]);
});

it("keeps progress steering out of both rollout input streams without closing an open tool", () => {
  const { session, exec, append } = rollout();
  exec("await work()");
  const message = "[agentix] <agentix-nudge>hidden</agentix-nudge>";
  append({ type: "message", role: "user", content: [{ type: "input_text", text: message }] });
  append({ type: "user_message", message }, "event_msg");
  expect(session.chatItems()).toMatchObject([{ kind: "tool", tool: { status: "running" } }]);
});

function notificationTurn() {
  const { store, session, exec, sent, result } = rollout();
  onTestFinished(() => store.telemetry.close());
  const n = store.notifications;
  const start = Date.now() / 1000;
  vi.useFakeTimers({ toFake: ["Date"] });
  onTestFinished(() => { vi.useRealTimers(); });
  const at = (seconds: number) => {
    vi.setSystemTime((start + seconds) * 1000);
    store.now = () => start + seconds;
  };
  const directory = (notify: boolean, archive_reply?: string) =>
    store.boardDirectory({ agents: { demo: { session: session.id, notify, archive_reply } } });
  directory(true);
  n.sessionState(session.id, start - 10);
  const send = (id: number, notify = true, last = true) => {
    exec("await tools.mcp__agentix__send_message(load('reply'))");
    sent("exec-" + id, "Reply " + id, "Sent msg_" + id, "agentix", notify, last);
    result();
  };
  const flush = (t: number) => {
    const [first] = n.process(false, t);
    const [second] = n.process(false, t + 3);
    return [...first, ...second];
  };
  return { n, session, at, send, flush, directory };
}

it("keeps the original notification age after a delay change and state reload", () => {
  const { n, session, at, send, flush } = notificationTurn();
  onTestFinished(() => { applyPolicies({}); });
  applyPolicies({ notificationDelaySeconds: 10 });
  at(1);
  n.updatePresence("phone", "other", true);
  send(1);
  expect(flush(1)).toEqual([]);
  const entry = n.sessionState(session.id);
  expect(entry.deferred_until).toBeCloseTo(entry.sort_at + 10);
  applyPolicies({ notificationDelaySeconds: 0 });
  n.load();
  at(280);
  expect(flush(280)).toMatchObject([{ body: "Reply 1" }]);
  at(281);
  n.updatePresence("phone", "other", true);
  send(2);
  expect(flush(281)).toMatchObject([{ body: "Reply 2" }]);
});

it("preserves the unread timestamp and pending alert across a quiet message", () => {
  const { n, session, at, send, flush } = notificationTurn();
  at(1);
  n.updatePresence("phone", "other", true);
  send(1);
  expect(flush(1)).toEqual([]);
  const st = n.sessionState(session.id);
  expect(st.deferred_until).toBeDefined();
  const first = st.unread_at;
  at(10);
  send(2, false);
  expect(flush(10)).toEqual([]);
  expect(st.sort_at).toBeGreaterThan(first);
  expect(st.unread_at).toBe(first);
  expect(n.unreadCount()).toBe(1);
  at(95);
  expect(flush(95)).toMatchObject([{ body: "Reply 1" }]);
});

it.each([false, true])("tracks quiet-only replies with viewer=%s", viewer => {
  const { n, session, at, send, flush } = notificationTurn();
  if (viewer) n.updatePresence("phone", session.id, true);
  at(1);
  send(1, false);
  expect(flush(1)).toEqual([]);
  expect(n.unreadCount()).toBe(0);
  expect(n.sessionState(session.id).unread_at).toBe(0);
  expect(n.sessionState(session.id).deferred_until).toBeFalsy();
  expect(flush(100)).toEqual([]);
});

it("keeps a live interim reply through a six-minute turn, debounce and foreground delay", () => {
  const { n, session, at, send, flush } = notificationTurn();
  session.turn = true;
  send(1, true, false);
  expect(flush(1)).toEqual([]);
  at(370);
  session.turn = false;
  n.updatePresence("phone", "other", true);
  expect(flush(370)).toEqual([]);
  expect(n.unreadCount()).toBe(1);
  at(461);
  expect(flush(461)).toMatchObject([{ body: "Reply 1" }]);
  expect(flush(470)).toEqual([]);
});

it("does not resurrect an old message first seen after restart", () => {
  const { n, session, at, send, flush } = notificationTurn();
  send(1);
  at(370);
  session.turn = true;
  expect(n.process(true, 370)[0]).toEqual([]);
  session.turn = false;
  expect(flush(375)).toEqual([]);
  expect(n.unreadCount()).toBe(0);
});

it("sends only the self-archive delivery, without reviving the badge", () => {
  const { n, session, at, send, flush, directory } = notificationTurn();
  send(1);
  directory(false, "msg_1");
  at(1);
  const jobs = flush(1);
  expect(jobs).toMatchObject([{ body: "Reply 1", badge: 0 }]);
  expect(swarmdPushBody(jobs[0])).toMatchObject({ message_id: "msg_1" });
  expect(n.syncState().active_alerts).toEqual([session.id]);
  send(2);
  expect(flush(10)).toEqual([]);
});

it("finishes the previous debounce even while a background turn is busy", () => {
  const { n, session, at, send, flush } = notificationTurn();
  at(1);
  send(1);
  expect(n.process(false, 1)[0]).toEqual([]);
  session.turn = true;
  at(4);
  expect(flush(4)).toMatchObject([{ body: "Reply 1" }]);
  expect(n.unreadCount()).toBe(1);
});

it.each(["no_reply_needed", "update_message", "/compact"])("keeps %s silent", tool => {
  const { n, session, at, flush } = notificationTurn();
  at(1);
  session.steps.set(1, { kind: 14, status: 3, size: 1, items: [
    { kind: "inbox", text: tool === "/compact" ? tool : "wake" },
  ] });
  session.steps.set(2, { kind: 132, status: 3, size: 1, items: [
    { kind: "tool", tool: { name: tool === "/compact" ? "user_message" : tool, status: "done" } },
  ] });
  expect(flush(1)).toEqual([]);
  expect(n.sessionState(session.id).unread_at).toBe(0);
});

it("respects an explicit read of an interim message before a long turn ends", () => {
  const { n, session, at, send, flush } = notificationTurn();
  session.turn = true;
  send(1, true, false);
  expect(flush(1)).toEqual([]);
  at(30);
  n.markRead(session);
  at(370);
  session.turn = false;
  expect(flush(370)).toEqual([]);
  expect(n.unreadCount()).toBe(0);
});

it("does not alert after leaving a viewed interim reply", () => {
  const { n, session, at, send, flush } = notificationTurn();
  session.turn = true;
  n.updatePresence("phone", session.id, true);
  send(1, true, false);
  expect(flush(1)).toEqual([]);
  n.updatePresence("phone", "", false);
  at(370);
  session.turn = false;
  expect(flush(370)).toEqual([]);
  expect(n.unreadCount()).toBe(0);
  at(371);
  send(2);
  expect(flush(375)).toMatchObject([{ body: "Reply 2" }]);
});

it("delivers a new reply after the previous grace period expired during another busy turn", () => {
  const { n, session, at, send, flush } = notificationTurn();
  const foreground = (t: number) => {
    at(t);
    n.updatePresence("phone", "other", true);
  };
  foreground(1);
  send(1);
  expect(flush(1)).toEqual([]);
  expect(n.sessionState(session.id).deferred_until).toBeDefined();
  session.turn = true;
  foreground(50);
  send(2, true, false);
  expect(flush(50)).toEqual([]);
  foreground(95);
  expect(flush(95)).toEqual([]);
  foreground(320);
  session.turn = false;
  send(3);
  expect(flush(320)).toMatchObject([{ body: "Reply 3" }]);
  expect(n.sessionState(session.id).deferred_until).toBeUndefined();
  expect(flush(325)).toEqual([]);
});
