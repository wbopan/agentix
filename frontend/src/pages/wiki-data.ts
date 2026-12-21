// The Wiki's model: the files, the timeline of what changed on which day, the rules (global
// instructions) and the sidecar's status, read from the runner and written back.
import { api, get, type HttpError } from "../shared/page-bridge";
import { editor, focusEditor } from "./editor";
import { kfmt, todayKey, utf8 } from "./format";
import { popDetail, pushDetail } from "./nav";
import { bump, render, S, type Any, type Instr, type Rule } from "./state";
import { toast } from "./ui";
import { rangeName } from "./format";

export const CHANGES = "changes"; // the tree's first row: what changed in the picked days
export const SIDECAR = "sidecar"; // the tree's second row: live sidecar runner and weekly dream status
const counted = (p: string) => p.endsWith(".md") && p !== "SPEC.md" && p !== "README.md";
export const isEntry = (l: string) => /^\s*[-*] /.test(l);
export const entryText = (l: string) => l.replace(/^\s*[-*] /, "").replace(/^\[[^\]]+\]\s*/, "").replace(/\s*\(for=\w+\)\s*$/, "");
export const isNew = (it: Any) => it.kind === "new" || it.kind === "file";
export const ruleOf = (k: string | null) => S.rules.find((x) => x.key === k) || null;

export function prettyName(path: string) {
  const base = (path.split("/").pop() || path).replace(/\.md$/, "");
  const words = base.replace(/[-_]+/g, " ").trim();
  return words ? words[0].toUpperCase() + words.slice(1) : base;
}
export function frontmatter(text: string) {
  const lines = (text || "").split("\n");
  const out = { front: [] as string[], body: lines, fields: {} as Record<string, string> };
  if (lines[0] === "---") {
    const end = lines.indexOf("---", 1);
    if (end > 0) {
      out.front = lines.slice(1, end);
      out.body = lines.slice(end + 1);
      for (const l of out.front) {
        const k = /^([\w-]+):\s*(.*)$/.exec(l);
        if (k) out.fields[k[1]] = k[2].replace(/^"|"$/g, "");
      }
    }
  }
  return out;
}
export const fileAt = (path: string | null) => (S.files || []).find((f) => f.path === path);
export const libraryBytes = () => (S.files || []).reduce((n, f) => n + utf8(f.content), 0);
const onlyCounted = (files: Any[]) => (files || []).filter((x) => counted(x.path));

// ---- Sidecar ----------------------------------------------------------------------------------
let statusTimer: ReturnType<typeof setTimeout> | undefined;
function setStatus(st: Any, err: string | null) {
  S.status = st || null;
  S.statusError = err || null;
  clearTimeout(statusTimer);
  const active = st && ((st.runner && st.runner.dream && st.runner.dream.running) || st.dream_requested > 0);
  if (active && S.page === "memory") statusTimer = setTimeout(refreshStatus, 5000);
}
export async function refreshStatus() {
  try { setStatus(await get("/v1/memory/status"), null); }
  catch (e) { setStatus(S.status, (e as HttpError).status === 404 ? "Runner update required" : (e as Error).message); }
  render();
}
export async function triggerDream() {
  if (S.dreamTriggering) return;
  S.dreamTriggering = true;
  render();
  try {
    await api("POST", "/v1/memory/dream", {});
    toast("Weekly consolidation requested");
    await refreshStatus();
  } catch (e) {
    toast((e as Error).message);
  } finally {
    S.dreamTriggering = false;
    render();
  }
}

