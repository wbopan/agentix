// @ts-ignore: node:sqlite has no types here; the test only needs a real SQLite.
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { Telemetry, mergeEvents, mergeSummaries } from "../src/telemetry";

function makeTelemetry() {
  const db = new DatabaseSync(":memory:");
  return new Telemetry({
    exec(query: string, ...bindings: any[]) {
      const statement = db.prepare(query);
      const rows = /^\s*SELECT/i.test(query) ? statement.all(...bindings) : (statement.run(...bindings), []);
      return { toArray: () => rows as any[] };
    },
  });
}

const q = (o: Record<string, string>) => new URLSearchParams(o);

describe("Telemetry", () => {
  // 2026-12-03: app telemetry lived in the main machine's telemetry.db; with the main machine changing, every
  // device's events have to land in swarmd.
  it("stores the app's batches as the runner did and reads them back with its filters", () => {
    const t = makeTelemetry();
    const now = 1_800_000_000;
    expect(t.add({ device: "iphone", build: 405, events: [
      { t: now - 10, kind: "send", ms: 120.04, session: "s1", chat: "x" },
      { t: now - 5, kind: "sse_connect", src: "web", ms: 800 },
      { kind: "" },
    ] }, now)).toBe(2);
    const all = t.query(q({}), now);
    expect(all.map((e) => e.kind)).toEqual(["sse_connect", "send"]);
    expect(all[1]).toMatchObject({ src: "iphone/app", session: "s1", ms: 120, chat: "x", build: 405 });
    expect(t.query(q({ src: "iphone/web" }), now)).toHaveLength(1);
    expect(t.query(q({ kind: "send", since: String(now - 7) }), now)).toHaveLength(0);
    expect(t.summary(1, now)).toEqual([
      { src: "iphone", kind: "send", count: 1, p50: 120, p95: 120, max: 120 },
      { src: "iphone", kind: "sse_connect", count: 1, p50: 800, p95: 800, max: 800 },
    ]);
  });

  it("keeps 15 days", () => {
    const t = makeTelemetry();
    const now = 1_800_000_000;
    t.add({ device: "mac", events: [{ t: now - 20 * 86400, kind: "old" }] }, now - 20 * 86400);
    t.add({ device: "mac", events: [{ t: now, kind: "new" }] }, now);
    expect(t.query(q({ since: "1" }), now).map((e) => e.kind)).toEqual(["new"]);
  });

  it("adds each machine's own events and summary rows, named", () => {
    const merged = mergeEvents([{ t: 3, src: "mac/app", kind: "a" }],
      [["gce", [{ t: 4, src: "runner", kind: "b" }, { t: 1, src: "agy", kind: "c" }]], ["mac", [{ t: 2, src: "runner", kind: "d" }]]], 3);
    expect(merged.map((e) => [e.kind, e.machine])).toEqual([["b", "gce"], ["a", undefined], ["d", "mac"]]);
    const rows = mergeSummaries([{ src: "mac", kind: "send", count: 2 }],
      [["gce", [{ src: "runner", kind: "http", count: 5 }, { src: "mac", kind: "send", count: 9 }]]]);
    expect(rows).toEqual([{ src: "mac", kind: "send", count: 2 }, { src: "runner", kind: "http", count: 5, machine: "gce" }]);
  });
});
