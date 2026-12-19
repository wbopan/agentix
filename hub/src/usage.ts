// Settings > Usage across every online machine: merges each machine's Claude and Antigravity
// accounts so a healthy OAuth login wins over a setup-token 429, keeps accounts from machines
// that are asleep (last valid snapshot, up to 24 h), and caches the merged response in Hub
// so multiple Apple devices do not hammer /api/oauth/usage (2026-12-04, usage-429).

import type { Row } from "./board";

export interface UsageLimit {
  id: string;
  title: string;
  remaining: number;
  reset?: number | null;
  key: boolean;
  disabled?: boolean;
}

export interface UsageAccount {
  name: string;
  /** Canonical account id from the unified registry (e.g. `agy:alice`, `claude:alice-work`). */
  account_id?: string | null;
  /** Engine slot id on the runner (e.g. `antigravity-2`, `claude-code`). */
  slot?: string | null;
  /** Which engine the account belongs to. */
  kind?: "claude" | "antigravity" | string | null;
  email?: string | null;
  plan?: string | null;
  limits: UsageLimit[];
  note?: string | null;
  error?: string | null;
  updated?: number;
  stale?: boolean;
}

export interface UsagePayload {
  accounts: UsageAccount[];
}

export interface StoredUsageAccount {
  account: UsageAccount;
  savedAt: number;
  /** The machines that reported this account. Once every one of them answers without it, it was
   *  switched or signed out there and is dropped, instead of lingering 24 h as a "sleeping" account
   *  (app-bugs#391: the cloud's codex slot moved to another login and the old one showed twice).
   *  Missing on snapshots saved before 2026-12-13; those just expire. */
  machines?: string[];
}

export interface StoredUsage {
  at: number;
  accounts: Record<string, StoredUsageAccount>;
}

export const USAGE_CACHE_MS = 60_000;
export const USAGE_STALE_MAX_MS = 24 * 60 * 60 * 1000;

export function isAntigravity(a: UsageAccount): boolean {
  return a.kind === "antigravity";
}

export function isCodex(a: UsageAccount): boolean {
  return a.kind === "codex";
}

function isAntigravityKey(key: string): boolean {
  return key.startsWith("antigravity:");
}

function isCodexKey(key: string): boolean {
  return key.startsWith("codex:");
}

/** One key per real account, so two Antigravity (or two Claude / Codex) logins never fold into one another.
 * Every machine reports the same account under the same key, which is how a sleeping machine's
 * snapshot is recognized and how a healthy login wins over another machine's rate-limited one. */
export function accountKey(a: UsageAccount): string {
  const name = (a.name || "").trim().toLowerCase();
  const email = (a.email || "").trim().toLowerCase();
  if (isAntigravity(a)) {
    if (email) return `antigravity:${email}`;
    if (a.account_id) return `antigravity:${a.account_id.trim().toLowerCase()}`;
    return `antigravity:${name}`;
  }
  if (isCodex(a)) {
    if (email) return `codex:${email}`;
    if (a.account_id) return `codex:${a.account_id.trim().toLowerCase()}`;
    return `codex:${name}`;
  }
  if (email) return `claude:${email}`;
  if (a.account_id) return `claude:${a.account_id.trim().toLowerCase()}`;
  const note = (a.note || "").trim().toLowerCase();
  if (note.includes("@")) return `claude:${note}`;
  return `other:${name}`;
}

function hasLimits(a: UsageAccount | undefined): boolean {
  return Boolean(a && Array.isArray(a.limits) && a.limits.length > 0 && !a.error);
}

function rank(a: UsageAccount): number {
  if (hasLimits(a) && !a.stale) return 3;
  if (hasLimits(a)) return 2;
  if (!a.error) return 1;
  return 0;
}

function isUnsignedPlaceholder(a: UsageAccount): boolean {
  return !((a.note || "").trim()) && a.error === "Claude Code is not signed in";
}

function isTransientError(error: string | null | undefined): boolean {
  if (!error) return false;
  return /\b(429|5\d\d)\b|unreachable|unavailable/i.test(error);
}

function isDefaultAgy(a: UsageAccount): boolean {
  const id = a.account_id?.trim().toLowerCase();
  return isAntigravity(a) && (id ? id === "agy:default" : a.name.trim().toLowerCase() === "antigravity");
}

