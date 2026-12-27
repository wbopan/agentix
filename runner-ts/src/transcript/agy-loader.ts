// Antigravity SQLite transcript reader, TTFT extractor, full-item loader, and media bytes reader.
// Extracted from transcript/session.ts to keep modules cohesive and under 1,000 LOC.

import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { Msg } from "../engines/agy-proto";
import { QUIET_TOOLS, stepItems } from "../engines/agy-steps";
import { agyGeneratorMetadata, agyTrajectorySteps, withDb, withDbInfo } from "../engines/sqlite";
import { log } from "../env/log";
import { AGY_CLI } from "../env/paths";
import { DONE, retriedErrors, sortedIdx, taskWakeSteps, type Item } from "./shape";
import { slimItem, sniffMime, withinDir } from "./text";
import { type Session } from "./session";

export function stableJson(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return "[" + v.map(stableJson).join(",") + "]";
  const keys = Object.keys(v as Record<string, unknown>).sort();
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + stableJson((v as Record<string, unknown>)[k])).join(",") + "}";
}

export function slimDigest(it: Item): string {
  return createHash("sha256").update(stableJson(slimItem(it))).digest("base64url").slice(0, 16);
}

function parseSeconds(text: unknown): number {
  const n = Number.parseFloat(String(text || "0").replace(/s$/, ""));
  return Number.isFinite(n) ? n : 0;
}

function stampOf(text: unknown): number | null {
  if (typeof text !== "string" || !text) return null;
  const ms = Date.parse(text);
  return Number.isFinite(ms) ? ms / 1000 : null;
}

export function agyFileStamp(path: string) {
  const stamp: Array<[number, number] | null> = [];
  let changed = 0;
  for (const p of [path, `${path}-wal`]) {
    try {
      const st = statSync(p);
      stamp.push([st.mtimeMs / 1000, st.size]);
      if (st.size) changed = Math.max(changed, st.mtimeMs / 1000);
    } catch {
      stamp.push(null);
    }
  }
  return { stamp, stampKey: JSON.stringify(stamp), changed };
}

