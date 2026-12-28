import { describe, expect, it } from "vitest";
import { decodeHttpBody, encodeHttpBody, RunnerMessage, tunnelLogPath } from "../src/runner";

it.each([
  ["/v1/meta/?token=secret", "/v1/meta"],
  ["/v1/settings#private", "/v1/settings"],
  ["/mcp/private", "/*"],
  ["/v1/fs/home/ada/settings", "/v1/fs/*"],
  ["/v1/sessions/private/items/secret", "/v1/sessions/*/items/*"],
  ["/v1/sessions/private/artifacts/a/b/c/d/feedback?token=secret", "/v1/sessions/*/artifacts/*/feedback"],
  ["/v1/sessions/private/brain/a/settings/b/c/", "/v1/sessions/*/brain/*"],
])("redacts the tunnel log path for %s", (url, expected) => {
  expect(tunnelLogPath(url)).toBe(expected);
});

// Messages exactly as runner/link.py builds them, including the nulls Python sends for missing values.
const SENT = [
  { type: "hello", home: "~", engines: { "claude-code": { models: ["m1"], default: "m1", label: "Work" } }, busy: ["lead"], own: ["s1"],
    always_on: true, default: true, on_demand: false, messaging: 2, recycle: 2, message_id: 2, held: ["s1"] },
  { type: "hello", home: "~", engines: {}, busy: [], own: [] },
  { type: "engines", engines: { codex: { models: ["a", "b"], default: "a" } } },
  { type: "http_head", id: 3, status: 200, headers: { "content-type": "application/json" }, z: 1 },
  { type: "http_body", id: 3, data: "e30=" },
  { type: "http_end", id: 3 },
  { type: "http_end", id: 3, error: "runner: timed out" },
  { type: "whose_answer", id: 9, session_id: "s1", cwd: "/home/ada", agent: "lead" },
  { type: "whose_answer", id: 9 },
  { type: "step", role: "tool", tool: null, text: "hi", key: "h-s1:4" },
  { type: "step", role: "user", tool: null, text: "hi", key: "h-s1:5", message_id: "msg_3" },
  { type: "session_context", session_id: "s1", context_used: 1200 },
  { type: "title", session_id: "s1", title: "Fix login" },
  { type: "title", session_id: "s1", title: null },
  { type: "model", session_id: "s1", model: null },
  { type: "session_held", session_id: "s1", held: true },
  { type: "handed_off" },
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
  it("takes null in every optional field of hello, engine info and whose answers (older or custom runners)", () => {
    const hello = { type: "hello", home: null, busy: null, own: null, held: null, always_on: null, default: null, on_demand: null,
      messaging: null, recycle: null, message_id: null, engines: { x: { models: ["m"], default: "m", family: null, account_id: null, email: null, label: null } } };
    expect(RunnerMessage.safeParse(hello).success).toBe(true);
    expect(RunnerMessage.safeParse({ type: "title", agent: null, session_id: null, title: null }).success).toBe(true);
    expect(RunnerMessage.safeParse({ type: "whose_answer", id: 1, session_id: null, cwd: null, engine: null, model: null, agent: null }).success).toBe(true);
  });
});

describe("binary response body", () => {
  it("preserves full-width request ids, flags and byte slices", () => {
    const data = new Uint8Array([0, 255, 128, 1]).subarray(1, 3);
    for (const ack of [true, false]) {
      const id = Number.MAX_SAFE_INTEGER;
      const frame = encodeHttpBody(id, data, ack);
      expect(frame.byteLength).toBe(data.length + 9);
      const body = decodeHttpBody(frame.buffer);
      expect(body).toEqual({ id, ack, bytes: data });
      expect(body?.bytes.buffer).toBe(frame.buffer);
    }
  });

  it("rejects short frames, unknown versions or flags, and imprecise ids", () => {
    expect(() => encodeHttpBody(1, new Uint8Array(), true)).toThrow();
    expect(decodeHttpBody(new ArrayBuffer(8))).toBeNull();
    const frame = encodeHttpBody(1, new Uint8Array([5]), false);
    for (const invalid of [0, 0x12, 0x20]) {
      frame[0] = invalid;
      expect(decodeHttpBody(frame.buffer)).toBeNull();
    }
    frame[0] = 0x10;
    new DataView(frame.buffer).setBigUint64(1, 2n ** 53n);
    expect(decodeHttpBody(frame.buffer)).toBeNull();
    expect(() => encodeHttpBody(-1, new Uint8Array(1), false)).toThrow();
  });
});
