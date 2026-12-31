import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as httpsServer } from "node:https";
import { connect, createServer as tcpServer } from "node:net";
import { join, resolve } from "node:path";
import { buildSync } from "esbuild";
import { expect, it, onTestFinished, vi } from "vitest";
import { WebSocketServer } from "ws";
import { connectViaProxy } from "../src/env/proxy";
import { dist, listen, port, setup, wait } from "./cli-fixture";

it("rejects invalid session input at both the Hub and runner before creating anything", async () => {
  const f = setup();
  const hub = join(f.home, "hub.cjs");
  buildSync({ entryPoints: [resolve(__dirname, "../../hub/src/node.ts")], platform: "node", bundle: true, outfile: hub });
  const n = await port();
  const url = "http://127.0.0.1:" + n;
  f.launch([hub, "--port", String(n)], { AGENTIX_TOKEN: "tok" });
  await vi.waitFor(async () => expect((await fetch(url + "/health")).ok).toBe(true), wait);
  const { e, sessionId } = await f.engine();
  e.detach();
  const { base } = await f.runner(url);
  await vi.waitFor(() => expect(f.output()).toContain("connected to ws"), wait);
  for (const server of [url, base]) {
    const res = await fetch(server + "/v1/sessions", {
      method: "POST", headers: { Authorization: "Bearer tok", "Content-Type": "application/json" },
      body: JSON.stringify({ engine: "claude-code", text: 123 }),
    });
    expect.soft(res.status, server + " " + await res.text()).toBe(server === url ? 405 : 400);
    for (const [suffix, body] of [
      ["", "{"], ["", "null"], ["", '{"attachments":"bad"}'],
      ["/messages", '{"text":"hello","invert":"false"}'], ["/messages", '{"text":" "}'],
      ["/organize", '{"pin_folded":"false"}'], ["/model", '{"model":3}'],
    ]) {
      const path = "/v1/sessions" + (suffix ? "/" + sessionId + suffix : "");
      const bad = await fetch(server + path, {
        method: "POST", headers: { Authorization: "Bearer tok", "Content-Type": "application/json" }, body,
      });
      expect(bad.status, path + " " + await bad.text()).toBe(server === url && !suffix ? 405 : 400);
    }
  }
  expect(readFileSync(f.log, "utf8")).not.toContain('"session/prompt"');
  const headers = { Authorization: "Bearer tok", "Content-Type": "application/json" };
  const agents = async () => (await (await fetch(url + "/api/agents", { headers })).json() as { session_id: string }[])
    .map(a => a.session_id).sort();
  const sessions = async () => {
    const list = await (await fetch(base + "/v1/sessions")).json() as { sessions: { id: string }[] };
    return list.sessions.map(s => s.id).sort();
  };
  await vi.waitFor(async () => expect(await agents()).toContain("home-everything"), wait);
  const before = [await agents(), await sessions()];
  const invalid = [null, { data: 123 }, { data: "%%%" }, { data: "abc" }, { name: [], data: "AA==" }];
  for (const server of [url, base]) {
    for (const attachment of invalid) {
      const res = await fetch(server + "/v1/sessions", {
        method: "POST", headers, body: JSON.stringify({ engine: "claude-code", attachments: [attachment] }),
      });
      expect.soft(res.status, await res.text()).toBe(server === url ? 405 : 400);
      expect.soft([await agents(), await sessions()]).toEqual(before);
    }
  }
  expect.soft(readFileSync(f.log, "utf8").split('"session/new"')).toHaveLength(2);
  const path = "/v1/sessions/" + sessionId;
  const ask = await fetch(base + path + "/messages", {
    method: "POST", headers, body: JSON.stringify({ text: "ASK_USER" }),
  });
  expect(ask.status).toBe(202);
  const question = async () => {
    const detail = await (await fetch(base + path)).json() as { session: { question: unknown } };
    return detail.session.question;
  };
  await vi.waitFor(async () => expect(await question(), f.output()).toMatchObject({ options: [{ id: "review" }] }), wait);
  const pending = await question();
  for (const server of [url, base]) {
    const res = await fetch(server + path + "/messages", {
      method: "POST", headers, body: JSON.stringify({ text: "invalid", attachments: [{ data: 123 }] }),
    });
    expect(res.status).toBe(400);
    expect.soft(await question()).toEqual(pending);
  }
  const valid = await fetch(url + path + "/messages", {
    method: "POST", headers, body: JSON.stringify({ attachments: [{ name: "test.txt", data: "b2s=\n" }] }),
  });
  expect(valid.status, await valid.text()).toBe(202);
  const dir = join(f.state, "uploads", sessionId);
  const files = readdirSync(dir);
  expect(files).toHaveLength(1);
  expect(readFileSync(join(dir, files[0]), "utf8")).toBe("ok");
});

