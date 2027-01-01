// This cursor is independent of the immutable prompt snapshot. Only paths and
// digests are persisted, never tool arguments or the new contents.
import { createHash } from "node:crypto";
import { readFileSync, lstatSync } from "node:fs";
import { join } from "node:path";
import { readObject, writeAtomic } from "../env/fsx";
import { HOME, STATE } from "../env/paths";
import { checkedPath, claudeFilter, hasWiki, RESIDENT, wikiRoot, type WikiEngine } from "./wiki";

const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const cursor = (state: string, sid: string) => join(state, "wiki-reads", hash(sid)+".json");
const resident = (name: string) => RESIDENT.some(n => n === name);

export function rememberReads(sid: string, pages: { path: string; content: string }[], state = STATE) {
  if (!sid || !pages.length) return;
  const file = cursor(state, sid);
  const seen = readObject(file);
  for (const page of pages) seen[page.path] = hash(page.content);
  writeAtomic(file, JSON.stringify(seen), 0o600);
}

// ACP can send paths at tool start and status alone at completion. Retain
// only Wiki-relative paths, never tool inputs, until the operation finishes.
const pending = new Map<string, Set<string>>();

export function trackWikiRead(sid: string, update: Record<string, unknown>, home = HOME, state = STATE) {
  if (!sid) return;
  const key = update.toolCallId ? JSON.stringify([sid, update.toolCallId]) : "";
  const names = (key && pending.get(key)) || new Set<string>();
  if (key) pending.delete(key);
  if (update.status === "failed" || update.status === "cancelled") return;
  const input = (update.rawInput ?? update.input ?? {}) as Record<string, unknown>;
  const root = wikiRoot(home);
  const add = (path: string) => {
    for (const prefix of [root+"/", "~/personal-wiki/", "$HOME/personal-wiki/"]) {
      if (path.startsWith(prefix)) names.add(path.slice(prefix.length));
    }
  };
  const edit = update.kind === "edit" || /^(Write|Edit|MultiEdit|write_file|edit_file|write_to_file|replace_file_content|multi_replace_file_content)\b/i.test(String(update.title));
  if (edit || update.kind === "read" || /^(Read|read_file|view_file)\b/i.test(String(update.title))) {
    const path = input.file_path ?? input.path ?? input.Path ?? input.AbsolutePath ?? input.TargetFile;
    if (typeof path === "string") add(path);
    if (Array.isArray(update.locations)) {
      for (const location of update.locations) if (typeof location?.path === "string") add(location.path);
    }
  }
  // Some engines send changed file paths only as ACP diffs.
  if (Array.isArray(update.content)) {
    for (const item of update.content) if (item?.type === "diff" && typeof item.path === "string") add(item.path);
  }
  const command = input.command ?? input.cmd ?? input.CommandLine;
  if (typeof command === "string" && command.includes("personal-wiki/")) {
    for (const match of command.matchAll(/[^\s"'|;&()]+\/personal-wiki\/[^\s"'|;&()]+\.md\b/g)) add(match[0]);
  }
  if (!names.size) return;
  if (update.status !== "completed" && (edit || update.status != null || !!key)) {
    if (key) {
      if (pending.size >= 512) pending.delete(pending.keys().next().value!);
      pending.set(key, names);
    }
    return;
  }
  if (!hasWiki(home) || lstatSync(root).isSymbolicLink()) return;
  const pages = [];
  for (const path of names) {
    try {
      const file = checkedPath(root, path);
      if (!lstatSync(file).isFile()) continue;
      let content = readFileSync(file, "utf8");
      if (resident(path)) {
        const entry = readObject(join(state, "wiki-snapshots", "sessions.json"))[sid] as { engine?: string } | undefined;
        if (entry?.engine === "claude") content = claudeFilter()(path, content);
      }
      pages.push({ path, content });
    } catch { /* Ignore unresolvable paths. */ }
  }
  rememberReads(sid, pages, state);
}

export function memoryUpdates(home: string, state: string, engine: WikiEngine, sid: string) {
  const root = wikiRoot(home);
  if (!sid || !hasWiki(home) || lstatSync(root).isSymbolicLink()) return;
  const dir = join(state,"wiki-snapshots");
  const entry = readObject(join(dir,"sessions.json"))[sid] as { sha?: string; engine?: string } | undefined;
  const file = cursor(state, sid);
  const before = readObject(file);
  const seen = { ...before };
  if (entry?.engine === engine && entry.sha && /^[\da-f]{64}$/.test(entry.sha)) {
    const pinned = readObject(join(dir, entry.sha+".json"));
    for (const name of RESIDENT) seen[name] ??= hash(String(pinned[name] ?? ""));
  }
  const changes: Record<string, string> = {};
  const filter = engine === "claude" ? claudeFilter() : null;
  for (const [name, digest] of Object.entries(seen)) {
    let current = "missing";
    try {
      const path = checkedPath(root, name);
      if (!lstatSync(path).isFile()) continue;
      const text = readFileSync(path, "utf8");
      current = hash(filter && resident(name) ? filter(name,text) : text);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") continue;
    }
    if (digest !== current) changes[name] = current;
  }
  const names = Object.keys(changes);
  if (!names.length) return;
  const shown = names.slice(0, 8);
  const paths = JSON.stringify(shown).replace(/[<>&\u2028\u2029]/g, c => "\\u"+c.charCodeAt(0).toString(16).padStart(4,"0"));
  const remaining = names.length - shown.length;
  return {
    text: `<memory_updates>Wiki changed. Re-read relevant files: ${paths}${remaining ? ` and ${remaining} more` : ""}</memory_updates>`,
    accepted() {
      // A tool may have read or edited the file while this prompt was in flight.
      const latest = readObject(file);
      for (const name of shown) if (latest[name] === before[name]) latest[name] = changes[name];
      writeAtomic(file, JSON.stringify(latest), 0o600);
    },
  };
}
