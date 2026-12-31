// Keep transport-specific tests separate from end-to-end file and preview coverage.
import { setup } from "./cli-fixture";
import { once } from "node:events";
import { ChildProcess, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { crc32, deflateSync } from "node:zlib";
import { expect, it, vi } from "vitest";
import { setImmediate } from "node:timers/promises";
import WebSocket, { WebSocketServer } from "ws";
import { carry } from "../../hub/src/hub/relay";
import { decodeHttpBody, encodeHttpBody } from "@agentix/protocol";
import { compressible, TunnelWindow } from "../src/link/tunnel";
import { start } from "../../hub/src/node";
import { makeThumbnail } from "../src/api/local-files";
import { statNs } from "../src/api/files";
import { buildRouter } from "../src/api/routes";
import { Link } from "../src/link/index";
import { pluginPlaces, PluginStats } from "../src/plugins/pluginstats";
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

it("passes released credits on when woken transfers are canceled in the same tick", async () => {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  const ws = new WebSocket("ws://127.0.0.1:" + server.address().port);
  const [peer] = await once(server, "connection");
  await once(ws, "open");
  const received = [];
  peer.binaryType = "arraybuffer";
  peer.on("message", data => received.push(decodeHttpBody(data).id));
  const window = new TunnelWindow();
  const send = (id, signal) => window.send(ws, id, Buffer.from("x"), true, false, true, signal);
  const live = new AbortController();
  try {
    for (let i = 0; i < 8; i++) await send(1, live.signal);
    const canceled = Array.from({ length: 8 }, () => new AbortController());
    const waiting = canceled.map(ac => send(2, ac.signal));
    const last = send(3, live.signal);
    await setImmediate();
    for (const ac of canceled) {
      window.ack();
      ac.abort();
    }
    await Promise.all(waiting);
    await vi.waitFor(() => expect(received).toEqual([...Array(8).fill(1), 3]));
    await last;
  } finally {
    live.abort();
    ws.terminate();
    server.close();
  }
});

it("shares conversions, bounds cold starts and skips canceled previews", async () => {
  const root = mkdtempSync(join(process.env.HOME, "gallery-"));
  const paths = ["a.png", "b.png", "c.png", "d.png"].map(name => join(root, name));
  for (const path of paths) writeFileSync(path, png());
  const preview = (i, signal) => makeThumbnail(paths[i], statNs(paths[i]), signal);
  const spawn = vi.spyOn(ChildProcess.prototype, "spawn");
  const started = () => spawn.mock.calls.flatMap(([opts]) => opts.args.filter(arg => paths.includes(arg)));
  const duplicate = new AbortController(), queued = new AbortController();
  try {
    const work = [preview(0, duplicate.signal), preview(0), preview(1), preview(2, queued.signal), preview(3)];
    expect(started()).toEqual(paths.slice(0, 2));
    duplicate.abort();
    queued.abort();
    const [first, shared, , canceled] = await Promise.all(work);
    expect(first).toBe(shared);
    expect(canceled).toBeNull();
    expect(started()).toEqual([paths[0], paths[1], paths[3]]);
  } finally {
    spawn.mockRestore();
  }
});

it("handles tunnel credit, heartbeat and late frames on a real socket", async () => {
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
    enableServices: false, stateDir: state });
  const request = (path, headers = {}, method = "GET") => fetch(hubUrl + path, {
    method,
    headers: { Authorization: "Bearer test", ...headers }, signal: AbortSignal.timeout(5000),
  });
  const get = (name, headers) => request("/v1/fs" + root + "/" + name, headers);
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
    const heads = frames.mock.calls.map(([, data]) => typeof data === "string" && data.startsWith("{") && JSON.parse(data))
      .filter(m => m.type === "http_head" && m.headers?.["Content-Type"] === "image/png");
    expect(heads.length).toBeGreaterThan(0);
    expect(heads[0].z).toBeUndefined();
    const path = "/v1/fs" + root + "/test.png";
    // A late message can race a closed stream or a closing WebSocket.
    const pending = carry(host.hub, socket, "GET", path, null, new Uint8Array(), () => new Response());
    const id = host.hub.tunnelId;
    const receive = data => host.hub.webSocketMessage(socket, data);
    receive(JSON.stringify({ type: "http_head", id, status: 200 }));
    host.hub.tunnels.get(id).body.close();
    const frame = encodeHttpBody(id, raw.subarray(0, 8), true).buffer;
    expect.soft(() => receive(frame)).not.toThrow();
    expect.soft(() => receive(JSON.stringify({ type: "http_body", id, data: "AQ==" }))).not.toThrow();
    receive(JSON.stringify({ type: "http_end", id }));
    socket.close();
    expect.soft(() => receive(frame)).not.toThrow();
    await pending;
  } finally {
    link.halt();
    vi.useRealTimers();
    await host.close();
    pluginStats.stop();
    agentUse.stop();
    store.telemetry.close();
  }
});

