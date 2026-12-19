// The Wiki's day strip: a pure replay of its commits, run by the runner on Node 22 for the local Git Wiki
// (runner/wiki.py) and imported by the memory Worker (apps/memory/src/timeline.ts). Keep storage and network code out.
export interface CommitFile { path: string; status: string; additions: number; deletions: number; patch: string }

export const TZ_HOURS = 8; // days are Hong Kong days
export const day = (iso: string) => new Date(Date.parse(iso) + TZ_HOURS * 3600_000).toISOString().slice(0, 10);

const SKIP = new Set(["SPEC.md", "README.md"]);
const counted = (path: string) => path.endsWith(".md") && !SKIP.has(path);
const BULK_FILES = 6;    // a commit touching this many files is shown as one row
const REWRITE_LINES = 24; // a file change this large is shown as one row

export interface Commit { sha: string; message: string; date: string; files: CommitFile[] | null }
export interface Item {
  day: string; at: string; surface: string; path: string;
  kind: "new" | "edit" | "gone" | "file" | "bulk" | "rewrite";
  text: string; old?: string; files?: number; add?: number; rem?: number;
}
export interface Day { day: string; size: number; commits: number; added: number; changed: number }
export interface Timeline { days: Day[]; items: Item[]; born: Record<string, (string | null)[]>; pending: number }

interface Line { text: string; born: string | null }

// An entry is a list line; headings, frontmatter and blank lines are structure, not memories.
const isEntry = (t: string) => /^\s*[-*] /.test(t);
export const entryText = (t: string) => t.replace(/^\s*[-*] /, "").replace(/^\[[^\]]+\]\s*/, "").replace(/\s*\(for=\w+\)\s*$/, "");

function bigrams(s: string): Set<string> {
  const c = s.replace(/\s+/g, "");
  const out = new Set<string>();
  for (let i = 0; i < c.length - 1; i++) out.add(c.slice(i, i + 2));
  return out;
}
export function similarity(a: string, b: string): number {
  if (a === b) return 1;
  const A = bigrams(a), B = bigrams(b);
  let both = 0;
  for (const x of A) if (B.has(x)) both++;
  return both / Math.max(1, A.size + B.size - both);
}

interface Hunk { oldStart: number; lines: string[] }
function hunks(patch: string): Hunk[] {
  const out: Hunk[] = [];
  for (const l of patch.split("\n")) {
    const m = /^@@ -(\d+)(?:,\d+)? \+\d+(?:,\d+)? @@/.exec(l);
    if (m) { out.push({ oldStart: Number(m[1]), lines: [] }); continue; }
    if (!out.length || l.startsWith("\\")) continue;
    out[out.length - 1].lines.push(l);
  }
  return out;
}

export interface Pairing { pairs: [number, number][]; dels: number[]; adds: number[] }
// Match removed lines to added ones: identical text first (a move), then the most similar pairs
// above `min`. `positional` pairs what is left in order (a commit that rewrote every line).
export function pairLines(del: string[], add: string[], min = 0.3, positional = false): Pairing {
  const usedD = new Set<number>(), usedA = new Set<number>(), pairs: [number, number][] = [];
  const byText = new Map<string, number[]>();
  add.forEach((t, j) => { const k = t.trim(); byText.set(k, [...(byText.get(k) ?? []), j]); });
  del.forEach((t, i) => {
    const j = byText.get(t.trim())?.find((x) => !usedA.has(x));
    if (j != null) { usedD.add(i); usedA.add(j); pairs.push([i, j]); }
  });
  const cand: [number, number, number][] = [];
  if (del.length * add.length <= 40_000) {
    del.forEach((a, i) => { if (!usedD.has(i)) add.forEach((b, j) => { if (!usedA.has(j)) { const s = similarity(a, b); if (s >= min) cand.push([s, i, j]); } }); });
    cand.sort((x, y) => y[0] - x[0]);
    for (const [, i, j] of cand) if (!usedD.has(i) && !usedA.has(j)) { usedD.add(i); usedA.add(j); pairs.push([i, j]); }
  }
  if (positional) {
    const d = del.map((_, i) => i).filter((i) => !usedD.has(i)), a = add.map((_, j) => j).filter((j) => !usedA.has(j));
    for (let k = 0; k < Math.min(d.length, a.length); k++) { usedD.add(d[k]); usedA.add(a[k]); pairs.push([d[k], a[k]]); }
  }
  return { pairs, dels: del.map((_, i) => i).filter((i) => !usedD.has(i)), adds: add.map((_, j) => j).filter((j) => !usedA.has(j)) };
}

const surfaceOf = (message: string) => /^([\w-]+):/.exec(message)?.[1] ?? "";
const descOf = (lines: Line[]) => { const l = lines.find((x) => /^description:/.test(x.text)); return l ? l.text.replace(/^description:\s*/, "") : ""; };
const bytes = (s: string) => new TextEncoder().encode(s).length;

