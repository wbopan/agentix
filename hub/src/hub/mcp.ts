// The agentix MCP endpoint (one address for every conversation): who calls, and the tools the hub answers itself
// (settings, configs, recycle).
//
// Who calls is read from the call itself. Antigravity puts the conversation's id in every call's `_meta`; the
// plugin's hooks put it there as `agentix/session_id`. Claude Code only names the tool call (`claudecode/toolUseId`),
// which the machines look up in their Claude transcripts, where the call is written before it is made. A client that
// says neither (claude.ai, ChatGPT) is known by its MCP session. A conversation the board does not know yet becomes a
// top-level agent on its first call.

import { ClientInfo, JsonRpcRequest, ToolsCallParams, issueText, type WhoseAnswer } from "@agentix/protocol";
import type { Hub } from "./hub";
import { closedTurnError, Refusal, type Row, type Sql, type UserRecyclePlan } from "../board";
import { instructions, tools } from "../prompts";
import { engineFamily, person, retried, say } from "../text";
import { json, objectOf, type Whose } from "./base";
import { agentStatuses } from "./overview";
import { callTool } from "../board/tools";
import * as machines from "./machines";
import * as sessions from "./sessions";

/** How long a Claude Code call that names only its tool call waits for the transcript to show it (ms between looks). */
export const TOOL_USE_RETRY = [500, 1500, 3000, 5000];

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export function ensureMcpSessions(sql: Sql) {
  sql.exec("CREATE TABLE IF NOT EXISTS mcp_sessions (id TEXT PRIMARY KEY, agent TEXT, client TEXT NOT NULL DEFAULT '', title TEXT NOT NULL DEFAULT '', created INTEGER NOT NULL)");
}

export async function plugin(h: Hub, request: Request): Promise<Response> {
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } });
  const parsed = JsonRpcRequest.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: `invalid request: ${issueText(parsed.error)}` } }, { status: 400 });
  }
  const message = parsed.data;
  const params = message.params ?? {};
  let session = request.headers.get("Mcp-Session-Id") ?? "";
  if (message.id === undefined || message.id === null) return new Response(null, { status: 202 });
  const meta: Record<string, unknown> = { ...(isRecord(params._meta) ? params._meta : {}) };
  const hdrSession = request.headers.get("X-Agentix-Session")?.trim();
  if (hdrSession && !meta["agentix/session_id"]) meta["agentix/session_id"] = hdrSession;
  const hdrNonce = request.headers.get("X-Agentix-Nonce")?.trim();
  if (hdrNonce && !meta["agentix/nonce"]) meta["agentix/nonce"] = hdrNonce;
  const headers: Record<string, string> = {};
  if (message.method === "initialize") {
    session = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");
    headers["Mcp-Session-Id"] = session;
    const info = ClientInfo.catch({}).parse(params.clientInfo ?? {});
    h.storage.sql.exec("INSERT OR REPLACE INTO mcp_sessions (id, agent, client, title, created) VALUES (?, NULL, ?, ?, ?)",
      session, String(info.name ?? ""), String(info.title ?? ""), Date.now());
  }
  const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id: message.id, result }, { headers });
  const receivedAt = h.board.now();
  const me = await caller(h, meta, session, message.method === "tools/call");
  switch (message.method) {
    case "initialize":
      return reply({
        protocolVersion: typeof params.protocolVersion === "string" ? params.protocolVersion : "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "agentix", version: "2" },
        instructions: instructions(me ? { name: String(me.name) } : null),
      });
    case "ping":
      return reply({});
    case "tools/list":
      return reply({ tools: tools(h.board.policies.autoAttach) });
    case "tools/call": {
      if (!me) {
        const conversation = String(meta["antigravity.google/conversation_id"] ?? meta["agentix/session_id"] ?? "");
        const text = conversation && h.board.isRetired(conversation)
          ? "This conversation was retired when its agent moved or recycled to a new one: it is no longer on the board. Stop here."
          : "The board could not tell who is calling: this client gives no conversation id and keeps no MCP session.";
        return reply({ content: [{ type: "text", text }], isError: true });
      }
      // Check before dispatch, including tools handled outside Board.call.
      const closed = closedTurnError(me, receivedAt);
      if (closed) return reply({ content: [{ type: "text", text: closed.text }], isError: true });
      const call = ToolsCallParams.safeParse(params);
      if (!call.success) {
        return Response.json({ jsonrpc: "2.0", id: message.id, error: { code: -32602, message: `invalid params: ${issueText(call.error)}` } }, { headers });
      }
      const name = call.data.name;
      const callArgs = call.data.arguments ?? {};
      const watching = me.session_id === "watch-memory";
      if (watching && name === "post") {
        const statuses = await agentStatuses(h, me);
        const result = h.memoryWatcher?.post(me, callArgs, statuses.get("memory-maintainer"));
        return reply({ content: [{ type: "text", text: result?.text ?? "Memory batch deferred." }],
          isError: result?.isError ?? false });
      }
      if (name === "agents") callArgs.statuses = await agentStatuses(h, me);
      if (name === "search_wiki") {
        try {
          if (!h.local?.searchWiki) throw new Error("Wiki search requires a local Hub");
          const limit = Math.min(20, Math.max(1, Math.floor(Number(callArgs.limit) || 8)));
          const hits = await h.local.searchWiki(String(callArgs.query ?? ""), limit, me.session_id || "",
            engineFamily(me.engine) === "claude-code");
          return reply({ content: [{ type: "text", text: JSON.stringify(hits) }], isError: false });
        } catch {
          return reply({ content: [{ type: "text", text: "Check the query and local Git Wiki availability." }], isError: true });
        }
      }
      const result = name === "settings"
        ? await settings(h, callArgs)
        : name === "configs"
          ? configsTool(h, String(me.name ?? "agent"), callArgs)
          : name === "update" && (callArgs.recycle === true || callArgs.recycle === "true")
            ? await updateWithRecycle(h, me, callArgs)
            : await callTool(h.board, me, name, callArgs, request.signal);
      const payload: Record<string, unknown> = { content: [{ type: "text", text: result.text }], isError: result.isError };
      if ("_meta" in result && result._meta && !result.isError) payload._meta = result._meta;
      if (watching && name === "agents" && !result.isError) {
        payload._meta = { ...(isRecord(payload._meta) ? payload._meta : {}), "agentix/memory": {
          available: h.memoryWatcher?.available ?? false, dream_routine: h.memoryWatcher?.dreamRoutine ?? false,
          legacy_delivered: h.memoryWatcher?.legacyDelivered(callArgs.memory_checkpoint) ?? false,
        } };
      }
      return reply(payload);
    }
  }
  return Response.json({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: `method not found: ${message.method}` } }, { headers });
}

