// Unified EnginePool for Antigravity, Claude Code, and Codex (replaces AcpPool, ClaudePool, CodexPool).
// Single-threaded, no fixed 6 s global spawn lock, clean adoption of surviving Python or TS engine hosts.

import { execFile } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { agyAccount, agyBin, agyBinary, agyFind, agyHome, agySocket, agySocketAccount, agySocketDir, agySocketFresh, agySpec, sameBinary } from "../engines/agy";
import { claudeAccount, claudeAccounts, claudeExecutable, claudeFind, claudeSocket, claudeSpec } from "../engines/claude";
import { CODEX_SHARED, codexAccount, codexAccounts, codexEnv, codexFind, codexSocket, codexSpec } from "../engines/codex";
import { baseEnv } from "../engines/common";
import { shuttingDown } from "../env/lifecycle";
import { log, now } from "../env/log";
import { DEFAULT_WORKSPACE, HOME, isMac } from "../env/paths";
import { sandboxedEnv } from "../sandbox/index";
import { isWorktreeCwd } from "../home/worktrees";
import { agyVersion } from "../plugins/settings";
import { EngineProcess, type EngineListener } from "./engine";
import { AcpDetached, AcpError, dial, type HostHello } from "./rpc";

const execFileAsync = promisify(execFile);

export const AGY_IDLE_SEC = 1800;
export const AGY_WORKTREE_IDLE_SEC = 600;
export const MAX_DRAINING_PER_KEY = 3;
export const STALE_HOST_WAIT_MS = 5000;
export const RECYCLE_BYTES = 1536 * 1024 * 1024;
export const RECYCLE_EVERY_SEC = 2 * 3600;

export function agyPoolKey(folder: string | null | undefined, account?: string | null): string {
  const hit = account ? agyFind(account.trim()) : null;
  const aid = hit ? hit.slot : account?.trim() || agyAccount(null).slot;
  let real = folder || HOME;
  try { real = realpathSync(real); } catch { /* keep given */ }
  return `${aid}\0${real}`;
}

export function splitAgyKey(k: string): [string, string] {
  const i = k.indexOf("\0");
  return i < 0 ? [k, HOME] : [k.slice(0, i), k.slice(i + 1)];
}

export async function processFootprint(pid: number): Promise<number> {
  try {
    if (isMac) {
      const { stdout } = await execFileAsync("footprint", ["-p", String(pid)], { timeout: 20_000 });
      const m = /phys_footprint:\s*([\d.]+)\s*([KMG]B)/.exec(stdout);
      if (!m) return 0;
      const mult = m[2] === "KB" ? 1 << 10 : m[2] === "MB" ? 1 << 20 : 1 << 30;
      return Math.trunc(Number(m[1]) * mult);
    }
    const raw = readFileSync(`/proc/${pid}/status`, "utf8");
    let kb = 0;
    for (const line of raw.split("\n")) {
      if (line.startsWith("VmRSS:") || line.startsWith("VmSwap:")) {
        kb += parseInt(line.split(/\s+/)[1] || "0", 10) || 0;
      }
    }
    return kb * 1024;
  } catch {
    return 0;
  }
}

async function probeSocketHello(path: string): Promise<HostHello | null> {
  const sock = await dial(path);
  if (!sock) return null;
  return new Promise<HostHello | null>((resolve) => {
    let buf = "";
    const timer = setTimeout(() => { sock.destroy(); resolve(null); }, 5000);
    sock.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const nl = buf.indexOf("\n");
      if (nl >= 0) {
        clearTimeout(timer);
        sock.destroy();
        try {
          const parsed = JSON.parse(buf.slice(0, nl));
          resolve((parsed?.agyhost ?? null) as HostHello | null);
        } catch {
          resolve(null);
        }
      }
    });
    sock.on("error", () => { clearTimeout(timer); resolve(null); });
    sock.on("close", () => { clearTimeout(timer); resolve(null); });
  });
}

export interface PoolCallbacks {
  folderForSession(sid: string, cwd?: string | null): string;
  agyAccountOf(sid: string): string;
  isSessionActive(sid: string): boolean;
  onSessionUnpinned(sid: string): void;
  onHostRotated(key: string, keepSids: Set<string>): void;
  onHostIdleStopped(key: string, host: EngineProcess): void;
  folderIdle(key: string, seconds: number): boolean;
  folderQuiet(key: string): boolean;
  claudeIdle(seconds: number, account: string): boolean;
  codexIdle(seconds: number, account: string): boolean;
  idleFor(seconds: number): boolean;
  telemetry?(kind: string, data: Record<string, unknown>): void;
}

