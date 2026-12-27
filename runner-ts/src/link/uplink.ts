// In-process mirror of changed conversations to the hub (/sync/manifest, /sync/session).
// Port of runner/uplink.py — runs in-process against the live Store (no subprocess re-importing runner).

import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { join } from "node:path";
import { crc32 } from "node:zlib";
import { readJson, writeJsonAtomic } from "../env/fsx";
import { log } from "../env/log";
import { STATE } from "../env/paths";
import { type Store } from "../store/index";
import { hubCall, HubHttpError } from "../sync/shared";
import { agyFileStamp } from "../transcript/agy-loader";
import { type Session } from "../transcript/session";
import { type Item } from "../transcript/shape";

export const CHUNK_CHARS = 1_500_000;
export const ITEM_MAX_CHARS = 900_000;

export function stampOf(store: Store, s: Session): string {
  const parts: string[] = [];
  // Refresh unchanged Codex transcripts whose message text was limited to a tool preview.
  if (s.source === "codex") parts.push("message-text-v1");
  const dbPath = s.dbPath || null;
  const filePath = "filePath" in s && typeof (s as { filePath?: unknown }).filePath === "string" ? (s as { filePath: string }).filePath : null;
  const candidates = [dbPath, dbPath ? `${dbPath}-wal` : null, filePath];
  for (const p of candidates) {
    if (!p) {
      parts.push("-");
      continue;
    }
    try {
      const st = statSync(p);
      parts.push(st.size ? `${st.mtimeMs}:${st.size}` : "-");
    } catch {
      parts.push("-");
    }
  }
  const visualMine: Record<string, unknown> = {};
  for (const k of ["color", "shape", "title"] as const) {
    if (s.mine && k in s.mine) visualMine[k] = s.mine[k];
  }
  const notifyTail = store.notifications.notifyFields(s.id, 0).slice(1);
  // Re-read unchanged Codex rollouts once to restore previously missing messages and plans.
  if (s.source === "codex") parts.push("nested-mcp-v1");
  return `chat-v2:${parts.join("|")}|${JSON.stringify([visualMine, notifyTail])}`;
}

function transcriptFilePresent(s: Session): boolean {
  const p = s.dbPath;
  if (!p) return false;
  try {
    statSync(p);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === "ENOENT") return false;
    return true;
  }
}

// readDb() returns false for both unchanged data and a failed read. Require
// the reader's last successful stamp to cover the actual source before publishing.
function currentTranscript(s: Session): boolean {
  if (s.dbStamp === null) return false;
  if (s.source === "cli") {
    const { stamp, stampKey } = agyFileStamp(s.dbPath);
    return stamp[0] !== null && s.dbStamp === stampKey;
  }
  const st = statSync(s.dbPath);
  return s.dbStamp === `${st.mtimeMs}:${st.size}`;
}

export function toSend(
  items: Array<[Item, number]>,
  before: Record<string, number> | undefined,
  held: number | undefined,
  allowDelete = false,
): { items: Item[]; first: boolean; digests: Record<string, number>; removedIds: string[] } {
  const digests: Record<string, number> = {};
  for (const [it, d] of items) digests[String(it.id)] = d;
  const beforeKeys = before ? Object.keys(before) : [];
  const heldCount = held ?? 0;
  if (before && heldCount === beforeKeys.length) {
    const removedIds = beforeKeys.filter((k) => !(k in digests));
    if (removedIds.length === 0 || (allowDelete && removedIds.length <= items.length)) {
      return {
        items: items.filter(([it, d]) => before[String(it.id)] !== d).map(([it]) => it),
        first: false,
        digests,
        removedIds,
      };
    }
  }
  return { items: items.map(([it]) => it), first: true, digests, removedIds: [] };
}

export interface UplinkResult {
  pushed: number;
  whole: number;
  skipped: number;
  items: number;
  characters: number;
  cut: number;
  failed: number;
}

type Options = { dry?: boolean; stateDir?: string; hubUrl?: string; token?: string };
const uploads = new Map<string, Promise<UplinkResult>>();

export async function runUplink(store: Store, machine: string, opts: Options = {}): Promise<UplinkResult> {
  // Serialize the manifest read, batches and local digest update as a single operation.
  const run = () => uploadSessions(store, machine, opts);
  const pending = uploads.get(machine)?.then(run, run) ?? run();
  uploads.set(machine, pending);
  try { return await pending; }
  finally { if (uploads.get(machine) === pending) uploads.delete(machine); }
}