/** Executes MCP `update(..., recycle=true)` through the unified atomic `executeSessionRecycle` path. */
export async function updateWithRecycle(h: Hub, me: Row, args: Row): Promise<{ text: string; isError: boolean }> {
  let prepared: { plan: UserRecyclePlan; companionChanges: string };
  try {
    prepared = h.board.prepareUpdateRecycle(me, args);
  } catch (e) {
    return { text: e instanceof Refusal ? e.message : (e as Error).message, isError: true };
  }
  const { plan, companionChanges } = prepared;
  const res = await sessions.executeSessionRecycle(h, plan, {
    copied: () => json({ error: say("机器离线，暂无法回收上下文", `machine ${plan.machine} is offline`) }, 503),
  });
  if (res.kind === "ok") {
    return {
      text: h.board.formatUpdateRecycleResult(me, plan.agent, plan.oldSid, res.newSid, companionChanges),
      isError: false,
    };
  }
  const suffix = companionChanges ? ` (note: companion updates already applied: ${companionChanges})` : "";
  if (res.kind === "busy") {
    return { text: `${sessions.busyRecycleMessage(h, plan.agent, res.working)}${suffix}`, isError: true };
  }
  const errBody = await objectOf(res.response);
  const errMsg = typeof errBody?.error === "string" && errBody.error.trim()
    ? errBody.error.trim()
    : `recycle failed (HTTP ${res.response.status})`;
  return { text: `${errMsg}${suffix}`, isError: true };
}

/** The `configs` tool: lists the files, reads one, or writes one whole. */
export function configsTool(h: Hub, agent: string, args: Record<string, unknown>): { text: string; isError: boolean } {
  try {
    const name = typeof args.name === "string" ? args.name.trim() : "";
    if (!name) {
      const files = h.configs.list();
      return { text: files.length ? files.map((f) => `- ${f.name}: version ${f.version}, ${new Date(f.updated).toISOString()} by ${f.by}`).join("\n") : "No config files yet.", isError: false };
    }
    if (args.body === undefined) {
      const file = h.configs.get(name);
      return file ? { text: `${name}, version ${file.version}:\n${JSON.stringify(file.body, null, 2)}`, isError: false } : { text: `There is no config named ${name}.`, isError: true };
    }
    const body = typeof args.body === "string" ? JSON.parse(args.body) : args.body;
    const before = h.configs.get(name)?.version;
    const file = h.configs.put(name, body, agent, typeof args.version === "number" ? args.version : undefined);
    if (file.version === before) return { text: `${name} is unchanged (version ${file.version}).`, isError: false };
    h.configChanged(file);
    return { text: `${name} is now version ${file.version}; the machines and ${person.name}'s app were told.`, isError: false };
  } catch (e) {
    return { text: e instanceof Refusal ? e.message : `could not write it: ${(e as Error).message}`, isError: true };
  }
}

