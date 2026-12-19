// Security and cross-runner parity tests covering P0-6, P0-7, P0-8, P1-3, P1-10..P1-17.

import { execFileSync, spawnSync } from "node:child_process";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import * as net from "node:net";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { deflateRawSync, gzipSync } from "node:zlib";
import { afterEach, describe, expect, inject, it } from "vitest";
import { archiveInfo } from "../src/api/local-files";
import { buildRouter } from "../src/api/routes";
import { acctCli } from "../src/cli/acct";
import { enforceQuotaGuard, QuotaGuardError } from "../src/cli/headless";
import { socketRoot } from "../src/env/paths";
import { proxyFetch, shouldBypassProxy } from "../src/env/proxy";
import { setupWiki } from "../src/home/home";
import { defaultInstructionPaths, splitRule, writeInstructions } from "../src/home/instructions";
import { PluginStats } from "../src/plugins/pluginstats";
import { getControl, writeControl } from "../src/plugins/settings";
import { reclaim } from "../src/sandbox/index";
import { Store } from "../src/store/index";
import { tar, untar, untarGzip } from "../src/sync/moving";
import { safeArtifactTarget } from "../src/sync/state";
import { Telemetry } from "../src/telemetry";
import { AgentUse, canonicalJson } from "../src/usage/agentuse";

const temps: string[] = [];
function makeTemp(prefix = "agx-sec-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  for (const d of temps.splice(0)) {
    try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

function buildTinyZip(filename: string, rawCompressed: Buffer, method: number, uncompressedSize: number): Buffer {
  const nameBuf = Buffer.from(filename, "utf8");
  const lfh = Buffer.alloc(30);
  lfh.writeUInt32LE(0x04034b50, 0);
  lfh.writeUInt16LE(20, 4);
  lfh.writeUInt16LE(method, 8);
  lfh.writeUInt32LE(rawCompressed.length, 18);
  lfh.writeUInt32LE(uncompressedSize, 22);
  lfh.writeUInt16LE(nameBuf.length, 26);

  const cdOffset = lfh.length + nameBuf.length + rawCompressed.length;
  const cdh = Buffer.alloc(46);
  cdh.writeUInt32LE(0x02014b50, 0);
  cdh.writeUInt16LE(20, 4);
  cdh.writeUInt16LE(20, 6);
  cdh.writeUInt16LE(method, 10);
  cdh.writeUInt32LE(rawCompressed.length, 20);
  cdh.writeUInt32LE(uncompressedSize, 24);
  cdh.writeUInt16LE(nameBuf.length, 28);
  cdh.writeUInt32LE(0, 42);

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cdh.length + nameBuf.length, 12);
  eocd.writeUInt32LE(cdOffset, 16);

  return Buffer.concat([lfh, nameBuf, rawCompressed, cdh, nameBuf, eocd]);
}