export function readAgySessionDb(s: Session, wantTtft: (heads: Array<{ idx: number; step_type: number; status: number }>) => void): boolean {
  const path = s.dbPath;
  const { stamp, stampKey, changed } = agyFileStamp(path);
  if (stampKey === s.dbStamp) return false;

  if (stamp[0] === null) {
    const had = s.dbStamp !== null && (s.dbItems.length > 0 || s.steps.size > 0);
    s.dbStamp = stampKey;
    if (!had) return false;
    s.steps.clear();
    s.stepTimes.clear();
    s.retriedSteps.clear();
    s.waveStepBase = -1;
    s.dbItems = [];
    s.stepsVer++;
    s.dbSlimSnap.clear();
    s.lastStep = null;
    s.plannerFinishedAt = null;
    s.running = false;
    s.dirty = true;
    return true;
  }

  let heads: Array<{ idx: number; step_type: number; status: number; sz: number }>;
  const rows = new Map<number, Uint8Array>();
  let usedImmutable = false;
  try {
    const [res, imm] = withDbInfo(path, (db) => {
      const hs = db
        .prepare("SELECT idx, step_type, status, length(step_payload) AS sz FROM steps ORDER BY idx")
        .all() as Array<{ idx: number; step_type: number; status: number; sz: number }>;
      const want = hs
        .filter((h) => {
          const prev = s.steps.get(h.idx);
          return !prev || prev.kind !== h.step_type || prev.status !== h.status || prev.size !== (h.sz || 0);
        })
        .map((h) => h.idx);
      const fetched = new Map<number, Uint8Array>();
      for (let i = 0; i < want.length; i += 200) {
        const part = want.slice(i, i + 200);
        const q = `SELECT idx, step_payload FROM steps WHERE idx IN (${part.map(() => "?").join(",")})`;
        for (const r of db.prepare(q).all(...part) as Array<{ idx: number; step_payload?: Uint8Array }>) {
          fetched.set(r.idx, r.step_payload ?? new Uint8Array(0));
        }
      }
      return { hs, fetched };
    }, 0); // The pump retries asynchronously. Never block the event loop on a writer.
    heads = res.hs;
    for (const [k, v] of res.fetched) rows.set(k, v);
    usedImmutable = imm;
  } catch {
    return false;
  }

  const hadSteps = s.steps.size > 0;
  if (usedImmutable && hadSteps) {
    const headIds = new Set(heads.map((h) => h.idx));
    for (const idx of s.steps.keys()) if (!headIds.has(idx)) return false;
    for (const h of heads) {
      const prev = s.steps.get(h.idx);
      if (prev && ((DONE.has(prev.status) && !DONE.has(h.status)) || (h.sz || 0) < prev.size)) return false;
    }
  }

  const firstRead = s.dbStamp === null;
  let plannerFinishedAt: number | null = null;
  if (heads.length) {
    const lastH = heads[heads.length - 1];
    if (lastH.step_type === 15 && DONE.has(lastH.status) && !rows.has(lastH.idx) && lastH.idx === s.plannerDone) {
      plannerFinishedAt = s.plannerFinishedAt;
    }
  }

  for (const h of heads) {
    const payload = rows.get(h.idx);
    if (payload === undefined) continue;
    if (h.step_type === 17 && !s.steps.has(h.idx) && !firstRead) {
      const txt = Buffer.from(payload).toString("latin1");
      const ascii = (txt.match(/[\x20-\x7e]{12,}/g) ?? []).slice(0, 3).join(" ").slice(0, 300);
      s.bridge.recordTelemetry("run_error", {
        session: s.id,
        step: h.idx,
        interrupted: txt.includes("stream was interrupted"),
        text: ascii,
      });
    }
    const m = new Msg(payload);
    s.stepTimes.set(h.idx, Math.max(m.int(5, 1, 1), m.int(5, 8, 1)));
    if (h.idx === heads[heads.length - 1].idx && h.step_type === 15 && DONE.has(h.status)) {
      const end = m.msg(5, 8);
      const replyEndedAt = end.int(1) ? end.int(1) + end.int(2) / 1e9 : null;
      plannerFinishedAt = replyEndedAt ?? changed;
    }
    let items: Item[] = [];
    try { items = stepItems(h.idx, h.step_type, h.status, m, false, s.id); } catch { items = []; }
    s.steps.set(h.idx, { kind: h.step_type, status: h.status, size: h.sz || 0, items });
  }

  const prevCount = s.steps.size;
  if (!usedImmutable) {
    const headIds = new Set(heads.map((h) => h.idx));
    for (const idx of [...s.steps.keys()]) {
      if (!headIds.has(idx)) {
        s.steps.delete(idx);
        s.stepTimes.delete(idx);
      }
    }
  }

  const order = sortedIdx(s.steps);
  const retried = retriedErrors(s.steps);
  const taskWakes = taskWakeSteps(s.steps);
  const dbItems: Item[] = [];
  for (const idx of order) {
    if (retried.has(idx)) continue;
    const step = s.steps.get(idx)!;
    for (const it of step.items) {
      if (taskWakes.has(idx)) {
        const wake: Item = { id: it.id, kind: "wake", text: "", source: "task" };
        if ("ts" in it) wake.ts = it.ts;
        if ("ord" in it) wake.ord = it.ord;
        dbItems.push(wake);
      } else if ("_task_wake" in it) {
        const { _task_wake: _, ...rest } = it;
        dbItems.push(rest);
      } else {
        dbItems.push(it);
      }
    }
  }

  const fresh = new Set<string>();
  for (const idx of rows.keys()) {
    for (const it of s.steps.get(idx)?.items ?? []) fresh.add(it.id);
  }
  for (const idx of taskWakes) {
    for (const it of s.steps.get(idx)?.items ?? []) fresh.add(it.id);
  }
  for (const it of dbItems) {
    const other = it.sender ? s.bridge.sessions.get(it.sender) : undefined;
    if (other) {
      it.sender = other.title;
      fresh.add(it.id);
    }
  }

  const nextSnap = new Map<string, string>();
  for (const it of dbItems) {
    const prev = fresh.has(it.id) ? undefined : s.dbSlimSnap.get(it.id);
    nextSnap.set(it.id, prev ?? slimDigest(it));
  }

  // An immutable fallback cannot vouch for the WAL, even on the first read.
  const keepStamp = Boolean(usedImmutable && stamp[1]?.[1]);
  if (!keepStamp) s.dbStamp = stampKey;
  if (rows.size > 0 || s.steps.size !== prevCount || !s.steps.size) {
    s.updated = usedImmutable ? Math.max(s.updated, changed) : changed;
  }
  s.plannerFinishedAt = plannerFinishedAt;
  s.retriedSteps = retried;
  s.dbItems = dbItems;
  s.stepsVer++;
  s.dbSlimSnap = nextSnap;

  for (const [idx, out] of s.ttft) {
    for (const it of s.steps.get(idx)?.items ?? []) {
      let mutated = false;
      for (const [k, v] of Object.entries(out)) {
        if (it[k] !== v) { it[k] = v; mutated = true; }
      }
      if (mutated) s.dbSlimSnap.set(it.id, slimDigest(it));
    }
  }

  s.plannerDone = heads.reduce((max, h) => (h.step_type === 15 && DONE.has(h.status) ? Math.max(max, h.idx) : max), -1);
  s.openPlanner = new Set(heads.filter((h) => h.step_type === 15 && !DONE.has(h.status)).map((h) => `s${h.idx}`));
  s.userSteps = heads.filter((h) => h.step_type === 14).length;
  const toolName = (idx: number) => {
    const its = s.steps.get(idx)?.items;
    return its?.length && its[0].kind === "tool" ? String(its[0].tool?.name || "") || null : null;
  };
  s.lastStep = heads.length ? [heads[heads.length - 1].step_type, heads[heads.length - 1].status, toolName(heads[heads.length - 1].idx)] : null;
  s.running = heads.slice(-12).some((h) => !DONE.has(h.status) && !QUIET_TOOLS.has(toolName(h.idx) || ""));
  wantTtft(heads);
  s.dirty = true;
  return true;
}