export class EnginePools {
  readonly agyByKey = new Map<string, EngineProcess>();
  readonly agyDraining: EngineProcess[] = [];
  readonly agyPinned = new Map<string, EngineProcess>();
  readonly claudeByAccount = new Map<string, EngineProcess>();
  readonly codexByAccount = new Map<string, EngineProcess>();

  private readonly recycled = new Map<string, number>();
  private reapTimer: ReturnType<typeof setInterval> | null = null;
  private updaterTimer: ReturnType<typeof setInterval> | null = null;
  private lastCommands: unknown[] = [];

  constructor(
    private readonly listener: EngineListener,
    private readonly cb: PoolCallbacks,
    private readonly opts: { sandbox?: "bwrap" | "seatbelt" | "direct"; hostScript?: string } = {},
  ) {}

  private get backend(): "bwrap" | "seatbelt" | "direct" {
    return this.opts.sandbox ?? "direct";
  }

  private hostOpts() {
    const backend = this.backend;
    return {
      sandboxEnv: (kind: "agy" | "claude" | "codex", env: NodeJS.ProcessEnv) => sandboxedEnv(backend, kind, env),
    };
  }

  // ---- Antigravity pool ------------------------------------------------------------------------------------------

  agyProcs(): EngineProcess[] {
    const out: EngineProcess[] = [...this.agyByKey.values()];
    const seen = new Set(out);
    for (const d of this.agyDraining) {
      if (!seen.has(d)) { out.push(d); seen.add(d); }
    }
    return out;
  }

  get agyReady(): boolean {
    return this.agyProcs().every((a) => a.ready.isOpen);
  }

  agyHostFor(sid: string): EngineProcess | null {
    const d = this.agyPinned.get(sid);
    if (d) {
      if (!d.stopped && d.alive()) return d;
      this.agyPinned.delete(sid);
    }
    return this.agyByKey.get(agyPoolKey(this.cb.folderForSession(sid), this.cb.agyAccountOf(sid))) ?? null;
  }

  unpinAgySession(sid: string): EngineProcess | null {
    const prev = this.agyPinned.get(sid) ?? null;
    this.agyPinned.delete(sid);
    return prev;
  }

  unpinAgyHost(acp: EngineProcess): Set<string> {
    const idx = this.agyDraining.indexOf(acp);
    if (idx >= 0) this.agyDraining.splice(idx, 1);
    const sids = new Set<string>();
    for (const [sid, h] of [...this.agyPinned.entries()]) {
      if (h === acp) {
        this.agyPinned.delete(sid);
        sids.add(sid);
      }
    }
    return sids;
  }

  getAgy(folder: string | null | undefined, opts: { adopted?: boolean; account?: string | null; socketPath?: string } = {}): EngineProcess {
    if (opts.account && !agyFind(opts.account)) {
      throw new AcpError(`Antigravity account ${opts.account} is not configured on this machine; refusing to fall back to default`);
    }
    const k = agyPoolKey(folder, opts.account);
    const [aid, realFolder] = splitAgyKey(k);
    if (!agyFind(aid)) {
      throw new AcpError(`Antigravity account ${aid} is not configured on this machine; refusing to fall back to default`);
    }
    let a = this.agyByKey.get(k);
    if (a && a.handingOff()) return a;
    if (!a || a.stopped) {
      if (shuttingDown()) throw new AcpDetached("the runner is shutting down");
      const spec = agySpec(realFolder, aid, { ...this.hostOpts(), socketPath: opts.socketPath });
      a = new EngineProcess(spec, this.listener, { adopted: opts.adopted });
      this.agyByKey.set(k, a);
      a.start();
    }
    a.used = now();
    return a;
  }

  agyForSession(sid: string, cwd?: string | null): EngineProcess {
    const d = this.agyPinned.get(sid);
    if (d) {
      if (!d.stopped && d.alive()) {
        d.used = now();
        return d;
      }
      this.agyPinned.delete(sid);
    }
    return this.getAgy(this.cb.folderForSession(sid, cwd), { account: this.cb.agyAccountOf(sid) });
  }

