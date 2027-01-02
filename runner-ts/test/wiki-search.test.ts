import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { HOME, STATE } from "../src/env/paths";
import { seedWiki } from "../src/home/home";
import { pinSessionResident, residentFiles } from "../src/home/wiki";
import { searchWiki } from "../src/home/wiki-search";
import { memoryUpdates, trackWikiRead } from "../src/home/wiki-updates";
import { overlay } from "../src/overlay";
import { setup, wait } from "./cli-fixture";

seedWiki(join(HOME, "personal-wiki"), {});

it("combines local vector and text results and falls back when the provider fails", async () => {
  const root = join(HOME, "personal-wiki");
  const path = "topics/guide.md";
  writeFileSync(join(root, path), "compiling tests");
  const lexical = await searchWiki("compiling", 1, "test", false);
  expect(lexical).toEqual([{ path, snippet: "compiling tests" }]);
  const previous = overlay.wikiEmbeddings;
  try {
    // A local two-feature projection with a shared stem exercises retrieval
    // independently of the FTS literal, without downloading a model.
    overlay.wikiEmbeddings = async texts => texts.map(t => [1, Number(t.includes("compil"))]);
    expect(await searchWiki("compiled", 1, "test", false)).toEqual(lexical);
    overlay.wikiEmbeddings = async () => { throw new Error("Unavailable"); };
    expect(await searchWiki("compiling", 1, "test", false)).toEqual(lexical);
    expect(await searchWiki("compiled", 1, "test", false)).toEqual([]);
  } finally { overlay.wikiEmbeddings = previous; }
  // Only a full tool read should subscribe this search session to drift.
  trackWikiRead("test", { title: "Read", rawInput: { file_path: join(root, path) } });
  trackWikiRead("reader", { kind: "read", rawInput: { file_path: join(root, path) } });
  writeFileSync(join(root, path), "changed");
  expect(await searchWiki("compiling", 1, "new", false)).toEqual([]);
  for (const sid of ["reader", "test"]) {
    const change = memoryUpdates(HOME, STATE, "codex", sid);
    expect(change?.text).toContain(path);
    change!.accepted();
    expect(memoryUpdates(HOME, STATE, "codex", sid)).toBeUndefined();
  }
});

it("keeps snippet hits out of read cursors and advances only completed edits", async () => {
  const path = "topics/cursor.md";
  const file = join(HOME, "personal-wiki", path);
  writeFileSync(file, "cursor-guide");
  expect(await searchWiki("cursor-guide", 1, "snippets", false)).toHaveLength(1);
  trackWikiRead("editor", { title: "Read", rawInput: { path: file } });
  trackWikiRead("editor", { title: "Edit", toolCallId: "edit", status: "in_progress", rawInput: { file_path: file } });
  writeFileSync(file, "second");
  trackWikiRead("editor", { toolCallId: "edit", status: "completed" });
  expect.soft(memoryUpdates(HOME, STATE, "codex", "editor")).toBeUndefined();
  expect.soft(memoryUpdates(HOME, STATE, "codex", "snippets")).toBeUndefined();
  writeFileSync(file, "third");
  trackWikiRead("editor", { title: "Write", rawInput: { file_path: file }, status: "failed" });
  expect(memoryUpdates(HOME, STATE, "codex", "editor")?.text).toContain(path);
});

it("delivers every changed Wiki path once across bounded notices in the local runner", async () => {
  const f = setup();
  const root = join(f.home, "personal-wiki");
  seedWiki(root, {});
  const { e, sessionId } = await f.engine();
  e.detach();
  const paths = Array.from({ length: 10 }, (_, i) => "topics/page-" + i + ".md");
  const locations = paths.map(path => ({ path: join(root, path) }));
  for (const { path } of locations) writeFileSync(path, "before");
  trackWikiRead(sessionId, { kind: "read", status: "completed", locations }, f.home, f.state);
  for (const { path } of locations) writeFileSync(path, "changed contents");

  const { post } = await f.runner();
  const calls = () => readFileSync(f.log, "utf8").trim().split("\n").map(line => JSON.parse(line))
    .filter(c => c.params.sessionId === sessionId);
  for (let i = 1; i <= 3; i++) {
    const res = await post("/v1/sessions/" + sessionId + "/messages", { text: "turn " + i });
    expect(res.status, f.output()).toBe(202);
    await vi.waitFor(() => expect(calls().filter(c => c.method === "finished")).toHaveLength(i), wait);
  }
  const prompts = calls().filter(c => c.method === "session/prompt").map(c => JSON.stringify(c.params.prompt));
  expect(prompts).toHaveLength(3);
  expect(prompts[0]).toContain("and 2 more");
  expect(prompts[0].match(/topics\/page-\d\.md/g)).toEqual(paths.slice(0, 8));
  expect(prompts[1].match(/topics\/page-\d\.md/g)).toEqual(paths.slice(8));
  expect(prompts[2]).not.toContain("<memory_updates>");
  expect(prompts.join("")).not.toContain("changed contents");
});

