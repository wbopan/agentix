// Small text and media helpers of transcripts: clipping, hidden blocks, thoughts, checklists, image headers.

import { createHash } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { basename, sep } from "node:path";

const cps = (s: string) => Array.from(s);
/** Python's len() on a str: code points. */
export const pyLen = (s: string) => { let n = 0; for (const _ of s) n++; return n; };
export const pySlice = (s: string, a: number, b?: number) => cps(s).slice(a, b).join("");

/** At most `n` characters, marked as cut. */
export const clipText = (text: string, n: number) => (pyLen(text) <= n ? text : pySlice(text, 0, n) + "\n…");

/**
 * Serialize a JSON object within `limit` characters while ALWAYS returning valid JSON.
 * First attempts a lossless pass under a safe depth and size budget so in-budget arrays,
 * keys, and strings are never clipped; only when the serialized JSON would exceed `limit`
 * does it fall back to progressive key/item/string truncation.
 */
export function serializeBoundedJson(obj: Record<string, unknown>, limit: number): string {
  const safeMaxDepth = 16;
  const fallbackDepth = 8;
  const fallbackKeys = 80;
  const fallbackItems = 80;

  // Fast lossless pass: abort early if the object obviously exceeds `limit` so we never
  // stringify huge multi-megabyte payloads before bounding.
  const tryLossless = (): string | null => {
    let est = 0;
    const budget = Math.max(limit * 2, limit + 1024);
    const measure = (val: unknown, depth: number): boolean => {
      if (est > budget || depth > safeMaxDepth) return false;
      if (val === null || typeof val === "boolean" || typeof val === "number") {
        est += 8;
        return est <= budget;
      }
      if (typeof val === "string") {
        est += val.length + 4;
        return est <= budget;
      }
      if (Array.isArray(val)) {
        est += 4;
        for (let i = 0; i < val.length; i++) {
          if (!measure(val[i], depth + 1)) return false;
        }
        return est <= budget;
      }
      if (typeof val === "object") {
        est += 4;
        for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
          est += k.length + 6;
          if (!measure(v, depth + 1)) return false;
        }
        return est <= budget;
      }
      est += 16;
      return est <= budget;
    };
    if (!measure(obj, 0)) return null;
    const json = JSON.stringify(obj, null, 1);
    return pyLen(json) <= limit ? json : null;
  };

  const lossless = tryLossless();
  if (lossless !== null) return lossless;

  const boundValue = (val: unknown, strCap: number, depth: number): unknown => {
    if (val === null || typeof val === "boolean" || typeof val === "number") return val;
    if (typeof val === "string") {
      if (pyLen(val) <= strCap) return val;
      const keep = Math.max(0, strCap - 2);
      return pySlice(val, 0, keep) + "\n…";
    }
    if (depth >= fallbackDepth) return "[nested]";
    if (Array.isArray(val)) {
      const out = val.slice(0, fallbackItems).map((item) => boundValue(item, strCap, depth + 1));
      if (val.length > fallbackItems) out.push(`… +${val.length - fallbackItems} more`);
      return out;
    }
    if (typeof val === "object") {
      const entries = Object.entries(val as Record<string, unknown>);
      const out: Record<string, unknown> = {};
      const shown = entries.slice(0, fallbackKeys);
      for (const [k, v] of shown) out[k] = boundValue(v, strCap, depth + 1);
      if (entries.length > fallbackKeys) out._truncated_keys = entries.length - fallbackKeys;
      return out;
    }
    return String(val);
  };

  const caps = [
    limit,
    Math.max(64, Math.floor(limit * 0.9)),
    Math.max(64, Math.floor(limit * 0.75)),
    Math.min(4096, Math.max(64, Math.floor(limit / 3))),
    1024,
    256,
    64,
    32,
  ];
  const seen = new Set<number>();
  for (const cap of caps) {
    if (seen.has(cap)) continue;
    seen.add(cap);
    const json = JSON.stringify(boundValue(obj, cap, 0), null, 1);
    if (pyLen(json) <= limit) return json;
  }

  // Final guaranteed-valid JSON fallback if the object has too many keys even at tiny string caps.
  const keys = Object.keys(obj);
  const picked: string[] = [];
  for (const k of keys) {
    const candidate = JSON.stringify({ _truncated: true, keys: [...picked, k] });
    if (pyLen(candidate) > limit) break;
    picked.push(k);
  }
  const summary = JSON.stringify({ _truncated: true, keys: picked });
  return pyLen(summary) <= limit ? summary : "{}";
}

