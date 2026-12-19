// Global instructions and rules scanner/writer for Antigravity (gemini), Claude Code (claude), and Codex (codex).
// Deduplicates symlinked rule files by realpath so every ground-truth file appears once.
// Port of runner/runner.py instructions & rule scanner (legacy rules() family omitted per ARCHITECTURE.md).

import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import { basename, dirname, join, normalize, relative, sep } from "node:path";
import { writeAtomic } from "../env/fsx";
import { log } from "../env/log";
import { HOME, STATE, tildePath } from "../env/paths";
import { ValidationError } from "../store/errors";

export const INSTRUCTIONS_MAX = 24_000;
export const CLAUDE_INSTRUCTIONS_MAX = 200_000;

export const INSTRUCTION_LABELS: ReadonlyArray<readonly [string, string]> = [
  ["agentix", "Shared instructions for all Agentix agents"],
  ["principles", "Core working principles for all Agentix agents"],
  ["gemini", "Instructions every Gemini / Antigravity agent reads"],
  ["claude", "Instructions every Claude Code agent reads"],
  ["codex", "Instructions every Codex agent reads"],
];

export interface InstructionRule {
  target: string;
  key: string;
  title: string;
  path: string;
  engines: string[];
  mounts: string[];
  max: number | null;
  editable: boolean;
  deletable: boolean;
  bytes: number;
  trigger: string;
  text: string;
}

interface InternalRule extends InstructionRule {
  _abs: string;
}

export interface InstructionPaths {
  home: string;
  state: string;
  agentixFile: string;
  principlesFile: string;
  geminiFile: string;
  claudeFile: string;
  codexAgentsFile: string;
  codexFile: string;
  rulesDir: string;
  claudeRulesDir: string;
  codexRulesDir: string;
  pluginsDir: string;
  enabledPlugins: () => string[];
  onChanged?: () => void;
}

const FRONTMATTER_RE = /^---[ \t]*\n([\s\S]*?)\n?---[ \t]*(?:\n|$)/;

export function defaultInstructionPaths(
  home = HOME,
  state = home === HOME ? STATE : join(home, ".local", "share", "agentix"),
  enabledPlugins: () => string[] = () => [],
  onChanged?: () => void,
): InstructionPaths {
  return {
    home,
    state,
    agentixFile: join(home, "AGENTS.md"),
    principlesFile: join(home, "PRINCIPLES.md"),
    geminiFile: join(home, ".gemini", "AGENTS.md"),
    claudeFile: join(home, ".claude", "CLAUDE.md"),
    codexAgentsFile: join(home, ".codex", "AGENTS.md"),
    codexFile: join(home, ".codex", "CODEX.md"),
    rulesDir: join(home, ".gemini", "config", "rules"),
    claudeRulesDir: join(home, ".claude", "rules"),
    codexRulesDir: join(home, ".codex", "rules"),
    pluginsDir: join(home, ".gemini", "config", "plugins"),
    enabledPlugins,
    onChanged,
  };
}

