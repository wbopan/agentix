// The engine host: keeps one ACP engine process (`agy acp`, claude-agent-acp or codex-acp) running outside the
// runner, so restarting the runner does not end running turns.
//
//     agyhost.mjs <folder> <socket> [command ...]
//
// Starts the engine (default `agy acp`) in <folder> and relays its stdio (newline-delimited JSON-RPC) to whoever is
// connected to the Unix socket <socket>: one client at a time, a new connection replaces the old. The runner starts
// it detached (its own session), connects, and connects again after a restart. The host lives exactly as long as the
// engine: it exits when the engine does, and SIGTERM stops the engine.
//
// It speaks the protocol of the Python runner's agyhost.py, so either runner adopts either host:
// - Every connection first gets one line, {"agyhost": {...}}: the engine's and the host's pid, folder, binary, the
//   `initialize` result (a new client skips the handshake), every conversation created or loaded with its last
//   result and model, and the prompts still running.
// - Client request ids are renumbered, so a new client's ids never meet an old client's answers; an answer for a
//   client that is gone is dropped, except prompt completion and steering results by delivery ID.
// - The engine's own requests (a permission prompt, a question) that no client answered yet are sent again to each
//   new connection.
// - Notifications while nobody is connected are dropped: the runner reads transcripts from the engine's files.

import { cliBinary } from "../engines/discovery";
import { policies } from "../policies";
import { spawn, ChildProcess } from "node:child_process";
import { chmodSync, existsSync, statSync, unlinkSync } from "node:fs";
import { createServer, Socket } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

type Json = Record<string, unknown>;
const asObj = (v: unknown): Json => (v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {});
const asStr = (v: unknown): string => (typeof v === "string" ? v : "");
interface Call { gen: number; cid: unknown; method: string; params: Json; started: number; steer?: string }

export interface HostOptions {
  cwd: string;
  socketPath: string;
  /** The engine command; empty for `agy acp`. */
  command: string[];
  env?: NodeJS.ProcessEnv;
  /** argv placed before the agy command to run it in its folder's sandbox (none for `direct`). */
  sandboxPrefix?: (backend: string) => string[];
}

export function agyCommand(home = homedir()): string[] {
  const args = [cliBinary("agy", home) || join(home, ".local", "bin", "agy"), "acp"];
  if (!policies.agyReviewPermissions) args.push("--dangerously-skip-permissions");
  return args;
}

export class EngineHost {
  private client: Socket | null = null;
  private gen = 0;
  private nextId = 0;
  private calls = new Map<number, Call>();
  private asks = new Map<unknown, string>();
  private init: Json | null = null;
  private sessions: Record<string, Json> = {};
  private touched = new Set<string>();
  private receipts = new Map<string, string>();
  // The runner can be absent when an engine resumes work.
  private activity = new Map<string, number>();
  private steering = new Map<string, string>();
  proc: ChildProcess | null = null;
  private readonly started = Date.now() / 1000;
  private readonly isAgy: boolean;
  private readonly cmd: string[];
  private readonly binary: [number, number] | null;
  private readonly codexAuthMtime: number;
  private readonly env: NodeJS.ProcessEnv;
  private readonly home = homedir();

  constructor(private readonly o: HostOptions) {
    this.isAgy = o.command.length === 0;
    this.cmd = this.isAgy ? agyCommand(this.home) : o.command;
    this.env = { ...(o.env ?? process.env), PATH: `/opt/homebrew/bin:${this.home}/.local/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin` };
    this.binary = null;
    if (this.isAgy) {
      // AGY command PTYs have no terminal emulator to answer color queries.
      // Older gh versions otherwise block on OSC 11 and keep session/prompt open.
      this.env.NO_COLOR ||= "1";
      try { const st = statSync(this.cmd[0]); this.binary = [st.mtimeMs / 1000, st.size]; } catch { this.binary = null; }
    }
    let mtime = 0;
    const codexHome = this.env.CODEX_HOME || "";
    if (codexHome) { try { mtime = statSync(join(codexHome, "auth.json")).mtimeMs / 1000; } catch { mtime = 0; } }
    this.codexAuthMtime = mtime;
  }

