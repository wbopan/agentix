// @ts-ignore: node:sqlite has no types here; the test only needs a real SQLite.
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Pusher, signJwt } from "../src/push";

function makeSql() {
  const db = new DatabaseSync(":memory:");
  return {
    exec(query: string, ...bindings: any[]) {
      const statement = db.prepare(query);
      const rows = /^\s*SELECT/i.test(query) ? statement.all(...bindings) : (statement.run(...bindings), []);
      return { toArray: () => rows as any[] };
    },
  };
}

async function testKey() {
  const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const der = new Uint8Array((await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer);
  const label = "PRIVATE KEY";  // a key made for the test
    const pem = `-----BEGIN ${label}-----\n${btoa(String.fromCharCode(...der))}\n-----END ${label}-----\n`;
  return { pair, secret: { key_id: "KEYID12345", team_id: "TEAM123456", key: pem } };
}

const fromB64url = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4)), (c) => c.charCodeAt(0));

afterEach(() => vi.unstubAllGlobals());

describe("signJwt", () => {
  it("makes an ES256 provider token APNs can check", async () => {
    const { pair, secret } = await testKey();
    const token = await signJwt(secret, 1_800_000_000);
    const [head, claims, signature] = token.split(".");
    expect(JSON.parse(new TextDecoder().decode(fromB64url(head)))).toEqual({ alg: "ES256", kid: "KEYID12345" });
    expect(JSON.parse(new TextDecoder().decode(fromB64url(claims)))).toEqual({ iss: "TEAM123456", iat: 1_800_000_000 });
    expect(fromB64url(signature).length).toBe(64);
    const ok = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, pair.publicKey, fromB64url(signature), new TextEncoder().encode(`${head}.${claims}`));
    expect(ok).toBe(true);
  });
});

describe("Pusher", () => {
  it("sends every machine's push to every device with the badge of all machines, and forgets a dead token", async () => {
    // 2026-12-03: only the work Mac had the key and the devices, so conversations on the cloud machine notified nobody.
    const { secret } = await testKey();
    const sent: { url: string; headers: Record<string, string>; body: any }[] = [];
    vi.stubGlobal("fetch", async (url: string, init: any) => {
      sent.push({ url, headers: init.headers, body: JSON.parse(init.body) });
      if (url.includes("deadtoken")) return new Response(JSON.stringify({ reason: "Unregistered" }), { status: 410 });
      return new Response(null, { status: 200 });
    });
    const pusher = new Pusher(makeSql(), JSON.stringify(secret), () => {}, "io.example.agentix");
    pusher.register({ device_id: "phone", token: "goodtoken", platform: "ios", env: "production" });
    pusher.register({ device_id: "old", token: "deadtoken", platform: "ios", env: "sandbox" });
    pusher.badge("macbook", 2);
    const result = await pusher.send("gce", {
      push_type: "alert", collapse_id: "turn-x", session: "x", badge: 3,
      payload: { aps: { alert: { title: "t", body: "b" }, badge: 3 }, session_id: "x" },
    });
    expect(result).toMatchObject({ sent: 1, devices: 2, badge: 5 });
    expect(sent[0].body.aps.badge).toBe(5);
    expect(sent[0].headers["apns-topic"]).toBe("io.example.agentix");
    expect(sent[0].headers["apns-push-type"]).toBe("alert");
    expect(sent.find((s) => s.url.includes("deadtoken"))!.url).toMatch(/^https:\/\/api\.sandbox\.push\.apple\.com\/3\/device\//);
    expect(pusher.devices().map((d) => d.id)).toEqual(["phone"]);
    // A silent clear carries the badge outside aps.
    await pusher.send("gce", { push_type: "background", payload: { aps: { "content-available": 1 }, swarm_clear: "x", swarm_badge: 0 }, badge: 0 });
    expect(sent.at(-1)!.body.swarm_badge).toBe(2);
    expect(sent.at(-1)!.body.aps).toEqual({ "content-available": 1 });
  });

  it("reuses its provider token across wakes", async () => {
    const { secret } = await testKey();
    const tokens: string[] = [];
    vi.stubGlobal("fetch", async (_: string, init: any) => { tokens.push(init.headers.authorization); return new Response(null, { status: 200 }); });
    const sql = makeSql();
    const one = new Pusher(sql, JSON.stringify(secret), () => {}, "io.example.agentix");
    one.register({ device_id: "phone", token: "t" });
    await one.send("m", { push_type: "alert", payload: {} });
    await new Pusher(sql, JSON.stringify(secret), () => {}, "io.example.agentix").send("m", { push_type: "alert", payload: {} });
    expect(tokens[0]).toBe(tokens[1]);
  });
});
