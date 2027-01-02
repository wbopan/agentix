// Settings, app prefs, plugins inventory/toggle, unified control view, bug reports, ASR config, and notification text.
// Port of runner/runner.py settings/plugins/control/reports/ASR sections.

import { policies } from "../policies";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { agyBin } from "../engines/agy";
import { readJson, readObject, writeJsonAtomic } from "../env/fsx";
import { log } from "../env/log";
import { AGY_CLI, HOME, STATE, UPLOADS } from "../env/paths";
import {
  deleteInstructionRule,
  getInstructions,
  INSTRUCTION_LABELS,
  instructionFile,
  nestedRulePath,
  scanGroundTruthRules,
  splitRule,
  writeInstructions,
  type InstructionPaths,
} from "../home/instructions";
import { overlay } from "../overlay";
import { ValidationError } from "../store/errors";
import { boardLinks } from "../transcript/board";

export const SETTINGS_FILE = join(AGY_CLI, "settings.json");
export const APP_PREFS_FILE = join(STATE, "app-prefs.json");
export const MODELS_CACHE = join(STATE, "models.json");
export const AGY_CONFIG = join(HOME, ".gemini", "config", "config.json");
export const PLUGINS_DIR = join(HOME, ".gemini", "config", "plugins");
export const REPORTS_DIR = join(STATE, "reports");
export const VOLC_CONFIG = join(STATE, "volcengine.json");

export const VOLC_WSS_URL = "wss://openspeech.bytedance.com/api/v3/sauc/bigmodel_async";
export const VOLC_RESOURCE_ID = "volc.seedasr.sauc.duration";
export const ASR_MAX_HOTWORDS = 100;
export const ASR_MAX_CONTEXT_ITEMS = 8;
export const ASR_MAX_CONTEXT_CHARS = 1500;
export const ASR_END_WINDOW_MS = 3000;
export const VOICE_RECORDING_MAX_BYTES = 16000 * 2 * 600;
export const NOTIFY_BODY_MAX = 200;

export interface SettingOption {
  value: string;
  label: string;
}

export interface SettingDef {
  key: string;
  label: string;
  default: string | boolean;
  options?: SettingOption[];
}

export const SETTINGS: readonly SettingDef[] = [
  {
    key: "agentMode",
    label: "Agent Mode",
    default: "auto",
    options: [
      { value: "", label: "Default" },
      { value: "accept-edits", label: "Accept Edits" },
      { value: "auto", label: "Auto" },
      { value: "plan", label: "Plan" },
    ],
  },
  {
    key: "toolPermission",
    label: "Tool Permission",
    default: "request-review",
    options: [
      { value: "request-review", label: "Request Review" },
      { value: "proceed-in-sandbox", label: "Proceed in Sandbox" },
      { value: "always-proceed", label: "Always Proceed" },
    ],
  },
  {
    key: "artifactReviewPolicy",
    label: "Plan Review",
    default: "asks-for-review",
    options: [
      { value: "asks-for-review", label: "Ask for Review" },
      { value: "agent-decides", label: "Agent Decides" },
      { value: "always-proceed", label: "Always Proceed" },
    ],
  },
  {
    key: "queuedMessages",
    label: "Message While Working",
    default: "send-immediately",
    options: [
      { value: "send-immediately", label: "Steer" },
      { value: "queue", label: "Queue" },
    ],
  },
  { key: "useG1Credits", label: "Use AI Credits After Quota", default: false },
  { key: "allowNonWorkspaceAccess", label: "Access Outside Workspace", default: false },
  { key: "enableTerminalSandbox", label: "Terminal Sandbox", default: false },
];

export interface PluginInfo {
  name: string;
  version: string;
  enabled: boolean;
  skills: number;
  mcp: number;
}

export function readSettingsFile(settingsFile = SETTINGS_FILE): Record<string, unknown> {
  return readObject(settingsFile);
}

export function steering(settingsFile = SETTINGS_FILE): boolean {
  return readSettingsFile(settingsFile).queuedMessages !== "queue";
}

export function agySteers(settingsFile = SETTINGS_FILE): boolean {
  return readSettingsFile(settingsFile).queuedMessages === "send-immediately";
}

