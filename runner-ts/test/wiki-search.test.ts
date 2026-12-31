import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { HOME, STATE } from "../src/env/paths";
import { seedWiki } from "../src/home/home";
import { searchWiki } from "../src/home/wiki-search";
import { memoryUpdates, trackWikiRead } from "../src/home/wiki-updates";
import { overlay } from "../src/overlay";

it("combines local vector and text results and falls back when the provider fails", async () => {
  const root = join(HOME, "personal-wiki");
  seedWiki(root, {});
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