// Old single-login runners have no email. Only suppress a default in the response when
// both independent Gemini windows identify one match (or when gemini-5h is disabled on both
// because the weekly limit hit 0% and gemini-weekly uniquely matches). Keep snapshots separate
// so a later switch or sign-out never inherits a guessed identity or machine membership.
function foldLegacyAgy(rows: Map<string, UsageAccount>, snapshots: StoredUsage["accounts"]): void {
  const limit = (a: UsageAccount, id: string) => a.limits.find(l => l.id === id);
  const reset = (a: UsageAccount, id: string) => limit(a, id)?.reset;
  const named = [...rows.entries()].filter(([, a]) => isAntigravity(a) && a.email?.trim() && hasLimits(a));
  for (const [key, a] of rows) {
    if (!isDefaultAgy(a) || a.email?.trim() || !hasLimits(a)) continue;
    const week = reset(a, "gemini-weekly");
    const hoursLim = limit(a, "gemini-5h");
    const hoursDisabled = Boolean(hoursLim?.disabled);
    const hours = hoursLim?.reset;
    if (!week || week <= 0) continue;
    if (!hoursDisabled && (!hours || hours <= 0)) continue;
    const matches = named.filter(([, b]) => {
      if (a.plan && b.plan && a.plan !== b.plan) return false;
      if (reset(b, "gemini-weekly") !== week) return false;
      const bh = limit(b, "gemini-5h");
      if (hoursDisabled) return Boolean(bh?.disabled);
      return !bh?.disabled && bh?.reset === hours;
    });
    if (matches.length !== 1) continue;
    const [id, match] = matches[0];
    // Keep both when the same machine reported both entries live (two distinct accounts on one host),
    // but still fold a stale legacy snapshot (e.g. a sleeping machine whose earlier email read failed)
    // into a live named account.
    if (!a.stale && !match.stale && snapshots[key]?.machines?.some(m => snapshots[id]?.machines?.includes(m))) continue;
    if (match.stale && !a.stale) {
      const { stale, ...identity } = match;
      rows.set(id, { ...identity, limits: a.limits, updated: a.updated, plan: a.plan ?? match.plan });
    }
    rows.delete(key);
  }
}

function pickBetter(key: string, current: UsageAccount, candidate: UsageAccount): UsageAccount {
  const diff = rank(candidate) - rank(current);
  if (diff !== 0) return diff > 0 ? candidate : current;
  if (isDefaultAgy(current) !== isDefaultAgy(candidate)) {
    const named = isDefaultAgy(current) ? candidate : current;
    return { ...named, plan: named.plan ?? current.plan ?? candidate.plan };
  }
  if (!isAntigravityKey(key)) {
    const curPlan = Boolean(current.plan);
    const candPlan = Boolean(candidate.plan);
    if (candPlan !== curPlan) return candPlan ? candidate : current;
    if ((candidate.updated ?? 0) > (current.updated ?? 0)) return candidate;
  } else if (!current.plan && candidate.plan) {
    return candidate;
  }
  return current;
}

/** A machine's engine slot (`codex`, `claude-code-2`), or the account name where a runner sends no slot. */
function slotOf(machine: string, a: UsageAccount): string {
  const family = isAntigravity(a) ? "antigravity" : isCodex(a) ? "codex" : "claude";
  return `${machine}\n${family}\n${(a.slot || a.name || "").trim().toLowerCase()}`;
}

function stripError(a: UsageAccount): UsageAccount {
  const { error: _ignored, ...rest } = a;
  return rest;
}

