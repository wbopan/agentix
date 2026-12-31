import { execFileSync } from "node:child_process";
import { untar } from "../src/api/tar";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildAlertPayload, buildBackgroundClearPayload } from "../src/apns";
import { isExcluded } from "../src/sync/shared";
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

describe("local tar archives", () => {
  it("reads regular files from a tar archive", () => {
    const dir = makeTemp();
    writeFileSync(join(dir, "hello.txt"), "world");
    const raw = execFileSync("tar", ["-cf", "-", "-C", dir, "hello.txt"]);
    const members = untar(raw);
    expect(members.length).toBe(1);
    expect(members[0].name).toBe("hello.txt");
    expect(members[0].data.toString("utf8")).toBe("world");
  });
});

describe("sync/shared, apns, and telemetry", () => {
  it("excludes build/git paths", () => {
    const prevInst = process.env.AGENTIX_INSTANCE;
    process.env.AGENTIX_INSTANCE = "default";
    try {
      expect(isExcluded(".claude/settings.json")).toBe(false);
      expect(isExcluded(".gemini/config/plugins/foo")).toBe(true);
    } finally {
      if (prevInst === undefined) delete process.env.AGENTIX_INSTANCE;
      else process.env.AGENTIX_INSTANCE = prevInst;
    }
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
