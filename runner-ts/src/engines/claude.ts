// Claude Code, through claude-agent-acp (the Agent SDK's ACP adapter, which runs the `claude` binary signed in with
// the account's own login). One engine process per account. A gateway account runs another provider's model through
// an Anthropic Messages endpoint: no Claude login, its key from ~/.env, and a config dir of its own.

import { cliBinary } from "./discovery";
import { policies } from "../policies";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, statSync, symlinkSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { AcpError } from "../acp/rpc";
import { EngineSpec } from "../acp/engine";
import { readJson } from "../env/fsx";
import { boardMcpUrl, marketplace } from "../env/identity";
import { HOME, socketRoot, STATE } from "../env/paths";
import { checkedPath, RESIDENT, wikiRoot } from "../home/wiki";
import { overlay } from "../overlay";
import { hostCommand } from "../sandbox/prefix";
import { Account, type AccountFiles, accountOrDefault, accountsFor, findAccount, GATEWAY_KIND, loadDotenv, scrubEngineEnv } from "./accounts";
import { baseEnv, modelId, nodeBinary, splitModel } from "./common";
import { SpecOptions } from "./agy";

export const CLAUDE_PROJECTS = join(HOME, ".claude", "projects");
export const CLAUDE_EFFORTS = ["low", "medium", "high", "xhigh"];
/** Models without an effort choice: haiku, and Opus 5 (`claude-opus-5@high` is refused). */
export const CLAUDE_NO_EFFORT = /haiku|^claude-opus-5$/i;
/** Pinned versions offered next to the aliases although claude-agent-acp does not list them. */
const CLAUDE_PINNED: [string, string][] = [["claude-opus-5", "Opus 5"]];
export const DEFAULT_COMPACT_AT = 500_000;
const AUTOCOMPACT_MIN = 100_000;

export const claudeAccounts = (o?: AccountFiles) => accountsFor("claude-code", o);
export const claudeAccount = (id?: string | null, o?: AccountFiles): Account => accountOrDefault("claude-code", id, o)!;
export const claudeFind = (id?: string | null, o?: AccountFiles) => findAccount("claude-code", id, o);

export function claudeGateway(acc: Account | null | undefined) {
  const a = acc?.auth;
  if (!acc || !a || a.kind !== GATEWAY_KIND || !a.base_url || !a.model) return null;
  const override = policies.claudeGateways?.[acc.slot];
  return {
    base_url: a.base_url, key_env: a.key_env, model: override?.model ?? a.model,
    context: override?.context ?? (a.context && a.context > 0 ? a.context : DEFAULT_COMPACT_AT),
  };
}
/** The family the board sees: a gateway account is its own, so moving a conversation between it and a Claude account
 * starts a new one (other providers' thinking blocks carry no Anthropic signature). */
export const claudeFamily = (acc: Account) => (claudeGateway(acc) ? acc.slot : "claude-code");

export function claudeExecutable(): string {
  return cliBinary("claude") || join(HOME, ".local", "bin", "claude");
}

export const claudeAcpCommand = () => [nodeBinary(), join(STATE, "claude-acp", "node_modules", "@agentclientprotocol", "claude-agent-acp", "dist", "index.js")];
export const claudeSocket = (id?: string | null) => {
  const slot = claudeAccount(id).slot;
  return join(socketRoot(), slot === "claude-code" ? "claude-acp.sock" : `claude-acp-${slot}.sock`);
};

const RUNNER_SETTINGS: Record<string, string> = {
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
  // The checklist is TodoWrite, the whole list each call (the Task* tools change it one task at a time).
  CLAUDE_CODE_ENABLE_TODO_TOOLS: "1",
  CLAUDE_CODE_ENABLE_TASKS: "0",
  // CronCreate timers live in the process and die with it: timed wakes are the board's post(at).
  CLAUDE_CODE_DISABLE_CRON: "1",
  ENABLE_CLAUDEAI_MCP_SERVERS: "false",
};
// Variables that route Claude Code somewhere else: set only for gateway accounts, removed for every other one.
const ROUTE_VARS = ["ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_MODEL", "ANTHROPIC_CUSTOM_HEADERS", "CLAUDE_CONFIG_DIR",
  ...["OPUS", "SONNET", "HAIKU", "FABLE"].flatMap((f) => ["", "_NAME", "_DESCRIPTION", "_SUPPORTED_CAPABILITIES"].map((s) => `ANTHROPIC_DEFAULT_${f}_MODEL${s}`))];