/** `short(value, n)`: one-line-ish string of any value, cut at n. */
export function short(value: unknown, n = 160): string {
  const t = typeof value === "string" ? value : JSON.stringify(value);
  return pyLen(t ?? "") <= n ? t ?? "" : pySlice(t, 0, n) + "…";
}

export function sniffMime(data: Buffer | null | undefined, fallback: string | null = "application/octet-stream"): string {
  if (data && data.length) {
    if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return "image/jpeg";
    if (data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
    const head6 = data.subarray(0, 6).toString("latin1");
    if (head6 === "GIF87a" || head6 === "GIF89a") return "image/gif";
    if (data.length >= 12 && data.subarray(0, 4).toString("latin1") === "RIFF" && data.subarray(8, 12).toString("latin1") === "WEBP") return "image/webp";
    if (data.length >= 12 && data.subarray(4, 8).toString("latin1") === "ftyp" && ["heic", "heix", "hevc", "mif1", "msf1"].includes(data.subarray(8, 12).toString("latin1"))) return "image/heic";
  }
  return fallback === null ? "application/octet-stream" : fallback;
}

/** (width, height) as displayed, from an image's header (PNG, GIF, JPEG with EXIF orientation, WebP, HEIC). */
export function imageSize(data: Buffer): [number, number] | null {
  try {
    const b = data.subarray(0, 262144);
    const s = (a: number, z: number) => b.subarray(a, z).toString("latin1");
    if (b.length >= 24 && b[0] === 0x89 && s(1, 4) === "PNG" && s(12, 16) === "IHDR") return [b.readUInt32BE(16), b.readUInt32BE(20)];
    if (s(0, 6) === "GIF87a" || s(0, 6) === "GIF89a") return [b.readUInt16LE(6), b.readUInt16LE(8)];
    if (s(0, 4) === "RIFF" && s(8, 12) === "WEBP") {
      const chunk = s(12, 16);
      if (chunk === "VP8X") return [1 + b.readUIntLE(24, 3), 1 + b.readUIntLE(27, 3)];
      if (chunk === "VP8L") { const v = b.readUInt32LE(21); return [1 + (v & 0x3fff), 1 + ((v >>> 14) & 0x3fff)]; }
      if (chunk === "VP8 ") return [b.readUInt16LE(26) & 0x3fff, b.readUInt16LE(28) & 0x3fff];
    }
    if (b[0] === 0xff && b[1] === 0xd8) {
      let i = 2, size: [number, number] | null = null, rotated = false;
      while (i + 9 < b.length && !size) {
        if (b[i] !== 0xff) { i++; continue; }
        const marker = b[i + 1];
        if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0xff) { i += marker === 0xff ? 1 : 2; continue; }
        const length = b.readUInt16BE(i + 2);
        if (marker === 0xe1 && s(i + 4, i + 10) === "Exif\0\0") {
          const t = b.subarray(i + 10, i + 2 + length);
          const le = t.subarray(0, 2).toString("latin1") === "II";
          const u16 = (o: number) => (le ? t.readUInt16LE(o) : t.readUInt16BE(o));
          const ifd = le ? t.readUInt32LE(4) : t.readUInt32BE(4);
          for (let k = 0; k < u16(ifd); k++) {
            const e = ifd + 2 + 12 * k;
            if (u16(e) === 0x0112) rotated = [5, 6, 7, 8].includes(u16(e + 8));
          }
        }
        if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker)) {
          const h = b.readUInt16BE(i + 5), w = b.readUInt16BE(i + 7);
          size = rotated ? [h, w] : [w, h];
        }
        i += 2 + length;
      }
      return size;
    }
    if (s(4, 8) === "ftyp") {
      const sizes: [number, number][] = [];
      for (let at = b.indexOf("ispe"); at > 0; at = b.indexOf("ispe", at + 4)) sizes.push([b.readUInt32BE(at + 8), b.readUInt32BE(at + 12)]);
      if (sizes.length) {
        let [w, h] = sizes.reduce((m, x) => (x[0] * x[1] > m[0] * m[1] ? x : m));
        const at = b.indexOf("irot");
        if (at > 0 && b[at + 4] & 1) [w, h] = [h, w];
        return [w, h];
      }
    }
  } catch { /* malformed header */ }
  return null;
}

