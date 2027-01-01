// How posts, subscriptions and agents read in tool results and wake-ups.

import type { Board } from "./board";
import type { WakeLabel } from "./triggers";
import { ablation } from "../ablation";
import { person, stamp } from "../text";
import { type CitedItem, type Row } from "./base";

export function formatSub(s: Row): string {
  const parts = [s.sender ? `from ${s.sender}` : "", s.once ? "once" : ""].filter(Boolean);
  const channel = s.channel === "*" ? "every channel" : String(s.channel);
  return parts.length ? `${channel} (${parts.join(", ")})` : channel;
}

function wakeTime({ at, title }: WakeLabel): string {
  return `${stamp(at * 1000)} UTC+8${title ? ` (${title})` : ""}`;
}

/** An agent as tools show it: a list item of two lines. */
export function record(b: Board, a: Row, me?: Row): string {
  const last = a.last_post && b.one("SELECT channel, n FROM posts WHERE seq = ?", a.last_post);
  const where = [
    `${a.machine}:${a.cwd}`, `${a.engine}/${a.model}`,
    last ? `last post ${b.cite(last, "")}` : "",
    a.session_id ? `conversation ${a.session_id}` : "",
  ].filter(Boolean).join(", ");
  return `${line(b, a, me)}\n  ${where}`;
}

/** The first line of a record. */
export function line(b: Board, a: Row, me?: Row): string {
  const label = [a.display_name && a.display_name !== a.name ? a.display_name : "", me?.name === a.name ? "you" : ""].filter(Boolean).join(", ");
  const wake = "wake" in a ? a.wake : b.upcomingWakes().get(a.name);
  const last = (a.last_step_at !== undefined
    ? (a.last_step_at as number | null)
    : (b.one("SELECT ts FROM steps WHERE agent = ? ORDER BY step DESC LIMIT 1", a.name)?.ts as number | null));
  const quiet = !a.working && last ? Math.floor((b.now() - last) / 60_000) : 0;
  const subs = b.subsOf(a.name);
  const subText = !subs.length ? ""
    : subs.length <= 3 ? `subscribed to ${subs.map((s) => formatSub(s)).join(", ")}`
    : `subscribed to ${subs.slice(0, 2).map((s) => formatSub(s)).join(", ")} and ${subs.length - 2} more`;
  const pinText = a.pin === "toplevel"
    ? (a.pin_folded ? "pinned (toplevel, folded)" : "pinned (toplevel)")
    : a.pin && a.pin !== "none"
      ? `pinned under ${a.pin}`
      : "";
  const state = [
    a.status ?? (a.archived_at ? "archived" : b.state(a)),
    a.status === "failed" && a.last_error ? `last_error: ${String(a.last_error).replace(/\s+/g, " ").slice(0, 180)}` : "",
    a.open_decisions?.length ? `open_decision: ${a.open_decisions.join(", ")}` : "",
    pinText,
    subText,
    b.one("SELECT 1 FROM ci_watches WHERE agent=? AND expires>? LIMIT 1", a.name, b.now()) ? "watching CI" : "",
    quiet >= 30 ? `quiet for ${quiet >= 120 ? `${Math.floor(quiet / 60)} h` : `${quiet} min`}` : "",
    wake && wake.kind !== "self" ? `${wake.kind === "routine" ? "routine" : "wakes"} at ${wakeTime(wake)}` : "",
    wake?.selfPost ? `wakes itself at ${wakeTime(wake.selfPost)}` : "",
  ].filter(Boolean).join(", ");
  return `- @${a.name}${label ? ` (${label})` : ""}: ${state}.${a.brief_title ? ` ${a.brief_title}` : ""}`;
}