const GATEWAY_CAPABILITIES = "effort,xhigh_effort,max_effort,thinking,interleaved_thinking";
export const GATEWAY_HOME = join(HOME, ".claude-gateway");

/** Where Claude Code installed one of the deployment's plugins (the newest entry of installed_plugins.json). */
export function claudePluginRoot(name: string): string {
  const doc = readJson<{ plugins?: Record<string, Array<{ installPath?: string }>> }>(join(HOME, ".claude", "plugins", "installed_plugins.json"), {});
  const entries = doc?.plugins?.[`${name}@${marketplace()}`] || [];
  const paths = entries.map((e) => e?.installPath).filter((p): p is string => Boolean(p));
  const last = paths.at(-1);
  return last && existsSync(last) ? last : "";
}

// Policies can narrow the deployment's allowlist, never grant access to a new plugin.
const gatewayPlugins = () => (overlay.gatewayPlugins ?? []).filter(p => !policies.gatewayPlugins || policies.gatewayPlugins.includes(p));

const isLink = (p: string) => { try { return lstatSync(p).isSymbolicLink(); } catch { return false; } };
function link(path: string, target: string): void {
  if (isLink(path)) { if (readlinkSync(path) === target) return; unlinkSync(path); }
  else if (existsSync(path)) return; // something real Claude Code wrote here
  symlinkSync(target, path);
}

/** The config dir of gateway accounts: ~/.claude with the resident Wiki unfiltered and the skills of the plugins only
 * they get. Links only, rebuilt on every host start. */
export function gatewayHome(): string {
  const base = join(HOME, ".claude");
  mkdirSync(GATEWAY_HOME, { recursive: true, mode: 0o700 });
  mkdirSync(join(base, "projects"), { recursive: true });
  const own = new Set(["rules", "skills", ".credentials.json"]);
  for (const name of readdirSync(base)) if (!own.has(name)) link(join(GATEWAY_HOME, name), join(base, name));
  link(join(GATEWAY_HOME, ".claude.json"), join(HOME, ".claude.json"));
  for (const sub of ["rules", "skills"]) {
    const folder = join(GATEWAY_HOME, sub);
    mkdirSync(folder, { recursive: true });
    const wanted: Record<string, string> = {};
    const src = join(base, sub);
    if (existsSync(src)) for (const name of readdirSync(src)) wanted[name] = join(src, name);
    if (sub === "rules") {
      RESIDENT.forEach((name, i) => {
        const key = `wiki-${i}-${name}`;
        const root = wikiRoot();
        if (!existsSync(root)) { delete wanted[key]; return; }
        const path = checkedPath(root, name);
        if (isLink(root) || !existsSync(path) || !statSync(path).isFile()) throw new AcpError("Invalid gateway Wiki source");
        wanted[key] = path;
      });
    } else {
      for (const plugin of gatewayPlugins()) {
        const root = claudePluginRoot(plugin);
        const skills = root ? join(root, "skills") : "";
        if (skills && existsSync(skills)) for (const name of readdirSync(skills)) wanted[name] ??= join(skills, name);
      }
    }
    for (const [name, target] of Object.entries(wanted)) link(join(folder, name), target);
    for (const name of readdirSync(folder)) if (!(name in wanted) && isLink(join(folder, name))) unlinkSync(join(folder, name));
  }
  return GATEWAY_HOME;
}

const PLUGINS_DIR = join(HOME, ".gemini", "config", "plugins");
/** The board as a session-level HTTP MCP server, so calls always go straight to the hub (a claude.ai connector on the
 * same URL would otherwise route them through another account's proxy). */
export function claudeMcpServers(): Record<string, unknown>[] {
  const url = boardMcpUrl([join(PLUGINS_DIR, `${marketplace()}-agentix`, "mcp_config.json")]);
  return url ? [{ type: "http", name: "agentix", url, headers: [] }] : [];
}
/** The HTTP MCP servers of the plugins only gateway accounts get. */
function gatewayMcpServers(): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const plugin of gatewayPlugins()) {
    const doc = readJson<{ mcpServers?: Record<string, { url?: string; type?: string; headers?: Record<string, string> }> }>(join(claudePluginRoot(plugin), ".mcp.json"), {});
    const servers = doc?.mcpServers || {};
    for (const [name, cfg] of Object.entries(servers)) {
      if (cfg && cfg.url && (cfg.type ?? "http") === "http") {
        out.push({ type: "http", name, url: cfg.url, headers: Object.entries(cfg.headers || {}).map(([k, v]) => ({ name: k, value: v })) });
      }
    }
  }
  return out;
}
export const accountMcpServers = (id?: string | null) => [...claudeMcpServers(), ...(claudeGateway(claudeAccount(id)) ? gatewayMcpServers() : [])];

function claudeBaseEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...scrubEngineEnv(baseEnv()), ...loadDotenv() };
  for (const name of ROUTE_VARS) delete env[name];
  // Runner-owned settings win over ~/.env.
  Object.assign(env, RUNNER_SETTINGS, {
    CLAUDE_CODE_EXECUTABLE: claudeExecutable(), CLAUDE_CODE_THINKING_DISPLAY: policies.claudeThinkingDisplay,
  });
  delete env.CLAUDE_SECURESTORAGE_CONFIG_DIR;
  delete env.CLAUDE_CODE_OAUTH_TOKEN;
  return env;
}

export function claudeGatewayConfigured(acc: Account): boolean {
  const key = claudeGateway(acc)?.key_env;
  return !!(key && claudeBaseEnv()[key]?.trim());
}

export function claudeLoginEnv(acc: Account): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  if (acc.auth.dir) env.CLAUDE_SECURESTORAGE_CONFIG_DIR = acc.auth.dir;
  if (acc.auth.token_file) {
    try { const t = readFileSync(acc.auth.token_file, "utf8").trim(); if (t) env.CLAUDE_CODE_OAUTH_TOKEN = t; } catch { /* no token yet */ }
  }
  return env;
}

export function claudeEnv(id?: string | null): NodeJS.ProcessEnv {
  const acc = claudeAccount(id);
  const env = claudeBaseEnv();
  const gw = claudeGateway(acc);
  if (gw) {
    const key = gw.key_env ? env[gw.key_env] : "";
    if (!key) throw new AcpError(`${acc.slot} is missing gateway key (${gw.key_env || "key_env"} in ~/.env); refusing to launch so Claude Code does not send subscription credentials to the gateway`);
    Object.assign(env, {
      CLAUDE_CONFIG_DIR: gatewayHome(), ANTHROPIC_BASE_URL: gw.base_url, ANTHROPIC_AUTH_TOKEN: key, ANTHROPIC_API_KEY: "",
      CLAUDE_CODE_SUBAGENT_MODEL: gw.model, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    });
    for (const f of ["OPUS", "SONNET", "HAIKU", "FABLE"]) {
      env[`ANTHROPIC_DEFAULT_${f}_MODEL`] = gw.model;
      env[`ANTHROPIC_DEFAULT_${f}_MODEL_NAME`] = acc.ui_name || gw.model;
      env[`ANTHROPIC_DEFAULT_${f}_MODEL_SUPPORTED_CAPABILITIES`] = GATEWAY_CAPABILITIES;
    }
    env.CLAUDE_CODE_MAX_CONTEXT_TOKENS = String(gw.context);
    return env;
  }
  return Object.assign(env, claudeLoginEnv(acc));
}

/** macOS Keychain service Claude Code uses for a CLAUDE_SECURESTORAGE_CONFIG_DIR. */
export function claudeKeychainService(dir?: string | null): string {
  if (!dir) return "Claude Code-credentials";
  return "Claude Code-credentials-" + createHash("sha256").update(dir.replace(/^~(?=\/|$)/, HOME).normalize("NFC")).digest("hex").slice(0, 8);
}

export function claudeSpec(id: string | null | undefined, o: SpecOptions = {}): EngineSpec {
  const slot = claudeAccount(id).slot;
  const socketPath = claudeSocket(slot);
  return {
    kind: "claude", cwd: HOME, account: slot, socketPath,
    spawnHost: () => {
      const env = (o.sandboxEnv ?? ((_k, e) => e))("claude", claudeEnv(slot));
      return { argv: [...hostCommand(), HOME, socketPath, ...claudeAcpCommand()], env, cwd: HOME };
    },
  };
}

// Models ----------------------------------------------------------------------------------------------------------

export const claudeModelWindow = (model?: string | null) => (splitModel(model)[0].toLowerCase().includes("haiku") ? 200_000 : 0);

export function claudeCompactTokens(window: number) {
  const threshold = policies.claudeCompactTokens ?? policies.compactTokens;
  return window > 0 && window < threshold ? Math.max(AUTOCOMPACT_MIN, Math.trunc(window * 0.8)) : threshold;
}

