import { buildSync } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { expect, it, vi } from "vitest";
import { type Manifest } from "../src/export";

function options(frozen: boolean) {
  const script = buildSync({
    stdin: { resolveDir: process.cwd(), contents: frozen ? `
      export { default, Hub } from "./src/export-only";
    ` : `
      import { Hub as Live } from "./src/hub";
      export { default } from "./src/index";
      export class Hub extends Live {
        async fetch(request) {
          if (new URL(request.url).pathname === "/api/seed") {
            this.ctx.storage.sql.exec("INSERT INTO later (id,sender,channel,title,text,recipients,at) VALUES(1,'a','c','title','text','[]',1)");
            await this.ctx.storage.setAlarm(Date.now() + 60000);
            return new Response("ready");
          }
          return super.fetch(request);
        }
      }
    ` },
    bundle: true, write: false, format: "esm", external: ["cloudflare:*"],
  }).outputFiles[0].text;
  return convertV4MiniflareOptions({
    cf: false, modules: true, script, compatibilityDate: "2026-11-01",
    bindings: { HUB_KEY: "admin", APP_KEY: "app", RUNNER_KEY: "runner" },
    r2Buckets: ["STATE"], durableObjects: { HUB: { className: "Hub", useSQLite: true } },
  });
}

it("freezes the same Worker namespace and resumes overdue alarms on rollback", async () => {
  const mf = new Miniflare(options(false));
  const admin = { Authorization: "Bearer admin" };
  const runner = { Authorization: "Bearer runner" };
  const origin = "http://hub.test";
  const file = origin + "/state/artifacts/demo/item.txt";
  const url = origin + "/api/admin/export";
  const manifest = async () => {
    const response = await mf.dispatchFetch(url, { headers: admin });
    expect(response.status).toBe(200);
    return await response.json() as Manifest;
  };
  try {
    expect((await mf.dispatchFetch(file, { method: "PUT", headers: runner, body: "kept" })).status).toBe(200);
    expect((await mf.dispatchFetch(origin + "/api/seed", { headers: admin })).status).toBe(200);
    const live = await mf.dispatchFetch(origin + "/v1/events", { headers: { ...admin, Upgrade: "websocket" } });
    expect(live.status).toBe(101);
    live.webSocket!.accept();
    let closed = false;
    live.webSocket!.addEventListener("close", () => { closed = true; });
    await mf.setOptions(options(true));
    expect((await mf.dispatchFetch(url, { headers: admin })).headers.get("X-Agentix-Export-Only")).toBe("1");
    const before = await manifest();
    expect(before.counts.later).toBe(1);
    await vi.waitFor(() => expect(closed).toBe(true));
    for (const path of ["/api/agents", "/v1/events", "/sync/manifest", "/exec/m", "/mcp/key", "/__fs/open", "/state/m/"]) {
      expect((await mf.dispatchFetch(origin + path, { headers: runner })).status).toBe(503);
    }
    expect((await mf.dispatchFetch(url, { headers: runner })).status).toBe(401);
    expect((await mf.dispatchFetch(file, { headers: admin })).status).toBe(401);
    for (const method of ["PUT", "DELETE"]) expect((await mf.dispatchFetch(file, { headers: runner, method })).status).toBe(503);
    expect(await (await mf.dispatchFetch(file, { headers: runner })).text()).toBe("kept");
    expect(await manifest()).toEqual(before);
    await mf.setOptions(options(false));
    expect((await mf.dispatchFetch(origin + "/api/agents", { headers: admin })).status).toBe(200);
    await vi.waitFor(async () => expect((await manifest()).counts.later).toBe(0));
  } finally { await mf.dispose(); }
}, 20000);