export function settleQueuedMessages(settingsFile = SETTINGS_FILE): void {
  const data = readSettingsFile(settingsFile);
  if (existsSync(settingsFile) && !("queuedMessages" in data)) {
    writeSettings({ queuedMessages: "send-immediately" }, { settingsFile });
  }
}

export function listPlugins(pluginsDir = PLUGINS_DIR, agyConfig = AGY_CONFIG): PluginInfo[] {
  const conf = (readObject(agyConfig).plugins ?? {}) as Record<string, { enabled?: boolean }>;
  const out: PluginInfo[] = [];
  let names: string[];
  try { names = readdirSync(pluginsDir).sort(); } catch { return out; }
  for (const name of names) {
    const root = join(pluginsDir, name);
    const metaPath = join(root, "plugin.json");
    if (!existsSync(metaPath)) continue;
    const meta = readObject(metaPath);
    const mcpServers = (readObject(join(root, "mcp_config.json")).mcpServers ?? {}) as Record<string, unknown>;
    let skills = 0;
    try {
      for (const s of readdirSync(join(root, "skills"))) {
        if (existsSync(join(root, "skills", s, "SKILL.md"))) skills++;
      }
    } catch { /* no skills dir */ }
    out.push({
      name,
      version: String(meta.version || ""),
      enabled: conf[name]?.enabled !== false,
      skills,
      mcp: Object.keys(mcpServers).length,
    });
  }
  return out;
}

export function pluginsEnabled(pluginsDir = PLUGINS_DIR, agyConfig = AGY_CONFIG): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  for (const p of listPlugins(pluginsDir, agyConfig)) out[p.name] = p.enabled;
  return out;
}

export class PluginNotFoundError extends Error {}

export function setPlugin(name: string, enabled: boolean, pluginsDir = PLUGINS_DIR): void {
  const clean = basename(name);
  if (!existsSync(join(pluginsDir, clean, "plugin.json"))) throw new PluginNotFoundError(name);
  try {
    execFileSync(agyBin(), ["plugin", enabled ? "enable" : "disable", name], { encoding: "utf8", timeout: 30_000 });
  } catch (e: unknown) {
    const err = e as { stderr?: unknown; stdout?: unknown; message?: unknown };
    throw new Error(String(err?.stderr || err?.stdout || err?.message || e).trim().slice(0, 200));
  }
  log("plugin", name, enabled ? "enabled" : "disabled");
}

export function agyVersion(): string {
  try {
    return execFileSync(agyBin(), ["--version"], { encoding: "utf8", timeout: 10_000 }).trim();
  } catch { return ""; }
}

export interface SettingsStoreView {
  models?: Array<Record<string, unknown>> | null;
  defaultModel?: string;
  setDefaultModel?: (model: string) => void;
  onAppPrefsChanged?: () => void;
}

export function getSettings(store?: SettingsStoreView, opts: { settingsFile?: string; pluginsDir?: string; agyConfig?: string } = {}): Record<string, unknown> {
  const data = readSettingsFile(opts.settingsFile);
  const rows: Array<Record<string, unknown>> = SETTINGS.map((d) => ({ ...d, value: d.key in data ? data[d.key] : d.default }));
  if (store?.models?.length) {
    rows.unshift({
      key: "defaultModel",
      label: "Default Model",
      value: store.defaultModel || "",
      options: store.models.map((m) => ({ value: m.id, label: m.name || m.id })),
    });
  }
  return {
    version: agyVersion(),
    trusted: Array.isArray(data.trustedWorkspaces) ? data.trustedWorkspaces : [],
    settings: rows,
    plugins: listPlugins(opts.pluginsDir, opts.agyConfig),
  };
}