// ---- Files and timeline -----------------------------------------------------------------------
export async function loadMemory() {
  try {
    const [f, t, g, st] = await Promise.all([
      get<{ files?: Any[] }>("/v1/memory/files"),
      get<Any>("/v1/memory/timeline?days=60").catch(() => ({ days: [{ day: todayKey(), size: 0, commits: 0, added: 0, changed: 0 }], items: [], born: {}, pending: 0 })),
      get<Any>("/v1/instructions").catch((e) => ({ error: e.message })),
      get<Any>("/v1/memory/status").catch((e) => ({ __err: e.message })),
    ]);
    S.files = onlyCounted(f.files || []).sort((a, b) => a.path.localeCompare(b.path));
    setInstructions(g);
    setTimeline(t);
    if (st && st.__err) setStatus(null, st.__err); else setStatus(st, null);
    for (const it of rangeItems()) if (it.path.includes("/")) S.open.add(it.path.split("/")[0]);
    S.memError = null;
  } catch (e) { S.memError = (e as Error).message; }
  render();
}
// The day each line was added, by its text, so a line keeps its day while the file is edited here.
let tlTimer: ReturnType<typeof setTimeout> | undefined;
function setTimeline(t: Any) {
  S.tl = t;
  S.tlVersion++;
  S.born = {};
  for (const f of S.files || []) {
    const days = t.born[f.path] || [];
    const m = new Map<string, string>();
    f.content.split("\n").forEach((l: string, i: number) => { if (days[i]) m.set(l, days[i]); });
    S.born[f.path] = m;
  }
  const last = t.days.length ? t.days[t.days.length - 1].day : todayKey();
  if (!S.range || !t.days.some((d: Any) => d.day === S.range![1])) S.range = [last, last];
  // The worker replays commits it has not cached yet a few at a time: ask again until it caught up.
  clearTimeout(tlTimer);
  if (t.pending > 0) tlTimer = setTimeout(reloadTimeline, 2500);
}
async function reloadTimeline() {
  try { setTimeline(await get("/v1/memory/timeline?days=60")); } catch (_) { /* keep the old one */ }
  render();
}
export const inRange = (k: string) => !!S.range && k >= S.range[0] && k <= S.range[1];
export const rangeItems = (): Any[] => (S.tl ? S.tl.items.filter((it: Any) => inRange(it.day)) : []);
export function countsByPath(items: Any[]) {
  const by = new Map<string, { n: number; c: number }>();
  for (const it of items) {
    if (!it.path) continue;
    const c = by.get(it.path) || { n: 0, c: 0 };
    if (isNew(it)) c.n++; else c.c++;
    by.set(it.path, c);
  }
  return by;
}
export function sizeDelta() {
  const days = S.tl.days;
  const i = days.findIndex((d: Any) => d.day === S.range![0]), j = days.findIndex((d: Any) => d.day === S.range![1]);
  if (i < 0 || j < 0) return 0;
  const end = j === days.length - 1 ? libraryBytes() : days[j].size;
  return end - (i > 0 ? days[i - 1].size : 0);
}

function applyFile(path: string, file: Any) {
  S.files = (S.files || []).filter((f) => f.path !== path);
  if (file) S.files.push(file);
  S.files.sort((a, b) => a.path.localeCompare(b.path));
}
async function reloadFiles() {
  try { S.files = onlyCounted((await get<{ files?: Any[] }>("/v1/memory/files")).files || []); } catch (_) { /* ignore */ }
}
export async function writeFile(path: string, content: string | null, version: string) {
  try {
    const r = await api<{ file?: Any }>("POST", "/v1/memory/write", { path, content, if_version: version });
    applyFile(path, r && r.file);
    render();
    reloadTimeline();
    return true;
  } catch (e) {
    if ((e as HttpError).status === 409) {
      await reloadFiles();
      toast("This file changed since it was opened. It has been reloaded.");
    } else toast((e as Error).message);
    render();
    return false;
  }
}

