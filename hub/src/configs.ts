// Named configuration files, kept here with a version each (2026-12-03, cloud-move): the app's Environments page and
// the agents' `configs` tool edit the same file, a runner reads it (`/sync/configs/<name>`) and is told when it
// changes. The first is `environment`, everything a runtime container needs to set itself up; any other name holds
// any JSON object. Each write keeps the one before it, so a bad edit can be taken back.

import { PoliciesConfig, policyDefaults } from "@agentix/protocol";
import type { Row, Sql } from "./board";
import { Refusal } from "./board";

/** How many earlier versions of each file are kept. */
const HISTORY = 50;

export interface ConfigFile { name: string; version: number; body: Record<string, unknown>; updated: number; by: string }

const NAME = /^[a-z][a-z0-9-]{0,39}$/;

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
/** An edit made on an older copy than the one kept. */
export class Conflict extends Refusal {}

const MARKETPLACE_KEY = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** What swarmd checks of `environment`: the machine name and marketplace keys (catching double-escaped keys from
 *  tool serializers that quote hyphenated JSON object keys). The rest of its shape is agreed between the runtime
 *  that applies it and the app that edits it, and kept as given. */
function checkEnvironment(body: Record<string, unknown>): void {
  if (Array.isArray(body.services) && body.services.some(s => isObject(s) && "enabled" in s && typeof s.enabled !== "boolean")) {
    throw new Refusal("environment: services[].enabled must be boolean");
  }
  if ("machine" in body && (typeof body.machine !== "string" || !/^[\w.-]+$/.test(body.machine))) {
    throw new Refusal("environment: machine must be a machine name (letters, digits, . _ -)");
  }
  if ("marketplaces" in body && body.marketplaces !== null && body.marketplaces !== undefined) {
    const m = body.marketplaces;
    if (Array.isArray(m)) {
      for (const entry of m) {
        if (!isObject(entry) || typeof entry.name !== "string" || !MARKETPLACE_KEY.test(entry.name) || typeof entry.repo !== "string" || !entry.repo.trim()) {
          throw new Refusal("environment: marketplaces array entries must be {name, repo} with name matching [a-z0-9._-]+");
        }
      }
    } else if (isObject(m)) {
      for (const [k, v] of Object.entries(m)) {
        if (!MARKETPLACE_KEY.test(k)) {
          throw new Refusal(`environment: marketplaces key ${JSON.stringify(k)} is invalid (must match [a-z0-9._-]+; pass body as a JSON string if your tool quotes hyphenated keys)`);
        }
        if (typeof v !== "string" || !v.trim()) {
          throw new Refusal(`environment: marketplaces[${JSON.stringify(k)}] must be a non-empty repo string`);
        }
      }
    } else {
      throw new Refusal("environment: marketplaces must be an object or [{name, repo}] array");
    }
  }
}

function overrides(body: unknown): Record<string, unknown> {
  const parsed = PoliciesConfig.safeParse(body);
  if (!parsed.success) throw new Refusal("policies: " + parsed.error.issues.map(i => i.path.join(".") + " " + i.message).join(", "));
  return Object.fromEntries(Object.entries(parsed.data).filter(([k, v]) =>
    JSON.stringify(v) !== JSON.stringify(policyDefaults[k as keyof typeof policyDefaults])));
}

export class Configs {
  constructor(private sql: Sql) {
    sql.exec("CREATE TABLE IF NOT EXISTS configs (name TEXT PRIMARY KEY, version INTEGER NOT NULL, body TEXT NOT NULL, updated INTEGER NOT NULL, by TEXT NOT NULL)");
    sql.exec("CREATE TABLE IF NOT EXISTS config_status (name TEXT NOT NULL, machine TEXT NOT NULL, body TEXT NOT NULL, updated INTEGER NOT NULL, PRIMARY KEY (name, machine))");
    sql.exec("CREATE TABLE IF NOT EXISTS config_history (name TEXT NOT NULL, version INTEGER NOT NULL, body TEXT NOT NULL, updated INTEGER NOT NULL, by TEXT NOT NULL, PRIMARY KEY (name, version))");
  }

  private row(r: Row): ConfigFile {
    return { name: String(r.name), version: Number(r.version), body: JSON.parse(String(r.body)), updated: Number(r.updated), by: String(r.by) };
  }

  /** Every file, without its body. */
  list(): Omit<ConfigFile, "body">[] {
    return this.sql.exec("SELECT name, version, updated, by FROM configs ORDER BY name").toArray()
      .map((r: Row) => ({ name: String(r.name), version: Number(r.version), updated: Number(r.updated), by: String(r.by) }));
  }

