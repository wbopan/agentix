import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { expect, it, vi } from "vitest";

// Exercise the deployed entry point. Workers SQLite limits compound SELECTs more strictly than node:sqlite.
it("reserves and lists home on a SQLite Durable Object", async () => {
  const bundle = await build({
    entryPoints: ["src/index.ts"], bundle: true, format: "esm", external: ["cloudflare:*"], write: false,
  });
  const host = new Miniflare(convertV4MiniflareOptions({
    cf: false, modules: true, script: bundle.outputFiles[0].text, compatibilityDate: "2026-05-01",
    bindings: { RUNNER_KEY: "runner", APP_KEY: "app" },
    durableObjects: { HUB: { className: "Hub", useSQLite: true } },
  }));
  try {
    const response = await host.dispatchFetch("http://hub.test/exec/local", {
      headers: { Upgrade: "websocket", Authorization: "Bearer runner" },
    });
    expect(response.status).toBe(101);
    const socket = response.webSocket!;
    socket.accept();
    const ready = new Promise<void>(resolve => {
      socket.addEventListener("message", event => {
        const { type, path, id } = JSON.parse(String(event.data));
        if (type !== "http") return;
        if (path.startsWith("/v1/events")) return resolve();
        const data = Buffer.from(JSON.stringify({ sessions: [] })).toString("base64");
        socket.send(JSON.stringify({ type: "http_head", id, status: 200, headers: { "Content-Type": "application/json" } }));
        socket.send(JSON.stringify({ type: "http_body", id, data }));
        socket.send(JSON.stringify({ type: "http_end", id }));
      });
    });
    socket.send(JSON.stringify({ type: "hello", engines: { codex: { default: "m", models: ["m"] } }, busy: [] }));
    await ready;
    const get = async (path: string) => {
      const res = await host.dispatchFetch("http://hub.test" + path, { headers: { Authorization: "Bearer app" } });
      const text = await res.text();
      expect(res.status, text).toBe(200);
      return JSON.parse(text) as unknown;
    };
    expect(await get("/v1/sessions")).toMatchObject({
      home_agent: "everything", sessions: [{ id: "home-everything", is_home: true }],
    });
    expect(await get("/v1/sessions/home-everything")).toMatchObject({
      session: { id: "home-everything", can_send: true, items: [] },
    });
    expect(await get("/api/agents")).toMatchObject([{ name: "everything", is_home: true }]);
    socket.send(JSON.stringify({ type: "titles", entries: [["home-everything", "First brief"]] }));
    await vi.waitFor(async () => expect(await get("/api/agents")).toMatchObject([{ brief_title: "First brief" }]));
    socket.close();
  } finally {
    await host.dispose();
  }
}, 15000);
