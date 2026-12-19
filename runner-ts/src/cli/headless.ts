// Account-bound quota checking and isolated headless execution for Antigravity, Claude Code, and Codex.
// Port of runner/headless.py.

import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  AccountError,
  loadAccounts,
  loadDotenv,
  normalizeEngine,
  resolveAccount,
  scrubEngineEnv,
  type Account,
} from "../engines/accounts";
import { codexCliBin, syncGatewayToken } from "../engines/codex";
import { parseCodexUsage } from "../engines/codex-rollout";
import { HOME, realHome } from "../env/paths";
import { isoTime } from "../usage/probes";

export const QUOTA_EXIT_CODE = 75;
export const DEFAULT_RUNNER_URL = (process.env.AGENTIX_RUNNER_URL || "http://127.0.0.1:41120").replace(/\/+$/, "");
export const DEFAULT_TIMEOUT = 300;

const CLAUDE_PLANS: Record<string, string> = {
  default_claude_max_20x: "Max 20x",
  default_claude_max_5x: "Max 5x",
};

export class HeadlessError extends Error {}
export class QuotaGuardError extends HeadlessError {}

function loadEnvFile(path: string): Record<string, string> {
  const out: Record<string, string> = {};
  let raw: string;
  try { raw = readFileSync(path, "utf8"); } catch { return out; }
  for (const lineRaw of raw.split("\n")) {
    const line = lineRaw.trim();
    if (!line || line.startsWith("#") || !line.includes("=")) continue;
    const eq = line.indexOf("=");
    let k = line.slice(0, eq).trim();
    if (k.startsWith("export ")) k = k.slice(7).trim();
    if (!k) continue;
    let v = line.slice(eq + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1);
    }
    out[k] = v;
  }
  return out;
}

export function baseCleanEnv(rh = realHome(), includeDotenv = true): NodeJS.ProcessEnv {
  const env = scrubEngineEnv(process.env);
  if (includeDotenv) {
    for (const [k, v] of Object.entries(loadDotenv(rh))) {
      if (!(k in env)) env[k] = v;
    }
  }
  Object.assign(env, loadEnvFile(join(rh, ".config", "agentix", "runtime.env")));
  env.MEMORY_SIDECAR = "1";
  env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = "1";
  env.AGENTIX_HEADLESS = "1";
  return env;
}

