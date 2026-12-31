import { DatabaseSync } from "node:sqlite";
import { lstatSync } from "node:fs";
import { overlay } from "../overlay";
import { claudeFilter, files, hasWiki, RESIDENT, wikiRoot, WikiError } from "./wiki";
import { rememberReads } from "./wiki-updates";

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

async function semantic(query: string, pages: Page[]) {
  if (!overlay.wikiEmbeddings) return [];
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 3000);
  try {
    const vectors = await Promise.race([
      overlay.wikiEmbeddings([query, ...pages.map(p => p.content)], controller.signal),
      new Promise<never>((_, reject) => controller.signal.addEventListener("abort", () => reject(new Error("Timeout")))),
    ]);
    return pages.map((page,i) => ({ page, score: cosine(vectors[0],vectors[i+1]) }))
      .sort((a,b) => b.score-a.score).map(r => r.page);
  } catch { return []; }
  finally { clearTimeout(timeout); }
}

// The in-memory index is separate for each visibility policy. Refresh from
// Git's file list so ignored files, deleted pages and stale vectors cannot leak.
class WikiIndex {
  db = new DatabaseSync(":memory:");
  entries = new Map<string, { doc: number; content: string }>();
  constructor() {
    this.db.exec("CREATE VIRTUAL TABLE wiki USING fts5(path,body,tokenize='trigram')");
  }
  find(pages: Page[], terms: string[], limit: number) {
    const byPath = new Map(pages.map(p => [p.path,p]));
    const remove = this.db.prepare("DELETE FROM wiki WHERE rowid=?");
    const add = this.db.prepare("INSERT INTO wiki(path,body) VALUES(?,?)");
    for (const [path,old] of this.entries) {
      if (byPath.get(path)?.content === old.content) continue;
      remove.run(old.doc);
      this.entries.delete(path);
    }
    for (const { path,content } of pages) {
      if (this.entries.has(path)) continue;
      const doc = Number(add.run(path,content).lastInsertRowid);
      this.entries.set(path,{ doc,content });
    }
    const long = terms.filter(t => [...t].length >= 3);
    const short = terms.filter(t => [...t].length < 3);
    const conditions = short.map(() => "instr(lower(path||char(10)||body),?)>0");
    if (long.length) {
      conditions.unshift("wiki MATCH ?");
      short.unshift(long.map(t => '"'+t.replaceAll('"','""')+'"').join(" AND "));
    }
    return this.db.prepare(`SELECT path FROM wiki WHERE ${conditions.join(" AND ")} ORDER BY rank,path LIMIT ?`)
      .all(...short,limit).map(r => byPath.get(String(r.path))!);
  }
}
const indexes = new Map<boolean, WikiIndex>();

export async function searchWiki(query: string, limit: number, sid: string, claude: boolean) {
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
  for (const list of [lexical, await semantic(query,pages)]) {
    list.slice(0,limit).forEach((p,i) => scores.set(p,(scores.get(p) || 0)+1/(60+i+1)));
  }
  const hits = [...scores.keys()].sort((a,b) => scores.get(b)!-scores.get(a)!).slice(0,limit);
  rememberReads(sid,hits);
  return hits.map(({ path,content }) => {
    const text = content.replace(/\s+/g," ");
    const start = Math.max(0,text.toLowerCase().indexOf(terms[0])-40);
    return { path, snippet: text.slice(start,start+240) };
  });
}
