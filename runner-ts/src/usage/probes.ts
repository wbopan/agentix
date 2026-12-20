// Unified plan usage probes for Antigravity, Claude Code, and Codex (replaces three separate caches in Python).

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { type Account } from "../engines/accounts";
import { agyAccounts, agyBin, agyEnv } from "../engines/agy";
import { claudeAccounts, claudeEnv, claudeExecutable, claudeGateway, claudeKeychainService } from "../engines/claude";
import { CODEX_SHARED, codexAccounts, syncGatewayToken } from "../engines/codex";
import { parseCodexUsage } from "../engines/codex-rollout";
import { baseEnv } from "../engines/common";
import { readJson, writeJsonAtomic } from "../env/fsx";
import { log } from "../env/log";
import { expandHome, HOME, isMac, STATE } from "../env/paths";
import { r2State } from "../sync/state";

const execFileAsync = promisify(execFile);

const AGY_USAGE_CACHE = join(STATE, "agy-usage.json");
const CLAUDE_USAGE_CACHE = join(STATE, "claude-usage.json");
const AGY_USAGE_TTL = 180;
const AGY_USAGE_RETRY = 60;
const AGY_USAGE_WAIT_MS = 5500;
const CLAUDE_USAGE_TTL = 300;
const CLAUDE_USAGE_429_MIN = 300;
const CLAUDE_USAGE_429_MAX = 3600;
const CLAUDE_RENEW_COOLDOWN = 600;
const CLAUDE_RENEW_WAIT_MS = 5000;
const CODEX_USAGE_TTL = 300;

const WINDOW_TITLES: Record<string, string> = { weekly: "Week", "5h": "5 Hours" };
const CLAUDE_PLANS: Record<string, string> = {
  default_claude_max_20x: "Max 20x",
  default_claude_max_5x: "Max 5x",
};
const CLAUDE_RENEWING = "Claude usage unavailable while Claude Code renews its login";
const CLAUDE_RENEW_FAILED = "Claude Code login expired and could not be renewed: sign in again (claude auth login)";

export function isoTime(text: unknown): number | null {
  if (typeof text !== "string" || !text) return null;
  const ms = Date.parse(text);
  return Number.isFinite(ms) ? ms / 1000 : null;
}

// ---- Antigravity usage -----------------------------------------------------------------------------------------

interface AgyUsageBucket {
  id?: unknown;
  window?: unknown;
  remaining?: unknown;
  reset?: number | null;
  disabled?: boolean;
  [k: string]: unknown;
}

interface AgyUsageGroup {
  name?: unknown;
  models?: string;
  buckets?: AgyUsageBucket[];
  [k: string]: unknown;
}

interface AgyUsageCacheEntry {
  at: number;
  groups: AgyUsageGroup[] | null;
  email: string;
  plan: string | null;
  retry_at: number;
  error: string | null;
}

let agyCacheLoaded = false;
const agyCache = new Map<string, AgyUsageCacheEntry>();
const agyInflight = new Map<string, Promise<void>>();

function loadAgyCache(): void {
  if (agyCacheLoaded) return;
  agyCacheLoaded = true;
  const raw = readJson<Record<string, AgyUsageCacheEntry>>(AGY_USAGE_CACHE, {});
  for (const [k, v] of Object.entries(raw)) {
    if (v && typeof v === "object" && !agyCache.has(k)) agyCache.set(k, v);
  }
}

function saveAgyCache(): void {
  try {
    writeJsonAtomic(AGY_USAGE_CACHE, Object.fromEntries(agyCache.entries()), undefined, 0o600);
  } catch { /* ignore */ }
}