const imageMetaCache = new Map<string, Record<string, unknown>>();
/** `w`, `h` and `key` (a hash of the bytes, for the app's picture cache) of an image. */
export function imageMeta(data: Buffer | null | undefined, cacheKey?: string): Record<string, unknown> {
  if (cacheKey !== undefined && imageMetaCache.has(cacheKey)) return imageMetaCache.get(cacheKey)!;
  if (!data || !data.length) return {};
  const out: Record<string, unknown> = { key: createHash("sha256").update(data).digest("hex").slice(0, 24) };
  const size = imageSize(data);
  if (size && size[0] > 0 && size[1] > 0) { out.w = size[0]; out.h = size[1]; }
  if (cacheKey !== undefined) {
    if (imageMetaCache.size > 2000) imageMetaCache.clear();
    imageMetaCache.set(cacheKey, out);
  }
  return out;
}
export function imageFileMeta(path: string): Record<string, unknown> {
  try {
    const st = statSync(path, { bigint: true });
    const key = `${path}\0${st.mtimeNs}\0${st.size}`;
    return imageMetaCache.get(key) ?? imageMeta(readFileSync(path), key);
  } catch { return {}; }
}

export const validSid = (sid: unknown): sid is string =>
  typeof sid === "string" && !!sid && !/[/\\\0]/.test(sid) && sid !== "." && sid !== ".." && basename(sid) === sid;

export const mimeExt = (mime: string | null | undefined) =>
  ({ "image/jpeg": "jpg", "image/png": "png", "image/gif": "gif", "image/webp": "webp", "image/heic": "heic" } as Record<string, string>)[(mime || "").toLowerCase()] ?? "bin";

export function cleanFilename(name: unknown, fallback = "file"): string {
  const raw = String(name ?? "").replace(/\\/g, "/");
  const b = [...basename(raw).trim()].filter((c) => c.charCodeAt(0) >= 32 && c !== "\x7f").join("");
  return !b || b === "." || b === ".." ? fallback : b;
}

/** `path` resolved, when it lies strictly inside `root`. */
export function withinDir(root: string, path: string): string | null {
  try {
    const r = realpathSync(root);
    let t: string;
    try { t = realpathSync(path); } catch { return null; }
    if (t !== r && t.startsWith(r.endsWith(sep) ? r : r + sep)) return t;
  } catch { /* missing root */ }
  return null;
}

export function itemFallbackLabel(item: Record<string, unknown>): string {
  const media = Array.isArray(item.media) ? item.media : [];
  if (media.length) return media.length === 1 ? "Image" : `${media.length} images`;
  const atts = Array.isArray(item.attachments) ? item.attachments : [];
  if (atts.length) return atts.length === 1 ? "Attachment" : `${atts.length} attachments`;
  return "";
}

// agy's own CLI hints appended to an answer ("Run /swarm board (default shortcut alt+s) to open the live board.").
const CLI_HINT = /\s*^Run \/[^\n]*\(default shortcut [^)\n]*\)[^\n]*$/gm;
export const stripCliHints = (text: string) => text.replace(CLI_HINT, "").trim();

// Blocks the agent reads and the transcript, previews and titles do not show: a leading <agentix-handoff> wrapper on
// idle recycles, the "Send Audio as Attachment" note, the runner's <sent-at> line, and the per-message
// <agentix-reminder> explicit-messaging reminder (never a generic <system-reminder>).
export const LEADING_HANDOFF = /^\s*<agentix-handoff>[\s\S]*?<\/agentix-handoff>\s*/;
const HIDDEN_BLOCK = /\s*<(voice-recording|sent-at|agentix-reminder|memory_updates)>[\s\S]*?<\/\1>\s*/g;

