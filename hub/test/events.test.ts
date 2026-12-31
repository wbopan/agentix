// @ts-ignore: node:sqlite has no types here; the test only needs a real SQLite.
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { EventLog, MAX_REPLAY } from "../src/events";

function makeLog() {
  const db = new DatabaseSync(":memory:");
  const sql = {
    exec(query: string, ...bindings: any[]) {
      const statement = db.prepare(query);
      const rows = /^\s*SELECT/i.test(query) ? statement.all(...bindings) : (statement.run(...bindings), []);
      return { toArray: () => rows as any[] };
    },
  };
  return new EventLog(sql);
}

const parse = (texts: string[]) => texts.map((t) => JSON.parse(t.slice(6)));

describe("EventLog", () => {
  it("numbers every machine's changes in one order and resumes from it", () => {
    // 2026-12-03: only the main machine's changes had a number; another machine's were lost across a reconnect.
    const log = makeLog();
    expect(log.cursor("mac")).toBeNull();
    // The first stream of a machine starts with its runner's reset: nothing was missed, nothing to reload.
    expect(log.append("mac", [{ type: "reset", boot: "b1", seq: 40 }])).toEqual([]);
    expect(log.append("gce", [{ type: "reset", boot: "g1", seq: 7 }])).toEqual([]);
    const head = log.head();
    const a = parse(log.append("mac", [{ type: "items", session: "m", seq: 41 }]));
    const b = parse(log.append("gce", [{ type: "state", session: "g", seq: 8 }, { type: "items", session: "g", seq: 9 }]));
    expect([...a, ...b].map((e) => e.seq)).toEqual([head + 1, head + 2, head + 3]);
    expect(b[0].session).toBe("g");
    expect(log.cursor("mac")).toEqual({ seq: 41, boot: "b1" });
    // An app that saw the first change gets the other machine's two.
    expect(parse(log.since(head + 1, log.boot())!).map((e) => e.seq)).toEqual([head + 2, head + 3]);
    // A runner's number or another boot reloads.
    expect(log.since(41, log.boot())).toBeNull();
    expect(log.since(head, "b1")).toBeNull();
  });

  it("keeps Unicode and skips events that were already numbered", () => {
    const log = makeLog();
    log.append("mac", [{ type: "reset", boot: "b1", seq: 1 }]);
    const item = { type: "items", session: "m", seq: 2, upsert: [{ text: "é" }] };
    expect(parse(log.append("mac", [item]))[0].upsert).toEqual(item.upsert);
    expect(log.append("mac", [item])).toEqual([]);
  });

  it("keeps the boot across a runner's reset without one, so a restart after it is still seen", () => {
    // 2026-12-03: an agy restart's reset carried no boot, the cursor took "", and the follow after the runner's next
    // restart asked without one: the new runner kept the old number and the machine's changes were lost for 20 min.
    const log = makeLog();
    log.append("mac", [{ type: "reset", boot: "b1", seq: 1 }]);
    log.append("mac", [{ type: "items", session: "m", seq: 900 }]);
    expect(parse(log.append("mac", [{ type: "reset", seq: 901, models: [] }]))[0].type).toBe("reset");
    expect(log.cursor("mac")).toEqual({ seq: 901, boot: "b1" });
  });

  it("follows a cursor that lost its boot from the start, and the app reloads", () => {
    const log = makeLog();
    log.append("mac", [{ type: "reset", boot: "b1", seq: 1 }]);
    log.append("mac", [{ type: "items", session: "m", seq: 900 }]);
    (log as any).sql.exec("UPDATE hub_cursors SET boot = '' WHERE machine = 'mac'");
    expect(log.cursor("mac")).toEqual({ seq: 900, boot: "" });
    const [reset] = parse(log.append("mac", [{ type: "reset", boot: "b2", seq: 30 }]));
    expect(reset.type).toBe("reset");
    expect(parse(log.append("mac", [{ type: "items", session: "m", seq: 31 }]))[0].session).toBe("m");
  });

  it("makes the app reload when a runner restarted", () => {
    const log = makeLog();
    log.append("mac", [{ type: "reset", boot: "b1", seq: 1 }]);
    log.append("mac", [{ type: "items", session: "m", seq: 2 }]);
    const [reset] = parse(log.append("mac", [{ type: "reset", boot: "b2", seq: 0 }]));
    expect(reset).toEqual({ type: "reset", boot: log.boot(), seq: log.head() });
    expect(log.cursor("mac")).toEqual({ seq: 0, boot: "b2" });
    log.append("mac", [{ type: "items", session: "m", seq: 1 }]);
    expect(log.cursor("mac")).toEqual({ boot: "b2", seq: 1 });
  });

  it("puts a detail's number in its own numbering", () => {
    const log = makeLog();
    log.append("mac", [{ type: "reset", boot: "b1", seq: 10 }]);
    log.append("mac", [{ type: "items", seq: 11 }, { type: "items", seq: 12 }]);
    const g11 = log.head() - 1;
    expect(log.number("mac", 11)).toBe(g11);
    expect(log.number("mac", 12)).toBe(log.head());
    expect(log.number("mac", 30)).toBe(log.head());  // not here yet
    expect(log.number("mac", 5)).toBe(0);  // before the log
    expect(log.number("gce", 5)).toBe(log.head());  // never followed
  });

  it("returns null instead of replaying when the missed range contains a reset", () => {
    // 2026-12-04 (app-bugs#72): replaying thousands of events across historical resets made the app slow-replay stale states.
    const log = makeLog();
    log.append("mac", [{ type: "reset", boot: "b1", seq: 1 }]);
    log.append("mac", [{ type: "items", session: "m", seq: 2 }]);
    const beforeReset = log.head();
    log.append("mac", [{ type: "state", session: "m", seq: 3, state: { working: true } }]);
    // Runner restarts -> EventLog records a reset event.
    log.append("mac", [{ type: "reset", boot: "b2", seq: 0 }]);
    const atReset = log.head();
    log.append("mac", [{ type: "state", session: "m", seq: 1, state: { working: false } }]);
    // Asking from before the reset must return null so hub sends one reset at head().
    expect(log.since(beforeReset, log.boot())).toBeNull();
    // Asking from the reset itself (all newer events are post-reset) replays cleanly.
    const after = log.since(atReset, log.boot());
    expect(after).not.toBeNull();
    expect(parse(after!).map((e) => e.seq)).toEqual([atReset + 1]);
  });

  it("does not mistake a literal reset string inside item text for a reset event", () => {
    const log = makeLog();
    log.append("mac", [{ type: "reset", boot: "b1", seq: 1 }]);
    const start = log.head();
    log.append("mac", [{ type: "items", session: "m", seq: 2, upsert: [{ text: 'payload {"type":"reset"} in prose' }] }]);
    const replayed = log.since(start, log.boot());
    expect(replayed).not.toBeNull();
    expect(parse(replayed!)).toHaveLength(1);
    expect(parse(replayed!)[0].type).toBe("items");
  });

  it("caps SSE replay at MAX_REPLAY while keeping older rows for number()", () => {
    const log = makeLog();
    log.append("mac", [{ type: "reset", boot: "b1", seq: 0 }]);
    const start = log.head();
    const chunk = [];
    for (let i = 1; i <= MAX_REPLAY + 5; i++) chunk.push({ type: "items", session: "m", seq: i });
    log.append("mac", chunk);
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

  it("isolates pre-reset rseqs via epoch with zero hub_events UPDATEs and uses covering index for number()", () => {
    const db = new DatabaseSync(":memory:");
    const queries: string[] = [];
    const sql = {
      exec(query: string, ...bindings: any[]) {
        queries.push(query);
        const statement = db.prepare(query);
        const rows = /^\s*SELECT/i.test(query) ? statement.all(...bindings) : (statement.run(...bindings), []);
        return { toArray: () => rows as any[] };
      },
    };
    const log = new EventLog(sql);
    log.append("mac", [{ type: "reset", boot: "b1", seq: 0 }]);
    for (let i = 1; i <= 50; i++) log.append("mac", [{ type: "items", session: "m", seq: i }]);
    const oldG25 = log.number("mac", 25);
    expect(oldG25).toBeGreaterThan(0);

    // Runner restarts with rseq back at 0 -> must NOT UPDATE hub_events!
    queries.length = 0;
    log.append("mac", [{ type: "reset", boot: "b2", seq: 0 }]);
    expect(queries.some((q) => /UPDATE\s+hub_events/i.test(q))).toBe(false);

    // Pre-reset rseq 25 must not match in the new epoch after rseq advances past 25.
    log.append("mac", [{ type: "items", session: "m", seq: 30 }]);
    expect(log.number("mac", 25)).toBe(0);
    expect(log.number("mac", 30)).toBe(log.head());

    // EXPLAIN QUERY PLAN must use covering index hub_events_machine_epoch_rseq (no full table scan).
    const plan = db.prepare(
      "EXPLAIN QUERY PLAN SELECT g FROM hub_events WHERE machine = ? AND epoch = ? AND rseq <= ? ORDER BY rseq DESC LIMIT 1",
    ).all("mac", 2, 25);
    expect(JSON.stringify(plan)).toContain("hub_events_machine_epoch_rseq");
  });

  it("migrates legacy hub_events/hub_cursors tables without epoch cleanly", () => {
    const db = new DatabaseSync(":memory:");
    db.exec("CREATE TABLE hub_events (g INTEGER PRIMARY KEY, machine TEXT NOT NULL, rseq INTEGER, body TEXT NOT NULL)");
    db.exec("CREATE TABLE hub_cursors (machine TEXT PRIMARY KEY, boot TEXT NOT NULL, seq INTEGER NOT NULL)");
    db.exec("CREATE TABLE hub_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    db.exec("INSERT INTO hub_cursors (machine, boot, seq) VALUES ('mac', 'b1', 20)");
    db.exec("INSERT INTO hub_events (g, machine, rseq, body) VALUES (1000000000001, 'mac', 10, '{}'), (1000000000002, 'mac', 20, '{}')");
    const sql = {
      exec(query: string, ...bindings: any[]) {
        const statement = db.prepare(query);
        const rows = /^\s*SELECT/i.test(query) ? statement.all(...bindings) : (statement.run(...bindings), []);
        return { toArray: () => rows as any[] };
      },
    };
    const log = new EventLog(sql);
    expect(log.number("mac", 10)).toBe(1000000000001);
    log.append("mac", [{ type: "reset", boot: "b2", seq: 0 }]);
    log.append("mac", [{ type: "items", session: "m", seq: 15 }]);
    expect(log.number("mac", 10)).toBe(0);
  });

  it("never reuses an older epoch after rollback to an older Hub resets hub_cursors.epoch to 0", () => {
    const db = new DatabaseSync(":memory:");
    const sql = {
      exec(query: string, ...bindings: any[]) {
        const statement = db.prepare(query);
        const rows = /^\s*SELECT/i.test(query) ? statement.all(...bindings) : (statement.run(...bindings), []);
        return { toArray: () => rows as any[] };
      },
    };
    const log = new EventLog(sql);
    log.append("mac", [{ type: "reset", boot: "a", seq: 0 }]);
    log.append("mac", [{ type: "items", session: "m", seq: 1 }, { type: "items", session: "m", seq: 2 }]);
    expect(log.number("mac", 1)).toBeGreaterThan(0);

    // Simulate rollback to older Hub: omits epoch on cursor replace (resets epoch to 0) and event insert.
    const nextG = log.head() + 1;
    db.prepare("INSERT INTO hub_events (g, machine, rseq, body) VALUES (?, 'mac', 3, '{}')").run(nextG);
    db.prepare("INSERT OR REPLACE INTO hub_cursors (machine, boot, seq) VALUES ('mac', 'a', 3)").run();

    // Re-upgrade to new Hub: new boot reset must allocate an epoch strictly above all historical epochs.
    log.append("mac", [{ type: "reset", boot: "b", seq: 0 }]);
    log.append("mac", [{ type: "items", session: "m", seq: 2 }]);
    expect(log.number("mac", 1)).toBe(0);
    expect(log.number("mac", 2)).toBe(log.head());
  });
});