  rotateBusyAgyHost(k: string, oldAcp: EngineProcess, keepSids: Iterable<string>): EngineProcess | null {
    const keep = new Set(keepSids);
    const cur = this.agyByKey.get(k);
    if (cur !== oldAcp) return cur ?? null;
    if (shuttingDown()) throw new AcpDetached("the runner is shutting down");
    const liveDraining = this.agyDraining.filter((d) => !d.stopped && d.alive() && agyPoolKey(d.cwd, d.account) === k).length;
    if (liveDraining >= MAX_DRAINING_PER_KEY) return null;
    const [aid, realFolder] = splitAgyKey(k);
    oldAcp.draining = true;
    if (!this.agyDraining.includes(oldAcp)) this.agyDraining.push(oldAcp);
    for (const sid of keep) this.agyPinned.set(sid, oldAcp);
    const spec = agySpec(realFolder, aid, { ...this.hostOpts(), socketPath: agySocketFresh(realFolder, aid) });
    const newAcp = new EngineProcess(spec, this.listener);
    this.agyByKey.set(k, newAcp);
    newAcp.used = now();
    newAcp.start();

    this.cb.onHostRotated(k, keep);
    for (const sid of Object.keys(oldAcp.adopted)) {
      if (!keep.has(sid)) delete oldAcp.adopted[sid];
    }
    log("rotating busy stale agy host", k, "draining host_pid", oldAcp.hostPid, "pinned", keep.size);
    this.cb.telemetry?.("agy_host_rotate", { account: aid, pinned: keep.size });
    return newAcp;
  }

  drainAgy(): number {
    let stopped = 0;
    for (const d of [...this.agyDraining]) {
      if (d.stopped || !d.alive()) {
        this.unpinAgyHost(d);
        continue;
      }
      const pinnedSids = [...this.agyPinned.entries()].filter(([, h]) => h === d).map(([sid]) => sid);
      const activePrompts = new Set(Object.keys(d.activePrompts));
      const stillBusy = new Set<string>();
      const unpinIdle: string[] = [];
      for (const sid of pinnedSids) {
        if (activePrompts.has(sid) || this.cb.isSessionActive(sid)) stillBusy.add(sid);
        else unpinIdle.push(sid);
      }
      for (const sid of unpinIdle) {
        if (this.agyPinned.get(sid) === d) this.agyPinned.delete(sid);
        this.cb.onSessionUnpinned(sid);
      }
      if (!stillBusy.size && !activePrompts.size) {
        this.unpinAgyHost(d);
        log("agy acp drained, stopping", agyPoolKey(d.cwd, d.account), "host_pid", d.hostPid);
        d.stop();
        stopped++;
      }
    }
    return stopped;
  }

  get agyCaps(): Record<string, unknown> {
    for (const a of this.agyProcs()) if (Object.keys(a.caps).length) return a.caps;
    return {};
  }

  agyStale(): boolean {
    const disk = agyBinary();
    return disk !== null && this.agyProcs().some((a) => a.binary && !sameBinary(a.binary, disk));
  }

  restartAllAgy(): void {
    for (const d of [...this.agyDraining]) {
      this.unpinAgyHost(d);
      d.stop();
    }
    for (const a of this.agyByKey.values()) a.restart();
  }

  agyCommands(sid?: string | null, folder?: string | null): unknown[] {
    const clean = (raw: unknown[]) =>
      raw
        .filter((c): c is { name: unknown; description?: unknown } => Boolean(c && typeof c === "object" && "name" in c && (c as { name?: unknown }).name))
        .map((c) => ({ name: String(c.name), description: String(c.description || "") }));
    if (sid) {
      const host = this.agyHostFor(sid);
      const cmds = host?.sessionCommands[sid];
      if (cmds?.length) { this.lastCommands = clean(cmds); return this.lastCommands; }
    }
    if (folder) {
      const host = this.agyByKey.get(agyPoolKey(folder));
      if (host?.commands?.length) { this.lastCommands = clean(host.commands); return this.lastCommands; }
    }
    for (const a of this.agyProcs()) {
      for (const list of Object.values(a.sessionCommands)) {
        if (list.length) { this.lastCommands = clean(list); return this.lastCommands; }
      }
    }
    return this.lastCommands;
  }

