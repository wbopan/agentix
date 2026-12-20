import { buildSync } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { expect, it } from "vitest";

it("rolls back mirror publication in a SQLite Durable Object", async () => {
  const script = buildSync({
    stdin: { resolveDir: process.cwd(), contents: `
      import { Hub } from "./src/hub/hub";
      export class TestHub extends Hub {
        async fetch(req) {
          if (new URL(req.url).pathname === "/fault") {
            this.ctx.storage.sql.exec("CREATE TRIGGER fail_publish BEFORE INSERT ON items WHEN NEW.id='bad' BEGIN SELECT RAISE(ABORT,'interrupted'); END");
            return new Response("ready");
          }
          if (new URL(req.url).pathname === "/snapshot") {
            return Response.json([this.mirror.manifest("m"), this.mirror.sessionItems("s")]);
          }
          try { return await super.fetch(req); }
          catch (error) { return new Response(String(error), {status: 500}); }
        }
      }
      export default { fetch(req, env) { return env.HUB.get(env.HUB.idFromName("test")).fetch(req); } };
    ` },
    bundle: true, write: false, format: "esm",
  }).outputFiles[0].text;
  const mf = new Miniflare(convertV4MiniflareOptions({
    cf: false, modules: true, script, compatibilityDate: "2026-01-01",
    durableObjects: { HUB: { className: "TestHub", useSQLite: true } },
  }));
  const push = (stamp: string, batch: number, id: string) => mf.dispatchFetch("http://hub.test/sync/session?machine=m", {
    method: "POST", body: JSON.stringify({
      machine: "m", id: "s", first: !batch, batch, upload_id: stamp === "old" ? "a" : "b", base_version: stamp === "old" ? 0 : 1,
      stamp, summary: {}, detail: {}, items: [{ id, ord: batch }],
    }),
  });
  const legacy = (stamp: string, first: boolean, id: string) => mf.dispatchFetch("http://hub.test/sync/session?machine=m", {
    method: "POST", body: JSON.stringify({
      machine: "m", id: "s", first, stamp, summary: {}, detail: {}, items: [{ id, ord: 0 }],
    }),
  });
  const snapshot = async () => (await mf.dispatchFetch("http://hub.test/snapshot")).json();
  try {
    expect((await push("old", 0, "original")).status).toBe(200);
    const before = [{ s: "old" }, [{ id: "original", ord: 0 }]];
    expect(await snapshot()).toEqual(before);
    expect(await (await mf.dispatchFetch("http://hub.test/fault")).text()).toBe("ready");
    const resume = () => mf.dispatchFetch("http://hub.test/sync/manifest?machine=m");
    const resumed = await resume();
    expect(resumed.status).toBe(200);
    expect(await resumed.json()).toEqual({ counts: {}, stamps: { s: "old" }, versions: { s: 1 } });
    expect((await legacy("", true, "interrupted")).status).toBe(200);
    // A writer that already has its manifest may take over the staging slot directly.
    expect((await push("", 0, "new")).status).toBe(200);
    expect((await legacy("late", false, "stale")).status).toBe(409);
    expect(await snapshot()).toEqual(before);
    const failed = await push("next", 1, "bad");
    expect(failed.status).toBe(500);
    expect(await failed.text()).toContain("interrupted");
    expect(await snapshot()).toEqual(before);
    expect((await push("next", 1, "retry")).status).toBe(200);
    expect((await legacy("", true, "interrupted")).status).toBe(409);
    expect(await (await resume()).json()).toMatchObject({ counts: {}, versions: { s: 2 } });
    expect((await legacy("failed", true, "bad")).status).toBe(500);
    expect((await legacy("late", false, "stale")).status).toBe(409);
    expect(await snapshot()).toEqual([{ s: "next" }, [{ id: "new", ord: 0 }, { id: "retry", ord: 1 }]]);
  } finally {
    await mf.dispose();
  }
}, 15000);