export function parseAgyUsage(rawText: string): { groups: AgyUsageGroup[]; note: string } {
  let doc: { status?: unknown; error?: unknown; command?: { data?: { groups?: unknown[]; description?: unknown } } };
  try { doc = JSON.parse(rawText) as typeof doc; } catch (e) { throw new Error(`invalid agy usage output: ${e}`); }
  if (!doc || typeof doc !== "object" || doc.status !== "SUCCESS") {
    throw new Error(String(doc?.error || "agy usage failed"));
  }
  const data = doc.command?.data ?? {};
  const groups: AgyUsageGroup[] = (Array.isArray(data.groups) ? data.groups : []).map((rawG) => {
    const g = (rawG && typeof rawG === "object" ? rawG : {}) as Record<string, unknown>;
    const buckets: AgyUsageBucket[] = (Array.isArray(g.buckets) ? g.buckets : []).map((rawB) => {
      const b = (rawB && typeof rawB === "object" ? rawB : {}) as Record<string, unknown>;
      const ts = isoTime(b.reset_time ?? b.resetTime);
      const reset = ts !== null && ts === Math.trunc(ts) ? Math.trunc(ts) : ts;
      const rem = b.remaining_fraction ?? b.remainingFraction ?? 0;
      const bucket: AgyUsageBucket = { id: b.id ?? b.bucketId, window: b.window, remaining: rem, reset };
      if (b.disabled) bucket.disabled = true;
      return bucket;
    });
    const desc = String(g.description || "");
    const models = desc.includes(":") ? desc.slice(desc.indexOf(":") + 1).trim() : desc.trim();
    return { name: g.name || g.displayName || "", models, buckets };
  });
  return { groups, note: String(data.description || "") };
}

export async function agyUsage(account?: string | null): Promise<{ groups: AgyUsageGroup[]; note: string }> {
  const { stdout } = await execFileAsync(agyBin(), ["usage", "--json"], {
    cwd: HOME,
    env: agyEnv(account, baseEnv()),
    timeout: 20_000,
    maxBuffer: 4 * 1024 * 1024,
  });
  return parseAgyUsage(stdout);
}

export async function agyStatus(account?: string | null): Promise<[string | null, string]> {
  try {
    const { stdout } = await execFileAsync(agyBin(), ["login", "--status"], {
      cwd: HOME,
      env: agyEnv(account, baseEnv()),
      timeout: 10_000,
    });
    const m = /Signed in as\s+([^\s()]+@[^\s()]+)/.exec(stdout || "");
    return [null, m ? m[1].trim() : ""];
  } catch {
    return [null, ""];
  }
}

export function antigravityAccountRow(
  groups: AgyUsageGroup[],
  opts: { plan?: string | null; name?: string; email?: string; accountId?: string; slot?: string } = {},
): Record<string, unknown> {
  const limits: Array<Record<string, unknown>> = [];
  let note = "";
  for (const g of groups) {
    const gname = String(g.name || "");
    const gemini = gname.toLowerCase().includes("gemini");
    const group = gemini ? "Gemini" : gname.replace(/ models/gi, "");
    for (const b of g.buckets || []) {
      const key = gemini && b.window === "weekly";
      const lim: Record<string, unknown> = {
        id: b.id || "",
        title: `${group}, ${WINDOW_TITLES[String(b.window || "")] ?? (b.window || "")}`,
        remaining: b.remaining || 0,
        reset: b.reset ?? null,
        key,
      };
      if (b.disabled) lim.disabled = true;
      limits.push(lim);
      if (key) {
        note = String(g.models || "")
          .split(",")
          .map((m) => m.trim())
          .filter((m) => m && !m.startsWith("Orchestrator"))
          .join(", ");
      }
    }
  }
  limits.sort((a, b) => Number(Boolean(b.key)) - Number(Boolean(a.key)));
  const email = opts.email || "";
  const out: Record<string, unknown> = {
    name: opts.name || "Antigravity",
    kind: "antigravity",
    email,
    plan: opts.plan ?? null,
    limits,
    note: [email, note].filter(Boolean).join(" · "),
  };
  if (opts.accountId) out.account_id = opts.accountId;
  if (opts.slot) out.slot = opts.slot;
  return out;
}

function startAgyRefresh(acc: Account): Promise<void> | null {
  loadAgyCache();
  const aid = acc.slot || acc.id;
  const email = acc.email || "";
  const nowSec = Date.now() / 1000;
  const cached = agyCache.get(aid) ?? agyCache.get(acc.id);
  if (cached?.groups && (!email || cached.email === "" || cached.email === email) && nowSec - cached.at < AGY_USAGE_TTL) {
    return null;
  }
  if (cached && nowSec < cached.retry_at) return null;
  const existing = agyInflight.get(aid);
  if (existing) return existing;

  const job = (async () => {
    try {
      const agy = await agyUsage(acc.id);
      const [plan, signedIn] = email ? [null, ""] : await agyStatus(acc.id);
      const prev = agyCache.get(aid) ?? agyCache.get(acc.id);
      agyCache.set(aid, {
        at: Date.now() / 1000,
        groups: agy.groups,
        email: email || signedIn || prev?.email || "",
        plan: plan || prev?.plan || null,
        retry_at: 0,
        error: null,
      });
      saveAgyCache();
    } catch (e) {
      const prev = agyCache.get(aid) ?? agyCache.get(acc.id);
      agyCache.set(aid, {
        at: prev?.at || 0,
        groups: prev?.groups || null,
        email: email || prev?.email || "",
        plan: prev?.plan || null,
        retry_at: Date.now() / 1000 + AGY_USAGE_RETRY,
        error: String(e instanceof Error ? e.message : e),
      });
      saveAgyCache();
    } finally {
      agyInflight.delete(aid);
    }
  })();
  agyInflight.set(aid, job);
  return job;
}