  get(name: string): ConfigFile | null {
    const r = this.sql.exec("SELECT * FROM configs WHERE name = ?", name).toArray()[0] as Row | undefined;
    if (r) return this.row(r);
    return name === "policies" ? { name, version: 0, updated: 0, body: {}, by: "" } : null;
  }

  /** What a machine reported after applying a file (the version it applied, how each part went). */
  report(name: string, machine: string, body: unknown): void {
    if (!isObject(body)) throw new Refusal("a status is a JSON object");
    this.sql.exec("INSERT OR REPLACE INTO config_status (name, machine, body, updated) VALUES (?, ?, ?, ?)", name, machine, JSON.stringify(body), Date.now());
  }

  /** Each machine's last report on a file. */
  status(name: string): Record<string, Record<string, unknown>> {
    return Object.fromEntries(this.sql.exec("SELECT machine, body, updated FROM config_status WHERE name = ?", name).toArray()
      .map((r: Row) => [String(r.machine), { ...JSON.parse(String(r.body)), reported_at: Number(r.updated) }]));
  }

  /** The earlier versions of a file, the newest first. */
  history(name: string): ConfigFile[] {
    return this.sql.exec("SELECT * FROM config_history WHERE name = ? ORDER BY version DESC", name).toArray().map((r: Row) => this.row(r));
  }

  /** Writes a whole file. With `version`, only over that version: an edit made on an older copy is refused, not lost. */
  put(name: string, body: unknown, by: string, version?: number): ConfigFile {
    if (!NAME.test(name)) throw new Refusal("a config's name is lowercase letters, digits and hyphens, starting with a letter");
    if (!isObject(body)) throw new Refusal(`${name}: a config is a JSON object`);
    if (name === "environment") checkEnvironment(body);
    const normalized = name === "policies" ? overrides(body) : body;
    const now = this.get(name);
    if (version !== undefined && version !== (now?.version ?? 0)) {
      throw new Conflict(`${name} is at version ${now?.version ?? 0}, not ${version}: read it again and apply the change to that`);
    }
    if (now && JSON.stringify(now.body) === JSON.stringify(normalized)) return now;
    if (now) {
      this.sql.exec("INSERT OR REPLACE INTO config_history (name, version, body, updated, by) VALUES (?, ?, ?, ?, ?)", name, now.version, JSON.stringify(now.body), now.updated, now.by);
      this.sql.exec("DELETE FROM config_history WHERE name = ? AND version <= ?", name, now.version - HISTORY);
    }
    const file = { name, version: (now?.version ?? 0) + 1, body: normalized, updated: Date.now(), by };
    this.sql.exec("INSERT OR REPLACE INTO configs (name, version, body, updated, by) VALUES (?, ?, ?, ?, ?)", name, file.version, JSON.stringify(normalized), file.updated, by);
    return file;
  }

  /** Removes a file; its versions stay in the history. */
  delete(name: string): boolean {
    const now = this.get(name);
    if (!now) return false;
    this.sql.exec("INSERT OR REPLACE INTO config_history (name, version, body, updated, by) VALUES (?, ?, ?, ?, ?)", name, now.version, JSON.stringify(now.body), now.updated, now.by);
    this.sql.exec("DELETE FROM configs WHERE name = ?", name);
    return true;
  }

  /** Every file's body, by name: what an export holds and an import takes. */
  export(): Record<string, Record<string, unknown>> {
    return Object.fromEntries(this.sql.exec("SELECT name, body FROM configs ORDER BY name").toArray().map((r: Row) => [String(r.name), JSON.parse(String(r.body))]));
  }

  /** Writes each file of an export; the ones it does not name stay. Returns the files that changed. */
  import(files: unknown, by: string): ConfigFile[] {
    if (!isObject(files)) throw new Refusal("an import is an object of config name to body");
    for (const [name, body] of Object.entries(files)) {
      if (!NAME.test(name) || !isObject(body)) throw new Refusal(`${name}: not a config`);
      if (name === "environment") checkEnvironment(body);
      if (name === "policies") overrides(body);
    }
    const changed: ConfigFile[] = [];
    for (const [name, body] of Object.entries(files)) {
      const before = this.get(name)?.version;
      const file = this.put(name, body, by);
      if (file.version !== before) changed.push(file);
    }
    return changed;
  }
}