// A file being edited saves itself 0.7 s after the last change; an emptied file never does.
const fileSaveTimers: Record<string, ReturnType<typeof setTimeout>> = {};
const inFlightFileSaves: Record<string, Promise<void> | undefined> = {};
const conflictedFiles = new Set<string>();
export const fileDraft = (path: string) => S.drafts[path] || { text: null, state: "" };
export function scheduleFileSave(path: string, text: string) {
  const f = fileAt(path);
  const existing = S.drafts[path];
  if (!f && (!existing || existing.text == null)) return;
  const d = existing || (S.drafts[path] = { text: null, state: "", baseSha: f?.sha ?? null });
  if (d.baseSha == null && f) d.baseSha = f.sha;
  d.text = text;
  clearTimeout(fileSaveTimers[path]);
  if (conflictedFiles.has(path) || !f) {
    // Keep the user's newer draft but never arm auto-save against a conflicted or deleted file.
    d.state = !f ? "error:Deleted elsewhere" : "error:Changed elsewhere";
    bump();
    return;
  }
  d.state = "editing";
  if (text.trim()) fileSaveTimers[path] = setTimeout(() => saveFileDraft(path), 700);
  bump();
}
export async function saveFileDraft(path: string) {
  clearTimeout(fileSaveTimers[path]);
  if (conflictedFiles.has(path)) {
    const d = S.drafts[path];
    if (d) { d.state = fileAt(path) ? "error:Changed elsewhere" : "error:Deleted elsewhere"; bump(); }
    return;
  }
  if (inFlightFileSaves[path]) {
    await inFlightFileSaves[path];
    const after = S.drafts[path];
    if (conflictedFiles.has(path) || !after || after.text == null || !after.text.trim() || after.state.startsWith("error:")) return;
  }
  const f = fileAt(path);
  const d = S.drafts[path];
  if (!d || d.text == null || !d.text.trim()) return;
  if (!f) {
    conflictedFiles.add(path);
    d.state = "error:Deleted elsewhere";
    bump();
    return;
  }
  const text = d.text;
  const baseSha = d.baseSha ?? f.sha;
  if (d.baseSha == null) d.baseSha = baseSha;
  if (text === f.content && f.sha === baseSha) { d.text = null; d.baseSha = null; d.state = "saved"; bump(); return; }
  d.state = "saving";
  bump();
  const run = (async () => {
    try {
      const r = await api<{ file?: Any }>("POST", "/v1/memory/write", { path, content: text, if_version: baseSha });
      applyFile(path, r && r.file);
      const nextSha = (r && r.file && r.file.sha) || fileAt(path)?.sha || baseSha;
      d.baseSha = nextSha;
      if (d.text === text) { d.text = null; d.baseSha = null; d.state = "saved"; } else d.state = "editing";
      bump();
      reloadTimeline();
    } catch (e) {
      if ((e as HttpError).status === 409) {
        // Latch the conflict for this file even if the user kept typing while the request was in
        // flight, so neither timers nor close flushes overwrite the reloaded external version.
        conflictedFiles.add(path);
        clearTimeout(fileSaveTimers[path]);
        d.state = "error:Changed elsewhere";
        await reloadFiles();
        d.state = fileAt(path) ? "error:Changed elsewhere" : "error:Deleted elsewhere";
      } else if (d.text === text) {
        d.state = "error:" + (e as Error).message;
      }
      bump();
    }
  })();
  inFlightFileSaves[path] = run;
  try { await run; } finally { if (inFlightFileSaves[path] === run) delete inFlightFileSaves[path]; }
}
export function revertFileDraft(path: string) {
  clearTimeout(fileSaveTimers[path]);
  conflictedFiles.delete(path);
  delete S.drafts[path];
  render();
}

export function createFile(raw: string) {
  let path = raw.trim().replace(/^\/+|\/+$/g, "");
  if (!path) return;
  if (!path.endsWith(".md")) path += ".md";
  const name = path.split("/").pop()!.replace(/\.md$/, "");
  const text = `---\nname: ${name}\ndescription: \nsources: [agentix]\naliases: []\n---\n\n`;
  S.newFile = null;
  writeFile(path, text, "new").then((ok) => {
    if (!ok) return;
    if (path.includes("/")) S.open.add(path.split("/")[0]);
    pick(path);
    focusEditor(true);
  });
}

