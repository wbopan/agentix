// The long-running processes of an environment's container: the `services` of the environment config.
// Single-threaded async port of runner/services.py (no thread locks).

import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync } from "node:fs";
import { basename, dirname, join, normalize, resolve } from "node:path";
import { readJson, writeJsonAtomic } from "../env/fsx";
import { log as baseLog } from "../env/log";
import { CONFIG, expandHome, HOME, isMac, STATE } from "../env/paths";
import { r2State, type R2State } from "./state";

export const START_AFTER_MS = 30_000;
export const STOP_AFTER_MS = 120_000;
export const SAVE_EVERY_MS = 60_000;
export const TICK_MS = 5_000;
export const LOG_LIMIT = 5 << 20;
export const DRIVE_UNMOUNT_TIMEOUT_MS = 25_000;

export interface ServiceSpec {
  name: string;
  command: string;
  enabled?: boolean;
  state?: string;
}

interface ProcRec {
  pid: number;
  started: string | number | null;
  command: string;
  since: number;
  fails: number;
  next: number;
  child?: ChildProcess;
}

const log = (...parts: unknown[]) => baseLog("services:", ...parts);

const DEFAULT_PATH = [
  join(HOME, ".local", "bin"),
  join(HOME, ".gemini", "bin"),
  "/usr/local/bin",
  "/usr/bin",
  "/bin",
].join(":");

export function startedAt(pid: number): string | number | null {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (isMac || !existsSync("/proc/self")) {
    try {
      const out = execFileSync("ps", ["-o", "stat=,lstart=", "-p", String(pid)], { encoding: "utf8", timeout: 5000 }).trim();
      const sp = out.search(/\s+/);
      if (sp < 0) return null;
      const stat = out.slice(0, sp);
      if (stat[0] === "Z" || stat[0] === "X") return null;
      return out.slice(sp).trim().replace(/\s+/g, " ");
    } catch { return null; }
  }
  try {
    const raw = readFileSync(`/proc/${pid}/stat`, "utf8");
    const rp = raw.lastIndexOf(")");
    if (rp < 0) return null;
    const fields = raw.slice(rp + 1).trim().split(/\s+/);
    if (fields[0] === "Z" || fields[0] === "X") return null;
    const v = Number(fields[19]);
    return Number.isFinite(v) ? v : null;
  } catch { return null; }
}

function unescapeMountPath(p: string): string {
  return p.replace(/\\040/g, " ").replace(/\\011/g, "\t").replace(/\\012/g, "\n").replace(/\\134/g, "\\");
}

