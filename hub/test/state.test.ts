import { describe, expect, it } from "vitest";
import { ARTIFACT_MAX_BYTES, state } from "../src/state";

function bucket() {
  const kept = new Map<string, { body: Uint8Array; customMetadata: Record<string, string>; httpMetadata?: Record<string, string>; uploaded: Date }>();
  const r2 = {
    async head(key: string) {
      const o = kept.get(key);
      return o ? { key, size: o.body.byteLength, uploaded: o.uploaded, customMetadata: o.customMetadata, httpMetadata: o.httpMetadata } : null;
    },
    async get(key: string) {
      const o = kept.get(key);
      if (!o) return null;
      return {
        key,
        size: o.body.byteLength,
        uploaded: o.uploaded,
        body: o.body,
        customMetadata: o.customMetadata,
        httpMetadata: o.httpMetadata,
        async arrayBuffer() { return o.body.buffer.slice(o.body.byteOffset, o.body.byteOffset + o.body.byteLength); },
        async text() { return new TextDecoder().decode(o.body); },
      };
    },
    async put(key: string, body: ArrayBuffer | Uint8Array | string, opts: { customMetadata?: Record<string, string>; httpMetadata?: Record<string, string> }) {
      const bytes = body instanceof Uint8Array
        ? new Uint8Array(body)
        : typeof body === "string"
          ? new TextEncoder().encode(body)
          : new Uint8Array(body);
      kept.set(key, {
        body: bytes,
        customMetadata: opts?.customMetadata ?? {},
        httpMetadata: opts?.httpMetadata,
        uploaded: new Date(0),
      });
    },
    async delete(key: string) { kept.delete(key); },
    async list({ prefix }: { prefix: string }) {
      const objects = [...kept].filter(([k]) => k.startsWith(prefix))
        .map(([key, o]) => ({
          key,
          size: o.body.byteLength,
          uploaded: o.uploaded,
          customMetadata: o.customMetadata,
          httpMetadata: o.httpMetadata,
        }));
      return { objects, truncated: false };
    },
  };
  return { env: { STATE: r2 as unknown as R2Bucket }, kept };
}

const put = (path: string, version: number, body: string) =>
  new Request(`https://x${path}`, { method: "PUT", body, headers: { "X-State-Version": String(version), "X-State-Meta": '{"agent":"a"}' } });