export function splitRule(text: string): [string[], string, string] {
  const m = FRONTMATTER_RE.exec(text);
  if (!m) return [[], "", text];
  const lines = m[1].split("\n");
  let trigger = "";
  for (const line of lines) {
    const idx = line.indexOf(":");
    if (idx < 0) continue;
    if (line.slice(0, idx).trim() === "trigger") {
      trigger = line.slice(idx + 1).trim().replace(/^["']|["']$/g, "");
      break;
    }
  }
  return [lines, trigger, text.slice(m[0].length).replace(/^\n+/, "")];
}

function safeReal(p: string): string {
  try { return realpathSync(p); } catch { return normalize(p); }
}

function isFile(p: string): boolean {
  try { return statSync(p).isFile(); } catch { return false; }
}

function isDir(p: string): boolean {
  try { return statSync(p).isDirectory(); } catch { return false; }
}

function isUnderDir(p: string, root: string): boolean {
  const rp = safeReal(p);
  const rr = safeReal(root);
  return rp === rr || rp.startsWith(rr + sep);
}

function fmtTilde(p: string, cfg: InstructionPaths): string {
  if (!p) return "";
  const bases = [
    normalize(cfg.home),
    safeReal(cfg.home),
    normalize(dirname(cfg.agentixFile)),
    safeReal(dirname(cfg.agentixFile)),
  ];
  const pNorm = normalize(p);
  for (const base of bases) {
    if (pNorm === base) return "~";
    if (pNorm.startsWith(base + sep)) return "~/" + pNorm.slice(base.length + 1).split(sep).join("/");
  }
  return tildePath(pNorm);
}

export function rulePath(name: string, rulesDir: string): [string, string] {
  let clean = (name || "").trim();
  if (!clean.toLowerCase().endsWith(".md")) clean += ".md";
  if (!clean || clean === ".md" || clean.startsWith(".") || clean.includes("/") || clean.includes("\\") || clean.includes("\0") || clean.length > 120) {
    throw new Error("invalid rule name");
  }
  return [clean, join(rulesDir, clean)];
}

export function nestedRulePath(rel: string, rootDir: string, label: string): [string, string] {
  let clean = (rel || "").trim().replace(/\\/g, "/").replace(/^\/+/, "");
  if (!clean.toLowerCase().endsWith(".md")) clean += ".md";
  const parts = clean.split("/").filter(Boolean);
  if (!parts.length || parts.some((p) => p === "." || p === ".." || p.startsWith(".") || p.includes("\0")) || clean.length > 160 || parts[parts.length - 1] === ".md") {
    throw new Error(`invalid ${label} rule name`);
  }
  const norm = parts.join("/");
  return [norm, join(rootDir, ...parts)];
}

function deriveRuleMeta(
  realPath: string,
  engines: string[],
  cfg: InstructionPaths,
): [string, string, boolean, boolean, number | null] {
  const homeReal = safeReal(cfg.home);
  const canon = new Map<string, [string, string, boolean, boolean]>([
    [safeReal(cfg.agentixFile), ["agentix", "AGENTS.md", true, false]],
    [safeReal(cfg.principlesFile), ["principles", "PRINCIPLES.md", true, false]],
    [safeReal(cfg.geminiFile), ["gemini", ".gemini/AGENTS.md", true, false]],
    [safeReal(cfg.claudeFile), ["claude", "CLAUDE.md", true, false]],
    [safeReal(cfg.codexFile), ["codex", "CODEX.md", true, false]],
  ]);
  let key: string, title: string, editable: boolean, deletable: boolean;
  const hit = canon.get(realPath);
  if (hit) {
    [key, title, editable, deletable] = hit;
  } else if (isUnderDir(realPath, cfg.rulesDir)) {
    const rel = relative(safeReal(cfg.rulesDir), realPath).split(sep).join("/");
    [key, title, editable, deletable] = [`rule:${rel}`, basename(rel), true, true];
  } else if (isUnderDir(realPath, cfg.claudeRulesDir)) {
    const rel = relative(safeReal(cfg.claudeRulesDir), realPath).split(sep).join("/");
    [key, title, editable, deletable] = [`claude-rule:${rel}`, basename(rel), true, true];
  } else if (isUnderDir(realPath, cfg.codexRulesDir)) {
    const rel = relative(safeReal(cfg.codexRulesDir), realPath).split(sep).join("/");
    [key, title, editable, deletable] = [`codex-rule:${rel}`, basename(rel), true, true];
  } else if (isUnderDir(realPath, cfg.pluginsDir)) {
    const rel = relative(safeReal(cfg.pluginsDir), realPath).split(sep).join("/");
    [key, title, editable, deletable] = [`plugin-rule:${rel}`, basename(realPath), false, false];
  } else if (isUnderDir(realPath, homeReal)) {
    const rel = relative(homeReal, realPath).split(sep).join("/");
    [key, title, editable, deletable] = [`file:${rel}`, basename(rel), true, false];
  } else {
    key = `ext:${createHash("sha256").update(realPath).digest("hex").slice(0, 12)}`;
    [title, editable, deletable] = [basename(realPath), false, false];
  }
  const hasGemini = engines.includes("gemini") || key === "agentix" || key === "principles" || key === "gemini" || key.startsWith("rule:");
  return [key, title, editable, deletable, hasGemini ? INSTRUCTIONS_MAX : null];
}

function walkMdFiles(dir: string): string[] {
  const out: string[] = [];
  const visited = new Set<string>();
  const walk = (cur: string) => {
    const real = safeReal(cur);
    if (visited.has(real)) return;
    visited.add(real);
    let entries: string[];
    try { entries = readdirSync(cur).sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase())); } catch { return; }
    for (const name of entries) {
      if (name.startsWith(".")) continue;
      const full = join(cur, name);
      if (isDir(full)) walk(full);
      else if (name.toLowerCase().endsWith(".md")) out.push(full);
    }
  };
  if (isDir(dir)) walk(dir);
  return out;
}