export function warmAgyUsage(): void {
  for (const acc of agyAccounts()) startAgyRefresh(acc);
}

function agyRowFromCache(acc: Account, cacheOnly = false): Record<string, unknown> {
  loadAgyCache();
  const key = acc.slot || acc.id;
  const cached = agyCache.get(key) ?? agyCache.get(acc.id);
  const inflight = agyInflight.has(key);
  if (cached?.groups) {
    const stale = Boolean(cached.error || inflight || Date.now() / 1000 - cached.at >= AGY_USAGE_TTL);
    const row = antigravityAccountRow(cached.groups, {
      plan: cached.plan,
      name: acc.ui_name || acc.label,
      email: acc.email || cached.email || "",
      accountId: acc.id,
      slot: acc.slot,
    });
    if (cached.at) row.updated = cached.at;
    if (stale) row.stale = true;
    return row;
  }
  const row: Record<string, unknown> = {
    name: acc.ui_name || acc.label,
    kind: "antigravity",
    email: acc.email || "",
    plan: null,
    limits: [],
    note: acc.email || "",
    error: `Antigravity quota unavailable: ${cached?.error || (cacheOnly ? "no cached quota" : "fetching quota")}`,
  };
  if (acc.id) row.account_id = acc.id;
  if (acc.slot) row.slot = acc.slot;
  return row;
}

// ---- Claude usage & OAuth renewal ------------------------------------------------------------------------------

interface ClaudeUsageCacheEntry {
  token_fp: string;
  at: number;
  data: Record<string, unknown> | null;
  retry_at: number;
  error: string | null;
  transient: boolean;
}

let claudeCacheLoaded = false;
const claudeCache = new Map<string, ClaudeUsageCacheEntry>();
const claudeInflight = new Map<string, Promise<Record<string, unknown>>>();
const claudeRenewState = new Map<string, { at: number; ok: boolean | null; promise: Promise<boolean> }>();

function loadClaudeCache(): void {
  if (claudeCacheLoaded) return;
  claudeCacheLoaded = true;
  const raw = readJson<Record<string, ClaudeUsageCacheEntry>>(CLAUDE_USAGE_CACHE, {});
  for (const [k, v] of Object.entries(raw)) {
    if (v && typeof v === "object" && !claudeCache.has(k)) claudeCache.set(k, v);
  }
}

function saveClaudeCache(): void {
  try {
    writeJsonAtomic(CLAUDE_USAGE_CACHE, Object.fromEntries(claudeCache.entries()), undefined, 0o600);
  } catch { /* ignore */ }
}

function retryAfterSeconds(header: string | null): number | null {
  if (!header) return null;
  const s = header.trim();
  const num = Number(s);
  if (Number.isFinite(num)) return Math.max(0, num);
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? Math.max(0, (ms - Date.now()) / 1000) : null;
}

export async function claudeCredentials(secureDir?: string | null): Promise<Record<string, unknown>> {
  let raw = "";
  if (isMac) {
    try {
      const svc = claudeKeychainService(secureDir);
      const { stdout } = await execFileAsync("security", ["find-generic-password", "-s", svc, "-w"], { timeout: 10_000 });
      raw = stdout.trim();
    } catch { raw = ""; }
  }
  if (!raw) {
    const credPath = secureDir ? join(expandHome(secureDir), ".credentials.json") : join(HOME, ".claude", ".credentials.json");
    try { raw = readFileSync(credPath, "utf8"); } catch { return {}; }
  }
  try { return JSON.parse(raw)?.claudeAiOauth ?? {}; } catch { return {}; }
}

