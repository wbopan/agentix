import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { start } from "../src/node";

function snapshot(data: string, output: string) {
  execFileSync("python3", ["-I", "scripts/snapshot.py", "--data", data, "--output", output],
    { timeout: 10000, stdio: "pipe" });
}

it("exports committed WAL rows, deadlines and file references from one Node Hub snapshot", async () => {
  const data = mkdtempSync(join(tmpdir(), "hub snapshot #"));
  const output = join(data, "copy");
  const host = start({ port: 0, host: "127.0.0.1", data, token: "tok" });
  await once(host.server, "listening");
  const db = new DatabaseSync(join(data, "hub.db"));
  try {
    const boot = host.hub.events.boot();
    host.hub.broadcastEvent({ type: "list" });
    const head = host.hub.events.head();
    void host.hub.board;
    void host.hub.artifacts;
    const t = Date.now() + 3600000;
    expect(db.prepare("PRAGMA journal_mode").get()?.journal_mode).toBe("wal");
    db.exec(`
      PRAGMA wal_autocheckpoint=0;
      INSERT INTO agents(name,token,channel,machine,cwd,engine,model,delivered,created,retry_at,holding_due)
        VALUES ('a','test','a','local','.','codex','test',1,1,${t+2},${t+3});
      INSERT INTO ci_watches VALUES ('a','repo','target','sha','push','[]','[]',0,${t+1});
      INSERT INTO ci_receipts VALUES ('old',1);
      INSERT INTO later(sender,channel,title,text,recipients,at) VALUES ('a','a','','','[]',${t});
      INSERT OR REPLACE INTO host_alarm VALUES(1,${t});
      INSERT INTO posts(channel,sender,text,ts) VALUES ('a','a','one',1);
      INSERT INTO user_messages(id,seq,agent,channel,text,created_at,updated_at,attached_outputs)
        VALUES ('m',1,'a','a','text',1,1,'[{"kind":"file","ref":"../untrusted"},{"kind":"link","ref":"https://example.org"}]');
      INSERT INTO artifact_approvals(session,rel_path,approved_at,mtime,sha256) VALUES ('s','result',1,2,'sum');
      BEGIN IMMEDIATE;
      INSERT INTO posts(channel,sender,text,ts) VALUES ('a','a','two',2);
    `);
    snapshot(data, output);
    db.exec("COMMIT");
    const path = join(output, "hub.db");
    const read = () => JSON.parse(readFileSync(join(output, "manifest.json"), "utf8"));
    const record = read();
    expect(statSync(output).mode & 0o777).toBe(0o700);
    expect(statSync(path).mode & 0o077).toBe(0);
    expect(record).toMatchObject({
      format: 1, boot, head, sha256: createHash("sha256").update(readFileSync(path)).digest("hex"),
      counts: { posts: 1, later: 1 }, sequences: { posts: 1 }, last_message_seq: 1, last_post_seq: 1,
      deadlines: { later: { count: 1, earliest_ms: t }, ci_watches: { count: 1, earliest_ms: t+1 },
        retry: { count: 1, earliest_ms: t+2 }, holding: { count: 1, earliest_ms: t+3 } },
      earliest_ms: t, host_alarm_ms: t,
      attachments: [{ message_id: "m", agent: "a", machine: "local", ref: "../untrusted" }],
      approvals: [{ session: "s", rel_path: "result", mtime: 2, sha256: "sum" }],
    });
    const frozen = new DatabaseSync(path, { readOnly: true });
    try {
      expect(frozen.prepare("SELECT text FROM posts").all()).toEqual([{ text: "one" }]);
      expect(frozen.prepare("PRAGMA integrity_check").get()?.integrity_check).toBe("ok");
    } finally { frozen.close(); }
    expect(db.prepare("SELECT count(*) AS n FROM posts").get()?.n).toBe(2);
    expect(() => snapshot(data, output)).toThrow(/FileExistsError/);
    expect(read()).toEqual(record);
    db.exec("UPDATE user_messages SET attached_outputs='{}'");
    const invalid = join(data, "invalid");
    expect(() => snapshot(data, invalid)).toThrow(/Invalid attachment list/);
    expect(existsSync(join(invalid, "manifest.json"))).toBe(false);
    expect(existsSync(join(invalid, "hub.db"))).toBe(false);
    expect(() => snapshot(join(data, "missing"), invalid)).toThrow(/FileNotFoundError/);
  } finally {
    db.close();
    await host.close();
    rmSync(data, { recursive: true, force: true });
  }
});