export function scanGroundTruthRules(cfg: InstructionPaths): InternalRule[] {
  const byReal = new Map<string, { _abs: string; text: string; trigger: string; engines: Set<string>; mounts: string[] }>();
  const ensureEntry = (realPath: string) => {
    let rec = byReal.get(realPath);
    if (!rec) {
      let text = "";
      try { text = readFileSync(realPath, "utf8"); } catch { text = ""; }
      const [, trigger] = splitRule(text);
      rec = { _abs: realPath, text, trigger, engines: new Set(), mounts: [] };
      byReal.set(realPath, rec);
    }
    return rec;
  };
  const addMount = (mountPath: string, engine: string | null) => {
    if (!isFile(mountPath)) return;
    const real = safeReal(mountPath);
    if (isUnderDir(real, join(cfg.home, "personal-wiki")) || isUnderDir(real, join(cfg.state, "wiki-claude"))) return;
    const rec = ensureEntry(real);
    if (engine) rec.engines.add(engine);
    const tm = fmtTilde(mountPath, cfg);
    if (tm && !rec.mounts.includes(tm)) rec.mounts.push(tm);
  };

  if (isFile(cfg.agentixFile)) {
    addMount(cfg.agentixFile, null);
  } else {
    const rec = ensureEntry(safeReal(cfg.agentixFile));
    rec.engines.add("claude");
    rec.engines.add("gemini");
    rec.mounts.push(fmtTilde(cfg.agentixFile, cfg));
  }
  const homeClaude = join(dirname(cfg.agentixFile), "CLAUDE.md");
  if (isFile(homeClaude)) addMount(homeClaude, "claude");

  const hasCodexSetup = isFile(cfg.codexAgentsFile) || isFile(cfg.codexFile) || isDir(cfg.codexRulesDir);
  if (isFile(cfg.principlesFile)) addMount(cfg.principlesFile, hasCodexSetup ? "codex" : null);
  if (isFile(cfg.codexAgentsFile)) addMount(cfg.codexAgentsFile, "codex");

  for (const [file, eng] of [
    [cfg.codexFile, "codex"],
    [cfg.geminiFile, "gemini"],
    [cfg.claudeFile, "claude"],
  ] as const) {
    if (isFile(file)) {
      addMount(file, eng);
    } else {
      const rec = ensureEntry(safeReal(file));
      rec.engines.add(eng);
      rec.mounts.push(fmtTilde(file, cfg));
    }
  }

  try {
    for (const name of readdirSync(cfg.rulesDir).sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()))) {
      if (!name.startsWith(".") && name.toLowerCase().endsWith(".md")) addMount(join(cfg.rulesDir, name), "gemini");
    }
  } catch { /* ignore */ }

  for (const pname of [...cfg.enabledPlugins()].sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()))) {
    for (const f of walkMdFiles(join(cfg.pluginsDir, pname, "rules"))) addMount(f, "gemini");
  }
  for (const f of walkMdFiles(cfg.claudeRulesDir)) addMount(f, "claude");
  for (const f of walkMdFiles(cfg.codexRulesDir)) addMount(f, "codex");

  const agReal = safeReal(cfg.agentixFile);
  const agRec = byReal.get(agReal);
  if (agRec && !agRec.engines.size) {
    agRec.engines.add("claude");
    agRec.engines.add("gemini");
  }

  const out: InternalRule[] = [];
  for (const [realPath, rec] of byReal) {
    const engines = [...rec.engines].sort();
    const [key, title, editable, deletable, limit] = deriveRuleMeta(realPath, engines, cfg);
    out.push({
      _abs: realPath,
      target: key,
      key,
      title,
      path: fmtTilde(realPath, cfg),
      engines,
      mounts: [...new Set(rec.mounts)].sort(),
      max: limit,
      editable,
      deletable,
      bytes: Buffer.byteLength(rec.text, "utf8"),
      trigger: rec.trigger,
      text: rec.text,
    });
  }

  const counts = new Map<string, number>();
  for (const it of out) counts.set(it.title.toLowerCase(), (counts.get(it.title.toLowerCase()) || 0) + 1);
  for (const it of out) {
    if ((counts.get(it.title.toLowerCase()) || 0) > 1) {
      const shortRel = it.path.startsWith("~/") ? it.path.slice(2) : it.path;
      if (shortRel.includes("/")) it.title = shortRel;
    }
  }

  const rank = (it: InternalRule): [number, string, string] => {
    const k = it.key;
    if (k === "agentix") return [0, "", k];
    if (k === "principles") return [1, "", k];
    if (it.engines.length >= 2) return [2, it.title.toLowerCase(), k];
    if (k === "gemini") return [3, "", k];
    if (it.engines.length === 1 && it.engines[0] === "gemini") return [4, it.title.toLowerCase(), k];
    if (k === "claude") return [5, "", k];
    if (it.engines.length === 1 && it.engines[0] === "claude") return [6, it.title.toLowerCase(), k];
    if (k === "codex") return [7, "", k];
    if (it.engines.length === 1 && it.engines[0] === "codex") return [8, it.title.toLowerCase(), k];
    return [9, it.title.toLowerCase(), k];
  };
  out.sort((a, b) => {
    const ra = rank(a), rb = rank(b);
    return ra[0] - rb[0] || ra[1].localeCompare(rb[1]) || ra[2].localeCompare(rb[2]);
  });
  return out;
}