function which(name: string): string | null {
  for (const dir of (process.env.PATH || DEFAULT_PATH).split(":")) {
    if (!dir) continue;
    const full = join(dir, name);
    try {
      const st = statSync(full);
      if (st.isFile() && (st.mode & 0o111)) return full;
    } catch { /* continue */ }
  }
  return null;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class Supervisor {
  readonly configPath: string;
  readonly dir: string;
  readonly drivePidPath: string;
  readonly procMounts: string;
  readonly startAfterMs: number;
  readonly stopAfterMs: number;
  readonly saveEveryMs: number;
  readonly tickMs: number;
  readonly state: R2State;

  upSince: number | null = null;
  downSince: number | null = performance.now();
  active = false;
  shutdown = false;
  procs = new Map<string, ProcRec>();
  lastSave = 0;

  private timer: ReturnType<typeof setInterval> | null = null;
  private tickBusy = false;
  private saveBusy = false;
  private saveChain: Promise<void> = Promise.resolve();
  private haltShutdownPromise: Promise<void> | null = null;

  constructor(opts: {
    configPath?: string;
    dir?: string;
    drivePidPath?: string;
    procMounts?: string;
    startAfterMs?: number;
    stopAfterMs?: number;
    saveEveryMs?: number;
    tickMs?: number;
    state?: R2State;
  } = {}) {
    this.configPath = opts.configPath ?? join(CONFIG, "environment.json");
    this.dir = opts.dir ?? join(STATE, "services");
    this.drivePidPath = opts.drivePidPath ?? join(dirname(this.dir), "rclone-drive.pid");
    this.procMounts = opts.procMounts ?? "/proc/mounts";
    this.startAfterMs = opts.startAfterMs ?? START_AFTER_MS;
    this.stopAfterMs = opts.stopAfterMs ?? STOP_AFTER_MS;
    this.saveEveryMs = opts.saveEveryMs ?? SAVE_EVERY_MS;
    this.tickMs = opts.tickMs ?? TICK_MS;
    this.state = opts.state ?? r2State;
    mkdirSync(this.dir, { recursive: true });
    this.adopt();
  }

  status() {
    return Object.keys(this.configured(true)).map(name => ({ name, running: this.alive(name) }));
  }

  driveMounted(): boolean {
    const raw = readJson<{ mount?: string } | null>(this.drivePidPath, null);
    return this.isDriveMounted(raw?.mount || join(HOME, "drive"));
  }

  configured(includeDisabled = false): Record<string, ServiceSpec> {
    const raw = readJson<Record<string, unknown> | null>(this.configPath, null);
    if (!raw || typeof raw !== "object") return {};
    const body = (raw.body && typeof raw.body === "object" ? raw.body : raw) as Record<string, unknown>;
    const items = Array.isArray(body.services) ? body.services : [];
    const out: Record<string, ServiceSpec> = {};
    for (const s of items) {
      if (s && typeof s === "object" && typeof (s as ServiceSpec).name === "string" && typeof (s as ServiceSpec).command === "string") {
        const spec = s as ServiceSpec;
        if (spec.name && spec.command && (includeDisabled || spec.enabled !== false)) out[spec.name] = spec;
      }
    }
    return out;
  }

  connected(): void {
    if (this.shutdown) return;
    this.upSince = performance.now();
    this.downSince = null;
  }

  disconnected(): void {
    if (this.downSince === null) this.downSince = performance.now();
    this.upSince = null;
  }

  private adopt(): void {
    let names: string[];
    try { names = readdirSync(this.dir); } catch { return; }
    for (const f of names) {
      if (!f.endsWith(".pid")) continue;
      const rec = readJson<Record<string, unknown> | null>(join(this.dir, f), null);
      if (!rec) continue;
      const pid = Number(rec.pid);
      if (pid && startedAt(pid) === rec.started) {
        const name = f.slice(0, -4);
        this.procs.set(name, {
          pid,
          started: rec.started as string | number,
          command: String(rec.command || ""),
          since: Number(rec.since || 0),
          fails: 0,
          next: 0,
        });
        log("took over", name, "pid", pid);
      }
    }
  }

  private alive(name: string): boolean {
    const rec = this.procs.get(name);
    return Boolean(rec && startedAt(rec.pid) === rec.started);
  }

  private startService(name: string, spec: ServiceSpec): void {
    const logf = join(this.dir, `${name}.log`);
    try {
      if (existsSync(logf) && statSync(logf).size > LOG_LIMIT) renameSync(logf, `${logf}.1`);
    } catch { /* ignore */ }
    const script = `set -a; [ -f ~/.env ] && . ~/.env; set +a; exec ${spec.command}`;
    const env = { ...process.env, HOME, PATH: DEFAULT_PATH, PYTHONUNBUFFERED: "1" };
    const fd = openSync(logf, "a");
    let child: ChildProcess;
    try {
      child = spawn("bash", ["-c", script], {
        cwd: HOME,
        env,
        detached: true,
        stdio: ["ignore", fd, fd],
      });
      child.unref();
    } finally {
      closeSync(fd);
    }
    const prev = this.procs.get(name);
    const pid = child.pid!;
    const rec = { pid, started: startedAt(pid), command: spec.command, since: Date.now() / 1000 };
    writeJsonAtomic(join(this.dir, `${name}.pid`), rec);
    this.procs.set(name, { ...rec, fails: prev?.fails ?? 0, next: 0, child });
    log("started", name, "pid", pid);
  }

  private async stopService(name: string): Promise<void> {
    const rec = this.procs.get(name);
    this.procs.delete(name);
    if (rec && startedAt(rec.pid) === rec.started) {
      try {
        process.kill(-rec.pid, "SIGTERM");
        let exited = false;
        for (let i = 0; i < 50; i++) {
          if (startedAt(rec.pid) !== rec.started) { exited = true; break; }
          await sleep(100);
        }
        if (!exited) process.kill(-rec.pid, "SIGKILL");
      } catch { /* ignore */ }
      log("stopped", name);
    }
    try { unlinkSync(join(this.dir, `${name}.pid`)); } catch { /* ignore */ }
  }

  private saveFolders(specs: Record<string, ServiceSpec>, force = false): Promise<void> {
    if (!force && this.saveBusy) return Promise.resolve();
    const run = this.saveChain.then(async () => {
      this.saveBusy = true;
      try {
        const folders = [...new Set(Object.values(specs).map((s) => s.state).filter((x): x is string => Boolean(x)))].sort();
        for (const folder of folders) {
          try {
            if (await this.state.saveFolder(folder)) log("kept", folder, "in R2");
          } catch (e) {
            log("could not keep", folder, String(e));
          }
        }
        this.lastSave = performance.now();
      } finally {
        this.saveBusy = false;
      }
    });
    this.saveChain = run.catch(() => undefined);
    return run;
  }

  private isDriveMounted(mountDir: string): boolean {
    const target = normalize(resolve(mountDir));
    let realTarget: string | null = null;
    try { realTarget = realpathSync(target); } catch { realTarget = null; }
    try {
      for (const line of readFileSync(this.procMounts, "utf8").split("\n")) {
        const parts = line.split(/\s+/);
        if (parts.length < 2) continue;
        const mp = normalize(unescapeMountPath(parts[1]));
        if (mp === target || (realTarget && mp === realTarget)) return true;
      }
    } catch { return false; }
    return false;
  }

  private async unmountOneDrive(mountDir: string, timeoutMs: number): Promise<boolean> {
    const normMount = normalize(resolve(mountDir));
    let pid: number | null = null;
    let started: string | number | null = null;
    let pidMatches = false;
    const rec = readJson<Record<string, unknown> | null>(this.drivePidPath, null);
    if (rec) {
      const recMount = normalize(resolve(String(rec.mount || normMount)));
      if (recMount === normMount) {
        pidMatches = true;
        const cand = Number(rec.pid);
        if (cand && rec.started !== undefined && rec.started !== null && startedAt(cand) === rec.started) {
          pid = cand;
          started = rec.started as string | number;
        }
      }
    }
    const mounted = this.isDriveMounted(normMount);
    if (!mounted && pid === null) {
      if (pidMatches) {
        try { unlinkSync(this.drivePidPath); } catch { /* ignore */ }
      }
      return false;
    }

    log("flushing and unmounting drive:", normMount);
    const deadline = performance.now() + Math.max(timeoutMs, 1000);
    const syncBin = which("sync");
    if (syncBin) {
      try { execFileSync(syncBin, [], { timeout: 5000 }); } catch { /* ignore */ }
    }
    if (pid !== null) {
      try { process.kill(pid, "SIGTERM"); } catch { /* ignore */ }
      const graceUntil = Math.min(deadline, performance.now() + Math.min(timeoutMs * 0.7, 20_000));
      while (performance.now() < graceUntil) {
        if (startedAt(pid) !== started && !this.isDriveMounted(normMount)) break;
        await sleep(200);
      }
    }
    if (this.isDriveMounted(normMount)) {
      const unmountBin = which("fusermount3") || which("fusermount") || which("umount");
      if (unmountBin) {
        const base = basename(unmountBin);
        const args = base.startsWith("fusermount") ? ["-u", normMount] : [normMount];
        try { execFileSync(unmountBin, args, { timeout: Math.max(5000, deadline - performance.now()) }); } catch { /* ignore */ }
        const waitUntil = Math.min(deadline, performance.now() + 3000);
        while (performance.now() < waitUntil && this.isDriveMounted(normMount)) await sleep(200);
        if (this.isDriveMounted(normMount)) {
          const lazyArgs = base.startsWith("fusermount") ? ["-u", "-z", normMount] : ["-l", normMount];
          try { execFileSync(unmountBin, lazyArgs, { timeout: 5000 }); } catch { /* ignore */ }
        }
      }
    }
    if (pid !== null) {
      while (performance.now() < deadline && startedAt(pid) === started) await sleep(200);
    }
    if (pidMatches && (pid === null || startedAt(pid) !== started)) {
      try { unlinkSync(this.drivePidPath); } catch { /* ignore */ }
    }
    log("unmounted drive:", normMount);
    return true;
  }

  async unmountDrive(mountDir?: string | null, timeoutMs = DRIVE_UNMOUNT_TIMEOUT_MS): Promise<string[]> {
    const candidates: string[] = [];
    if (mountDir) {
      candidates.push(expandHome(mountDir));
    } else {
      const raw = readJson<Record<string, unknown> | null>(this.configPath, null);
      const body = (raw?.body && typeof raw.body === "object" ? raw.body : raw) as Record<string, unknown> | null;
      const drive = body?.drive as { mount?: string } | undefined;
      const cfgMount = drive?.mount ? expandHome(drive.mount) : null;
      const pidRec = readJson<{ mount?: string } | null>(this.drivePidPath, null);
      for (const p of [cfgMount, pidRec?.mount ?? null, join(HOME, "drive")]) {
        if (!p) continue;
        const norm = normalize(resolve(p));
        if (!candidates.includes(norm)) candidates.push(norm);
      }
    }
    const unmounted: string[] = [];
    for (const cand of candidates) {
      if (await this.unmountOneDrive(cand, timeoutMs)) unmounted.push(cand);
    }
    return unmounted;
  }

  async halt(shutdown = false): Promise<void> {
    if (shutdown && this.haltShutdownPromise) return this.haltShutdownPromise;
    const doHalt = async (): Promise<void> => {
      this.active = false;
      this.upSince = null;
      if (shutdown) {
        this.shutdown = true;
        if (this.timer) { clearInterval(this.timer); this.timer = null; }
      }
      for (const name of [...this.procs.keys()]) await this.stopService(name);
      await this.saveFolders(this.configured(), true);
      try { await this.unmountDrive(); } catch (e) { log("could not unmount drive:", String(e)); }
    };
    if (shutdown) {
      this.haltShutdownPromise = doHalt();
      return this.haltShutdownPromise;
    }
    return doHalt();
  }

  async tick(): Promise<void> {
    if (this.shutdown || this.tickBusy) return;
    this.tickBusy = true;
    try {
      const now = performance.now();
      const specs = this.configured();
      if (!this.active && this.upSince !== null && now - this.upSince >= this.startAfterMs && (Object.keys(specs).length || this.procs.size)) {
        this.active = true;
        log("this instance runs the services:", Object.keys(specs).sort().join(", "));
      } else if (this.active && this.downSince !== null && now - this.downSince >= this.stopAfterMs) {
        log(`swarmd gone for ${this.stopAfterMs / 1000} s: stopping the services`);
        await this.halt();
        return;
      }
      if (!this.active || this.shutdown) return;

      for (const name of [...this.procs.keys()]) {
        if (this.shutdown) return;
        if (!(name in specs) || specs[name].command !== this.procs.get(name)!.command) {
          await this.stopService(name);
        }
      }
      if (!this.active || this.shutdown) return;
      for (const [name, spec] of Object.entries(specs)) {
        if (this.shutdown || !this.active) return;
        const rec = this.procs.get(name);
        if (this.alive(name)) {
          if (rec && Date.now() / 1000 - rec.since > 600) rec.fails = 0;
          continue;
        }
        if (rec && !rec.next) {
          rec.fails += 1;
          const waitSec = Math.min(300, 5 * 2 ** Math.min(rec.fails, 6));
          rec.next = now + waitSec * 1000;
          log(name, `exited; again in ${waitSec} s`);
        }
        if (rec && now < rec.next) continue;
        this.startService(name, spec);
      }
      if (!this.shutdown && this.active && now - this.lastSave >= this.saveEveryMs) {
        void this.saveFolders(specs);
      }
    } finally {
      this.tickBusy = false;
    }
  }

  startLoop(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      this.tick().catch((e) => log("tick failed", String(e)));
    }, this.tickMs);
    this.timer.unref();
  }
}

export let supervisor: Supervisor | null = null;

export function startServices(): void {
  if (!process.env.AGENTIX_INSTANCE || supervisor) return;
  supervisor = new Supervisor();
  r2State.beforeExit.push(() => supervisor!.halt(true));
  supervisor.startLoop();
}

export const servicesConnected = () => supervisor?.connected();
export const servicesDisconnected = () => supervisor?.disconnected();
export const servicesHalt = (shutdown = false) => supervisor?.halt(shutdown);