export function writeSettings(
  body: Record<string, unknown>,
  opts: { store?: SettingsStoreView; settingsFile?: string; modelsCache?: string } = {},
): void {
  const settingsFile = opts.settingsFile ?? SETTINGS_FILE;
  const modelsCache = opts.modelsCache ?? MODELS_CACHE;
  const known = new Map(SETTINGS.map((d) => [d.key, d]));
  const data = readSettingsFile(settingsFile);
  const model = body.defaultModel;
  if (typeof model === "string" && model && opts.store?.models?.some((m) => m.id === model)) {
    opts.store.setDefaultModel?.(model);
    writeJsonAtomic(modelsCache, { models: opts.store.models, model });
  }
  for (const [key, raw] of Object.entries(body)) {
    const d = known.get(key);
    if (!d) continue;
    let value: unknown = raw;
    if (d.options) {
      if (!d.options.some((o) => o.value === value)) throw new ValidationError(`${key}: unknown value ${JSON.stringify(value)}`);
    } else {
      value = Boolean(value);
    }
    data[key] = value;
  }
  writeJsonAtomic(settingsFile, data, 2);
  log("settings written", Object.keys(body).filter((k) => known.has(k)).sort());
}

export function getAppPrefs(file = APP_PREFS_FILE): Record<string, unknown> {
  const data = readObject(file);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(data)) {
    if (k !== "appearance") out[k] = v;
  }
  return out;
}

export function writeAppPrefs(body: unknown, opts: { file?: string; store?: SettingsStoreView } = {}): Record<string, unknown> {
  const file = opts.file ?? APP_PREFS_FILE;
  if (!body || typeof body !== "object" || Array.isArray(body)) return getAppPrefs(file);
  const before = getAppPrefs(file);
  const data: Record<string, unknown> = { ...before };
  for (const [k, v] of Object.entries(body as Record<string, unknown>)) {
    if (k !== "appearance") data[k] = v;
  }
  if (JSON.stringify(data) === JSON.stringify(before)) return data;
  writeJsonAtomic(file, data);
  opts.store?.onAppPrefsChanged?.();
  return data;
}

export function getControl(cfg: InstructionPaths, store?: SettingsStoreView): { settings: Array<Record<string, unknown>> } {
  const data = getSettings(store);
  const rows: Array<Record<string, unknown>> = [];
  for (const r of data.settings as Array<Record<string, unknown>>) {
    const row: Record<string, unknown> = { key: r.key, group: "Agents", label: r.label, value: r.value };
    if (Array.isArray(r.options)) row.options = (r.options as SettingOption[]).map((o) => o.value);
    rows.push(row);
  }
  for (const p of data.plugins as PluginInfo[]) {
    rows.push({ key: `plugin:${p.name}`, group: "Plugins", label: p.name, value: p.enabled });
  }
  for (const [target, label] of INSTRUCTION_LABELS) {
    const rec = getInstructions(cfg, target) as { text: string };
    rows.push({
      key: `instructions:${target}`,
      group: "Instructions",
      label: `${label} (${instructionFile(target, cfg)})`,
      value: rec.text,
    });
  }
  for (const it of scanGroundTruthRules(cfg)) {
    if (it.key.startsWith("rule:")) {
      const [, trigger, body] = splitRule(it.text);
      rows.push({ key: it.key, group: "Instructions", label: `Antigravity rule (${trigger || it.trigger || "manual"})`, value: body });
    } else if (it.key.startsWith("claude-rule:")) {
      rows.push({ key: it.key, group: "Instructions", label: `Claude rule (${it.path})`, value: it.text });
    } else if (it.key.startsWith("codex-rule:")) {
      rows.push({ key: it.key, group: "Instructions", label: `Codex rule (${it.path})`, value: it.text });
    }
  }
  return { settings: rows };
}