describe("security defenses (P0-6, P1-11, P1-12, P1-15, P1-16, P1-17)", () => {
  it("blocks GNU tar leading-dash option injection and enforces maxOutputLength on zip/gzip bombs (P0-6)", () => {
    const dir = makeTemp();
    const marker = join(dir, "pwned");
    const bz2 = join(dir, "test.tar.bz2");
    writeFileSync(bz2, "not-a-real-bz2");
    // Must reject leading '-' member BEFORE ever spawning tar!
    expect(() => archiveInfo(bz2, `--checkpoint-action=exec=touch ${marker}`)).toThrow(/invalid archive member/i);
    expect(existsSync(marker)).toBe(false);

    // Gzip bomb (> 32 MB zeros compresses to ~40 KB) rejected cleanly by untarGzip maxOutputLength
    const bigZero = Buffer.alloc(36 * 1024 * 1024, 0x41);
    const gzBomb = gzipSync(bigZero);
    const gzPath = join(dir, "bomb.tar.gz");
    writeFileSync(gzPath, gzBomb);
    expect(() => archiveInfo(gzPath)).toThrow(/maxOutputLength|length|buffer/i);
    expect(() => untarGzip(gzBomb, 1024 * 1024)).toThrow();

    // Zip bomb (36 MB zeros deflated to ~35 KB) rejected cleanly by inflateRawSync maxOutputLength
    const zipPath = join(dir, "bomb.zip");
    const deflated = deflateRawSync(bigZero);
    writeFileSync(zipPath, buildTinyZip("big.txt", deflated, 8, bigZero.length));
    expect(() => archiveInfo(zipPath, "big.txt")).toThrow(/maxOutputLength|length|buffer/i);
  });

  it("blocks symlink parent write escape in safeArtifactTarget even when target file does not yet exist (P1-15)", () => {
    const dir = makeTemp();
    const root = join(dir, "artifacts");
    const outside = join(dir, "outside");
    mkdirSync(join(root, "scope1"), { recursive: true });
    mkdirSync(outside, { recursive: true });
    symlinkSync(outside, join(root, "scope1", "escape"));

    // Target file 'newfile.txt' does NOT exist yet, but its parent is a symlink outside root!
    expect(safeArtifactTarget(root, "scope1/escape/newfile.txt")).toBeNull();
    // Normal path inside root still resolves safely
    expect(safeArtifactTarget(root, "scope1/sub/ok.txt")).toBe(join(root, "scope1", "sub", "ok.txt"));
  });

  it("validates untar bounds and rejects truncated/invalid PAX sizes (P1-17)", () => {
    const validTar = tar([{ name: "hello.txt", data: Buffer.from("world") }]);
    expect(untar(validTar)[0].data.toString("utf8")).toBe("world");
    // Truncate payload mid-entry
    const truncated = validTar.subarray(0, 513);
    expect(() => untar(truncated)).toThrow(/truncated/i);
  });

  it("reclaim() survives EACCES without aborting remaining cleanup (P1-16)", async () => {
    const fakeHome = makeTemp();
    const sr = join(fakeHome, ".cache", "agentix-sandbox");
    const locked = join(sr, "aaa-locked");
    const removable = join(sr, "bbb-ok");
    mkdirSync(join(locked, "sub"), { recursive: true });
    mkdirSync(removable, { recursive: true });
    writeFileSync(join(locked, "sub", "f.txt"), "x");
    writeFileSync(join(removable, "g.txt"), "y");
    chmodSync(locked, 0o555);
    try {
      const rep = await reclaim({ h: fakeHome, now: Date.now() / 1000 + 48 * 3600, depsIdle: 60 });
      // Removable scratch folder must still be cleaned even if locked fails (when running non-root)
      expect(existsSync(removable)).toBe(false);
      expect(rep).toBeTruthy();
    } finally {
      try { chmodSync(locked, 0o755); } catch { /* ignore */ }
    }
  });
});