  /** Runs until the engine exits; resolves with its exit code. */
  run(): Promise<number> {
    try { unlinkSync(this.o.socketPath); } catch { /* not there */ }
    const server = createServer((conn) => this.accept(conn));
    return new Promise((resolve) => {
      let finished = false;
      let proc: ChildProcess | null = null;
      const finish = (code: number) => {
        if (finished) return;
        finished = true;
        try { unlinkSync(this.o.socketPath); } catch { /* gone */ }
        if (this.client) this.drop(this.client);
        try { server.close(); } catch { /* ignore */ }
        if (proc && proc.exitCode === null && proc.signalCode === null) {
          try { proc.kill("SIGTERM"); } catch { /* ignore */ }
        }
        resolve(code);
      };
      server.on("error", () => finish(1));
      server.listen(this.o.socketPath, () => { try { chmodSync(this.o.socketPath, 0o600); } catch { /* best effort */ } });
      const backend = this.env.AGENTIX_SANDBOX || "direct";
      const cmd = this.isAgy && backend !== "direct" && this.o.sandboxPrefix ? [...this.o.sandboxPrefix(backend), ...this.cmd] : this.cmd;
      const cwd = existsSync(this.o.cwd) && statSync(this.o.cwd).isDirectory() ? this.o.cwd : this.home;
      proc = spawn(cmd[0], cmd.slice(1), { cwd, env: this.env, stdio: ["pipe", "pipe", "ignore"] });
      this.proc = proc;
      proc.stdin!.on("error", () => { /* the engine is gone; its exit ends the host */ });
      createInterface({ input: proc.stdout!, crlfDelay: Infinity }).on("line", (line) => this.fromEngine(line));
      proc.on("exit", (code, signal) => finish(code ?? (signal ? 128 : 1)));
      proc.on("error", () => finish(127));
    });
  }

  // engine -> client ----------------------------------------------------------------------------------------------

  private fromEngine(line: string): void {
    let msg: Json;
    try { msg = JSON.parse(line); } catch { return; }
    if (!msg || typeof msg !== "object") return;
    if ("method" in msg && "id" in msg) {
      const sid = asStr(asObj(msg.params).sessionId);
      if (sid) this.activity.set(sid, (performance.timeOrigin + performance.now()) / 1000);
      this.asks.set(msg.id, line);
      this.toClient(line);
    } else if ("method" in msg) {
      if (msg.method === "session/update") this.trackUpdate(asObj(msg.params));
      this.toClient(line);
    } else if ("id" in msg && typeof msg.id === "number") {
      const call = this.calls.get(msg.id);
      if (!call) return;
      this.calls.delete(msg.id);
      if ("result" in msg) this.track(call.method, call.params, asObj(msg.result));
      if (call.steer) {
        const outcome = asObj(msg.result).outcome === "injected" ? "injected" : "promptRequired";
        this.steering.set(call.steer, outcome);
        this.toClient(JSON.stringify({ agyhost_event: "steering_done", delivery: call.steer, outcome }));
      }
      if (call.gen === this.gen) {
        msg.id = call.cid;
        this.toClient(JSON.stringify(msg));
      } else if (call.method === "session/prompt") {
        const sid = asStr(call.params.sessionId);
        // Local prompt responses are tracked separately by the current runner.
        if (sid && !(sid in this.activePrompts(true))) {
          const ev: Json = { agyhost_event: "prompt_done", sessionId: sid };
          if ("error" in msg) ev.error = msg.error;
          this.toClient(JSON.stringify(ev));
        }
      }
    }
  }

  private activePrompts(inheritedOnly = false): Record<string, number> {
    const out: Record<string, number> = {};
    for (const c of this.calls.values()) {
      if (c.method !== "session/prompt" || (inheritedOnly && c.gen === this.gen)) continue;
      const sid = asStr(c.params.sessionId);
      if (sid) out[sid] = sid in out ? Math.min(out[sid], c.started) : c.started;
    }
    return out;
  }

  private track(method: string, params: Json, result: Json | null): void {
    const r = result || {};
    const sid = asStr(params.sessionId);
    const newSid = asStr(r.sessionId);
    if (method === "initialize") this.init = r;
    else if (method === "session/new" && newSid) { this.sessions[newSid] = r; this.touched.add(newSid); }
    else if ((method === "session/load" || method === "session/resume") && sid) { this.sessions[sid] = r; this.touched.add(sid); }
    else if (method === "session/close" && sid) delete this.sessions[sid];
    else if (method === "session/set_model" && sid && sid in this.sessions) {
      const s = this.sessions[sid];
      this.sessions[sid] = { ...s, models: { ...asObj(s.models), currentModelId: params.modelId } };
    } else if (method === "session/set_config_option" && sid && sid in this.sessions && r.configOptions) {
      this.sessions[sid] = { ...this.sessions[sid], configOptions: r.configOptions };
    }
  }

  private trackUpdate(params: Json): void {
    const sid = asStr(params.sessionId);
    if (sid) this.activity.set(sid, (performance.timeOrigin + performance.now()) / 1000);
    if (!sid || !(sid in this.sessions)) return;
    const u = asObj(params.update);
    if (u.sessionUpdate === "config_option_update" && u.configOptions) {
      this.sessions[sid] = { ...this.sessions[sid], configOptions: u.configOptions };
    } else if (u.sessionUpdate === "current_model_update" && u.modelId) {
      const s = this.sessions[sid];
      this.sessions[sid] = { ...s, models: { ...asObj(s.models), currentModelId: u.modelId } };
    }
  }

