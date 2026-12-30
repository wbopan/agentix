import type { Row } from "../board";
import { extractSnippet, messageText, searchTerms, type SearchHit } from "../mirror";
import { artifactKeysFor } from "./base";
import type { Hub } from "./hub";

/** Only missing local conversations may fall back to imported history. An empty local
 * transcript is authoritative, even if the archive still has an older copy. */
export function sessionItems(h: Hub, id: string): Row[] {
  return h.local?.items(id) ?? h.mirror.sessionItems(id);
}

export function sessionSummary(h: Hub, id: string): Row | null {
  return h.local?.summary(id) ?? h.mirror.summary(id);
}

export async function overviewArtifacts(h: Hub, id: string): Promise<Row[]> {
  const files = h.local?.artifacts(id);
  if (files?.length) {
    return files.map(file => file.approved ? file : {
      ...file, approved: h.artifacts.peekApproval(id, String(file.relPath), Number(file.mtime)).approved,
    });
  }
  return h.artifacts.listArtifacts(id, artifactKeysFor(h, id), sessionItems(h, id), { readOnly: true });
}

export function workspaceOf(h: Hub, agent: Row | null | undefined, id: string) {
  const local = h.local?.summary(id);
  const machine = agent?.machine || (local ? h.local?.machine : h.board.machineOf(id) ?? h.mirror.owner(id));
  const cwd = agent?.cwd || (local ?? h.mirror.summary(id))?.cwd;
  return { machine: machine ? String(machine) : null, cwd: cwd ? String(cwd) : null };
}

const order = (s: Row) => Number(s.sort_at ?? s.updated) || 0;
const matches = (text: string, terms: string[]) => {
  const lower = text.toLowerCase();
  return terms.every(term => lower.includes(term));
};

// Walk the imported history by indexed keys. Each statement materializes only
// one page, so yielding never holds a read transaction open across board writes.
function* archivedSummaries(h: Hub): Generator<[string, Row]> {
  let after = "";
  for (;;) {
    const page = h.board.all("SELECT id, summary, sort FROM sessions WHERE id > ? ORDER BY id LIMIT 128", after);
    for (const row of page) {
      after = String(row.id);
      try {
        const summary = JSON.parse(row.summary);
        if (summary) yield [after, { sort_at: row.sort, ...summary }];
      } catch { /* An invalid imported row cannot supply a search hit. */ }
    }
    if (page.length < 128) break;
  }
}

function* archivedItems(h: Hub, id: string, terms: string[]): Generator<Row | null> {
  let cursor: Row | undefined;
  for (;;) {
    const page = h.board.all(
      "SELECT ord, id, body FROM items INDEXED BY items_ord WHERE session = ?" +
      (cursor ? " AND (ord, id) < (?, ?)" : "") + " ORDER BY ord DESC, id DESC LIMIT 128",
      id, ...(cursor ? [cursor.ord, cursor.id] : []),
    );
    for (const row of page) {
      // Plain JSON can rule out misses before parsing. Escaped strings need
      // decoding first. Still yield misses so the time budget covers every row.
      let item: Row | null = null;
      if (row.body.includes("\\") || matches(row.body, terms)) {
        try { item = JSON.parse(row.body); } catch { /* Skip malformed archived messages. */ }
      }
      yield item;
    }
    if (page.length < 128) break;
    cursor = page[page.length - 1];
  }
}

/** Titles across both sources outrank message hits. Scan messages newest first
 * within each conversation, so one busy session cannot consume the result limit. */
export async function search(h: Hub, query: string, limit: number, signal: AbortSignal): Promise<SearchHit[] | null> {
  const local = h.local;
  if (!local) return h.mirror.search(query, limit);
  const terms = searchTerms(query);
  if (!terms.length) return [];
  const end = performance.now() + 45_000;
  let deadline = performance.now() + 4;
  const resume = async () => {
    await new Promise(resolve => setTimeout(resolve, 0));
    deadline = performance.now() + 4;
    return !signal.aborted && performance.now() < end;
  };
  const summaries = new Map<string, Row>();
  for (const source of [archivedSummaries(h), local.summaries()]) {
    for (const [id, summary] of source) {
      summaries.set(id, summary);
      if (performance.now() >= deadline && !await resume()) return null;
    }
  }
  const sorted = [...summaries].sort(([, a], [, b]) => order(b) - order(a));
  const hits: SearchHit[] = [];
  const bodies: [string, Row][] = [];
  for (const [id, s] of sorted) {
    if (performance.now() >= deadline && !await resume()) return null;
    const title = String(s.title || "").trim();
    if (title && matches(title, terms)) {
      hits.push({ id, title, snippet: String(s.preview || ""), ts: Number(s.updated) || 0 });
      if (hits.length >= limit) return hits;
    } else bodies.push([id, s]);
  }
  for (const [id, s] of bodies) {
    if (performance.now() >= deadline && !await resume()) return null;
    const items = local.messages(id) ?? archivedItems(h, id, terms);
    for (const item of items) {
      if (performance.now() >= deadline && !await resume()) return null;
      if (!item) continue;
      const text = messageText(item);
      if (!text || !matches(text, terms)) continue;
      hits.push({ id, title: String(s.title || id), snippet: extractSnippet(text, terms),
        ts: Number(item.ts) || Number(s.updated) || order(s) });
      break;
    }
    if (hits.length >= limit) break;
  }
  return hits;
}
