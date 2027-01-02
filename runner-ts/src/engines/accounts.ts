// Every engine account on this machine, in one shape. Read from ~/.local/share/agentix/accounts.json, or from the
// older per-engine files (agy-accounts.json, claude-accounts.json, codex-accounts.json) on machines that still have
// only those; an engine with no account gets its plain login. Each account has an engine family, a slot (the engine id
// the board and the app use: antigravity, antigravity-2, claude-code, claude-kimi, codex ...) and how it signs in.

import { cliBinary } from "./discovery";
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { expandHome, HOME, STATE } from "../env/paths";
import { readJson } from "../env/fsx";

export type Family = "antigravity" | "claude-code" | "codex";
export interface Gateway { base_url: string; key_env?: string; model: string; context?: number }
export interface Auth {
  kind: string;
  /** agy: the HOME shim holding this account's Google login. */
  home?: string;
  /** claude: CLAUDE_SECURESTORAGE_CONFIG_DIR; codex: CODEX_HOME. */
  dir?: string;
  token_file?: string;
  gateway_url?: string;
  op_item?: string;
  base_url?: string; key_env?: string; model?: string; context?: number;
}
export interface Account {
  /** Canonical id: agy:alice, claude:default ... */
  id: string;
  engine: Family;
  /** The engine id the board and app use. */
  slot: string;
  label: string;
  ui_name: string;
  email: string;
  default: boolean;
  auth: Auth;
}

const PREFIX: Record<Family, string> = { antigravity: "agy", "claude-code": "claude", codex: "codex" };
const ALIASES: Record<string, Family> = { agy: "antigravity", antigravity: "antigravity", claude: "claude-code", "claude-code": "claude-code", codex: "codex", openai: "codex" };
export const GATEWAY_KIND = "anthropic-gateway";

export function normalizeEngine(engine: unknown): string | null {
  if (!engine) return null;
  const low = String(engine).trim().toLowerCase();
  if (low in ALIASES) return ALIASES[low];
  if (low.startsWith("antigravity-")) return "antigravity";
  if (low.startsWith("claude-code-") || low.startsWith("claude-")) return "claude-code";
  if (low.startsWith("codex-")) return "codex";
  return low;
}

// Variables of an engine session or account that must never leak into another process (the runner restarted from
// inside an agent's shell, a host started for another account).
const SCRUB_EXACT = new Set([
  "CLAUDECODE", "CLAUDE_AGENT_SDK_VERSION", "CLAUDE_EFFORT", "CLAUDE_PID", "CLAUDE_SECURESTORAGE_CONFIG_DIR",
  "CODEX_HOME", "CODEX_API_KEY", "CODEX_CONFIG", "CODEX_THREAD_ID", "MEMORY_SIDECAR", "AGENTIX_HEADLESS",
  "AGENTIX_SANDBOX", "AGENTIX_SANDBOX_RUN",
]);
export function scrubEngineEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) {
    if (SCRUB_EXACT.has(k) || k.startsWith("ANTIGRAVITY_") || k.startsWith("CLAUDE_CODE_")) continue;
    out[k] = v;
  }
  return out;
}

const slug = (t: unknown) => String(t ?? "").trim().toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");

function handle(entry: Record<string, unknown>, auth: Auth, slot: string): string {
  const email = String(entry.email ?? "").trim().toLowerCase();
  if (email.includes("@")) { const local = slug(email.split("@", 1)[0]); if (local) return local; }
  for (const key of ["home", "dir"] as const) {
    const val = (key === "home" ? auth.home : auth.dir) || entry[key];
    if (val) { const b = slug(basename(String(val).replace(/\/+$/, ""))); if (b) return b; }
  }
  return slug(slot) || "default";
}

function canonicalId(engine: Family, rawId: string, entry: Record<string, unknown>, auth: Auth, slot: string, used: Set<string>): string {
  let base: string;
  if (rawId && rawId.includes(":")) base = rawId.trim();
  else if (rawId && !rawId.startsWith(PREFIX[engine] + ":")) base = `${PREFIX[engine]}:${slug(rawId) || handle(entry, auth, slot)}`;
  else base = `${PREFIX[engine]}:${handle(entry, auth, slot)}`;
  let cand = base;
  for (let n = 2; used.has(cand); n++) cand = `${base}-${n}`;
  used.add(cand);
  return cand;
}

