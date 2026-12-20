// Keeping this runner's conversations, service state folders, and ~/artifacts files in R2.
// Single-threaded async port of runner/state.py (no thread locks, uses Node 22 fetch + moving.ts tar/gzip).

import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  type Stats,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { dirname, extname, join, relative, sep } from "node:path";
import { readJson, realpathLoose, writeAtomic, writeJsonAtomic } from "../env/fsx";
import { hubAddress, machineName, runnerKey } from "../env/identity";
import { log as baseLog } from "../env/log";
import { overlay } from "../overlay";
import { ARTIFACTS, expandHome, STATE } from "../env/paths";
import { fileEntry, isPlainFile, keepPendingArchive, readMeta, safeRel, tarGzip, type TarEntry, untarGzip } from "./moving";

export const IN_PLACE_MAX_AGE = 60.0;
export const ARTIFACT_MAX_BYTES = 50 * 1024 * 1024;
const TIMEOUT_MS = 300_000;

const ARTIFACT_MIME: Record<string, string> = {
  ".md": "text/markdown; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".pdf": "application/pdf",
};
const SCOPE_RE = /^[A-Za-z0-9._-]+$/;
export const ORG_KEY = "org";

export interface StateStoreBridge {
  get(sid: string): { source?: string; constructor?: { name?: string } } | null | undefined;
  exportConversation(session: unknown): Promise<Buffer> | Buffer;
  importConversation(sid: string, blob: Buffer, opts: { restore: boolean }): Promise<unknown> | unknown;
  orgBlob(): Buffer;
  restoreOrg(org: Record<string, unknown>): void;
}

interface VersionEntry {
  version?: number;
  pending?: boolean;
  fingerprint?: string | null;
  sha256?: string;
  size?: number;
  mtime_ns?: number | string;
  mtime?: number;
}

type StateJob = { kind: "org" } | { kind: "artifacts"; scope: string | null } | { kind: "conv"; sid: string };

const log = (...parts: unknown[]) => baseLog("state:", ...parts);

function encodePath(key: string): string {
  return key.split("/").map((s) => encodeURIComponent(s)).join("/");
}

function validScope(name: string): boolean {
  return Boolean(name && !name.startsWith(".") && name !== "." && name !== ".." && SCOPE_RE.test(name));
}

function artifactContentType(p: string): string {
  const ext = extname(p).toLowerCase();
  return ARTIFACT_MIME[ext] ?? "application/octet-stream";
}

export function safeArtifactTarget(root: string, rel: string): string | null {
  const segs = rel.split("/");
  if (segs.length < 2 || !validScope(segs[0])) return null;
  for (const seg of segs.slice(1)) {
    if (!seg || seg === "." || seg === ".." || seg.includes("/") || seg.includes("\\") || seg.includes("\0")) return null;
  }
  const realRoot = realpathLoose(root);
  const candidate = join(realRoot, ...segs);
  const resolved = realpathLoose(candidate);
  if (resolved === realRoot || !resolved.startsWith(realRoot + sep)) return null;
  return resolved;
}

function walkFilesSorted(dir: string): string[] {
  const out: string[] = [];
  const walk = (cur: string) => {
    let names: string[];
    try { names = readdirSync(cur).sort(); } catch { return; }
    for (const name of names) {
      if (name.endsWith(".tmp") || name.endsWith(".r2tmp")) continue;
      const full = join(cur, name);
      try {
        const st = lstatSync(full);
        if (st.isDirectory()) walk(full);
        else out.push(full);
      } catch { /* ignore */ }
    }
  };
  walk(dir);
  return out;
}

export function filesKey(path: string): string {
  return "files" + realpathLoose(expandHome(path));
}

export function folderFingerprint(folder: string, only?: Iterable<string> | null): string {
  const digest = createHash("sha256");
  const allow = only ? new Set(only) : null;
  for (const full of walkFilesSorted(folder)) {
    const rel = relative(folder, full);
    if (allow && !allow.has(rel)) continue;
    try {
      const st = lstatSync(full, { bigint: true });
      digest.update(`${rel}\0${st.size}\0${st.mtimeNs}\n`);
    } catch { /* ignore */ }
  }
  return digest.digest("hex");
}

export class R2State {
  readonly enabled: boolean;
  readonly versionsPath: string;
  readonly inPlaceMarkerPath: string;
  readonly artifactsRoot: string;
  readonly beforeExit: Array<() => Promise<void> | void> = [];

