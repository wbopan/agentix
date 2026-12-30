// Session catalog scanning, file reads, and pending message persistence.
// Extracted from store/index.ts to keep modules cohesive and under 1,000 LOC.

import { policies } from "../policies";
import { accessSync, closeSync, constants, openSync, readdirSync, readFileSync, readSync, realpathSync, rmdirSync, statSync, unlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { setImmediate as yieldToIO } from "node:timers/promises";
import { accountsSignature } from "../engines/accounts";
import { Msg } from "../engines/agy-proto";
import { CLAUDE_PROJECTS } from "../engines/claude";
import { ClaudeSession } from "../engines/claude-session";
import { CodexSession } from "../engines/codex-session";
import { type Session } from "../transcript/session";
import { isDbBusy, withDbInfo } from "../engines/sqlite";
import { readJson, writeJsonAtomic } from "../env/fsx";
import { tryUploadLock } from "../env/lock";
import { log } from "../env/log";
import { HOME, UPLOADS } from "../env/paths";
import { hasMismatchedRegistration, isWorktreeCwd, VALID_NAME_RE } from "../home/worktrees";
import { type Item } from "../transcript/shape";
import { BusyError, ConflictError } from "./errors";
import { indexHistory, inSlices, refreshHistory } from "./history";
import { type Store } from "./index";

export const UPLOADS_MAX_AGE_SEC = 7 * 86400;

function sameFlatMeta(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  const ka = Object.keys(a);
  if (ka.length !== Object.keys(b).length) return false;
  for (const k of ka) {
    if (a[k] !== b[k]) return false;
  }
  return true;
}

function fileStamp(path: string): string | null {
  try {
    const st = statSync(path);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return null;
  }
}

export function subagentRole(raw: unknown): string | null {
  return new Msg(raw).msg(17, 8).str(2) || null;
}

export function readAnnotation(path: string): Record<string, string> {
  let text: string;
  try { text = readFileSync(path, "utf8"); } catch { return {}; }
  const out: Record<string, string> = {};
  const m = /(?<![a-z_])title:\s*"((?:[^"\\]|\\.)*)"/.exec(text);
  if (m) {
    try { out.title = JSON.parse(`"${m[1]}"`); } catch { out.title = m[1]; }
  }
  return out;
}

export function boardCwd(cwd: string | null | undefined): string {
  const c = cwd || HOME;
  if (c === HOME || c.startsWith(HOME + "/")) return "~" + c.slice(HOME.length);
  return c;
}

// Antigravity retains absolute workspace URIs when a board moves to another OS account.
// Only relocate known board layouts, never arbitrary directories from a transcript.
// null means the original is inaccessible and cannot safely be relocated.
function migratedBoardCwd(cwd: string, agent: string): string | null {
  const match = /^\/(home|Users)\/([^/]+)(?:\/workspace|\/worktrees\/([^/]+)\/([^/]+))?\/?$/.exec(cwd);
  if (!match) return cwd;
  const [, root, user, owner, repo] = match;
  if (HOME === `/${root}/${user}` || !VALID_NAME_RE.test(user)) return cwd;
  try {
    accessSync(cwd, constants.R_OK | constants.X_OK);
    return cwd;
  } catch {
    // A former home may still exist but only allow traversal.
  }
  if (owner && (owner !== agent || !VALID_NAME_RE.test(owner) || !VALID_NAME_RE.test(repo))) return null;
  const relative = owner ? join("worktrees", owner, repo) : "workspace";
  const target = join(HOME, relative);
  try {
    if (realpathSync(target) !== join(realpathSync(HOME), relative) || !statSync(target).isDirectory()) return null;
    accessSync(target, constants.R_OK | constants.X_OK);
    return target;
  } catch {
    return null;
  }
}

