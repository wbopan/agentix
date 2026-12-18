// @ts-ignore: node:sqlite has no types here; the test only needs a real SQLite.
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { AppState } from "../src/appstate";

function makeState() {
  const db = new DatabaseSync(":memory:");
  const sql = {
    exec(query: string, ...bindings: any[]) {
      const statement = db.prepare(query);
      const rows = /^\s*SELECT/i.test(query) ? statement.all(...bindings) : (statement.run(...bindings), []);
      return { toArray: () => rows as any[] };
    },
  };
  return new AppState(sql);
}

describe("AppState", () => {
  it("checks the settings itself and keeps what is set", () => {
    // 2026-12-03: the definitions moved here from the runner, so changing a setting no longer needs the main machine.
    const state = makeState();
    expect(state.setPrefs({ showEvents: 1, textScale: 1.16, nope: true, hideThinking: "x" })).toEqual({ showEvents: true, textScale: 1.16, hideThinking: true });
    expect(state.setPrefs({ textScale: 2 })).toEqual({ showEvents: true, textScale: 1.16, hideThinking: true });
    expect(() => state.setPrefs({ textScale: 2 }, true)).toThrow(/textScale must be one of/);
    expect(() => state.setPrefs({ nope: true }, true)).toThrow(/no app setting nope/);
    state.setPrefs(["not", "an", "object"]);
    expect(state.prefs()).toEqual({ showEvents: true, textScale: 1.16, hideThinking: true });
  });

  it("answers its rows of the settings tool (without sections) and changes them", () => {
    const state = makeState();
    const rows = state.rows();
    expect(rows.map((r) => r.key)).toEqual(["textScale", "hideThinking", "showEvents", "hideRevive", "showAgentMessages", "sendAudioAttachment"]);
    expect(rows[0]).toEqual({ key: "textScale", group: "App", label: "Text Size", value: 1, options: [0.85, 0.92, 1, 1.08, 1.16, 1.25, 1.35] });
    expect(state.change("hideThinking", false)).toEqual({ row: { key: "hideThinking", group: "App", label: "Hide Thinking", value: false }, path: "/v1/prefs", body: { hideThinking: false } });
    expect(() => state.change("textScale", "big")).toThrow(/one of/);
    expect(AppState.owns("textScale") && !AppState.owns("sections") && !AppState.owns("defaultModel")).toBe(true);
  });
  it("keeps the default machine and when to start it on demand", () => {
    const state = makeState();
    expect(state.defaultMachine()).toBeUndefined();
    state.setDefaultMachine("box");
    expect(state.defaultMachine()).toBe("box");
    state.setFallbackAt(123);
    expect(state.fallbackAt()).toBe(123);
    state.setFallbackAt(undefined);
    expect(state.fallbackAt()).toBeUndefined();
  });
});
