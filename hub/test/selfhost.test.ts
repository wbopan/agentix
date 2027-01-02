import { TestEngine } from "./local-engine";
import { seedObject } from "./history-fixtures";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createSecureServer } from "node:http2";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { DiskBucket } from "../src/disk-bucket";
import { start } from "../src/node";
import { NodeApns } from "../src/node-apns";

const dirs: string[] = [];
function temp() {
  const dir = mkdtempSync(join(tmpdir(), "selfhost-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it("persists opaque keys, metadata, range reads, grouped pagination across restarts", async () => {
  const dir = temp();
  const bucket = new DiskBucket(dir);
  const meta = { customMetadata: { tag: "x" }, httpMetadata: { contentType: "text/plain" } };
  try {
    for (const key of ["a/b/c", "a/b/d", "a/c", "a/d/e", "../escape", "outside"]) seedObject(dir, key, "abcdef", meta);
    seedObject(dir, "empty", "");
    expect(await (await bucket.get("empty"))!.text()).toBe("");
    const page = await bucket.list({ prefix: "a/", delimiter: "/", limit: 1 });
    expect(page).toMatchObject({ delimitedPrefixes: ["a/b/"], truncated: true, objects: [] });
    const rest = await bucket.list({ prefix: "a/", delimiter: "/", cursor: page.cursor });
    expect(rest).toMatchObject({ delimitedPrefixes: ["a/d/"], truncated: false, objects: [{ ...meta, key: "a/c" }] });
    const many = await bucket.list({ prefix: "a/", limit: 2 });
    expect((await bucket.list({ prefix: "a/", cursor: many.cursor })).objects.map(o => o.key)).toEqual(["a/c", "a/d/e"]);
  } finally { bucket.close(); }
  const saved = new DiskBucket(dir);
  try {
    expect(await saved.head("../escape")).toMatchObject({ ...meta, size: 6 });
    const part = await saved.get("a/c", { range: { offset: 1, length: 2 } });
    expect(part?.range).toEqual({ offset: 1, length: 2 });
    expect(await part!.text()).toBe("bc");
    expect(await (await saved.get("a/c", { range: { suffix: 3 } }))!.text()).toBe("def");
    await expect(saved.get("a/c", { range: { offset: 7 } })).rejects.toThrow(RangeError);
  } finally { saved.close(); }
});

async function listen(local?: TestEngine) {
  const data = temp();
  const host = start({ local, data, port: 0, host: "127.0.0.1", token: "single" });
  await once(host.server, "listening");
  const base = "http://127.0.0.1:" + (host.server.address() as { port: number }).port;
  return { host, base, data };
}
const auth = (key: string) => ({ Authorization: "Bearer " + key });

it.each([true, false])("separates keys and serves scoped HTML grants from disk (local=%s)", async local => {
  for (const key of ["runner", "app", "hub", "plugin"]) vi.stubEnv(key.toUpperCase() + "_KEY", key);
  const { host, base, data } = await listen(local ? new TestEngine("m") : undefined);
  const file = "/home/ada/artifacts/demo/index.html";
  seedObject(join(data, "state"), "artifacts/demo/index.html", "abcdef", { httpMetadata: { contentType: "text/html" } });
  try {
    expect([host.server.requestTimeout, host.server.keepAliveTimeout, host.server.headersTimeout]).toEqual([0, 65000, 70000]);
    for (const key of ["hub", "app", "runner", "plugin", "single"]) {
      const headers = auth(key);
      expect((await fetch(base + "/api/agents", { headers })).status).toBe(["hub", "app"].includes(key) ? 200 : 401);
      const shared = base + "/sync/shared";
      expect((await fetch(shared, { headers })).status).toBe(404);
      expect((await fetch(shared, { headers: { Cookie: "agentix_web=" + key } })).status).toBe(404);
      expect((await fetch(base + "/mcp/" + key, { method: "POST", body: '{"jsonrpc":"2.0","id":1,"method":"ping"}' })).status)
        .toBe(key === "plugin" ? 200 : 401);
    }
    for (const method of ["GET", "PUT", "DELETE"]) {
      expect((await fetch(base + "/state/artifacts/demo/index.html", { method, headers: auth("runner") })).status).toBe(404);
    }
    const raw = await fetch(base + "/v1/fs" + file, { headers: { ...auth("app"), Range: "bytes=1-3" } });
    expect(raw.status).toBe(206);
    expect(raw.headers.get("content-range")).toBe("bytes 1-3/6");
    expect(raw.headers.get("content-disposition")).toBe("attachment");
    expect(raw.headers.get("content-security-policy")).toBe("sandbox");
    expect(await raw.text()).toBe("bcd");
    const open = base + "/__fs/open?machine=m&path=" + file;
    expect((await fetch(open + "&token=runner")).status).toBe(401);
    const grant = await fetch(open + "&token=app", { redirect: "manual" });
    expect(grant.status).toBe(302);
    const link = base + grant.headers.get("location");
    const page = await fetch(link);
    expect(page.headers.get("content-security-policy")).toBe("sandbox allow-scripts allow-forms");
    expect(await page.text()).toBe("abcdef");
    expect((await fetch(link.replace("/demo/", "/other/"))).status).toBe(403);
  } finally { await host.close(); }
});

it("delivers runner pushes over TLS h2, refreshes on 403 and removes 400/410 devices", async () => {
  const dir = temp();
  const pem = join(dir, "key.pem");
  const certFile = join(dir, "cert.pem");
  execFileSync("openssl", ["req", "-x509", "-nodes", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256",
    "-keyout", pem, "-out", certFile, "-days", "1", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost"]);
  const key = readFileSync(pem, "utf8");
  const cert = readFileSync(certFile);
  const server = createSecureServer({ key, cert });
  const tokens: string[] = [];
  const protocols: string[] = [];
  server.on("session", session => { protocols.push(String(session.alpnProtocol)); });
  server.on("stream", (stream, headers) => {
    let body = "";
    stream.on("data", data => { body += data; });
    stream.on("end", () => {
      const device = headers[":path"]!.split("/").pop();
      if (device === "good") tokens.push(String(headers.authorization));
      const status = device === "bad" ? 400 : device === "old" ? 410 : tokens.length === 1 ? 403 : 200;
      expect(headers["apns-topic"]).toBe("io.example.test");
      expect(JSON.parse(body).aps.badge).toBe(4);
      stream.respond({ ":status": status });
      stream.end(JSON.stringify({ reason: status === 403 ? "ExpiredProviderToken" : "BadDeviceToken" }));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as { port: number }).port;
  const client = new NodeApns({ ca: cert, servername: "localhost" });
  vi.stubEnv("APNS", JSON.stringify({ key_id: "test", team_id: "test", key }));
  vi.stubEnv("APNS_TOPIC", "io.example.test");
  const engine = new TestEngine("m");
  const { host, base } = await listen(engine);
  host.hub.env.pushPost = (url, init) => client.post("https://127.0.0.1:" + port + new URL(url).pathname, init);
  const post = (path: string, body: unknown) => fetch(base + path, { method: "POST", body: JSON.stringify(body), headers: auth("single") });
  try {
    for (const token of ["old", "bad", "good"]) expect((await post("/v1/devices/push", { device_id: token, token })).status).toBe(200);
    const send = () => engine.callbacks.push({ push_type: "alert", payload: { aps: {} }, badge: 4 });
    expect(await send()).toMatchObject({ sent: 1, devices: 3 });
    expect(await send()).toMatchObject({ sent: 1, devices: 1 });
    expect(tokens).toHaveLength(3);
    expect(tokens[0]).not.toBe(tokens[1]);
    expect(tokens[1]).toBe(tokens[2]);
    expect(protocols).toEqual(["h2"]);
  } finally { await host.close(); client.close(); server.close(); }
}, 15000);

it("delivers a local alert and its clear over the authenticated Mac event stream", async () => {
  vi.stubEnv("APNS", undefined);
  vi.stubEnv("APNS_TOPIC", undefined);
  const engine = new TestEngine("m");
  const { host, base } = await listen(engine);
  const signal = AbortSignal.timeout(5000);
  try {
    const url = base + "/v1/events?notifications=mac";
    expect((await fetch(url, { signal })).status).toBe(401);
    const response = await fetch(url, { headers: auth("single"), signal });
    expect(response.status).toBe(200);
    expect(response.headers.get("X-Agentix-APNs")).toBe("off");
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
    const alert = { aps: { alert: { title: "Ready", body: "Done" } }, session_id: "a" };
    const clear = { aps: { "content-available": 1 }, swarm_clear: "a" };
    await engine.callbacks.push({ push_type: "alert", payload: alert });
    await engine.callbacks.push({ push_type: "background", payload: clear });
    let data = "";
    while (!data.includes("swarm_clear")) {
      const chunk = await reader.read();
      if (chunk.done) break;
      data += chunk.value;
    }
    await reader.cancel();
    const events = data.split("\n").filter(line => line.startsWith("data: ") && line.includes("local_notification"));
    expect(events.map(line => JSON.parse(JSON.parse(line.slice(6)).notification))).toEqual([alert, clear]);
  } finally { await host.close(); }
});