it("serves files, previews and validators through the local Hub CLI", async () => {
  const f = setup();
  const root = f.home;
  const agyDir = join(root, ".gemini/antigravity-cli");
  const { url } = await f.local();
  const request = (path, headers = {}, method = "GET") => fetch(url + path, {
    method,
    headers: { Authorization: "Bearer tok", ...headers }, signal: AbortSignal.timeout(5000),
  });
  const get = (name, headers) => request("/v1/fs" + root + "/" + name, headers);
  const raw = png();
  writeFileSync(join(root, "test.png"), raw);
  const text = "x".repeat(17000);
  writeFileSync(join(root, "small.txt"), text);
  const res = await get("test.png");
  expect(res.status).toBe(200);
  expect(Buffer.from(await res.arrayBuffer()).equals(raw)).toBe(true);
  const partial = await get("test.png", { Range: "bytes=0-7" });
  expect(partial.status).toBe(206);
  expect(Buffer.from(await partial.arrayBuffer())).toEqual(raw.subarray(0, 8));
  const tag = res.headers.get("etag");
  expect(tag).toBeTruthy();
  const cached = await get("test.png", { "If-None-Match": "W/" + tag });
  expect.soft(cached.status).toBe(304);
  expect(cached.headers.get("etag")).toBe(tag);
  expect.soft((await cached.arrayBuffer()).byteLength).toBe(0);
  const preview = "/__fs/m1" + root + "/small.txt";
  const encoding = { "Accept-Encoding": "gzip" };
  const page = await request(preview, encoding);
  expect(page.headers.get("content-encoding")).toBe("gzip");
  expect(page.headers.get("etag")).toMatch(/^W\//);
  expect(await page.text()).toBe(text);
  const head = await request(preview, encoding, "HEAD");
  expect(head.status).toBe(200);
  expect(head.headers.get("etag")).toBe(page.headers.get("etag"));
  expect(head.headers.get("content-encoding")).toBeNull();
  expect((await head.arrayBuffer()).byteLength).toBe(0);
  const [thumb, duplicate] = await Promise.all([
    get("test.png?thumb=1", { "If-None-Match": tag }),
    get("test.png?thumb=1"),
  ]);
  expect(thumb.status).toBe(200);
  expect.soft(thumb.headers.get("etag")).not.toBe(tag);
  const small = Buffer.from(await thumb.arrayBuffer());
  expect(Buffer.from(await duplicate.arrayBuffer()).equals(small)).toBe(true);
  if (process.platform === "darwin" || spawnSync("/usr/bin/python3", ["-I", "-c", "from PIL import Image"]).status === 0) {
    expect.soft(thumb.headers.get("content-type")).toBe("image/jpeg");
    expect.soft(small.length).toBeLessThan(raw.length);
    expect.soft(small.readUInt16BE()).toBe(0xffd8);
  } else {
    expect(small.equals(raw)).toBe(true);
  }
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

  const sid = "00000000-0000-4000-8000-000000000777";
  const brain = join(agyDir, "brain", sid);
  mkdirSync(brain, { recursive: true });
  writeFileSync(join(brain, "test.png"), raw);
  const path = "/v1/sessions/" + sid + "/brain/test.png";
  const original = await request(path);
  expect(original.status).toBe(200);
  expect(Buffer.from(await original.arrayBuffer()).equals(raw)).toBe(true);
  const validator = original.headers.get("etag");
  expect(validator).toBeTruthy();
  const unchanged = await request(path, { "If-None-Match": validator });
  expect.soft(unchanged.status).toBe(304);
  expect.soft((await unchanged.arrayBuffer()).byteLength).toBe(0);
  const range = await request(path, { Range: "bytes=0-7" });
  expect.soft(range.status).toBe(206);
  expect.soft(Buffer.from(await range.arrayBuffer()).equals(raw.subarray(0, 8))).toBe(true);

  const iconDir = join(pluginPlaces(f.home).pluginsDir, "demo");
  mkdirSync(iconDir, { recursive: true });
  writeFileSync(join(iconDir, "icon.png"), raw);
  const icon = await request("/v1/plugins/demo/icon");
  expect(icon.status).toBe(200);
  await icon.arrayBuffer();
  const iconCheck = await request("/v1/plugins/demo/icon", { "If-None-Match": icon.headers.get("etag") });
  expect.soft(iconCheck.status).toBe(304);
  await iconCheck.arrayBuffer();
});