async function uploadSessions(store: Store, machine: string, opts: Options): Promise<UplinkResult> {
  const dry = Boolean(opts.dry);
  const sentPath = join(opts.stateDir ?? STATE, "uplink-sent-v2.json");
  const hubOpts = { hub: opts.hubUrl, key: opts.token, machine, timeoutMs: 120_000, retries: 4 };

  const manifest: { stamps?: Record<string, string>; counts?: Record<string, number>; versions?: Record<string, number>; delete_ids?: boolean } = dry
    ? { stamps: {}, counts: {} }
    : await hubCall("manifest?versioned=1", undefined, { ...hubOpts, method: "GET" });
  const have = manifest.stamps || {};
  const counts = manifest.counts || {};
  let allowDelete = manifest.delete_ids === true;
  const sent: Record<string, { version: number; digests: Record<string, number> }> = readJson(sentPath, {}) || {};

  const chunkItems = (list: Item[]): { runs: Item[][]; chars: number } => {
    const runs: Item[][] = [];
    let run: Item[] = [];
    let size = 0;
    let chars = 0;
    for (const it of list) {
      const text = JSON.stringify(it);
      if (run.length && size + text.length > CHUNK_CHARS) {
        runs.push(run);
        run = [];
        size = 0;
      }
      run.push(it);
      size += text.length;
      chars += text.length;
    }
    runs.push(run);
    return { runs, chars };
  };

  const postBatch = async (route: "session" | "session-delta", body: Record<string, unknown>): Promise<unknown> => {
    // Fail fast on deterministic client/version statuses (400/404/409); retry transient errors.
    const maxRetries = hubOpts.retries ?? 0;
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await hubCall(route, body, { ...hubOpts, method: "POST", retries: 0 });
      } catch (e) {
        if (e instanceof HubHttpError && (e.status === 400 || e.status === 404 || e.status === 409)) throw e;
        if (attempt >= maxRetries) throw e;
        await new Promise((r) => setTimeout(r, 3000 * (attempt + 1)));
      }
    }
  };

  const sessions = [...store.sessions.values()].sort((a, b) => (b.updated || 0) - (a.updated || 0));
  const total: UplinkResult = { pushed: 0, whole: 0, skipped: 0, items: 0, characters: 0, cut: 0, failed: 0 };

  for (let n = 0; n < sessions.length; n += 1) {
    const s = sessions[n];
    try {
      const stamp = stampOf(store, s);
      if (have[s.id] === stamp) {
        total.skipped += 1;
        continue;
      }
      if (s.dbStamp === null && !s.dbItems.length && !transcriptFilePresent(s)) {
        total.skipped += 1;
        continue;
      }
      s.readDb();
      if (s.dbStamp === null && !s.dbItems.length && !transcriptFilePresent(s)) {
        total.skipped += 1;
        continue;
      }
      if (!currentTranscript(s) || stampOf(store, s) !== stamp) {
        throw new Error("Transcript changed or could not be read");
      }
      const detail: Record<string, unknown> = s.detail();
      const summary: Record<string, unknown> = s.summary();
      const rawItems: Item[] = Array.isArray(detail.items) ? detail.items : [];
      delete detail.items;
      if (!summary.updated) {
        const maxTs = rawItems.reduce((m, it) => Math.max(m, Number(it.ts) || 0), 0);
        summary.updated = detail.updated = maxTs;
      }
      const hashed: Array<[Item, number]> = [];
      for (let it of rawItems) {
        // Never mirror transient in-progress streaming items (`live: true`); they disappear once committed
        // and would otherwise force churn on the next uplink tick.
        if (it.live === true) continue;
        let text = JSON.stringify(it);
        if (text.length > ITEM_MAX_CHARS) {
          total.cut += 1;
          const slim: Item = {};
          for (const k of ["id", "ord", "ts", "kind"]) if (k in it) slim[k] = it[k];
          slim.text = `(too long to store in hub: ${text.length} chars)`;
          it = slim;
          text = JSON.stringify(it);
        }
        hashed.push([it, crc32(Buffer.from(text, "utf8")) >>> 0]);
      }
      const version = manifest.versions?.[s.id] ?? 0;
      const cached = sent[s.id];
      const delta = toSend(
        hashed,
        cached?.version === version ? cached.digests : undefined,
        counts[s.id],
        allowDelete,
      );
      let { items, first, removedIds } = delta;
      const { digests } = delta;
      let chunked = chunkItems(items);
      if (!dry) {
        const pushRuns = async (runs: Item[][], isFirst: boolean, baseVersion: number, rem: string[]) => {
          const uploadId = randomUUID();
          for (let i = 0; i < runs.length; i += 1) {
            const last = i === runs.length - 1;
            const useDelta = last && rem.length > 0;
            const payload: Record<string, unknown> = {
              machine,
              id: s.id,
              summary,
              detail,
              base_version: baseVersion,
              upload_id: uploadId,
              batch: i,
              stamp: last ? stamp : "",
              first: isFirst && i === 0,
              items: runs[i],
              ...(useDelta ? { removed_ids: rem } : {}),
            };
            await postBatch(useDelta ? "session-delta" : "session", payload);
          }
        };
        try {
          await pushRuns(chunked.runs, first, version, removedIds);
        } catch (e) {
          if (removedIds.length && e instanceof HubHttpError && e.status === 404) {
            // Hub rolled back mid-sync to a version without /sync/session-delta.
            // Keep the original base_version so any concurrent write wins (409) rather than being overwritten.
            allowDelete = false;
            items = hashed.map(([it]) => it);
            first = true;
            removedIds = [];
            chunked = chunkItems(items);
            await pushRuns(chunked.runs, true, version, []);
          } else {
            throw e;
          }
        }
        sent[s.id] = { version: version + 1, digests };
      }
      total.items += items.length;
      total.characters += chunked.chars;
      total.pushed += 1;
      total.whole += first ? 1 : 0;
    } catch (e) {
      total.failed += 1;
      log("uplink failed", s.id, e);
    }
    if (!dry && n % 25 === 24) {
      try { writeJsonAtomic(sentPath, sent); } catch { /* ignore */ }
    }
  }
  if (!dry) {
    try { writeJsonAtomic(sentPath, sent); } catch { /* ignore */ }
  }
  return total;
}