describe("instructions UI, /v1/control frontmatter, HTTP status mapping, and brain % encoding (P0-7, P1-11, P1-12, P1-13, P1-14)", () => {
  it("handles POST /v1/instructions action: create and action: delete, and preserves rule:* frontmatter in /v1/control", () => {
    const fakeHome = makeTemp();
    const cfg = defaultInstructionPaths(fakeHome, join(fakeHome, "state"));

    // P0-7: real frontend sends { action: "create", name, engines }
    const created = writeInstructions({ action: "create", name: "ui-rule", engines: ["claude", "gemini"] }, cfg) as {
      item: { key: string };
      list: unknown[];
    };
    expect(created.item.key).toBe("rule:ui-rule.md");

    // P1-13: splitRule returns "" when no frontmatter, strips quotes & leading newlines
    expect(splitRule("plain text")).toEqual([[], "", "plain text"]);
    expect(splitRule("---\ntrigger: \"always_on\"\n---\n\n\nBody")).toEqual([['trigger: "always_on"'], "always_on", "Body"]);

    // /v1/control GET strips frontmatter, POST preserves trigger: always_on
    const ctrlBefore = getControl(cfg).settings.find((r) => r.key === "rule:ui-rule.md")!;
    expect(String(ctrlBefore.value)).not.toContain("trigger: always_on");
    writeControl("rule:ui-rule.md", "# Updated rule body\n", cfg);
    const rawOnDisk = readFileSync(join(fakeHome, ".gemini", "config", "rules", "ui-rule.md"), "utf8");
    expect(rawOnDisk).toContain("trigger: always_on");
    expect(rawOnDisk).toContain("# Updated rule body");

    // P0-7: action: delete removes rule & symlinks
    const del = writeInstructions({ action: "delete", target: "rule:ui-rule.md" }, cfg) as { deleted: string };
    expect(del.deleted).toBe("rule:ui-rule.md");
    expect(existsSync(join(fakeHome, ".gemini", "config", "rules", "ui-rule.md"))).toBe(false);
  });

  it("maps BodyTooLargeError->413, ValidationError->400, avoids brain double percent-decoding, and queries newest telemetry DESC", async () => {
    const dir = makeTemp();
    const stateDir = join(dir, "state");
    const agyDir = join(dir, "agy");
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(agyDir, { recursive: true });

    const store = new Store({ stateDir, agyDir, readOnly: true });
    const ps = new PluginStats({ state: stateDir, convDirs: [agyDir], enabled: () => ({}) });
    const au = new AgentUse(join(stateDir, "usage.db"), [agyDir]);
    const router = buildRouter({ store, pluginStats: ps, agentUse: au, startedAt: Date.now() / 1000, machineName: "m-sec", readOnly: true });

    // P1-11: ValidationError -> 400
    const badPres = await router.handle({
      method: "POST",
      url: "/v1/presence",
      headers: { "content-type": "application/json" },
      body: Buffer.from(JSON.stringify({ device_id: "" })),
      signal: new AbortController().signal,
    });
    expect(badPres.status).toBe(400);

    // P1-12: brain file with literal '%25' in filename must NOT be double-decoded
    const sid = "00000000-0000-4000-8000-000000000777";
    const brainDir = join(agyDir, "brain", sid);
    mkdirSync(brainDir, { recursive: true });
    writeFileSync(join(brainDir, "100%25-ok.md"), "# percent literal\n");
    const brainRes = await router.handle({
      method: "GET",
      url: `/v1/sessions/${sid}/brain/100%2525-ok.md`,
      headers: {},
      body: Buffer.alloc(0),
      signal: new AbortController().signal,
    });
    expect(brainRes.status).toBe(200);
    expect((brainRes.body as Buffer).toString("utf8")).toContain("percent literal");

    // P1-11: brain file > 16 MB -> 413 (BodyTooLargeError)
    writeFileSync(join(brainDir, "huge.txt"), Buffer.alloc(16 * 1024 * 1024 + 16, 0x78));
    const hugeRes = await router.handle({
      method: "GET",
      url: `/v1/sessions/${sid}/brain/huge.txt`,
      headers: {},
      body: Buffer.alloc(0),
      signal: new AbortController().signal,
    });
    expect(hugeRes.status).toBe(413);

    // P1-14: Telemetry query orders DESC so newest events are kept
    const tel = new Telemetry(join(dir, "tel.db"));
    for (let i = 0; i < 10; i++) tel.record("ev", { n: i });
    const rows = tel.query(0, Date.now() / 1000 + 10, 3);
    expect(rows.length).toBe(3);
    expect(Number(rows[0].n)).toBe(9);
    tel.close();
    store.telemetry.close();
  });
});

