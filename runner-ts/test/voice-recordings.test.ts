import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { setup } from "./cli-fixture";

it("writes WAVs at the advertised voice paths without rounding decimal IDs or changing UUIDs", async () => {
  const f = setup();
  writeFileSync(join(f.state, "volcengine.json"), JSON.stringify({ api_key: "test" }));
  const { base } = await f.runner();
  const config = await fetch(base + "/v1/asr/direct");
  expect(config.status).toBe(200);
  const { recording_dir } = await config.json() as { recording_dir: string };
  const recordings = new Map([
    ["9876543210123456789", Buffer.from([1, 2])],
    ["9876543210123456790", Buffer.from([3, 4])],
    ["12345678-1234-4567-89ab-123456789abc", Buffer.from([5, 6])],
  ]);
  for (const [name, body] of recordings) {
    const res = await fetch(base + "/v1/asr/recordings/" + name, {
      method: "POST", headers: { "Content-Type": "application/octet-stream" }, body,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ path: join(recording_dir, name + ".wav") });
  }
  for (const [name, pcm] of recordings) {
    const wav = readFileSync(join(recording_dir, name + ".wav"));
    expect(wav.toString("ascii", 8, 12)).toBe("WAVE");
    expect(wav.subarray(44)).toEqual(pcm);
  }
});

it("serves keyless recording options and only includes vocabulary on explicit opt-in", async () => {
  const f = setup();
  const { base } = await f.runner();
  const get = (query: string) => fetch(base + "/v1/asr/direct" + query);
  expect((await get("")).status).toBe(503);
  const options = await get("?device=1");
  expect(options.status).toBe(200);
  expect(await options.json()).toMatchObject({ recording_dir: expect.any(String) });
  writeFileSync(join(f.state, "volcengine.json"), JSON.stringify({ api_key: "test" }));
  for (const query of ["", "?device=1", "?device=1&context=1"]) {
    const config = await (await get(query)).json() as { api_key?: string; start: { request: object } };
    expect(config.api_key).toBe(query ? undefined : "test");
    expect("corpus" in config.start.request).toBe(query.endsWith("&context=1"));
  }
});
