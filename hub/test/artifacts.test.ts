// @ts-ignore: node:sqlite has no types here; the test only needs a real SQLite.
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { Artifacts, PREVIEW_MAX_BYTES } from "../src/artifacts";
import { Hub } from "../src/hub";
import { instructions } from "../src/prompts";

function makeSql() {
  const db = new DatabaseSync(":memory:");
  return {
    exec(query: string, ...bindings: any[]) {
      if (!bindings.length && query.includes(";")) { db.exec(query); return { toArray: () => [] }; }
      const statement = db.prepare(query);
      const rows = /^\s*(SELECT|INSERT[^;]*RETURNING)/i.test(query) ? statement.all(...bindings) : (statement.run(...bindings), []);
      return { toArray: () => rows as any[] };
    },
  };
}

function makeBucket() {
  const kept = new Map<string, { body: Uint8Array; customMetadata: Record<string, string>; httpMetadata?: Record<string, string>; uploaded: Date; fakeSize?: number }>();
  const putFile = (key: string, data: string | Uint8Array, meta: Record<string, string> = {}, contentType = "application/octet-stream", fakeSize?: number) => {
    const bytes = typeof data === "string" ? new TextEncoder().encode(data) : new Uint8Array(data);
    kept.set(key, {
      body: bytes,
      customMetadata: { size: String(fakeSize ?? bytes.byteLength), ...meta },
      httpMetadata: { contentType },
      uploaded: new Date(1733280000_000),
      fakeSize,
    });
  };
  const r2 = {
    async head(key: string) {
      const o = kept.get(key);
      return o ? { key, size: o.fakeSize ?? o.body.byteLength, uploaded: o.uploaded, customMetadata: o.customMetadata, httpMetadata: o.httpMetadata } : null;
    },
    async get(key: string) {
      const o = kept.get(key);
      if (!o) return null;
      return {
        key,
        size: o.fakeSize ?? o.body.byteLength,
        uploaded: o.uploaded,
        body: o.body,
        customMetadata: o.customMetadata,
        httpMetadata: o.httpMetadata,
        async text() { return new TextDecoder().decode(o.body); },
        async arrayBuffer() { return o.body.buffer.slice(o.body.byteOffset, o.body.byteOffset + o.body.byteLength); },
      };
    },
    async put(key: string, body: ArrayBuffer | Uint8Array | string, opts: { customMetadata?: Record<string, string>; httpMetadata?: Record<string, string> }) {
      const bytes = body instanceof Uint8Array ? new Uint8Array(body) : typeof body === "string" ? new TextEncoder().encode(body) : new Uint8Array(body);
      kept.set(key, { body: bytes, customMetadata: opts?.customMetadata ?? {}, httpMetadata: opts?.httpMetadata, uploaded: new Date() });
    },
    async delete(key: string) { kept.delete(key); },
    async list({ prefix }: { prefix: string }) {
      const objects = [...kept].filter(([k]) => k.startsWith(prefix))
        .map(([key, o]) => ({
          key,
          size: o.fakeSize ?? o.body.byteLength,
          uploaded: o.uploaded,
          customMetadata: o.customMetadata,
          httpMetadata: o.httpMetadata,
        }));
      return { objects, truncated: false };
    },
  };
  return { r2: r2 as unknown as R2Bucket, kept, putFile };
}

