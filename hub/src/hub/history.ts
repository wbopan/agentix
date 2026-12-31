import type { Row } from "../board";
import { artifactKeysFor } from "./base";
import type { Hub, Target } from "./hub";

/** An imported machine name must not route a local transcript back to an old copy. */
export function sessionOwner(h: Hub, id: string) {
  return h.local?.hasTranscript(id) ? h.local.machine : h.board.machineOf(id) ?? h.found.get(id) ?? h.archive.owner(id);
}

export function sessionTargets(h: Hub, id: string) {
  const hint = sessionOwner(h, id);
  if (h.local) return { hint, sockets: [h.local] as Target[] };
  const order = [...new Set([hint, ...h.archive.machines(), ...h.runners().map((ws) => h.machine(ws))])];
  const sockets = order.map((name) => h.live(name ?? undefined)).filter((ws): ws is Target => !!ws);
  return { hint, sockets };
}

/** Overview needs tools and artifact references only. Avoid decoding a whole
 * imported transcript twice or keeping all message text in memory. */
export async function sessionItems(h: Hub, id: string): Promise<Row[]> {
  if (!h.local) return h.archive.sessionItems(id);
  const local = h.local.items(id);
  if (local) return local;
  const selected: Row[] = [];
  let deadline = performance.now() + 4;
  for (const item of archivedItems(h, id)) {
    if (item?.kind === "tool" || (item?.kind === "agent" && typeof item.text === "string" && item.text.includes("artifacts/"))) selected.push(item);
    if (performance.now() >= deadline) {
      await new Promise(resolve => setTimeout(resolve, 0));
      deadline = performance.now() + 4;
    }
  }
  return selected.reverse();
}

export function sessionSummary(h: Hub, id: string): Row | null {
  return h.local?.summary(id) ?? h.archive.summary(id);
}

export async function overviewArtifacts(h: Hub, id: string, imported?: Row[]): Promise<Row[]> {
  const files = h.local && (h.local.hasTranscript(id) || !h.archive.owner(id)) ? h.local.artifacts(id) : undefined;
  if (files?.length) {
    return files.map(file => file.approved ? file : {
      ...file, approved: h.artifacts.peekApproval(id, String(file.relPath), Number(file.mtime)).approved,
    });
  }
  return h.artifacts.listArtifacts(id, artifactKeysFor(h, id), imported ?? await sessionItems(h, id), { readOnly: true });
}

export function workspaceOf(h: Hub, agent: Row | null | undefined, id: string) {
  const local = h.local?.summary(id);
  const machine = local ? h.local?.machine : agent?.machine || sessionOwner(h, id);
  const cwd = agent?.cwd || (local ?? h.archive.summary(id))?.cwd;
  return { machine: machine ? String(machine) : null, cwd: cwd ? String(cwd) : null };
}

function* archivedItems(h: Hub, id: string): Generator<Row | null> {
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
      const candidate = row.body.includes('"tool"') || row.body.includes("artifacts/");
      if (candidate || row.body.includes("\\")) {
        try { item = JSON.parse(row.body); } catch { /* Skip malformed archived messages. */ }
      }
      yield item;
    }
    if (page.length < 128) break;
    cursor = page[page.length - 1];
  }
}