it("keeps completed edits when a prompt acknowledges an earlier revision", () => {
  const path = "topics/delayed-ack.md";
  const file = join(HOME, "personal-wiki", path);
  writeFileSync(file, "first");
  trackWikiRead("late", { title: "Read", rawInput: { path: file } });
  writeFileSync(file, "peer");
  const pending = memoryUpdates(HOME, STATE, "codex", "late");
  expect(pending?.text).toContain(path);
  writeFileSync(file, "own");
  trackWikiRead("late", { title: "Edit", status: "completed", rawInput: { path: file } });
  pending!.accepted();
  expect(memoryUpdates(HOME, STATE, "codex", "late")).toBeUndefined();
  writeFileSync(file, "another peer");
  expect(memoryUpdates(HOME, STATE, "codex", "late")?.text).toContain(path);
});

it("tracks changes in completed ACP diff events without subscribing to cancelled edits", () => {
  const path = "topics/diff.md";
  const file = join(HOME, "personal-wiki", path);
  writeFileSync(file, "first");
  trackWikiRead("diff", { title: "Read", rawInput: { path: file } });
  writeFileSync(file, "second");
  trackWikiRead("diff", { kind: "edit", status: "completed", content: [{ type: "diff", path: file }] });
  expect(memoryUpdates(HOME, STATE, "codex", "diff")).toBeUndefined();
  trackWikiRead("diff", { kind: "edit", status: "in_progress", locations: [{ path: file }], toolCallId: "1" });
  writeFileSync(file, "third");
  trackWikiRead("diff", { toolCallId: "1", status: "cancelled" });
  expect(memoryUpdates(HOME, STATE, "codex", "diff")?.text).toContain(path);
});

it("keeps the Claude cursor and snippets on the filtered side of the resident snapshot", async () => {
  const oldFilter = overlay.filterClaudeWiki;
  const file = join(HOME, "personal-wiki", "profile.md");
  const before = readFileSync(file, "utf8");
  try {
    overlay.filterClaudeWiki = (_name, text) => text.replace(/^hidden:.*$/gm, "");
    writeFileSync(file, "text\nhidden:old");
    pinSessionResident(STATE, "filtered", "claude", residentFiles(HOME, "claude"));
    writeFileSync(file, "edit\nhidden:confidential");
    trackWikiRead("filtered", { title: "Write", rawInput: { file_path: file }, status: "completed" });
    expect(memoryUpdates(HOME, STATE, "claude", "filtered")).toBeUndefined();
    expect(await searchWiki("confidential", 1, "filtered", true)).toEqual([]);
    expect(await searchWiki("confidential", 1, "other", false)).toMatchObject([{ path: "profile.md" }]);
    writeFileSync(file, "peer edit\nhidden:confidential");
    expect(memoryUpdates(HOME, STATE, "claude", "filtered")?.text).toContain("profile.md");
  } finally {
    writeFileSync(file, before);
    overlay.filterClaudeWiki = oldFilter;
  }
});

it("discovers new unindexed pages, ranks term coverage and strips frontmatter", async () => {
  const root = join(HOME, "personal-wiki");
  const path = "topics/new-page.md";
  writeFileSync(join(root, path), "---\nname: telescope\ndescription: sunrise optics\n---\nUseful guide");
  writeFileSync(join(root, "topics/other.md"), "sunrise");
  const hits = await searchWiki("optics sunrise absent", 3, "fresh", false);
  expect(hits[0]).toMatchObject({ path, snippet: "Useful guide" });
  expect(hits[1].path).toBe("topics/other.md");
});

it("uses path and description for short queries and ranks more matching terms first", async () => {
  const root = join(HOME, "personal-wiki");
  writeFileSync(join(root, "topics/aaa.md"), "星图");
  writeFileSync(join(root, "topics/zzz.md"), "---\nname: sky\ndescription: 星图\n---\nSurvey");
  writeFileSync(join(root, "topics/zzzz.md"), "星图 catalog");
  const results = await searchWiki("星图 catalog", 3, "short", false);
  expect(results.map(r => r.path)).toEqual(["topics/zzzz.md", "topics/zzz.md", "topics/aaa.md"]);
});