  // ---- Claude pool -----------------------------------------------------------------------------------------------

  getClaude(account?: string | null, adopted = false): EngineProcess {
    const hit = claudeFind(account);
    if (!hit) {
      if (account) throw new AcpError(`Claude Code account ${account} is not configured on this machine`);
    }
    const aid = hit ? hit.slot : claudeAccount(null).slot;
    let a = this.claudeByAccount.get(aid);
    if (a && a.handingOff()) return a;
    if (!a || a.stopped) {
      if (shuttingDown()) throw new AcpDetached("the runner is shutting down");
      const spec = claudeSpec(aid, this.hostOpts());
      a = new EngineProcess(spec, this.listener, { adopted });
      this.claudeByAccount.set(aid, a);
      a.start();
    }
    a.used = now();
    return a;
  }

  claudeReadyFor(account?: string | null): boolean {
    const aid = claudeFind(account)?.slot ?? account ?? "claude-code";
    const a = this.claudeByAccount.get(aid);
    return Boolean(a && !a.stopped && a.ready.isOpen);
  }

  // ---- Codex pool ------------------------------------------------------------------------------------------------

  private codexStarting = new Map<string, Promise<EngineProcess>>();

  async getCodex(account?: string | null, adopted = false): Promise<EngineProcess> {
    const hit = codexFind(account);
    if (!hit && account) throw new AcpError(`Codex account ${account} is not configured on this machine`);
    const aid = hit ? hit.slot : codexAccount(null)?.slot ?? "codex";
    const existing = this.codexByAccount.get(aid);
    if (existing && (existing.handingOff() || !existing.stopped)) {
      existing.used = now();
      return existing;
    }
    const inflight = this.codexStarting.get(aid);
    if (inflight) {
      const proc = await inflight;
      proc.used = now();
      return proc;
    }
    if (shuttingDown()) throw new AcpDetached("the runner is shutting down");
    const creating = (async () => {
      const env = await codexEnv(aid);
      const spec = codexSpec(aid, { ...this.hostOpts(), env });
      const proc = new EngineProcess(spec, this.listener, { adopted });
      this.codexByAccount.set(aid, proc);
      proc.start();
      proc.used = now();
      return proc;
    })();
    this.codexStarting.set(aid, creating);
    try {
      return await creating;
    } finally {
      if (this.codexStarting.get(aid) === creating) this.codexStarting.delete(aid);
    }
  }

  codexHostSync(account?: string | null): EngineProcess | null {
    const aid = codexFind(account)?.slot ?? account ?? "codex";
    return this.codexByAccount.get(aid) ?? null;
  }

  codexReadyFor(account?: string | null): boolean {
    const a = this.codexHostSync(account);
    return Boolean(a && !a.stopped && a.ready.isOpen);
  }

  // ---- Adoption, lifecycle, reaping, updater ---------------------------------------------------------------------

