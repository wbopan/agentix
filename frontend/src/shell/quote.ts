// Pure helpers for the composer's single embedded reply quote, mirroring `app/Swarm/ComposerQuote.swift`:
// normalization, single-line preview formatting, Markdown `> ` serialization, and draft round-tripping.

export const MAX_QUOTE_LENGTH = 4000;

/** Trims blank leading/trailing lines and caps length at `MAX_QUOTE_LENGTH` characters. */
export function normalizeQuote(raw: string, preserveWhitespace = false): string | null {
  const lines = String(raw || "").replace(/\r\n?/g, "\n").split("\n");
  while (lines.length && !lines[0].trim()) lines.shift();
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  let joined = lines.join("\n");
  if (!preserveWhitespace) joined = joined.trim();
  if (joined.length > MAX_QUOTE_LENGTH) joined = joined.slice(0, MAX_QUOTE_LENGTH);
  return joined || null;
}

/** Single-line preview shown inside the embedded composer pill. */
export function previewQuote(raw: string): string {
  const normalized = normalizeQuote(raw);
  return normalized ? normalized.replace(/\s+/g, " ").trim() : "";
}

/** Formats a quote as Markdown blockquote lines (`> ` per line, `>` for blank interior lines). */
export function quoteLines(raw: string): string {
  const normalized = normalizeQuote(raw, true);
  if (!normalized) return "";
  return normalized
    .split("\n")
    .map((line) => (line ? `> ${line}` : ">"))
    .join("\n");
}

/** Combines an optional pending quote with the reply body into the outgoing Markdown string. */
export function composeQuoted(quote: string | null | undefined, body: string): string {
  if (!quote) return body;
  const quoted = quoteLines(quote);
  if (!quoted) return body;
  return body ? `${quoted}\n\n${body}` : quoted;
}

/** Restores a single leading `> ` quote run from a persisted draft back into `{ quote, body }`. */
export function splitQuotedDraft(raw: string): { quote: string | null; body: string } {
  const text = String(raw || "").replace(/\r\n?/g, "\n");
  const lines = text.split("\n");
  if (!lines.length || (!lines[0].startsWith("> ") && lines[0] !== ">")) {
    return { quote: null, body: raw };
  }
  let i = 0;
  const qLines: string[] = [];
  while (i < lines.length) {
    const line = lines[i];
    if (line.startsWith("> ")) qLines.push(line.slice(2));
    else if (line === ">") qLines.push("");
    else break;
    i += 1;
  }
  while (i < lines.length && !lines[i].trim()) i += 1;
  const quote = normalizeQuote(qLines.join("\n"), true);
  if (!quote) return { quote: null, body: raw };
  return { quote, body: lines.slice(i).join("\n") };
}