it("sends individual titles only for current sessions on older hubs", async () => {
  const f = setup();
  const srv = createServer((_, res) => res.end('{"files":{}}'));
  const ws = new WebSocketServer({ server: srv });
  onTestFinished(() => { ws.close(); });
  writeFileSync(join(f.state, "board.json"), JSON.stringify({ agents: { old: "a", live: "a" } }));
  writeFileSync(join(f.state, "claude.json"), JSON.stringify({ old: { cwd: f.home }, live: { cwd: f.home } }));
  writeFileSync(join(f.state, "organize.json"), JSON.stringify({ sessions: { old: { title: "Old" }, live: { title: "Live" } } }));
  const received: unknown[] = [];
  ws.on("connection", peer => peer.on("message", data => {
    const frame = JSON.parse(String(data));
    if (frame.type === "hello") peer.send(JSON.stringify({
      type: "names", agents: { a: { session: "live", notify: true } }, explicit_messaging_default: true, caps: { recycle: 1 },
    }));
    if (frame.type === "title" || frame.type === "titles") received.push(frame);
  }));
  await f.runner("http://127.0.0.1:" + await listen(srv));
  await vi.waitFor(() => expect(received).toEqual([{ type: "title", session_id: "live", title: "Live" }]), wait);
});

it("ignores invalid WebSocket frames and handles the next valid request", async () => {
  const f = setup();
  const srv = createServer((_, res) => res.end('{"files":{}}'));
  const ws = new WebSocketServer({ server: srv });
  onTestFinished(() => { ws.close(); });
  const ids: unknown[] = [];
  ws.on("connection", peer => peer.on("message", data => {
    const frame = JSON.parse(String(data));
    if (frame.type === "hello") {
      peer.send("{");
      peer.send(JSON.stringify({
        type: "send", agent: "invalid", engine: "claude-code", turn: "wrong", cwd: f.home,
        session_id: "missing", by: null, text: "ping", model: "",
      }));
      peer.send(JSON.stringify({ type: "http", id: 1, method: "GET", path: "/v1/sessions", content_type: null, chunks: -1 }));
      for (const id of ["invalid", 2]) peer.send(JSON.stringify({
        type: "http", id, method: "GET", path: "/v1/sessions", content_type: null, chunks: 0,
      }));
    }
    if (frame.type === "http_head") ids.push(frame.id);
    if (frame.agent === "invalid") ids.push("invalid turn");
  }));
  const { child } = await f.runner("http://127.0.0.1:" + await listen(srv));
  await vi.waitFor(() => expect(ids, f.output()).toContain(2), wait);
  expect(ids).toEqual([2]);
  expect(child.exitCode).toBeNull();
});

