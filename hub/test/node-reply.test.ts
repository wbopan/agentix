import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { buffer } from "node:stream/consumers";
import { gunzipSync, gzipSync } from "node:zlib";
import { expect, it } from "vitest";
import { start } from "../src/node";
import { reply } from "../src/node-reply";

function get(server: http.Server, url: string, headers: Record<string, string>, method = "GET") {
  const { port } = server.address() as { port: number };
  return new Promise<http.IncomingMessage>((resolve, reject) => {
    http.get({ host: "127.0.0.1", port, path: url, headers, method }, resolve).on("error", reject);
  });
}

it("negotiates gzip on the Node host and revalidates compressed assets with weak validators", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-asset-"));
  const body = Buffer.from(JSON.stringify({ data: "abc".repeat(4096) }));
  fs.writeFileSync(path.join(dir, "test.json"), body);
  fs.writeFileSync(path.join(dir, "small.txt"), "a".repeat(1023));
  fs.writeFileSync(path.join(dir, "test.png"), body);
  const host = start({ port: 0, host: "127.0.0.1", data: dir, web: dir });
  try {
    await once(host.server, "listening");
    const auth = { Authorization: "Bearer " + host.token };
    const gzip = { ...auth, "Accept-Encoding": "gzip" };
    for (const value of ["gzip", "br, GZip ; Q=0.3", "*;q=0.1"]) {
      const res = await get(host.server, "/test.json", { ...auth, "Accept-Encoding": value });
      const raw = await buffer(res);
      expect(res.headers.vary).toBe("Accept-Encoding");
      expect(res.headers["content-encoding"]).toBe("gzip");
      expect(res.headers["content-length"]).toBe(String(raw.length));
      expect(gunzipSync(raw)).toEqual(body);
      expect(res.headers.etag).toMatch(/^W\//);
    }
    for (const url of ["/test.json", "/test.png", "/small.txt"]) {
      const res = await get(host.server, url, gzip);
      await buffer(res);
      const tag = res.headers.etag!;
      const strong = tag.replace(/^W\//, "");
      expect(tag).toBe(url === "/test.json" ? "W/" + strong : strong);
      const head = await get(host.server, url, gzip, "HEAD");
      expect(head.headers.etag).toBe(tag);
      expect(head.headers["content-encoding"]).toBeUndefined();
      expect((await buffer(head)).length).toBe(0);
      for (const validator of [strong, "W/" + strong, "*"]) {
        const cached = await get(host.server, url, { ...gzip, "If-None-Match": validator });
        expect(cached.statusCode).toBe(304);
        expect(cached.headers.etag).toBe(tag);
        expect(cached.headers.vary).toBe("Accept-Encoding");
        expect(cached.headers["content-encoding"]).toBeUndefined();
        expect((await buffer(cached)).length).toBe(0);
      }
    }
    for (const value of ["", "br", "gzip;q=0", "*, gzip;q=0.00", "gzip;q=2", "gzip;q=0.2, identity", "notgzip"]) {
      const res = await get(host.server, "/test.json", value ? { ...auth, "Accept-Encoding": value } : auth);
      expect(res.headers.vary).toBe("Accept-Encoding");
      expect(res.headers["content-encoding"]).toBeUndefined();
      expect(await buffer(res)).toEqual(body);
    }
    const ranged = await get(host.server, "/test.json", { ...gzip, Range: "bytes=0-1023" });
    expect(ranged.headers["content-encoding"]).toBeUndefined();
    expect(await buffer(ranged)).toEqual(body);
    const feed = await get(host.server, "/v1/events", gzip);
    expect(feed.headers["content-encoding"]).toBeUndefined();
    for await (const chunk of feed) {
      expect(chunk.toString()).toContain("data:");
      break;
    }
  } finally {
    await host.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it("preserves Vary and bypasses partial, encoded, small and non-text responses", async () => {
  const body = "a".repeat(1024);
  const cases = [
    new Response(body, { headers: { Vary: "Origin", "Content-Length": "1" } }),
    new Response(body.slice(1), { headers: { Vary: "Origin, accept-encoding" } }),
    new Response(body, { status: 206 }),
    new Response(body, { headers: { "Content-Range": "bytes 0-1023/2048" } }),
    new Response(body, { headers: { "Cache-Control": "private, no-transform" } }),
    new Response(body, { headers: { "Content-Type": "text/event-stream; charset=utf-8" } }),
    new Response(body, { headers: { "Content-Type": "image/png" } }),
    new Response(gzipSync(body, { level: 0 }), { headers: { "Content-Type": "text/plain", "Content-Encoding": "gzip" } }),
    new Response(null, { status: 204, headers: { Vary: "*" } }),
  ];
  const server = http.createServer((_, res) => reply(res, cases.shift()!));
  server.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const next = () => get(server, "/", { "Accept-Encoding": "gzip" });
    const encoded = await next();
    const bytes = await buffer(encoded);
    expect(encoded.headers.vary).toBe("Origin, Accept-Encoding");
    expect(encoded.headers["content-length"]).toBe(String(bytes.length));
    expect(gunzipSync(bytes).toString()).toBe(body);
    for (const answer of [...cases]) {
      const expected = Buffer.from(await answer.clone().arrayBuffer());
      const res = await next();
      expect(res.headers["content-encoding"]).toBe(answer.headers.get("Content-Encoding") ?? undefined);
      expect(res.headers.vary).toBe(answer.headers.get("Vary") ?? "Accept-Encoding");
      expect(await buffer(res)).toEqual(expected);
    }
  } finally {
    server.close();
  }
});

it("streams oversize text before EOF and preserves the buffered prefix and remaining bytes", async () => {
  const prefix = Buffer.alloc(8 * 1024 * 1024, 97);
  let finish!: () => void;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(prefix);
      controller.enqueue(Buffer.from("b"));
      finish = () => {
        controller.enqueue(Buffer.from("c"));
        controller.close();
      };
    },
  });
  const answer = new Response(body, { headers: { "Content-Type": "text/plain", "Content-Length": "10000" } });
  const server = http.createServer((_, res) => reply(res, answer));
  server.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const res = await get(server, "/", { "Accept-Encoding": "gzip" });
    finish();
    expect(res.headers["content-encoding"]).toBeUndefined();
    expect(res.headers["content-length"]).toBeUndefined();
    expect((await buffer(res)).equals(Buffer.concat([prefix, Buffer.from("bc")]))).toBe(true);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
