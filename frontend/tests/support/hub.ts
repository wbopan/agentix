// Exercise the built Node Hub over HTTP and its real browser event feed.
// Only engine-owned state and turn outcomes are provided by the test.
import { TestEngine } from "../../../hub/test/local-engine";
import { once } from "node:events";
import { selectPageItems } from "../../../runner-ts/src/transcript/shape";
import { stripHiddenBlocks } from "../../../runner-ts/src/transcript/text";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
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
  // Every request the Hub sent to the embedded engine.
  seen: Seen[];
  sessions: Map<string, Session>;
  // A change on the runner's event stream, as the runner writes it.
  emit(event: Record<string, unknown>): void;
  // Marks an agent idle with >=180k context and >=60m idle gap so the next plain user message triggers real Hub auto-recycle.
  makeRecycleEligible(sessionId: string): void;
  close(): Promise<void>;
}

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

export async function startHub(person?: { id: string; name: string; lang?: string; langAuto?: boolean }): Promise<TestHub> {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), "agentix-shell-hub-"));
  const seen: Seen[] = [];
  const sessions = new Map<string, Session>();
  let seq = 0;
  let nextId = 1;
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
      const before = u.searchParams.get("before");
      const end = before ? s.items.findIndex(it => it.id === before) : s.items.length;
      const [items, older] = selectPageItems(s.items.slice(0, Math.max(0, end)), Number(u.searchParams.get("limit")) || null);
      return [200, { seq, has_older: older, oldest_id: items[0]?.id,
        session: { ...summary(s), items, models: ENGINES[0].models, can_send: true } }];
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

  const engine = new TestEngine("test-machine", {
    engines: Object.fromEntries(ENGINES.map(e => [e.id, { models: e.models.map(m => m.id), default: e.model }])),
    always_on: true, recycle: 2,
  });
  engine.hasTranscript = id => sessions.has(id);
  engine.summary = id => sessions.has(id) ? summary(sessions.get(id)!) : undefined;
  engine.items = id => sessions.get(id)?.items;
  engine.request = async (method, path, _headers, bytes) => {
    const text = Buffer.from(bytes).toString("utf8");
    let body: unknown = null;
    try { body = text ? JSON.parse(text) : null; } catch { body = text; }
    seen.push({ method, path, body });
    const [status, out] = route(method, path, body);
    return Response.json(out, { status });
  };
  engine.dispatch = m => {
    if (m.type !== "send" || m.session_id) return;
    const id = `conv-${nextId++}`;
    sessions.set(id, { id, title: m.title ?? "", engine: m.engine, model: m.model, items: [] });
    queueMicrotask(async () => {
      engine.receive({ type: "session", agent: m.agent, session_id: id });
      const reply = await fetch(`${url}/api/agents/${encodeURIComponent(m.agent)}/call`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ tool: "no_reply_needed", args: { reason: "nothing_to_add" } }),
      });
      if (!reply.ok) throw new Error(await reply.text());
      await reply.text();
      engine.receive({ type: "turn_end", agent: m.agent, turn: m.turn, stop: "end_turn" });
    });
  };
  const { start } = requireHub("./dist/hub-node.cjs") as typeof import("../../../hub/src/node");
  const host = start({ host: "127.0.0.1", port: 0, data, person, credentials: {}, local: engine, web: path.join(hubDir, "public") });
  await once(host.server, "listening");
  // The embedded runner supplies the initial cursor before any changes.
  engine.callbacks.change({ type: "reset", boot: "test-boot", seq });
  const { token } = host;
  const url = `http://127.0.0.1:${(host.server.address() as { port: number }).port}`;
  return {
    url, token, seen, sessions,
    emit(event) {
      engine.callbacks.change({ seq: ++seq, ...event });
    },
    makeRecycleEligible(sessionId: string) {
      const db = new DatabaseSync(path.join(data, "hub.db"));
      try {
        const idleAt = Date.now() - 65 * 60 * 1000;
        const res = db.prepare("UPDATE agents SET working = 0, local_busy = 0, turn_outcome = '', context_used = 220000, last_idle_at = ? WHERE session_id = ?").run(idleAt, sessionId);
        if (!res.changes) throw new Error(`agent for session ${sessionId} not found in hub.db`);
      } finally {
        db.close();
      }
      const s = sessions.get(sessionId);
      if (s) s.working = false;
    },
    async close() {
      await host.close();
      fs.rmSync(data, { recursive: true, force: true });
    },
  };
}
