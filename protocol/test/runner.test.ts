import { describe, expect, it } from "vitest";
import { HubMessage, RunnerMessage, requestLogPath } from "../src/runner";

it.each([
  ["/v1/meta/?token=secret", "/v1/meta"],
  ["/v1/settings#private", "/v1/settings"],
  ["/mcp/private", "/*"],
  ["/v1/fs/home/ada/settings", "/v1/fs/*"],
  ["/v1/sessions/private/items/secret", "/v1/sessions/*/items/*"],
  ["/v1/sessions/private/artifacts/a/b/c/d/feedback?token=secret", "/v1/sessions/*/artifacts/*/feedback"],
  ["/v1/sessions/private/brain/a/settings/b/c/", "/v1/sessions/*/brain/*"],
])("redacts the request log path for %s", (url, expected) => {
  expect(requestLogPath(url)).toBe(expected);
});

const SENT = [
  { type: "hello", home: "~", engines: { "claude-code": { models: ["m1"], default: "m1", label: "Work" } }, busy: ["lead"], own: ["s1"],
    messaging: 2, recycle: 2, message_id: 2, held: ["s1"] },
  { type: "hello", home: "~", engines: {}, busy: [], own: [] },
  { type: "engines", engines: { codex: { models: ["a", "b"], default: "a" } } },
  { type: "whose_answer", id: 9, session_id: "s1", cwd: "/home/ada", agent: "lead" },
  { type: "whose_answer", id: 9 },
  { type: "step", role: "tool", tool: null, text: "hi", key: "h-s1:4" },
  { type: "step", role: "user", tool: null, text: "hi", key: "h-s1:5", message_id: "msg_3" },
  { type: "session_context", session_id: "s1", context_used: 1200 },
  { type: "model", session_id: "s1", model: null },
  { type: "session_held", session_id: "s1", held: true },
  { type: "own_end", session_id: "s1", stop: "end_turn", error: null },
  { type: "own_turn" },
  { type: "own_turn", adopted: true },
  { type: "session", session_id: "s2", recycled_from: null },
  { type: "session", session_id: "s2" },
  { type: "turn_end", agent: "lead", turn: 4, stop: null, error: null, undelivered: false },
  { type: "turn_end", agent: "lead", turn: 4, stop: "error", error: "boom", undelivered: true, future_field: 1 },
];

describe("RunnerMessage", () => {
  it("bounds optional tool previews in UTF-8 bytes", () => {
    const frame = { type: "step", role: "tool", text: "shell" };
    expect(RunnerMessage.safeParse(frame).success).toBe(true);
    const accepts = (tool_io: object) => RunnerMessage.safeParse({ ...frame, tool_io }).success;
    expect(accepts({ input: "x".repeat(768), exit_code: 0, output: "😀".repeat(512) })).toBe(true);
    expect(accepts({ output: "😀".repeat(513) })).toBe(false);
    expect(accepts({ input: "x".repeat(769) })).toBe(false);
    expect(accepts({ exit_code: 1.5 })).toBe(false);
  });

  it("bounds the number and size of title updates and requires a session id", () => {
    const batch = (entries: unknown[]) => RunnerMessage.safeParse({ type: "titles", entries }).success;
    expect(batch([["s1", "x".repeat(80)]])).toBe(true);
    expect(batch([["s1", "x".repeat(81)]])).toBe(false);
    expect(batch(Array(129).fill(["s1", "title"]))).toBe(false);
    expect(batch([[null, "title"]])).toBe(false);
  });
  it("accepts every message the runner sends", () => {
    for (const m of SENT) expect(RunnerMessage.safeParse(m).success, JSON.stringify(m)).toBe(true);
  });
  it("keeps fields it does not know", () => {
    const parsed = RunnerMessage.parse(SENT[SENT.length - 1]);
    expect(parsed).toMatchObject({ future_field: 1 });
  });
  it("refuses an unknown type or a missing turn", () => {
    expect(RunnerMessage.safeParse({ type: "nope" }).success).toBe(false);
    expect(RunnerMessage.safeParse({ type: "turn_end", agent: "lead" }).success).toBe(false);
  });
});

describe("null for absent values", () => {
  it("takes null in every optional field of hello, engine info and whose answers", () => {
    const hello = { type: "hello", home: null, busy: null, own: null, held: null,
      messaging: null, recycle: null, message_id: null, engines: { x: { models: ["m"], default: "m", family: null, account_id: null, email: null, label: null } } };
    expect(RunnerMessage.safeParse(hello).success).toBe(true);
    expect(RunnerMessage.safeParse({ type: "whose_answer", id: 1, session_id: null, cwd: null, engine: null, model: null, agent: null }).success).toBe(true);
  });
});

it("rejects retired transport frames at the local engine boundary", () => {
  for (const type of ["shared", "handoff", "http", "http_abort", "http_ack", "http_data"]) {
    expect(HubMessage.safeParse({ type, id: 1, method: "GET", path: "/", chunks: 0, content_type: null, data: "" }).success).toBe(false);
  }
  for (const type of ["http_head", "http_body", "http_end", "handed_off", "title"]) {
    expect(RunnerMessage.safeParse({ type, id: 1, status: 200, data: "", title: "Title" }).success).toBe(false);
  }
});
