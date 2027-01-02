#!/usr/bin/env node
// A minimal ACP engine for tests: newline-delimited JSON-RPC on stdio.
// - initialize, authenticate, session/new, session/load, session/resume, session/close, session/set_model,
//   session/set_config_option, _session/steering
// - session/prompt: streams FAKE_CHUNKS agent_message_chunk updates FAKE_STEP_MS apart, then answers end_turn.
//   "ASK" sends a session/request_permission request and waits for its answer.
//   "SLOW" makes the prompt take ~600ms (or 3s when FAKE_SLOW_MS is unset -> 3000ms).
//   "FAIL400_ONCE" emits a chunk then fails once with midstream 400 error (succeeds on heal retry).
//   "FAIL404_ONCE" fails once with transient 404 error (succeeds on heal retry).
//   "FAIL401_ONCE" fails once with 401 Unauthorized (succeeds after host restart).
// - session/cancel (notification) ends the running prompt with stopReason "cancelled".
// - FAKE_LOG: optional file path to append every received JSON-RPC method+params as JSONL.
// - FAKE_AGY_APPEND=1: advertises _meta.antigravity.systemPrompt.append = true in agentCapabilities.
import { appendFileSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";

const out = (m) => process.stdout.write(JSON.stringify(m) + "\n");
const stepMs = Number(process.env.FAKE_STEP_MS || 20);
const chunks = Number(process.env.FAKE_CHUNKS || 3);
const slowMs = Number(process.env.FAKE_SLOW_MS || 3000);
const logFile = process.env.FAKE_LOG || "";
let nextSession = 0, nextAsk = 1000;
const asks = new Map();
const running = new Map();
const failedOnce = new Set();

const record = (method, params) => {
  if (!logFile) return;
  try { appendFileSync(logFile, JSON.stringify({ pid: process.pid, method, params }) + "\n"); } catch { /* ignore */ }
};

const update = (sessionId, upd) => out({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: upd } });