/** The board's `settings` tool: `/v1/control`, put in words. */
export async function settings(h: Hub, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
  const key = typeof args.key === "string" ? args.key.trim() : "";
  const ask = async (body?: Record<string, unknown>) => {
    const response = await machines.control(h, body);
    const answer = (await objectOf(response)) ?? {};
    if (response.status === 404) throw new Error(`there is no setting ${key}; settings() lists them`);
    if (!response.ok) throw new Error(answer.error ?? `HTTP ${response.status}`);
    return answer;
  };
  try {
    if (args.value !== undefined && !key) return { text: "key is required to change a setting", isError: true };
    if (args.value !== undefined) {
      const row = await ask({ key, value: settingValue(key, args.value) });
      return { text: `Set ${key}.\n\n${settingLine(row, true)}`, isError: false };
    }
    const answer = await ask();
    const rows: Row[] = answer.settings ?? [];
    const note = answer.offline ? "\n\nNo machine is connected: the agents' settings, plugins and instructions cannot be read now." : "";
    if (key) {
      const row = rows.find((r) => r.key === key);
      return row ? { text: settingLine(row, true), isError: false } : { text: `there is no setting ${key}; settings() lists them${note}`, isError: true };
    }
    const groups = [...new Set(rows.map((r) => r.group))];
    return { text: groups.map((g) => `## ${g}\n${rows.filter((r) => r.group === g).map((r) => settingLine(r, false)).join("\n")}`).join("\n\n") + note, isError: false };
  } catch (error) {
    return { text: (error as Error).message, isError: true };
  }
}

/** The agent making an MCP call to the plugin's address, made one when its conversation is new to the board. `act`:
 *  the call does something, so a client known only by its MCP session becomes an agent too. */
export async function caller(h: Hub, meta: Record<string, unknown>, session: string, act: boolean): Promise<Row | undefined> {
  const sql = h.storage.sql;
  const bound = session ? sql.exec("SELECT agent, client, title FROM mcp_sessions WHERE id = ?", session).toArray()[0] : undefined;
  const bind = (a: Row | undefined) => {
    if (a && session) sql.exec("UPDATE mcp_sessions SET agent = ? WHERE id = ?", a.name, session);
    return a;
  };
  // Only a call that does something puts a new conversation on the board; starting (the hooks' initialize) only
  // finds the agent a conversation already is, or one a runner is starting it for.
  const conversation = String(meta["antigravity.google/conversation_id"] ?? meta["agentix/session_id"] ?? "");
  if (conversation) {
    const known = h.board.bySession(conversation);
    if (known) return bind(known);
    // A retired conversation (its agent moved on) is nobody on the board: its calls are refused, never adopted.
    if (h.board.isRetired(conversation)) return undefined;
    return bind(await adoptConversation(h, { conversation_id: conversation }, act, conversation));
  }
  const nonce = String(meta["agentix/nonce"] ?? "");
  const held = bound?.agent ? h.board.agent(String(bound.agent)) : undefined;
  if (nonce) {
    if (held && held.machine !== "external") return held;
    const found = await retried(() => adoptConversation(h, { nonce }, act), held || !act ? [] : [200, 500, 1500]);
    if (found) return bind(found);
    const now = session ? sql.exec("SELECT agent FROM mcp_sessions WHERE id = ?", session).toArray()[0] : undefined;
    const peer = now?.agent ? h.board.agent(String(now.agent)) : undefined;
    if (peer && peer.machine !== "external") return peer;
  }
  const toolUse = String(meta["claudecode/toolUseId"] ?? "");
  // A session held by an outside agent is asked again while its calls name a tool call: a Claude Code worker's
  // first call can come before its runner has seen the new transcript, and that session used to stay an outside
  // agent for good, its progress and posts going to an offline stranger (2026-12-01).
  if (held && !(toolUse && held.machine === "external")) return held;
  if (toolUse) {
    // Claude Code writes a call to its transcript a moment after making it, so a conversation's first call is often
    // not there yet when the machines look; ask again before taking it for an outside client. Answering at once
    // made a stray agent (pogaf, sinob …) of nearly every Claude Code worker's first call, its post included
    // (2026-12-03).
    // Parallel tool calls reach the transcript one after another, the later ones 3 to 6 s after they were made
    // (cloud-cleanup's posts #21 and #27 went out as the strays bezud and supum, 2026-12-05): look for up to 10 s.
    const found = await retried(() => adoptConversation(h, { tool_use_id: toolUse }, act), held || !act ? [] : TOOL_USE_RETRY);
    if (found) return bind(found);
    // A call made alongside this one, in the same MCP session, may have found the conversation meanwhile: keep that
    // rather than binding the session to a new outside agent.
    const now = session ? sql.exec("SELECT agent FROM mcp_sessions WHERE id = ?", session).toArray()[0] : undefined;
    const peer = now?.agent ? h.board.agent(String(now.agent)) : undefined;
    if (peer && peer.machine !== "external") return peer;
  }
  if (held) return held;
  if (!act || !session) return undefined;
  // Nothing names a conversation: an outside client, an agent for as long as its MCP session lasts. It is shown by
  // the client's own name ("Work-Laptop CLI", "claude-ai"), not by its random id, which reads like an agent's
  // (fisif, 2026-12-03).
  const client = String(bound?.client || "external");
  const made = h.board.adopt("external", { engine: client, display_name: String(bound?.title || client) });
  return bind(h.board.agent(made.name));
}

