// Exercise the two hosts together without mixing the Worker's and runner's ambient TS types.
import { once } from "node:events";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { crc32, deflateSync } from "node:zlib";
import { expect, it, vi } from "vitest";
import { decodeHttpBody } from "@agentix/protocol";
import { compressible } from "../src/link/tunnel";
import { start } from "../../hub/src/node";
import { buildRouter } from "../src/api/routes";
import { Link } from "../src/link/index";
import { PluginStats } from "../src/plugins/pluginstats";
import { Store } from "../src/store/index";
import { AgentUse } from "../src/usage/agentuse";

function png() {
  const u32 = n => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    return Buffer.concat([u32(data.length), body, u32(crc32(body))]);
  };
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", Buffer.concat([u32(800), u32(400), Buffer.from([8, 2, 0, 0, 0])])),
    chunk("IDAT", deflateSync(Buffer.alloc(400 * 2401), { level: 0 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

it.each(["image/png", "IMAGE/JPEG; foo=bar", "video/webm", "audio/mp4", "application/pdf", "application/zip", "application/gzip"])(
  "skips deflate for %s", mime => expect(compressible(mime)).toBe(false),
);

it.each(["application/json", "text/plain", "image/svg+xml; charset=utf-8"])(
  "keeps deflate for %s", mime => expect(compressible(mime)).toBe(true),
);

it("serves files through the real Node Hub and Link", async () => {
  const root = mkdtempSync(join(process.env.HOME, "media-"));
  const state = join(root, "state"), agyDir = join(root, "agy");
  mkdirSync(state);
  mkdirSync(agyDir);
  const host = start({ port: 0, host: "127.0.0.1", data: join(root, "hub"), token: "test" });
  await once(host.server, "listening");
  const hubUrl = "http://127.0.0.1:" + host.server.address().port;
  const store = new Store({ agyDir, stateDir: state, readOnly: true });
  store.booting = false;
  store.scanned = true;
  const pluginStats = new PluginStats({ state, convDirs: [agyDir], claudeDir: null, codexDir: null, enabled: () => ({}) });
  const agentUse = new AgentUse(join(state, "usage.db"), [agyDir], undefined, "", "");
  const router = buildRouter({ store, pluginStats, agentUse, startedAt: Date.now() / 1000, readOnly: true });
  const link = new Link(store, router, { machine: "test-box", key: "test", hubUrl,
    enableServices: false, enableR2: false, enableMirror: false, stateDir: state });
  const get = (name, headers = {}) => fetch(hubUrl + "/v1/fs" + root + "/" + name, {
    headers: { Authorization: "Bearer test", ...headers }, signal: AbortSignal.timeout(5000),
  });
  // Only advance the heartbeat interval. Network IO and deadlines use real time.
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  void link.run();
  try {
    await vi.waitFor(() => expect(host.hub.live("test-box")).toBeTruthy(), { timeout: 4000 });
    const raw = png();
    writeFileSync(join(root, "test.png"), raw);
    const frames = vi.spyOn(host.hub, "webSocketMessage");
    // Hold Hub receipts on the real socket. A small range must still finish
    // while the larger GET is stalled, and draining receipts must resume it.
    const socket = host.hub.live("test-box");
    const send = socket.send.bind(socket);
    const held = [];
    const outgoing = vi.spyOn(socket, "send").mockImplementation(data => {
      if (typeof data === "string" && data.startsWith("{") && JSON.parse(data).type === "http_ack") held.push(data);
      else send(data);
    });
    const res = await get("test.png");
    await vi.waitFor(() => expect(held.length).toBe(8), { timeout: 4000 });
    // The bulk window is full and cannot drain. The normal heartbeat must
    // reach the Hub and make it all the way back over this same WebSocket.
    const pong = new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("heartbeat blocked by bulk transfer")), 2000);
      const receive = data => {
        if (String(data) !== "pong") return;
        clearTimeout(timeout);
        link.ws.off("message", receive);
        resolve();
      };
      link.ws.on("message", receive);
    });
    vi.advanceTimersByTime(20_000);
    await expect(pong).resolves.toBeUndefined();
    expect(host.hub.ctx.getWebSocketAutoResponseTimestamp(socket)).toBeInstanceOf(Date);
    const partial = await get("test.png", { Range: "bytes=0-7" });
    expect(partial.status).toBe(206);
    expect(Buffer.from(await partial.arrayBuffer())).toEqual(raw.subarray(0, 8));
    const text = "x".repeat(17000);
    writeFileSync(join(root, "small.txt"), text);
    expect(await (await get("small.txt")).text()).toBe(text);
    expect(held.length).toBe(8);
    outgoing.mockRestore();
    held.forEach(send);
    expect(res.status).toBe(200);
    expect(Buffer.from(await res.arrayBuffer()).equals(raw)).toBe(true);
    const bodies = frames.mock.calls.flatMap(([, data]) => typeof data === "string" ? [] : [decodeHttpBody(data)]);
    const bulk = bodies.filter(frame => frame.ack);
    expect(bulk.length).toBe(Math.ceil(raw.length / 65536));
    expect(bulk.reduce((n, frame) => n + frame.bytes.length, 0)).toBe(raw.length);
    const tag = res.headers.get("etag");
    expect(tag).toBeTruthy();
    const cached = await get("test.png", { "If-None-Match": "W/" + tag });
    expect.soft(cached.status).toBe(304);
    expect(cached.headers.get("etag")).toBe(tag);
    expect.soft((await cached.arrayBuffer()).byteLength).toBe(0);
    const thumb = await get("test.png?thumb=1", { "If-None-Match": tag });
    expect(thumb.status).toBe(200);
    expect.soft(thumb.headers.get("etag")).not.toBe(tag);
    const small = Buffer.from(await thumb.arrayBuffer());
    if (process.platform === "darwin" || spawnSync("/usr/bin/python3", ["-I", "-c", "from PIL import Image"]).status === 0) {
      expect.soft(thumb.headers.get("content-type")).toBe("image/jpeg");
      expect.soft(small.length).toBeLessThan(raw.length);
      expect.soft(small.readUInt16BE()).toBe(0xffd8);
    } else {
      expect(small.equals(raw)).toBe(true);
    }
    const heads = frames.mock.calls.map(([, data]) => typeof data === "string" && data.startsWith("{") && JSON.parse(data))
      .filter(m => m.type === "http_head" && m.headers?.["Content-Type"] === "image/png");
    expect(heads.length).toBeGreaterThan(0);
    expect(heads[0].z).toBeUndefined();
    const svg = "<svg>" + " ".repeat(200000) + "</svg>";
    writeFileSync(join(root, "test.svg"), svg);
    expect(await (await get("test.svg")).text()).toBe(svg);
    const invalid = Buffer.alloc(80000, 1);
    writeFileSync(join(root, "bad.png"), invalid);
    const fallback = await get("bad.png?thumb=1");
    expect(fallback.headers.get("content-type")).toBe("image/png");
    expect(Buffer.from(await fallback.arrayBuffer()).equals(invalid)).toBe(true);
    const again = await get("test.png?thumb=1", { "If-None-Match": thumb.headers.get("etag") });
    expect(again.status).toBe(304);
  } finally {
    link.halt();
    vi.useRealTimers();
    await host.close();
    pluginStats.stop();
    agentUse.stop();
    store.telemetry.close();
  }
});
