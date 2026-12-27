import type { Board } from "./board";
import { PAGE, type Row } from "./base";
import { parseCiteItems } from "./format";
import { person } from "../text";

// A send can have several bubbles, no runner step (external MCP), or a delayed
// receipt. Use channel records for both directions, never parse wake markup or
// infer authorship from matching text. Keep citations on the same page as a group.
export function conversationMessages(b: Board, agent: string, head: string, query: string, before = Number.MAX_SAFE_INTEGER): string {
  const groups: { seq: number; text: string }[] = [];
  const needle = query.toLowerCase();
  while (groups.length <= PAGE) {
    const rows = b.all(
      `SELECT p.seq, p.channel, p.n, p.sender, p.text, p.cite, p.cite_ref, p.cite_items
         FROM mentions m JOIN posts p ON p.seq = m.seq
        WHERE m.name = ? AND m.seq < ? AND (p.sender = ? OR p.cite != '')
       UNION ALL
       SELECT seq, channel, n, sender, text, cite, cite_ref, cite_items
         FROM posts WHERE sender = ? AND seq < ? AND title = ''
          AND EXISTS (SELECT 1 FROM mentions WHERE name = ? AND seq = posts.seq)
       ORDER BY 1 DESC LIMIT ?`,
      agent, before, person.id, agent, before, person.id, PAGE + 1,
    );
    for (const p of rows) {
      const messages = p.cite ? parseCiteItems(p).filter(c => c.from === person.id).map(c => {
        // The wake copy can be clipped. Resolve only real user-authored sources.
        const ref = c.ref.toLowerCase();
        const match = /^([a-z0-9-]+)#(\d+)$/.exec(ref);
        const source = match && b.one("SELECT text FROM posts WHERE channel = ? AND n = ? AND sender = ?", match[1], Number(match[2]), person.id);
        return { ref, text: source?.text ?? c.text };
      }) : [{ ref: `${p.channel}#${p.n}`, text: p.text }];
      const role = p.cite ? "user (cited)" : p.sender === person.id ? "user" : "send_message";
      const text = messages.filter(m => m.text.toLowerCase().includes(needle))
        .map(m => `## ${m.ref ? m.ref + " · " : ""}${role}\n\n${m.text}`).join("\n\n");
      if (text) groups.push({ seq: p.seq, text });
      if (groups.length > PAGE) break;
    }
    if (rows.length <= PAGE) break;
    before = rows[rows.length - 1].seq;
  }
  if (!groups.length) return head + " No matching messages.";
  const page = groups.slice(0, PAGE).reverse();
  const older = groups.length > PAGE ? [`Older messages: pass only_messages=true, before_message=${page[0].seq}.`] : [];
  return [head, ...page.map(g => g.text), ...older].join("\n\n");
}

// The slim tool text is name, summary and detail. A shell command can occupy
// both summary fields and the preview. Keep distinct summaries and legacy text.
export function expandedStep(s: Row): string {
  if (!s.tool_io) return s.text;
  const fields = String(s.text).split("\n");
  if (fields[0] === s.tool) fields.shift();
  if (fields.length === 2 && fields[0] === fields[1]) fields.pop();
  const summary = fields.join("\n");
  if (!summary || (s.tool_io + "\n").startsWith(`Input: ${summary}\n`)) return s.tool_io;
  return `${summary}\n\n${s.tool_io}`;
}