const expand = (p: unknown) => expandHome(String(p));

export function gatewayFields(raw: Record<string, unknown>): Auth {
  const out: Auth = { kind: GATEWAY_KIND };
  if (raw.base_url !== undefined && raw.base_url !== null && raw.base_url !== "") out.base_url = String(raw.base_url);
  if (raw.key_env !== undefined && raw.key_env !== null && raw.key_env !== "") out.key_env = String(raw.key_env);
  if (raw.model !== undefined && raw.model !== null && raw.model !== "") out.model = String(raw.model);
  if (raw.context !== undefined && raw.context !== null && raw.context !== "") out.context = Math.trunc(Number(raw.context));
  return out;
}

/** One entry of accounts.json or of an older per-engine file. */
export function normalizeEntry(raw: unknown, defaultEngine: string | null, used: Set<string>, firstForEngine: boolean): Account | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  let slot = String(r.slot ?? "").trim();
  const rawId = String(r.id ?? "").trim();
  const engine = normalizeEngine(String(r.engine || defaultEngine || slot || rawId)) as Family;
  if (!["antigravity", "claude-code", "codex"].includes(engine)) return null;
  // In the older files `id` is the slot (antigravity, antigravity-2, claude-code ...).
  if (!slot) slot = rawId && !rawId.includes(":") ? rawId : engine;
  const explicitId = rawId.includes(":") || r.slot ? rawId : "";
  const ra = (r.auth && typeof r.auth === "object" ? r.auth : {}) as Record<string, unknown>;
  let auth: Auth;
  if (engine === "antigravity") {
    auth = { kind: String(ra.kind || "agy-oauth-home") };
    const home = ra.home || r.home;
    if (home) auth.home = expand(home);
    if (ra.op_item || r.item) auth.op_item = String(ra.op_item || r.item);
  } else if (engine === "codex") {
    const dir = ra.dir || r.dir;
    const gurl = ra.gateway_url || r.gateway_url;
    auth = { kind: String(ra.kind || r.auth_kind || (gurl ? "codex-gateway-token" : "codex-oauth-dir")) };
    if (dir) auth.dir = expand(dir);
    if (gurl) auth.gateway_url = String(gurl);
  } else {
    const tokenFile = ra.token_file || r.token_file;
    const dir = ra.dir || r.dir;
    const gatewayRaw = ra.kind === GATEWAY_KIND ? ra : r.gateway;
    const gateway = gatewayRaw && typeof gatewayRaw === "object" ? (gatewayRaw as Record<string, unknown>) : null;
    if (gateway && gateway.base_url && gateway.model) auth = gatewayFields(gateway);
    else if (tokenFile) auth = { kind: String(ra.kind || "claude-token-file"), token_file: expand(tokenFile) };
    else if (dir) auth = { kind: String(ra.kind || "claude-oauth-dir"), dir: expand(dir) };
    else auth = { kind: String(ra.kind || "claude-keychain") };
    if (ra.op_item || r.item) auth.op_item = String(ra.op_item || r.item);
  }
  return {
    id: canonicalId(engine, explicitId, r, auth, slot, used),
    engine, slot,
    label: String(r.label || r.usage_name || r.name || slot),
    ui_name: String(r.ui_name || r.name || r.label || slot),
    email: String(r.email ?? "").trim(),
    default: "default" in r ? !!r.default : firstForEngine,
    auth,
  };
}

const DEFAULTS: Record<Family, Account> = {
  antigravity: { id: "agy:default", engine: "antigravity", slot: "antigravity", label: "Antigravity", ui_name: "Antigravity", email: "", default: true, auth: { kind: "agy-oauth-home" } },
  "claude-code": { id: "claude:default", engine: "claude-code", slot: "claude-code", label: "Claude", ui_name: "Claude Code", email: "", default: true, auth: { kind: "claude-keychain" } },
  codex: { id: "codex:default", engine: "codex", slot: "codex", label: "Codex", ui_name: "Codex", email: "", default: true, auth: { kind: "codex-oauth-dir" } },
};