export function writeControl(
  keyRaw: string,
  value: unknown,
  cfg: InstructionPaths,
  store?: SettingsStoreView,
): Record<string, unknown> {
  let key = (keyRaw || "").trim();
  if (key === "defaultModel") {
    const ids = (store?.models ?? []).map((m) => m.id);
    if (typeof value !== "string" || !ids.includes(value)) {
      throw new ValidationError(`defaultModel must be one of ${ids.join(", ")}`);
    }
    writeSettings({ [key]: value }, { store });
  } else if (SETTINGS.some((d) => d.key === key)) {
    writeSettings({ [key]: value }, { store });
  } else if (key.startsWith("plugin:")) {
    setPlugin(key.slice("plugin:".length), Boolean(value));
  } else if (key.startsWith("instructions:")) {
    const target = key.slice("instructions:".length);
    try {
      writeInstructions({ text: typeof value === "string" ? value : "" }, cfg, target);
    } catch (e: unknown) {
      if (e instanceof Error && e.message.startsWith("unknown instructions target")) throw new PluginNotFoundError(key);
      throw e;
    }
    key = `instructions:${target.trim().toLowerCase()}`;
  } else if (key.startsWith("rule:") || key.startsWith("claude-rule:") || key.startsWith("codex-rule:")) {
    const sepIdx = key.indexOf(":");
    const prefix = key.slice(0, sepIdx);
    const rawRel = key.slice(sepIdx + 1);
    const normKey =
      prefix === "claude-rule"
        ? `claude-rule:${nestedRulePath(rawRel, cfg.claudeRulesDir, "claude")[0]}`
        : prefix === "codex-rule"
          ? `codex-rule:${nestedRulePath(rawRel, cfg.codexRulesDir, "codex")[0]}`
          : `rule:${rawRel.trim().toLowerCase().endsWith(".md") ? rawRel.trim() : `${rawRel.trim()}.md`}`;
    if (typeof value !== "string" || !value.trim()) {
      deleteInstructionRule(normKey, cfg);
      return { key: normKey, value: null };
    }
    let textToWrite = value;
    if (prefix === "rule" && !/^---\r?\n/.test(textToWrite)) {
      const existing = scanGroundTruthRules(cfg).find((it) => it.key === normKey);
      const [headerLines] = existing ? splitRule(existing.text) : [[]];
      const fm = headerLines.length ? headerLines.join("\n") : "trigger: always_on";
      textToWrite = `---\n${fm}\n---\n\n${textToWrite.replace(/^\r?\n+/, "")}`;
    }
    const rec = writeInstructions({ text: textToWrite }, cfg, normKey) as { key: string };
    key = rec.key;
  } else {
    throw new PluginNotFoundError(key);
  }
  return getControl(cfg, store).settings.find((r) => r.key === key) ?? { key, value: null };
}

// ---- Bug reports -----------------------------------------------------------------------------------------------

export interface ReportRunnerContext {
  started: number;
  acpReady: boolean;
  boot: string;
  seq: number;
  recent: Array<Record<string, unknown>>;
  telemetryQuery: (since: number, until: number) => Array<Record<string, unknown>>;
}

