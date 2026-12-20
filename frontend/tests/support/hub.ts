// A real hub (hub/dist/hub-node.cjs, serving hub/public as production does) with one stand-in runner, for
// the shell's specs. The shell, the hub and the app pages all run their real code; only the runner (the
// Python process that owns conversations and engines) is replaced, at its WebSocket protocol (/exec/<machine>,
// `http` requests tunneled by the hub, answered with `http_head`/`http_body`/`http_end`).
import { stripHiddenBlocks } from "../../../runner-ts/src/transcript/text";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const hubDir = path.join(repo, "hub");
const requireHub = createRequire(path.join(hubDir, "package.json"));

export interface Seen { method: string; path: string; body: any }

export interface Session { id: string; title: string; engine?: string; model?: string; items: any[]; working?: boolean }

export interface TestHub {
  url: string;
  token: string;
  // Every request the hub tunneled to the runner.
  seen: Seen[];
  sessions: Map<string, Session>;
  // A change on the runner's event stream, as the runner writes it.
  emit(event: Record<string, unknown>): void;
  // Marks an agent idle with >=180k context and >=45m idle gap so the next plain user message triggers real Hub auto-recycle.
  makeRecycleEligible(sessionId: string): void;
  close(): Promise<void>;
}

const freePort = () => new Promise<number>((resolve, reject) => {
  const s = net.createServer();
  s.once("error", reject);
  s.listen(0, "127.0.0.1", () => { const p = (s.address() as net.AddressInfo).port; s.close(() => resolve(p)); });
});

// hub/public as production builds it (hub/scripts/web.mjs: the shell at the root, the app's pages under
// /app/ with bridge.js injected), and the Node host. Built once per run.
export function buildHub() {
  if (!fs.existsSync(path.join(hubDir, "node_modules")) && !fs.existsSync(path.join(repo, "node_modules"))) {
    throw new Error("hub dependencies are missing: run `npm ci` in hub/ (or repo root)");
  }
  execFileSync("npm", ["run", "build:node"], { cwd: hubDir, stdio: "pipe", timeout: 120_000 });
}

export const ENGINES = [
  { id: "claude-code", name: "Claude Code", model: "opus", models: [{ id: "opus", name: "Opus" }, { id: "sonnet", name: "Sonnet" }] },
  { id: "codex", name: "Codex", model: "gpt", models: [{ id: "gpt", name: "GPT" }] },
];