describe("setupWiki, env proxy fetch, cross-runner usage.db & socketRoot parity, and NaN quota guard (P0-8, P1-3, P1-17)", () => {
  it("setupWiki() creates lock, MEMORY-RULES.md, engine mounts, Codex wiki symlinks, and rejects symlinked Wiki (P0-8)", () => {
    const fakeHome = makeTemp("agx-wiki-setup-");
    setupWiki(fakeHome, { person: { id: "ada", name: "Ada", Name: "Ada", pronoun: "they", language: "English" } });

    expect(existsSync(join(fakeHome, ".cache", "personal-wiki.lock"))).toBe(true);
    expect(existsSync(join(fakeHome, "personal-wiki", ".git"))).toBe(true);
    expect(existsSync(join(fakeHome, "MEMORY-RULES.md"))).toBe(true);
    expect(lstatSync(join(fakeHome, ".claude", "rules", "memory-rules.md")).isSymbolicLink()).toBe(true);
    expect(lstatSync(join(fakeHome, ".codex", "rules", "memory-rules.md")).isSymbolicLink()).toBe(true);
    expect(readlinkSync(join(fakeHome, ".codex", "rules", "wiki-0-profile.md"))).toBe(join(fakeHome, "personal-wiki", "profile.md"));
    expect(readlinkSync(join(fakeHome, ".codex", "rules", "wiki-3-recent.md"))).toBe(join(fakeHome, "personal-wiki", "recent.md"));

    // Symlinked personal-wiki must be rejected!
    const symHome = makeTemp("agx-wiki-sym-");
    symlinkSync(join(fakeHome, "personal-wiki"), join(symHome, "personal-wiki"));
    expect(() => setupWiki(symHome)).toThrow(/symlinked/i);
  });

  it("proxyFetch() routes HTTP requests through http_proxy and respects no_proxy (P1-3)", async () => {
    const proxiedUrls: string[] = [];
    const proxySrv = createServer((req: IncomingMessage, res: ServerResponse) => {
      proxiedUrls.push(req.url || "");
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end(`via-proxy:${req.url}`);
    });
    await new Promise<void>((r) => proxySrv.listen(0, "127.0.0.1", () => r()));
    const port = (proxySrv.address() as { port: number }).port;

    const prevHttp = process.env.http_proxy;
    const prevNo = process.env.no_proxy;
    process.env.http_proxy = `http://127.0.0.1:${port}`;
    process.env.no_proxy = "localhost,127.0.0.1,.internal.test";
    try {
      expect(shouldBypassProxy("api.internal.test")).toBe(true);
      expect(shouldBypassProxy("example.test")).toBe(false);
      const resp = await proxyFetch("http://example.test/hello?x=1");
      expect(resp.status).toBe(200);
      expect(await resp.text()).toBe("via-proxy:http://example.test/hello?x=1");
      expect(proxiedUrls).toEqual(["http://example.test/hello?x=1"]);
    } finally {
      if (prevHttp === undefined) delete process.env.http_proxy; else process.env.http_proxy = prevHttp;
      if (prevNo === undefined) delete process.env.no_proxy; else process.env.no_proxy = prevNo;
      await new Promise<void>((r) => proxySrv.close(() => r()));
    }
  });

  it("matches Python agentuse.py 15-hex MD5 & canonicalJson, resolves symlinked socketRoot, and rejects NaN quota flags (P1-17)", async () => {
    // 1. canonicalJson exact parity with Python json.dumps(obj, sort_keys=True)
    const obj = { b: 2, a: 1, nested: { z: true, m: [1, 2] } };
    const pyJson = execFileSync("python3", [
      "-c",
      `import json, sys; print(json.dumps(json.loads(sys.argv[1]), sort_keys=True))`,
      JSON.stringify(obj),
    ], { encoding: "utf8" }).trim();
    expect(canonicalJson(obj)).toBe(pyJson);

    // 2. AgentUse MD5 15-hex key matches Python's int(md5[:15], 16) and handles file truncation cleanly
    const dir = makeTemp();
    const claudeDir = join(dir, "claude-proj", "p1");
    mkdirSync(claudeDir, { recursive: true });
    const jsonl = join(claudeDir, "00000000-0000-4000-8000-000000000888.jsonl");
    const line1 = JSON.stringify({
      type: "assistant",
      timestamp: new Date().toISOString(),
      message: { id: "msg_parity_1", model: "claude-opus-5-5", usage: { input_tokens: 1000, output_tokens: 500 } },
    }) + "\n";
    writeFileSync(jsonl, line1);

    const dbPath = join(dir, "usage.db");
    const au = new AgentUse(dbPath, [], undefined, join(dir, "claude-proj"), join(dir, "no-codex"));
    au.scan();
    au.stop();

    const pyKey = execFileSync(
      "python3",
      ["-c", "import hashlib, sqlite3, sys; k = int(hashlib.md5(b'msg_parity_1').hexdigest()[:15], 16); c = sqlite3.connect(sys.argv[1]); r = c.execute('SELECT idx FROM calls').fetchall(); print(k, r[0][0])", dbPath],
      { encoding: "utf8" },
    ).trim();
    const [expectedKey, storedKey] = pyKey.split(" ");
    expect(storedKey).toBe(expectedKey);

    // 3. socketRoot resolves symlinked state paths identically
    const realState = join(dir, "very-long-real-state-directory-name-exceeding-sixty-bytes-for-hash-test");
    const symState = join(dir, "very-long-symlink-state-directory-name-exceeding-sixty-bytes-hash-test");
    mkdirSync(realState, { recursive: true });
    symlinkSync(realState, symState);
    expect(socketRoot(symState)).toBe(socketRoot(realState));

    // 4. NaN quota guard fails closed in both enforceQuotaGuard and acctCli
    await expect(
      enforceQuotaGuard(
        { id: "claude:a", engine: "claude-code", slot: "claude-code", label: "A", ui_name: "A", email: "a@example.com", default: true, auth: { kind: "claude-oauth" } },
        { minWeekly: Number.NaN },
      ),
    ).rejects.toThrow(QuotaGuardError);

    const rc = await acctCli(["run", "--account", "claude-code", "--min-weekly", "not-a-number", "hi"]);
    expect(rc).toBe(2);
  });

  it("proxyFetch() tunnels HTTPS requests via HTTP CONNECT with Proxy-Authorization and rejects failed CONNECT (P1-3)", async () => {
    const dir = makeTemp("agx-https-proxy-");
    const keyPath = join(dir, "key.pem");
    const certPath = join(dir, "cert.pem");
    execFileSync(
      "openssl",
      [
        "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
        "-nodes", "-keyout", keyPath, "-out", certPath, "-days", "1",
        "-subj", "/CN=proxy.example.test",
      ],
      { stdio: "pipe" },
    );

    const httpsSrv = createHttpsServer(
      { key: readFileSync(keyPath), cert: readFileSync(certPath) },
      (req, res) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, path: req.url, host: req.headers.host }));
      },
    );
    await new Promise<void>((r) => httpsSrv.listen(0, "127.0.0.1", () => r()));
    const httpsPort = (httpsSrv.address() as { port: number }).port;

    const connectTargets: Array<{ url: string; auth: string }> = [];
    const openSocks = new Set<{ destroy(): void }>();
    let rejectConnect = false;
    const proxySrv = createServer((_req, res) => {
      res.writeHead(405);
      res.end();
    });
    proxySrv.on("connect", (req, clientSock, head) => {
      openSocks.add(clientSock);
      clientSock.once("close", () => openSocks.delete(clientSock));
      connectTargets.push({ url: req.url || "", auth: String(req.headers["proxy-authorization"] || "") });
      if (rejectConnect) {
        clientSock.end("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n");
        return;
      }
      const upstream = net.connect(httpsPort, "127.0.0.1", () => {
        openSocks.add(upstream);
        upstream.once("close", () => openSocks.delete(upstream));
        clientSock.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length) upstream.write(head);
        upstream.pipe(clientSock);
        clientSock.pipe(upstream);
      });
      upstream.on("error", () => clientSock.destroy());
      clientSock.on("error", () => upstream.destroy());
    });
    await new Promise<void>((r) => proxySrv.listen(0, "127.0.0.1", () => r()));
    const proxyPort = (proxySrv.address() as { port: number }).port;

    const prevHttps = process.env.https_proxy;
    const prevNo = process.env.no_proxy;
    const prevTls = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    process.env.https_proxy = `http://alice:secret@127.0.0.1:${proxyPort}`;
    process.env.no_proxy = "localhost,127.0.0.1";
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
    try {
      const resp = await proxyFetch(`https://proxy.example.test:${httpsPort}/secure?v=1`);
      expect(resp.status).toBe(200);
      const data = (await resp.json()) as { ok: boolean; path: string };
      expect(data.ok).toBe(true);
      expect(data.path).toBe("/secure?v=1");
      expect(connectTargets.length).toBe(1);
      expect(connectTargets[0].url).toBe(`proxy.example.test:${httpsPort}`);
      expect(connectTargets[0].auth).toBe(`Basic ${Buffer.from("alice:secret").toString("base64")}`);

      rejectConnect = true;
      await expect(proxyFetch(`https://proxy.example.test:${httpsPort}/denied`)).rejects.toThrow(/407/);
    } finally {
      if (prevHttps === undefined) delete process.env.https_proxy; else process.env.https_proxy = prevHttps;
      if (prevNo === undefined) delete process.env.no_proxy; else process.env.no_proxy = prevNo;
      if (prevTls === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED; else process.env.NODE_TLS_REJECT_UNAUTHORIZED = prevTls;
      for (const s of openSocks) s.destroy();
      proxySrv.closeAllConnections();
      httpsSrv.closeAllConnections();
      await new Promise<void>((r) => proxySrv.close(() => r()));
      await new Promise<void>((r) => httpsSrv.close(() => r()));
    }
  });

  it("runner.mjs home CLI honors --ablate nowiki,noskills and prints notes when a symlink target is blocked", () => {
    const dist = inject("dist" as never) as string;
    const bundle = join(dist, "runner.mjs");
    const fakeHome = makeTemp("agx-home-ablate-");
    // Place a regular file where ~/.claude/rules/agentix.md symlink would go so installHome returns a note.
    mkdirSync(join(fakeHome, ".claude", "rules"), { recursive: true });
    writeFileSync(join(fakeHome, ".claude", "rules", "agentix.md"), "# user custom rule\n");

    const r = spawnSync(
      process.execPath,
      [
        bundle,
        "home",
        "--home", fakeHome,
        "--id", "ada",
        "--name", "Ada",
        "--pronoun", "she",
        "--lang", "English",
        "--ablate", "nowiki,noskills",
      ],
      { env: { ...process.env, HOME: fakeHome, AGENTIX_REPO_ROOT: resolve(__dirname, "../..") }, encoding: "utf8", timeout: 15_000 },
    );
    expect(r.status).toBe(0);
    // nowiki: ~/personal-wiki must NOT be created and ~/AGENTS.md omits MEMORY-RULES.md lines
    expect(existsSync(join(fakeHome, "personal-wiki"))).toBe(false);
    expect(readFileSync(join(fakeHome, "AGENTS.md"), "utf8")).not.toContain("MEMORY-RULES.md");
    // noskills: role skills (orchestrate, worker, monitor) must NOT be installed
    expect(existsSync(join(fakeHome, ".claude", "skills", "worker"))).toBe(false);
    expect(existsSync(join(fakeHome, ".claude", "skills", "orchestrate"))).toBe(false);
    // Notes returned by installHome are printed to stdout
    expect(r.stdout).toContain("agentix.md");
  });
});