  async adoptAll(): Promise<void> {
    const adopting: EngineProcess[] = [];
    // 1. Antigravity sockets
    const dir = agySocketDir();
    let names: string[] = [];
    try { names = readdirSync(dir).filter((n) => n.endsWith(".sock")); } catch { names = []; }
    const byKey = new Map<string, Array<{ started: number; path: string; hello: HostHello }>>();
    for (const name of names) {
      const path = join(dir, name);
      const hello = await probeSocketHello(path);
      if (!hello) {
        try { unlinkSync(path); } catch { /* ignore */ }
        continue;
      }
      const account = agySocketAccount(path, hello.cwd || "");
      if (account !== null) {
        const k = agyPoolKey(hello.cwd, account);
        const list = byKey.get(k) ?? [];
        list.push({ started: Number(hello.started) || 0, path, hello });
        byKey.set(k, list);
      }
    }
    for (const [k, entries] of byKey) {
      entries.sort((a, b) => b.started - a.started);
      const [aid, folder] = splitAgyKey(k);
      const primary = entries[0];
      const host = this.getAgy(folder, { adopted: true, account: aid, socketPath: primary.path });
      if ((primary.hello.sandbox || "direct") !== this.backend && !Object.keys(primary.hello.active_prompts || {}).length) {
        log("adopted idle agy host has mismatched sandbox, restarting", k, primary.hello.sandbox || "direct", "->", this.backend);
        if (primary.hello.host) { try { process.kill(primary.hello.host, "SIGTERM"); } catch { /* ignore */ } }
        host.restart();
      } else adopting.push(host);
      const primarySids = new Set(Object.keys(primary.hello.sessions || {}));
      for (const extra of entries.slice(1)) {
        if (shuttingDown()) break;
        const spec = agySpec(folder, aid, { ...this.hostOpts(), socketPath: extra.path });
        const d = new EngineProcess(spec, this.listener, { adopted: true, draining: true });
        const pinSids = new Set([
          ...Object.keys(extra.hello.active_prompts || {}),
          ...Object.keys(extra.hello.sessions || {}),
        ]);
        this.agyDraining.push(d);
        for (const sid of pinSids) if (!primarySids.has(sid)) this.agyPinned.set(sid, d);
        d.start();
        adopting.push(d);
      }
    }

    // 2. Claude sockets
    for (const acc of claudeAccounts()) {
      const sp = claudeSocket(acc.slot);
      const hello = existsSync(sp) ? await probeSocketHello(sp) : null;
      if (hello) {
        const host = this.getClaude(acc.slot, true);
        if ((hello.sandbox || "direct") !== this.backend && !Object.keys(hello.active_prompts || {}).length) {
          log("adopted idle claude host has mismatched sandbox, restarting", acc.slot, hello.sandbox || "direct", "->", this.backend);
          if (hello.host) { try { process.kill(hello.host, "SIGTERM"); } catch { /* ignore */ } }
          host.restart();
        } else adopting.push(host);
      }
    }

    // 3. Codex sockets
    for (const acc of codexAccounts()) {
      const sp = codexSocket(acc.slot);
      const hello = existsSync(sp) ? await probeSocketHello(sp) : null;
      if (hello) {
        const host = await this.getCodex(acc.slot, true);
        if ((hello.sandbox || "direct") !== this.backend && !Object.keys(hello.active_prompts || {}).length) {
          log("adopted idle codex host has mismatched sandbox, restarting", acc.slot, hello.sandbox || "direct", "->", this.backend);
          if (hello.host) { try { process.kill(hello.host, "SIGTERM"); } catch { /* ignore */ } }
          host.restart();
        } else adopting.push(host);
      }
    }

    // Probe connections are short-lived. Only the persistent client sees prompt_done
    // and installs the authoritative active prompt set before pending.json is drained.
    await Promise.all(adopting.map(async host => {
      if (!await host.ready.wait(15_000)) throw new AcpError(`Timed out adopting ${host.kind} host`);
    }));
  }

  async start(): Promise<void> {
    await this.adoptAll();
    if (!this.reapTimer) {
      this.reapTimer = setInterval(() => void this.reapTick(), 60_000);
      this.reapTimer.unref();
    }
  }

  startUpdater(): void {
    if (this.updaterTimer) return;
    const CHECK_SEC = 6 * 3600;
    const QUIET_SEC = 600;
    let last = now() - CHECK_SEC + 300;
    this.updaterTimer = setInterval(async () => {
      if (shuttingDown()) return;
      try {
        if (now() - last >= CHECK_SEC) {
          last = now();
          for (const [label, bin] of [["agy", agyBin()], ["claude", claudeExecutable()]] as const) {
            try {
              const { stdout, stderr } = await execFileAsync(bin, ["update"], { env: baseEnv(), timeout: 600_000 });
              const lines = (stdout + "\n" + stderr).trim().split("\n").filter(Boolean);
              log(`${label} update:`, lines[lines.length - 1] || "ok");
            } catch (e: unknown) {
              log(`${label} update failed:`, String(e instanceof Error ? e.message : e).slice(0, 200));
            }
          }
        }
        if (this.agyStale() && this.cb.idleFor(QUIET_SEC)) {
          const ver = agyVersion();
          log("agy binary changed: restarting acp on", ver);
          this.cb.telemetry?.("agy_update", { version: ver });
          this.restartAllAgy();
        }
      } catch (e) {
        log("updater tick failed", e);
      }
    }, 60_000);
    this.updaterTimer.unref();
  }

