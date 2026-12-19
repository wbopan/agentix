#!/usr/bin/env node
// A minimal ACP engine for tests: newline-delimited JSON-RPC on stdio.
// - initialize, authenticate, session/new, session/load, session/resume, session/close, session/set_model
// - session/prompt: streams FAKE_CHUNKS agent_message_chunk updates FAKE_STEP_MS apart, then answers end_turn.
//   A prompt whose text contains "ASK" first sends a session/request_permission request and waits for its answer.
//   "SLOW" makes the prompt take 3 s.
// - session/cancel (notification) ends the running prompt with stopReason "cancelled".
import { createInterface } from "node:readline";

const out = (m) => process.stdout.write(JSON.stringify(m) + "\n");
const stepMs = Number(process.env.FAKE_STEP_MS || 20);
const chunks = Number(process.env.FAKE_CHUNKS || 3);
let nextSession = 0, nextAsk = 1000;
const asks = new Map();
const running = new Map();

const update = (sessionId, update) => out({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } });

async function prompt(id, params) {
  const sid = params.sessionId;
  const text = (params.prompt || []).map((b) => b.text || "").join("");
  const state = { cancelled: false };
  running.set(sid, state);
  if (text.includes("ASK")) {
    const askId = nextAsk++;
    const answer = new Promise((resolve) => asks.set(askId, resolve));
    out({ jsonrpc: "2.0", id: askId, method: "session/request_permission", params: { sessionId: sid, options: [{ optionId: "allow", kind: "allow_once" }] } });
    const r = await answer;
    update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `answered:${JSON.stringify(r)}` } });
  }
  const total = text.includes("SLOW") ? Math.max(chunks, Math.ceil(3000 / stepMs)) : chunks;
  for (let i = 0; i < total && !state.cancelled; i++) {
    await new Promise((r) => setTimeout(r, stepMs));
    update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `chunk${i} ` } });
  }
  running.delete(sid);
  out({ jsonrpc: "2.0", id, result: { stopReason: state.cancelled ? "cancelled" : "end_turn" } });
}

createInterface({ input: process.stdin }).on("line", (line) => {
  let m;
  try { m = JSON.parse(line); } catch { return; }
  if (m.method === undefined && asks.has(m.id)) { asks.get(m.id)(m.result ?? m.error); asks.delete(m.id); return; }
  const ok = (result) => out({ jsonrpc: "2.0", id: m.id, result });
  switch (m.method) {
    case "initialize": return ok({ protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: true }, loadSession: true } });
    case "authenticate": return ok({});
    case "session/new": return ok({ sessionId: `fake-${process.pid}-${++nextSession}`, models: { currentModelId: "m1", availableModels: [{ modelId: "m1" }, { modelId: "m2" }] } });
    case "session/load": case "session/resume": return ok({ models: { currentModelId: "m1", availableModels: [{ modelId: "m1" }] } });
    case "session/close": case "session/set_model": return ok({});
    case "session/prompt": return void prompt(m.id, m.params || {});
    case "session/cancel": { const s = running.get(m.params?.sessionId); if (s) s.cancelled = true; return; }
    default: if (m.id !== undefined) out({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: `no method ${m.method}` } });
  }
});
process.on("SIGTERM", () => process.exit(0));