// Check again when accepting a send and when servicing queued or restored turns.
// A rejected migration must never take the generic missing-directory fallback.
export function checkBoardCwd(store: Store, s: Session): string | undefined {
  const cwd = s.effectiveCwd;
  if (cwd && isWorktreeCwd(cwd) && hasMismatchedRegistration(cwd)) {
    throw new ConflictError("This Git worktree registration belongs to another checkout");
  }
  const original = s.meta.migratedFrom;
  if (typeof original !== "string") return;
  const agent = store.board.get(s.id);
  const target = agent && migratedBoardCwd(original, agent);
  if (!target || target !== s.effectiveCwd) {
    throw new ConflictError("The migrated workspace is unavailable or redirected");
  }
  return target;
}

export async function cleanupUploads(root: string = UPLOADS, maxAgeSec: number = policies.uploadDays * 86400): Promise<number> {
  const lock = await tryUploadLock(dirname(root));
  if (!lock) return 0;
  try {
    return removeExpiredUploads(root, maxAgeSec);
  } finally {
    lock.kill();
  }
}

function removeExpiredUploads(root: string, maxAgeSec: number): number {
  const cutoff = Date.now() - maxAgeSec * 1000;
  let removed = 0;
  let entries;
  try { entries = readdirSync(root, { withFileTypes: true }); } catch { return 0; }
  for (const entry of entries) {
    const full = join(root, entry.name);
    try {
      if (entry.isDirectory() && !entry.isSymbolicLink()) {
        let empty = true;
        for (const sub of readdirSync(full, { withFileTypes: true })) {
          const sp = join(full, sub.name);
          try {
            if (sub.isFile() && !sub.isSymbolicLink() && statSync(sp).mtimeMs < cutoff) {
              unlinkSync(sp);
              removed += 1;
            } else {
              empty = false;
            }
          } catch { empty = false; }
        }
        if (empty) {
          try { rmdirSync(full); } catch { /* not empty */ }
        }
      } else if (entry.isFile() && !entry.isSymbolicLink() && statSync(full).mtimeMs < cutoff) {
        unlinkSync(full);
        removed += 1;
      }
    } catch { /* skip */ }
  }
  return removed;
}

export function claudeSessionOf(toolUseId: string, projectsDir: string = CLAUDE_PROJECTS): string | null {
  const needle = Buffer.from(toolUseId, "utf8");
  const cutoff = Date.now() - 900_000;
  const files: Array<[number, string]> = [];
  let dirs;
  try { dirs = readdirSync(projectsDir, { withFileTypes: true }); } catch { return null; }
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    const sub = join(projectsDir, d.name);
    let entries;
    try { entries = readdirSync(sub, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (!e.isFile() || !e.name.endsWith(".jsonl")) continue;
      const p = join(sub, e.name);
      try {
        const mtime = statSync(p).mtimeMs;
        if (mtime >= cutoff) files.push([mtime, p]);
      } catch { /* skip */ }
    }
  }
  files.sort((a, b) => b[0] - a[0]);
  for (const [, p] of files) {
    let fd: number | null = null;
    try {
      const size = statSync(p).size;
      const start = Math.max(0, size - (1 << 20));
      const len = size - start;
      fd = openSync(p, "r");
      const buf = Buffer.alloc(len);
      const n = readSync(fd, buf, 0, len, start);
      if (buf.subarray(0, n).includes(needle)) {
        return basename(p, ".jsonl");
      }
    } catch { /* skip */ }
    finally {
      if (fd !== null) { try { closeSync(fd); } catch { /* ignore */ } }
    }
  }
  return null;
}