export function stripHiddenBlocks(text: string): string {
  let changed = false;
  if (text.includes("<agentix-handoff>")) {
    const stripped = text.replace(LEADING_HANDOFF, "");
    if (stripped !== text) { text = stripped; changed = true; }
  }
  if (text.includes("<voice-recording>") || text.includes("<sent-at>") || text.includes("<memory_updates>") || text.includes("<agentix-reminder>")) {
    text = text.replace(HIDDEN_BLOCK, "\n\n");
    changed = true;
  }
  return changed ? text.trim() : text;
}

const THOUGHT_GLUE = /([^\n])(\*\*[^*\n]+\*\*\n\n)/g;
const THOUGHT_HEAD = /^\s*\*\*[^*\n]+\*\*\s*$/;

/** A thought's paragraphs as the app's live area splits them: at each **heading** line when there are any, else at
 * blank lines. Streamed chunks can glue a heading onto the sentence before it. */
export function thoughtSections(text: string): string[] {
  const lines = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").replace(THOUGHT_GLUE, "$1\n\n$2").split("\n");
  const heads = lines.some((l) => THOUGHT_HEAD.test(l));
  const sections: string[] = [];
  let cur: string[] = [];
  const has = () => cur.some((c) => c.trim());
  for (const ln of lines) {
    if (heads ? THOUGHT_HEAD.test(ln) : !ln.trim() && has()) {
      if (has()) sections.push(cur.join("\n").trim());
      cur = [];
    }
    cur.push(ln);
  }
  if (has()) sections.push(cur.join("\n").trim());
  return sections;
}

const SLIM_THOUGHT_MAX = 600, SLIM_THOUGHT_TOTAL = 4000;
/** A saved thought for the transcript list: every section (capped), the latest ones up to a total. */
export function slimThought(text: string): string {
  const out = thoughtSections(text).map((s) => (pyLen(s) <= SLIM_THOUGHT_MAX ? s : pySlice(s, 0, SLIM_THOUGHT_MAX).trimEnd() + "…"));
  const joined = out.join("\n\n");
  if (pyLen(joined) <= SLIM_THOUGHT_TOTAL) return joined;
  const kept: string[] = [];
  let used = 0;
  for (const sec of [...out].reverse()) {
    const need = pyLen(sec) + (kept.length ? 2 : 0);
    if (kept.length && used + need > SLIM_THOUGHT_TOTAL) break;
    kept.push(sec);
    used += need;
  }
  return kept.reverse().join("\n\n");
}

const CHECKLIST_STATUSES = ["pending", "in_progress", "done", "skipped", "failed"];
/** update_steps' list: the whole ordered checklist, each call replacing the last. */
export function checklistSteps(raw: unknown): { title: string; status: string }[] {
  const out: { title: string; status: string }[] = [];
  for (const st of Array.isArray(raw) ? raw : []) {
    if (!st || typeof st !== "object") continue;
    const rec = st as Record<string, unknown>;
    const title = String(rec.title ?? "").split(/\s+/).filter(Boolean).join(" ");
    if (!title) continue;
    const status = String(rec.status ?? "").toLowerCase();
    out.push({ title: clipText(title, 160), status: CHECKLIST_STATUSES.includes(status) ? status : "pending" });
  }
  return out.slice(0, 20);
}

const AS_PROGRESS: Record<string, string> = { pending: "pending", in_progress: "working", done: "completed", skipped: "cancelled", failed: "cancelled" };
/** Prefer the evaluated live plan. Otherwise use the latest recorded checklist so progress survives restarts and moves. */
export function checklistProgress(
  history: Record<string, unknown>[],
  livePlan: Record<string, unknown> | null = null,
): Record<string, unknown> | null {
  const items = livePlan ? [livePlan] : history;
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i];
    const tool = it.kind === "tool" && it.tool && typeof it.tool === "object" ? (it.tool as Record<string, unknown>) : null;
    const steps = Array.isArray(tool?.steps) ? (tool.steps as Array<{ title?: unknown; status?: unknown }>) : null;
    if (steps && steps.length) {
      return { updated: it.ts, groups: [{ steps: steps.map((st, k) => ({ id: `c${k}`, title: st.title, status: AS_PROGRESS[String(st.status ?? "")] ?? "pending" })) }] };
    }
  }
  return null;
}

const TURN_OPENER_KINDS = new Set(["user", "inbox", "wake", "turn-break"]);

export interface ActiveStepInfo {
  title: string;
  ts: number;
}