function publicRecord(it: InternalRule): InstructionRule {
  const { _abs: _, ...pub } = it;
  return pub;
}

export function instructionFile(target: string | null | undefined, cfg: InstructionPaths): string {
  const name = (target || "gemini").trim();
  const low = name.toLowerCase();
  if (low === "gemini") return cfg.geminiFile;
  if (low === "agentix") return cfg.agentixFile;
  if (low === "principles") return cfg.principlesFile;
  if (low === "claude") return cfg.claudeFile;
  if (low === "codex") return cfg.codexFile;
  if (name.startsWith("rule:")) return rulePath(name.slice("rule:".length), cfg.rulesDir)[1];
  if (name.startsWith("claude-rule:")) return nestedRulePath(name.slice("claude-rule:".length), cfg.claudeRulesDir, "claude")[1];
  if (name.startsWith("codex-rule:")) return nestedRulePath(name.slice("codex-rule:".length), cfg.codexRulesDir, "codex")[1];
  if (name.startsWith("file:") || name.startsWith("plugin-rule:")) {
    const hit = scanGroundTruthRules(cfg).find((it) => it.key === name);
    if (hit) return hit._abs;
  }
  throw new Error(`unknown instructions target: ${name}`);
}

export function getInstructionRecord(target: string, cfg: InstructionPaths): InstructionRule {
  const name = (target || "gemini").trim();
  const low = name.toLowerCase();
  const lookup = ["agentix", "principles", "gemini", "claude", "codex"].includes(low) ? low : name;
  const hit = scanGroundTruthRules(cfg).find((it) => it.key === lookup);
  if (hit) return publicRecord(hit);
  const path = instructionFile(lookup, cfg);
  let text = "";
  try { text = readFileSync(path, "utf8"); } catch { text = ""; }
  const engines =
    lookup === "claude" || lookup.startsWith("claude-rule:")
      ? ["claude"]
      : lookup === "codex" || lookup.startsWith("codex-rule:")
        ? ["codex"]
        : lookup === "gemini" || lookup.startsWith("rule:")
          ? ["gemini"]
          : ["claude", "codex", "gemini"];
  const [key, title, editable, deletable, limit] = deriveRuleMeta(safeReal(path), engines, cfg);
  const [, trigger] = splitRule(text);
  return {
    target: key,
    key,
    title,
    path: fmtTilde(path, cfg),
    engines,
    mounts: [fmtTilde(path, cfg)],
    max: limit,
    editable,
    deletable,
    bytes: Buffer.byteLength(text, "utf8"),
    trigger,
    text,
  };
}

export function getInstructions(cfg: InstructionPaths, target?: string | null): InstructionRule | { list: InstructionRule[] } {
  if (target) return getInstructionRecord(target, cfg);
  return { list: scanGroundTruthRules(cfg).map(publicRecord) };
}