  private async reapTick(): Promise<void> {
    if (shuttingDown()) return;
    try {
      const homeReal = splitAgyKey(agyPoolKey(HOME))[1];
      const wsReal = splitAgyKey(agyPoolKey(DEFAULT_WORKSPACE))[1];
      for (const [k, a] of [...this.agyByKey.entries()]) {
        const [, folder] = splitAgyKey(k);
        if (!a.stopped && a.wrongAccount(this.backend) && this.cb.folderIdle(k, 120)) {
          log("agy acp sandbox/account mismatch, restarting", k, a.hello?.sandbox || "direct", "->", this.backend, a.hello?.home || "", "->", agyHome(a.account));
          this.cb.telemetry?.("agy_account_restart", { account: a.account });
          a.restart();
          continue;
        }
        const idle = isWorktreeCwd(folder) ? AGY_WORKTREE_IDLE_SEC : AGY_IDLE_SEC;
        if (folder === homeReal || folder === wsReal || now() - a.used < idle || !this.cb.folderIdle(k, idle)) continue;
        log("agy acp idle, stopping", k);
        if (this.agyByKey.get(k) === a) {
          this.agyByKey.delete(k);
          this.cb.onHostIdleStopped(k, a);
          a.stop();
        }
      }
      // Recycle bloated agy hosts
      for (const [k, a] of [...this.agyByKey.entries()]) {
        if (a.stopped || !a.ready.isOpen || !a.pid || now() - (this.recycled.get(k) || 0) < RECYCLE_EVERY_SEC) continue;
        const size = await processFootprint(a.pid);
        if (size < RECYCLE_BYTES || !this.cb.folderQuiet(k)) continue;
        this.recycled.set(k, now());
        log(`agy acp at ${size >> 20} MB with nothing at work, restarting`, k);
        this.cb.telemetry?.("agy_recycle", { mb: size >> 20, uptime: Math.round(now() - (a.started || now())) });
        a.restart();
      }
      this.drainAgy();

      // Reap mismatched or idle Claude & Codex hosts
      for (const [aid, a] of [...this.claudeByAccount.entries()]) {
        if (!a.stopped && a.wrongAccount(this.backend) && this.cb.claudeIdle(120, aid)) {
          log("claude acp sandbox/account mismatch, restarting", aid, a.hello?.sandbox || "direct", a.hello?.account_dir || "default");
          this.cb.telemetry?.("claude_account_restart", { account: aid });
          a.restart();
          continue;
        }
        if (now() - a.used >= AGY_IDLE_SEC && this.cb.claudeIdle(AGY_IDLE_SEC, aid)) {
          log("claude acp idle, stopping", aid);
          this.claudeByAccount.delete(aid);
          a.stop();
        }
      }
      for (const [aid, a] of [...this.codexByAccount.entries()]) {
        if (!a.stopped && a.wrongAccount(this.backend) && this.cb.codexIdle(120, aid)) {
          log("codex acp sandbox/account mismatch, restarting", aid, a.hello?.sandbox || "direct", a.hello?.codex_home || "default");
          a.restart();
          continue;
        }
        if (!a.stopped && a.hello?.codex_auth_mtime && this.cb.codexIdle(10, aid)) {
          const accCur = codexAccount(aid);
          const authP = join(accCur?.auth.dir || CODEX_SHARED, "auth.json");
          const curM = fileMtimeSec(authP);
          if (curM && curM > a.hello.codex_auth_mtime) {
            log("codex auth.json refreshed, restarting idle host", aid);
            a.hello.codex_auth_mtime = curM;
            a.restart();
            continue;
          }
        }
        if (now() - a.used >= AGY_IDLE_SEC && this.cb.codexIdle(AGY_IDLE_SEC, aid)) {
          log("codex acp idle, stopping", aid);
          this.codexByAccount.delete(aid);
          a.stop();
        }
      }
    } catch (e) {
      log("pool reap failed", e);
    }
  }

  allHosts(): EngineProcess[] {
    return [...this.agyProcs(), ...this.claudeByAccount.values(), ...this.codexByAccount.values()];
  }

  detachAll(): void {
    if (this.reapTimer) { clearInterval(this.reapTimer); this.reapTimer = null; }
    if (this.updaterTimer) { clearInterval(this.updaterTimer); this.updaterTimer = null; }
    for (const h of this.allHosts()) h.detach();
  }
}

export function fileMtimeSec(path: string): number {
  try { return statSync(path).mtimeMs / 1000; } catch { return 0; }
}