export function claudeLimits(data: Record<string, unknown>): Array<Record<string, unknown>> {
  const limits: Array<Record<string, unknown>> = [];
  for (const rawL of Array.isArray(data.limits) ? data.limits : []) {
    if (!rawL || typeof rawL !== "object") continue;
    const l = rawL as { kind?: unknown; percent_precise?: unknown; percent?: unknown; scope?: { model?: { display_name?: string } }; group?: unknown; resets_at?: unknown };
    const kind = String(l.kind || "");
    const used = l.percent_precise ?? l.percent;
    if (used === undefined || used === null) continue;
    const model = l.scope?.model?.display_name;
    const isFive = l.group === "five_hour" || l.group === "session" || kind.startsWith("five_hour") || kind === "session";
    const window = isFive ? "5 Hours" : "Week";
    const title = model ? `${model}, ${window}` : window;
    const key = kind === "weekly_all" || (kind === "weekly_scoped" && String(model || "").toLowerCase() === "fable");
    limits.push({
      id: kind + (model ? `:${model}` : ""),
      title,
      remaining: Math.max(0.0, 1 - Number(used) / 100.0),
      reset: isoTime(l.resets_at),
      key,
    });
  }
  if (!limits.some((l) => l.title === "5 Hours")) {
    const five = data.five_hour && typeof data.five_hour === "object" ? (data.five_hour as { utilization?: unknown; resets_at?: unknown }) : null;
    if (five && five.utilization !== undefined && five.utilization !== null) {
      limits.push({
        id: "five_hour",
        title: "5 Hours",
        remaining: Math.max(0.0, 1 - Number(five.utilization) / 100.0),
        reset: isoTime(five.resets_at),
        key: false,
      });
    } else if ("five_hour" in data) {
      limits.push({ id: "five_hour", title: "5 Hours", remaining: 1.0, reset: null, key: false });
    }
  }
  limits.sort((a, b) => Number(Boolean(b.key)) - Number(Boolean(a.key)));
  return limits;
}

export function claudeLoginExpired(creds: Record<string, unknown>): boolean {
  const exp = Number(creds.expiresAt);
  return Number.isFinite(exp) && exp > 0 && exp / 1000 <= Date.now() / 1000;
}

async function claudeRenewLogin(acc: Account, staleAccess: string): Promise<boolean> {
  const env = { ...claudeEnv(acc.id), ENABLE_CLAUDEAI_MCP_SERVERS: "false" };
  let detail = "exit 0";
  try {
    await execFileAsync(
      claudeExecutable(),
      ["-p", "/usage", "--no-session-persistence", "--strict-mcp-config", "--output-format", "json"],
      { cwd: HOME, env, timeout: 90_000 },
    );
  } catch (e: unknown) {
    const err = e as { code?: unknown; message?: unknown };
    detail = err?.code !== undefined ? `exit ${err.code}` : String(err?.message || e);
  }
  const fresh = String((await claudeCredentials(acc.auth.dir)).accessToken || "");
  const ok = Boolean(fresh) && fresh !== staleAccess;
  log("claude login renewal", acc.id, ok ? "renewed" : "unchanged", detail);
  if (ok && r2State.enabled && acc.auth.dir) void r2State.saveFolder(acc.auth.dir).catch(e => log("oauth save failed", acc.id, e));
  return ok;
}

async function claudeRenew(acc: Account, staleAccess: string): Promise<boolean | null> {
  const nowSec = Date.now() / 1000;
  let st = claudeRenewState.get(acc.id);
  if (st && st.ok === null) {
    // in progress
  } else if (st && nowSec - st.at < CLAUDE_RENEW_COOLDOWN) {
    return st.ok;
  } else {
    const entry: { at: number; ok: boolean | null; promise: Promise<boolean> } = {
      at: nowSec,
      ok: null,
      promise: Promise.resolve(false),
    };
    entry.promise = claudeRenewLogin(acc, staleAccess).then((ok) => {
      entry.ok = ok;
      return ok;
    });
    claudeRenewState.set(acc.id, entry);
    st = entry;
  }
  await Promise.race([st.promise, new Promise((r) => setTimeout(r, CLAUDE_RENEW_WAIT_MS))]);
  return st.ok;
}