  private store: StateStoreBridge | null = null;
  private versions: Record<string, VersionEntry> = {};
  private queue: StateJob[] = [];
  // Draining the queue alone does not establish that its writes succeeded.
  private failedWrites = new Set<string>();
  private processing = false;
  private idleWaiters: Array<() => void> = [];
  private pendingSids = new Set<string>();
  private deferredSaves = new Set<string>();
  private artifactsQueued = new Set<string | null>();
  private orgBlobPending: Buffer | null = null;
  private restoreStatus: "pending" | "ready" | "failed" = "pending";
  private get restored(): boolean { return this.restoreStatus === "ready"; }
  private stopping = false;
  private artifactRestoreStatus: "pending" | "ready" | "failed" = "pending";
  private artifactsSyncChain: Promise<unknown> = Promise.resolve();
  private workerStarted = false;

  constructor(opts: {
    enabled?: boolean;
    stateDir?: string;
    artifactsDir?: string;
    baseUrl?: () => string;
    key?: () => string;
    machine?: () => string;
  } = {}) {
    this.enabled = opts.enabled ?? process.env.AGENTIX_STATE === "r2";
    const stateDir = opts.stateDir ?? STATE;
    this.versionsPath = join(stateDir, "r2-versions.json");
    this.inPlaceMarkerPath = join(stateDir, "in-place-restart.json");
    this.artifactsRoot = opts.artifactsDir ?? ARTIFACTS;
    this.getBase = opts.baseUrl ?? hubAddress;
    this.getKey = opts.key ?? runnerKey;
    this.getMachine = opts.machine ?? machineName;
  }

  private readonly getBase: () => string;
  private readonly getKey: () => string;
  private readonly getMachine: () => string;