/** Merge `/v1/usage` answers from online runners (in `liveRunners` order) with persisted snapshots. */
export function mergeUsage(
  answers: [string, Row][],
  previous: StoredUsage | undefined,
  nowMs = Date.now(),
): { payload: UsagePayload; stored: StoredUsage } {
  const seen = new Map<string, UsageAccount>();
  // Machines whose answer was a full account list; one that failed, timed out or sent something
  // else is treated like an asleep one, so it never makes an account look signed out.
  const answered = new Set<string>();
  const reporters = new Map<string, Set<string>>();
  // Slots each machine could not read this time (an error row): what it held there stays.
  const unread = new Set<string>();

  for (const [machine, body] of answers) {
    if (!Array.isArray(body?.accounts)) continue;
    answered.add(machine);
    for (const acc of body.accounts as UsageAccount[]) {
      if (!acc || typeof acc.name !== "string") continue;
      const key = accountKey(acc);
      const cur = seen.get(key);
      seen.set(key, cur ? pickBetter(key, cur, acc) : acc);
      if (!reporters.has(key)) reporters.set(key, new Set());
      reporters.get(key)!.add(machine);
      if (!hasLimits(acc)) unread.add(slotOf(machine, acc));
    }
  }
  // Who holds an account now: the machines that just reported it, plus earlier reporters that are
  // asleep or could not read that slot (they may still hold it). The rest answered without it.
  const holders = (key: string, prev: StoredUsageAccount | undefined): string[] => {
    const set = new Set(reporters.get(key) ?? []);
    for (const m of prev?.machines ?? []) {
      if (!answered.has(m) || (prev && unread.has(slotOf(m, prev.account)))) set.add(m);
    }
    return [...set].sort();
  };

  // Re-key persisted snapshots with the current accountKey so snapshots saved under an older
  // keying scheme collapse into the same entry instead of leaking as stale duplicates.
  const prevByKey: Record<string, StoredUsageAccount> = {};
  for (const entry of Object.values(previous?.accounts ?? {})) {
    if (!entry?.account || nowMs - entry.savedAt > USAGE_STALE_MAX_MS || !hasLimits(entry.account)) continue;
    const key = accountKey(entry.account);
    const existing = prevByKey[key];
    if (!existing || entry.savedAt > existing.savedAt) prevByKey[key] = entry;
  }

  const hasRealClaude = [...seen.entries()].some(([k, a]) => !isAntigravityKey(k) && !isCodexKey(k) && !isUnsignedPlaceholder(a))
    || Object.keys(prevByKey).some((k) => !isAntigravityKey(k) && !isCodexKey(k));
  if (hasRealClaude) {
    for (const [k, a] of [...seen.entries()]) {
      if (isUnsignedPlaceholder(a)) seen.delete(k);
    }
  }

  const nextStoredAccounts: Record<string, StoredUsageAccount> = {};
  for (const [key, entry] of Object.entries(prevByKey)) {
    if (seen.has(key) || !entry.machines?.length) {
      nextStoredAccounts[key] = entry;
      continue;
    }
    // Not reported this time: keep it only while one of its machines is asleep.
    const machines = holders(key, entry);
    if (machines.length) nextStoredAccounts[key] = { ...entry, machines };
  }

  const merged = new Map<string, UsageAccount>();
  for (const [key, acc] of seen.entries()) {
    const prev = nextStoredAccounts[key];
    if (hasLimits(acc)) {
      const normalized: UsageAccount = {
        ...stripError(acc),
        plan: acc.plan ?? prev?.account.plan ?? null,
      };
      merged.set(key, normalized);
      nextStoredAccounts[key] = { account: normalized, savedAt: nowMs, machines: holders(key, prev) };
    } else {
      if (prev) nextStoredAccounts[key] = { ...prev, machines: holders(key, prev) };
      merged.set(key, prev && isTransientError(acc.error) ? { ...stripError(prev.account), stale: true } : acc);
    }
  }

  for (const [key, entry] of Object.entries(nextStoredAccounts)) {
    if (!merged.has(key)) {
      merged.set(key, { ...stripError(entry.account), stale: true });
    }
  }

  foldLegacyAgy(merged, nextStoredAccounts);
  const familyRank = (k: string) => (isCodexKey(k) ? 2 : isAntigravityKey(k) ? 1 : 0);
  const accounts = [...merged.entries()]
    .sort(([ka, a], [kb, b]) => {
      const fa = familyRank(ka);
      const fb = familyRank(kb);
      if (fa !== fb) return fa - fb;  // Claude first, then Antigravity, then Codex
      return a.name.localeCompare(b.name);
    })
    .map(([, a]) => a);

  const stored: StoredUsage = { at: nowMs, accounts: nextStoredAccounts };
  return { payload: { accounts }, stored };
}

/** One conversation's metered cost and plugin calls over the window (runner agentuse.py). */
export interface AgentUse {
  id: string;
  name: string;
  engine: string;
  cost: number;
  plugins: [string, number][];
  calls: number;
}

/** Runtime > Usage's agents across machines: a conversation lives on one machine, but the "Other conversations" row
 *  of an engine comes from each, so rows with the same id add up. Costliest first. */
export function mergeAgents(answers: AgentUse[][]): AgentUse[] {
  const rows = new Map<string, AgentUse & { used: Map<string, number> }>();
  for (const list of answers) {
    for (const a of list) {
      if (!a || typeof a.id !== "string") continue;
      const row = rows.get(a.id) ?? { ...a, cost: 0, calls: 0, plugins: [], used: new Map<string, number>() };
      row.cost += Number(a.cost) || 0;
      row.calls += Number(a.calls) || 0;
      for (const [name, n] of a.plugins ?? []) row.used.set(name, (row.used.get(name) ?? 0) + (Number(n) || 0));
      rows.set(a.id, row);
    }
  }
  return [...rows.values()]
    .map(({ used, ...a }) => {
      const top = [...used.entries()].sort((x, y) => y[1] - x[1]);
      return { ...a, cost: Math.round(a.cost * 100) / 100, plugins: top.slice(0, 4) };
    })
    .sort((x, y) => y.cost - x.cost);
}