export function runCatalog(store: Store): boolean {
  const found = new Map<string, string>();
  const convDir = join(store.agyDir, "conversations");
  try {
    for (const name of readdirSync(convDir)) {
      if (name.endsWith(".db")) found.set(name.slice(0, -3), "cli");
    }
  } catch { /* no agy dir */ }

  const info = new Map<string, Record<string, unknown>>();
  const sumPath = join(store.agyDir, "conversation_summaries.db");
  const stamp = `${fileStamp(sumPath) ?? ""}|${fileStamp(`${sumPath}-wal`) ?? ""}`;
  if (!fileStamp(sumPath)) {
    store.summaryCache.delete(sumPath);
  } else {
    let rows: Array<Record<string, unknown>> | null = null;
    const cached = store.summaryCache.get(sumPath);
    if (cached && cached.stamp === stamp) {
      rows = cached.rows;
    } else {
      try {
        const [summaries, immutable] = withDbInfo(sumPath, (db) => {
          const raw = db
            .prepare(
              "select conversation_id, title, workspace_uris, agent_name, parent_conversation_id, step_count, app_data_dir, raw_summary from conversation_summaries",
            )
            .all() as Array<Record<string, unknown>>;
          return raw.map((r) => ({
            sid: String(r.conversation_id || ""),
            title: r.title ?? null,
            uris: r.workspace_uris ?? null,
            agent: r.agent_name ?? null,
            parent: r.parent_conversation_id ?? null,
            steps: r.step_count ?? null,
            role: subagentRole(r.raw_summary),
          }));
        }, 0);
        if (immutable && statSync(sumPath + "-wal", { throwIfNoEntry: false })?.size) return false;
        rows = summaries;
        store.summaryCache.set(sumPath, { stamp, rows });
      } catch (e) {
        // A locked parent index would expose children as top-level sessions.
        if (isDbBusy(e)) return false;
        log("summaries unreadable", e);
      }
    }
    if (rows) {
      for (const r of rows) {
        let cwd: string | null = null;
        try {
          const parsed = JSON.parse(String(r.uris || "[]"));
          const uri = Array.isArray(parsed) ? parsed[0] : null;
          if (typeof uri === "string" && uri.startsWith("file://")) cwd = uri.slice("file://".length);
        } catch { /* ignore */ }
        info.set(String(r.sid), {
          title: r.title,
          cwd,
          agent: r.agent,
          role: r.role,
          parent: r.parent,
          steps: r.steps,
        });
      }
    }
  }

  const annDir = join(store.agyDir, "annotations");
  let annFiles: Set<string> | null = null;
  try {
    annFiles = new Set(readdirSync(annDir));
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === "ENOENT") annFiles = new Set();
  }
  const notes = new Map<string, Record<string, string>>();
  const liveAnn = new Set<string>();
  if (annFiles === null || annFiles.size) {
    for (const sid of found.keys()) {
      const fname = `${sid}.pbtxt`;
      if (annFiles !== null && !annFiles.has(fname)) continue;
      const annPath = join(annDir, fname);
      liveAnn.add(annPath);
      const astamp = fileStamp(annPath);
      if (!astamp) {
        store.annCache.delete(annPath);
        continue;
      }
      const cached = store.annCache.get(annPath);
      let note: Record<string, string>;
      if (cached && cached.stamp === astamp) {
        note = cached.note;
      } else {
        note = readAnnotation(annPath);
        store.annCache.set(annPath, { stamp: astamp, note });
      }
      if (Object.keys(note).length) notes.set(sid, note);
    }
  }
  for (const p of [...store.annCache.keys()]) {
    if (!liveAnn.has(p)) store.annCache.delete(p);
  }

  const children = new Map<string, string[]>();
  for (const sid of Object.keys(store.claude)) {
    const s = store.catalogSession(sid) as ClaudeSession;
    const meta: Record<string, unknown> = {};
    if (s.rawTitle) meta.title = s.rawTitle;
    if (s.cwd) meta.cwd = s.cwd;
    if (!sameFlatMeta(meta, s.meta)) {
      s.meta = meta;
      s.dirty = true;
    }
    found.set(sid, "claude");
  }
  for (const sid of Object.keys(store.codex)) {
    const s = store.catalogSession(sid) as CodexSession;
    const meta: Record<string, unknown> = {};
    if (s.rawTitle) meta.title = s.rawTitle;
    if (s.cwd) meta.cwd = s.cwd;
    if (!sameFlatMeta(meta, s.meta)) {
      s.meta = meta;
      s.dirty = true;
    }
    found.set(sid, "codex");
  }
  for (const [sid, source] of found) {
    if (source === "claude" || source === "codex") continue;
    const s = store.catalogSession(sid, source);
    const meta: Record<string, unknown> = { ...(info.get(sid) || {}) };
    const agent = store.board.get(sid);
    if (agent && typeof meta.cwd === "string") {
      const target = migratedBoardCwd(meta.cwd, agent);
      if (target !== meta.cwd) meta.migratedFrom = meta.cwd;
      if (target) meta.cwd = target;
    }
    const note = notes.get(sid);
    if (note) {
      for (const [k, v] of Object.entries(note)) if (v) meta[k] = v;
    }
    if (!sameFlatMeta(meta, s.meta)) {
      s.meta = meta;
      s.dirty = true;
    }
    if (typeof meta.parent === "string" && meta.parent) {
      const list = children.get(meta.parent) || [];
      list.push(sid);
      children.set(meta.parent, list);
    }
  }
  for (const [sid, s] of [...store.sessions.entries()]) {
    if (
      !found.has(sid) &&
      s.dbStamp != null &&
      !s.turn &&
      s.pending.length === 0 &&
      s.source !== "claude" &&
      s.source !== "codex"
    ) {
      store.sessions.delete(sid);
      store.notifications.clearPending(sid);
    }
  }
  store.children.clear();
  for (const [k, v] of children) store.children.set(k, v);
  return true;
}