export function reportTimeline(body: Record<string, unknown>, t: number): string {
  const rows: Array<[number, string, string, Record<string, unknown>]> = [];
  const add = (src: string, events: unknown, keep: (e: Record<string, unknown>) => boolean = () => true) => {
    if (!Array.isArray(events)) return;
    for (const e of events) {
      if (!e || typeof e !== "object" || Array.isArray(e)) continue;
      const obj = e as Record<string, unknown>;
      if (!keep(obj)) continue;
      const ts = Number(obj.t);
      if (!Number.isFinite(ts)) continue;
      const rest: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(obj)) {
        if (k === "t" || k === "kind" || k === "src") continue;
        if (v === null || v === undefined || v === "" || (Array.isArray(v) && !v.length)) continue;
        if (typeof v === "object" && !Array.isArray(v) && !Object.keys(v).length) continue;
        rest[k] = v;
      }
      rows.push([ts, String(obj.src || src), String(obj.kind || ""), rest]);
    }
  };

  add("app", body.app);
  if (Array.isArray(body.web)) {
    for (const page of body.web) {
      if (page && typeof page === "object" && typeof (page as Record<string, unknown>).trace === "object") {
        const p = page as { name?: string; trace?: { events?: unknown } };
        add(`web:${p.name}`, p.trace?.events);
      }
    }
  }
  const hub = body.hub as { events?: unknown } | undefined;
  add("hub", hub?.events);
  const runner = (body.runner ?? {}) as Record<string, unknown>;
  add("runner", runner.recent);
  const started = Number(runner.started || 0);
  add("runner", runner.telemetry, (e) => Number(e.t || 0) < started && !/\/(app|web)$/.test(String(e.src || "")));
  rows.push([t, "report", "REPORT", {}]);
  rows.sort((a, b) => a[0] - b[0]);

  const dt = new Date(t * 1000);
  const pad = (n: number, w = 2) => String(n).padStart(w, "0");
  const stampHead = `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())} ${pad(dt.getHours())}:${pad(dt.getMinutes())}:${pad(dt.getSeconds())}`;
  const head = [
    `Bug report ${stampHead}, ${body.device} build ${body.build}`,
    `Note: ${body.note || "(none)"}`,
    `Context: ${JSON.stringify(body.context || {})}`,
    `Runner: pid ${runner.pid}, up ${runner.uptime_s}s`,
    "Files: screenshot.jpg; report.json has everything, each page's layout at the moment under web[].trace.now",
    "",
  ];
  const lines = rows.map(([ts, src, kind, rest]) => {
    const d = new Date(ts * 1000);
    const ms = pad(Math.floor(((ts % 1) + 1) % 1 * 1000), 3);
    const stamp = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${ms}`;
    const diff = `${ts - t >= 0 ? "+" : ""}${(ts - t).toFixed(2)}s`.padStart(8);
    return `${stamp} ${diff} ${src.slice(0, 14).padEnd(14)} ${kind.slice(0, 16).padEnd(16)} ${JSON.stringify(rest).slice(0, 600)}`;
  });
  return [...head, ...lines].join("\n") + "\n";
}

export function saveReport(body: Record<string, unknown>, ctx: ReportRunnerContext, reportsDir = REPORTS_DIR): { id: string; path: string } {
  const nowSec = Date.now() / 1000;
  const parsedT = Number(body.t);
  const t = Number.isFinite(parsedT) && parsedT > 0 ? parsedT : nowSec;
  const device = String(body.device || "app").toLowerCase().replace(/[^a-z0-9-]/g, "").slice(0, 20) || "app";
  const d = new Date(t * 1000);
  const pad = (n: number) => String(n).padStart(2, "0");
  const fallbackId = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}-${device}`;
  const rid = (String(body.id || "") || fallbackId).replace(/[^A-Za-z0-9_-]/g, "").slice(0, 60);
  const folder = join(reportsDir, rid);
  mkdirSync(folder, { recursive: true });
  const copy: Record<string, unknown> = { ...body };
  const shot = copy.screenshot;
  delete copy.screenshot;
  if (typeof shot === "string" && shot) {
    try { writeFileSync(join(folder, "screenshot.jpg"), Buffer.from(shot, "base64")); } catch { /* ignore */ }
  }
  const since = t - 20;
  const until = t + 3;
  copy.runner = {
    pid: process.pid,
    started: ctx.started,
    uptime_s: Math.round(nowSec - ctx.started),
    acp_ready: ctx.acpReady,
    boot: ctx.boot,
    seq: ctx.seq,
    threads: 1,
    recent: ctx.recent.filter((e) => Number(e.t) >= since && Number(e.t) <= until),
    telemetry: ctx.telemetryQuery(since, until),
  };
  writeFileSync(join(folder, "report.json"), JSON.stringify(copy, null, 1));
  writeFileSync(join(folder, "timeline.txt"), reportTimeline(copy, t));
  log("bug report", rid, String(copy.note || "").slice(0, 80));
  return { id: rid, path: folder };
}

// ---- ASR config & notification text ----------------------------------------------------------------------------

const DEFAULT_ASR_HOTWORDS = [
  "Agentix", "Swarm", "Claude", "Codex", "Gemini", "Opus", "Sonnet", "MCP", "API", "PR", "commit", "worktree",
  "Antigravity", "Cloudflare", "Worker", "SSE", "WebSocket", "HTTP", "JSON", "SQLite", "Python", "TypeScript",
  "GitHub", "SSH", "CLI", "harness", "agent", "benchmark", "Board", "Coordinator",
];
const DEFAULT_ASR_VOCAB = [
  "skill", "sub agent", "hand off", "prompt", "token", "context window", "latency", "endpoint", "Claude Code",
];
const ASR_TITLE_TOKEN_RE = /[A-Za-z][A-Za-z0-9_.-]{1,31}|[\u4e00-\u9fff]{2,10}/g;
const ASR_STOP_WORDS = new Set([
  "the", "and", "for", "with", "from", "that", "this", "into", "onto",
  "fix", "add", "update", "new", "use", "run", "test", "bug", "app",
  "新对话", "对话", "问题", "测试", "一下", "一个",
]);
const ASR_GENERIC_DIRS = new Set(["Users", "home", "Projects", "src", "Repos", "tmp", "var", "opt", "Volumes"]);
const ASR_TERM_RE = /(?<![\w/.-])[A-Za-z][A-Za-z0-9+#@.-]*[A-Za-z0-9+#](?![\w/])/g;
const ASR_CODE_RE = /```[\s\S]*?```|`[^`\n]*`|https?:\/\/\S+|\S*\/\S*/g;
const ASR_COMMON_EN = new Set(
  "a an the and or but if then else of to in on at by for with from into onto over under as is are was were be been being do does did done have has had it its this that these those there here we you he she they i me my our your not no yes ok so very just also only all any some more most less can could will would should may might must what which who whom whose when where why how than too up down out off about after before again new old get got make made use used using run ran see let one two three first last next time way thing things step steps file files line lines code test tests fix fixed bug bugs app apps now still same other each both such".split(" "),
);
const ASR_VOCAB_CHARS = 600;
const ASR_VOCAB_TTL_MS = 600_000;
let asrVocabCache: { at: number; words: string[] } = { at: 0, words: [] };

export interface AsrSessionView {
  updated: number;
  title?: string | null;
  effectiveCwd?: string | null;
  effectiveModel?: string | null;
  models?: Array<Record<string, unknown>> | null;
  dbItems?: Array<{ kind?: string; text?: string }>;
}

export interface AsrStoreView {
  sessions: Map<string, AsrSessionView>;
  models?: Array<Record<string, unknown>> | null;
  board?: Map<string, string>;
}

function extractTitleKeywords(text: unknown, limit = 16): string[] {
  if (typeof text !== "string" || !text) return [];
  const out: string[] = [];
  for (const m of text.matchAll(ASR_TITLE_TOKEN_RE)) {
    const w = m[0].replace(/^[._-]+|[._-]+$/g, "");
    if (w.length < 2 || ASR_STOP_WORDS.has(w.toLowerCase())) continue;
    out.push(w);
    if (out.length >= limit) break;
  }
  return out;
}

function sanitizeHotwords(hotwords: unknown[], limit = ASR_MAX_HOTWORDS): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of hotwords) {
    if (typeof raw !== "string") continue;
    const w = raw.split(/\s+/).filter(Boolean).join(" ").trim();
    if (!w || w.length > 64 || seen.has(w.toLowerCase())) continue;
    seen.add(w.toLowerCase());
    out.push(w);
    if (out.length >= limit) break;
  }
  return out;
}

function sanitizeAsrContext(context: unknown[]): string[] {
  const out: string[] = [];
  let total = 0;
  for (const raw of context) {
    if (typeof raw !== "string") continue;
    const t = raw.split(/\s+/).filter(Boolean).join(" ").trim().slice(0, Math.max(0, ASR_MAX_CONTEXT_CHARS - total));
    if (!t) continue;
    out.push(t);
    total += t.length;
    if (out.length >= ASR_MAX_CONTEXT_ITEMS || total >= ASR_MAX_CONTEXT_CHARS) break;
  }
  return out;
}

export function buildAsrVocab(store?: AsrStoreView): string[] {
  const now = Date.now();
  if (asrVocabCache.words.length && now - asrVocabCache.at < ASR_VOCAB_TTL_MS) return [...asrVocabCache.words];
  const baseHotwords = overlay.asrHotwords ?? DEFAULT_ASR_HOTWORDS;
  const baseVocab = overlay.asrVocab ?? DEFAULT_ASR_VOCAB;
  const score = new Map<string, number>();
  const form = new Map<string, Map<string, number>>();
  if (store) {
    const recent = [...store.sessions.values()].sort((a, b) => b.updated - a.updated).slice(0, 40);
    for (const s of recent) {
      for (const it of (s.dbItems ?? []).slice(-60)) {
        if ((it.kind !== "user" && it.kind !== "agent") || !it.text) continue;
        const seen = new Set<string>();
        const cleaned = String(it.text).replace(ASR_CODE_RE, " ");
        for (const m of cleaned.matchAll(ASR_TERM_RE)) {
          const w = m[0];
          const key = w.toLowerCase();
          if (seen.has(key) || ASR_COMMON_EN.has(key) || w.length > 24 || (w.match(/\d/g)?.length ?? 0) > 2) continue;
          seen.add(key);
          score.set(key, (score.get(key) ?? 0) + (it.kind === "user" ? 3 : 1));
          let fm = form.get(key);
          if (!fm) { fm = new Map(); form.set(key, fm); }
          fm.set(w, (fm.get(w) ?? 0) + 1);
        }
      }
    }
  }
  const ranked = [...score.entries()]
    .filter(([, n]) => n >= 3)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 60)
    .map(([k]) => [...form.get(k)!.entries()].sort((a, b) => b[1] - a[1])[0][0]);
  const out: string[] = [];
  const seen = new Set<string>();
  let total = 0;
  for (const w of [...ranked, ...baseVocab, ...baseHotwords]) {
    if (seen.has(w.toLowerCase()) || total + w.length + 1 > ASR_VOCAB_CHARS) continue;
    seen.add(w.toLowerCase());
    out.push(w);
    total += w.length + 1;
  }
  asrVocabCache = { at: now, words: out };
  return out;
}

export function buildAsrContext(sessionId?: string | null, store?: AsrStoreView): string[] {
  if (!policies.asrDynamic || !sessionId || !store) return [];
  const s = store.sessions.get(sessionId);
  if (!s) return [];
  const items = (s.dbItems ?? []).filter((it) => (it.kind === "user" || it.kind === "agent") && it.text);
  const vocab = "常用词：" + buildAsrVocab(store).join("、");
  const out: string[] = [];
  let budget = ASR_MAX_CONTEXT_CHARS - vocab.length;
  for (const it of [...items.slice(-6)].reverse()) {
    let text = String(it.text).split(/\s+/).filter(Boolean).join(" ");
    text = (it.kind === "agent" ? text.slice(-300) : text.slice(0, 300)).slice(0, Math.max(0, budget));
    if (text) { out.push(text); budget -= text.length; }
  }
  if (s.title && budget > 0) out.push(`对话标题：${s.title}`.slice(0, budget));
  out.push(vocab);
  return out;
}

export function buildAsrHotwords(sessionId?: string | null, store?: AsrStoreView, maxWords = ASR_MAX_HOTWORDS): string[] {
  const baseHotwords = overlay.asrHotwords ?? DEFAULT_ASR_HOTWORDS;
  const dynamic: string[] = [];
  const addWord = (val: unknown) => {
    if (typeof val !== "string" || !val) return;
    const w = val.split(/\s+/).filter(Boolean).join(" ").trim();
    if (w.length >= 2 && w.length <= 64 && !ASR_STOP_WORDS.has(w.toLowerCase())) dynamic.push(w);
  };
  if (policies.asrDynamic && sessionId && store) {
    const s = store.sessions.get(sessionId);
    if (s) {
      if (s.effectiveCwd) {
        const segs = s.effectiveCwd.replace(/[/\\]+$/, "").replace(/\\/g, "/").split("/").filter(Boolean);
        for (const seg of [...segs.slice(-3)].reverse()) {
          if (!ASR_GENERIC_DIRS.has(seg) && !seg.startsWith(".")) addWord(seg);
        }
      }
      if (s.effectiveModel) {
        addWord(s.effectiveModel);
        for (const m of s.models ?? store.models ?? []) {
          if (m.id === s.effectiveModel && m.name) {
            addWord(m.name);
            for (const kw of extractTitleKeywords(m.name, 6)) addWord(kw);
            break;
          }
        }
      }
      const agentName = store.board?.get(sessionId);
      if (agentName) {
        addWord(agentName);
        for (const part of agentName.split(/[-_]+/)) {
          if (part.length >= 3 && !/^\d+$/.test(part)) addWord(part);
        }
      }
      for (const kw of extractTitleKeywords(s.title, 16)) addWord(kw);
    }
  }
  const maxDynamic = Math.max(0, maxWords - baseHotwords.length);
  return sanitizeHotwords([...policies.asrHotwords, ...sanitizeHotwords(dynamic, maxDynamic), ...baseHotwords], maxWords);
}

export function asrStartPayload(hotwords: string[] = [], context: string[] = [], uid = "app"): Record<string, unknown> {
  const req: Record<string, unknown> = {
    model_name: "bigmodel",
    enable_itn: true,
    enable_punc: true,
    enable_ddc: true,
    enable_nonstream: true,
    end_window_size: ASR_END_WINDOW_MS,
    show_utterances: true,
    result_type: "full",
  };
  const ctx: Record<string, unknown> = {};
  const cleanHw = sanitizeHotwords(hotwords);
  if (cleanHw.length) ctx.hotwords = cleanHw.map((w) => ({ word: w }));
  const cleanCtx = sanitizeAsrContext(context);
  if (cleanCtx.length) {
    ctx.context_type = "dialog_ctx";
    ctx.context_data = cleanCtx.map((t) => ({ text: t }));
  }
  if (Object.keys(ctx).length) req.corpus = { context: JSON.stringify(ctx) };
  return {
    user: { uid: String(uid) },
    audio: { format: "pcm", codec: "raw", rate: 16000, bits: 16, channel: 1 },
    request: req,
  };
}

export function asrDirectConfig(sessionId?: string | null, store?: AsrStoreView, deviceKey = false, context = false): Record<string, unknown> | null {
  const raw = deviceKey ? null : readJson<Record<string, unknown> | null>(VOLC_CONFIG, null);
  const key = raw?.api_key ?? raw?.apiKey ?? raw?.credential;
  const credential = typeof key === "string" ? key.trim() : "";
  if (!deviceKey && !credential) return null;
  return {
    url: VOLC_WSS_URL,
    resource_id: VOLC_RESOURCE_ID,
    ...deviceKey ? {} : { api_key: credential },
    start: context ? asrStartPayload(buildAsrHotwords(sessionId, store), buildAsrContext(sessionId, store)) : asrStartPayload(),
    recording_dir: join(UPLOADS, "voice"),
  };
}

export function folderLabel(cwd: unknown): string | null {
  if (typeof cwd !== "string" || !cwd) return null;
  return basename(cwd.replace(/[/\\]+$/, "")) || null;
}

export function cleanNotificationText(text: unknown, maxLen = NOTIFY_BODY_MAX): string {
  if (typeof text !== "string" || !text) return "";
  let out = text.replace(/<agent-embed\b[^>]*>[\s\S]*?<\/agent-embed>|<agent-embed\b[^>]*\/\s*>/gi, " [Chart] ");
  out = out.replace(/`(@[A-Za-z][\w-]*[A-Za-z0-9])`/g, "$1");
  out = boardLinks(out);
  out = out.replace(/```[^\n]*\n[\s\S]*?```|~~~[^\n]*\n[\s\S]*?~~~/g, " [Code] ");
  out = out.replace(/!\[([^\]]*)\]\([^)]*\)/g, (_, alt) => (alt.trim() || "[Image]"));
  out = out.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
  out = out.replace(/^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$/gm, "");
  out = out
    .split("\n")
    .map((line) => {
      const s = line.trim();
      return s.startsWith("|") && s.endsWith("|") && s.length >= 2 ? s.slice(1, -1).trim() : s;
    })
    .join("\n");
  out = out.replace(/^\s*#{1,6}\s+/gm, "");
  out = out.replace(/^\s*>\s?/gm, "");
  out = out.replace(/^\s*[-*+]\s+/gm, "");
  out = out.replace(/`([^`\n]+)`/g, "$1");
  out = out.replace(/\*\*\*(.+?)\*\*\*/g, "$1");
  out = out.replace(/\*\*(.+?)\*\*/g, "$1");
  out = out.replace(/(?<!\w)__(.+?)__(?!\w)/g, "$1");
  out = out.replace(/(?<!\*)\*(?!\s)(.+?)(?<!\s)\*(?!\*)/g, "$1");
  out = out.replace(/(?<!\w)_(?!\s)(.+?)(?<!\s)_(?!\w)/g, "$1");
  out = out.replace(/~~(.+?)~~/g, "$1");
  out = out.replace(/`/g, "");
  out = out.replace(/\s*[\u00b7|\uff5c]\s*/g, ", ");
  out = out.replace(/(?:,\s*){2,}/g, ", ");
  out = out.split(/\s+/).filter(Boolean).join(" ").replace(/^[ ,]+|[ ,]+$/g, "");
  if (out.length > maxLen) out = out.slice(0, maxLen - 1).replace(/[ ,]+$/, "") + "…";
  return out;
}