async function prompt(id, params) {
  const sid = params.sessionId;
  const text = (params.prompt || []).map((b) => b.text || "").join("");
  if (text.includes("READ_FIXTURE") && process.env.FAKE_READ_FILE) {
    const path = process.env.FAKE_READ_FILE;
    update(sid, { sessionUpdate: "tool_call", toolCallId: "read", status: "in_progress",
      title: "Read", kind: "read", rawInput: { file_path: path } });
    const body = readFileSync(path, "utf8");
    update(sid, { sessionUpdate: "tool_call_update", toolCallId: "read", status: "completed",
      content: [{ type: "content", content: { type: "text", text: body } }] });
  }
  // AGY transfers the outstanding RPC to the newest immediate input. A failed
  // generation can leave that RPC pending even after the terminal SQLite step.
  if (text.startsWith("AGY_HOLD")) {
    running.get(sid)?.finish?.("end_turn");
    if (text.startsWith("AGY_HOLD update")) {
      setTimeout(() => {
        update(sid, { sessionUpdate: "tool_call_update", toolCallId: "pending", status: "in_progress" });
        record("tool-progress", { sessionId: sid });
      }, 3000);
    }
    running.set(sid, { finish(stopReason) {
      running.delete(sid);
      record("finished", { sessionId: sid, stopReason });
      out({ jsonrpc: "2.0", id, result: { stopReason } });
    } });
    return;
  }
  if (text.includes("RELOAD_ONCE") && !failedOnce.has(`reload:${sid}`)) {
    failedOnce.add(`reload:${sid}`);
    out({ jsonrpc: "2.0", id, error: { code: -32000, message: "Session not found" } });
    return;
  }
  const state = { cancelled: false };
  running.set(sid, state);
  if (text.includes("FAIL400_ONCE") && !failedOnce.has(`400:${sid}`)) {
    failedOnce.add(`400:${sid}`);
    update(sid, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking before 400" } });
    await new Promise((r) => setTimeout(r, stepMs));
    running.delete(sid);
    out({ jsonrpc: "2.0", id, error: { code: -32000, message: "HTTP 400 invalid_request_error: bad midstream payload" } });
    return;
  }
  if (text.includes("FAIL404_ONCE") && !failedOnce.has(`404:${sid}`)) {
    failedOnce.add(`404:${sid}`);
    await new Promise((r) => setTimeout(r, stepMs));
    running.delete(sid);
    out({ jsonrpc: "2.0", id, error: { code: -32000, message: "NOT_FOUND (code 404): Requested entity was not found." } });
    return;
  }
  if (text.includes("FAIL401_ONCE") && !failedOnce.has(`401:${sid}`)) {
    failedOnce.add(`401:${sid}`);
    await new Promise((r) => setTimeout(r, stepMs));
    running.delete(sid);
    out({ jsonrpc: "2.0", id, error: { code: -32000, message: "401 Unauthorized: token expired" } });
    return;
  }
  if (text.includes("ASK")) {
    const askId = nextAsk++;
    const answer = new Promise((resolve) => asks.set(askId, resolve));
    const options = text.includes("ASK_USER") ? [{ optionId: "review", name: "Review" }] : [{ optionId: "allow", kind: "allow_once" }];
    out({ jsonrpc: "2.0", id: askId, method: "session/request_permission", params: { sessionId: sid, options } });
    const r = await answer;
    update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `answered:${JSON.stringify(r)}` } });
  }
  // A completed AGY reply can leave a silent prompt open for a background tool.
  if (text.startsWith("busy2")) await new Promise((resolve) => setTimeout(resolve, 2000));
  if (text === "PARKED") await new Promise((resolve) => setTimeout(resolve, slowMs));
  const total = text.includes("SLOW") ? Math.max(chunks, Math.ceil(slowMs / stepMs)) : chunks;
  for (let i = 0; i < total && !state.cancelled; i++) {
    await new Promise((r) => setTimeout(r, stepMs));
    update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `chunk${i} ` } });
  }
  running.delete(sid);
  if (process.env.FAKE_RECORD_DONE) record("finished", { sessionId: sid });
  out({ jsonrpc: "2.0", id, result: { stopReason: state.cancelled ? "cancelled" : "end_turn" } });
}

createInterface({ input: process.stdin }).on("line", (line) => {
  let m;
  try { m = JSON.parse(line); } catch { return; }
  if (m.method === undefined && asks.has(m.id)) { asks.get(m.id)(m.result ?? m.error); asks.delete(m.id); return; }
  if (m.method) record(m.method, m.params || {});
  const ok = (result) => out({ jsonrpc: "2.0", id: m.id, result });
  switch (m.method) {
    case "initialize": {
      const caps = { promptCapabilities: { image: true }, loadSession: true };
      if (process.env.FAKE_AGY_APPEND === "1") {
        caps._meta = { antigravity: { systemPrompt: { append: true } } };
      }
      return ok({ protocolVersion: 1, agentCapabilities: caps });
    }
    case "authenticate": return ok({});
    case "session/new": return ok({ sessionId: `fake-${process.pid}-${++nextSession}`, models: { currentModelId: "m1", availableModels: [{ modelId: "m1" }, { modelId: "m2" }] } });
    case "session/load": case "session/resume": return ok({ models: { currentModelId: "m1", availableModels: [{ modelId: "m1" }, { modelId: "m2" }] } });
    case "session/close": case "session/set_model": case "session/set_config_option": return ok({});
    case "_session/steering": return ok({ outcome: process.env.FAKE_STEER_OUTCOME || "injected" });
    case "session/prompt": return void prompt(m.id, m.params || {});
    case "session/cancel": {
      const s = running.get(m.params?.sessionId);
      if (s?.finish) s.finish("cancelled");
      else if (s) s.cancelled = true;
      return;
    }
    default: if (m.id !== undefined) out({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: `no method ${m.method}` } });
  }
});
process.on("SIGTERM", () => process.exit(0));