export interface AccountFiles { state?: string; home?: string }

let cache: { key: string; accounts: Account[] } | null = null;
const sig = (p: string) => {
  try {
    // Most optional account files are absent. Avoid building an Error for each session in a board refresh.
    const s = statSync(p, { throwIfNoEntry: false });
    return s ? `${s.ino}:${s.mtimeMs}:${s.ctimeMs}:${s.size}` : "-";
  } catch { return "-"; }
};

const codexInstalled = !!cliBinary("codex");

export function accountsSignature(o: AccountFiles = {}): string {
  const state = o.state ?? STATE, home = o.home ?? HOME;
  return [
    state,
    home,
    sig(join(state, "accounts.json")),
    sig(join(state, "agy-accounts.json")),
    sig(join(state, "claude-accounts.json")),
    sig(join(state, "codex-accounts.json")),
    existsSync(join(home, ".codex", "auth.json")) || (home === HOME && codexInstalled),
  ].join("|");
}

/** Every account, the engines' plain logins added where an engine has none (login is verified separately). */
export function loadAccounts(o: AccountFiles = {}): Account[] {
  const state = o.state ?? STATE, home = o.home ?? HOME;
  const unified = join(state, "accounts.json");
  const legacy: [Family, string][] = [["antigravity", join(state, "agy-accounts.json")], ["claude-code", join(state, "claude-accounts.json")], ["codex", join(state, "codex-accounts.json")]];
  const codexPresent = existsSync(join(home, ".codex", "auth.json")) || (home === HOME && codexInstalled);
  const key = [state, home, sig(unified), ...legacy.map(([, p]) => sig(p)), codexPresent].join("|");
  if (cache?.key === key) return cache.accounts.map((a) => ({ ...a, auth: { ...a.auth } }));
  const used = new Set<string>();
  const out: Account[] = [];
  const parsed = readJson<unknown>(unified, null);
  const raw =
    parsed && typeof parsed === "object" && !Array.isArray(parsed) && Array.isArray((parsed as { accounts?: unknown }).accounts)
      ? (parsed as { accounts: unknown[] }).accounts
      : parsed;
  if (Array.isArray(raw) && raw.length) {
    const seen = new Set<string>();
    for (const entry of raw) {
      const eng = normalizeEngine(entry?.engine || entry?.slot || entry?.id);
      const norm = normalizeEntry(entry, null, used, !seen.has(String(eng)));
      if (norm) { seen.add(norm.engine); out.push(norm); }
    }
  } else {
    for (const [eng, path] of legacy) {
      const list = readJson<unknown>(path, null);
      if (!Array.isArray(list)) continue;
      let first = true;
      for (const entry of list) {
        const norm = normalizeEntry(entry, eng, used, first);
        if (norm) { first = false; out.push(norm); }
      }
    }
  }
  const present = new Set(out.map((a) => a.engine));
  if (!present.has("antigravity")) out.push(structuredClone(DEFAULTS.antigravity));
  if (!present.has("claude-code")) out.push(structuredClone(DEFAULTS["claude-code"]));
  if (!present.has("codex") && codexPresent) out.push(structuredClone(DEFAULTS.codex));
  for (const eng of ["antigravity", "claude-code", "codex"] as Family[]) {
    const list = out.filter((a) => a.engine === eng);
    if (list.length && !list.some((a) => a.default)) list[0].default = true;
  }
  cache = { key, accounts: out.map((a) => ({ ...a, auth: { ...a.auth } })) };
  return out;
}

/** One engine family's accounts, the default first. */
export function accountsFor(engine: string, o: AccountFiles = {}): Account[] {
  const eng = normalizeEngine(engine);
  const items = loadAccounts(o).filter((a) => a.engine === eng);
  return [...items.filter((a) => a.default), ...items.filter((a) => !a.default)];
}

