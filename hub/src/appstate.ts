// The Hub owns and validates app settings such as display switches and voice.
// The local engine receives a copy on startup and when preferences change.

import { type Lang, LANGS } from "@agentix/protocol";
import type { Row, Sql } from "./board";
import type { StoredUsage } from "./usage";

/** The app's own settings every device shares (Settings > General and Display). A value is one of `options` when
 *  given, else a switch. The defaults are the app's own (SettingsView.swift). Appearance stays on each device:
 *  shared, two devices with different local values pushed it back and forth every second. */
export const APP_PREFS: Record<string, { label: string; default: unknown; options?: unknown[] }> = {
  textScale: { label: "Text Size", default: 1.0, options: [0.85, 0.92, 1.0, 1.08, 1.16, 1.25, 1.35] },
  hideThinking: { label: "Hide Thinking", default: true },
  showEvents: { label: "Show Events", default: false },
  hideRevive: { label: "Hide Revive Messages", default: false },
  showAgentMessages: { label: "Show Agent Messages", default: false },
  sendAudioAttachment: { label: "Send Audio as Attachment", default: false },
};

/** A setting's value as stored, or an error naming what it takes. */
export function appPref(key: string, value: unknown): unknown {
  const spec = APP_PREFS[key];
  if (!spec) throw new RangeError(`there is no app setting ${key}`);
  if (!spec.options) return Boolean(value);
  const option = typeof value === "number" ? spec.options.find((o) => o === value) : undefined;
  if (option === undefined) throw new TypeError(`${key} must be one of ${spec.options.join(", ")}`);
  return option;
}

export interface OnboardingState {
  completed: boolean;
  skipped?: boolean;
  completed_at?: number;
  setup_agent?: string;
  setup_channel?: string;
  setup_agents?: string[];
  setup_channels?: string[];
  goals?: string[];
  person_name?: string;
  person_lang?: Lang;
}

export class AppState {
  constructor(private sql: Sql) {
    sql.exec("CREATE TABLE IF NOT EXISTS app_state (key TEXT PRIMARY KEY, body TEXT NOT NULL)");
  }

  private read(key: string): unknown {
    const row = this.sql.exec("SELECT body FROM app_state WHERE key = ?", key).toArray()[0] as Row | undefined;
    return row ? JSON.parse(String(row.body)) : undefined;
  }

  private write(key: string, value: unknown): void {
    this.sql.exec("INSERT OR REPLACE INTO app_state (key, body) VALUES (?, ?)", key, JSON.stringify(value));
  }

  homeAgent(): string | undefined {
    const value = this.read("home_agent");
    return typeof value === "string" ? value : undefined;
  }

  setHomeAgent(name: string): void {
    this.write("home_agent", name);
  }

  onboarding(): OnboardingState | undefined {
    const value = this.read("onboarding");
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
    const obj = value as Partial<OnboardingState>;
    if (typeof obj.completed !== "boolean") return undefined;
    const strings = (raw: unknown): string[] | undefined => {
      if (!Array.isArray(raw)) return undefined;
      const out = raw.filter((item): item is string => typeof item === "string" && item.length > 0);
      return out.length ? out : undefined;
    };
    const setupAgents = strings(obj.setup_agents);
    const setupChannels = strings(obj.setup_channels);
    return {
      completed: obj.completed,
      ...(obj.skipped === true ? { skipped: true } : {}),
      ...(typeof obj.completed_at === "number" ? { completed_at: obj.completed_at } : {}),
      ...(typeof obj.setup_agent === "string" && obj.setup_agent ? { setup_agent: obj.setup_agent } : {}),
      ...(typeof obj.setup_channel === "string" && obj.setup_channel ? { setup_channel: obj.setup_channel } : {}),
      ...(setupAgents ? { setup_agents: setupAgents } : {}),
      ...(setupChannels ? { setup_channels: setupChannels } : {}),
      ...(Array.isArray(obj.goals) ? { goals: obj.goals.filter((g): g is string => typeof g === "string") } : {}),
      ...(typeof obj.person_name === "string" && obj.person_name ? { person_name: obj.person_name } : {}),
      ...(LANGS.includes(obj.person_lang as Lang) ? { person_lang: obj.person_lang as Lang } : {}),
    };
  }

  setOnboarding(state: OnboardingState): void {
    this.write("onboarding", state);
  }

  /** The most recent local engine identity. */
  defaultMachine(): string | undefined {
    const value = this.read("default_machine");
    return typeof value === "string" ? value : undefined;
  }

  setDefaultMachine(machine: string): void {
    if (this.defaultMachine() !== machine) this.write("default_machine", machine);
  }

  /** Last merged `/v1/usage` snapshot across accounts for all app clients. */
  usageCache(): StoredUsage | undefined {
    const value = this.read("usage_cache");
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
    const obj = value as Partial<StoredUsage>;
    if (typeof obj.at !== "number" || !obj.accounts || typeof obj.accounts !== "object") return undefined;
    return {
      at: obj.at,
      accounts: obj.accounts as StoredUsage["accounts"],
    };
  }

  setUsageCache(cache: StoredUsage): void {
    this.write("usage_cache", cache);
  }

  /** The settings someone has set, those that are still settings and hold a value they take. */
  prefs(): Record<string, unknown> | undefined {
    const value = this.read("prefs");
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
    const out: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(value)) {
      try { out[key] = appPref(key, v); } catch { /* dropped or changed since */ }
    }
    return out;
  }

  /** `POST /v1/prefs`: unknown keys and values are skipped (an older or newer app), or refused when `strict` (an
   *  agent's call). Answers every setting someone has set, as the runners did. */
  setPrefs(body: unknown, strict = false): Record<string, unknown> {
    const prefs = { ...(this.prefs() ?? {}) };
    if (body && typeof body === "object" && !Array.isArray(body)) {
      for (const [key, value] of Object.entries(body)) {
        try { prefs[key] = appPref(key, value); } catch (error) { if (strict) throw error; }
      }
    }
    this.write("prefs", prefs);
    return prefs;
  }

  /** Whether the `settings` tool's `key` is one of these. */
  static owns(key: string): boolean {
    return key in APP_PREFS;
  }

  /** These settings as rows of the `settings` tool (and `GET /v1/control`). */
  rows(): Row[] {
    const prefs = this.prefs() ?? {};
    return Object.entries(APP_PREFS).map(([key, spec]) => ({
      key, group: "App", label: spec.label, value: key in prefs ? prefs[key] : spec.default,
      ...(spec.options ? { options: spec.options } : {}),
    }));
  }

  /** `POST /v1/control` for one of these: the row as it is now, and what the local engine should apply. */
  change(key: string, value: unknown): { row: Row; path: string; body: unknown } {
    const prefs = this.setPrefs({ [key]: value }, true);
    const body = { [key]: prefs[key] };
    const path = "/v1/prefs";
    return { row: this.rows().find((r) => r.key === key)!, path, body };
  }
}
