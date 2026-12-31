import type { AttachmentStore } from "../src/disk-bucket";
import { describe, expect, it } from "vitest";
import { FS_COOKIE, fsPage, mintCap } from "../src/fspage";

const APP_KEY = "app-key-123";
const HUB_KEY = "hub-key-456";

function bucket(files: Record<string, { body: string; contentType?: string }> = {}) {
  return {
    async get(key: string) {
      const f = files[key];
      if (!f) return null;
      return {
        key,
        body: new TextEncoder().encode(f.body),
        httpMetadata: f.contentType ? { contentType: f.contentType } : undefined,
        customMetadata: {},
      };
    },
  } as unknown as Pick<AttachmentStore, "get">;
}

/** A stand-in Hub: records what was asked of `/v1/fs` and answers from a table of files per machine. */
function hubWith(files: Record<string, { body: string; type: string }>, status = 200) {
  const asked: { path: string; machine: string | null; auth: string | null }[] = [];
  const hub = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    asked.push({ path: url.pathname, machine: url.searchParams.get("machine"), auth: request.headers.get("Authorization") });
    const f = files[url.pathname];
    if (!f) return new Response("not found\n", { status });
    return new Response(f.body, { status: 200, headers: { "Content-Type": f.type } });
  };
  return { hub, asked };
}

const env = { APP_KEY, HUB_KEY, STATE: bucket() };

const call = (
  address: string,
  opts: { env?: Record<string, unknown>; cookie?: string; bearer?: string; method?: string; hub?: (r: Request) => Promise<Response> } = {},
) => {
  const headers: Record<string, string> = {};
  if (opts.cookie) headers.Cookie = opts.cookie;
  if (opts.bearer) headers.Authorization = `Bearer ${opts.bearer}`;
  const request = new Request(address, { method: opts.method ?? "GET", headers });
  const hub = opts.hub ?? (async () => new Response("not found\n", { status: 404 }));
  return fsPage(request, (opts.env ?? env) as never, new URL(address), hub);
};

const openURL = (machine: string, path: string, token = APP_KEY) =>
  `https://hub.test/__fs/open?machine=${machine}&path=${encodeURIComponent(path)}&token=${token}`;

describe("/__fs/open", () => {
  it("sends the page to /__fs/c/<cap>/<machine><path> with the token out of the address, and keeps the cookie for older links", async () => {
    const answer = await call(openURL("cloud", "/home/ada/artifacts/memory-polish/wiki-ui-mockups.html"));
    expect(answer.status).toBe(302);
    const location = answer.headers.get("Location")!;
    expect(location).toMatch(/^\/__fs\/c\/[0-9a-z]+\.4\.[A-Za-z0-9_-]{43}\/cloud\/home\/ada\/artifacts\/memory-polish\/wiki-ui-mockups\.html$/);
    expect(location).not.toContain(APP_KEY);
    // A day from now.
    const expiry = parseInt(location.split("/")[3].split(".")[0], 36);
    expect(Math.abs(expiry - (Date.now() / 1000 + 86400))).toBeLessThan(60);
    const cookie = answer.headers.get("Set-Cookie")!;
    expect(cookie).toContain(`${FS_COOKIE}=${APP_KEY}`);
    expect(cookie).toContain("Path=/__fs/");
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("Secure");
    expect(cookie).toContain("SameSite=Lax");
  });

  it("keeps a query and encodes a space in the path", async () => {
    const answer = await call(openURL("gce", "/home/ada/artifacts/a b/page.html?tab=2"));
    expect(answer.status).toBe(302);
    expect(answer.headers.get("Location")).toMatch(/^\/__fs\/c\/[^/]+\/gce\/home\/ada\/artifacts\/a%20b\/page\.html\?tab=2$/);
  });

  it("takes the hub key as well, and refuses anything else", async () => {
    expect((await call(openURL("cloud", "/tmp/a.html", HUB_KEY))).status).toBe(302);
    expect((await call(openURL("cloud", "/tmp/a.html", "wrong"))).status).toBe(401);
    expect((await call(openURL("cloud", "/tmp/a.html", ""))).status).toBe(401);
    // An empty key in the environment must not let an empty token in.
    expect((await call(openURL("cloud", "/tmp/a.html", ""), { env: { APP_KEY: "", HUB_KEY: "" } })).status).toBe(401);
  });

  it("refuses a bad machine, a relative path, a climbing path and an address off this site", async () => {
    expect((await call(openURL("../etc", "/tmp/a.html"))).status).toBe(400);
    expect((await call(openURL("cloud", "tmp/a.html"))).status).toBe(400);
    expect((await call(openURL("cloud", "/home/ada/../../etc/passwd"))).status).toBe(400);
    expect((await call(openURL("cloud", "/home/%2e%2e/etc/passwd"))).status).toBe(400);
    expect((await call(openURL("cloud", "//evil.example.com/x"))).status).toBe(400);
  });
});