/** Extracts the ordered list of cited items from a post row (`cite_items` JSON when present, else legacy `cite`). */
export function parseCiteItems(p: Row): CitedItem[] {
  const rawItems = String(p.cite_items ?? "").trim();
  if (rawItems) {
    try {
      const parsed = JSON.parse(rawItems);
      if (Array.isArray(parsed)) {
        const valid: CitedItem[] = [];
        for (const it of parsed) {
          if (!it || typeof it !== "object") continue;
          const item = it as Record<string, unknown>;
          const from = String(item.from ?? "").trim();
          const ref = String(item.ref ?? "").trim();
          const text = String(item.text ?? "").replace(/\r\n?/g, "\n").trim();
          if (from && text) valid.push({ from, ref, text });
        }
        if (valid.length) return valid;
      }
    } catch { /* fall back to legacy cite column */ }
  }
  const rawCite = String(p.cite ?? "").replace(/\r\n?/g, "\n").trim();
  if (!rawCite) return [];
  return [{ from: person.id, ref: String(p.cite_ref ?? "").trim(), text: rawCite }];
}

/** Formats a single post as a reader in `home` sees it; `maxChars` trims long bodies for channel listings.
 *  When `asCited` is false (e.g. a subscribed overhear not addressed to the recipient), any `cite` is rendered
 *  as a plain blockquote in the body instead of a `<cited from="<user>">` header so bystanders neither get
 *  user-bubble rendering nor lose visibility of the quoted text. */
export function formatPost(b: Board, p: Row, home: string, maxChars?: number, asCited = true): string {
  const to = b.all("SELECT name FROM mentions WHERE seq = ? ORDER BY name", p.seq).map((m) => m.name);
  const ref = p.channel === home ? `#${p.n}` : `${p.channel}#${p.n}`;
  const citeItems = parseCiteItems(p);
  const escapeCited = (from: string, raw: string) =>
    from === person.id || ablation.has("noescape")
      ? raw
      : raw.replace(/<(\/?cited)(?=[\s>])/gi, "&lt;$1");
  let citeBlock = "";
  let bodyPrefix = "";
  if (citeItems.length) {
    if (asCited) {
      citeBlock = citeItems.map((item) => {
        const safe = escapeCited(item.from, item.text);
        const shown = maxChars !== undefined && safe.length > maxChars
          ? `${safe.slice(0, maxChars)}\n… (truncated, ${safe.length} chars in full; call read(seqs=["${p.channel}#${p.n}"]) for full text)`
          : safe;
        const lines = shown.split("\n").length;
        const refAttr = item.ref ? ` ref="${item.ref}"` : "";
        return `\n<cited from="${item.from}"${refAttr} lines="${lines}">\n${shown}\n</cited>`;
      }).join("");
    } else {
      bodyPrefix = citeItems.map((item) => {
        const safe = escapeCited(item.from, item.text);
        const shown = maxChars !== undefined && safe.length > maxChars
          ? `${safe.slice(0, maxChars)}\n… (truncated, ${safe.length} chars in full; call read(seqs=["${p.channel}#${p.n}"]) for full text)`
          : safe;
        const who = item.from === person.id ? person.name : `@${item.from}`;
        const refLabel = item.ref ? ` (${item.ref})` : "";
        const quoted = shown.split("\n").map((line) => (line ? `> ${line}` : ">")).join("\n");
        return `> [Cited ${who}${refLabel}]\n${quoted}`;
      }).join("\n\n");
    }
  }
  const rawBody = String(p.text ?? "");
  const safeBody = escapeCited(String(p.sender ?? ""), rawBody);
  const textBody = maxChars !== undefined && safeBody.length > maxChars
    ? `${safeBody.slice(0, maxChars)}\n… (truncated, ${safeBody.length} chars in full; call read(seqs=["${p.channel}#${p.n}"]) for full text)`
    : safeBody;
  const open = p.open_decision ? "Open decision: " + p.open_decision : "";
  const activity = p.user_chat_at ? `${person.name} last messaged @${p.sender} at ${stamp(p.user_chat_at)} (UTC+8).` : "";
  const text = [bodyPrefix, textBody, open, activity].filter(Boolean).join("\n\n");
  return `## ${ref}${p.title ? ` ${p.title}` : ""}\nFrom ${p.sender}${to.length ? ` to ${to.join(", ")}` : ""}, ${stamp(p.ts)}${citeBlock}${text ? `\n\n${text}` : ""}`;
}

/** Posts as a reader in `home` sees them, oldest first. */
export function posts(b: Board, rows: Row[], home: string, maxChars?: number): string {
  return rows.map((p) => formatPost(b, p, home, maxChars)).join("\n\n");
}
