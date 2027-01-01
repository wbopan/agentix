// A deployment's own additions, kept out of this package: an ES module named by $AGENTIX_RUNNER_OVERLAY whose default
// export is an Overlay. Everything is optional; without an overlay the runner has its public defaults.

import { pathToFileURL } from "node:url";
import { diagnostic } from "./env/log";

export type RowHelpers = Record<string, unknown>;
export type RowFormatter = (args: Record<string, unknown>, helpers?: RowHelpers) => [[string, string] | string, string];
export interface Overlay {
  /** Tool rows of the deployment's own plugins: tool name -> formatter. */
  toolRows?: Record<string, RowFormatter>;
  /** Tools whose result names what the arguments only number: tool name -> f(output) -> detail. */
  rowsFromOutput?: Record<string, (output: string) => string>;
  /** Tools whose arguments are rewritten with what the output names. */
  argsFromOutput?: Record<string, (args: Record<string, unknown>, output: string) => Record<string, unknown>>;
  /** Plugin names whose tools read as theirs. */
  plugins?: string[];
  /** Plugin health checks: plugin -> [tool or null for tools/list, args, check(output) -> error or null, seconds]. */
  canaries?: Record<string, [string | null, Record<string, unknown>, ((output: string) => string | null) | null, number]>;
  /** Plugins only gateway Claude accounts get. */
  gatewayPlugins?: string[];
  /** The hub when nothing on the machine names one. */
  hub?: string;
  /** The marketplace the deployment's plugins come from (its agentix plugin is "<marketplace>-agentix"). */
  marketplace?: string;
  wikiOrigin?: string;
  /** Optional local embedding provider for Wiki search, one vector per input. */
  wikiEmbeddings?: (texts: string[], signal: AbortSignal) => Promise<number[][]>;
  /** Stable provider, model and preprocessing revision. Omit to keep vectors in memory only. */
  wikiEmbeddingCacheKey?: string;
  /** More MCP config files (JSON with mcpServers.agentix.url) to find the board's address in. */
  boardMcpConfigs?: string[];
  codexGatewayUrl?: string;
  /** Default TZ for Codex hosts when ~/.config/agentix/runtime.env names none. */
  timezone?: string;
  person?: Record<string, string>;
  egressGuardStatus?: () => { locked: boolean } | null;
  resetEgressGuard?: () => Promise<void>;
  driveMounted?: () => boolean;
  asrHotwords?: string[];
  asrVocab?: string[];
  /** Background-command titles for commands only this deployment runs: f(program basename, its arguments) ->
   *  title, or null to fall back to the generic rules. */
  commandTitle?: (program: string, args: string[]) => string | null;
  /** What Claude Code conversations may see of a resident Wiki file. */
  filterClaudeWiki?: (name: string, text: string) => string;
}

export let overlay: Overlay = {};
let loadedPath: string | null = null;

export async function loadOverlay(path = process.env.AGENTIX_RUNNER_OVERLAY): Promise<Overlay> {
  if (!path) {
    if (loadedPath !== null) {
      overlay = {};
      loadedPath = null;
    }
    return overlay;
  }
  if (loadedPath === path) return overlay;
  try {
    const spec = path.startsWith("file://") ? path : pathToFileURL(path).href;
    const mod = await import(spec);
    overlay = (mod.default ?? mod) as Overlay;
    loadedPath = path;
    diagnostic("overlay:", path);
  } catch (e) {
    diagnostic("overlay failed to load:", path, e);
  }
  return overlay;
}

/** Reset overlay state (for tests). */
export function resetOverlay(): void {
  overlay = {};
  loadedPath = null;
}
