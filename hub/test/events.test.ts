// @ts-ignore: node:sqlite has no types here; the test only needs a real SQLite.
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { EventLog, MAX_REPLAY } from "../src/events";

function makeLog(db = new DatabaseSync(":memory:")) {
  const sql = {
    exec(query: string, ...bindings: any[]) {
      const statement = db.prepare(query);
      const rows = /^\s*SELECT/i.test(query) ? statement.all(...bindings) : (statement.run(...bindings), []);
      return { toArray: () => rows as any[] };
    },
  };
  return new EventLog(sql);
}

const sse = (data: object) => `data: ${JSON.stringify(data)}\n\n`;
const parse = (texts: string[]) => texts.map((t) => JSON.parse(t.slice(6)));

describe("EventLog", () => {
  it("numbers every machine's changes in one order and resumes from it", () => {
    // 2026-12-03: only the main machine's changes had a number; another machine's were lost across a reconnect.
    const log = makeLog();
    expect(log.path("mac")).toBe("/v1/events?since=-1");
    // The first stream of a machine starts with its runner's reset: nothing was missed, nothing to reload.
    expect(log.take("mac", "retry: 2000\n:    \n\n" + sse({ type: "reset", boot: "b1", seq: 40 }))).toEqual([]);
    expect(log.take("gce", sse({ type: "reset", boot: "g1", seq: 7 }))).toEqual([]);
    const head = log.head();
    const a = parse(log.take("mac", sse({ type: "items", session: "m", seq: 41 })));
    const b = parse(log.take("gce", sse({ type: "state", session: "g", seq: 8 }) + sse({ type: "items", session: "g", seq: 9 })));
    expect([...a, ...b].map((e) => e.seq)).toEqual([head + 1, head + 2, head + 3]);
    expect(b[0].session).toBe("g");
    expect(log.path("mac")).toBe("/v1/events?since=41&boot=b1");
    // An app that saw the first change gets the other machine's two.
    expect(parse(log.since(head + 1, log.boot())!).map((e) => e.seq)).toEqual([head + 2, head + 3]);
    // A runner's number or another boot reloads.
    expect(log.since(41, log.boot())).toBeNull();
    expect(log.since(head, "b1")).toBeNull();
  });

  it("holds a change cut in two, and skips one numbered already", () => {
    const log = makeLog();
    log.take("mac", sse({ type: "reset", boot: "b1", seq: 1 }));
    const text = sse({ type: "items", session: "m", seq: 2, upsert: [{ text: "é" }] });
    expect(log.take("mac", text.slice(0, 20))).toEqual([]);
    expect(parse(log.take("mac", text.slice(20)))[0].upsert).toEqual([{ text: "é" }]);
    // The runner's stream asked again from 2 replays nothing twice.
    expect(log.take("mac", text)).toEqual([]);
  });

  it("keeps the boot across a runner's reset without one, so a restart after it is still seen", () => {
    // 2026-12-03: an agy restart's reset carried no boot, the cursor took "", and the follow after the runner's next
    // restart asked without one: the new runner kept the old number and the machine's changes were lost for 20 min.
    const log = makeLog();
    log.take("mac", sse({ type: "reset", boot: "b1", seq: 1 }));
    log.take("mac", sse({ type: "items", session: "m", seq: 900 }));
    expect(parse(log.take("mac", sse({ type: "reset", seq: 901, models: [] })))[0].type).toBe("reset");
    expect(log.path("mac")).toBe("/v1/events?since=901&boot=b1");
  });

  it("follows a cursor that lost its boot from the start, and the app reloads", () => {
    const log = makeLog();
    log.take("mac", sse({ type: "reset", boot: "b1", seq: 1 }));
    log.take("mac", sse({ type: "items", session: "m", seq: 900 }));
    (log as any).sql.exec("UPDATE hub_cursors SET boot = '' WHERE machine = 'mac'");
    expect(log.path("mac")).toBe("/v1/events?since=-1");
    const [reset] = parse(log.take("mac", sse({ type: "reset", boot: "b2", seq: 30 })));
    expect(reset.type).toBe("reset");
    expect(parse(log.take("mac", sse({ type: "items", session: "m", seq: 31 })))[0].session).toBe("m");
  });

  it("makes the app reload when a runner restarted", () => {
    const log = makeLog();
    log.take("mac", sse({ type: "reset", boot: "b1", seq: 1 }));
    log.take("mac", sse({ type: "items", session: "m", seq: 2 }));
    const [reset] = parse(log.take("mac", sse({ type: "reset", boot: "b2", seq: 0 })));
    expect(reset).toEqual({ type: "reset", boot: log.boot(), seq: log.head() });
    expect(log.path("mac")).toBe("/v1/events?since=0&boot=b2");
    log.take("mac", sse({ type: "items", session: "m", seq: 1 }));
    expect(log.cursor("mac")).toEqual({ boot: "b2", seq: 1 });
  });

  it("puts a detail's number in its own numbering", () => {
    const log = makeLog();
    log.take("mac", sse({ type: "reset", boot: "b1", seq: 10 }));
    log.take("mac", sse({ type: "items", seq: 11 }) + sse({ type: "items", seq: 12 }));
    const g11 = log.head() - 1;
    expect(log.number("mac", 11)).toBe(g11);
    expect(log.number("mac", 12)).toBe(log.head());
    expect(log.number("mac", 30)).toBe(log.head());  // not here yet
    expect(log.number("mac", 5)).toBe(0);  // before the log
    expect(log.number("gce", 5)).toBe(log.head());  // never followed
  });

  it("invalidates one runner's old numbers across restarts without rewriting history", () => {
    const db = new DatabaseSync(":memory:");
    const log = makeLog(db);
    log.take("a", sse({ type: "reset", boot: "one", seq: 0 }));
    log.take("b", sse({ type: "reset", boot: "other", seq: 0 }));
    log.take("b", sse({ type: "state", seq: 1 }) + sse({ type: "state", seq: 2 }));
    const other = log.head() - 1;
    for (let seq = 1; seq <= 100; seq++) log.take("a", sse({ type: "state", seq }));
    const old = log.head();
    expect(log.number("a", 1)).toBe(old - 99);
    const changes = () => Number(db.prepare("SELECT total_changes() AS n").get()?.n);
    const before = changes();
    log.take("a", sse({ type: "reset", boot: "two", seq: 0 }) +
      sse({ type: "state", seq: 3 }) + sse({ type: "state", seq: 4 }));
    expect(changes() - before).toBeLessThan(10);
    const resumed = makeLog(db);
    expect(resumed.number("a", 1)).toBe(0);
    expect(resumed.number("a", 3)).toBe(old + 2);
    expect(resumed.number("b", 1)).toBe(other);
    expect(resumed.since(old, resumed.boot())).toBeNull();
    expect(resumed.since(old + 1, resumed.boot())).toHaveLength(2);
    db.close();
  });

  it("requests a reload for a short replay with too many UTF-8 bytes", () => {
    const log = makeLog();
    log.take("a", sse({ type: "reset", boot: "one", seq: 0 }));
    const start = log.head();
    const text = "界".repeat(200_000);
    for (let seq = 1; seq <= 8; seq++) log.take("a", sse({ type: "items", seq, upsert: [{ text }] }));
    expect(log.since(start, log.boot())).toBeNull();
    expect(log.since(start + 2, log.boot())).toHaveLength(6);
    expect(log.number("a", 1)).toBe(start + 1);
  });

  it("returns null instead of replaying when the missed range contains a reset", () => {
    // 2026-12-04 (app-bugs#72): replaying thousands of events across historical resets made the app slow-replay stale states.
    const log = makeLog();
    log.take("mac", sse({ type: "reset", boot: "b1", seq: 1 }));
    log.take("mac", sse({ type: "items", session: "m", seq: 2 }));
    const beforeReset = log.head();
    log.take("mac", sse({ type: "state", session: "m", seq: 3, state: { working: true } }));
    // Runner restarts -> EventLog records a reset event.
    log.take("mac", sse({ type: "reset", boot: "b2", seq: 0 }));
    const atReset = log.head();
    log.take("mac", sse({ type: "state", session: "m", seq: 1, state: { working: false } }));
    // Asking from before the reset must return null so hub sends one reset at head().
    expect(log.since(beforeReset, log.boot())).toBeNull();
    // Asking from the reset itself (all newer events are post-reset) replays cleanly.
    const after = log.since(atReset, log.boot());
    expect(after).not.toBeNull();
    expect(parse(after!).map((e) => e.seq)).toEqual([atReset + 1]);
  });

  it("does not mistake a literal reset string inside item text for a reset event", () => {
    const log = makeLog();
    log.take("mac", sse({ type: "reset", boot: "b1", seq: 1 }));
    const start = log.head();
    log.take("mac", sse({ type: "items", session: "m", seq: 2, upsert: [{ text: 'payload {"type":"reset"} in prose' }] }));
    const replayed = log.since(start, log.boot());
    expect(replayed).not.toBeNull();
    expect(parse(replayed!)).toHaveLength(1);
    expect(parse(replayed!)[0].type).toBe("items");
  });

  it("caps SSE replay at MAX_REPLAY while keeping older rows for number()", () => {
    const log = makeLog();
    log.take("mac", sse({ type: "reset", boot: "b1", seq: 0 }));
    const start = log.head();
    let chunk = "";
    for (let i = 1; i <= MAX_REPLAY + 5; i++) {
      chunk += sse({ type: "items", session: "m", seq: i });
    }
    log.take("mac", chunk);
    const head = log.head();
    // Exactly MAX_REPLAY missed events still replays.
    const exact = log.since(head - MAX_REPLAY, log.boot());
    expect(exact).not.toBeNull();
    expect(exact).toHaveLength(MAX_REPLAY);
    // MAX_REPLAY + 1 missed events returns null so hub sends a single reset at head().
    expect(log.since(head - MAX_REPLAY - 1, log.boot())).toBeNull();
    expect(log.since(start, log.boot())).toBeNull();
    // Older rows stay in hub_events so number() still maps earlier runner snapshots accurately.
    expect(log.number("mac", 1)).toBe(start + 1);
  });
});