describe("Artifacts offline Overview & approvals", () => {
  it("lists, reads details, and serves raw files from R2 matching runner schema", async () => {
    const sql = makeSql();
    const { r2, putFile } = makeBucket();
    const artifacts = new Artifacts(sql, r2, () => 1733285000);

    putFile("artifacts/ws-art/plan.md", "# Plan\nHello", { mtime: "1733280100", sha256: "aaa" }, "text/markdown; charset=utf-8");
    putFile("artifacts/ws-art/plan.md.metadata.json", JSON.stringify({
      Summary: "Workspace plan",
      RequestFeedback: true,
      UserFacing: true,
      UpdatedAt: "2026-12-04T03:00:00Z",
    }), { mtime: "1733280100" }, "application/json; charset=utf-8");
    putFile("artifacts/ws-art/sub/chart.png", new Uint8Array([0x89, 0x50, 0x4e, 0x47]), { mtime: "1733280200", sha256: "bbb" }, "image/png");
    putFile("artifacts/ws-art/doc.pdf", "%PDF-1.7", { mtime: "1733280050", sha256: "ccc" }, "application/pdf");
    putFile("artifacts/ws-art/.hidden/x.md", "nope", { mtime: "1733280300" });
    putFile("artifacts/ws-art/secret.py", "print(1)", { mtime: "1733280300" });
    putFile("artifacts/ws-art/huge.md", "x", { mtime: "1733280300" }, "text/markdown", PREVIEW_MAX_BYTES + 1);
    // Session-id scope fallback: plan.md is shadowed by agent scope, fallback.html is included.
    putFile("artifacts/conv-1/plan.md", "older copy", { mtime: "1733280000" });
    putFile("artifacts/conv-1/fallback.html", "<h1>Hi</h1>", { mtime: "1733280010", sha256: "ddd" }, "text/html; charset=utf-8");
    // Legacy durable/ prefix fallback: shadowed when in artifacts/, still readable when only in durable/.
    putFile("durable/ws-art/plan.md", "legacy shadowed", { mtime: "1733280000" });
    putFile("durable/ws-art/legacy.html", "<h1>Legacy</h1>", { mtime: "1733280005", sha256: "eee" }, "text/html; charset=utf-8");

    const listRes = await artifacts.listResponse("conv-1", ["ws-art", "conv-1"], "hub", 42);
    expect(listRes.status).toBe(200);
    const listDoc = await listRes.json() as any;
    expect(listDoc.boot).toBe("hub");
    expect(listDoc.seq).toBe(42);
    expect(listDoc.session).toBe("conv-1");
    expect(listDoc.artifacts.map((a: any) => a.relPath)).toEqual(["sub/chart.png", "plan.md", "doc.pdf", "fallback.html", "legacy.html"]);
    const plan = listDoc.artifacts.find((a: any) => a.relPath === "plan.md");
    expect(plan).toMatchObject({
      id: "plan.md",
      name: "plan.md",
      kind: "markdown",
      summary: "Workspace plan",
      updatedAt: "2026-12-04T03:00:00Z",
      requestFeedback: true,
      userFacing: true,
      approved: false,
      approvedAt: null,
      url: "/v1/sessions/conv-1/brain/plan.md",
    });

    // Detail for markdown returns text content; PNG and PDF return content: null; legacy durable/ object is readable
    const detMd = await (await artifacts.detailResponse("conv-1", ["ws-art", "conv-1"], ["plan.md"])).json() as any;
    expect(detMd.content).toBe("# Plan\nHello");
    expect(detMd.mime).toBe("text/markdown; charset=utf-8");
    const detLegacy = await (await artifacts.detailResponse("conv-1", ["ws-art", "conv-1"], ["legacy.html"])).json() as any;
    expect(detLegacy.content).toBe("<h1>Legacy</h1>");
    const detPng = await (await artifacts.detailResponse("conv-1", ["ws-art", "conv-1"], ["sub", "chart.png"])).json() as any;
    expect(detPng.content).toBeNull();
    expect(detPng.mime).toBe("image/png");
    const detPdf = await (await artifacts.detailResponse("conv-1", ["ws-art", "conv-1"], ["doc.pdf"])).json() as any;
    expect(detPdf.content).toBeNull();
    expect(detPdf.mime).toBe("application/pdf");

    // Raw file stream + ETag 304
    const fRes = await artifacts.fileResponse("conv-1", ["ws-art", "conv-1"], ["sub", "chart.png"], null);
    expect(fRes.status).toBe(200);
    expect(fRes.headers.get("Content-Type")).toBe("image/png");
    expect(fRes.headers.get("ETag")).toBe('"bbb"');
    const f304 = await artifacts.fileResponse("conv-1", ["ws-art", "conv-1"], ["sub", "chart.png"], '"bbb"');
    expect(f304.status).toBe(304);

    // Security checks: traversal, hidden, metadata, disallowed extension, oversized, missing
    expect((await artifacts.fileResponse("conv-1", ["ws-art"], ["..", "secret.md"], null)).status).toBe(403);
    expect((await artifacts.fileResponse("conv-1", ["ws-art"], [".hidden", "x.md"], null)).status).toBe(403);
    expect((await artifacts.fileResponse("conv-1", ["ws-art"], ["plan.md.metadata.json"], null)).status).toBe(403);
    expect((await artifacts.fileResponse("conv-1", ["ws-art"], ["secret.py"], null)).status).toBe(403);
    expect((await artifacts.fileResponse("conv-1", ["ws-art"], ["huge.md"], null)).status).toBe(413);
    expect((await artifacts.fileResponse("conv-1", ["ws-art"], ["missing.md"], null)).status).toBe(404);
  });

  it("persists approvals and resets them automatically when file mtime changes", async () => {
    const sql = makeSql();
    const { r2, putFile } = makeBucket();
    const artifacts = new Artifacts(sql, r2, () => 1733285000);

    putFile("artifacts/ws-art/plan.md", "# v1", { mtime: "1733280100.25", sha256: "v1" }, "text/markdown; charset=utf-8");
    artifacts.approve("conv-1", "plan.md", 1733285000, 1733280100.25);

    // Offline list sees approved=true
    const list1 = await artifacts.listArtifacts("conv-1", ["ws-art"]);
    expect(list1[0].approved).toBe(true);
    expect(list1[0].approvedAt).toBe(1733285000);

    // Online overlay restores approval after a container restart wiped local artifacts.json
    const liveSummary = { relPath: "plan.md", mtime: 1733280100.25, approved: false, approvedAt: null };
    artifacts.mergeApproval("conv-1", liveSummary);
    expect(liveSummary.approved).toBe(true);
    expect(liveSummary.approvedAt).toBe(1733285000);

    // File mtime changes -> approval auto-clears
    putFile("artifacts/ws-art/plan.md", "# v2", { mtime: "1733280200.5", sha256: "v2" }, "text/markdown; charset=utf-8");
    const list2 = await artifacts.listArtifacts("conv-1", ["ws-art"]);
    expect(list2[0].approved).toBe(false);
    expect(list2[0].approvedAt).toBeNull();
  });
});

