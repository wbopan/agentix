// Codex, through codex-acp (bundling @openai/codex). One engine process per account; an account is a CODEX_HOME. A
// gateway-token account gets a fresh ChatGPT token from the deployment's LLM gateway instead of signing in itself.

import { policies } from "../policies";
import { accessSync, constants, existsSync, mkdirSync, readdirSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { EngineSpec } from "../acp/engine";
import { readJson, readText, writeAtomic } from "../env/fsx";
import { boardMcpUrl, marketplace } from "../env/identity";
import { CONFIG, HOME, socketRoot, STATE } from "../env/paths";
import { background, hasWiki, RESIDENT, ResidentFiles, residentFiles } from "../home/wiki";
import { overlay } from "../overlay";
import { hostCommand } from "../sandbox/prefix";
import { Account, accountOrDefault, accountsFor, findAccount, loadDotenv, scrubEngineEnv } from "./accounts";
import { SpecOptions } from "./agy";
import { baseEnv, modelId, splitModel } from "./common";

export const CODEX_SHARED = join(HOME, ".codex");
export const CODEX_DEFAULT_MODEL = "gpt-6.3-astra@high";
export const CODEX_EFFORTS = ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"];
const EFFORT_LABELS: Record<string, string> = { low: "Low", medium: "Medium", high: "High", xhigh: "XHigh", max: "Max", ultra: "Ultra", persistent: "Persistent" };
const MODEL_EFFORTS: Record<string, string[]> = {
  "gpt-6.3-astra": ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"],
  "gpt-6.2-sol": ["low", "medium", "high", "xhigh", "max", "ultra"],
  "gpt-6.1-terra": ["low", "medium", "high", "xhigh", "max", "ultra"],
  "gpt-6-luna": ["low", "medium", "high", "xhigh", "max"],
};
export const CODEX_CURATED: [string, string, number][] = [
  ["gpt-6.3-astra", "GPT-6.3 Astra", 272_000], ["gpt-6.2-sol", "GPT-6.2 Sol", 500_000],
  ["gpt-6.1-terra", "GPT-6.1 Terra", 500_000], ["gpt-6-luna", "GPT-6 Luna", 272_000],
];
const WINDOWS: Record<string, number> = {
  "gpt-6.3-astra": 272_000, "gpt-6.2-sol": 500_000, "gpt-6.2-astra": 272_000, "gpt-6.1-sol": 500_000, "gpt-6.1-terra": 500_000,
  "gpt-6-astra": 272_000, "gpt-6-sol": 272_000, "gpt-6-luna": 272_000, "gpt-5.6-sol": 272_000, "gpt-5.6-terra": 272_000,
  "gpt-5.6-luna": 272_000, "gpt-5.5": 272_000,
};

const AUTH_ERROR = /(?:unauthorized\s*\(\s*401\s*\)|http\s*401\b|\b401\s+unauthorized\b|failed\s+to\s+refresh\s+token|token_expired|invalid_token|authentication\s+required|invalid\s+authentication)/i;
/** A Codex error that says the ChatGPT token expired or was revoked. */
export const isCodexAuthError = (text: unknown) => !!text && AUTH_ERROR.test(String(text));

export const codexAccounts = () => accountsFor("codex");
export const codexAccount = (id?: string | null): Account | null => accountOrDefault("codex", id);
export const codexFind = (id?: string | null) => findAccount("codex", id);
export const codexHomeOf = (acc: Account | null) => acc?.auth.dir || CODEX_SHARED;
export const codexSocket = (id?: string | null) => {
  const slot = codexAccount(id)?.slot ?? id ?? "codex";
  return join(socketRoot(), slot === "codex" ? "codex-acp.sock" : `codex-acp-${slot}.sock`);
};

const executable = (p: string) => { try { accessSync(p, constants.X_OK); return statSync(p).isFile(); } catch { return false; } };
const onPath = (name: string) => (process.env.PATH || "").split(":").map((d) => join(d, name)).find(executable) || "";

export function codexAcpBin(): string {
  const local = join(STATE, "codex-acp", "node_modules", ".bin", "codex-acp");
  return [local, onPath("codex-acp")].find((c) => c && executable(c)) || local;
}
/** The newest installed @openai/codex CLI, so codex-acp runs it instead of its older bundled copy. Never the PATH
 * guard shim. */
export function codexCliBin(): string {
  for (const c of [join(STATE, "codex-acp", "node_modules", ".bin", "codex"), join(HOME, ".local", "bin", "codex"), onPath("codex")]) {
    if (!c || !executable(c)) continue;
    const real = realpathSync(c);
    if (!real.includes("/shims/")) return real;
  }
  return "";
}

// Gateway tokens -----------------------------------------------------------------------------------------------------

const tokenSyncAt = new Map<string, number>();
const gatewayRefreshAt = new Map<string, number>();

function tokenExpiry(authPath: string): number {
  try {
    const tok = String(readJson<{ tokens?: { access_token?: string } }>(authPath, {})?.tokens?.access_token || "");
    const part = tok.split(".")[1];
    if (!part) return 0;
    return Number(JSON.parse(Buffer.from(part, "base64url").toString("utf8")).exp) || 0;
  } catch { return 0; }
}
const localAccessToken = (authPath: string) => String(readJson<{ tokens?: { access_token?: string } }>(authPath, {})?.tokens?.access_token || "").trim();
const llmKey = () => String(readJson<{ api_key?: string }>(join(STATE, "llm.json"), {})?.api_key || "").trim();
const gatewayUrl = (acc: Account) => acc.auth.gateway_url || overlay.codexGatewayUrl || "";

/** Makes sure a gateway-token account has a fresh auth.json (refresh_token ""). True when one is there. */
export async function syncGatewayToken(acc: Account | null, force = false): Promise<boolean> {
  if (!acc || acc.auth.kind !== "codex-gateway-token" || !acc.auth.dir) return false;
  const dir = acc.auth.dir, authPath = join(dir, "auth.json");
  const last = tokenSyncAt.get(dir);
  if (!force && last !== undefined && existsSync(authPath)) {
    if (tokenExpiry(authPath) - Date.now() / 1000 > 48 * 3600 && performance.now() - last < policies.codexRefreshHours * 3600_000) return true;
  }
  const key = llmKey(), url = gatewayUrl(acc);
  if (!key || !url) return false;
  let data: { access_token?: string; id_token?: string; account_id?: string } | null = null;
  try {
    const r = await fetch(url, { headers: { Authorization: `Bearer ${key}`, "User-Agent": "agentix-runner" }, signal: AbortSignal.timeout(20_000) });
    if (!r.ok) return existsSync(authPath);
    data = (await r.json()) as { access_token?: string; id_token?: string; account_id?: string };
  } catch { return existsSync(authPath); }
  const access = String(data?.access_token || "").trim();
  if (!access) return existsSync(authPath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const payload = {
    auth_mode: "chatgpt", OPENAI_API_KEY: null,
    tokens: { id_token: data.id_token || "", access_token: access, refresh_token: "", account_id: data.account_id || "" },
    last_refresh: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
  };
  writeAtomic(authPath, JSON.stringify(payload, null, 2) + "\n", 0o600);
  tokenSyncAt.set(dir, performance.now());
  return true;
}

/** After an HTTP 401: pull the gateway's token again, and if it still holds the revoked one, ask it to refresh (at
 * most every two minutes). True when auth.json now holds a different token. */
export async function recoverGatewayAuth(acc: Account | null, cooldownMs = policies.codexCooldownSeconds * 1000): Promise<boolean> {
  if (!acc || acc.auth.kind !== "codex-gateway-token" || !acc.auth.dir) return false;
  const authPath = join(acc.auth.dir, "auth.json");
  const before = localAccessToken(authPath);
  await syncGatewayToken(acc, true);
  const after = localAccessToken(authPath);
  if (after && after !== before) return true;
  const last = gatewayRefreshAt.get(acc.auth.dir);
  if (last !== undefined && performance.now() - last < cooldownMs) return false;
  gatewayRefreshAt.set(acc.auth.dir, performance.now());
  const key = llmKey(), url = gatewayUrl(acc);
  if (!key || !url) return false;
  const refresh = url.endsWith("/token") ? url.slice(0, -"/token".length) + "/refresh" : url.replace(/\/+$/, "") + "/refresh";
  try {
    const r = await fetch(refresh, { method: "POST", body: "", headers: { Authorization: `Bearer ${key}`, "User-Agent": "agentix-runner" }, signal: AbortSignal.timeout(25_000) });
    if (r.status !== 200) return false;
  } catch { return false; }
  await syncGatewayToken(acc, true);
  const final = localAccessToken(authPath);
  return !!final && final !== before;
}

function runtimeTz(): string {
  for (const line of readText(join(CONFIG, "runtime.env")).split("\n")) {
    const [k, ...v] = line.trim().split("=");
    if (v.length && k.trim() === "TZ") { const val = v.join("=").trim().replace(/^['"]+|['"]+$/g, ""); if (val) return val; }
  }
  return overlay.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

/** A Codex host's environment: never an OpenAI API key or base URL; per-session MCP servers may override the global
 * `agentix` entry (they carry the conversation's identity headers). */
export async function codexEnv(id?: string | null): Promise<NodeJS.ProcessEnv> {
  const acc = codexAccount(id);
  if (acc) await syncGatewayToken(acc);
  const env: NodeJS.ProcessEnv = { ...scrubEngineEnv(baseEnv()), ...loadDotenv() };
  for (const k of ["OPENAI_API_KEY", "OPENAI_BASE_URL", "CODEX_API_KEY", "CODEX_CONFIG", "CODEX_THREAD_ID", "CLAUDE_SECURESTORAGE_CONFIG_DIR", "CLAUDE_CODE_OAUTH_TOKEN"]) delete env[k];
  if (!env.TZ) env.TZ = runtimeTz();
  env.CODEX_HOME = codexHomeOf(acc);
  env.INITIAL_AGENT_MODE = policies.codexMode;
  env.DISABLE_MCP_CONFIG_FILTERING = String(!policies.codexFilterMcpConflicts);
  env.NO_BROWSER = "1";
  const cli = codexCliBin();
  if (cli) env.CODEX_PATH = cli;
  env.CODEX_CONFIG = JSON.stringify({
    forced_login_method: "chatgpt", cli_auth_credentials_store: "file", "tools.update_plan.enabled": true,
    project_doc_max_bytes: policies.codexProjectDocBytes,
    model_auto_compact_token_limit: policies.codexCompactTokens,
  });
  return env;
}

export function codexSpec(id: string | null | undefined, o: SpecOptions & { env: NodeJS.ProcessEnv }): EngineSpec {
  const slot = codexAccount(id)?.slot ?? "codex";
  const socketPath = codexSocket(slot);
  return {
    kind: "codex", cwd: HOME, account: slot, socketPath,
    spawnHost: () => {
      const env = (o.sandboxEnv ?? ((_k, e) => e))("codex", { ...o.env });
      return { argv: [...hostCommand(), HOME, socketPath, codexAcpBin()], env, cwd: HOME };
    },
  };
}

// Session parameters -------------------------------------------------------------------------------------------------

/** The board's MCP server for a Codex session, with the identity headers that tell the hub whose calls they are. */
export function codexMcpServers(sessionId?: string | null, nonce?: string | null): Record<string, unknown>[] {
  const url = boardMcpUrl([join(HOME, ".gemini", "config", "plugins", `${marketplace()}-agentix`, "mcp_config.json")]);
  if (!url) return [];
  const headers = sessionId ? [{ name: "X-Agentix-Session", value: String(sessionId) }] : nonce ? [{ name: "X-Agentix-Nonce", value: String(nonce) }] : [];
  return [{ type: "http", name: "agentix", url, headers }];
}

const stripFrontmatter = (t: string) => t.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, "").trim();

/** ~/PRINCIPLES.md, ~/.codex/CODEX.md, ~/.codex/rules/**.md and the resident Wiki as a systemPrompt append (each real
 * file once, frontmatter stripped). `resident`: the conversation's pinned Wiki copy. */
export function codexSystemPrompt(resident?: ResidentFiles | null, home = HOME) {
  const blocks: { type: "text"; text: string }[] = [];
  const seen = new Set<string>();
  const add = (path: string) => {
    let real: string;
    try { if (!statSync(path).isFile()) return; real = realpathSync(path); } catch { return; }
    if (seen.has(real)) return;
    seen.add(real);
    const text = stripFrontmatter(readText(path));
    if (text) blocks.push({ type: "text", text });
  };
  add(join(home, "PRINCIPLES.md"));
  add(join(home, ".codex", "CODEX.md"));
  const root = join(home, "personal-wiki");
  const wiki = hasWiki(home);
  const files = resident ?? (wiki ? residentFiles(home, "codex") : {});
  // The Wiki is also linked into the rule tree: reserve its real paths so it is never delivered twice.
  for (const name of [...(wiki ? RESIDENT : []), ...Object.keys(files)]) { try { seen.add(realpathSync(join(root, name))); } catch { /* absent */ } }
  const walk = (dir: string) => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    const byName = (a: { name: string }, b: { name: string }) => a.name.toLowerCase().localeCompare(b.name.toLowerCase());
    for (const f of entries.filter((e) => !e.isDirectory()).sort(byName)) {
      if (!f.name.startsWith(".") && f.name.toLowerCase().endsWith(".md")) add(join(dir, f.name));
    }
    for (const d of entries.filter((e) => e.isDirectory() && !e.name.startsWith(".")).sort(byName)) walk(join(dir, d.name));
  };
  walk(join(home, ".codex", "rules"));
  for (const [name, text] of Object.entries(files)) if (text) blocks.push({ type: "text", text: background(name, stripFrontmatter(text)) });
  return blocks.length ? { mode: "append", content: blocks } : null;
}

// Models ----------------------------------------------------------------------------------------------------------

export const codexModelWindow = (model?: string | null) => WINDOWS[splitModel(model)[0].toLowerCase()] ?? 272_000;
const effortsFor = (slug: string) => MODEL_EFFORTS[splitModel(slug)[0].toLowerCase()] ?? ["low", "medium", "high", "xhigh"];

/** Upstream per-model efforts from Codex's models_cache.json. */
export function codexCachedEfforts(codexHome?: string): Record<string, string[]> {
  const roots = codexHome ? [codexHome] : [...new Set([...codexAccounts().map((a) => a.auth.dir).filter(Boolean) as string[], CODEX_SHARED])];
  for (const root of roots) {
    const data = readJson<{ models?: Array<{ slug?: string; supported_reasoning_levels?: Array<{ effort?: string }> }> } | null>(join(root, "models_cache.json"), null);
    if (!data) continue;
    const out: Record<string, string[]> = {};
    for (const m of data.models || []) {
      const slug = String(m?.slug || "").trim().toLowerCase();
      const levels = [...new Set((m?.supported_reasoning_levels || []).map((l) => String(l?.effort || "").trim().toLowerCase()).filter(Boolean))];
      if (slug && levels.length) out[slug] = levels;
    }
    if (Object.keys(out).length) return out;
  }
  return {};
}

function orderedEfforts(slug: string, upstream?: string[]): string[] {
  if (upstream?.length) {
    const allowed = upstream.map((e) => String(e).trim().toLowerCase()).filter(Boolean);
    const ordered = CODEX_EFFORTS.filter((e) => allowed.includes(e));
    for (const e of allowed) if (!ordered.includes(e)) ordered.push(e);
    if (ordered.length) return ordered;
  }
  return effortsFor(slug);
}

/** The curated models × efforts in the picker's format ("GPT-6.3 Astra (High)"). */
export function codexCuratedModels(available?: string[] | null, perModel?: Record<string, string[]>): { id: string; name: string }[] {
  const avail = available ? new Set(available.map((s) => String(s).trim().toLowerCase())) : null;
  const eff = Object.fromEntries(Object.entries(perModel || {}).map(([k, v]) => [k.trim().toLowerCase(), v]));
  const list = (filter: boolean) => CODEX_CURATED.filter(([slug]) => !filter || !avail || avail.has(slug))
    .flatMap(([slug, display]) => orderedEfforts(slug, eff[slug]).map((e) => ({ id: modelId(slug, e), name: `${display} (${EFFORT_LABELS[e] ?? e[0].toUpperCase() + e.slice(1)})` })));
  const out = list(true);
  return out.length ? out : list(false);
}

interface AcpConfigOpt { id?: string; currentValue?: string; options?: Array<{ value?: string; name?: string }> }
const optsById = (configOptions: unknown): Record<string, AcpConfigOpt> =>
  Object.fromEntries(
    (Array.isArray(configOptions) ? configOptions : [])
      .filter((o): o is AcpConfigOpt => Boolean(o && typeof o === "object" && typeof (o as AcpConfigOpt).id === "string"))
      .map((o) => [o.id!, o]),
  );

/** codex-acp configOptions as the curated list and the current `model@effort`, offering only efforts Codex accepts. */
export function codexModels(configOptions?: unknown, codexHome?: string): [{ id: string; name: string }[], string] {
  const o = optsById(configOptions);
  const model = o.model || {}, eff = o.reasoning_effort || {};
  const avail = (model.options || []).map((m) => m?.value).filter((v): v is string => Boolean(v));
  const curModel = model.currentValue;
  let curEff = eff.currentValue || "";
  const perModel = codexCachedEfforts(codexHome);
  const live = [...new Set((eff.options || []).map((e) => String(e?.value ?? "").trim().toLowerCase()).filter(Boolean))];
  if (curModel && live.length) perModel[String(curModel).trim().toLowerCase()] = live;
  const listed = codexCuratedModels(avail.length ? avail : null, Object.keys(perModel).length ? perModel : undefined);
  if (!CODEX_EFFORTS.includes(curEff)) curEff = "high";
  return [listed, curModel ? modelId(curModel, curEff) : CODEX_DEFAULT_MODEL];
}

export function codexModelAfter(current: string, configOptions: unknown): string {
  const o = optsById(configOptions);
  const value = o.model?.currentValue;
  if (!value) return current;
  let eff = o.reasoning_effort?.currentValue || "";
  if (!CODEX_EFFORTS.includes(eff)) eff = splitModel(current)[1] || "high";
  return modelId(value, eff);
}

export function codexConfigOptions(model?: string | null) {
  const opts: { configId: string; value: string }[] = [{ configId: "mode", value: policies.codexMode }];
  const [name, effort] = splitModel(model || CODEX_DEFAULT_MODEL);
  if (name) {
    opts.push({ configId: "model", value: name });
    if (effort && CODEX_EFFORTS.includes(effort)) opts.push({ configId: "reasoning_effort", value: effort });
  }
  return opts;
}

