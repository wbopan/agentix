import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as httpsServer } from "node:https";
import { connect, createServer as tcpServer } from "node:net";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { connectViaProxy } from "../src/env/proxy";
import { dist, listen, setup, wait } from "./cli-fixture";

it("rejects invalid session input at both the Hub and runner before creating anything", async () => {
  const f = setup();
  const { e, sessionId } = await f.engine();
  e.detach();
  const { url, base } = await f.local();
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

it.each(["http", "https", "bypass", "secure"])("uses the configured proxy for live runner fetches (%s)", async mode => {
  const f = setup();
  const cert = join(f.home, "cert.pem");
  const key = join(f.home, "key.pem");
  const tls = mode === "https" || mode === "secure";
  if (tls) execFileSync("openssl", [
    "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes",
    "-keyout", key, "-out", cert, "-days", "1", "-subj", "/CN=localhost", "-addext", "subjectAltName=IP:127.0.0.1",
  ], { stdio: "pipe" });
  const options = tls ? { key: readFileSync(key), cert: readFileSync(cert) } : {};
  const srv = mode === "secure" ? httpsServer(options) : createServer();
  const requestsAtTarget: string[] = [];
  srv.on("request", (req, res) => {
    requestsAtTarget.push(req.headers["proxy-authorization"] || "");
    res.end('{"files":{}}');
  });
  const target = await listen(srv);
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
  // Run fetches from a real runner overlay after proxy installation.
  const overlay = join(f.home, "requests.mjs");
  const url = (mode === "secure" ? "https" : "http") + "://127.0.0.1:" + target;
  writeFileSync(overlay, `for (let i = 0; i < 2; i++) {
    const res = await fetch(${JSON.stringify(url)});
    if (!(await res.json()).files) throw new Error("bad proxy response");
  }
  console.log("fetches complete");`);
  const { child } = await f.runner({
    AGENTIX_RUNNER_OVERLAY: overlay,
    [mode === "secure" ? "HTTPS_PROXY" : "HTTP_PROXY"]: proxyUrl, NO_PROXY: mode === "bypass" ? "*" : "",
    ...(tls ? { NODE_EXTRA_CA_CERTS: cert } : {}),
  });
  expect(f.output()).toContain("fetches complete");
  const auth = "Basic " + Buffer.from("test:pass").toString("base64");
  if (mode === "secure") {
    expect(tunnels.length).toBeGreaterThanOrEqual(2);
    expect(new Set(tunnels)).toEqual(new Set([auth]));
    expect(new Set(requestsAtTarget)).toEqual(new Set([""]));
  } else {
    expect(tunnels).toEqual([]);
    if (mode === "bypass") {
      expect(requests).toEqual([]);
      expect(requestsAtTarget).toEqual(["", ""]);
    } else expect(requests).toEqual([auth, auth]);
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
  await expect(connectViaProxy(proxy, new URL("https://hub.test"), { timeoutMs: 250 })).rejects.toThrow(mode === "eof" ? /closed/ : /timed out/);
}, 2000);

it.each(["uplink", "state"])("rejects retired %s mode before startup", async mode => {
  const cmd = mode === "uplink" ? "uplink" : "";
  const f = setup();
  const child = f.launch([join(dist, "runner.mjs"), ...(cmd ? [cmd, "m"] : [])], cmd ? {} : { AGENTIX_STATE: "r2" });
  await once(child, "exit");
  expect(child.exitCode, f.output()).toBe(2);
  expect(f.output()).toContain(cmd ? "Unknown runner command" : "Remote state sync has been retired");
});