function isoFromEpoch(ts: unknown): string | null {
  if (ts == null) return null;
  const n = Number(ts);
  if (!Number.isFinite(n)) return null;
  return new Date(n * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
}

export function extractPctSummary(
  engine: string,
  limits: Array<Record<string, unknown>>,
): [number | null, number | null, string | null, string | null] {
  let weeklyPct: number | null = null;
  let weeklyReset: string | null = null;
  let fivePct: number | null = null;
  let fiveReset: string | null = null;

  for (const lim of limits || []) {
    if (lim.disabled) continue;
    const lid = String(lim.id || "").toLowerCase();
    const title = String(lim.title || "").toLowerCase();
    const rem = lim.remaining;
    const pct = rem != null ? Math.round(Number(rem) * 10000) / 100 : null;
    const resetRaw = lim.reset;
    const resetIso = typeof resetRaw === "number" ? isoFromEpoch(resetRaw) : (resetRaw ? String(resetRaw) : null);

    if (engine === "antigravity") {
      const isGemini = lid.includes("gemini") || title.includes("gemini") || Boolean(lim.key);
      if (isGemini && (lid.includes("weekly") || title.includes("week"))) {
        weeklyPct = pct;
        weeklyReset = resetIso;
      } else if (isGemini && (lid.includes("5h") || title.includes("5 hour"))) {
        fivePct = pct;
        fiveReset = resetIso;
      }
    } else {
      if (lid === "weekly_all" || (title === "week" && lim.key)) {
        weeklyPct = pct;
        weeklyReset = resetIso;
      } else if (lid === "five_hour" || title === "5 hours") {
        fivePct = pct;
        fiveReset = resetIso;
      }
    }
  }
  return [weeklyPct, fivePct, weeklyReset, fiveReset];
}

function matchRunnerUsageRow(acc: Account, rows: Array<Record<string, unknown>>): Record<string, unknown> | null {
  const wantId = acc.id.toLowerCase();
  const wantSlot = acc.slot.toLowerCase();
  const wantKind = acc.engine === "antigravity" ? "antigravity" : acc.engine === "codex" ? "codex" : "claude";
  const wantEmail = (acc.email || "").trim().toLowerCase();

  for (const row of rows) if (String(row.account_id || "").trim().toLowerCase() === wantId) return row;
  for (const row of rows) if (String(row.slot || "").trim().toLowerCase() === wantSlot) return row;
  if (wantEmail) {
    for (const row of rows) {
      if (
        String(row.kind || "").trim().toLowerCase() === wantKind &&
        String(row.email || "").trim().toLowerCase() === wantEmail
      ) {
        return row;
      }
    }
  }
  return null;
}

async function fetchRunnerUsage(runnerUrl?: string, timeoutMs = 8000): Promise<Array<Record<string, unknown>> | null> {
  const base = (runnerUrl || DEFAULT_RUNNER_URL).replace(/\/+$/, "");
  const res = await fetch(`${base}/v1/usage`, {
    headers: { "User-Agent": "agentix-acct" },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) return null;
  const data = (await res.json()) as { accounts?: unknown };
  return Array.isArray(data?.accounts) ? (data.accounts as Array<Record<string, unknown>>) : null;
}

export function buildTempAgyHome(
  acc: Account,
  tmpDir: string,
  opts: { mcpConfig?: string | null; realHome?: string; includeDotfiles?: boolean } = {},
): string {
  const rh = opts.realHome || realHome();
  const srcHome = acc.auth.home || rh;
  chmodSync(tmpDir, 0o700);
  const cliDir = join(tmpDir, ".gemini", "antigravity-cli");
  const cfgDir = join(tmpDir, ".gemini", "config");
  const antigravityCfg = join(tmpDir, ".config", "antigravity");
  for (const d of [
    cliDir,
    cfgDir,
    antigravityCfg,
    join(cliDir, "conversations"),
    join(cliDir, "brain"),
    join(cliDir, "cache"),
    join(cliDir, "log"),
  ]) {
    mkdirSync(d, { recursive: true, mode: 0o700 });
  }
  const srcToken = join(srcHome, ".gemini", "antigravity-cli", "antigravity-oauth-token");
  if (!existsSync(srcToken) || statSync(srcToken).size === 0) {
    throw new HeadlessError(`Antigravity account ${acc.id} (${acc.email || acc.slot}) is missing login credentials: ${srcToken}`);
  }
  const dstToken = join(cliDir, "antigravity-oauth-token");
  copyFileSync(srcToken, dstToken);
  chmodSync(dstToken, 0o600);

  const srcScope = join(srcHome, ".config", "antigravity", "credential-user-scope");
  if (existsSync(srcScope)) {
    const dstScope = join(antigravityCfg, "credential-user-scope");
    copyFileSync(srcScope, dstScope);
    chmodSync(dstScope, 0o600);
  }
  const srcBuiltin = join(rh, ".gemini", "antigravity-cli", "builtin");
  if (existsSync(srcBuiltin)) {
    try { symlinkSync(srcBuiltin, join(cliDir, "builtin")); } catch { /* ignore */ }
  }
  if (opts.mcpConfig) {
    const dstMcp = join(cfgDir, "mcp_config.json");
    if (existsSync(opts.mcpConfig)) copyFileSync(opts.mcpConfig, dstMcp);
    else writeFileSync(dstMcp, String(opts.mcpConfig), "utf8");
  }
  if (opts.includeDotfiles) {
    for (const rel of [".gitconfig", ".config/gh"]) {
      const src = join(rh, rel);
      if (existsSync(src)) {
        const dst = join(tmpDir, rel);
        mkdirSync(dirname(dst), { recursive: true });
        try { lstatSync(dst); } catch { symlinkSync(src, dst); }
      }
    }
  }
  return tmpDir;
}

export async function buildTempCodexHome(
  acc: Account,
  tmpDir: string,
  opts: { mcpConfig?: string | null; withSkills?: boolean; realHome?: string } = {},
): Promise<string> {
  const rh = opts.realHome || realHome();
  chmodSync(tmpDir, 0o700);
  if (acc.auth.kind === "codex-gateway-token") {
    try { await syncGatewayToken(acc, false); } catch { /* ignore */ }
  }
  const sdir = acc.auth.dir;
  const srcAuth = sdir ? join(sdir, "auth.json") : join(rh, ".codex", "auth.json");
  if (!existsSync(srcAuth) || statSync(srcAuth).size === 0) {
    throw new HeadlessError(`Codex account ${acc.id} (${acc.email || acc.slot}) is missing login credentials: ${srcAuth}`);
  }
  const dstAuth = join(tmpDir, "auth.json");
  copyFileSync(srcAuth, dstAuth);
  chmodSync(dstAuth, 0o600);

  const lines = ['forced_login_method = "chatgpt"', 'cli_auth_credentials_store = "file"', "", "[features]", "memories = false", ""];
  if (opts.mcpConfig) {
    let rawMcp: unknown;
    try {
      rawMcp = JSON.parse(existsSync(opts.mcpConfig) ? readFileSync(opts.mcpConfig, "utf8") : String(opts.mcpConfig));
    } catch (e: unknown) {
      throw new HeadlessError(`Failed to parse Codex headless --mcp-config: ${e instanceof Error ? e.message : String(e)}`);
    }
    const serversObj =
      rawMcp && typeof rawMcp === "object" && (rawMcp as { mcpServers?: unknown }).mcpServers && typeof (rawMcp as { mcpServers?: unknown }).mcpServers === "object"
        ? ((rawMcp as { mcpServers: Record<string, unknown> }).mcpServers)
        : {};
    for (const [name, rawCfg] of Object.entries(serversObj)) {
      if (!rawCfg || typeof rawCfg !== "object") continue;
      const cfg = rawCfg as { url?: unknown; command?: unknown; args?: unknown };
      if (cfg.url) {
        lines.push(`[mcp_servers.${JSON.stringify(name)}]`);
        lines.push(`url = ${JSON.stringify(String(cfg.url))}`);
        lines.push("enabled = true", "");
      } else if (cfg.command) {
        lines.push(`[mcp_servers.${JSON.stringify(name)}]`);
        lines.push(`command = ${JSON.stringify(String(cfg.command))}`);
        if (Array.isArray(cfg.args)) {
          lines.push(`args = [${cfg.args.map((a: unknown) => JSON.stringify(String(a))).join(", ")}]`);
        }
        lines.push("enabled = true", "");
      }
    }
  }
  const cfgPath = join(tmpDir, "config.toml");
  writeFileSync(cfgPath, lines.join("\n"), "utf8");
  chmodSync(cfgPath, 0o600);
  if (opts.withSkills) {
    for (const cand of [
      join(rh, ".local", "share", "agentix", "codex-shared", "skills"),
      join(rh, ".codex", "skills"),
    ]) {
      if (existsSync(cand)) {
        try { symlinkSync(cand, join(tmpDir, "skills")); } catch { /* ignore */ }
        break;
      }
    }
  }
  return tmpDir;
}

export interface QuotaRow {
  id: string;
  engine: string;
  slot: string;
  label: string;
  email: string;
  plan: string | null;
  source: string;
  stale: boolean;
  weekly_remaining_pct: number | null;
  five_hour_remaining_pct: number | null;
  weekly_reset_at: string | null;
  five_hour_reset_at: string | null;
  limits: Array<Record<string, unknown>>;
  error: string | null;
}

async function liveAgyQuota(acc: Account, rh = realHome(), agyBin?: string, timeoutMs = 30_000): Promise<QuotaRow> {
  const binary = agyBin || join(rh, ".local", "bin", "agy");
  const tmp = mkdtempSync(join(tmpdir(), "agentix-quota-"));
  try {
    buildTempAgyHome(acc, tmp, { realHome: rh });
    const env = baseCleanEnv(rh, false);
    env.HOME = tmp;
    const r = spawnSync(binary, ["usage", "--json"], { env, encoding: "utf8", timeout: timeoutMs });
    if (r.status !== 0) {
      throw new HeadlessError(`agy usage failed (${r.status}): ${(r.stderr || r.stdout || "").trim().slice(-240)}`);
    }
    const payload = JSON.parse(r.stdout);
    const groups = payload?.command?.data?.groups || [];
    const limits: Array<Record<string, unknown>> = [];
    for (const g of groups) {
      const gname = String(g.name || "");
      const gemini = gname.toLowerCase().includes("gemini");
      const short = gemini ? "Gemini" : gname.replace(" models", "").replace(" Models", "");
      for (const b of g.buckets || []) {
        const win = String(b.window || "");
        const wlabel = win === "weekly" ? "Week" : win === "5h" ? "5 Hours" : win;
        const disabled = Boolean(b.disabled);
        limits.push({
          id: b.id || "",
          title: `${short}, ${wlabel}`,
          remaining: disabled ? null : (b.remaining_fraction ?? 0),
          reset: isoTime(b.reset_time),
          key: gemini && win === "weekly",
          disabled,
        });
      }
    }
    const [w, f, wr, fr] = extractPctSummary("antigravity", limits);
    return {
      id: acc.id,
      engine: acc.engine,
      slot: acc.slot,
      label: acc.label,
      email: acc.email || "",
      plan: null,
      source: "live",
      stale: false,
      weekly_remaining_pct: w,
      five_hour_remaining_pct: f,
      weekly_reset_at: wr,
      five_hour_reset_at: fr,
      limits,
      error: null,
    };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

async function liveClaudeQuota(acc: Account, rh = realHome(), timeoutMs = 15_000): Promise<QuotaRow> {
  let access = "";
  let plan: string | null = null;
  if (acc.auth.token_file) {
    try { access = readFileSync(acc.auth.token_file, "utf8").trim(); } catch { access = ""; }
  } else {
    const credPath = acc.auth.dir ? join(acc.auth.dir, ".credentials.json") : join(rh, ".claude", ".credentials.json");
    try {
      const raw = JSON.parse(readFileSync(credPath, "utf8"))?.claudeAiOauth || {};
      access = String(raw.accessToken || "");
      const tier = String(raw.rateLimitTier || "");
      const sub = String(raw.subscriptionType || "");
      plan = CLAUDE_PLANS[tier] || (sub ? sub[0].toUpperCase() + sub.slice(1) : null);
    } catch { /* ignore */ }
  }
  if (!access) {
    throw new HeadlessError(`Claude Code account ${acc.id} (${acc.email || acc.slot}) is not logged in`);
  }
  const res = await fetch("https://api.anthropic.com/api/oauth/usage", {
    headers: {
      Authorization: `Bearer ${access}`,
      "anthropic-beta": "oauth-2025-04-20",
      "User-Agent": "claude-code/agentix-acct",
    },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new HeadlessError(`Claude usage HTTP ${res.status}`);
  const data = (await res.json()) as {
    limits?: Array<{ kind?: unknown; percent_precise?: number; percent?: number; scope?: { model?: { display_name?: string } }; group?: string; resets_at?: string }>;
    five_hour?: { utilization?: number | null; resets_at?: string };
  };
  const limits: Array<Record<string, unknown>> = [];
  for (const l of data.limits || []) {
    const kind = String(l.kind || "");
    const used = l.percent_precise ?? l.percent;
    if (used == null) continue;
    const model = l.scope?.model?.display_name || null;
    const window =
      l.group === "five_hour" || l.group === "session" || kind.startsWith("five_hour") || kind === "session"
        ? "5 Hours"
        : "Week";
    const title = model ? `${model}, ${window}` : window;
    const key = kind === "weekly_all" || (kind === "weekly_scoped" && String(model || "").toLowerCase() === "fable");
    limits.push({
      id: kind + (model ? `:${model}` : ""),
      title,
      remaining: Math.max(0, 1 - Number(used) / 100),
      reset: isoTime(l.resets_at),
      key,
    });
  }
  if (!limits.some((l) => l.title === "5 Hours")) {
    const five = data.five_hour;
    if (five && five.utilization != null) {
      limits.push({
        id: "five_hour",
        title: "5 Hours",
        remaining: Math.max(0, 1 - Number(five.utilization) / 100),
        reset: isoTime(five.resets_at),
        key: false,
      });
    } else if ("five_hour" in data) {
      limits.push({ id: "five_hour", title: "5 Hours", remaining: 1, reset: null, key: false });
    }
  }
  const [w, f, wr, fr] = extractPctSummary("claude-code", limits);
  return {
    id: acc.id,
    engine: acc.engine,
    slot: acc.slot,
    label: acc.label,
    email: acc.email || "",
    plan,
    source: "live",
    stale: false,
    weekly_remaining_pct: w,
    five_hour_remaining_pct: f,
    weekly_reset_at: wr,
    five_hour_reset_at: fr,
    limits,
    error: null,
  };
}

async function liveCodexQuota(acc: Account, rh = realHome(), timeoutMs = 15_000): Promise<QuotaRow> {
  if (acc.auth.kind === "codex-gateway-token") {
    try { await syncGatewayToken(acc, false); } catch { /* ignore */ }
  }
  const authPath = acc.auth.dir ? join(acc.auth.dir, "auth.json") : join(rh, ".codex", "auth.json");
  let raw: { tokens?: { access_token?: unknown; account_id?: unknown } } = {};
  try { raw = JSON.parse(readFileSync(authPath, "utf8")) as typeof raw; } catch { /* ignore */ }
  const tokens = raw?.tokens && typeof raw.tokens === "object" ? raw.tokens : {};
  const access = String(tokens.access_token || "").trim();
  const accountId = String(tokens.account_id || "").trim();
  if (!access) {
    throw new HeadlessError(`Codex account ${acc.id} (${acc.email || acc.slot}) is not logged in`);
  }
  const headers: Record<string, string> = {
    Authorization: `Bearer ${access}`,
    "User-Agent": "codex_cli_rs/0.177.4 (Linux; x86_64) agentix-acct",
  };
  if (accountId) headers["chatgpt-account-id"] = accountId;
  const res = await fetch("https://chatgpt.com/backend-api/wham/usage", {
    headers,
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new HeadlessError(`Codex usage HTTP ${res.status}`);
  const data = (await res.json()) as Record<string, unknown>;
  const [plan, limits] = parseCodexUsage(data);
  const limitRows = limits as unknown as Array<Record<string, unknown>>;
  const [w, f, wr, fr] = extractPctSummary("codex", limitRows);
  return {
    id: acc.id,
    engine: acc.engine,
    slot: acc.slot,
    label: acc.label,
    email: acc.email || "",
    plan,
    source: "live",
    stale: false,
    weekly_remaining_pct: w,
    five_hour_remaining_pct: f,
    weekly_reset_at: wr,
    five_hour_reset_at: fr,
    limits: limitRows,
    error: null,
  };
}

export async function checkQuota(
  acc: Account,
  opts: { live?: boolean; runnerUrl?: string; realHome?: string; agyBin?: string; runnerRows?: Array<Record<string, unknown>> | null } = {},
): Promise<QuotaRow> {
  if (!opts.live) {
    try {
      const rows = opts.runnerRows !== undefined ? opts.runnerRows : await fetchRunnerUsage(opts.runnerUrl);
      if (Array.isArray(rows)) {
        const hit = matchRunnerUsageRow(acc, rows);
        if (hit) {
          const limits = Array.isArray(hit.limits) ? (hit.limits as Array<Record<string, unknown>>) : [];
          const [w, f, wr, fr] = extractPctSummary(acc.engine, limits);
          return {
            id: acc.id,
            engine: acc.engine,
            slot: acc.slot,
            label: acc.label,
            email: acc.email || String(hit.email || ""),
            plan: typeof hit.plan === "string" ? hit.plan : null,
            source: "runner",
            stale: Boolean(hit.stale),
            weekly_remaining_pct: w,
            five_hour_remaining_pct: f,
            weekly_reset_at: wr,
            five_hour_reset_at: fr,
            limits,
            error: typeof hit.error === "string" ? hit.error : null,
          };
        }
      }
    } catch { /* fall through to live */ }
  }
  try {
    if (acc.engine === "antigravity") return await liveAgyQuota(acc, opts.realHome, opts.agyBin);
    if (acc.engine === "codex") return await liveCodexQuota(acc, opts.realHome);
    return await liveClaudeQuota(acc, opts.realHome);
  } catch (e: unknown) {
    return {
      id: acc.id,
      engine: acc.engine,
      slot: acc.slot,
      label: acc.label,
      email: acc.email || "",
      plan: null,
      source: "live",
      stale: false,
      weekly_remaining_pct: null,
      five_hour_remaining_pct: null,
      weekly_reset_at: null,
      five_hour_reset_at: null,
      limits: [],
      error: e instanceof Error ? e.message : String(e),
    };
  }
}

export async function checkAllQuotas(
  opts: { accounts?: Account[]; engine?: string | null; live?: boolean; runnerUrl?: string; realHome?: string; agyBin?: string } = {},
): Promise<QuotaRow[]> {
  let items = opts.accounts ? [...opts.accounts] : loadAccounts({ home: opts.realHome });
  if (opts.engine) {
    const eng = normalizeEngine(opts.engine);
    items = items.filter((a) => a.engine === eng);
  }
  let rows: Array<Record<string, unknown>> | null = null;
  if (!opts.live) {
    try { rows = await fetchRunnerUsage(opts.runnerUrl); } catch { rows = null; }
  }
  const out: QuotaRow[] = [];
  for (const a of items) {
    out.push(await checkQuota(a, { live: opts.live, runnerUrl: opts.runnerUrl, realHome: opts.realHome, agyBin: opts.agyBin, runnerRows: rows }));
  }
  return out;
}

export async function enforceQuotaGuard(
  acc: Account,
  opts: { minWeekly?: number | null; min5h?: number | null; live?: boolean; runnerUrl?: string; realHome?: string; agyBin?: string } = {},
): Promise<QuotaRow | null> {
  if (opts.minWeekly == null && opts.min5h == null) return null;
  if (opts.minWeekly != null && !Number.isFinite(opts.minWeekly)) {
    throw new QuotaGuardError(`Quota guard (fail-closed): invalid minWeekly threshold: ${opts.minWeekly}`);
  }
  if (opts.min5h != null && !Number.isFinite(opts.min5h)) {
    throw new QuotaGuardError(`Quota guard (fail-closed): invalid min5h threshold: ${opts.min5h}`);
  }
  const q = await checkQuota(acc, { live: opts.live, runnerUrl: opts.runnerUrl, realHome: opts.realHome, agyBin: opts.agyBin });
  const who = `${acc.id} (${acc.slot}, ${acc.email || "no-email"})`;
  if (q.error) throw new QuotaGuardError(`Quota guard (fail-closed): failed to query quota for ${who}: ${q.error}`);
  if (opts.minWeekly != null) {
    if (q.weekly_remaining_pct == null) throw new QuotaGuardError(`Quota guard (fail-closed): account ${who} missing weekly quota field`);
    if (q.weekly_remaining_pct < opts.minWeekly) {
      throw new QuotaGuardError(
        `Quota guard: account ${who} weekly remaining ${q.weekly_remaining_pct.toFixed(1)}% < threshold ${opts.minWeekly.toFixed(1)}% (resets ${q.weekly_reset_at || "unknown"})`,
      );
    }
  }
  if (opts.min5h != null) {
    if (q.five_hour_remaining_pct == null) {
      throw new QuotaGuardError(`Quota guard (fail-closed): account ${who} missing 5-hour quota (or weekly limit reached)`);
    }
    if (q.five_hour_remaining_pct < opts.min5h) {
      throw new QuotaGuardError(
        `Quota guard: account ${who} 5-hour remaining ${q.five_hour_remaining_pct.toFixed(1)}% < threshold ${opts.min5h.toFixed(1)}% (resets ${q.five_hour_reset_at || "unknown"})`,
      );
    }
  }
  return q;
}

function parseAgyStreamResult(stdout: string): Record<string, unknown> | null {
  for (const line of stdout.split("\n").reverse()) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const ev = JSON.parse(trimmed) as { event?: unknown; result?: unknown };
      if (ev && typeof ev === "object" && ev.event === "result" && ev.result && typeof ev.result === "object") {
        return ev.result as Record<string, unknown>;
      }
    } catch { /* next */ }
  }
  return null;
}

function parseCodexJsonlResult(stdout: string): { text: string; usage: unknown; events: Array<Record<string, unknown>> } {
  let lastText = "";
  const events: Array<Record<string, unknown>> = [];
  let usage: unknown = null;
  for (const line of stdout.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const ev = JSON.parse(trimmed);
      if (!ev || typeof ev !== "object") continue;
      events.push(ev);
      if (ev.type === "item.completed" && ev.item?.type === "agent_message" && typeof ev.item.text === "string") {
        lastText = ev.item.text;
      } else if (ev.type === "turn.completed" && ev.usage && typeof ev.usage === "object") {
        usage = ev.usage;
      }
    } catch { /* skip */ }
  }
  return { text: lastText, usage, events };
}

export interface RunHeadlessOptions {
  account: string;
  prompt: string;
  engine?: string | null;
  model?: string | null;
  effort?: string | null;
  cwd?: string | null;
  timeout?: number;
  outputFormat?: "text" | "json" | "stream-json";
  minWeekly?: number | null;
  min5h?: number | null;
  quotaLive?: boolean;
  mcpConfig?: string | null;
  withSkills?: boolean;
  includeDotfiles?: boolean;
  includeDotenv?: boolean;
  keepHome?: boolean;
  extraArgs?: string[];
  accounts?: Account[];
  runnerUrl?: string;
  realHome?: string;
  agyBin?: string;
  claudeBin?: string;
  codexBin?: string;
  quietBanner?: boolean;
  bannerStream?: NodeJS.WritableStream;
}

export async function runHeadless(opts: RunHeadlessOptions): Promise<{
  returncode: number;
  text: string;
  raw: string;
  json: Record<string, unknown>;
  stderr: string;
  account: Record<string, string>;
  quota: QuotaRow | null;
  temp_home: string | null;
}> {
  const rh = opts.realHome || realHome();
  const acc = resolveAccount(opts.account, opts.engine, { allowDefault: false, accounts: opts.accounts });
  const quota = await enforceQuotaGuard(acc, {
    minWeekly: opts.minWeekly,
    min5h: opts.min5h,
    live: opts.quotaLive,
    runnerUrl: opts.runnerUrl,
    realHome: rh,
    agyBin: opts.agyBin,
  });

  const ident = {
    id: acc.id,
    engine: acc.engine,
    slot: acc.slot,
    label: acc.label,
    email: acc.email || "",
  };
  if (!opts.quietBanner) {
    const stream = opts.bannerStream ?? process.stderr;
    const qnote = quota?.weekly_remaining_pct != null ? ` weekly=${quota.weekly_remaining_pct.toFixed(1)}%` : "";
    stream.write(
      `[agentix-headless] account=${ident.id} slot=${ident.slot} email=${ident.email || "-"} engine=${ident.engine} model=${opts.model || "default"}${qnote}\n`,
    );
  }

  const workdir = opts.cwd ? resolve(opts.cwd) : process.cwd();
  const timeoutS = Math.max(1, Math.trunc(opts.timeout || DEFAULT_TIMEOUT));
  const env = baseCleanEnv(rh, opts.includeDotenv !== false);
  const extra = opts.extraArgs || [];

  if (acc.engine === "antigravity") {
    const binary = opts.agyBin || join(rh, ".local", "bin", "agy");
    const tmpDir = mkdtempSync(join(tmpdir(), "agentix-headless-"));
    try {
      buildTempAgyHome(acc, tmpDir, { mcpConfig: opts.mcpConfig, realHome: rh, includeDotfiles: opts.includeDotfiles });
      env.HOME = tmpDir;
      const args = [
        "--input-format", "stream-json",
        "--output-format", "stream-json",
        "--dangerously-skip-permissions",
        "--print-timeout", `${timeoutS}s`,
      ];
      if (!opts.withSkills) args.push("--disable-slash-commands");
      if (opts.model) args.push("--model", String(opts.model));
      if (opts.effort) args.push("--effort", String(opts.effort));
      args.push(...extra);

      const stdinMsg = JSON.stringify({ event: "user", message: { role: "user", content: opts.prompt } }) + "\n";
      const r = spawnSync(binary, args, {
        input: stdinMsg,
        cwd: workdir,
        env,
        encoding: "utf8",
        timeout: (timeoutS + 30) * 1000,
        maxBuffer: 64 * 1024 * 1024,
      });
      if (r.error && (r.error as NodeJS.ErrnoException).code === "ETIMEDOUT") {
        throw new HeadlessError(`Antigravity headless timed out after ${timeoutS}s (account=${acc.id})`);
      }
      const stdout = r.stdout || "";
      const parsed = parseAgyStreamResult(stdout);
      const text = parsed ? String(parsed.response || "") : stdout;
      const jsonOut = parsed ? { ...parsed, account: ident } : { account: ident, raw: stdout };
      let rc = r.status ?? 1;
      if (rc === 0 && parsed && parsed.status != null && parsed.status !== "SUCCESS") rc = 1;
      return {
        returncode: rc,
        text,
        raw: stdout,
        json: jsonOut,
        stderr: r.stderr || "",
        account: ident,
        quota,
        temp_home: opts.keepHome ? tmpDir : null,
      };
    } finally {
      if (!opts.keepHome) rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  if (acc.engine === "codex") {
    const binary = opts.codexBin || codexCliBin();
    if (!binary) throw new HeadlessError("codex binary not found on PATH");
    const cacheRoot = join(rh, ".cache", "agentix-headless");
    mkdirSync(cacheRoot, { recursive: true, mode: 0o700 });
    const tmpDir = mkdtempSync(join(cacheRoot, "codex-"));
    try {
      await buildTempCodexHome(acc, tmpDir, { mcpConfig: opts.mcpConfig, withSkills: opts.withSkills, realHome: rh });
      for (const k of ["OPENAI_API_KEY", "OPENAI_BASE_URL", "CODEX_API_KEY", "CODEX_CONFIG", "CODEX_THREAD_ID"]) {
        delete env[k];
      }
      env.CODEX_HOME = tmpDir;
      const args = [
        "exec",
        "--ephemeral",
        "--skip-git-repo-check",
        "--dangerously-bypass-approvals-and-sandbox",
        "--json",
      ];
      if (opts.model) {
        const [mName, mEff] = String(opts.model).split("@", 2);
        if (mName) args.push("-m", mName);
        const effVal = opts.effort || mEff;
        if (effVal) args.push("-c", `model_reasoning_effort=${JSON.stringify(String(effVal))}`);
      } else if (opts.effort) {
        args.push("-c", `model_reasoning_effort=${JSON.stringify(String(opts.effort))}`);
      }
      args.push(...extra, "-");

      const r = spawnSync(binary, args, {
        input: opts.prompt,
        cwd: workdir,
        env,
        encoding: "utf8",
        timeout: timeoutS * 1000,
        maxBuffer: 64 * 1024 * 1024,
      });
      if (r.error && (r.error as NodeJS.ErrnoException).code === "ETIMEDOUT") {
        throw new HeadlessError(`Codex headless timed out after ${timeoutS}s (account=${acc.id})`);
      }
      const stdout = r.stdout || "";
      const parsed = parseCodexJsonlResult(stdout);
      return {
        returncode: r.status ?? 1,
        text: parsed.text || stdout,
        raw: stdout,
        json: { result: parsed.text, usage: parsed.usage, account: ident },
        stderr: r.stderr || "",
        account: ident,
        quota,
        temp_home: opts.keepHome ? tmpDir : null,
      };
    } finally {
      if (!opts.keepHome) rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // Claude Code headless execution
  const binary = opts.claudeBin || join(rh, ".local", "bin", "claude");
  if (acc.auth.dir) env.CLAUDE_SECURESTORAGE_CONFIG_DIR = acc.auth.dir;
  if (acc.auth.token_file) {
    let tok: string;
    try { tok = readFileSync(acc.auth.token_file, "utf8").trim(); } catch (e: unknown) {
      throw new HeadlessError(`Claude Code account ${acc.id} failed to read token file: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (!tok) throw new HeadlessError(`Claude Code account ${acc.id} token file is empty`);
    env.CLAUDE_CODE_OAUTH_TOKEN = tok;
  }
  env.ENABLE_CLAUDEAI_MCP_SERVERS = "false";

  const claudeFmt = opts.outputFormat === "stream-json" ? "stream-json" : "json";
  const args = [
    "-p",
    "--no-session-persistence",
    "--strict-mcp-config",
    "--setting-sources", "",
    "--dangerously-skip-permissions",
    "--output-format", claudeFmt,
  ];
  if (!opts.withSkills) args.push("--disable-slash-commands");
  if (opts.mcpConfig) args.push("--mcp-config", String(opts.mcpConfig));
  if (opts.model) args.push("--model", String(opts.model));
  if (opts.effort) args.push("--effort", String(opts.effort));
  args.push(...extra);

  const r = spawnSync(binary, args, {
    input: opts.prompt,
    cwd: workdir,
    env,
    encoding: "utf8",
    timeout: timeoutS * 1000,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (r.error && (r.error as NodeJS.ErrnoException).code === "ETIMEDOUT") {
    throw new HeadlessError(`Claude Code headless timed out after ${timeoutS}s (account=${acc.id})`);
  }
  const stdout = r.stdout || "";
  let parsed: Record<string, unknown> | null = null;
  if (claudeFmt === "json") {
    try {
      const p = JSON.parse(stdout);
      if (p && typeof p === "object") parsed = p;
    } catch { /* raw */ }
  }
  return {
    returncode: r.status ?? 1,
    text: parsed ? String(parsed.result || "") : stdout,
    raw: stdout,
    json: parsed ? { ...parsed, account: ident } : { account: ident, raw: stdout },
    stderr: r.stderr || "",
    account: ident,
    quota,
    temp_home: null,
  };
}

export { AccountError, HOME };