function isTurnBoundaryItem(it: Record<string, unknown>): boolean {
  const kind = String(it?.kind ?? "");
  if (kind === "event") return it.event === "recycled" || it.event === "moved";
  if (!TURN_OPENER_KINDS.has(kind)) return false;
  if (it.turn_start === false || it.queued === true) return false;
  return true;
}

/** Latest `in_progress` checklist step emitted during the current turn (agy `update_steps`, Claude `TodoWrite`,
 *  Codex `update_plan`) along with its item timestamp (seconds), or null if no checklist was updated in this turn
 *  or none is currently in progress. Computed in a single O(N) pass with no array copies or sorting. */
export function currentTurnActiveStepInfo(items: Record<string, unknown>[]): ActiveStepInfo | null {
  if (!items.length) return null;
  let maxBoundaryOrd = -Infinity;
  let maxBoundaryIdx = -1;
  let latestChecklistOrd = -Infinity;
  let latestChecklistIdx = -1;
  let latestChecklistSteps: Array<{ title?: unknown; status?: unknown }> | null = null;
  let latestChecklistTs = 0;

  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (!it) continue;
    const ord = Number(it.ord) || 0;
    if (isTurnBoundaryItem(it)) {
      if (ord > maxBoundaryOrd || (ord === maxBoundaryOrd && i > maxBoundaryIdx)) {
        maxBoundaryOrd = ord;
        maxBoundaryIdx = i;
      }
      continue;
    }
    if (it.kind !== "tool") continue;
    const tool = it.tool && typeof it.tool === "object" ? (it.tool as Record<string, unknown>) : null;
    const steps = Array.isArray(tool?.steps) ? (tool.steps as Array<{ title?: unknown; status?: unknown }>) : null;
    if (!steps?.length) continue;
    if (ord > latestChecklistOrd || (ord === latestChecklistOrd && i > latestChecklistIdx)) {
      latestChecklistOrd = ord;
      latestChecklistIdx = i;
      latestChecklistSteps = steps;
      latestChecklistTs = Number(it.ts) || 0;
    }
  }

  if (!latestChecklistSteps) return null;
  if (
    latestChecklistOrd < maxBoundaryOrd ||
    (latestChecklistOrd === maxBoundaryOrd && latestChecklistIdx < maxBoundaryIdx)
  ) {
    return null;
  }
  for (let j = latestChecklistSteps.length - 1; j >= 0; j--) {
    const st = latestChecklistSteps[j];
    const status = String(st?.status ?? "").toLowerCase();
    if (status === "in_progress" || status === "working") {
      const title = String(st?.title ?? "").replace(/\s+/g, " ").trim();
      if (title) return { title: clipText(title, 160), ts: latestChecklistTs };
    }
  }
  return null;
}

/** Latest `in_progress` checklist step title emitted during the current turn, or null. */
export function currentTurnActiveStep(items: Record<string, unknown>[]): string | null {
  return currentTurnActiveStepInfo(items)?.title ?? null;
}

const SLIM_TOOL_KEYS = ["name", "status", "verb", "icon", "summary", "doing", "done", "act", "detail", "member", "post", "title", "posts", "artifact", "steps", "path", "msg"];
/** An item without its large detail-only fields, for fast transcript pages. */
export function slimItem(item: Record<string, unknown>): Record<string, unknown> {
  if (item.kind === "tool") {
    const tool = item.tool;
    if (!tool || typeof tool !== "object") return { ...item };
    const tObj = tool as Record<string, unknown>;
    // An answered question shows as a card: it needs the questions and the answers.
    const keys = tObj.name === "ask_question" ? [...SLIM_TOOL_KEYS, "args", "output"] : SLIM_TOOL_KEYS;
    return { ...item, tool: Object.fromEntries(keys.filter((k) => k in tObj).map((k) => [k, tObj[k]])) };
  }
  if (item.kind === "thought" && !item.live) return { ...item, text: slimThought(typeof item.text === "string" ? item.text : "") };
  if (item.kind === "note" && "_task_wake" in item) { const { _task_wake: _, ...rest } = item; return rest; }
  return item;
}

/** Python's os.path.basename: everything after the last "/" (empty for a trailing slash). */
export const pyBasename = (p: string) => String(p).slice(String(p).lastIndexOf("/") + 1);
