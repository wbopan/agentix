import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { start } from "../src/node";

const hash = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const reference = { source_machine: "previous", message_id: "m", ref: "~/artifacts/group/paper.txt" };
const key = "artifacts/group/paper.txt";
const legacy = "durable/group/paper.txt";
const bucket = ".agentix/hub/state/objects.db";
const archive = "previous/conv/archive";
const metadata = { customMetadata: { version: "42", meta: '{"name":"sample"}' },
  httpMetadata: { contentType: "application/gzip" } };
const upload = ".local/share/agentix/uploads/s/photo";

it("reconciles independent source bytes, references and retired mirrors against an offline restore", async () => {
  const root = mkdtempSync(join(tmpdir(), "verify hub #"));
  const data = join(root, "data"), core = join(root, "core"), cold = join(root, "cold");
  const restored = join(core, "home/.agentix/hub");
  const source = join(root, "frozen.db");
  const inventory = join(root, "inventory");
  const host = start({ port: 0, host: "127.0.0.1", data, token: "test", credentials: {} });
  try {
    await once(host.server, "listening");
    try {
      void host.hub.board;
      void host.hub.mirror;
      host.hub.events.boot();
      const port = (host.server.address() as AddressInfo).port;
      const r = await fetch("http://127.0.0.1:" + port + "/state/" + key, {
        method: "PUT", body: "new", headers: { Authorization: "Bearer test", "X-Artifact-Sha256": hash("old") },
      });
      expect(r.status).toBe(200);
      const base = "http://127.0.0.1:" + port;
      const headers = { Authorization: "Bearer test" };
      const sync = await fetch(base + "/sync/session?machine=previous", {
        method: "POST", headers, body: JSON.stringify({ machine: "previous", id: "chat", stamp: "done",
          summary: {}, detail: {}, upload_id: "first", batch: 0, base_version: 0, first: true, items: [{ id: "i" }] }),
      });
      expect(await sync.json()).toEqual({ items: 1 });
      expect(await (await fetch(base + "/sync/manifest?machine=previous&versioned=1", { headers })).json())
        .toMatchObject({ stamps: { chat: "done" }, counts: { chat: 1 } });
      expect((await fetch(base + "/state/" + archive, {
        method: "PUT", headers: { ...headers, "X-State-Version": "42", "X-State-Meta": metadata.customMetadata.meta },
        body: Buffer.alloc(1048577),
      })).status).toBe(200);
      const db = new DatabaseSync(join(data, "hub.db"));
      try {
        db.exec(`
          INSERT INTO sessions(id,machine,summary,detail,archived,worker,sort,stamp)
            VALUES ('s','previous','{}','{}',1,0,0,'1');
          INSERT INTO items VALUES ('s','item',1,'{"text":"hi"}');
          INSERT INTO retired VALUES ('s','previous',1,'a'),('chat','previous',1,'a');
          INSERT INTO user_messages(id,seq,agent,channel,text,created_at,updated_at,attached_outputs)
            VALUES ('m',1,'a','a','test',1,1,'[{"kind":"file","ref":"~/artifacts/group/paper.txt"}]');
        `);
      } finally { db.close(); }
    } finally { await host.close(); }
    copyFileSync(join(data, "hub.db"), source);
    mkdirSync(join(core, "home/.agentix"), { recursive: true });
    mkdirSync(join(core, "home/.local/share/agentix/uploads/s"), { recursive: true });
    mkdirSync(join(cold, "home/artifacts/group"), { recursive: true });
    writeFileSync(join(cold, "home", key), "new");
    writeFileSync(join(core, "home", upload), "pic");
    execFileSync("python3", ["-I", "scripts/snapshot.py", "--data", data, "--output", restored], { timeout: 5000 });
    mkdirSync(join(restored, "state"));
    const store = join(core, "home", bucket);
    copyFileSync(join(data, "state/objects.db"), store);
    function change(path: string, sql: string) {
      const db = new DatabaseSync(path);
      try { db.exec(sql); } finally { db.close(); }
    }
    change(store, "INSERT INTO objects SELECT 'durable/group/paper.txt',1,'{}',body FROM objects WHERE key='artifacts/group/paper.txt'");
    function index(base: string, names: string[]) {
      return Object.fromEntries(names.map(name => {
        const bytes = readFileSync(join(base, "home", name));
        return [name, [bytes.length, hash(bytes)]];
      }));
    }
    writeFileSync(join(cold, "manifest.json"), JSON.stringify({
      version: 1, group: "cold", source: 2, files: index(cold, [key]),
    }));
    type Candidate = {
      source_machine: string | null; message_id: string | null; ref: string | null; object_key: string | null;
      target_rel: string | null; size: number; sha256: string; status?: string; metadata?: typeof metadata;
    };
    const rows: Candidate[] = [
      { ...reference, object_key: key, target_rel: key, size: 3, sha256: hash("new") },
      { ...reference, object_key: legacy, target_rel: null, size: 3, sha256: hash("new") },
      { source_machine: "previous", message_id: null, ref: null, object_key: archive, metadata,
        target_rel: null, size: 1048577, sha256: hash(Buffer.alloc(1048577)) },
      { source_machine: "local", message_id: null, ref: null, object_key: null, target_rel: upload,
        size: 3, sha256: hash("pic") },
    ];
    let n = 0;
    function check(expected: number, input = rows, encode = (row: Candidate) => JSON.stringify(row)) {
      const report = join(root, "report-" + ++n);
      writeFileSync(inventory, input.map(encode).join("\n"));
      const db = new DatabaseSync(store);
      const meta = db.prepare("SELECT count(*) objects,max(uploaded) max_uploaded_ms,sum(length(body)) bytes FROM objects").get();
      db.close();
      writeFileSync(join(core, "manifest.json"), JSON.stringify({
        version: 1, group: "core", hub: true, source: 1, bucket_source: 3, databases: { [bucket]: meta },
        files: index(core, [".agentix/hub/manifest.json", ".agentix/hub/hub.db", bucket, upload]),
      }));
      const result = spawnSync("python3", ["-I", "scripts/reconcile.py", "--source", source, "--core", core,
        "--cold", cold, "--inventory", inventory, "--report", report], { timeout: 5000, encoding: "utf8" });
      expect(result.status, result.stderr + result.stdout).toBe(expected);
      expect(result.stderr + result.stdout).not.toContain(reference.ref);
      expect(statSync(report).mode & 0o077).toBe(0);
      const lines = readFileSync(report, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
      if (expected === 2) expect(lines).not.toContainEqual(expect.objectContaining({ kind: "generation" }));
      return lines;
    }

    expect(check(0)).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "mirror", source_machine: "previous", items: 1, status: "ok" }),
      expect.objectContaining({ kind: "retired", status: "ok" }),
      expect.objectContaining({ kind: "alias", preferred: key, fallback: legacy, status: "ok" }),
    ]));
    change(source, `
      UPDATE mirror_uploads SET stamp='' WHERE session='chat';
      INSERT INTO mirror_stage VALUES ('chat','staged',2,'{}');
    `);
    expect(check(1)).toEqual(expect.arrayContaining([
      expect.objectContaining({ status: "pending", kind: "mirror_uploads", session: "chat" }),
      expect.objectContaining({ status: "pending", kind: "mirror_stage", session: "chat" }),
    ]));
    change(source, "DELETE FROM mirror_stage WHERE session='chat'; UPDATE mirror_uploads SET stamp='done' WHERE session='chat'");
    expect(check(1, rows.map(row => ({ ...row, metadata: undefined })))).toContainEqual(
      expect.objectContaining({ object_key: archive, issues: ["metadata_mismatch"] }));
    change(store, `UPDATE objects SET metadata=json_set(metadata,'$.customMetadata.version','41') WHERE key='${archive}'`);
    expect(check(1)).toContainEqual(expect.objectContaining({ object_key: archive, issues: ["metadata_mismatch"] }));
    change(store, `UPDATE objects SET metadata='{' WHERE key='${archive}'`);
    expect(check(1)).toContainEqual(expect.objectContaining({
      object_key: archive, issues: expect.arrayContaining(["invalid_metadata"]),
    }));
    change(store, `UPDATE objects SET metadata='${JSON.stringify(metadata)}' WHERE key='${archive}'`);
    const duplicate = (value: unknown) => JSON.stringify(value).replace('"version":"42"', '"version":"99","version":"42"');
    change(store, `UPDATE objects SET metadata=CAST(metadata AS BLOB) WHERE key='${archive}'`);
    expect(check(1)).toContainEqual(expect.objectContaining({
      object_key: archive, issues: expect.arrayContaining(["invalid_metadata"]),
    }));
    change(store, `UPDATE objects SET metadata='${duplicate(metadata)}' WHERE key='${archive}'`);
    expect(check(1)).toContainEqual(expect.objectContaining({
      object_key: archive, issues: expect.arrayContaining(["invalid_metadata"]),
    }));
    change(store, `UPDATE objects SET metadata='${JSON.stringify(metadata)}' WHERE key='${archive}'`);
    check(2, rows, duplicate);
    change(source, "UPDATE user_messages SET attached_outputs=CAST(attached_outputs AS BLOB)");
    check(2);
    change(source, "UPDATE user_messages SET attached_outputs=CAST(attached_outputs AS TEXT)");
    expect(check(0)).toContainEqual(expect.objectContaining({ kind: "generation", status: "ok" }));
    const nulKey = archive + "\0alt";
    const withCollision = [...rows, { ...rows[2], object_key: nulKey }];
    change(store, `
      INSERT INTO objects SELECT key||char(0)||'alt',uploaded,metadata,body FROM objects WHERE key='${archive}';
      UPDATE objects SET metadata='{}' WHERE key='${archive}';
    `);
    change(source, "UPDATE retired SET rowid=10 WHERE session='s'; UPDATE user_messages SET agent='other'");
    expect(check(1, withCollision)).toEqual(expect.arrayContaining([
      expect.objectContaining({ status: "changed", kind: "retired", session: "s" }),
      expect.objectContaining({ status: "changed", kind: "reference", message_id: "m" }),
      expect.objectContaining({ object_key: archive, issues: expect.arrayContaining(["metadata_mismatch"]) }),
      expect.objectContaining({ object_key: nulKey, issues: expect.arrayContaining(["unsafe_key"]) }),
    ]));
    change(source, "UPDATE retired SET rowid=1 WHERE session='s'; UPDATE user_messages SET agent='a'");
    change(store, `DELETE FROM objects WHERE instr(key,char(0))>0;
      UPDATE objects SET metadata='${JSON.stringify(metadata)}' WHERE key='${archive}'`);
    expect(check(0)).toContainEqual(expect.objectContaining({ kind: "generation", status: "ok" }));
    expect(check(1, rows.slice(0, 2))).toContainEqual(
      expect.objectContaining({ kind: "object", object_key: "previous/conv/archive", status: "unexpected" }));
    expect(check(1, rows.slice(2))).toContainEqual(expect.objectContaining({ ref: reference.ref, status: "unmapped" }));
    expect(check(1, rows.map(row => ({ ...row, source_machine: null })))).toContainEqual(
      expect.objectContaining({ issues: ["unknown_origin"] }));
    expect(check(1, rows.map(row => ({ ...row, status: "unresolved" })))).toContainEqual(
      expect.objectContaining({ issues: ["unresolved_source"] }));
    change(source, `
      INSERT INTO agents(name,token,channel,machine,cwd,engine,model,delivered,created,session_id)
        VALUES ('a','test','a','previous','.','test','test',1,1,'absent')
    `);
    expect(check(1)).toContainEqual(expect.objectContaining({ kind: "assignment", session: "absent", status: "unresolved" }));
    change(source, "UPDATE agents SET session_id=NULL WHERE name='a'");
    expect(check(0)).toContainEqual(expect.objectContaining({ kind: "generation", status: "ok" }));
    change(store, "UPDATE objects SET body=CAST('old' AS BLOB) WHERE key='artifacts/group/paper.txt'");
    expect(check(1)).toEqual(expect.arrayContaining([
      expect.objectContaining({ status: "conflict", preferred: key, fallback: legacy }),
      expect.objectContaining({ object_key: key, issues: ["object_mismatch"] }),
    ]));
    change(store, "DELETE FROM objects WHERE key='durable/group/paper.txt'");
    change(source, "UPDATE items SET body='{}'");
    rmSync(join(cold, "home", key));
    symlinkSync(join(core, "home", upload), join(cold, "home", key));
    expect(check(1)).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "mirror", status: "changed" }),
      expect.objectContaining({ object_key: legacy, issues: ["missing_object"] }),
      expect.objectContaining({ object_key: key, issues: expect.arrayContaining(["unverified_file"]) }),
    ]));
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 20000);