describe("Hub offline Overview integration & prompts", () => {
  function makeHub() {
    (globalThis as any).WebSocketRequestResponsePair ??= class { constructor(public request: string, public response: string) {} };
    const sql = makeSql();
    const { r2, putFile } = makeBucket();
    const sockets: { ws: any; tags: string[] }[] = [];
    const ctx = {
      storage: {
        sql,
        async getAlarm() { return null; },
        async setAlarm() {},
      },
      setWebSocketAutoResponse() {},
      getWebSocketAutoResponseTimestamp() { return new Date(); },
      getWebSockets(tag?: string) {
        return sockets.filter((s) => !tag || s.tags.includes(tag)).map((s) => s.ws);
      },
      getTags(ws: any) { return sockets.find((s) => s.ws === ws)?.tags ?? []; },
      waitUntil(p: Promise<unknown>) { p.catch(() => {}); },
    } as unknown as DurableObjectState;
    const hub = new Hub(ctx, { STATE: r2 });
    return { hub, sockets, putFile };
  }

  it("serves offline Overview from R2 and records online proceed approvals in Hub DO", async () => {
    const { hub, sockets, putFile } = makeHub();
    // Register conversation on the board under a cloud agent
    const adopted = await (await hub.fetch(new Request("https://x/sync/agent?machine=cloud", {
      method: "POST",
      body: JSON.stringify({ session_id: "sess-1", cwd: "/home/ada" }),
    }))).json() as { name: string };
    expect(adopted.name).toBeTruthy();
    putFile(`artifacts/${adopted.name}/spec.md`, "# Design Spec\nReady", { mtime: "1733280100", sha256: "abc" }, "text/markdown; charset=utf-8");

    // 1) Machine "cloud" is offline -> GET /v1/sessions/sess-1/artifacts, detail, brain all succeed from R2
    const listRes = await hub.fetch(new Request("https://x/v1/sessions/sess-1/artifacts"));
    expect(listRes.status).toBe(200);
    const listJson = await listRes.json() as any;
    expect(listJson.artifacts).toHaveLength(1);
    expect(listJson.artifacts[0]).toMatchObject({ relPath: "spec.md", approved: false });

    const detRes = await hub.fetch(new Request("https://x/v1/sessions/sess-1/artifacts/spec.md"));
    expect(detRes.status).toBe(200);
    expect((await detRes.json() as any).content).toBe("# Design Spec\nReady");

    const rawRes = await hub.fetch(new Request("https://x/v1/sessions/sess-1/brain/spec.md"));
    expect(rawRes.status).toBe(200);
    expect(await rawRes.text()).toBe("# Design Spec\nReady");
    expect(rawRes.headers.get("Content-Type")).toBe("text/markdown; charset=utf-8");

    // 2) Machine "cloud" comes online, handles POST feedback (proceed), then goes offline again
    let wsMock: any;
    wsMock = {
      deserializeAttachment: () => ({ always_on: true }),
      send(raw: string) {
        const msg = JSON.parse(raw);
        if (msg.type === "http" && msg.method === "POST" && msg.path.endsWith("/feedback")) {
          const payload = JSON.stringify({
            ok: true,
            mode: "message",
            artifact: { relPath: "spec.md", mtime: 1733280100, approved: true, approvedAt: 1733289999 },
          });
          queueMicrotask(() => {
            hub.webSocketMessage(wsMock, JSON.stringify({ type: "http_head", id: msg.id, status: 200, headers: { "Content-Type": "application/json" } }));
            hub.webSocketMessage(wsMock, JSON.stringify({ type: "http_body", id: msg.id, data: btoa(payload) }));
            hub.webSocketMessage(wsMock, JSON.stringify({ type: "http_end", id: msg.id }));
          });
        } else if (msg.type === "http" && msg.method === "GET" && msg.path.includes("/brain/spec.md")) {
          // Simulate runner returning 404 (e.g. fresh container before background restore finished)
          queueMicrotask(() => {
            hub.webSocketMessage(wsMock, JSON.stringify({ type: "http_head", id: msg.id, status: 404, headers: { "Content-Type": "application/json" } }));
            hub.webSocketMessage(wsMock, JSON.stringify({ type: "http_body", id: msg.id, data: btoa('{"error":"not found"}') }));
            hub.webSocketMessage(wsMock, JSON.stringify({ type: "http_end", id: msg.id }));
          });
        }
      },
      close() {},
    };
    sockets.push({ ws: wsMock, tags: ["cloud"] });

    const fbRes = await hub.fetch(new Request("https://x/v1/sessions/sess-1/artifacts/spec.md/feedback", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "proceed" }),
    }));
    expect(fbRes.status).toBe(200);
    expect((await fbRes.json() as any).artifact.approved).toBe(true);

    // Online runner returning 404 on /brain/spec.md falls back to R2 seamlessly
    const fbRaw = await hub.fetch(new Request("https://x/v1/sessions/sess-1/brain/spec.md"));
    expect(fbRaw.status).toBe(200);
    expect(await fbRaw.text()).toBe("# Design Spec\nReady");

    // Machine goes offline again -> approval recorded in Hub DO survives!
    sockets.length = 0;
    const afterOffline = await (await hub.fetch(new Request("https://x/v1/sessions/sess-1/artifacts"))).json() as any;
    expect(afterOffline.artifacts[0].approved).toBe(true);
    expect(afterOffline.artifacts[0].approvedAt).toBe(1733289999);

    // Offline /v1/file and /v1/fs fall back directly to R2 for ~/artifacts/ AND legacy ~/durable/ paths and directories.
    const scope = encodeURIComponent(adopted.name);
    for (const dirName of ["artifacts", "durable"]) {
      const fileRes = await hub.fetch(new Request(`https://x/v1/file?path=%2Fhome%2Fada%2F${dirName}%2F${scope}%2Fspec.md`));
      expect(fileRes.status).toBe(200);
      const fileDoc = await fileRes.json() as any;
      expect(fileDoc.source).toBe("r2");
      expect(fileDoc.text).toBe("# Design Spec\nReady");
      expect(fileDoc.is_dir).toBe(false);

      const dirRes = await hub.fetch(new Request(`https://x/v1/file?path=%2Fhome%2Fada%2F${dirName}%2F${scope}`));
      expect(dirRes.status).toBe(200);
      const dirDoc = await dirRes.json() as any;
      expect(dirDoc.is_dir).toBe(true);
      expect(dirDoc.source).toBe("r2");
      expect(dirDoc.entries.map((e: any) => e.name)).toContain("spec.md");

      const fsRes = await hub.fetch(new Request(`https://x/v1/fs/home/ada/${dirName}/${scope}/spec.md`));
      expect(fsRes.status).toBe(200);
      expect(fsRes.headers.get("X-Agentix-Source")).toBe("r2");
      expect(await fsRes.text()).toBe("# Design Spec\nReady");
    }
  });

  it("points agent instructions at ~/artifacts/<id>/, ~/artifacts/shared/, read-only ~/projects and the shared ~/personal-wiki, and ~/AGENTS.md without mentioning durable", () => {
    const text = instructions({ name: "ws-art" });
    expect(text).toContain("~/workspace");
    expect(text).toContain("~/artifacts/ws-art/");
    expect(text).toContain("~/artifacts/shared/");
    expect(text).toContain("~/projects/<repo>/");
    expect(text).toContain("~/personal-wiki/");
    expect(text).toContain("~/AGENTS.md");
    expect(text).toContain("physically read-only");
    expect(text).toContain("`~/projects/<repo>/` is physically read-only");
    expect(text).not.toContain("`~/personal-wiki/` are physically read-only");
    expect(text).not.toMatch(/durable/i);
    expect(text).not.toContain("~/Projects/");
    expect(text).not.toContain(".local/share/agentix/artifacts/");
    expect(text).not.toContain("machine:/absolute/path");
    expect(text.length).toBeLessThan(4000);
  });
});