/** Replays `commits` (oldest first) and compares the result with the files as they are now. */
export function build(commits: Commit[], current: { path: string; content: string }[], today: string, window: number): Timeline {
  const state = new Map<string, Line[]>();
  const items: Item[] = [];
  const days = new Map<string, Day>();
  const first = new Date(Date.parse(today) - (window - 1) * 86400_000).toISOString().slice(0, 10);
  let pending = 0;
  let curDay = "";
  // Within a day, a line added and then edited is still one new entry; edited twice is one edit.
  let open = new Map<string, Item>();
  const size = () => { let n = 0; for (const [p, ls] of state) if (counted(p)) n += bytes(ls.map((l) => l.text).join("\n") + "\n"); return n; };
  const closeDay = () => {
    if (!curDay || curDay < first) return;
    const d = days.get(curDay)!;
    d.size = size();
  };

  for (const c of commits) {
    const d = day(c.date);
    if (d !== curDay) { closeDay(); curDay = d; open = new Map(); if (d >= first && !days.has(d)) days.set(d, { day: d, size: 0, commits: 0, added: 0, changed: 0 }); }
    if (!c.files) { pending++; continue; }
    const files = c.files.filter((f) => counted(f.path));
    if (!files.length) continue;
    const inWindow = d >= first;
    if (inWindow) days.get(d)!.commits++;
    const bulk = files.length >= BULK_FILES;
    const surface = surfaceOf(c.message);
    if (bulk && inWindow) items.push({ day: d, at: c.date, surface, path: "", kind: "bulk", text: c.message.split("\n")[0], files: files.length });
    for (const f of files) {
      if (f.status === "removed") {
        if (inWindow && !bulk) items.push({ day: d, at: c.date, surface, path: f.path, kind: "gone", text: "File deleted" });
        state.delete(f.path);
        continue;
      }
      const old = f.status === "added" ? [] : state.get(f.path) ?? [];
      if (!f.patch) { state.set(f.path, old.map((l) => ({ ...l }))); continue; } // too large for GitHub to diff: fixed up at the end
      const out: Line[] = [];
      let ptr = 0;
      const dels: Line[] = [], adds: { text: string; at: number }[] = [];
      for (const h of hunks(f.patch)) {
        while (ptr < h.oldStart - 1 && ptr < old.length) out.push(old[ptr++]);
        for (const l of h.lines) {
          const t = l.slice(1);
          if (l[0] === "-") { dels.push(old[ptr] ?? { text: t, born: null }); ptr++; }
          else if (l[0] === "+") { adds.push({ text: t, at: out.length }); out.push({ text: t, born: d }); }
          else { out.push(old[ptr] ?? { text: t, born: null }); ptr++; }
        }
      }
      while (ptr < old.length) out.push(old[ptr++]);
      const delE = dels.filter((l) => isEntry(l.text)), addE = adds.filter((a) => isEntry(a.text));
      const big = delE.length + addE.length >= REWRITE_LINES;
      const p = pairLines(delE.map((l) => l.text), addE.map((a) => a.text), 0.3, bulk);
      for (const [i, j] of p.pairs) out[addE[j].at].born = delE[i].born;
      state.set(f.path, out);
      if (!inWindow || bulk) continue;
      if (f.status === "added") { items.push({ day: d, at: c.date, surface, path: f.path, kind: "file", text: descOf(out) }); continue; }
      if (big) { items.push({ day: d, at: c.date, surface, path: f.path, kind: "rewrite", text: "", add: addE.length, rem: delE.length }); continue; }
      const key = (t: string) => `${f.path}\n${t}`;
      for (const [i, j] of p.pairs) {
        const a = delE[i].text, b = addE[j].text;
        if (a.trim() === b.trim()) continue; // moved, not changed
        const prev = open.get(key(a));
        open.delete(key(a));
        const it = prev ?? { day: d, at: c.date, surface, path: f.path, kind: "edit" as const, text: "", old: entryText(a) };
        if (!prev) items.push(it);
        it.text = entryText(b); it.at = c.date; it.surface = surface;
        open.set(key(b), it);
      }
      for (const j of p.adds) {
        const it: Item = { day: d, at: c.date, surface, path: f.path, kind: "new", text: entryText(addE[j].text) };
        items.push(it); open.set(key(addE[j].text), it);
      }
      for (const i of p.dels) {
        const t = delE[i].text, prev = open.get(key(t));
        open.delete(key(t));
        if (prev?.kind === "new") items.splice(items.indexOf(prev), 1);
        else if (prev) { prev.kind = "gone"; prev.text = prev.old ?? entryText(t); delete prev.old; }
        else items.push({ day: d, at: c.date, surface, path: f.path, kind: "gone", text: entryText(t) });
      }
    }
  }
  closeDay();

  // Line by line, the day each current entry was first written; lines the replay lost (an
  // undiffable commit, a commit not cached yet) have no day.
  const born: Record<string, (string | null)[]> = {};
  for (const f of current) {
    if (!counted(f.path)) continue;
    const have = new Map<string, (string | null)[]>();
    for (const l of state.get(f.path) ?? []) have.set(l.text, [...(have.get(l.text) ?? []), l.born]);
    born[f.path] = f.content.split("\n").map((t) => (isEntry(t) ? have.get(t)?.shift() ?? null : null));
  }

  const list = [...days.values()];
  for (const it of items) {
    const d = days.get(it.day)!;
    if (it.kind === "new" || it.kind === "file") d.added++; else d.changed++;
  }
  // Today's size from the files themselves, so it matches the file list even before the replay catches up.
  const now = days.get(today);
  if (now) now.size = current.filter((f) => counted(f.path)).reduce((n, f) => n + bytes(f.content), 0);
  // Days without commits keep the size of the day before.
  const out: Day[] = [];
  let last = 0;
  for (let t = Date.parse(first); t <= Date.parse(today); t += 86400_000) {
    const k = new Date(t).toISOString().slice(0, 10);
    const d = days.get(k);
    if (d && d.commits) last = d.size;
    if (!out.length && !(d && d.commits)) continue; // nothing before the first commit
    out.push(d && d.commits ? d : { day: k, size: last, commits: 0, added: 0, changed: 0 });
  }
  return { days: out, items: items.reverse(), born, pending };
}
