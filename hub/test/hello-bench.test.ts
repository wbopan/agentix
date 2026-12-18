// @ts-ignore
import { DatabaseSync } from "node:sqlite";
import { it, expect } from "vitest";
import { Board } from "../src/board";
import { person } from "../src/text";

it("a runner hello with hundreds of idle agents and many posts stays cheap", () => {
  const db = new DatabaseSync(":memory:");
  const sql = { exec(q: string, ...b: any[]) { if (!b.length && q.includes(";")) { db.exec(q); return { toArray: () => [] }; } const st = db.prepare(q); const rows = /^\s*(SELECT|INSERT[^;]*RETURNING)/i.test(q) ? st.all(...b) : (st.run(...b), []); return { toArray: () => rows as any[] }; } };
  let clock = 1_800_000_000_000;
  const board = new Board(sql as any, { connected: () => true, send: () => true, repos: () => [], alarm: () => {} } as any, () => (clock += 1));
  const engines = { antigravity: { models: ["m"], default: "m" } };
  board.receive("mac", { type: "hello", home: "~", engines, busy: [] });
  const AGENTS = 450, POSTS = 19000;
  db.exec("BEGIN");
  for (let i = 0; i < AGENTS; i++) {
    db.prepare("INSERT INTO agents (name, token, channel, machine, cwd, engine, model, created, delivered) VALUES (?, ?, ?, 'mac', '~', 'antigravity', 'm', 0, 0)").run(`a${i}`, `t${i}`, `c${i % 40}`);
    db.prepare("INSERT INTO subscriptions (agent, channel, sender, since, created) VALUES (?, '*', ?, 0, 0)").run(`a${i}`, person.id);
  }
  for (let i = 0; i < POSTS; i++) db.prepare("INSERT INTO posts (channel, sender, text, ts) VALUES (?, ?, 'x', 0)").run(`c${i % 40}`, `a${i % AGENTS}`);
  db.exec("COMMIT");
  const t = performance.now();
  board.receive("mac", { type: "hello", home: "~", engines, busy: [] });
  const ms = performance.now() - t;
  console.log("hello ms", Math.round(ms));
  expect(ms).toBeLessThan(1500);
});