// ---- Rules & global instructions: the deduplicated list from GET /v1/instructions (`list`) ------
const MAX = 24000;
function normalizeRule(raw: Any): Rule {
  const key = raw.key || "";
  const engines = Array.isArray(raw.engines) ? raw.engines : [];
  const max = raw.max === null ? null : (typeof raw.max === "number" ? raw.max : (engines.includes("gemini") ? MAX : null));
  return {
    key,
    title: raw.title || key,
    path: raw.path || key,
    engines,
    mounts: Array.isArray(raw.mounts) ? raw.mounts : [raw.path || key],
    max,
    editable: raw.editable !== false,
    deletable: !!raw.deletable,
    trigger: raw.trigger || "",
  };
}
function applyRuleList(list: Any[]) {
  S.instrError = null;
  const nextRules: Rule[] = [];
  for (const raw of list) {
    const meta = normalizeRule(raw);
    nextRules.push(meta);
    const cur = S.instr[meta.key];
    if (cur && cur.draft != null) {
      S.instr[meta.key] = { ...cur, max: meta.max, editable: meta.editable, deletable: meta.deletable };
      continue;
    }
    S.instr[meta.key] = { text: raw.text || "", max: meta.max, editable: meta.editable, deletable: meta.deletable, draft: null, state: "", error: null };
  }
  S.rules = nextRules;
}
function setInstructions(g: Any) {
  if (g && Array.isArray(g.list)) {
    applyRuleList(g.list);
    return;
  }
  S.instrError = (g && g.error) || "Failed to load rules.";
  S.rules = [];
}
// Opening one reads it again, so an edit made elsewhere (shared.py, an agent) shows.
async function refreshInstr(key: string) {
  const x = S.instr[key];
  if (!x || x.draft != null || x.state === "saving") return;
  try {
    const r = await get<Any>(`/v1/instructions?target=${encodeURIComponent(key)}`);
    if (!r || r.key !== key) return;
    const now = S.instr[key];
    if (!now || now.draft != null || now.state === "saving") return;
    const meta = normalizeRule(r);
    const idx = S.rules.findIndex((item) => item.key === key);
    if (idx >= 0) S.rules[idx] = meta;
    const changed = now.text !== (r.text || "") || !!now.error;
    S.instr[key] = { ...now, text: r.text || "", max: meta.max, editable: meta.editable, deletable: meta.deletable, error: null };
    if (changed && S.pick === key) render();
  } catch (_) { /* keep what is shown */ }
}

const saveTimers: Record<string, ReturnType<typeof setTimeout>> = {};
const inFlightInstrSaves: Record<string, Promise<void> | undefined> = {};
export function scheduleSave(key: string, text: string) {
  const x = S.instr[key];
  if (!x || x.error || x.editable === false) return;
  x.draft = text;
  clearTimeout(saveTimers[key]);
  if (x.max && utf8(text) > x.max) x.state = `error:Longer than ${kfmt(x.max)} bytes`;
  else if (!text.trim()) x.state = "editing"; // emptying a file would delete it: never on its own
  else { x.state = "editing"; saveTimers[key] = setTimeout(() => saveInstr(key), 700); }
  bump();
}
export async function saveInstr(key: string) {
  clearTimeout(saveTimers[key]);
  if (inFlightInstrSaves[key]) {
    await inFlightInstrSaves[key];
    const after = S.instr[key];
    if (!after || after.draft == null || after.editable === false || !after.draft.trim() || after.state.startsWith("error:")) return;
    if (after.max && utf8(after.draft) > after.max) return;
  }
  const x: Instr | undefined = S.instr[key];
  const text = x && x.draft;
  if (!x || text == null || x.editable === false || !text.trim()) return;
  if (x.max && utf8(text) > x.max) { x.state = `error:Longer than ${kfmt(x.max)} bytes`; bump(); return; }
  x.state = "saving";
  bump();
  const run = (async () => {
    try {
      const r = await api<Any>("POST", `/v1/instructions?target=${encodeURIComponent(key)}`, { target: key, text });
      if (r && r.key && r.key !== key) throw new Error("Saved to the wrong file");
      x.text = r && typeof r.text === "string" ? r.text : text;
      if (x.draft === text) { x.draft = null; x.state = "saved"; } else x.state = "editing";
    } catch (e) { if (x.draft === text) x.state = "error:" + (e as Error).message; }
    bump();
  })();
  inFlightInstrSaves[key] = run;
  try { await run; } finally { if (inFlightInstrSaves[key] === run) delete inFlightInstrSaves[key]; }
}
// After a failed save: back to the file as the runner last returned it.
export function revertInstr(key: string) {
  const x = S.instr[key];
  if (!x) return;
  clearTimeout(saveTimers[key]);
  x.draft = null; x.state = "";
  render();
  refreshInstr(key);
}
export async function createRule() {
  const nr = S.newRule;
  const raw = ((nr && nr.name) || "").trim();
  if (!raw) return;
  const engines = (nr && nr.engines && nr.engines.length) ? nr.engines : ["claude", "codex", "gemini"];
  try {
    const r = await api<Any>("POST", "/v1/instructions", { action: "create", name: raw, engines });
    if (r && Array.isArray(r.list)) applyRuleList(r.list);
    S.newRule = null;
    const createdKey = r && r.item && r.item.key;
    if (createdKey) { pick(createdKey); focusEditor(true); }
    else render();
  } catch (e) {
    toast((e as Error).message);
  }
}
export async function deleteRuleItem(key: string) {
  try {
    const r = await api<Any>("DELETE", `/v1/instructions?target=${encodeURIComponent(key)}`);
    delete S.instr[key];
    if (r && Array.isArray(r.list)) applyRuleList(r.list);
    else S.rules = S.rules.filter((x) => x.key !== key);
    if (S.pick === key) { S.pick = null; popDetail(); }
    render();
  } catch (e) {
    toast((e as Error).message);
  }
}