describe("state", () => {
  it("keeps the newest version and refuses an older one", async () => {
    const { env, kept } = bucket();
    expect((await state(put("/state/cloud/conv/s1", 2, "two"), env, "/state/cloud/conv/s1")).status).toBe(200);
    const late = await state(put("/state/cloud/conv/s1", 2, "late"), env, "/state/cloud/conv/s1");
    expect(late.status).toBe(409);
    expect(await late.json()).toMatchObject({ version: 2 });
    expect(new TextDecoder().decode(kept.get("cloud/conv/s1")?.body)).toBe("two");
    const got = await state(new Request("https://x/state/cloud/conv/s1"), env, "/state/cloud/conv/s1");
    expect(got.headers.get("X-State-Version")).toBe("2");
  });

  it("lists one machine's keys with their versions", async () => {
    const { env } = bucket();
    const files = "/state/cloud/files/home/ada/.local/state/coord";
    await state(put(files, 1, "w"), env, files);
    await state(put("/state/other/conv/s9", 1, "x"), env, "/state/other/conv/s9");
    // The chat list's organization is a machine's object too (app-bugs#172).
    expect((await state(put("/state/cloud/org", 1, "{}"), env, "/state/cloud/org")).status).toBe(200);
    const listed = await (await state(new Request("https://x/state/cloud/"), env, "/state/cloud/")).json() as { items: unknown[] };
    expect(listed.items).toEqual([
      { key: "files/home/ada/.local/state/coord", version: 1, size: 1, uploaded: 0, meta: { agent: "a" } },
      { key: "org", version: 1, size: 2, uploaded: 0, meta: { agent: "a" } },
    ]);
  });

  it("answers 404 for keys outside conv/ and files/", async () => {
    const { env } = bucket();
    expect((await state(new Request("https://x/state/cloud/etc/passwd"), env, "/state/cloud/etc/passwd")).status).toBe(404);
    expect((await state(new Request("https://x/state/cloud/ws/repo"), env, "/state/cloud/ws/repo")).status).toBe(404);
    expect((await state(new Request("https://x/state/cloud/organize"), env, "/state/cloud/organize")).status).toBe(404);
  });

  it("puts, gets, lists, and soft-deletes artifact files across agent and shared scopes (with legacy durable/ fallback)", async () => {
    const { env, kept } = bucket();
    // Seed a legacy durable/ object to verify transparent read, list dedup, and delete cleanup.
    await env.STATE.put("durable/legacy/old.html", "<h1>old</h1>", {
      customMetadata: { mtime: "1733270000", size: "12", sha256: "0".repeat(64) },
      httpMetadata: { contentType: "text/html; charset=utf-8" },
    });

    const putReq = new Request("https://x/state/artifacts/ws-art/sub/%E6%96%B9%E6%A1%88.md", {
      method: "PUT",
      body: "# Plan\nHello",
      headers: { "Content-Type": "text/markdown; charset=utf-8", "X-Artifact-Mtime": "1733280000.5" },
    });
    const r1 = await state(putReq, env, "/state/artifacts/ws-art/sub/%E6%96%B9%E6%A1%88.md");
    expect(r1.status).toBe(200);
    const j1 = await r1.json() as any;
    expect(j1.ok).toBe(true);
    expect(j1.key).toBe("ws-art/sub/方案.md");
    expect(j1.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(j1.mtime).toBe(1733280000.5);
    expect(j1.size).toBe(12);
    expect(kept.has("artifacts/ws-art/sub/方案.md")).toBe(true);

    const sharedPut = new Request("https://x/state/artifacts/shared/ref.json", {
      method: "PUT",
      body: '{"v":1}',
      headers: { "Content-Type": "application/json; charset=utf-8", "X-Artifact-Mtime": "1733280100" },
    });
    expect((await state(sharedPut, env, "/state/artifacts/shared/ref.json")).status).toBe(200);

    // GET single file returns raw content + headers
    const got = await state(new Request("https://x/state/artifacts/ws-art/sub/%E6%96%B9%E6%A1%88.md"), env, "/state/artifacts/ws-art/sub/%E6%96%B9%E6%A1%88.md");
    expect(got.status).toBe(200);
    expect(await got.text()).toBe("# Plan\nHello");
    expect(got.headers.get("Content-Type")).toBe("text/markdown; charset=utf-8");
    expect(got.headers.get("X-Artifact-Sha256")).toBe(j1.sha256);
    expect(got.headers.get("X-Artifact-Mtime")).toBe("1733280000.5");
    expect(got.headers.get("X-Artifact-Size")).toBe("12");
    expect(got.headers.get("ETag")).toBe(`"${j1.sha256}"`);

    // Legacy R2 durable/ object is transparently readable via /state/artifacts/
    const gotLegacy = await state(new Request("https://x/state/artifacts/legacy/old.html"), env, "/state/artifacts/legacy/old.html");
    expect(gotLegacy.status).toBe(200);
    expect(await gotLegacy.text()).toBe("<h1>old</h1>");

    // LIST global /state/artifacts/ and scoped /state/artifacts/shared/
    const all = await (await state(new Request("https://x/state/artifacts/"), env, "/state/artifacts/")).json() as { items: any[] };
    expect(all.items.map((i) => i.key).sort()).toEqual(["legacy/old.html", "shared/ref.json", "ws-art/sub/方案.md"]);
    const scoped = await (await state(new Request("https://x/state/artifacts/shared/"), env, "/state/artifacts/shared/")).json() as { items: any[] };
    expect(scoped.items).toHaveLength(1);
    expect(scoped.items[0]).toMatchObject({ key: "shared/ref.json", size: 7, mtime: 1733280100, contentType: "application/json; charset=utf-8" });

    // DELETE soft-deletes into artifacts-trash/ with 30-day expiry metadata
    const del = await state(new Request("https://x/state/artifacts/ws-art/sub/%E6%96%B9%E6%A1%88.md", { method: "DELETE" }), env, "/state/artifacts/ws-art/sub/%E6%96%B9%E6%A1%88.md");
    expect(del.status).toBe(200);
    const dj = await del.json() as any;
    expect(dj.ok).toBe(true);
    expect(dj.trashed).toBe(true);
    expect(dj.trashKey).toMatch(/^artifacts-trash\/\d+\/ws-art\/sub\/方案\.md$/);
    expect(kept.has("artifacts/ws-art/sub/方案.md")).toBe(false);
    const trashed = kept.get(dj.trashKey);
    expect(trashed).toBeTruthy();
    expect(new TextDecoder().decode(trashed!.body)).toBe("# Plan\nHello");
    expect(trashed!.customMetadata.originalKey).toBe("artifacts/ws-art/sub/方案.md");
    expect(Number(trashed!.customMetadata.expiresAt) - Number(trashed!.customMetadata.deletedAt)).toBe(30 * 86400);

    // Deleting again is idempotent
    const del2 = await state(new Request("https://x/state/artifacts/ws-art/sub/%E6%96%B9%E6%A1%88.md", { method: "DELETE" }), env, "/state/artifacts/ws-art/sub/%E6%96%B9%E6%A1%88.md");
    expect(await del2.json()).toEqual({ ok: true, trashed: false });

    // Deleting a legacy durable/ object cleans it up so it never resurrects
    const delLegacy = await state(new Request("https://x/state/artifacts/legacy/old.html", { method: "DELETE" }), env, "/state/artifacts/legacy/old.html");
    expect((await delLegacy.json() as any).trashed).toBe(true);
    expect(kept.has("durable/legacy/old.html")).toBe(false);
  });

  it("rejects invalid artifact paths and oversized uploads", async () => {
    const { env } = bucket();
    expect((await state(new Request("https://x/state/artifacts/ws/../secret"), env, "/state/artifacts/ws/../secret")).status).toBe(400);
    expect((await state(new Request("https://x/state/artifacts/ws/%2e%2e/secret"), env, "/state/artifacts/ws/%2e%2e/secret")).status).toBe(400);
    const bigReq = new Request("https://x/state/artifacts/ws/big.bin", {
      method: "PUT",
      body: "x",
      headers: { "Content-Length": String(ARTIFACT_MAX_BYTES + 1) },
    });
    expect((await state(bigReq, env, "/state/artifacts/ws/big.bin")).status).toBe(413);
  });
});
