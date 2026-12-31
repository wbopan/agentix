import { expect, it, vi } from "vitest";
import { testHub } from "./node-host";

it("rolls back mirror publication in Node SQLite", async () => {
  const { base, hub, token } = await testHub();
  const headers = { Authorization: "Bearer " + token };
  using errors = vi.spyOn(console, "error");
  const push = (stamp: string, batch: number, id: string) => fetch(base + "/sync/session?machine=m", {
    method: "POST", headers, body: JSON.stringify({
      machine: "m", id: "s", first: !batch, batch, upload_id: stamp === "old" ? "a" : "b", base_version: stamp === "old" ? 0 : 1,
      stamp, summary: {}, detail: {}, items: [{ id, ord: batch }],
    }),
  });
  const legacy = (stamp: string, first: boolean, id: string) => fetch(base + "/sync/session?machine=m", {
    method: "POST", headers, body: JSON.stringify({
      machine: "m", id: "s", first, stamp, summary: {}, detail: {}, items: [{ id, ord: 0 }],
    }),
  });
  const snapshot = () => [hub.mirror.manifest("m"), hub.mirror.sessionItems("s")];
  expect((await push("old", 0, "original")).status).toBe(200);
  const before = [{ s: "old" }, [{ id: "original", ord: 0 }]];
  expect(snapshot()).toEqual(before);
  hub.board.sql.exec("CREATE TRIGGER fail_publish BEFORE INSERT ON items WHEN NEW.id='bad' BEGIN SELECT RAISE(ABORT,'interrupted'); END");
  const resume = () => fetch(base + "/sync/manifest?machine=m", { headers });
  const resumed = await resume();
  expect(resumed.status).toBe(200);
  expect(await resumed.json()).toEqual({ counts: {}, stamps: { s: "old" }, versions: { s: 1 } });
  expect((await legacy("", true, "interrupted")).status).toBe(200);
  // A writer that already has its manifest may take over the staging slot directly.
  expect((await push("", 0, "new")).status).toBe(200);
  expect((await legacy("late", false, "stale")).status).toBe(409);
  expect(snapshot()).toEqual(before);
  const failed = await push("next", 1, "bad");
  expect(failed.status).toBe(500);
  expect(errors.mock.calls.some(call => String(call.at(-1)).includes("interrupted"))).toBe(true);
  expect(snapshot()).toEqual(before);
  expect((await push("next", 1, "retry")).status).toBe(200);
  expect((await legacy("", true, "interrupted")).status).toBe(409);
  expect(await (await resume()).json()).toMatchObject({ counts: {}, versions: { s: 2 } });
  expect((await legacy("failed", true, "bad")).status).toBe(500);
  expect((await legacy("late", false, "stale")).status).toBe(409);
  expect(snapshot()).toEqual([{ s: "next" }, [{ id: "new", ord: 0 }, { id: "retry", ord: 1 }]]);
});