export function fetchAgyTtft(s: Session, user: number, reply: number): void {
  try {
    const calls = agyGeneratorMetadata(s.dbPath);
    const steps = agyTrajectorySteps(s.dbPath);
    const call = calls.find((c) => c.stepIndices.includes(reply));
    const ttftRaw = call?.chatModel?.timeToFirstToken;
    if (!ttftRaw) return;
    const created = (i: number) => stampOf(steps[i]?.metadata?.createdAt);
    const out: Record<string, unknown> = { ttft: Math.round(parseSeconds(ttftRaw) * 1000) / 1000 };
    const took = created(user);
    const asked = created(reply);
    if (took && took - s.lastSend > 0 && took - s.lastSend < 3600) {
      out.pendingSecs = Math.round((took - s.lastSend) * 1000) / 1000;
    }
    if (took && asked && asked >= took) out.prepSecs = Math.round((asked - took) * 1000) / 1000;
    const st = s.lastStart;
    if (st && st.at >= s.lastSend - 1 && (!took || st.at <= took)) {
      out.startSecs = st.secs;
      out.startKind = st.kind;
    }
    s.bridge.recordTelemetry("ttft", {
      session: s.id,
      step: reply,
      ms: Number(out.ttft) * 1000,
      pending: out.pendingSecs,
      prep: out.prepSecs,
    });
    s.ttft.set(user, out);
    for (const it of s.steps.get(user)?.items ?? []) {
      Object.assign(it, out);
      s.dbSlimSnap.set(it.id, slimDigest(it));
    }
    s.dirty = true;
    s.bridge.wake();
  } catch (e) {
    log("ttft failed", s.id, e);
  }
}

export function loadAgyFullItem(s: Session, itemId: string, detail: true | "board" = true): Item | null {
  const m = /^s(\d+)/.exec(itemId || "");
  if (!m) return null;
  try {
    const row = withDb(
      s.dbPath,
      (db) => db.prepare("SELECT idx, step_type, status, step_payload FROM steps WHERE idx = ?").get(Number(m[1])) as
        | { idx: number; step_type: number; status: number; step_payload?: Uint8Array }
        | undefined,
    );
    if (!row) return null;
    const it = stepItems(row.idx, row.step_type, row.status, row.step_payload ?? new Uint8Array(0), detail, s.id).find(
      (x) => x.id === itemId,
    );
    if (!it) return null;
    if ("_task_wake" in it) {
      const { _task_wake: _, ...rest } = it;
      return rest;
    }
    return it;
  } catch {
    return null;
  }
}

export function loadAgyMediaBytes(s: Session, stepIdx: number, mediaIdx: number, thumb = false): [Buffer, string] {
  let row: { step_payload?: Uint8Array } | undefined;
  try {
    row = withDb(
      s.dbPath,
      (db) => db.prepare("SELECT step_payload FROM steps WHERE idx = ? AND step_type = 14").get(stepIdx) as { step_payload?: Uint8Array } | undefined,
    );
  } catch {
    row = undefined;
  }
  if (!row) throw new Error("step not found");
  const medias = new Msg(row.step_payload ?? new Uint8Array(0)).msg(19).msgs(9);
  if (mediaIdx < 0 || mediaIdx >= medias.length) throw new Error("media not found");
  const mm = medias[mediaIdx];
  const declaredMime = mm.str(1).trim();
  const rawThumb = mm.raw(6);
  const thumbBytes = rawThumb instanceof Uint8Array ? Buffer.from(rawThumb) : Buffer.alloc(0);
  const rawInline = mm.raw(2);
  const inlineBytes = rawInline instanceof Uint8Array ? Buffer.from(rawInline) : Buffer.alloc(0);
  const diskPath = mm.str(5).trim();
  if (thumb && thumbBytes.length) return [thumbBytes, sniffMime(thumbBytes, declaredMime || "application/octet-stream")];
  if (diskPath) {
    const allowedRoot = join(s.bridge.agyDir || AGY_CLI, "brain", s.id, ".user_uploaded");
    const safe = withinDir(allowedRoot, diskPath);
    if (safe && existsSync(safe)) {
      try {
        const data = readFileSync(safe);
        return [data, declaredMime || sniffMime(data)];
      } catch { /* fall through */ }
    }
  }
  if (inlineBytes.length) return [inlineBytes, declaredMime || sniffMime(inlineBytes)];
  if (thumbBytes.length) return [thumbBytes, sniffMime(thumbBytes, declaredMime || "application/octet-stream")];
  throw new Error("media not found");
}
