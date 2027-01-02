import { DatabaseSync } from "node:sqlite";
import { lstatSync } from "node:fs";
import { overlay } from "../overlay";
import { claudeFilter, files, hasWiki, RESIDENT, wikiRoot, WikiError } from "./wiki";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { STATE } from "../env/paths";
import { readObject, writeAtomic } from "../env/fsx";

type Page = { path: string; content: string };

function cosine(a: number[], b: number[]) {
  if (!a.length || a.length !== b.length) throw new Error("Invalid embedding dimensions");
  let dot = 0, x = 0, y = 0;
  for (let i = 0; i < a.length; ++i) {
    dot += a[i]*b[i];
    x += a[i]*a[i];
    y += b[i]*b[i];
  }
  const score = dot / Math.sqrt(x*y);
  if (!Number.isFinite(score)) throw new Error("Invalid embedding");
  return score;
}

const warm = new Map<string, {
  provider: string | NonNullable<typeof overlay.wikiEmbeddings>;
  entries: Record<string, unknown>;
}>();

function vector(value: unknown): value is number[] {
  return Array.isArray(value) && value.every(Number.isFinite) && value.some(n => n !== 0);
}

function digest(text: string) {
  return createHash("sha256").update(text).digest("hex");
}

// Hash the filtered input, including its visibility policy and provider, so a
// different engine cannot reuse a vector computed from hidden resident text.
async function semantic(query: string, pages: Page[], claude: boolean) {
  const embed = overlay.wikiEmbeddings;
  if (!embed || !pages.length) return [];
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 3000);
  try {
    const file = join(STATE, claude ? "wiki-embeddings-claude.json" : "wiki-embeddings.json");
    // The same function can select different, equally sized models at startup.
    // Without an explicit revision only reuse vectors for this function instance.
    const revision = overlay.wikiEmbeddingCacheKey?.trim();
    const provider = revision || embed;
    const current = warm.get(file);
    const cache = current?.provider === provider ? current.entries : revision ? readObject(file) : {};
    const keys = pages.map(p => digest(JSON.stringify([revision, claude, p.path, p.content])));
    const vectors = new Map<string, number[]>();
    const missing: Page[] = [];
    for (const [i, key] of keys.entries()) {
      const cached = cache[key];
      if (vector(cached)) vectors.set(key, cached);
      else missing.push(pages[i]);
    }
    const expired = new Promise<never>((_, reject) =>
      controller.signal.addEventListener("abort", () => reject(new Error("Timeout")), { once: true }));
    const encode = async (batch: Page[]) => {
      const result = await Promise.race([embed([query, ...batch.map(p => p.content)], controller.signal), expired]);
      if (result.length !== batch.length + 1 || !result.every(vector)) throw new Error("Invalid embedding batch");
      return result;
    };
    let [needle, ...fresh] = await encode(missing);
    if ([...vectors.values()].some(v => v.length !== needle.length)) {
      // A local provider may have upgraded its model without changing its code.
      vectors.clear();
      [needle, ...fresh] = await encode(pages);
    }
    let offset = 0;
    const ranked = pages.map((page, i) => {
      const vector = vectors.get(keys[i]) ?? fresh[offset++];
      const score = cosine(needle, vector);
      vectors.set(keys[i], vector);
      return { page, score };
    });
    const changed = offset > 0 || Object.keys(cache).length !== pages.length;
    const entries = changed ? Object.fromEntries(vectors) : cache;
    warm.set(file, { provider, entries });
    if (revision && changed) {
      try { writeAtomic(file, JSON.stringify(entries), 0o600); }
      catch { /* A read-only cache must not discard a valid ranking. */ }
    }
    return ranked.sort((a,b) => b.score-a.score).map(r => r.page);
  } catch { return []; }
  finally { clearTimeout(timeout); }
}

function fields(content: string) {
  const header = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content);
  const metadata = header?.[1].match(/^(?:name|description):[^\r\n]*/gm)?.join("\n") ?? "";
  return { metadata, body: header ? content.slice(header[0].length).trimStart() : content };
}