export async function startHub(): Promise<TestHub> {
  const port = await freePort();
  const data = fs.mkdtempSync(path.join(os.tmpdir(), "agentix-shell-hub-"));
  const proc: ChildProcess = spawn(process.execPath, [path.join(hubDir, "dist", "hub-node.cjs"), "--port", String(port), "--data", data, "--web", path.join(hubDir, "public")], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  proc.stdout!.on("data", (b) => { log += b; });
  proc.stderr!.on("data", (b) => { log += b; });
  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; ; i++) {
    try { if ((await fetch(`${url}/health`)).ok) break; } catch (_) { /* starting */ }
    if (i > 100) { proc.kill(); throw new Error(`hub did not start:\n${log}`); }
    await new Promise((r) => setTimeout(r, 100));
  }
  const token = fs.readFileSync(path.join(data, "token"), "utf8").trim();

  const seen: Seen[] = [];
  const sessions = new Map<string, Session>();
  let events: number | null = null;
  let seq = 0;
  let nextId = 1;
  const WS = requireHub("ws");
  const ws = new WS(`ws://127.0.0.1:${port}/exec/test-machine`, { headers: { Authorization: `Bearer ${token}` } });
  await new Promise((resolve, reject) => { ws.once("open", resolve); ws.once("error", reject); });
  const send = (m: unknown) => ws.send(JSON.stringify(m));
  const answer = (id: number, status: number, body: unknown) => {
    send({ type: "http_head", id, status, headers: { "Content-Type": "application/json" } });
    if (body !== undefined) send({ type: "http_body", id, data: Buffer.from(JSON.stringify(body)).toString("base64") });
    send({ type: "http_end", id });
  };
  const summary = (s: Session) => ({ id: s.id, title: s.title, preview: s.items.at(-1)?.text || "", working: !!s.working, engine: s.engine, model: s.model, updated: 1 });

  const route = (method: string, p: string, body: any): [number, unknown] => {
    const u = new URL(p, "http://runner");
    const parts = u.pathname.split("/").filter(Boolean).slice(1).map(decodeURIComponent);
    if (method === "GET" && parts[0] === "meta") return [200, { engines: ENGINES }];
    if (method === "GET" && parts.length === 1 && parts[0] === "sessions") return [200, { sessions: [...sessions.values()].map(summary) }];
    if (method === "POST" && parts.length === 1 && parts[0] === "sessions") {
      const id = `conv-${nextId++}`;
      const rawText = String(body.text || "");
      const visibleText = stripHiddenBlocks(rawText);
      const s: Session = {
        id,
        title: String(body.title || visibleText || "New chat").slice(0, 40),
        engine: body.engine,
        model: body.model,
        items: [],
        working: Boolean(body.recycle_from),
      };
      const item = visibleText
        ? { id: `${id}-u1`, ord: 1, kind: "user", text: visibleText, ts: Date.now() / 1000 }
        : undefined;
      if (item) s.items.push(item);
      sessions.set(id, s);
      return [200, { session: summary(s), ...(item ? { item } : {}) }];
    }
    const s = parts[0] === "sessions" ? sessions.get(parts[1]) : undefined;
    if (s && method === "GET" && parts.length === 2) {
      return [200, { seq, has_older: false, session: { ...summary(s), items: s.items, models: ENGINES[0].models, can_send: true } }];
    }
    if (s && method === "POST" && parts[2] === "messages") {
      const item = { id: `${s.id}-u${s.items.length + 1}`, ord: s.items.length + 1, kind: "user", text: body.text, ts: Date.now() / 1000 };
      s.items.push(item);
      return [200, { item }];
    }
    if (s && method === "POST" && (parts[2] === "read" || parts[2] === "model" || parts[2] === "cancel")) return [200, {}];
    if (s && method === "GET" && parts[2] === "info") return [200, {}];
    return [404, { error: "not here" }];
  };

  const bodies = new Map<number, { method: string; path: string; chunks: number; data: Buffer[] }>();
  const handle = (id: number) => {
    const r = bodies.get(id)!;
    bodies.delete(id);
    const text = Buffer.concat(r.data).toString("utf8");
    let body: any = null;
    try { body = text ? JSON.parse(text) : null; } catch (_) { body = text; }
    const u = new URL(r.path, "http://runner");
    if (r.method === "GET" && u.pathname === "/v1/events") {
      // The runner's stream of changes: open, answered as events come (emit).
      events = id;
      send({ type: "http_head", id, status: 200, headers: { "Content-Type": "text/event-stream" } });
      send({ type: "http_body", id, data: Buffer.from(`data: ${JSON.stringify({ type: "reset", seq: 0, boot: "test-boot" })}\n\n`).toString("base64") });
      return;
    }
    seen.push({ method: r.method, path: r.path, body });
    const [status, out] = route(r.method, r.path, body);
    answer(id, status, out);
  };
  ws.on("message", (raw: Buffer) => {
    const m = JSON.parse(raw.toString());
    if (m.type === "send" && !m.session_id) {
      const id = `conv-${nextId++}`;
      sessions.set(id, { id, title: m.title, engine: m.engine, model: m.model, items: [] });
      send({ type: "session", agent: m.agent, session_id: id });
      void fetch(`${url}/api/agents/${encodeURIComponent(m.agent)}/call`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ tool: "no_reply_needed", args: { reason: "nothing_to_add" } }),
      }).finally(() => {
        if (ws.readyState === ws.OPEN) send({ type: "turn_end", agent: m.agent, turn: m.turn, stop: "end_turn" });
      });
    } else if (m.type === "http") {
      bodies.set(m.id, { method: m.method, path: m.path, chunks: m.chunks || 0, data: [] });
      if (!m.chunks) handle(m.id);
    } else if (m.type === "http_data") {
      const r = bodies.get(m.id);
      if (!r) return;
      r.data.push(Buffer.from(m.data, "base64"));
      if (r.data.length >= r.chunks) handle(m.id);
    }
  });
  send({ type: "hello", engines: Object.fromEntries(ENGINES.map(e => [e.id, { models: e.models.map(m => m.id), default: e.model }])), busy: [], default: false, always_on: true, recycle: 2 });

  return {
    url, token, seen, sessions,
    emit(event) {
      if (events === null) throw new Error("the hub is not following the runner's events yet");
      seq += 1;
      const text = `data: ${JSON.stringify({ seq, ...event })}\n\n`;
      send({ type: "http_body", id: events, data: Buffer.from(text).toString("base64") });
    },
    makeRecycleEligible(sessionId: string) {
      const db = new DatabaseSync(path.join(data, "hub.db"));
      try {
        const idleAt = Date.now() - 60 * 60 * 1000;
        const res = db.prepare("UPDATE agents SET working = 0, local_busy = 0, turn_outcome = '', context_used = 220000, last_idle_at = ? WHERE session_id = ?").run(idleAt, sessionId);
        if (!res.changes) throw new Error(`agent for session ${sessionId} not found in hub.db`);
      } finally {
        db.close();
      }
      const s = sessions.get(sessionId);
      if (s) s.working = false;
    },
    async close() {
      try { ws.close(); } catch (_) { /* gone */ }
      proc.kill();
      await new Promise((r) => proc.once("exit", r));
      fs.rmSync(data, { recursive: true, force: true });
    },
  };
}
