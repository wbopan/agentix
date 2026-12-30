// Environment reconciliation, bootstrap script resolution, step text formatting, and fallback engine catalog for Link.
// Extracted from link/index.ts to keep modules cohesive and under 1,000 LOC.

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { join, sep } from "node:path";
import { type RunnerMessage, type EngineInfo, type StepMessage, type HubMessage } from "@agentix/protocol";
import { log } from "../env/log";
import { expandHome, HOME } from "../env/paths";
import { BusyError } from "../store/errors";
import type { Store } from "../store/index";
import { type EngineMetaEntry } from "../store/persist";
import * as messaging from "../transcript/messaging";
import type { Session } from "../transcript/session";
import { type Item } from "../transcript/shape";

export class HaltedError extends Error {}

export class RecycleBusyError extends BusyError {
  constructor(
    message: string,
    readonly working: boolean,
    readonly held: boolean,
  ) {
    super(message);
  }
}

export interface TurnState {
  sessionId: string | null;
  recycleFrom: string | null;
  fromWatch: boolean;
  adopted: boolean;
  cancelled: boolean;
}

export interface PendingTunnelReq {
  head: Extract<HubMessage, { type: "http" }>;
  chunks: Buffer[];
  left: number;
}

export function wsUrl(httpBase: string): string {
  return httpBase.replace(/^https:\/\//, "wss://").replace(/^http:\/\//, "ws://");
}

export const BOOTSTRAP_PATH = process.env.AGENTIX_BOOTSTRAP_SCRIPT || "/opt/agentix/bootstrap.py";

export const FALLBACK_ENGINES: Record<string, { models: string[]; default: string; family: string }> = {
  antigravity: { models: ["gemini-4-neon-high", "gemini-4-neon-low"], default: "gemini-4-neon-high", family: "antigravity" },
  "claude-code": { models: ["opus", "sonnet", "haiku"], default: "opus", family: "claude-code" },
  codex: { models: ["gpt-6.3-astra@high", "gpt-6.2-sol@high", "gpt-6.1-terra@high", "gpt-6-luna@high"], default: "gpt-6.3-astra@high", family: "codex" },
};

export function stepText(item: Item): string {
  if (item.kind === "commentary") return "";
  if (item.kind !== "tool") return String(item.text || "");
  const tool = item.tool || {};
  if (tool.name === "user_message") {
    const text = messaging.userMessageText(item);
    if (text) return text;
  }
  return (["name", "summary", "detail"] as const)
    .map((k) => (tool[k] ? String(tool[k]) : ""))
    .filter(Boolean)
    .join("\n");
}

const STEP_LIMIT = 200_000;

// A completion often changes only the status, leaving the slim summary identical.
export const stepVersion = (item: Item, text = stepText(item)) =>
  item.kind === "tool" ? `${item.tool?.status}\0${text}` : text;

// Board prompts also render as inbox items. Only a local task, timer or
// subagent report can reopen the current prompt without a board delivery.
export function isLocalWake(s: Session, item: Item): boolean {
  if (item.kind === "wake" || (item.kind === "inbox" && item.subagent)) return true;
  if (item.kind !== "inbox" && item.kind !== "note") return false;
  const step = s.steps.get(Number(item.id.slice(1)));
  return step?.kind === 101 && (item.kind === "inbox" || !!step.items[0]?._task_wake);
}

export const isFinishedClose = (item: Item) => !item.live && messaging.isTerminalMessagingItem(item);
export const localWakeFrame = (sid: string, item: Item) =>
  ({ type: "step", role: "wake", key: `h-${sid}:${item.id}`, text: "Local wake" });

export function ownTurnState(s: Session, items: Item[]) {
  const said = items.findLastIndex(it => it.kind === "user");
  const replied = items.findLastIndex(it => !it.live && (it.kind === "agent" || it.kind === "error"
    || messaging.isUserMessageItem(it) || messaging.isNoReplyItem(it)));
  const lastOpener = items.findLastIndex(it => it.kind === "user" || it.kind === "inbox" || isLocalWake(s, it));
  const opener = items[lastOpener];
  const open = lastOpener >= 0 && !items.slice(lastOpener + 1).some(isFinishedClose);
  const hasActiveUserTurn = open && lastOpener === said;
  const start = said > replied ? said : items.length;
  const pendingWake = open && !opener.live && isLocalWake(s, opener) ? opener : undefined;
  return { hasActiveUserTurn, start, pendingWake };
}

export function stepFrame(s: Session, item: Item, text: string): StepMessage {
  const tool = item.kind === "tool" ? (item.tool?.name ?? null) : null;
  const role = item.kind === "user" ? "user" : tool ? "tool" : "assistant";
  const step: StepMessage = {
    type: "step",
    role,
    tool,
    text: text.slice(0, STEP_LIMIT),
    key: `h-${s.id}:${item.id}`,
  };
  if (role === "user" && item.message_id) step.message_id = item.message_id;
  if (role === "user" && item.turn_start === false) step.turn_start = false;
  if (tool && !item.tool?.msg && item.tool?.status !== "running") {
    try {
      const io = s.fullItem(item.id, "board")?.tool?.io;
      if (io && Object.keys(io).length) step.tool_io = io;
    } catch (e) {
      log("step detail unavailable", e);
    }
  }
  return step;
}

export function resolveTurnCwd(rawPath: string, instance: string, repo?: string): string {
  const rawCwd = expandHome(rawPath || "");
  const worktreesPrefix = join(HOME, "worktrees") + sep;
  const isWorktreeTarget = Boolean(repo) || rawCwd.startsWith(worktreesPrefix);
  if (isWorktreeTarget) return rawCwd;
  if (instance && !existsSync(rawCwd)) {
    const ws = join(HOME, "workspace");
    mkdirSync(ws, { recursive: true });
    return ws;
  }
  mkdirSync(rawCwd, { recursive: true });
  try { return realpathSync(rawCwd); } catch { return rawCwd; }
}

export function postEngineFor(eng: string): string | null {
  if (eng === "claude-code") return "claude";
  if (
    eng === "claude" ||
    eng === "codex" ||
    eng.startsWith("claude-") ||
    eng.startsWith("codex-") ||
    eng.startsWith("antigravity-")
  ) {
    return eng;
  }
  return null;
}

export function buildOfferedEngines(unified: EngineMetaEntry[]): Record<string, EngineInfo> {
  const found: Record<string, EngineInfo> = {};
  const hasAgy = existsSync(join(HOME, ".local", "bin", "agy"));
  const hasClaude = existsSync(join(HOME, ".local", "bin", "claude"));
  const hasCodex =
    existsSync(join(HOME, ".local", "share", "agentix", "codex-acp", "node_modules", ".bin", "codex-acp")) ||
    existsSync(join(HOME, ".local", "bin", "codex"));

  const extra = (eng: EngineMetaEntry): Record<string, unknown> => {
    const ex: Record<string, unknown> = {};
    if (eng.family) ex.family = eng.family;
    if (eng.account_id) ex.account_id = eng.account_id;
    if (eng.email) ex.email = eng.email;
    if (eng.name) ex.label = eng.name;
    return ex;
  };

  for (const eng of unified) {
    const eid = String(eng.id || "");
    if (!eid) continue;
    let fam = String(eng.family || "").trim().toLowerCase();
    if (!fam) {
      fam = eid.startsWith("claude") ? "claude-code" : eid.startsWith("codex") ? "codex" : "antigravity";
    }
    const modelsRaw = Array.isArray(eng.models) ? eng.models : [];
    const listed = modelsRaw.map((m) => String((m as Record<string, unknown>)?.id || "")).filter(Boolean);
    if (listed.length) {
      const preferred =
        eng.model && eng.model !== "default" && listed.includes(eng.model)
          ? eng.model
          : (fam === "claude-code" ? (listed.find((m) => m === "opus@high") || listed.find((m) => m === "opus")) : undefined) ||
            eng.model ||
            listed[0];
      found[eid] = { models: listed, default: preferred, ...extra(eng) } as EngineInfo;
    } else if (fam === "antigravity" && hasAgy) {
      found[eid] = { ...FALLBACK_ENGINES.antigravity, ...extra(eng) } as EngineInfo;
    } else if (fam === "claude-code" && hasClaude) {
      const fallback = FALLBACK_ENGINES["claude-code"];
      const preferred = eng.model && eng.model !== "default" ? eng.model : fallback.default;
      const models = fallback.models.includes(preferred) ? fallback.models : [...fallback.models, preferred];
      found[eid] = { ...fallback, models, default: preferred, ...extra(eng) } as EngineInfo;
    } else if (fam === "codex" && hasCodex) {
      found[eid] = { ...FALLBACK_ENGINES.codex, ...extra(eng) } as EngineInfo;
    }
  }
  return found;
}

export function runBootstrapRefresh(version: number | null): Promise<void> {
  const python = existsSync("/usr/bin/python3") ? "/usr/bin/python3" : "python3";
  return new Promise<void>((resolve) => {
    const proc = spawn(python, [BOOTSTRAP_PATH, "--refresh"], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    proc.stdout.on("data", (d) => { out += d; });
    proc.stderr.on("data", (d) => { err += d; });
    const timer = setTimeout(() => { proc.kill("SIGKILL"); }, 900_000);
    proc.on("close", (code) => {
      clearTimeout(timer);
      const lines = (out || err).trim().split("\n").filter(Boolean);
      const last = lines[lines.length - 1] || "ok";
      if (code !== 0) log(`environment reconcile v${version} failed (${code}):`, last);
      else log(`environment reconcile v${version}:`, last);
      resolve();
    });
    proc.on("error", (e) => {
      clearTimeout(timer);
      log(`environment reconcile v${version} failed:`, e);
      resolve();
    });
  });
}

export function identify(store: Store, turns: Map<string, TurnState>, m: Extract<HubMessage, { type: "whose" }>): RunnerMessage {
  let answer: Record<string, unknown> = {};
  try {
    answer = store.whose(m.conversation_id ?? null, m.tool_use_id ?? null, m.nonce ?? null);
    const sid = answer.session_id ? String(answer.session_id) : null;
    if (!answer.agent && sid) {
      for (const [name, t] of turns) {
        if (t.sessionId === sid) {
          answer.agent = name;
          break;
        }
      }
    }
    if (!answer.cwd && !answer.agent) answer = {};
  } catch (e) {
    log("whose failed", e);
  }
  const payload: Record<string, unknown> = { type: "whose_answer", id: m.id };
  for (const [k, v] of Object.entries(answer)) if (v) payload[k] = v;
  return payload as RunnerMessage;
}