  private toClient(line: string): void {
    const c = this.client;
    if (!c) return;
    if (c.destroyed || c.errored || !c.writable) { this.drop(c); return; }
    c.write(line + "\n");
  }

  private drop(conn: Socket): void {
    if (this.client === conn) this.client = null;
    conn.destroy();
  }

  // client -> engine ----------------------------------------------------------------------------------------------

  private accept(conn: Socket): void {
    if (this.client) {
      const old = this.client;
      if (!old.destroyed && !old.errored && old.writable) old.end('{"agyhost_event": "replaced"}\n');
      this.client = null;
      setTimeout(() => old.destroy(), 200);
    }
    this.client = conn;
    const gen = ++this.gen;
    conn.on("error", () => this.drop(conn));
    const hello = {
      agyhost: {
        pid: this.proc?.pid, host: process.pid, cwd: this.o.cwd, binary: this.binary, started: this.started,
        init: this.init, sessions: this.sessions, touched: [...this.touched].sort(), active_prompts: this.activePrompts(),
        inherited_prompt_done: true, guarded_cancel: true,
        prompt_receipts: Object.fromEntries(this.receipts),
        steering_receipts: Object.fromEntries(this.steering),
        // The account it signs in with, which the runner checks against its list: the Claude keychain slot, and for
        // agy the HOME holding the Google login.
        account_dir: this.env.CLAUDE_SECURESTORAGE_CONFIG_DIR || "",
        codex_home: this.env.CODEX_HOME || "",
        codex_auth_mtime: this.codexAuthMtime,
        codex_mcp_override: this.env.DISABLE_MCP_CONFIG_FILTERING === "true",
        home: this.home,
        sandbox: this.env.AGENTIX_SANDBOX || "direct",
      },
    };
    this.toClient(JSON.stringify(hello));
    for (const line of this.asks.values()) this.toClient(line);
    const rl = createInterface({ input: conn, crlfDelay: Infinity });
    // A liveness probe may close before reading hello. readline forwards the socket error.
    rl.on("error", () => this.drop(conn));
    rl.on("line", (line) => {
      if (gen !== this.gen) { rl.close(); return; }
      let msg: Json;
      try { msg = JSON.parse(line); } catch { return; }
      if (!msg || typeof msg !== "object") return;
      if (typeof msg.agyhost_forget === "string") {
        this.steering.delete(msg.agyhost_forget);
        return;
      }
      if ("method" in msg && "id" in msg) {
        if (msg.method === "agentix/cancel_idle") {
          const { sessionId, idle } = asObj(msg.params);
          const sid = asStr(sessionId);
          const prompts = [...this.calls.values()].filter(c => c.method === "session/prompt" && c.params.sessionId === sid);
          const sent = !!sid && typeof idle === "number" && prompts.length === 1 &&
            prompts[0].started <= idle && (this.activity.get(sid) ?? 0) < idle;
          if (sent) {
            this.activity.set(sid, (performance.timeOrigin + performance.now()) / 1000);
            this.proc?.stdin?.write(JSON.stringify({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: sid } }) + "\n");
          }
          this.toClient(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sent } }));
          return;
        }
        const receipt = asStr(msg.agyhost_delivery);
        delete msg.agyhost_delivery;
        if (receipt && msg.method === "session/prompt") {
          this.receipts.set(asStr(asObj(msg.params).sessionId), receipt);
          this.toClient(JSON.stringify({ agyhost_event: "accepted", id: msg.id }));
        }
        const steer = msg.method === "_session/steering" ? receipt : undefined;
        if (steer) this.steering.set(steer, "pending");
        const id = ++this.nextId;
        this.calls.set(id, { gen, steer, cid: msg.id, method: asStr(msg.method), params: asObj(msg.params), started: Date.now() / 1000 });
        msg.id = id;
        line = JSON.stringify(msg);
      } else if ("id" in msg) {
        this.asks.delete(msg.id);
      }
      this.proc?.stdin?.write(line + "\n");
    });
    conn.on("close", () => { if (this.client === conn) this.client = null; });
  }

  stopEngine(): void { this.proc?.kill("SIGTERM"); }
}

/** `agyhost.mjs <folder> <socket> [command ...]` */
export async function hostMain(argv: string[], sandboxPrefix?: (backend: string) => string[]): Promise<never> {
  const [cwd, socketPath, ...command] = argv;
  if (!cwd || !socketPath) {
    process.stderr.write("usage: agyhost <folder> <socket> [command ...]\n");
    process.exit(2);
  }
  const host = new EngineHost({ cwd, socketPath, command, sandboxPrefix });
  process.on("SIGTERM", () => host.stopEngine());
  process.on("SIGHUP", () => { /* outlives the terminal or runner that started it */ });
  process.on("SIGPIPE", () => { /* a client gone mid-write */ });
  const code = await host.run();
  process.exit(code);
}