it("rejects unusable provider results and refreshes cached vectors after a dimension change", async () => {
  const previous = overlay.wikiEmbeddings;
  const root = join(HOME, "personal-wiki");
  writeFileSync(join(root, "topics/health.md"), "weather bulletin");
  try {
    const sizes: number[] = [];
    let dimensions = 0;
    overlay.wikiEmbeddings = async texts => {
      sizes.push(texts.length);
      return texts.map(text => Array.from({ length: dimensions }, () => text.length + 1));
    };
    const run = () => searchWiki("weather", 1, "dimensions", false);
    expect(await run()).toMatchObject([{ path: "topics/health.md" }]);
    dimensions = 3;
    await run();
    dimensions = 2;
    await run();
    await run();
    expect(sizes[0]).toBeGreaterThan(1);
    expect(sizes).toEqual([sizes[0], sizes[0], 1, sizes[0], 1]);
  } finally { overlay.wikiEmbeddings = previous; }
});

it.each([true, false])("isolates equal-dimensional models across local Hub restarts (versioned: %s)", async versioned => {
  const f = setup();
  const root = join(f.home, "personal-wiki");
  execFileSync("git", ["init", "-q", root]);
  writeFileSync(join(root, "a.md"), "kitten");
  writeFileSync(join(root, "b.md"), "puppy");
  const provider = join(f.home, "provider.mjs");
  // The same provider code selects two coordinate systems from configuration.
  writeFileSync(provider, `
    import { appendFileSync } from "node:fs";
    export default {
      wikiEmbeddingCacheKey: process.env.TEST_REVISION,
      async wikiEmbeddings(texts) {
        appendFileSync(process.env.HOME + "/sizes", texts.length + " ");
        return texts.map(text => {
          const vector = text === "cat" || text === "kitten" ? [1, 0] : [0, 1];
          return process.env.MODEL === "A" ? vector : vector.reverse();
        });
      }
    };`);
  for (const model of ["A", "A", "B"]) {
    const { child, url } = await f.local({ AGENTIX_RUNNER_OVERLAY: provider, MODEL: model, TEST_REVISION: versioned ? model : "" });
    try {
      for (let id = 1; id <= 2; id++) {
        const response = await fetch(url + "/mcp/tok", {
          method: "POST", headers: { "Content-Type": "application/json", "X-Agentix-Session": "home-everything" },
          body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call",
            params: { name: "search_wiki", arguments: { query: "cat", limit: 1 } } }),
          signal: AbortSignal.timeout(5000),
        });
        expect(response.status).toBe(200);
        const { result } = await response.json() as { result: { isError: boolean; content: { text: string }[] } };
        expect(result.isError, result.content[0].text).toBe(false);
        expect(JSON.parse(result.content[0].text)).toEqual([{ path: "a.md", snippet: "kitten" }]);
      }
    } finally {
      const exit = once(child, "exit", { signal: AbortSignal.timeout(5000) });
      child.kill();
      expect((await exit)[0]).toBe(0);
    }
  }
  expect(readFileSync(join(f.home, "sizes"), "utf8").trim().split(" ").map(Number))
    .toEqual([3, 1, versioned ? 1 : 3, 1, 3, 1]);
  expect(readdirSync(f.state).filter(name => name.startsWith("wiki-embeddings"))).toHaveLength(versioned ? 1 : 0);
});

it("caches unchanged vectors but recomputes the query and edited pages", async () => {
  const root = join(HOME, "personal-wiki");
  const file = join(root, "topics/cached.md");
  writeFileSync(file, "stable entry");
  const previous = overlay.wikiEmbeddings;
  const calls: string[][] = [];
  const previousKey = overlay.wikiEmbeddingCacheKey;
  try {
    overlay.wikiEmbeddingCacheKey = "local-example-v1";
    overlay.wikiEmbeddings = async texts => {
      calls.push(texts);
      return texts.map(t => [1, t.length]);
    };
    for (const query of ["first", "second"]) await searchWiki(query, 2, "cache", false);
    writeFileSync(file, "new entry");
    await searchWiki("third", 2, "cache", false);
    expect(calls[0]).toContain("stable entry");
    expect(calls[1]).toEqual(["second"]);
    expect(calls[2]).toEqual(["third", "new entry"]);
    const cache = join(STATE, "wiki-embeddings.json");
    expect(statSync(cache).mode & 0o777).toBe(0o600);
    expect(readFileSync(cache, "utf8")).not.toContain("new entry");
    await searchWiki("filtered", 1, "cache", true);
    expect(calls[3]).toContain("new entry");
    expect(readFileSync(cache, "utf8")).not.toContain(overlay.wikiEmbeddingCacheKey);
    overlay.wikiEmbeddingCacheKey = "local-example-v2";
    await searchWiki("after upgrade", 1, "cache", false);
    expect(calls[4]).toContain("new entry");
  } finally {
    overlay.wikiEmbeddings = previous;
    overlay.wikiEmbeddingCacheKey = previousKey;
  }
});
