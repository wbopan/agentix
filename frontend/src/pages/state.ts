// The page's state, one plain object the model functions change, and the store React draws it from:
// `render()` draws everything again (synchronously, so the caller can focus or animate what it drew).

import { flushSync } from "react-dom";

export type Any = any; // the hub's JSON, as the runner sends it

export const S = {
  page: "memory" as string, // the Wiki page; "memory" is its name in the bridge and the runner's /v1/memory routes
  platform: "ios",
  narrow: false,
  pushed: false,
  launch: {} as Any,
  // wiki
  tl: null as Any, tlVersion: 0, born: {} as Record<string, Map<string, string>>, files: null as Any[] | null,
  rules: [] as Rule[], instr: {} as Record<string, Instr>, instrError: null as string | null,
  drafts: {} as Record<string, Draft>, memError: null as string | null,
  status: null as Any, statusError: null as string | null, dreamTriggering: false,
  range: null as [string, string] | null, pick: null as string | null, open: new Set<string>(), query: "", searching: false,
  newFile: null as string | null, newRule: null as { name: string; engines: string[] } | null,
  // plugins
  plugins: null as Any[] | null, plugError: null as string | null, plugin: null as string | null,
  details: {} as Record<string, Any>, checking: new Set<string>(),
  // environment (the Repositories and Settings sections; Plugins is the above)
  tab: "usage", env: null as Any, envStatus: null as Any, envError: null as string | null,
  adding: null as string | null, field: null as string | null, secretsEdit: false, reposEdit: false,
  // usage: the accounts' limits (`/v1/usage`) and each agent's share over `usageDays` (`/v1/usage/agents`)
  usage: null as Any, usageError: null as string | null, usageDays: 7, agentUse: {} as Record<number, Any>,
  agentsAll: false, agentUseError: null as string | null,
  // processes: each machine's memory, CPU and disk, and its processes by kind (`/v1/processes`)
  procs: null as Any, procsError: null as string | null, procMachine: null as string | null, procOpen: new Set<string>(),
};

export interface Rule {
  key: string; title: string; path: string; engines: string[]; mounts: string[];
  max: number | null; editable: boolean; deletable: boolean; trigger: string;
}
export interface Instr {
  text: string; max: number | null; editable: boolean; deletable: boolean;
  draft: string | null; state: string; error: string | null;
}
export interface Draft { text: string | null; state: string; baseSha?: string | null }

// ---- Store ------------------------------------------------------------------------------------
let version = 0;
const listeners = new Set<() => void>();
export const subscribe = (fn: () => void) => { listeners.add(fn); return () => listeners.delete(fn); };
export const getVersion = () => version;
export function bump() { version++; for (const fn of listeners) fn(); }

let drawing = 0;
export const whileDrawing = <T>(fn: () => T): T => { drawing++; try { return fn(); } finally { drawing--; } };
// Draws the state now. From inside a draw (an effect), or while CodeMirror is applying an edit, it is
// queued instead: React cannot draw within a draw, and the editor must not be changed mid-update.
export function render() {
  if (drawing) bump();
  else flushSync(bump);
}