/** Asks the machines whose conversation this is (by its id, or by a tool call in it) and puts it on the board, as
 *  the agent a runner started it for or (`create`) a new top-level agent. */
export async function adoptConversation(h: Hub, ask: { conversation_id?: string; tool_use_id?: string; nonce?: string }, create: boolean, fallback?: string): Promise<Row | undefined> {
  const found = await whose(h, ask);
  const sid = found?.session_id ?? fallback;
  if (!sid) return undefined;
  const known = h.board.bySession(sid);
  if (known) return known;
  if (h.board.isRetired(sid)) return undefined;
  if (found?.agent && h.board.agent(found.agent)) {
    // A conversation the board started, whose id the runner has not reported yet: it becomes the agent's only if
    // the agent has no conversation yet and runs on the same engine.
    h.board.adopt(found.machine, { name: found.agent, session_id: sid, model: found.model ?? undefined, engine: found.engine ?? undefined });
    const a = h.board.agent(found.agent);
    return a?.session_id === sid ? a : undefined;
  }
  if (!create) return undefined;
  const machine = found?.machine ?? h.archive.owner(sid) ?? "external";
  const made = h.board.adopt(machine, { session_id: sid, cwd: found?.cwd ?? undefined, engine: found?.engine ?? undefined, model: found?.model ?? undefined });
  return h.board.agent(made.name);
}

/** Resolve a conversation with the local engine within four seconds. */
export function whose(h: Hub, ask: { conversation_id?: string; tool_use_id?: string; nonce?: string }): Promise<Whose | undefined> {
  const engine = h.local;
  if (!engine) return Promise.resolve(undefined);
  const id = ++h.askId;
  return new Promise((resolve) => {
    const done = (answer: Whose | null) => {
      h.asks.delete(id);
      clearTimeout(timer);
      resolve(answer ?? undefined);
    };
    const timer = setTimeout(() => done(null), 4000);
    h.asks.set(id, done);
    try { h.dispatch(engine, { type: "whose", id, ...ask }); } catch { done(null); }
  });
}

export function answered(h: Hub, machine: string, m: WhoseAnswer): void {
  h.asks.get(m.id)?.(m.session_id ? { ...m, machine, session_id: m.session_id } : null);
}

/** One setting as the settings tool shows it; a long text is cut in the list and given whole when asked for by key. */
function settingLine(row: Row, whole: boolean): string {
  let value = JSON.stringify(row.value ?? null);
  if (typeof row.value === "string" && !whole && row.value.length > 80) value = `${JSON.stringify(row.value.slice(0, 80).replace(/\s+/g, " "))}… (${row.value.length} characters; settings(key) gives it whole)`;
  const options = row.options ? `; one of ${row.options.map((o: unknown) => JSON.stringify(o)).join(", ")}` : typeof row.value === "boolean" ? "; true or false" : "";
  return `${row.key} = ${value}  (${row.label}${options})`;
}

/** A value as the model sent it: a string such as "true", "1.16" or ["Work"] is read as JSON, except for text settings. */
function settingValue(key: string, value: unknown): unknown {
  if (typeof value !== "string" || key.startsWith("instructions:") || key.startsWith("rule:") || key.startsWith("claude-rule:") || key.startsWith("codex-rule:")) return value;
  try { return JSON.parse(value); } catch { return value; }
}