export async function claudeUsageFetch(
  acc: Account,
  creds: Record<string, unknown>,
  error: string | null = null,
): Promise<Record<string, unknown>> {
  const aid = acc.slot || acc.id;
  const access = String(creds.accessToken || "");
  const subType = String(creds.subscriptionType || "");
  const plan = CLAUDE_PLANS[String(creds.rateLimitTier || "")] || (subType ? subType[0].toUpperCase() + subType.slice(1) : null);
  const base: Record<string, unknown> = {
    name: acc.ui_name || acc.label || "Claude",
    kind: "claude",
    email: acc.email || "",
    plan,
    limits: [],
    note: acc.email || "",
  };
  if (acc.id) base.account_id = acc.id;
  if (acc.slot) base.slot = acc.slot;
  if (!access) return { ...base, error: "Claude Code is not signed in" };
  if (error) return { ...base, error };

  const fp = createHash("sha256").update(access).digest("hex").slice(0, 12);
  const snapshot = (data: Record<string, unknown>, updated: number, stale = false): Record<string, unknown> => {
    const out: Record<string, unknown> = {
      ...data,
      name: base.name,
      plan: base.plan || data.plan,
      note: base.note || data.note || "",
      updated,
    };
    if (base.account_id) out.account_id = base.account_id;
    if (base.slot) out.slot = base.slot;
    delete out.error;
    if (stale) out.stale = true;
    else delete out.stale;
    return out;
  };

  loadClaudeCache();
  const nowSec = Date.now() / 1000;
  let cached = claudeCache.get(aid) ?? claudeCache.get(acc.id);
  if (!cached || cached.token_fp !== fp) cached = undefined;
  const cachedLimits = cached?.data && typeof cached.data === "object" ? (cached.data as { limits?: unknown }).limits : null;
  const lastGood = cached?.data && Array.isArray(cachedLimits) && cachedLimits.length ? cached.data : null;
  const lastAt = lastGood && cached ? cached.at : 0;
  if (lastGood && nowSec - lastAt < CLAUDE_USAGE_TTL) return snapshot(lastGood, lastAt);
  if (cached && nowSec < cached.retry_at) {
    if (lastGood && cached.transient) return snapshot(lastGood, lastAt, true);
    return { ...base, error: cached.error || "Claude usage unavailable" };
  }

  const inflight = claudeInflight.get(aid);
  if (inflight) return inflight;

  let job!: Promise<Record<string, unknown>>;
  job = (async (): Promise<Record<string, unknown>> => {
    try {
      const res = await fetch("https://api.anthropic.com/api/oauth/usage", {
        headers: {
          Authorization: `Bearer ${access}`,
          "anthropic-beta": "oauth-2025-04-20",
          "User-Agent": "claude-code/agentix-runner",
        },
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) {
        const now2 = Date.now() / 1000;
        const err = `Claude usage answered ${res.status}`;
        let wait = 300;
        let transient = false;
        if (res.status === 429) {
          const ra = retryAfterSeconds(res.headers.get("retry-after"));
          wait = Math.max(CLAUDE_USAGE_429_MIN, Math.min(ra ?? CLAUDE_USAGE_429_MIN, CLAUDE_USAGE_429_MAX));
          transient = true;
        } else if (res.status === 403) {
          wait = CLAUDE_USAGE_429_MAX;
        } else if (res.status === 401) {
          wait = 60;
        } else if (res.status >= 500) {
          wait = 120;
          transient = true;
        }
        claudeCache.set(aid, { token_fp: fp, at: lastAt, data: lastGood, retry_at: now2 + wait, error: err, transient });
        saveClaudeCache();
        if (transient && lastGood) return snapshot(lastGood, lastAt, true);
        return { ...base, error: err };
      }
      const limits = claudeLimits((await res.json()) as Record<string, unknown>);
      const now2 = Date.now() / 1000;
      const data = { ...base, limits };
      claudeCache.set(aid, { token_fp: fp, at: now2, data, retry_at: 0, error: null, transient: false });
      saveClaudeCache();
      return snapshot(data, now2);
    } catch (e) {
      const now2 = Date.now() / 1000;
      const err = `Claude usage unreachable: ${e instanceof Error ? e.message : e}`;
      claudeCache.set(aid, { token_fp: fp, at: lastAt, data: lastGood, retry_at: now2 + 120, error: err, transient: true });
      saveClaudeCache();
      if (lastGood) return snapshot(lastGood, lastAt, true);
      return { ...base, error: err };
    } finally {
      if (claudeInflight.get(aid) === job) claudeInflight.delete(aid);
    }
  })();
  claudeInflight.set(aid, job);
  return job;
}

function claudeTokenFromAcc(acc: Account): string {
  const f = acc.auth.token_file;
  if (!f) return "";
  try { return readFileSync(expandHome(f), "utf8").trim(); } catch { return ""; }
}

export async function claudeAccountUsage(acc: Account): Promise<Record<string, unknown>> {
  const token = claudeTokenFromAcc(acc);
  if (token) return claudeUsageFetch(acc, { accessToken: token });
  let creds = await claudeCredentials(acc.auth.dir);
  let access = String(creds.accessToken || "");
  const renewable = Boolean(access && creds.refreshToken);
  if (renewable && claudeLoginExpired(creds)) {
    const renewed = await claudeRenew(acc, access);
    creds = await claudeCredentials(acc.auth.dir);
    if (claudeLoginExpired(creds)) {
      return claudeUsageFetch(acc, creds, renewed === null ? CLAUDE_RENEWING : CLAUDE_RENEW_FAILED);
    }
    access = String(creds.accessToken || "");
  }
  const out = await claudeUsageFetch(acc, creds);
  if (out.error === "Claude usage answered 401" && renewable) {
    const renewed = await claudeRenew(acc, access);
    const fresh = await claudeCredentials(acc.auth.dir);
    const nextAccess = String(fresh.accessToken || "");
    if (nextAccess && nextAccess !== access) return claudeUsageFetch(acc, fresh);
    return claudeUsageFetch(acc, fresh, renewed === null ? CLAUDE_RENEWING : CLAUDE_RENEW_FAILED);
  }
  return out;
}

// ---- Codex usage -----------------------------------------------------------------------------------------------

const codexCache = new Map<string, { at: number; backoffUntil: number; row: Record<string, unknown> }>();

export async function codexAccountUsage(acc: Account, timeoutMs = 15_000): Promise<Record<string, unknown>> {
  const aid = acc.id || acc.slot || "codex";
  const nowSec = Date.now() / 1000;
  const cached = codexCache.get(aid);
  if (cached) {
    if (cached.backoffUntil > nowSec) return { ...cached.row, stale: true };
    if (nowSec - cached.at < CODEX_USAGE_TTL && !cached.row.error) return { ...cached.row };
  }

  await syncGatewayToken(acc);
  const sdir = acc.auth.dir || CODEX_SHARED;
  const authPath = join(sdir, "auth.json");
  const baseRow: Record<string, unknown> = {
    name: acc.ui_name || acc.label || acc.slot || "Codex",
    kind: "codex",
    email: acc.email || "",
    account_id: aid,
    slot: acc.slot || "codex",
    plan: null,
    limits: [],
    note: acc.email || "",
  };
  const raw = readJson<{ tokens?: { access_token?: unknown; account_id?: unknown } } | null>(authPath, null);
  if (!raw) return { ...baseRow, error: "Codex is not signed in" };
  const tokens = raw.tokens && typeof raw.tokens === "object" ? raw.tokens : {};
  const access = String(tokens.access_token || "").trim();
  const chatgptAcct = String(tokens.account_id || "").trim();
  if (!access) return { ...baseRow, error: "Codex is not signed in" };

  const makeHeaders = (tok: string): Record<string, string> => {
    const h: Record<string, string> = {
      Authorization: `Bearer ${tok}`,
      "User-Agent": "codex_cli_rs/0.177.4 (Linux; x86_64) agentix-runner",
    };
    if (chatgptAcct) h["chatgpt-account-id"] = chatgptAcct;
    return h;
  };

  try {
    let res = await fetch("https://chatgpt.com/backend-api/wham/usage", {
      headers: makeHeaders(access),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status === 401 && acc.auth.kind === "codex-gateway-token") {
      if (await syncGatewayToken(acc, true)) {
        const refreshed = readJson<{ tokens?: { access_token?: unknown } } | null>(authPath, null);
        const tok2 = String(refreshed?.tokens?.access_token || "");
        res = await fetch("https://chatgpt.com/backend-api/wham/usage", {
          headers: makeHeaders(tok2),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } else {
        return { ...baseRow, error: "Codex usage HTTP 401" };
      }
    }
    if (!res.ok) {
      const row = { ...baseRow, error: `Codex usage HTTP ${res.status}` };
      if (res.status === 429 && cached?.row && !cached.row.error) {
        cached.backoffUntil = nowSec + 600;
        return { ...cached.row, stale: true };
      }
      codexCache.set(aid, { at: nowSec, backoffUntil: nowSec + (res.status === 429 ? 600 : 60), row });
      return row;
    }
    const data = (await res.json()) as Record<string, unknown>;
    const [plan, limits] = parseCodexUsage(data);
    const row = { ...baseRow, plan, limits, updated: Math.trunc(nowSec) };
    codexCache.set(aid, { at: nowSec, backoffUntil: 0, row });
    return row;
  } catch (e) {
    return { ...baseRow, error: `Codex quota unavailable: ${e instanceof Error ? e.message : e}` };
  }
}

// ---- Combined /v1/usage & OAuth keepalive ----------------------------------------------------------------------

export async function allUsage(cacheOnly = false): Promise<{ accounts: Array<Record<string, unknown>> }> {
  const agyAccs = agyAccounts();
  if (cacheOnly) {
    loadClaudeCache();
    const claude = claudeAccounts().filter(a => !claudeGateway(a)).map(a => {
      const entry = claudeCache.get(a.slot) ?? claudeCache.get(a.id);
      return { kind: "claude", name: a.ui_name || a.label, account_id: a.id, slot: a.slot, stale: true,
        plan: entry?.data?.plan ?? null, limits: entry?.data?.limits ?? [], updated: entry?.at };
    });
    const codex = codexAccounts().map(a => ({
      kind: "codex", name: a.ui_name || a.label, account_id: a.id, slot: a.slot, limits: [],
      ...codexCache.get(a.id || a.slot || "codex")?.row, stale: true,
    }));
    return { accounts: [...claude, ...agyAccs.map(a => ({ ...agyRowFromCache(a, true), stale: true })), ...codex] };
  }
  const agyJobs = agyAccs.map((a) => startAgyRefresh(a)).filter((p): p is Promise<void> => p !== null);
  const claudeRows = await Promise.all(claudeAccounts().filter((a) => !claudeGateway(a)).map((a) => claudeAccountUsage(a)));
  if (agyJobs.length) {
    await Promise.race([Promise.allSettled(agyJobs), new Promise((r) => setTimeout(r, AGY_USAGE_WAIT_MS))]);
  }
  const agyRows = agyAccs.map((a) => agyRowFromCache(a));
  const codexRows = await Promise.all(codexAccounts().map((a) => codexAccountUsage(a)));
  return { accounts: [...claudeRows, ...agyRows, ...codexRows] };
}

export function startOauthKeepalive(): () => void {
  const runOnce = async () => {
    try {
      for (const acc of claudeAccounts()) {
        if (acc.auth.token_file || claudeGateway(acc)) continue;
        const creds = await claudeCredentials(acc.auth.dir);
        const access = String(creds.accessToken || "");
        if (access && creds.refreshToken && claudeLoginExpired(creds)) await claudeRenew(acc, access);
      }
      if (r2State.enabled) {
        for (const acc of claudeAccounts()) {
          if (!claudeGateway(acc) && !acc.auth.token_file && acc.auth.dir && existsSync(acc.auth.dir) && statSync(acc.auth.dir).isDirectory()) {
            await r2State.saveFolder(acc.auth.dir).catch((e) => log("claude oauth save failed", acc.id, e));
          }
        }
      }
      for (const acc of codexAccounts()) {
        if (acc.auth.kind === "codex-gateway-token") await syncGatewayToken(acc);
      }
      if (r2State.enabled) {
        for (const acc of codexAccounts()) {
          if (acc.auth.kind === "codex-oauth-dir" && acc.auth.dir && existsSync(acc.auth.dir) && statSync(acc.auth.dir).isDirectory()) {
            await r2State.saveFolder(acc.auth.dir, ["auth.json"]).catch((e) => log("codex oauth save failed", acc.id, e));
          }
        }
      }
    } catch (e) {
      log("oauth keepalive failed", e);
    }
  };
  let interval: ReturnType<typeof setInterval> | null = null;
  const first = setTimeout(() => {
    void runOnce();
    interval = setInterval(() => void runOnce(), 6 * 3600 * 1000);
    interval.unref();
  }, 60_000);
  first.unref();
  return () => {
    clearTimeout(first);
    if (interval) clearInterval(interval);
  };
}
