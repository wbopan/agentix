import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { CodexSession } from "../src/engines/codex-session";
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
  const sent = (id: string, text: string, receipt: string, server = "agentix") => append({
    type: "item_completed", item: {
      type: "McpToolCall", server, tool: "send_message", id, status: "completed",
      arguments: { text, last_message: true }, result: { content: [{ type: "text", text: receipt }] },
    },
  }, "event_msg");
  store.sessions.set(session.id, session);
  return { store, session, exec, sent, result };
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
  const notify = (update: object) => onAcpNotify(store, "session/update", { sessionId: session.id, update });
  notify({ sessionUpdate: "plan", entries: [{ content: "Run", status: "in_progress" }] });
  expect(session.detail().progress).toMatchObject({ groups: [{ steps: [{ title: "Run", status: "working" }] }] });
  notify({ sessionUpdate: "plan_update", plan: { type: "items", entries: [{ content: "Run", status: "completed" }] } });
  expect(session.detail().progress).toMatchObject({ groups: [{ steps: [{ title: "Run", status: "completed" }] }] });
  session.stream = newStreamState(2);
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
  expect(session.chatItems().map(i => i.tool.name)).toEqual(["user_message", "update_steps"]);
  expect(session.chatItems()[0].tool.msg.ids).toEqual(["msg_42"]);
});