describe("/__fs/<machine>/<path>", () => {
  const page = "/__fs/cloud/home/ada/artifacts/memory-polish/wiki-ui-mockups.html";

  it("reads the main document from the named machine's runner with its content type", async () => {
    const { hub, asked } = hubWith({
      "/v1/fs/home/ada/artifacts/memory-polish/wiki-ui-mockups.html": { body: "<html><style>b{}</style></html>", type: "text/html; charset=utf-8" },
    });
    const answer = await call(`https://hub.test${page}`, { cookie: `${FS_COOKIE}=${APP_KEY}`, hub });
    expect(answer.status).toBe(200);
    expect(answer.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
    expect(answer.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(answer.headers.get("Content-Security-Policy")).toBe("sandbox allow-scripts allow-forms");
    expect(answer.headers.get("Content-Security-Policy")).not.toContain("allow-same-origin");
    expect(await answer.text()).toContain("<style>");
    expect(asked).toEqual([{
      path: "/v1/fs/home/ada/artifacts/memory-polish/wiki-ui-mockups.html",
      machine: "cloud",
      auth: `Bearer ${APP_KEY}`,
    }]);
  });

  it("reads a relative file of the page on the same machine", async () => {
    const { hub, asked } = hubWith({ "/v1/fs/home/ada/artifacts/memory-polish/app.js": { body: "x=1", type: "text/javascript; charset=utf-8" } });
    const answer = await call("https://hub.test/__fs/cloud/home/ada/artifacts/memory-polish/app.js", { cookie: `${FS_COOKIE}=${APP_KEY}`, hub });
    expect(answer.status).toBe(200);
    expect(answer.headers.get("Content-Type")).toBe("text/javascript; charset=utf-8");
    expect(asked[0].machine).toBe("cloud");
  });

  it("takes a bearer token too, for tools", async () => {
    const { hub } = hubWith({ "/v1/fs/tmp/a.html": { body: "hi", type: "text/html" } });
    expect((await call("https://hub.test/__fs/cloud/tmp/a.html", { bearer: HUB_KEY, hub })).status).toBe(200);
  });

  it("answers HEAD without a body", async () => {
    const { hub } = hubWith({ "/v1/fs/tmp/a.html": { body: "hi", type: "text/html" } });
    const answer = await call("https://hub.test/__fs/cloud/tmp/a.html", { cookie: `${FS_COOKIE}=${APP_KEY}`, method: "HEAD", hub });
    expect(answer.status).toBe(200);
    expect(answer.body).toBeNull();
  });

  it("refuses no cookie, a wrong cookie, a bad machine and a climbing path", async () => {
    expect((await call(`https://hub.test${page}`)).status).toBe(401);
    expect((await call(`https://hub.test${page}`, { cookie: `${FS_COOKIE}=wrong` })).status).toBe(401);
    expect((await call(`https://hub.test${page}`, { bearer: "wrong" })).status).toBe(401);
    expect((await call("https://hub.test/__fs/..%2Fetc/tmp/a.html", { cookie: `${FS_COOKIE}=${APP_KEY}` })).status).toBe(400);
    // A slash hidden inside one segment survives the URL parser, so it is refused here.
    expect((await call("https://hub.test/__fs/cloud/home/%2e%2e%2fetc/passwd", { cookie: `${FS_COOKIE}=${APP_KEY}` })).status).toBe(400);
    expect((await call("https://hub.test/__fs/cloud/tmp/a.html", { cookie: `${FS_COOKIE}=${APP_KEY}`, method: "POST" })).status).toBe(405);
  });

  it("resolves a climbing path before asking the runner, so `..` never reaches it", async () => {
    const { hub, asked } = hubWith({});
    await call("https://hub.test/__fs/cloud/home/ada/../../etc/passwd", { cookie: `${FS_COOKIE}=${APP_KEY}`, hub });
    expect(asked[0].path).toBe("/v1/fs/etc/passwd");
    expect(asked[0].path).not.toContain("..");
  });

  it("points a folder's redirect back at this site, never at /v1/fs", async () => {
    const hub = async () => new Response(null, { status: 301, headers: { Location: "/v1/fs/home/ada/artifacts/memory-polish/" } });
    const answer = await call("https://hub.test/__fs/cloud/home/ada/artifacts/memory-polish", { cookie: `${FS_COOKIE}=${APP_KEY}`, hub });
    expect(answer.status).toBe(301);
    expect(answer.headers.get("Location")).toBe("/__fs/cloud/home/ada/artifacts/memory-polish/");
  });

  it("serves ~/artifacts and legacy ~/durable files from disk when the machine is offline", async () => {
    const offline = async () => new Response(JSON.stringify({ error: "机器离线" }), { status: 503, headers: { "Content-Type": "application/json" } });
    const kept = {
      APP_KEY,
      HUB_KEY,
      STATE: bucket({
        "artifacts/memory-polish/wiki-ui-mockups.html": { body: "<html>kept</html>", contentType: "text/html; charset=utf-8" },
        "artifacts/memory-polish/img/a.png": { body: "png-bytes" },
        "durable/old-thread/legacy.html": { body: "<html>legacy</html>", contentType: "text/html; charset=utf-8" },
      }),
    };
    const answer = await call(`https://hub.test${page}`, { cookie: `${FS_COOKIE}=${APP_KEY}`, env: kept, hub: offline });
    expect(answer.status).toBe(200);
    expect(answer.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
    expect(await answer.text()).toBe("<html>kept</html>");

    // Legacy ~/durable/ chat link resolves seamlessly to disk artifacts/!
    const legacyLink = await call("https://hub.test/__fs/cloud/home/ada/durable/memory-polish/wiki-ui-mockups.html", {
      cookie: `${FS_COOKIE}=${APP_KEY}`, env: kept, hub: offline,
    });
    expect(legacyLink.status).toBe(200);
    expect(await legacyLink.text()).toBe("<html>kept</html>");

    // Legacy durable/ object is still served for both ~/artifacts/ and ~/durable/ links.
    const legacyObj = await call("https://hub.test/__fs/cloud/home/ada/durable/old-thread/legacy.html", {
      cookie: `${FS_COOKIE}=${APP_KEY}`, env: kept, hub: offline,
    });
    expect(legacyObj.status).toBe(200);
    expect(await legacyObj.text()).toBe("<html>legacy</html>");

    // A file stored without a content type is typed from its extension.
    const img = await call("https://hub.test/__fs/cloud/home/ada/artifacts/memory-polish/img/a.png", {
      cookie: `${FS_COOKIE}=${APP_KEY}`, env: kept, hub: offline,
    });
    expect(img.status).toBe(200);
    expect(img.headers.get("Content-Type")).toBe("image/png");
    expect(img.headers.get("X-Content-Type-Options")).toBe("nosniff");

    // SVG and non-previewable files get strict sandbox / attachment headers.
    const { hub: secHub } = hubWith({
      "/v1/fs/tmp/a.svg": { body: "<svg/>", type: "image/svg+xml" },
      "/v1/fs/tmp/a.zip": { body: "PK", type: "application/zip" },
    });
    const svg = await call("https://hub.test/__fs/cloud/tmp/a.svg", { cookie: `${FS_COOKIE}=${APP_KEY}`, hub: secHub });
    expect(svg.headers.get("Content-Security-Policy")).toBe("sandbox");
    expect(svg.headers.get("X-Content-Type-Options")).toBe("nosniff");
    const zip = await call("https://hub.test/__fs/cloud/tmp/a.zip", { cookie: `${FS_COOKIE}=${APP_KEY}`, hub: secHub });
    expect(zip.headers.get("Content-Disposition")).toBe("attachment");
    expect(zip.headers.get("X-Content-Type-Options")).toBe("nosniff");
  });

  it("falls back to disk on a 404 too, and on a Mac path", async () => {
    const kept = { APP_KEY, HUB_KEY, STATE: bucket({ "artifacts/memory-polish/a.html": { body: "mac", contentType: "text/html" } }) };
    const gone = async () => new Response("not found\n", { status: 404 });
    const answer = await call("https://hub.test/__fs/home-mac/Users/ada/artifacts/memory-polish/a.html", {
      cookie: `${FS_COOKIE}=${APP_KEY}`, env: kept, hub: gone,
    });
    expect(answer.status).toBe(200);
    expect(await answer.text()).toBe("mac");
  });

  it("keeps the runner's 404 for a file outside ~/artifacts, and for one missing from disk", async () => {
    const gone = async () => new Response("not found\n", { status: 404 });
    expect((await call("https://hub.test/__fs/cloud/home/ada/workspace/x.html", { cookie: `${FS_COOKIE}=${APP_KEY}`, hub: gone })).status).toBe(404);
    const kept = { APP_KEY, HUB_KEY, STATE: bucket({}) };
    expect((await call(`https://hub.test${page}`, { cookie: `${FS_COOKIE}=${APP_KEY}`, env: kept, hub: gone })).status).toBe(404);
    // `~/artifacts/<file>` with no scope folder is not an attachment key.
    expect((await call("https://hub.test/__fs/cloud/home/ada/artifacts/loose.html", { cookie: `${FS_COOKIE}=${APP_KEY}`, hub: gone })).status).toBe(404);
  });
});

describe("/__fs/c/<cap>/<machine>/<path>: a page's folder without a cookie", () => {
  const files = {
    "/v1/fs/home/ada/artifacts/demo/index.html": { body: "<script src=./app.js></script>", type: "text/html; charset=utf-8" },
    "/v1/fs/home/ada/artifacts/demo/app.js": { body: "fetch('./data.json')", type: "text/javascript; charset=utf-8" },
    "/v1/fs/home/ada/artifacts/demo/data.json": { body: "{}", type: "application/json" },
    "/v1/fs/home/ada/artifacts/demo/img/a.png": { body: "png", type: "image/png" },
    "/v1/fs/home/ada/artifacts/other/secret.txt": { body: "no", type: "text/plain" },
    "/v1/fs/home/ada/.ssh/id_ed25519": { body: "no", type: "text/plain" },
  };
  const opened = async (path = "/home/ada/artifacts/demo/index.html", machine = "cloud") => {
    const location = (await call(openURL(machine, path))).headers.get("Location")!;
    const cap = location.split("/")[3];
    return { location, prefix: `https://hub.test/__fs/c/${cap}/${machine}`, cap };
  };

  it("serves the page, a sibling script, data and a file in a subfolder with no cookie, still sandboxed", async () => {
    const { hub, asked } = hubWith(files);
    const { location, prefix } = await opened();
    const page = await call(`https://hub.test${location}`, { hub });
    expect(page.status).toBe(200);
    expect(page.headers.get("Content-Security-Policy")).toBe("sandbox allow-scripts allow-forms");
    expect(page.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(page.headers.get("Referrer-Policy")).toBe("no-referrer");
    for (const rel of ["app.js", "data.json", "img/a.png"]) {
      const answer = await call(`${prefix}/home/ada/artifacts/demo/${rel}`, { hub });
      expect(answer.status, rel).toBe(200);
      expect(answer.headers.get("Access-Control-Allow-Origin")).toBe("*");
      expect(answer.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(answer.headers.get("Content-Security-Policy") ?? "").not.toContain("allow-same-origin");
    }
    // The runner is asked with the server's key, which the page never sees.
    expect(asked.every((a) => a.auth === `Bearer ${APP_KEY}` && a.machine === "cloud")).toBe(true);
    expect(location).not.toContain(APP_KEY);
    // HEAD works too.
    const head = await call(`${prefix}/home/ada/artifacts/demo/app.js`, { hub, method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.body).toBeNull();
  });

  it("refuses the same grant for a sibling folder, a parent folder, a climb, another machine or a forged mac", async () => {
    const { hub, asked } = hubWith(files);
    const { prefix, cap } = await opened();
    expect((await call(`${prefix}/home/ada/artifacts/other/secret.txt`, { hub })).status).toBe(403);
    expect((await call(`${prefix}/home/ada/artifacts/index.html`, { hub })).status).toBe(403);
    expect((await call(`${prefix}/home/ada/.ssh/id_ed25519`, { hub })).status).toBe(403);
    // The URL parser resolves `..` first, so a climb lands outside the folder and fails the grant.
    expect((await call(`${prefix}/home/ada/artifacts/demo/../../.ssh/id_ed25519`, { hub })).status).toBe(403);
    expect((await call(`${prefix}/home/ada/artifacts/demo/%2e%2e%2f%2e%2e/.ssh/id_ed25519`, { hub })).status).toBe(400);
    expect((await call(`https://hub.test/__fs/c/${cap}/gce/home/ada/artifacts/demo/app.js`, { hub })).status).toBe(403);
    const [expiry, depth, mac] = cap.split(".");
    const flipped = (mac[0] === "A" ? "B" : "A") + mac.slice(1);
    expect((await call(`https://hub.test/__fs/c/${expiry}.${depth}.${flipped}/cloud/home/ada/artifacts/demo/app.js`, { hub })).status).toBe(403);
    // A shallower depth with the same mac would widen the grant: refused.
    expect((await call(`https://hub.test/__fs/c/${expiry}.3.${mac}/cloud/home/ada/artifacts/other/secret.txt`, { hub })).status).toBe(403);
    // A later expiry with the same mac: refused.
    expect((await call(`https://hub.test/__fs/c/${(parseInt(expiry, 36) + 999).toString(36)}.${depth}.${mac}/cloud/home/ada/artifacts/demo/app.js`, { hub })).status).toBe(403);
    expect(asked.length).toBe(0);
  });

  it("refuses an expired grant, and one signed with another key", async () => {
    const { hub } = hubWith(files);
    const past = await mintCap(APP_KEY, "cloud", ["home", "ada", "artifacts", "demo"], Math.floor(Date.now() / 1000) - 1);
    expect((await call(`https://hub.test/__fs/c/${past}/cloud/home/ada/artifacts/demo/app.js`, { hub })).status).toBe(403);
    const future = Math.floor(Date.now() / 1000) + 3600;
    const good = await mintCap(APP_KEY, "cloud", ["home", "ada", "artifacts", "demo"], future);
    expect((await call(`https://hub.test/__fs/c/${good}/cloud/home/ada/artifacts/demo/app.js`, { hub })).status).toBe(200);
    const other = await mintCap("someone-else", "cloud", ["home", "ada", "artifacts", "demo"], future);
    expect((await call(`https://hub.test/__fs/c/${other}/cloud/home/ada/artifacts/demo/app.js`, { hub })).status).toBe(403);
  });

  it("grants a folder link the folder itself, and keeps a folder redirect under the same grant", async () => {
    const hub = async (request: Request) => {
      const path = new URL(request.url).pathname;
      if (path === "/v1/fs/home/ada/artifacts/demo/sub") return new Response(null, { status: 301, headers: { Location: "/v1/fs/home/ada/artifacts/demo/sub/" } });
      return new Response("ok", { headers: { "Content-Type": "text/plain" } });
    };
    const { location, prefix, cap } = await opened("/home/ada/artifacts/demo/");
    expect(cap.split(".")[1]).toBe("4");
    expect(location).toBe(`/__fs/c/${cap}/cloud/home/ada/artifacts/demo/`);
    const folder = await call(`${prefix}/home/ada/artifacts/demo/sub`, { hub });
    expect(folder.status).toBe(301);
    expect(folder.headers.get("Location")).toBe(`/__fs/c/${cap}/cloud/home/ada/artifacts/demo/sub/`);
  });

  it("serves a kept ~/artifacts file from disk under the grant when the machine is offline", async () => {
    const offline = async () => new Response("offline", { status: 503 });
    const kept = { APP_KEY, HUB_KEY, STATE: bucket({ "artifacts/demo/app.js": { body: "kept", contentType: "text/javascript" } }) };
    const location = (await call(openURL("cloud", "/home/ada/artifacts/demo/index.html"), { env: kept })).headers.get("Location")!;
    const cap = location.split("/")[3];
    const answer = await call(`https://hub.test/__fs/c/${cap}/cloud/home/ada/artifacts/demo/app.js`, { env: kept, hub: offline });
    expect(answer.status).toBe(200);
    expect(await answer.text()).toBe("kept");
    expect(answer.headers.get("Access-Control-Allow-Origin")).toBe("*");
  });

  it("leaves a machine called c on the cookie route", async () => {
    const { hub } = hubWith({ "/v1/fs/tmp/a.html": { body: "hi", type: "text/html" } });
    expect((await call("https://hub.test/__fs/c/tmp/a.html", { cookie: `${FS_COOKIE}=${APP_KEY}`, hub })).status).toBe(200);
    expect((await call("https://hub.test/__fs/c/tmp/a.html", { hub })).status).toBe(401);
  });
});
