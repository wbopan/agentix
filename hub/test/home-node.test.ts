import { once } from "node:events";
import WebSocket from "ws";
import { testHub } from "./node-host";
import { expect, it, vi } from "vitest";

it("reserves and lists home on the Node Hub", async () => {
  const { base } = await testHub({ APP_KEY: "app", RUNNER_KEY: "runner" });
  const socket = new WebSocket(base.replace("http", "ws") + "/exec/local", {
    headers: { Authorization: "Bearer runner" },
  });
  await once(socket, "open");
  try {
    const ready = new Promise<void>(resolve => {
      socket.on("message", dataFrame => {
        const { type, path, id } = JSON.parse(String(dataFrame));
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
      const res = await fetch(base + path, { headers: { Authorization: "Bearer app" } });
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
  } finally {
    socket.close();
  }
}, 15000);