interface SummaryCacheEntry {
  key: string;
  row: Item;
  snapshot: string;
  modelsRef: unknown;
  defaultModel: string | null;
}

const summaryCache = new WeakMap<Session, SummaryCacheEntry>();

function activeAdoptedSids(store: Store): Set<string> | null {
  let out: Set<string> | null = null;
  const collect = (hosts: Iterable<{ alive(): boolean; activePrompts?: Record<string, number> }>) => {
    for (const acp of hosts) {
      const prompts = acp?.activePrompts;
      if (!prompts) continue;
      let checkedAlive = false;
      for (const sid in prompts) {
        if (typeof prompts[sid] !== "number") continue;
        if (!checkedAlive) {
          if (!acp.alive()) break;
          checkedAlive = true;
        }
        if (!out) out = new Set<string>();
        out.add(sid);
      }
    }
  };
  collect(store.pools.agyPinned.values());
  collect(store.pools.agyByKey.values());
  collect(store.pools.claudeByAccount.values());
  collect(store.pools.codexByAccount.values());
  return out;
}

function summaryKey(store: Store, s: Session, acctSig: string, nowT: number, adoptedSids: Set<string> | null): string | null {
  if (
    s.dirty ||
    s.turn ||
    s.inflight > 0 ||
    s.running ||
    s.compacting ||
    s.pending.length > 0 ||
    s.tail.length > 0 ||
    s.question !== null ||
    nowT - s.updated < 120 ||
    s.subagentsLive > 0 ||
    s.backgroundTasks.length > 0 ||
    Boolean(adoptedSids?.has(s.id))
  ) {
    return null;
  }
  const [sortAt, unreadAt, readAt] = store.notifications.notifyFields(s.id, s.updated);
  const mine = store.org.sessions[s.id];
  const explicit = store.boardExplicit.has(s.id) ? 1 : 0;
  const explicitOrigin = store.boardExplicitOrigin.has(s.id) ? 1 : 0;
  const acct = s.source === "cli" ? store.agyAccountOf(s.id) : s.account;
  return [
    s.stepsVer,
    s.updated,
    s.source,
    s.model ?? "",
    acct,
    s.cwd ?? "",
    s.meta.title ?? "",
    s.meta.cwd ?? "",
    s.meta.parent ?? "",
    s.meta.role ?? "",
    s.meta.agent ?? "",
    mine?.title ?? "",
    mine?.shape ?? "",
    mine?.color ?? "",
    mine?.model ?? "",
    sortAt,
    unreadAt,
    readAt,
    explicit,
    explicitOrigin,
    s.source === "claude" ? acctSig : "",
    s.catalogItem?.id ?? "",
  ].join("\0");
}

