import { setup } from "./cli-fixture";
import { ChildProcess, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { crc32, deflateSync } from "node:zlib";
import { expect, it, vi } from "vitest";
import { makeThumbnail } from "../src/api/local-files";
import { statNs } from "../src/api/files";
import { pluginPlaces } from "../src/plugins/pluginstats";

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
