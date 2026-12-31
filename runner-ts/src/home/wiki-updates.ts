// This cursor is independent of the immutable prompt snapshot. Only paths and
// digests are persisted, never tool arguments or the new contents.
import { createHash } from "node:crypto";
import { readFileSync, lstatSync } from "node:fs";
import { join } from "node:path";
import { readObject, writeAtomic } from "../env/fsx";
import { STATE } from "../env/paths";
import { checkedPath, claudeFilter, hasWiki, RESIDENT, wikiRoot, type WikiEngine } from "./wiki";

const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const cursor = (state: string, sid: string) => join(state, "wiki-reads", hash(sid)+".json");
const resident = (name: string) => RESIDENT.some(n => n === name);

export function rememberReads(sid: string, pages: { path: string; content: string }[], state = STATE) {
  if (!sid || !pages.length) return;
  const file = cursor(state, sid);
  const seen = readObject(file);
  for (const page of pages) if (!resident(page.path)) seen[page.path] = hash(page.content);
  writeAtomic(file, JSON.stringify(seen), 0o600);
}

// Only inspect input paths on read tools. Shell commands may also name Wiki
// files explicitly. Never evaluate a command or resolve paths outside the Wiki.
export function trackWikiRead(sid: string, update: Record<string, unknown>) {
  if (update.status === "failed" || !sid) return;
  const input = (update.rawInput ?? update.input) as Record<string, unknown> | undefined;
  if (!input) return;
  const names = new Set<string>();
  const root = wikiRoot();
  const add = (path: string) => {
    for (const prefix of [root+"/", "~/personal-wiki/", "$HOME/personal-wiki/"]) {
      if (path.startsWith(prefix)) names.add(path.slice(prefix.length));
    }
  };
  if (update.kind === "read" || /^(Read|read_file|view_file)\b/i.test(String(update.title))) {
    const path = input.file_path ?? input.path ?? input.Path ?? input.AbsolutePath;
    if (typeof path === "string") add(path);
  }
  const command = input.command ?? input.cmd ?? input.CommandLine;
  if (typeof command === "string" && command.includes("personal-wiki/")) {
    for (const match of command.matchAll(/[^\s"'|;&()]+\/personal-wiki\/[^\s"'|;&()]+\.md\b/g)) add(match[0]);
  }
  if (!names.size || !hasWiki() || lstatSync(root).isSymbolicLink()) return;
  const pages = [];
  for (const path of names) {
    try {
      if (resident(path)) continue;
      const file = checkedPath(root, path);
      if (lstatSync(file).isFile()) pages.push({ path, content: readFileSync(file,"utf8") });
    } catch { /* Ignore unresolvable paths. */ }
  }
  rememberReads(sid, pages);
}

export function memoryUpdates(home: string, state: string, engine: WikiEngine, sid: string) {
  const root = wikiRoot(home);
  if (!sid || !hasWiki(home) || lstatSync(root).isSymbolicLink()) return;
  const dir = join(state,"wiki-snapshots");
  const entry = readObject(join(dir,"sessions.json"))[sid] as { sha?: string; engine?: string } | undefined;
  const file = cursor(state, sid);
  const seen = readObject(file);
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
  const shown = JSON.stringify(names.slice(0,8)).replace(/[<>&\u2028\u2029]/g, c => "\\u"+c.charCodeAt(0).toString(16).padStart(4,"0"));
  return {
    text: `<memory_updates>Wiki changed. Re-read relevant files: ${shown}${names.length > 8 ? " and "+(names.length-8)+" more" : ""}</memory_updates>`,
    accepted() {
      writeAtomic(file, JSON.stringify({ ...readObject(file), ...changes }), 0o600);
    },
  };
}