function cachedSummaryEntry(store: Store, s: Session, acctSig: string, nowT: number, adoptedSids: Set<string> | null): { row: Item; snapshot: string } {
  const key = summaryKey(store, s, acctSig, nowT, adoptedSids);
  const modelsRef = s.models ?? (s.source === "cli" ? store.models : s.source === "claude" ? store.claudeModels : store.codexModels);
  const defaultModel = s.source === "cli" ? store.defaultModel : s.source === "claude" ? store.claudeDefault : store.codexDefault;
  if (key !== null) {
    const cached = summaryCache.get(s);
    if (cached && cached.key === key && cached.modelsRef === modelsRef && cached.defaultModel === defaultModel) {
      return { row: cached.row, snapshot: cached.snapshot };
    }
    const row = s.summary();
    const snapshot = JSON.stringify(row);
    summaryCache.set(s, { key, row, snapshot, modelsRef, defaultModel });
    return { row, snapshot };
  }
  const row = s.summary();
  return { row, snapshot: JSON.stringify(row) };
}

export function listedSessions(store: Store): Item[] {
  const out: Item[] = [];
  const acctSig = accountsSignature({ state: store.stateDir });
  const nowT = store.now();
  const adoptedSids = activeAdoptedSids(store);
  for (const s of store.sessions.values()) {
    if (s.subagentOf || !(s.catalogItem || s.dbItems.length || s.pending.length || s.turn)) continue;
    out.push(cachedSummaryEntry(store, s, acctSig, nowT, adoptedSids).row);
  }
  out.sort((a, b) => {
    const ka = Number(a.sort_at || a.updated || 0);
    const kb = Number(b.sort_at || b.updated || 0);
    if (ka !== kb) return kb - ka;
    return String(a.id).localeCompare(String(b.id));
  });
  return out;
}

export function emitStoreList(store: Store, previousRows: Map<string, string> | null, quiet: boolean): Map<string, string> {
  // The hub projects its own pinned list. Row edits travel as state, and only
  // membership changes need a list refresh, regardless of sort order.
  const next = new Map<string, string>();
  let changed = !previousRows;
  const acctSig = accountsSignature({ state: store.stateDir });
  const nowT = store.now();
  const adoptedSids = activeAdoptedSids(store);
  for (const s of store.sessions.values()) {
    if (s.subagentOf || !(s.catalogItem || s.dbItems.length || s.pending.length || s.turn)) continue;
    const { row, snapshot } = cachedSummaryEntry(store, s, acctSig, nowT, adoptedSids);
    const id = String(row.id);
    const previous = previousRows?.get(id);
    if (previous === undefined) changed = true;
    next.set(id, snapshot);
    if (previous !== snapshot) s.sendState(quiet, row);
  }
  if (!quiet && (changed || next.size !== previousRows?.size)) store.events.emit("list");
  return next;
}

export function saveStorePending(store: Store): boolean {
  if (!store.pendingRestore.size && store.pendingSaved === "{}") {
    let anyUser = false;
    for (const s of store.sessions.values()) {
      if (s.pending.length && s.pending.some((p) => p.kind === "user")) {
        anyUser = true;
        break;
      }
    }
    if (!anyUser) return true;
  }
  const out: Record<string, Item[]> = Object.fromEntries(store.pendingRestore);
  for (const s of store.sessions.values()) {
    const keep: Item[] = [];
    for (const p of s.pending) {
      if (p.kind !== "user") continue;
      const d: Item = {};
      for (const [k, v] of Object.entries(p)) if (k !== "restored") d[k] = v;
      // _queue is replayable until the host accepts the prompt, including during load.
      if (s.sent.has(p.id)) d._queue = s.sent.get(p.id);
      if (s.deliveries.has(p.id)) d._delivery = s.deliveries.get(p.id);
      keep.push(d);
    }
    if (keep.length) out[s.id] = [...(store.pendingRestore.get(s.id) ?? []), ...keep];
  }
  const blob = JSON.stringify(out);
  if (blob === store.pendingSaved) return true;
  try {
    writeJsonAtomic(store.stateFile("pending.json"), out);
    store.pendingSaved = blob;
    return true;
  } catch (e) {
    log("pending save failed", e);
    return false;
  }
}