export function createInstructionRule(body: Record<string, unknown>, cfg: InstructionPaths): { item: InstructionRule; list: InstructionRule[] } {
  const rawName = body.name;
  if (typeof rawName !== "string" || !rawName.trim()) throw new ValidationError("rule name is required");
  const [name, geminiPath] = rulePath(rawName, cfg.rulesDir);
  let engines: string[];
  if (body.engines === undefined || body.engines === null) {
    engines = ["claude", "codex", "gemini"];
  } else if (Array.isArray(body.engines)) {
    engines = [...new Set(body.engines.map((e) => String(e).trim().toLowerCase()).filter(Boolean))].sort();
  } else {
    throw new ValidationError("engines must be a list");
  }
  if (!engines.length || engines.some((e) => !["claude", "codex", "gemini"].includes(e))) {
    throw new ValidationError("engines must contain claude, codex and/or gemini");
  }
  const rawText = body.text;
  if (rawText !== undefined && rawText !== null && typeof rawText !== "string") throw new ValidationError("text must be a string");
  const stem = name.toLowerCase().endsWith(".md") ? name.slice(0, -3) : name;
  const pretty = stem.split(/[-_]+/).filter(Boolean).map((w) => w[0].toUpperCase() + w.slice(1)).join(" ") || stem;

  const lexists = (p: string) => { try { lstatSync(p); return true; } catch { return false; } };
  let key: string;
  if (engines.includes("gemini")) {
    if (lexists(geminiPath)) throw new ValidationError(`${name} already exists`);
    const claudeLink = join(cfg.claudeRulesDir, name);
    if (engines.includes("claude") && lexists(claudeLink)) throw new ValidationError(`${name} already exists in Claude rules`);
    const codexLink = join(cfg.codexRulesDir, name);
    if (engines.includes("codex") && lexists(codexLink)) throw new ValidationError(`${name} already exists in Codex rules`);
    let text = rawText === undefined || rawText === null ? `---\ntrigger: always_on\n---\n\n# ${pretty}\n\n` : rawText.replace(/\r\n/g, "\n");
    if (!FRONTMATTER_RE.test(text)) text = `---\ntrigger: always_on\n---\n\n${text}`;
    if (Buffer.byteLength(text, "utf8") > INSTRUCTIONS_MAX) throw new ValidationError(`instructions are longer than ${INSTRUCTIONS_MAX} bytes`);
    writeAtomic(geminiPath, text, 0o644);
    try { chmodSync(geminiPath, 0o644); } catch { /* ignore */ }
    if (engines.includes("claude")) { mkdirSync(cfg.claudeRulesDir, { recursive: true }); symlinkSync(safeReal(geminiPath), claudeLink); }
    if (engines.includes("codex")) { mkdirSync(cfg.codexRulesDir, { recursive: true }); symlinkSync(safeReal(geminiPath), codexLink); }
    key = `rule:${name}`;
  } else if (engines.includes("claude")) {
    const [, claudePath] = nestedRulePath(name, cfg.claudeRulesDir, "claude");
    if (lexists(claudePath)) throw new ValidationError(`${name} already exists`);
    const codexLink = join(cfg.codexRulesDir, name);
    if (engines.includes("codex") && lexists(codexLink)) throw new ValidationError(`${name} already exists in Codex rules`);
    const text = rawText === undefined || rawText === null ? `# ${pretty}\n\n` : rawText.replace(/\r\n/g, "\n");
    if (Buffer.byteLength(text, "utf8") > CLAUDE_INSTRUCTIONS_MAX) throw new ValidationError(`instructions are longer than ${CLAUDE_INSTRUCTIONS_MAX} bytes`);
    writeAtomic(claudePath, text, 0o644);
    try { chmodSync(claudePath, 0o644); } catch { /* ignore */ }
    if (engines.includes("codex")) { mkdirSync(cfg.codexRulesDir, { recursive: true }); symlinkSync(safeReal(claudePath), codexLink); }
    key = `claude-rule:${name}`;
  } else {
    const [, codexPath] = nestedRulePath(name, cfg.codexRulesDir, "codex");
    if (lexists(codexPath)) throw new ValidationError(`${name} already exists`);
    const text = rawText === undefined || rawText === null ? `# ${pretty}\n\n` : rawText.replace(/\r\n/g, "\n");
    if (Buffer.byteLength(text, "utf8") > CLAUDE_INSTRUCTIONS_MAX) throw new ValidationError(`instructions are longer than ${CLAUDE_INSTRUCTIONS_MAX} bytes`);
    writeAtomic(codexPath, text, 0o644);
    try { chmodSync(codexPath, 0o644); } catch { /* ignore */ }
    key = `codex-rule:${name}`;
  }

  cfg.onChanged?.();
  log("instruction rule created", key, engines);
  const list = scanGroundTruthRules(cfg).map(publicRecord);
  const item = list.find((it) => it.key === key) ?? getInstructionRecord(key, cfg);
  return { item, list };
}

