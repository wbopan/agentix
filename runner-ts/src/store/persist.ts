// State cache loading/saving, organization metadata, and engines catalog for Store.
// Extracted from store/index.ts to keep modules cohesive and under 1,000 LOC.

import { type EngineInfo } from "@agentix/protocol";
import { agyAccounts } from "../engines/agy";
import { claudeAccount, claudeAccounts, claudeFamily, claudeGateway, gatewayModel, gatewayModels } from "../engines/claude";
import { type Item } from "../transcript/shape";
import { CODEX_DEFAULT_MODEL, codexAccounts, codexCuratedModels } from "../engines/codex";
import { modelId } from "../engines/common";
import { readJson, writeJsonAtomic } from "../env/fsx";
import { log } from "../env/log";
import { r2State } from "../sync/state";
import { type Store } from "./index";

export interface AgySessionRec {
  account?: string;
  last_host?: number;
  stale_hosts?: number[];
  [k: string]: unknown;
}

export interface ClaudeSessionRec {
  cwd?: string;
  created?: number;
  account?: string;
  model?: string;
  [k: string]: unknown;
}

export interface CodexSessionRec {
  cwd?: string;
  created?: number;
  nonce?: string;
  account?: string;
  model?: string;
  [k: string]: unknown;
}

export interface OrgSessionRec {
  title?: string;
  shape?: string;
  color?: string;
  model?: string;
  [k: string]: unknown;
}

export function loadStoreCaches(store: Store): void {
  const mc = readJson<Record<string, unknown> | null>(store.stateFile("models.json"), null);
  if (mc && typeof mc === "object") {
    if (Array.isArray(mc.models)) store.models = mc.models;
    if (typeof mc.model === "string") store.defaultModel = mc.model;
  }

  const org = readJson<Record<string, unknown> | null>(store.stateFile("organize.json"), null);
  if (org && typeof org === "object" && org.sessions && typeof org.sessions === "object") {
    store.org = { sessions: { ...(org.sessions as Record<string, OrgSessionRec>) } };
  }

  const saved = readJson<Record<string, unknown> | null>(store.stateFile("board.json"), null);
  if (saved && typeof saved === "object") {
    for (const [k, v] of Object.entries((saved.agents as Record<string, unknown>) || {})) {
      if (typeof v === "string" && !v.includes("://")) store.board.set(k, v);
    }
    for (const [k, v] of Object.entries((saved.names as Record<string, unknown>) || {})) {
      if (typeof v === "string") store.boardNames.set(k, v);
    }
    for (const [k, v] of Object.entries((saved.labels as Record<string, unknown>) || {})) {
      if (typeof v === "string") store.boardLabels.set(k, v);
    }
    for (const [k, v] of Object.entries((saved.wakes as Record<string, unknown>) || {})) {
      if (typeof v === "number") store.boardWakes.set(k, v);
    }
    for (const [k, v] of Object.entries((saved.wake_titles as Record<string, unknown>) || {})) {
      if (typeof v === "string") store.boardWakeTitles.set(k, v);
    }
    for (const [k, v] of Object.entries((saved.notify as Record<string, unknown>) || {})) {
      store.boardNotify.set(k, Boolean(v));
    }
    for (const sid of (Array.isArray(saved.explicit) ? saved.explicit : [])) {
      if (typeof sid === "string" && sid) store.boardExplicit.add(sid);
    }
    for (const sid of (Array.isArray(saved.explicit_origin) ? saved.explicit_origin : [])) {
      if (typeof sid === "string" && sid) store.boardExplicitOrigin.add(sid);
    }
    store.boardExplicitDefault = Boolean(saved.explicit_default);
  }

  const agyLoaded = readJson<Record<string, AgySessionRec> | null>(store.stateFile("agy.json"), null);
  if (agyLoaded && typeof agyLoaded === "object" && !Array.isArray(agyLoaded)) {
    for (const entry of Object.values(agyLoaded)) {
      if (entry && typeof entry === "object") {
        const lh = entry.last_host;
        const sh = entry.stale_hosts;
        if (lh && Array.isArray(sh) && sh.includes(lh)) {
          const cleaned = sh.filter((p) => p !== lh);
          if (cleaned.length) entry.stale_hosts = cleaned;
          else delete entry.stale_hosts;
        }
      }
    }
    store.agy = agyLoaded;
  }

  const claudeLoaded = readJson<Record<string, ClaudeSessionRec> | null>(store.stateFile("claude.json"), null);
  if (claudeLoaded && typeof claudeLoaded === "object" && !Array.isArray(claudeLoaded)) {
    store.claude = claudeLoaded;
  }
  const cmc = readJson<Record<string, unknown> | null>(store.stateFile("claude-models.json"), null);
  if (cmc && typeof cmc === "object") {
    if (Array.isArray(cmc.models)) store.claudeModels = cmc.models;
    if (typeof cmc.model === "string") store.learnedClaude = cmc.model;
  }

  const codexLoaded = readJson<Record<string, CodexSessionRec> | null>(store.stateFile("codex.json"), null);
  if (codexLoaded && typeof codexLoaded === "object" && !Array.isArray(codexLoaded)) {
    store.codex = codexLoaded;
    for (const [sid, entry] of Object.entries(store.codex)) {
      if (entry && typeof entry === "object" && entry.nonce) {
        store.codexNonces.set(String(entry.nonce), sid);
      }
    }
  }
  const xmc = readJson<Record<string, unknown> | null>(store.stateFile("codex-models.json"), null);
  if (xmc && typeof xmc === "object") {
    if (Array.isArray(xmc.models) && xmc.models.length) store.codexModels = xmc.models;
    if (typeof xmc.model === "string" && xmc.model) store.codexDefault = xmc.model;
  }
}

