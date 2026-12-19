// This machine's identity with the hub: its address, the runner key and the machine name (written by `agentix up`
// or a deployment's installer into ~/.config/agentix), and the board's MCP address given to every engine session.

import { join } from "node:path";
import { readJson, readText } from "./fsx";
import { CONFIG } from "./paths";
import { overlay } from "../overlay";

/** The hub as an http(s) address: AGENTIX_SWARMD_HTTP or AGENTIX_SWARMD, else ~/.config/agentix/hub, else the
 * deployment's own hub, else a hub on this machine. */
export function hubAddress(env: NodeJS.ProcessEnv = process.env): string {
  let url = env.AGENTIX_SWARMD_HTTP || env.AGENTIX_SWARMD || "";
  if (!url) url = readText(join(CONFIG, "hub")).trim();
  url = url || overlay.hub || "http://127.0.0.1:41100";
  return url.replace(/^wss:\/\//, "https://").replace(/^ws:\/\//, "http://").replace(/\/+$/, "");
}

export const runnerKey = () => readText(join(CONFIG, "runner.key")).trim();
export const machineName = () => readText(join(CONFIG, "machine")).trim();
export const marketplace = () => overlay.marketplace || "agentix";

/** The board's MCP address for engine sessions: AGENTIX_MCP_URL; the `agentix` server in the first of `configs` that
 * names one (a hub with its own plugin key); else this machine's hub at /mcp/<runner key>. Empty when none applies. */
export function boardMcpUrl(configs: string[] = []): string {
  const env = (process.env.AGENTIX_MCP_URL || "").trim();
  if (env) return env;
  for (const path of [...configs, ...(overlay.boardMcpConfigs || [])]) {
    const cfg = readJson<{ mcpServers?: { agentix?: { url?: unknown } } } | null>(path, null)?.mcpServers?.agentix;
    if (cfg && typeof cfg === "object" && cfg.url) return String(cfg.url);
  }
  const key = runnerKey();
  return key ? `${hubAddress()}/mcp/${encodeURIComponent(key)}` : "";
}