/** An account by slot or canonical id; the family's bare name (or nothing) is its default. Null when unknown. */
export function findAccount(family: Family, ref?: string | null, o: AccountFiles = {}): Account | null {
  const list = accountsFor(family, o);
  if (!list.length) return null;
  const bare = { antigravity: ["antigravity", "agy"], "claude-code": ["claude", "claude-code"], codex: ["codex"] }[family];
  if (!ref || bare.includes(ref)) return list[0];
  const low = ref.trim().toLowerCase();
  return list.find((a) => a.slot === ref || a.id.toLowerCase() === low) ?? null;
}

/** Like findAccount, falling back to the family's default for an unknown id. */
export function accountOrDefault(family: Family, ref?: string | null, o: AccountFiles = {}): Account | null {
  return findAccount(family, ref, o) ?? accountsFor(family, o)[0] ?? null;
}

export class AccountError extends Error {}

const choices = (items: Account[]) => items.map((a) => `${a.id} (${a.slot}, ${a.email || "no-email"})`).join(", ");

/** Strict lookup for the account CLI: id, slot, email, handle, then label; never falls back silently. */
export function resolveAccount(ref: string | null | undefined, engine?: string | null, opts: { allowDefault?: boolean; accounts?: Account[] } = {}): Account {
  const all = opts.accounts ?? loadAccounts();
  const eng = engine ? normalizeEngine(engine) : null;
  const pool = eng ? all.filter((a) => a.engine === eng) : all;
  const text = String(ref ?? "").trim();
  if (!text) {
    if (!opts.allowDefault) throw new AccountError(`Account not specified (silent default disabled). Available accounts: ${choices(pool)}`);
    if (!eng) throw new AccountError(`Engine and account not specified. Available accounts: ${choices(pool)}`);
    const d = pool.find((a) => a.default) ?? pool[0];
    if (!d) throw new AccountError(`No accounts configured for engine ${eng}`);
    return d;
  }
  const low = text.toLowerCase();
  const tiers: [string, (a: Account) => boolean, boolean][] = [
    ["id", (a) => a.id.toLowerCase() === low, false],
    ["slot", (a) => a.slot.toLowerCase() === low, false],
    ["Email", (a) => !!a.email && a.email.toLowerCase() === low, true],
    ["Handle", (a) => a.id.includes(":") && a.id.split(":", 2)[1].toLowerCase() === low, true],
    ["Name", (a) => a.label.toLowerCase() === low || a.ui_name.toLowerCase() === low, true],
  ];
  for (const [name, match, strict] of tiers) {
    const hits = pool.filter(match);
    if (hits.length === 1) return hits[0];
    if (hits.length > 1 && strict) throw new AccountError(`${name} '${text}' matches multiple accounts: ${choices(hits)}`);
  }
  throw new AccountError(`Unknown account '${text}'. Available accounts on this machine: ${choices(pool)}`);
}

/** ~/.env as key -> value (written by a deployment's bootstrap), read again for every new engine host. */
export function loadDotenv(home = HOME): Record<string, string> {
  const out: Record<string, string> = {};
  let text = "";
  try { text = readFileSync(join(home, ".env"), "utf8"); } catch { return out; }
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || !line.includes("=")) continue;
    let [k, ...rest] = line.split("=");
    let v = rest.join("=").trim();
    k = k.trim();
    if (k.startsWith("export ")) k = k.slice(7).trim();
    if (!k) continue;
    if (v) v = shellWord(v);
    out[k] = v;
  }
  return out;
}

/** The first word of a shell-quoted value, as Python's shlex.split(v)[0]. */
function shellWord(v: string): string {
  let out = "", i = 0, quote: string | null = null, started = false;
  for (; i < v.length; i++) {
    const c = v[i];
    if (quote) {
      if (c === quote) { quote = null; continue; }
      if (c === "\\" && quote === '"' && i + 1 < v.length && '"\\$`'.includes(v[i + 1])) { out += v[++i]; continue; }
      out += c;
    } else if (c === "'" || c === '"') { quote = c; started = true; }
    else if (/\s/.test(c)) { if (started) break; }
    else if (c === "#" && !started) break;
    else if (c === "\\" && i + 1 < v.length) { out += v[++i]; started = true; }
    else { out += c; started = true; }
  }
  if (quote) return v.replace(/^['"]+|['"]+$/g, "");
  return out;
}