  private async request(method: string, key: string, body?: Uint8Array | null, headers?: Record<string, string>): Promise<Response> {
    const url = `${this.getBase()}/state/${encodeURIComponent(this.getMachine())}/${encodePath(key)}`;
    const res = await fetch(url, {
      method,
      headers: { Authorization: `Bearer ${this.getKey()}`, "User-Agent": "agentix-runner", ...(headers ?? {}) },
      body: body ? Buffer.from(body) : undefined,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    return res;
  }

  private async artifactsRequest(method: string, rel = "", body?: Uint8Array | null, headers?: Record<string, string>): Promise<Response> {
    const url = `${this.getBase()}/state/artifacts/${encodePath(rel)}`;
    const res = await fetch(url, {
      method,
      headers: { Authorization: `Bearer ${this.getKey()}`, "User-Agent": "agentix-runner", ...(headers ?? {}) },
      body: body ? Buffer.from(body) : undefined,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    return res;
  }

  private saveVersions(): void {
    writeJsonAtomic(this.versionsPath, this.versions);
  }

  private async put(key: string, blob: Uint8Array, meta: Record<string, unknown>, fingerprint?: string | null): Promise<boolean> {
    const known = this.versions[key] ?? {};
    if (fingerprint && known.fingerprint === fingerprint) return false;
    let version = Number(known.version || 0) + 1;
    let ok = false;
    for (let attempt = 0; attempt < 2; attempt++) {
      const res = await this.request("PUT", key, blob, {
        "X-State-Version": String(version),
        "X-State-Meta": JSON.stringify(meta).slice(0, 1500),
        "Content-Type": "application/gzip",
      });
      if (res.ok) {
        await res.arrayBuffer();
        ok = true;
        break;
      }
      if (res.status !== 409 || known.pending) throw new Error(`HTTP ${res.status} putting ${key}`);
      const errJson = (await res.json().catch(() => ({}))) as { version?: number };
      version = Number(errJson.version || version) + 1;
    }
    if (!ok) throw new Error(`${key}: R2 kept refusing version ${version}`);
    this.versions[key] = { version, fingerprint: fingerprint ?? null };
    this.saveVersions();
    return true;
  }

  async saveFolder(path: string, only?: Iterable<string> | null): Promise<boolean> {
    if (!this.enabled) return false;
    let folder: string;
    try { folder = realpathSync(expandHome(path)); } catch { return false; }
    try { if (!statSync(folder).isDirectory()) return false; } catch { return false; }
    const allow = only ? new Set(only) : null;
    const fp = folderFingerprint(folder, allow);
    const key = `files${folder}`;
    if (this.versions[key]?.fingerprint === fp) return false;
    if (!this.restored) {
      log("not keeping", folder, "before the restore from R2 is done");
      return false;
    }
    const entries: TarEntry[] = [];
    for (const full of walkFilesSorted(folder)) {
      const rel = relative(folder, full);
      if (allow && !allow.has(rel)) continue;
      if (!isPlainFile(full)) continue;
      try { entries.push(fileEntry(full, `files/${rel}`)); } catch { /* ignore */ }
    }
    if (!entries.length) return false;
    try {
      const saved = await this.put(key, tarGzip(entries), { path: folder }, fp);
      this.failedWrites.delete(key);
      return saved;
    } catch (error) {
      this.failedWrites.add(key);
      throw error;
    }
  }

  private restoreFolder(key: string, blob: Uint8Array): string {
    const folder = key.slice("files".length);
    for (const member of untarGzip(blob)) {
      if (member.type !== "0" || !member.name.startsWith("files/")) continue;
      const rel = safeRel(member.name, "files/");
      if (!rel) continue;
      const target = join(folder, rel);
      mkdirSync(dirname(target), { recursive: true });
      writeAtomic(target, member.data, member.mode ? member.mode & 0o777 : undefined);
      if (member.mode) {
        try { chmodSync(target, member.mode & 0o777); } catch { /* ignore */ }
      }
    }
    return folderFingerprint(folder);
  }

  private *iterArtifactFiles(scope?: string | null): Generator<{ rel: string; full: string; st: Stats }> {
    const root = this.artifactsRoot;
    if (!existsSync(root)) return;
    let scopes: string[];
    if (scope !== undefined && scope !== null) {
      if (!validScope(scope)) return;
      scopes = existsSync(join(root, scope)) ? [scope] : [];
    } else {
      try {
        scopes = readdirSync(root).sort().filter((d) => {
          if (!validScope(d)) return false;
          try {
            const ls = lstatSync(join(root, d));
            return !ls.isSymbolicLink() && ls.isDirectory();
          } catch { return false; }
        });
      } catch { return; }
    }
    const realRoot = realpathSync(root);
    const walk = function* (dir: string): Generator<{ rel: string; full: string; st: Stats }> {
      let names: string[];
      try { names = readdirSync(dir).sort(); } catch { return; }
      for (const name of names) {
        if (name.startsWith(".") || name.endsWith(".tmp") || name.endsWith(".r2tmp")) continue;
        const full = join(dir, name);
        try {
          const ls = lstatSync(full);
          if (ls.isSymbolicLink()) continue;
          if (ls.isDirectory()) {
            yield* walk(full);
          } else if (ls.isFile()) {
            const real = realpathSync(full);
            if (!real.startsWith(realRoot + sep)) continue;
            const st = statSync(real);
            if (!st.isFile()) continue;
            const rel = relative(root, full).split(sep).join("/");
            yield { rel, full: real, st };
          }
        } catch { /* ignore */ }
      }
    };
    for (const sc of scopes) {
      const scDir = join(root, sc);
      try { if (lstatSync(scDir).isSymbolicLink()) continue; } catch { continue; }
      yield* walk(scDir);
    }
  }

  async syncArtifactsNow(scope: string | null = null): Promise<{ uploaded: number; deleted: number }> {
    const run = async () => {
      if (!this.enabled) return { uploaded: 0, deleted: 0 };
      if (scope !== null && !validScope(scope)) return { uploaded: 0, deleted: 0 };
      // Restore and sync share this chain. A missing file is evidence of deletion
      // only after the entire remote inventory was restored successfully.
      if (this.workerStarted && this.artifactRestoreStatus !== "ready") {
        throw new Error("Artifact restore is " + this.artifactRestoreStatus);
      }
      let uploaded = 0;
      let deleted = 0;
      const seen = new Set<string>();
      const oversized = new Set<string>();

      for (const { rel, full, st } of this.iterArtifactFiles(scope)) {
        const vkey = `artifacts/${rel}`;
        const mtimeNs = Number(statSync(full, { bigint: true }).mtimeNs);
        if (st.size > ARTIFACT_MAX_BYTES) {
          oversized.add(vkey);
          log("artifacts skip (>50MB):", rel, st.size);
          continue;
        }
        seen.add(vkey);
        const known = this.versions[vkey] ?? {};
        if (known.sha256 && known.size === st.size && Number(known.mtime_ns) === mtimeNs) continue;
        let data: Buffer;
        let stNow: ReturnType<typeof statSync>;
        let mtimeNsNow: number;
        try {
          data = readFileSync(full);
          stNow = statSync(full);
          mtimeNsNow = Number(statSync(full, { bigint: true }).mtimeNs);
        } catch { continue; }
        if (data.length > ARTIFACT_MAX_BYTES) {
          oversized.add(vkey);
          continue;
        }
        const sha256 = createHash("sha256").update(data).digest("hex");
        if (known.sha256 === sha256) {
          this.versions[vkey] = { sha256, size: stNow.size, mtime_ns: mtimeNsNow, mtime: stNow.mtimeMs / 1000 };
          this.saveVersions();
          continue;
        }
        const res = await this.artifactsRequest("PUT", rel, data, {
          "Content-Type": artifactContentType(full),
          "X-Artifact-Sha256": sha256,
          "X-Artifact-Mtime": String(stNow.mtimeMs / 1000),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status} putting artifact ${rel}`);
        await res.arrayBuffer();
        this.versions[vkey] = { sha256, size: stNow.size, mtime_ns: mtimeNsNow, mtime: stNow.mtimeMs / 1000 };
        this.saveVersions();
        uploaded++;
      }

      if (!this.workerStarted || this.artifactRestoreStatus === "ready") {
        const prefix = scope !== null ? `artifacts/${scope}/` : "artifacts/";
        const stale = Object.keys(this.versions).filter((k) => k.startsWith(prefix) && !seen.has(k) && !oversized.has(k));
        for (const vkey of stale) {
          const rel = vkey.slice("artifacts/".length);
          const target = existsSync(this.artifactsRoot) ? safeArtifactTarget(this.artifactsRoot, rel) : null;
          if (target && existsSync(target)) continue;
          const res = await this.artifactsRequest("DELETE", rel);
          if (!res.ok && res.status !== 404) throw new Error(`HTTP ${res.status} deleting artifact ${rel}`);
          await res.arrayBuffer();
          delete this.versions[vkey];
          this.saveVersions();
          deleted++;
        }
      }

      if (uploaded || deleted) log("artifacts synced", scope || "all", `uploaded=${uploaded} deleted=${deleted}`);
      return { uploaded, deleted };
    };
    const next = this.artifactsSyncChain.then(run, run);
    this.artifactsSyncChain = next.catch(() => undefined);
    return next;
  }

  private restoreArtifacts(): Promise<number> {
    const run = async (): Promise<number> => {
      let taken = 0;
      try {
        if (!this.enabled) return 0;
        let failed = false;
        const listing = await this.artifactsRequest("GET", "");
        if (!listing.ok) throw new Error(`HTTP ${listing.status} listing artifacts`);
        const { items } = await listing.json() as {
          items: Array<{ key?: string; sha256?: string; mtime?: number; uploaded?: number }>;
        };
        if (!Array.isArray(items)) throw new Error("Invalid artifact listing");
        mkdirSync(this.artifactsRoot, { recursive: true });
        for (const item of items) {
          const key = String(item.key || "");
          const remoteSha = String(item.sha256 || "").toLowerCase();
          const remoteMtime = Number(item.mtime || item.uploaded || 0);
          const target = safeArtifactTarget(this.artifactsRoot, key);
          if (!target) {
            failed = true;
            log("invalid artifact restore target", key);
            continue;
          }
          const vkey = `artifacts/${key}`;
          try {
            if (existsSync(target) && statSync(target).isFile()) {
              const st = statSync(target);
              const mtimeNs = Number(statSync(target, { bigint: true }).mtimeNs);
              const known = this.versions[vkey] ?? {};
              const localSha =
                known.sha256 && known.size === st.size && Number(known.mtime_ns) === mtimeNs
                  ? known.sha256
                  : createHash("sha256").update(readFileSync(target)).digest("hex");
              if (remoteSha && localSha === remoteSha) {
                this.versions[vkey] = { sha256: localSha, size: st.size, mtime_ns: mtimeNs, mtime: st.mtimeMs / 1000 };
                this.saveVersions();
                continue;
              }
              if (remoteMtime > 0 && st.mtimeMs / 1000 > remoteMtime + 1.0) continue;
            }
            const res = await this.artifactsRequest("GET", key);
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const blob = Buffer.from(await res.arrayBuffer());
            if (existsSync(target) && statSync(target).isFile()) {
              const stNow = statSync(target);
              if (remoteMtime > 0 && stNow.mtimeMs / 1000 > remoteMtime + 1.0) continue;
            }
            writeAtomic(target, blob);
            if (remoteMtime > 0) utimesSync(target, remoteMtime, remoteMtime);
            const stAfter = statSync(target);
            const mtimeNsAfter = Number(statSync(target, { bigint: true }).mtimeNs);
            const sha = remoteSha || createHash("sha256").update(blob).digest("hex");
            this.versions[vkey] = { sha256: sha, size: stAfter.size, mtime_ns: mtimeNsAfter, mtime: stAfter.mtimeMs / 1000 };
            this.saveVersions();
            taken++;
          } catch (e) {
            failed = true;
            log("artifacts restore failed", key, String(e));
          }
        }
        if (taken) log("restored", taken, "artifact files of", items.length, "from R2");
        this.artifactRestoreStatus = failed ? "failed" : "ready";
        return taken;
      } catch (e) {
        this.artifactRestoreStatus = "failed";
        log("artifact restore failed", String(e));
        return taken;
      }
    };
    const next = this.artifactsSyncChain.then(run, run);
    this.artifactsSyncChain = next.catch(() => undefined);
    return next;
  }

  private enqueue(job: StateJob): void {
    this.queue.push(job);
    if (!this.processing && (!this.workerStarted || this.restored)) void this.drain();
  }

  private async drain(): Promise<void> {
    if (this.processing) return;
    this.processing = true;
    try {
      while (this.queue.length && (!this.workerStarted || this.restored)) {
        const job = this.queue.shift()!;
        const key = job.kind === "conv" ? "conv/" + job.sid : job.kind;
        try {
          if (job.kind === "org") {
            const blob = this.orgBlobPending;
            this.orgBlobPending = null;
            if (blob) await this.put(ORG_KEY, blob, {}, createHash("sha256").update(blob).digest("hex"));
          } else if (job.kind === "artifacts") {
            this.artifactsQueued.delete(job.scope);
            await this.syncArtifactsNow(job.scope);
          } else {
            await this.saveConvNow(job.sid);
            this.pendingSids.delete(job.sid);
          }
          if (job.kind !== "artifacts" || job.scope === null) this.failedWrites.delete(key);
        } catch (e) {
          this.failedWrites.add(key);
          log("save failed", JSON.stringify(job), String(e));
        }
      }
    } finally {
      this.processing = false;
      const waiters = this.idleWaiters.splice(0);
      for (const w of waiters) w();
    }
  }

  private async exportWhenIdle(s: unknown): Promise<Buffer | null> {
    for (let i = 0; i < 30; i++) {
      try {
        return await this.store!.exportConversation(s);
      } catch (e) {
        if (!String(e).includes("at work")) throw e;
        if (this.stopping) return null;
        await new Promise((r) => setTimeout(r, 2000));
        if (this.stopping) return null;
      }
    }
    throw new Error("still at work after a minute");
  }

  private async saveConvNow(sid: string): Promise<void> {
    if (!this.store) return;
    const s = this.store.get(sid);
    if (!s) {
      const entry = this.versions["conv/" + sid];
      if (entry?.pending) {
        delete entry.pending;
        this.saveVersions();
      }
      return;
    }
    if (!["claude", "cli", "codex"].includes(String(s.source || "")) || s.constructor?.name === "ClaudeSubagent") return;
    const started = Date.now();
    const blob = await this.exportWhenIdle(s);
    if (!blob) return;
    const meta = readMeta(blob);
    await this.put(`conv/${sid}`, blob, { engine: meta.engine, cwd: meta.cwd, agent: meta.agent });
    try { await this.syncArtifactsNow(); } catch (e) { log("artifacts sync failed", sid, String(e)); }
    log("saved", sid, "in", `${((Date.now() - started) / 1000).toFixed(1)} s`);
  }

  syncArtifacts(scope: string | null = null): void {
    if (!this.enabled) return;
    if (this.artifactsQueued.has(null) || (scope !== null && this.artifactsQueued.has(scope))) return;
    this.artifactsQueued.add(scope);
    this.enqueue({ kind: "artifacts", scope });
  }

  save(sid: string): void {
    if (!this.enabled || !sid || !this.store) return;
    if (overlay.syncConversations === false) return this.syncArtifacts();
    this.pendingSids.add(sid);
    this.enqueue({ kind: "conv", sid });
  }

  saveOrg(blob: Buffer): void {
    if (!this.enabled || !this.store) return;
    const queued = this.orgBlobPending !== null;
    this.orgBlobPending = blob;
    if (queued || !this.restored) return;
    this.enqueue({ kind: "org" });
  }

  abortWaits(): void {
    this.stopping = true;
  }

  async runBeforeExit(): Promise<void> {
    for (const hook of this.beforeExit) {
      try { await hook(); } catch (e) {
        this.failedWrites.add("before-exit");
        log("before-exit hook failed", String(e));
      }
    }
  }

  markInPlaceRestart(): boolean {
    if (!this.enabled) return false;
    // Even an incomplete restart must pass on interrupted uploads. Only a
    // successful restore of both inventories permits skipping the next restore.
    const artifactsRestored = this.artifactRestoreStatus === "ready";
    try {
      writeJsonAtomic(this.inPlaceMarkerPath, {
        machine_restored: this.restored,
        artifacts_restored: artifactsRestored,
        ts: Date.now() / 1000,
        pid: process.pid,
        pending_saves: [...new Set([...this.pendingSids, ...this.deferredSaves])].sort(),
      });
      return this.restored && artifactsRestored;
    } catch { return false; }
  }

  consumeInPlaceRestart(maxAge = IN_PLACE_MAX_AGE): [boolean, string[]] {
    const [verified, pending] = this.readRestart(maxAge);
    if (overlay.syncConversations === false) {
      try { unlinkSync(this.inPlaceMarkerPath); } catch { /* ignore */ }
      return [verified, []];
    }
    // Persist interrupted saves before removing their only durable source.
    for (const [key, entry] of Object.entries(this.versions)) {
      if (key.startsWith("conv/") && entry.pending) this.deferredSaves.add(key.slice(5));
    }
    const skip = verified && !this.deferredSaves.size;
    for (const sid of pending) {
      this.deferredSaves.add(sid);
      (this.versions["conv/" + sid] ??= {}).pending = true;
    }
    if (pending.length) this.saveVersions();
    try { unlinkSync(this.inPlaceMarkerPath); } catch { /* ignore */ }
    return [skip, pending];
  }

  private readRestart(maxAge: number): [boolean, string[]] {
    const raw = readJson<Record<string, unknown> | null>(this.inPlaceMarkerPath, null);
    if (!this.enabled || !raw || typeof raw !== "object") return [false, []];
    const age = Date.now() / 1000 - Number(raw.ts || 0);
    if (!Number.isFinite(age) || age < -5.0 || age > maxAge) return [false, []];
    const pending = Array.isArray(raw.pending_saves)
      ? raw.pending_saves.filter((s): s is string => typeof s === "string" && s.length > 0)
      : [];
    const verified = raw.machine_restored === true && raw.artifacts_restored === true && existsSync(this.versionsPath);
    return [verified, pending];
  }

  skipRestoreInPlace(pendingSaves: string[] = []): void {
    this.restoreStatus = "ready";
    this.artifactRestoreStatus = "ready";
    if (!this.enabled || !this.store) return;
    if (this.queue.length) void this.drain();
    log("in-place restart, skipping blocking R2 restore");
    for (const sid of pendingSaves) this.save(sid);
    this.deferredSaves.clear();
    try {
      const blob = this.store.orgBlob();
      const fp = createHash("sha256").update(blob).digest("hex");
      if (fp !== this.versions[ORG_KEY]?.fingerprint) this.saveOrg(blob);
    } catch { /* ignore */ }
    if (this.workerStarted) this.syncArtifacts(null);
  }

  async flush(timeoutMs = 120_000): Promise<boolean> {
    if (!this.enabled) return true;
    if (this.workerStarted && (!this.restored || this.artifactRestoreStatus === "failed")) {
      log("refusing to flush while R2 restore is", this.restoreStatus, "and artifact restore is", this.artifactRestoreStatus);
      return false;
    }
    if (this.orgBlobPending && !this.queue.some(job => job.kind === "org")) this.enqueue({ kind: "org" });
    if (this.workerStarted) this.syncArtifacts(null);
    const saved = () => !this.failedWrites.size && !this.queue.length && !this.orgBlobPending &&
      (!this.workerStarted || (this.restored && this.artifactRestoreStatus === "ready"));
    if (!this.processing && !this.queue.length) return saved();
    return new Promise<boolean>((resolve) => {
      const done = () => { clearTimeout(timer); resolve(saved()); };
      const timer = setTimeout(() => {
        this.idleWaiters = this.idleWaiters.filter(w => w !== done);
        log("flush timed out after", timeoutMs, "ms");
        resolve(false);
      }, timeoutMs);
      this.idleWaiters.push(done);
    });
  }

  private async takeOrg(items: Array<{ key: string; version?: number }>): Promise<boolean> {
    const item = items.find((it) => it.key === ORG_KEY);
    const have = Number(this.versions[ORG_KEY]?.version || 0);
    if (item && Number(item.version || 0) > have) {
      if (this.orgBlobPending) throw new Error("Local organization changed before restore");
      const res = await this.request("GET", ORG_KEY);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const blob = Buffer.from(await res.arrayBuffer());
      if (this.orgBlobPending) throw new Error("Local organization changed during restore");
      this.store!.restoreOrg(JSON.parse(blob.toString("utf8")));
      this.orgBlobPending = null;
      this.versions[ORG_KEY] = { version: Number(item.version), fingerprint: createHash("sha256").update(blob).digest("hex") };
      this.saveVersions();
      return true;
    }
    this.orgBlobPending = this.store!.orgBlob();
    this.enqueue({ kind: "org" });
    return false;
  }

  async restore(): Promise<number> {
    if (!this.enabled || !this.store) {
      this.restoreStatus = "ready";
      return 0;
    }
    // Keep machine startup independent of large downloads. The final artifact
    // sync in flush waits on this same chain, within the shutdown deadline.
    this.artifactRestoreStatus = "pending";
    void this.restoreArtifacts();
    return this.catchUp();
  }

  async catchUp(): Promise<number> {
    if (!this.enabled || !this.store) return 0;
    this.restoreStatus = "pending";
    let items: Array<{ key: string; version?: number }>;
    try {
      const res = await this.request("GET", "");
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      items = ((await res.json()) as { items: typeof items }).items;
      if (!Array.isArray(items)) throw new Error("Invalid machine state listing");
    } catch (e) {
      this.restoreStatus = "failed";
      log("could not list R2:", e);
      return 0;
    }
    let taken = 0;
    let failed = false;
    for (const item of items) {
      const key = item.key;
      const version = Number(item.version || 0);
      const conversation = key.startsWith("conv/") && overlay.syncConversations !== false;
      if (!conversation && !key.startsWith("files/")) continue;
      const have = Number(this.versions[key]?.version || 0);
      if (version <= have) continue;
      try {
        const res = await this.request("GET", key);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const blob = Buffer.from(await res.arrayBuffer());
        let fp: string | null = null;
        let keepLocal = false;
        if (key.startsWith("files/")) {
          fp = this.restoreFolder(key, blob);
        } else {
          const sid = key.slice("conv/".length);
          if (this.deferredSaves.has(sid) || this.pendingSids.has(sid)) {
            const session = this.store.get(sid);
            if (session) keepLocal = keepPendingArchive(sid, await this.store.exportConversation(session), blob);
          }
          if (!keepLocal) {
            await this.store.importConversation(sid, blob, { restore: true });
            this.deferredSaves.delete(sid);
          }
        }
        this.versions[key] = keepLocal ? { version, pending: true } : { version, fingerprint: fp };
        this.saveVersions();
        if (!keepLocal) taken++;
      } catch (e) {
        failed = true;
        log("restore failed", key, String(e));
      }
    }
    try {
      if (await this.takeOrg(items)) taken++;
    } catch (e) {
      failed = true;
      log("restore failed", ORG_KEY, String(e));
    }
    this.restoreStatus = failed ? "failed" : "ready";
    if (this.restored) {
      for (const sid of this.deferredSaves) this.save(sid);
      this.deferredSaves.clear();
    }
    if (this.restored && this.queue.length) void this.drain();
    if (taken) log("restored", taken, "of", items.length, "from R2");
    return taken;
  }

  start(store: StateStoreBridge): void {
    this.store = store;
    this.stopping = false;
    if (!this.enabled) return;
    this.versions = readJson<Record<string, VersionEntry>>(this.versionsPath, {});
    this.workerStarted = true;
  }
}

export const r2State = new R2State();
