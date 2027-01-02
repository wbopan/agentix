// @agentix/protocol: the one description of what crosses Agentix's boundaries, as Zod schemas with their types.
//
//   messaging  explicit messaging: cards and blocks, attachments, reply chips, stored user messages
//   board      agents, posts, channels, peers, triggers, engines
//   sessions   the conversation list, pages of a conversation, recycle results
//   events     the app's stream of changes (SSE) and WebSocket feed frames
//   runner     in-process messages between the Hub and the engine
//   mcp        the agentix MCP endpoint (JSON-RPC)
//   api        app requests and local push payloads
//   usage      Settings > Usage
//   telemetry  the app's telemetry
//   lang       the languages shown to the person, locale matching, catalog lookup
//   bridge     the native app <-> web page bridge (WKWebView message handlers and SwarmChat.receive)

export * from "./lang";
export * from "./parse";
export * from "./messaging";
export * from "./bubbles";
export * from "./widgets";
export * from "./board";
export * from "./sessions";
export * from "./events";
export * from "./runner";
export * from "./mcp";
export * as api from "./api";
export * from "./usage";
export * from "./telemetry";
export * as bridge from "./bridge";
export { z } from "zod";
export * from "./policies";
export type { LocalEngine } from "./local";
