import type { Row } from "../board";
import { extractSnippet, messageText, searchTerms, type SearchHit } from "../mirror";
import type { Hub } from "./hub";

/** Only missing local conversations may fall back to imported history. An empty local
 * transcript is authoritative, even if the archive still has an older copy. */
export function sessionItems(h: Hub, id: string): Row[] {
  return h.local?.items(id) ?? h.mirror.sessionItems(id);
}

export function sessionSummary(h: Hub, id: string): Row | null {
  return h.local?.summary(id) ?? h.mirror.summary(id);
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

/** Read the already loaded engine sessions. Search titles first, then the newest
 * matching message per chat. Keep imported conversations in the same ordering. */
export async function search(h: Hub, query: string, limit: number): Promise<SearchHit[]> {
  const local = h.local;
  if (!local) return h.mirror.search(query, limit);
  const terms = searchTerms(query);
  if (!terms.length) return [];
  const summaries = local.summaries();
  const archived = new Map<string, SearchHit>();
  for (const hit of h.mirror.search(query, limit, new Set(summaries.keys()))) {
    const summary = h.mirror.summary(hit.id);
    if (!summary) continue;
    summaries.set(hit.id, summary);
    archived.set(hit.id, hit);
  }
  const sorted = [...summaries].sort(([, a], [, b]) => order(b) - order(a));
  const hits: SearchHit[] = [];
  const bodies: [string, Row][] = [];
  for (const [id, s] of sorted) {
    const title = String(s.title || "").trim();
    if (title && matches(title, terms)) {
      hits.push({ id, title, snippet: String(s.preview || ""), ts: Number(s.updated) || 0 });
      if (hits.length >= limit) return hits;
    } else bodies.push([id, s]);
  }
  let deadline = performance.now() + 12;
  for (const [id, s] of bodies) {
    if (performance.now() >= deadline) {
      await new Promise(resolve => setTimeout(resolve, 0));
      deadline = performance.now() + 12;
    }
    const prior = archived.get(id);
    if (prior) hits.push(prior);
    else {
      const items = local.items(id) ?? [];
      for (let i = items.length - 1; i >= 0; i--) {
        const text = messageText(items[i]);
        if (!text || !matches(text, terms)) continue;
        hits.push({ id, title: String(s.title || id), snippet: extractSnippet(text, terms),
          ts: Number(items[i].ts) || Number(s.updated) || order(s) });
        break;
      }
    }
    if (hits.length >= limit) break;
  }
  return hits;
}
