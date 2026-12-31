import { TestEngine } from "./local-engine";
import { testHub } from "./node-host";
import { expect, it, vi } from "vitest";

it("reserves and lists home on the Node Hub", async () => {
  const engine = new TestEngine("local", { engines: { codex: { default: "m", models: ["m"] } } });
  engine.request = async () => Response.json({ sessions: [] });
  const { base } = await testHub({ APP_KEY: "app" }, engine);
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
  engine.receive({ type: "titles", entries: [["home-everything", "First brief"]] });
  await vi.waitFor(async () => expect(await get("/api/agents")).toMatchObject([{ brief_title: "First brief" }]));
}, 15000);
