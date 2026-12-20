import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { buildAlertPayload, buildBackgroundClearPayload } from "../src/apns";
import {
  pack,
  packAgy,
  packCodex,
  readMeta,
  tar,
  unpack,
  unpackAgy,
  unpackCodex,
  untar,
} from "../src/sync/moving";
import { isExcluded } from "../src/sync/shared";
import { folderFingerprint, R2State } from "../src/sync/state";
import { Telemetry } from "../src/telemetry";

const temps: string[] = [];
const makeTemp = () => {
  const d = mkdtempSync(join(tmpdir(), "agx-sync-test-"));
  temps.push(d);
  return d;
};

afterEach(() => {
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true });
});

describe("sync/moving tar.gz archives", () => {
  it("round-trips raw tar, Claude JSONL pack/unpack with cwd rewrite, Agy DB, and Codex rollout", async () => {
    const dir = makeTemp();
    const raw = tar([{ name: "hello.txt", data: Buffer.from("world") }]);
    const members = untar(raw);
    expect(members.length).toBe(1);
    expect(members[0].name).toBe("hello.txt");
    expect(members[0].data.toString("utf8")).toBe("world");

    // Claude pack/unpack + cwd rewrite
    const srcJsonl = join(dir, "s1.jsonl");
    writeFileSync(srcJsonl, JSON.stringify({ cwd: "/old/path", type: "user", message: { content: "hi" } }) + "\n");
    const blob = pack(srcJsonl, null, { session_id: "s1", source: "claude", cwd: "/old/path", title: "Test" });
    expect(readMeta(blob).title).toBe("Test");

    const dstProj = join(dir, "proj-out");
    const meta = unpack(blob, dstProj, "s1", "/new/path");
    expect(meta.source).toBe("claude");
    const unpacked = readFileSync(join(dstProj, "s1.jsonl"), "utf8");
    expect(unpacked).toContain("/new/path");
    expect(unpacked).not.toContain("/old/path");

    // Agy pack/unpack (real SQLite DB via VACUUM INTO)
    const agySrc = join(dir, "agy-src");
    mkdirSync(join(agySrc, "conversations"), { recursive: true });
    mkdirSync(join(agySrc, "annotations"), { recursive: true });
    const db = new DatabaseSync(join(agySrc, "conversations", "c1.db"));
    db.exec("CREATE TABLE steps (idx INTEGER PRIMARY KEY, data BLOB)");
    db.prepare("INSERT INTO steps VALUES (1, ?)").run(Buffer.from("hello"));
    db.close();
    writeFileSync(join(agySrc, "annotations", "c1.pbtxt"), 'title: "Demo"\n');
    const agyBlob = await packAgy(agySrc, "c1", { session_id: "c1", source: "cli", title: "Demo" });
    const agyDst = join(dir, "agy-dst");
    unpackAgy(agyBlob, agyDst, "c1");
    const db2 = new DatabaseSync(join(agyDst, "conversations", "c1.db"));
    const row = db2.prepare("SELECT count(*) AS n FROM steps").get() as { n: number };
    db2.close();
    expect(row.n).toBe(1);
    expect(readFileSync(join(agyDst, "annotations", "c1.pbtxt"), "utf8")).toContain("Demo");

    // Codex pack/unpack
    const codexBytes = Buffer.from(
      JSON.stringify({ type: "session_meta", payload: { id: "01955555-5555-7555-8555-555555555555", cwd: "/old/c", timestamp: "2026-12-19T10:00:00Z" } }) + "\n",
    );
    const codexBlob = packCodex(codexBytes, {
      session_id: "01955555-5555-7555-8555-555555555555",
      source: "codex",
      cwd: "/old/c",
    });
    const codexRoot = join(dir, "codex-sessions");
    const res = unpackCodex(codexBlob, codexRoot, "01955555-5555-7555-8555-555555555555", "/new/c");
    expect(existsSync(res.path)).toBe(true);
    expect(readFileSync(res.path, "utf8")).toContain("/new/c");
  });
});

describe("sync/shared, sync/state, apns, and telemetry", () => {
  it("excludes build/git paths, computes stable folder fingerprints, and persists in-place restart marker", () => {
    const prevInst = process.env.AGENTIX_INSTANCE;
    process.env.AGENTIX_INSTANCE = "default";
    try {
      expect(isExcluded(".claude/settings.json")).toBe(false);
      expect(isExcluded(".gemini/config/plugins/foo")).toBe(true);
    } finally {
      if (prevInst === undefined) delete process.env.AGENTIX_INSTANCE;
      else process.env.AGENTIX_INSTANCE = prevInst;
    }

    const dir = makeTemp();
    writeFileSync(join(dir, "a.txt"), "hello");
    const fp1 = folderFingerprint(dir);
    expect(fp1).toBeTruthy();
    writeFileSync(join(dir, "a.txt"), "changed!");
    expect(folderFingerprint(dir)).not.toBe(fp1);

    const stateDir = makeTemp();
    writeFileSync(join(stateDir, "r2-versions.json"), "{}");
    const r2 = new R2State({ stateDir, enabled: true });
    expect(r2.markInPlaceRestart()).toBe(false);
    expect(r2.consumeInPlaceRestart()[0]).toBe(false);
    r2.skipRestoreInPlace();
    expect(r2.markInPlaceRestart()).toBe(true);
    const [inPlace, pending] = r2.consumeInPlaceRestart();
    expect(inPlace).toBe(true);
    expect(Array.isArray(pending)).toBe(true);
    expect(r2.consumeInPlaceRestart()[0]).toBe(false);
  });

  it("builds valid APNs alert and background-clear payloads", () => {
    const alert = buildAlertPayload({
      title: "Agentix",
      body: "Build passed",
      threadId: "s1",
      badge: 3,
      userInfo: { session: "s1" },
    }) as any;
    expect(alert.aps.alert.title).toBe("Agentix");
    expect(alert.aps.badge).toBe(3);
    expect(alert.session).toBe("s1");

    const clear = buildBackgroundClearPayload(["s1"], 0) as any;
    expect(clear.aps["content-available"]).toBe(1);
    expect(clear.swarm_clear).toBe("s1");
  });

  it("records, flushes, and queries telemetry events in SQLite", () => {
    const dir = makeTemp();
    const tel = new Telemetry(join(dir, "telemetry.db"));
    const before = Date.now() / 1000 - 5;
    tel.record("http_slow", { session: "s1", ms: 1234.56, path: "/v1/sessions" });
    tel.flush();
    const rows = tel.query(before, Date.now() / 1000 + 5);
    expect(rows.length).toBe(1);
    expect(rows[0].kind).toBe("http_slow");
    expect(rows[0].session).toBe("s1");
    expect(rows[0].ms).toBe(1234.6);
    tel.close();
  });
});