// ---- Picking ----------------------------------------------------------------------------------
export function pick(v: string) {
  S.pick = v;
  const rule = ruleOf(v);
  if (rule && S.instr[v] && S.instr[v].state === "saved") S.instr[v].state = "";
  if (S.drafts[v] && S.drafts[v].state === "saved") S.drafts[v].state = "";
  render();
  pushDetail(rule ? rule.title : v === SIDECAR ? "Sidecar" : v === CHANGES ? rangeName(S.range!) : prettyName(v));
  if (rule) refreshInstr(v);
  else if (v === SIDECAR) refreshStatus();
}
export function setRange(a: string, b: string) {
  const r: [string, string] = a <= b ? [a, b] : [b, a];
  if (S.range && r[0] === S.range[0] && r[1] === S.range[1]) return;
  S.range = r;
  render();
}

// Cmd-S in the editor saves at once.
export function saveEditorNow() {
  if (!editor.current) return false;
  if (editor.current.kind === "file") saveFileDraft(editor.current.key);
  else saveInstr(editor.current.key);
  return true;
}

function collectPendingDrafts(): string[] {
  const out = new Set<string>();
  for (const path of Object.keys(S.drafts)) {
    const d = S.drafts[path];
    if (d && d.text != null) out.add(path);
  }
  for (const key of Object.keys(S.instr)) {
    const x = S.instr[key];
    if (x && x.draft != null && x.editable !== false) out.add(key);
  }
  for (const path of Object.keys(inFlightFileSaves)) {
    if (inFlightFileSaves[path]) out.add(path);
  }
  for (const key of Object.keys(inFlightInstrSaves)) {
    if (inFlightInstrSaves[key]) out.add(key);
  }
  return [...out];
}

// Flushes every pending Wiki file and instruction edit before closing a native window.
// Emptied drafts, oversized instructions, conflicts (409), failed saves, and mid-flush navigation
// to another file/rule never auto-delete, overwrite external versions, or silently drop edits:
// they return `ok: false` so the window stays open.
export async function flushPendingSaves(): Promise<{ ok: boolean; pending: string[] }> {
  const startPick = S.pick;

  for (let pass = 0; pass < 4; pass++) {
    const inFlight: Promise<void>[] = [
      ...Object.values(inFlightFileSaves).filter((p): p is Promise<void> => !!p),
      ...Object.values(inFlightInstrSaves).filter((p): p is Promise<void> => !!p),
    ];
    if (inFlight.length) await Promise.all(inFlight);
    if (S.pick !== startPick) break;

    let didWork = false;

    for (const path of Object.keys(S.drafts)) {
      const d = S.drafts[path];
      if (!d || d.text == null) continue;
      if (conflictedFiles.has(path) || !d.text.trim() || d.state.startsWith("error:")) continue;
      didWork = true;
      await saveFileDraft(path);
      if (S.pick !== startPick) break;
    }
    if (S.pick !== startPick) break;

    for (const key of Object.keys(S.instr)) {
      const x = S.instr[key];
      if (!x || x.draft == null || x.editable === false) continue;
      if (!x.draft.trim() || x.state.startsWith("error:") || (x.max && utf8(x.draft) > x.max)) continue;
      didWork = true;
      await saveInstr(key);
      if (S.pick !== startPick) break;
    }
    if (S.pick !== startPick || !didWork) break;
  }

  const pending = collectPendingDrafts();
  return { ok: pending.length === 0 && S.pick === startPick, pending };
}