/** `_meta` for session/new and session/resume: Claude Code's own auto-compact at 500k tokens (80% of a smaller
 * window), and a long dialog timeout. */
export function claudeSessionMeta(model?: string | null, window?: number) {
  const win = window ?? claudeModelWindow(model);
  const tokens = claudeCompactTokens(win);
  return { claudeCode: { options: { env: { CLAUDE_CODE_USER_DIALOG_TIMEOUT_MS: String(policies.claudeDialogMinutes * 60_000) }, extraArgs: { autocompact: String(tokens) } } } };
}

/** configOptions for session/new and session/resume: bypassPermissions (a resume otherwise keeps its transcript's
 * mode, and `~` as the folder drops settings' bypass), plus model and effort. */
export function claudeConfigOptions(model?: string | null) {
  const opts: { configId: string; value: string }[] = [{ configId: "mode", value: policies.claudeMode }];
  const [name, effort] = splitModel(model);
  if (name && name !== "default") {
    opts.push({ configId: "model", value: name });
    if (effort && !CLAUDE_NO_EFFORT.test(name)) opts.push({ configId: "effort", value: effort });
  }
  return opts;
}

interface AcpConfigOpt { id?: string; currentValue?: string; options?: Array<{ value?: string; name?: string }> }
const optsById = (configOptions: unknown): Record<string, AcpConfigOpt> =>
  Object.fromEntries(
    (Array.isArray(configOptions) ? configOptions : [])
      .filter((o): o is AcpConfigOpt => Boolean(o && typeof o === "object" && typeof (o as AcpConfigOpt).id === "string"))
      .map((o) => [o.id!, o]),
  );

/** The app's model id once Claude Code reports these config options. */
export function claudeModelAfter(current: string, configOptions: unknown): string {
  const o = optsById(configOptions);
  const value = o.model?.currentValue;
  if (!value || value === "default") return current;
  if (CLAUDE_NO_EFFORT.test(value)) return value;
  let effort = o.effort?.currentValue || "";
  if (!CLAUDE_EFFORTS.includes(effort)) effort = splitModel(current)[1] || "high";
  return modelId(value, effort);
}

/** A session's model and effort choices as the app's list ("Opus 5.5 (High)"), and its current id. */
export function claudeModels(configOptions: unknown): [{ id: string; name: string }[], string | null] {
  const o = optsById(configOptions);
  const model = o.model || {}, effort = o.effort || {};
  const efforts = (effort.options || []).map((e) => String(e?.value ?? "")).filter((v) => CLAUDE_EFFORTS.includes(v));
  const effs = efforts.length ? efforts : CLAUDE_EFFORTS;
  const out: { id: string; name: string }[] = [];
  for (const m of model.options || []) {
    const value = m?.value;
    if (!value || value === "default" || value.startsWith("claude-")) continue;
    const name = m?.name || value;
    if (CLAUDE_NO_EFFORT.test(value)) out.push({ id: value, name });
    else for (const e of effs) out.push({ id: modelId(value, e), name: `${name} (${e[0].toUpperCase()}${e.slice(1)})` });
  }
  if (out.length) for (const [value, name] of CLAUDE_PINNED) if (out.every((m) => m.id !== value)) out.push({ id: value, name });
  const cur = model.currentValue;
  const rawEff = effort.currentValue || "";
  const curEffort = CLAUDE_EFFORTS.includes(rawEff) ? rawEff : "high";
  return [out, cur ? (CLAUDE_NO_EFFORT.test(cur) ? cur : modelId(cur, curEffort)) : null];
}

/** A gateway account's model: always the `opus` alias (its one model), keeping the effort. */
export function gatewayModel(model?: string | null): string {
  const effort = model ? splitModel(model)[1] : null;
  return modelId("opus", effort && CLAUDE_EFFORTS.includes(effort) ? effort : "high");
}
export const gatewayModels = (acc: Account) => CLAUDE_EFFORTS.map((e) => ({ id: modelId("opus", e), name: `${acc.ui_name || "opus"} (${e[0].toUpperCase()}${e.slice(1)})` }));

/** Claude Code's folder for a working directory: the real path with every other character a dash. */
export function claudeProjectDir(realCwd: string): string {
  return join(CLAUDE_PROJECTS, realCwd.replace(/[^A-Za-z0-9]/g, "-"));
}