// Reserve every live ID before accepting new sends. Retain the original wire
// records until each session has been checked against its history and host.
export function stagePending(store: Store): void {
  const data = readJson<Record<string, Item[]>>(store.stateFile("pending.json"), {});
  if (!data || typeof data !== "object") return;
  for (const [sid, items] of Object.entries(data)) {
    if (!Array.isArray(items) || !items.length) continue;
    store.pendingRestore.set(sid, items);
    for (const item of items) {
      const num = Number.parseInt(String(item?.id || "").slice(4), 10);
      if (Number.isFinite(num)) store.bumpLiveSeq(num);
    }
  }
}

export function restoreSessionPending(store: Store, s: Session): void {
  const items = store.pendingRestore.get(s.id);
  if (!items) return;
  if (s.dbStamp === null && !refreshHistory(s)) return;
  const sid = s.id;
  for (const raw of items) {
    const d: Item = { ...raw };
    let prompt = "_queue" in d ? d._queue : false;
    const delivery = d._delivery;
    delete d._delivery;
    delete d._queue;
    if (d.message_id && (s.hasMessageId(d.message_id) || s.pending.some(p => p.message_id === d.message_id))) continue;
    if (delivery?.steer && prompt !== false) {
      // The engine may still be deciding whether it can inject this message.
      s.deliveries.set(d.id, delivery);
    } else if (delivery && prompt !== false) {
      // A lost acknowledgement is not a lost prompt. Replay only when the same
      // host can establish that it did not accept this delivery.
      const host = store.hostAcpSync(s);
      const receipts = host?.hello?.prompt_receipts;
      if (!receipts || host?.hostPid !== delivery.host || receipts[sid] === delivery.id) prompt = false;
    }
    if (prompt === false && s.pendingCommitted(d)) continue;
    if (s.pending.some((p) => p.id === d.id)) continue;
    if (prompt === null || prompt === undefined) continue;
    d.restored = true;
    if (prompt !== false) {
      delete d.starting;
      s.sent.set(d.id, prompt);
      s.queue.push(d);
    }
    s.pending.push(d);
    s.dirty = true;
  }
  store.pendingRestore.delete(sid);
}

export function ensureHistory(store: Store, s: Session): void {
  // Direct reads and sends must see the full history even during warmup.
  if (store.pendingRestore.has(s.id)) {
    restoreSessionPending(store, s);
    if (store.pendingRestore.has(s.id)) throw new BusyError("Pending messages are still loading");
  } else if (store.booting && store.scanned && s.dbStamp === null && !refreshHistory(s)) {
    throw new BusyError("Conversation history is still loading");
  }
}

export async function prepareDirectory(store: Store): Promise<boolean> {
  await yieldToIO();
  await inSlices(store.pendingRestore.keys(), sid => {
    const s = store.sessions.get(sid);
    if (s) restoreSessionPending(store, s);
  });
  return indexHistory(store);
}

export function emitStoreSubagents(store: Store, quiet = false): void {
  const cur = new Map<string, string>();
  for (const [parent, kids] of store.children) {
    const active = kids
      .map((cid) => store.sessions.get(cid))
      .filter((cs): cs is Session => !!cs && (cs.busy || !!cs.question))
      .map((cs) => [cs.id, cs.busy, !!cs.question, cs.pose])
      .sort((a, b) => String(a[0]).localeCompare(String(b[0])));
    if (active.length) cur.set(parent, JSON.stringify(active));
  }
  for (const [sid, s] of store.sessions) {
    if ((s instanceof ClaudeSession || s instanceof CodexSession) && s.hasSubagents) {
      const live = s.liveSubagents();
      if (live.length) {
        const snap = live
          .map((x) => [x.conversation || x.name || "", x.doing || "", x.steps || 0])
          .sort((a, b) => String(a[0]).localeCompare(String(b[0])));
        cur.set(sid, (cur.get(sid) || "") + JSON.stringify(snap));
      }
    }
  }
  for (const sid of new Set([...store.subagentSnapsSent.keys(), ...cur.keys()])) {
    if (store.subagentSnapsSent.get(sid) !== cur.get(sid)) {
      if (cur.has(sid)) store.subagentSnapsSent.set(sid, cur.get(sid)!);
      else store.subagentSnapsSent.delete(sid);
      const s = store.sessions.get(sid);
      if (s) s.sendState(quiet);
    }
  }
}
