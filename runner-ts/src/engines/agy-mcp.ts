import type { Msg } from "./agy-proto";

export function agyToolName(m: Msg): string {
  const name = m.str(5, 4, 2);
  return !name || name === "mcp" ? m.str(133, 2, 6) || name || "tool" : name;
}

/** AGY flattens plugin_server and tool into one name. Match configured prefixes first
 * so underscores inside a server or tool survive. Rendering also works without local
 * plugin files for marketplace plugins named <marketplace>-<server>. */
export function eagerMcp(name: string, servers?: ReadonlyMap<string, string>) {
  if (!name.startsWith("mcp_") || name.startsWith("mcp__")) return null;
  const raw = name.slice(4);
  for (let i = raw.lastIndexOf("_"); servers && i > 0; i = raw.lastIndexOf("_", i - 1)) {
    const server = raw.slice(0, i);
    const plugin = servers.get(server);
    if (plugin && i + 1 < raw.length) return { plugin, server, tool: raw.slice(i + 1) };
  }
  const parts = /^([^_]+)_([^_]+)_(.+)$/.exec(raw);
  if (!parts) return null;
  const [, plugin, server, tool] = parts;
  if (plugin !== server && !plugin.endsWith("-" + server)) return null;
  return { plugin, server: plugin + "_" + server, tool };
}

/** Both AGY call forms feed the same usage counters. */
export function agyMcpCall(m: Msg, servers: ReadonlyMap<string, string>) {
  const name = agyToolName(m);
  if (name !== "call_mcp_tool") return eagerMcp(name, servers);
  let args: unknown;
  try { args = JSON.parse(m.str(5, 4, 3)); } catch { return null; }
  if (!args || typeof args !== "object" || !("ServerName" in args) || !("ToolName" in args)) return null;
  const server = String(args.ServerName);
  return { plugin: servers.get(server) ?? server.split("_")[0]!, server, tool: String(args.ToolName) };
}