export function saveStoreBoardSessions(store: Store): void {
  try {
    writeJsonAtomic(store.stateFile("board.json"), {
      agents: Object.fromEntries(store.board),
      names: Object.fromEntries(store.boardNames),
      labels: Object.fromEntries(store.boardLabels),
      wakes: Object.fromEntries(store.boardWakes),
      wake_titles: Object.fromEntries(store.boardWakeTitles),
      notify: Object.fromEntries(store.boardNotify),
      explicit: [...store.boardExplicit].sort(),
      explicit_origin: [...store.boardExplicitOrigin].sort(),
      explicit_default: store.boardExplicitDefault,
    });
    store.boardSavePending = false;
  } catch (e: unknown) {
    if (!(e as NodeJS.ErrnoException)?.syscall && (e as NodeJS.ErrnoException)?.code !== "ENOSPC") throw e;
    store.boardSavePending = true;
    log("board cache save failed", e);
  }
}

export function saveStoreOrg(store: Store): void {
  const cleaned: Record<string, Record<string, unknown>> = {};
  for (const [k, v] of Object.entries(store.org.sessions)) {
    if (v && Object.keys(v).length) cleaned[k] = v;
  }
  store.org.sessions = cleaned;
  writeJsonAtomic(store.stateFile("organize.json"), store.org, 1);
  r2State.saveOrg(buildOrgBlob(store));
}

export function buildOrgBlob(store: Store): Buffer {
  const sortedSessions: Record<string, Record<string, unknown>> = {};
  for (const k of Object.keys(store.org.sessions).sort()) {
    const inner: Record<string, unknown> = {};
    const src = store.org.sessions[k] || {};
    for (const ik of Object.keys(src).sort()) inner[ik] = src[ik];
    sortedSessions[k] = inner;
  }
  return Buffer.from(JSON.stringify({ sessions: sortedSessions }), "utf8");
}

export function restoreStoreOrg(store: Store, org: unknown): void {
  if (!org || typeof org !== "object" || Array.isArray(org)) return;
  const sessions = (org as Record<string, unknown>).sessions;
  if (!sessions || typeof sessions !== "object" || Array.isArray(sessions)) return;
  store.org = { sessions: { ...(sessions as Record<string, Record<string, unknown>>) } };
  writeJsonAtomic(store.stateFile("organize.json"), store.org, 1);
  for (const s of store.sessions.values()) s.dirty = true;
  store.resetListSent();
  store.emitList();
}

export interface EngineMetaEntry {
  id: string;
  family: string;
  account_id: string;
  name: string;
  email: string;
  models: unknown[];
  model: string | null;
}

export function claudeModelsForAccount(store: Store, account?: string | null): Item[] | null {
  const acc = claudeAccount(account, { state: store.stateDir });
  return claudeGateway(acc) ? gatewayModels(acc) : store.claudeModels;
}

export function claudeDefaultForAccount(store: Store, account?: string | null): string | null {
  const acc = claudeAccount(account, { state: store.stateDir });
  return claudeGateway(acc) ? gatewayModel(null) : store.claudeDefault;
}

export function buildClaudeEnginesMeta(store: Store): EngineMetaEntry[] {
  const models = store.claudeModels || [];
  const def = store.claudeDefault;
  return claudeAccounts({ state: store.stateDir }).map((a) => {
    const gw = claudeGateway(a);
    return {
      id: a.slot,
      family: claudeFamily(a),
      account_id: a.id || "",
      name: a.ui_name || a.label,
      email: a.email || "",
      models: gw ? gatewayModels(a) : models,
      model: gw ? modelId("opus", "high") : def,
    };
  });
}

export function buildAgyEnginesMeta(store: Store): EngineMetaEntry[] {
  const models = store.models || [];
  const def = store.defaultModel;
  return agyAccounts().map((a) => ({
    id: a.slot,
    family: "antigravity",
    account_id: a.id || "",
    name: a.ui_name || a.label,
    email: a.email || "",
    models,
    model: def,
  }));
}

export function buildCodexEnginesMeta(store: Store): EngineMetaEntry[] {
  const models = store.codexModels?.length ? store.codexModels : codexCuratedModels();
  const def = store.codexDefault || CODEX_DEFAULT_MODEL;
  return codexAccounts().map((a) => ({
    id: a.slot,
    family: "codex",
    account_id: a.id || "",
    name: a.ui_name || a.label,
    email: a.email || "",
    models,
    model: def,
  }));
}

/** Reference EngineInfo from @agentix/protocol so runner engine catalog stays aligned with Hub protocol. */
export function toProtocolEngineInfo(entry: EngineMetaEntry): EngineInfo {
  const models = (entry.models || [])
    .map((m) => (typeof m === "string" ? m : String((m as Record<string, unknown>)?.id || "")))
    .filter(Boolean);
  return {
    models,
    default: entry.model || models[0] || "",
    family: entry.family,
    ...(entry.name ? { name: entry.name } : {}),
  };
}