// The in-memory index is separate for each visibility policy. Refresh from
// Git's file list so ignored files, deleted pages and stale vectors cannot leak.
class WikiIndex {
  db = new DatabaseSync(":memory:");
  entries = new Map<string, { doc: number; content: string }>();
  constructor() {
    this.db.exec("CREATE VIRTUAL TABLE wiki USING fts5(path,metadata,body,tokenize='trigram')");
  }
  find(pages: Page[], terms: string[], limit: number) {
    const byPath = new Map(pages.map(p => [p.path,p]));
    const remove = this.db.prepare("DELETE FROM wiki WHERE rowid=?");
    const add = this.db.prepare("INSERT INTO wiki(path,metadata,body) VALUES(?,?,?)");
    for (const [path,old] of this.entries) {
      if (byPath.get(path)?.content === old.content) continue;
      remove.run(old.doc);
      this.entries.delete(path);
    }
    for (const { path,content } of pages) {
      if (this.entries.has(path)) continue;
      const { metadata, body } = fields(content);
      const doc = Number(add.run(path, metadata, body).lastInsertRowid);
      this.entries.set(path,{ doc,content });
    }
    // Rank full matches first, then fill remaining slots by term coverage.
    // Individual postings also handle short terms that cannot use trigrams.
    const long = this.db.prepare("SELECT path, bm25(wiki,4,3,1) AS rank FROM wiki WHERE wiki MATCH ?");
    const short = this.db.prepare(`SELECT path,0 AS rank,
      instr(lower(path||char(10)||metadata),?)>0 AS heading FROM wiki
      WHERE instr(lower(path||char(10)||metadata||char(10)||body),?)>0`);
    const scores = new Map<string, { count: number; heading: number; rank: number }>();
    for (const term of new Set(terms)) {
      const rows = [...term].length < 3 ? short.all(term,term) : long.all('"'+term.replaceAll('"','""')+'"');
      for (const row of rows) {
        const path = String(row.path);
        const score = scores.get(path) ?? { count: 0, heading: 0, rank: 0 };
        score.heading += Number(row.heading ?? 0);
        score.count++;
        score.rank += Number(row.rank);
        scores.set(path, score);
      }
    }
    return [...scores].sort(([a,x],[b,y]) => y.count-x.count || y.heading-x.heading || x.rank-y.rank || a.localeCompare(b))
      .slice(0,limit).map(([path]) => byPath.get(path)!);
  }
}
const indexes = new Map<boolean, WikiIndex>();

export async function searchWiki(query: string, limit: number, _sid: string, claude: boolean) {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length || query.length > 1024 || query.includes("\0")) throw new WikiError("Expected a short Wiki query");
  const root = wikiRoot();
  if (!hasWiki() || lstatSync(root).isSymbolicLink()) throw new WikiError("Wiki unavailable");
  const pages = await files(root);
  if (claude) {
    const filter = claudeFilter();
    for (const page of pages) if (RESIDENT.some(n => n === page.path)) page.content = filter(page.path,page.content);
  }
  const index = indexes.get(claude) ?? new WikiIndex();
  indexes.set(claude,index);
  const lexical = index.find(pages,terms,limit);
  const scores = new Map<Page,number>();
  for (const list of [lexical, await semantic(query,pages,claude)]) {
    list.slice(0,limit).forEach((p,i) => scores.set(p,(scores.get(p) || 0)+1/(60+i+1)));
  }
  const hits = [...scores.keys()].sort((a,b) => scores.get(b)!-scores.get(a)!).slice(0,limit);
  return hits.map(({ path,content }) => {
    const text = fields(content).body.replace(/\s+/g," ");
    const lower = text.toLowerCase();
    const match = terms.find(term => lower.includes(term));
    const start = match ? Math.max(0,lower.indexOf(match)-40) : 0;
    return { path, snippet: text.slice(start,start+240) };
  });
}