export class RuleNotFoundError extends Error {}

export function deleteInstructionRule(target: string, cfg: InstructionPaths): { deleted: string; list: InstructionRule[] } {
  const key = (target || "").trim();
  const hit = scanGroundTruthRules(cfg).find((it) => it.key === key);
  if (!hit) throw new RuleNotFoundError(key);
  if (!hit.deletable) throw new Error(`cannot delete built-in or read-only rule: ${key}`);
  const real = hit._abs;

  const unlinkSymlinks = (root: string) => {
    if (!isDir(root)) return;
    const walk = (cur: string) => {
      let names: string[];
      try { names = readdirSync(cur); } catch { return; }
      for (const fname of names) {
        if (fname.startsWith(".")) continue;
        const p = join(cur, fname);
        try {
          const ls = lstatSync(p);
          if (ls.isSymbolicLink() && safeReal(p) === real) unlinkSync(p);
          else if (ls.isDirectory()) walk(p);
        } catch { /* ignore */ }
      }
    };
    walk(root);
  };
  for (const root of [cfg.claudeRulesDir, cfg.codexRulesDir, cfg.rulesDir]) unlinkSymlinks(root);

  if (existsSync(real) && isFile(real)) {
    const trash = join(cfg.state, "deleted-rules");
    mkdirSync(trash, { recursive: true });
    const d = new Date();
    const pad = (n: number) => String(n).padStart(2, "0");
    const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
    const dst = join(trash, `${stamp}-${basename(real)}`);
    try {
      renameSync(real, dst);
    } catch (e: unknown) {
      if ((e as NodeJS.ErrnoException)?.code !== "EXDEV") throw e;
      copyFileSync(real, dst);
      unlinkSync(real);
    }
  }

  cfg.onChanged?.();
  log("instruction rule deleted", key);
  return { deleted: key, list: scanGroundTruthRules(cfg).map(publicRecord) };
}

export function writeInstructions(
  body: Record<string, unknown>,
  cfg: InstructionPaths,
  target?: string | null,
): InstructionRule | { item: InstructionRule; list: InstructionRule[] } | { deleted: string; list: InstructionRule[] } {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new ValidationError("body must be a JSON object");
  if (body.action === "create" || body.create) return createInstructionRule(body, cfg);
  if (body.action === "delete") {
    const delTarget = target !== undefined && target !== null ? target : body.target;
    if (typeof delTarget !== "string" || !delTarget.trim()) throw new ValidationError("target is required");
    return deleteInstructionRule(delTarget, cfg);
  }
  const rawTarget = target !== undefined && target !== null ? target : body.target;
  if (rawTarget !== undefined && rawTarget !== null && typeof rawTarget !== "string") throw new ValidationError("target must be a string");
  const rawName = (rawTarget || "gemini").trim();
  const low = rawName.toLowerCase();
  const name = ["agentix", "principles", "gemini", "claude", "codex"].includes(low) ? low : rawName;
  const existing = scanGroundTruthRules(cfg).find((it) => it.key === name);
  if (existing && !existing.editable) throw new ValidationError(`this rule is read-only: ${name}`);
  const path = existing ? existing._abs : instructionFile(name, cfg);
  if (typeof body.text !== "string") throw new ValidationError("text must be a string");
  const text = body.text.replace(/\r\n/g, "\n");
  const hasGemini = Boolean(existing?.engines.includes("gemini")) || name === "agentix" || name === "principles" || name === "gemini" || name.startsWith("rule:");
  const limit = hasGemini ? INSTRUCTIONS_MAX : CLAUDE_INSTRUCTIONS_MAX;
  if (Buffer.byteLength(text, "utf8") > limit) throw new ValidationError(`instructions are longer than ${limit} bytes`);
  if (!text.trim()) {
    try { unlinkSync(path); } catch { /* ignore */ }
  } else {
    writeAtomic(path, text, 0o644);
    try { chmodSync(path, 0o644); } catch { /* ignore */ }
  }
  cfg.onChanged?.();
  log("instructions written", name, text.length);
  return getInstructionRecord(name, cfg);
}
