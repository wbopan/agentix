// The agentix MCP endpoint (`POST /mcp/<key>`): JSON-RPC 2.0 over streamable HTTP, one request per POST. Who calls is
// read from `params._meta` (a conversation id, a tool call id or a nonce) or the `Mcp-Session-Id` header.

import { z } from "zod";

export const JsonRpcRequest = z.looseObject({
  jsonrpc: z.literal("2.0").optional(),
  /** Absent on a notification, which gets 202 and no body. */
  id: z.union([z.string(), z.number()]).nullable().optional(),
  method: z.string(),
  /** `null` from clients that serialize absent params that way (Pydantic, serde). */
  params: z.record(z.string(), z.unknown()).nullish(),
});
export type JsonRpcRequest = z.infer<typeof JsonRpcRequest>;

/** What names the calling conversation, in `params._meta` (or the X-Agentix-Session / X-Agentix-Nonce headers). */
export const CallerMeta = z.looseObject({
  "antigravity.google/conversation_id": z.string().optional(),
  "agentix/session_id": z.string().optional(),
  "agentix/nonce": z.string().optional(),
  "claudecode/toolUseId": z.string().optional(),
});
export type CallerMeta = z.infer<typeof CallerMeta>;

/** Attach the direct or cited user request to an immediate handoff unless disabled or circular. */
export const AutoAttach = z.boolean({ error: "auto_attach must be a boolean" }).nullish().transform(value => value ?? true);

export const ScheduleKey = z.string().trim().min(1).max(128);
export const ScheduleOptions = z.object({
  replace_key: ScheduleKey.nullish(),
  private: z.boolean().nullish(),
});

export const MAX_READ_LIMIT = 100;
export const ChannelReadOptions = z.object({
  limit: z.int().min(1).max(MAX_READ_LIMIT).nullish(),
  titles_only: z.boolean().nullish(),
  query: z.string().trim().nullish(),
});

/** Follow the new peer and the user unless the caller explicitly opts out. */
export const SpawnSubscribe = z.boolean({ error: "subscribe must be a boolean" }).nullish().transform(value => value ?? true);

export const ToolsCallParams = z.looseObject({
  name: z.string(),
  arguments: z.record(z.string(), z.unknown()).nullish(),
  /** Read leniently: who calls is worked out from `CallerMeta` keys, other keys pass through. */
  _meta: z.record(z.string(), z.unknown()).nullish(),
});
export type ToolsCallParams = z.infer<typeof ToolsCallParams>;

export const ClientInfo = z.looseObject({ name: z.string().nullish(), title: z.string().nullish(), version: z.string().nullish() });

/** A tool's answer: text, whether it was refused, and `_meta` such as `{"claude/endTurn": true}`. */
export const ToolResult = z.object({
  text: z.string(),
  isError: z.boolean(),
  _meta: z.record(z.string(), z.unknown()).optional(),
});
export type ToolResult = z.infer<typeof ToolResult>;
