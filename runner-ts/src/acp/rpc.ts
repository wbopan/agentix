// One connection to an engine host's Unix socket: the host's hello line, then JSON-RPC both ways.

import { connect, Socket } from "node:net";
import { createInterface } from "node:readline";

export class AcpError extends Error {}
/** The runner is letting go of the engine (it is exiting, or a newer runner took the host): not a failure. */
export class AcpDetached extends AcpError {}

export interface HostHello {
  pid: number;
  host?: number;
  cwd?: string;
  binary?: [number, number] | null;
  started?: number;
  init?: Record<string, unknown> | null;
  sessions?: Record<string, Record<string, unknown>>;
  touched?: string[];
  active_prompts?: Record<string, number>;
  inherited_prompt_done?: boolean;
  guarded_cancel?: boolean;
  prompt_receipts?: Record<string, string>;
  steering_receipts?: Record<string, "pending" | "injected" | "promptRequired">;
  account_dir?: string;
  codex_home?: string;
  codex_auth_mtime?: number;
  codex_mcp_override?: boolean;
  home?: string;
  sandbox?: string;
}

export interface RpcResponse {
  id?: number;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
  detached?: boolean;
  closed?: boolean;
  timedOut?: boolean;
  sendError?: string;
}

export interface RpcHandlers {
  hello(hello: HostHello): void;
  /** A notification from the engine (session/update ...). */
  notify(method: string, params: Record<string, unknown>): void;
  /** A request from the engine (a permission prompt, a question); the result is sent back. */
  request(method: string, params: Record<string, unknown>): Promise<unknown>;
  /** A host event: {"agyhost_event": "replaced" | "prompt_done", ...}. */
  hostEvent(event: Record<string, unknown>): void;
}

export interface Delivery { id: string; accepted?(): void }

type Pending = { accepted?: () => void; resolve: (m: RpcResponse) => void };

/** Connects to a host socket; resolves null when nothing listens there. */
export function dial(path: string, timeoutMs = 2000): Promise<Socket | null> {
  return new Promise((resolve) => {
    const s = connect(path);
    const t = setTimeout(() => { s.destroy(); resolve(null); }, timeoutMs);
    s.once("connect", () => { clearTimeout(t); resolve(s); });
    s.once("error", () => { clearTimeout(t); s.destroy(); resolve(null); });
  });
}

export class RpcConnection {
  private pending = new Map<number, Pending>();
  private nextId = 0;
  private answering = 0;
  private idleAction?: () => void;

  // Rechecking a legacy host replaces its only connection. Wait for both
  // directions of RPC, including permission requests on sibling sessions.
  whenIdle(action: () => void): void {
    this.idleAction = action;
    this.checkIdle();
  }

  private checkIdle(): void {
    if (!this.idleAction || this.pending.size || this.answering) return;
    setImmediate(() => {
      if (this.pending.size || this.answering || this.closedFlag) return;
      if (this.sock.writableLength) { this.sock.write("", () => this.checkIdle()); return; }
      const action = this.idleAction;
      this.idleAction = undefined;
      action?.();
    });
  }

  readonly closed: Promise<void>;
  private hello: Promise<HostHello>;
  private closedFlag = false;

  constructor(private readonly sock: Socket, private readonly h: RpcHandlers) {
    let gotHello: (h: HostHello) => void, noHello: (e: Error) => void;
    this.hello = new Promise((ok, fail) => { gotHello = ok; noHello = fail; });
    let first = true;
    const rl = createInterface({ input: sock, crlfDelay: Infinity });
    rl.on("error", () => sock.destroy());
    rl.on("line", (line) => {
      let msg: unknown;
      try { msg = JSON.parse(line); } catch { return; }
      if (first) {
        first = false;
        const hello = (msg as Record<string, unknown> | null)?.agyhost as HostHello | undefined;
        if (!hello?.pid) { noHello(new AcpError("agyhost sent no hello")); sock.destroy(); return; }
        // A prompt_done may follow hello in the same read, before waitHello resumes.
        this.h.hello(hello);
        gotHello(hello);
        return;
      }
      this.dispatch(msg);
    });
    this.closed = new Promise((resolve) => sock.once("close", () => {
      this.closedFlag = true;
      noHello(new AcpError("agyhost closed before its hello"));
      this.failAll({ closed: true });
      resolve();
    }));
    sock.on("error", () => sock.destroy());
  }

  waitHello(timeoutMs = 10_000): Promise<HostHello> {
    return Promise.race([this.hello, new Promise<never>((_, fail) => setTimeout(() => fail(new AcpError("agyhost hello timed out")), timeoutMs))]);
  }

  get isClosed() { return this.closedFlag; }

  private dispatch(raw: unknown): void {
    if (!raw || typeof raw !== "object") return;
    const msg = raw as Record<string, unknown>;
    if (msg.agyhost_event === "accepted" && typeof msg.id === "number") {
      this.pending.get(msg.id)?.accepted?.();
      return;
    }
    if (msg.agyhost_event) { this.h.hostEvent(msg); return; }
    if ("method" in msg && "id" in msg) {
      this.answering++;
      this.h.request(String(msg.method), (msg.params as Record<string, unknown>) || {}).then(
        (result) => this.send({ jsonrpc: "2.0", id: msg.id, result }),
        (e: unknown) => this.send({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: e instanceof Error ? e.message : String(e) } }),
      ).catch(() => { /* connection gone */ }).finally(() => { this.answering--; this.checkIdle(); });
    } else if ("method" in msg) {
      this.h.notify(String(msg.method), (msg.params as Record<string, unknown>) || {});
    } else if ("id" in msg && typeof msg.id === "number") {
      const p = this.pending.get(msg.id);
      if (p) { this.pending.delete(msg.id); p.resolve(msg as RpcResponse); this.checkIdle(); }
    }
  }

  send(obj: unknown): void {
    if (this.closedFlag || this.sock.destroyed || this.sock.errored || !this.sock.writable) throw new AcpError("agy is not running");
    this.sock.write(JSON.stringify(obj) + "\n");
  }

  /** Sends a request; resolves with the raw answer message ({result} or {error}), or {detached: true} when the
   * connection ends first. A non-positive `timeoutMs` (e.g. 0) waits without a timeout. */
  request(method: string, params: unknown, timeoutMs: number, delivery?: Delivery): Promise<RpcResponse> {
    const id = ++this.nextId;
    return new Promise((resolve) => {
      const t = timeoutMs > 0
        ? setTimeout(() => { this.pending.delete(id); resolve({ timedOut: true }); this.checkIdle(); }, timeoutMs)
        : null;
      this.pending.set(id, { accepted: delivery?.accepted, resolve: (m) => { if (t) clearTimeout(t); resolve(m); } });
      try {
        this.send({ jsonrpc: "2.0", id, method, params, agyhost_delivery: delivery?.id || undefined });
        // Older hosts have no receipt channel. Do not replay a submitted prompt on them.
        if (delivery && !delivery.id) delivery.accepted?.();
      } catch (e) {
        if (t) clearTimeout(t);
        this.pending.delete(id);
        this.checkIdle();
        resolve({ sendError: String((e as Error).message) });
      }
    });
  }

  failAll(answer: Record<string, unknown>): void {
    const all = [...this.pending.values()];
    this.pending.clear();
    for (const p of all) p.resolve(answer);
  }

  close(): void { this.sock.destroy(); }
}
