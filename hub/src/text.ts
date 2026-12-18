// Pure helpers: names, channels, mentions, engine/model spellings, plain-text helpers.

/** The one person the board works for: the only sender whose words carry authority (`cited from`, `subscribe
 *  from`). A deployment sets it once at startup (the Cloudflare one from PERSON in wrangler.jsonc, the Node host
 *  from --user/--name/--pronoun). */
export const person = { id: "user", name: "the user", Name: "The user", he: "they", him: "them", his: "their", lang: "en" };

/** The board's own notices in the person's language: Chinese (`zh`) or English. */
export const say = (zh: string, en: string): string => (person.lang === "zh" ? zh : en);

/** `pronoun` is he, she or they; `Name` is `name` for the start of a sentence ("the user" → "The user"). */
export function setPerson(id: string, name: string, pronoun = "they", lang = "en"): void {
  const forms: Record<string, [string, string, string]> = { he: ["he", "him", "his"], she: ["she", "her", "her"], they: ["they", "them", "their"] };
  const [he, him, his] = forms[pronoun] ?? forms.they;
  Object.assign(person, { id: id.toLowerCase(), name, Name: name.charAt(0).toUpperCase() + name.slice(1), he, him, his, lang: lang === "zh" ? "zh" : "en" });
}

/** Sets the person from a deployment's "<id>/<name>/<pronoun>/<lang>" (PERSON in wrangler.jsonc). */
export function setPersonFrom(spec: string | undefined): void {
  if (!spec) return;
  const [id, name, pronoun, lang] = spec.split("/");
  setPerson(id, name || id, pronoun, lang);
}

const RESERVED_NAMES = new Set(["all", "agentix", "system", "none", "toplevel"]);
/** Names no agent may take: the person's id and the board's own words. */
export const RESERVED = { has: (name: string) => name === person.id || RESERVED_NAMES.has(name) };

export function slug(text: string): string {
  const s = text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24).replace(/-+$/, "");
  return s;
}

/** `base`, or base-2, base-3 … when taken. */
export function uniqueName(base: string, taken: (name: string) => boolean): string {
  let name = slug(base) || "agent";
  if (!/^[a-z0-9]/.test(name)) name = "a" + name;
  if (!taken(name) && !RESERVED.has(name)) return name;
  for (let i = 2; ; i++) {
    const candidate = `${name.slice(0, 24 - String(i).length - 1)}-${i}`;
    if (!taken(candidate)) return candidate;
  }
}

/** A channel's id (letters, digits, - _ .), or null. Channels are flat; a leading / or # is ignored. */
export function channelOf(text: string): string | null {
  const s = text.trim().replace(/^[/#]/, "");
  return /^[A-Za-z0-9][A-Za-z0-9_.-]{0,39}$/.test(s) ? s : null;
}

/** The names a post calls on: @name not glued to a word, an address or a path before it. */
export function mentions(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/(^|[^A-Za-z0-9_./@-])@([a-z0-9][a-z0-9_-]*)/g)) {
    const name = m[2].replace(/[-_]+$/, "");
    if (!out.includes(name)) out.push(name);
  }
  return out;
}

export interface EngineInfo {
  models: string[];
  default: string;
  family?: string;
  account_id?: string;
  email?: string;
  label?: string;
}
export interface Model { engine: string; model: string }

/** "model", "engine/model" or "engine" against the caller's own engine. */
export function parseModel(input: string | undefined, own: Model | null, engines: Record<string, EngineInfo>): Model | string {
  const text = (input ?? "").trim();
  if (!text) return own ?? "model is required: write engine/model";
  if (text in engines) return { engine: text, model: engines[text].default };
  const slash = text.indexOf("/");
  if (slash > 0) {
    const engine = text.slice(0, slash), model = text.slice(slash + 1);
    if (!(engine in engines)) return `unknown engine "${engine}"`;
    if (!engines[engine].models.includes(model)) return `engine ${engine} has no model "${model}"`;
    return { engine, model };
  }
  if (!own) return "model needs an engine: write engine/model";
  if (!(own.engine in engines) || !engines[own.engine].models.includes(text)) return `engine ${own.engine} has no model "${text}"`;
  return { engine: own.engine, model: text };
}

/** Canonical engine family for a slot/engine id: prefers explicit `family` reported by the runner,
 *  falling back to prefix matching for older runners. */
export function engineFamily(engine: string, engines?: Record<string, EngineInfo>): string {
  const declared = engines?.[engine]?.family?.trim().toLowerCase();
  if (declared) {
    if (declared === "claude" || declared === "claude-code") return "claude-code";
    if (declared === "agy" || declared === "antigravity") return "antigravity";
    if (declared === "codex") return "codex";
    return declared;
  }
  if (engine === "claude" || engine === "claude-code" || engine.startsWith("claude-code-")) return "claude-code";
  if (engine === "agy" || engine === "antigravity" || engine.startsWith("antigravity-")) return "antigravity";
  if (engine === "codex" || engine.startsWith("codex-")) return "codex";
  return engine;
}

/** Two engines belong to the same family when they share transcripts on disk and can resume in place:
 *  the accounts of one engine (`claude-code` / `claude-code-2`, `antigravity` / `antigravity-2`).
 *  Switching within a family keeps the agent's conversation; across families it gets a new one. */
export function sameEngineFamily(a: string, b: string, engines?: Record<string, EngineInfo>): boolean {
  if (a === b) return true;
  return engineFamily(a, engines) === engineFamily(b, engines);
}

export function cut(text: string, limit: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= limit ? flat : `${flat.slice(0, limit)} … (cut, ${text.length} characters in full)`;
}

export function stamp(ts: number): string {
  return new Date(ts + 8 * 3600_000).toISOString().slice(0, 16).replace("T", " ");
}

/** `find`'s answer, asked again after each of `delays` (ms) while it has none. */
export async function retried<T>(find: () => Promise<T | undefined>, delays: number[], sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))): Promise<T | undefined> {
  let found = await find();
  for (const ms of delays) {
    if (found) break;
    await sleep(ms);
    found = await find();
  }
  return found;
}