it.each(["http", "https", "bypass", "wss"])("uses a shared proxy policy for live runner HTTP and WS (%s)", async mode => {
  const f = setup();
  const cert = join(f.home, "cert.pem");
  const key = join(f.home, "key.pem");
  const tls = mode === "https" || mode === "wss";
  if (tls) execFileSync("openssl", [
    "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes",
    "-keyout", key, "-out", cert, "-days", "1", "-subj", "/CN=localhost", "-addext", "subjectAltName=IP:127.0.0.1",
  ], { stdio: "pipe" });
  const options = tls ? { key: readFileSync(key), cert: readFileSync(cert) } : {};
  const srv = mode === "wss" ? httpsServer(options) : createServer();
  const requestsAtTarget: string[] = [];
  srv.on("request", (req, res) => {
    requestsAtTarget.push(req.headers["proxy-authorization"] || "");
    res.end('{"files":{}}');
  });
  const target = await listen(srv);
  const ws = new WebSocketServer({ server: srv });
  onTestFinished(() => { ws.close(); });
  let hello = false;
  ws.on("connection", peer => peer.on("message", data => {
    if (JSON.parse(String(data)).type === "hello") hello = true;
  }));
  const proxy = tls ? httpsServer(options) : createServer();
  const requests: string[] = [];
  const tunnels: string[] = [];
  proxy.on("request", (req, res) => {
    requests.push(req.headers["proxy-authorization"] || "");
    res.end('{"files":{}}');
  });
  proxy.on("connect", (req, socket, head) => {
    tunnels.push(req.headers["proxy-authorization"] || "");
    const upstream = connect(target, "127.0.0.1", () => {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) upstream.write(head);
      upstream.pipe(socket).pipe(upstream);
    });
    socket.on("error", () => upstream.destroy());
    upstream.on("error", () => socket.destroy());
    onTestFinished(() => { socket.destroy(); upstream.destroy(); });
  });
  const proxyUrl = (tls ? "https" : "http") + "://test:pass@127.0.0.1:" + await listen(proxy);
  const { child } = await f.runner((mode === "wss" ? "https" : "http") + "://127.0.0.1:" + target, {
    [mode === "wss" ? "HTTPS_PROXY" : "HTTP_PROXY"]: proxyUrl, NO_PROXY: mode === "bypass" ? "*" : "",
    ...(tls ? { NODE_EXTRA_CA_CERTS: cert } : {}),
  });
  await vi.waitFor(() => expect(hello, f.output()).toBe(true), wait);
  const auth = "Basic " + Buffer.from("test:pass").toString("base64");
  if (mode === "wss") {
    expect(tunnels.length).toBeGreaterThanOrEqual(2);
    expect(new Set(tunnels)).toEqual(new Set([auth]));
    expect(new Set(requestsAtTarget)).toEqual(new Set([""]));
  } else {
    expect(tunnels).toEqual(mode === "bypass" ? [] : [auth]);
    if (mode === "bypass") expect(requests).toEqual([]);
    else expect(requests).toContain(auth);
  }
  expect(child.exitCode).toBeNull();
});

it.each(["eof", "tls"])("bounds a proxy handshake ending in %s", async mode => {
  const srv = tcpServer(sock => {
    sock.on("error", () => sock.destroy());
    sock.once("data", () => {
      if (mode === "eof") sock.end();
      else sock.write("HTTP/1.1 200 OK\r\n\r\n");
    });
  });
  const proxy = new URL("http://127.0.0.1:" + await listen(srv));
  await expect(connectViaProxy(proxy, new URL("wss://hub.test"), { timeoutMs: 250 })).rejects.toThrow(mode === "eof" ? /closed/ : /timed out/);
}, 2000);

it.each(["uplink", "state"])("rejects retired %s mode before startup", async mode => {
  const cmd = mode === "uplink" ? "uplink" : "";
  const f = setup();
  const child = f.launch([join(dist, "runner.mjs"), ...(cmd ? [cmd, "m"] : [])], cmd ? {} : { AGENTIX_STATE: "r2" });
  await once(child, "exit");
  expect(child.exitCode, f.output()).toBe(2);
  expect(f.output()).toContain(cmd ? "Unknown runner command" : "Remote state sync has been retired");
});
