// Text helpers for tool rows (tools.ts): telling whether a model-written summary opens with a verb ("check skills"),
// cutting text at a word, quoting, and reading timers and cron schedules as words. Rows use the plain verb as
// written; nothing is inflected.

/** Characters before a phrase is cut at a word boundary. */
export const MAX = 80;

// Verbs the engines' models open a summary with ("check …", "run …"). A summary whose first word is one of these
// (or re-/auto-/un- one of these, or ends in "-<verb>") shows that word as the row's action; any other summary shows
// as "Run" + the summary.
export const VERBS = new Set(`
    add use adjust align analyze annotate append apply archive ask assemble assess audit backfill backup
    ban be begin benchmark bisect block bootstrap bring build bump buy calculate call cancel capture
    catch change chat check choose clean clear click clone close collect commit compare compile
    complete compute configure confirm connect convert copy correlate count crawl create curl cut
    debug decode delete deploy detect diagnose diff dig disable do download draw drop dump edit
    embed enable enlarge enumerate estimate evaluate examine execute expand export extract
    fast-forward feed fetch fill filter finalize find finish fix flush follow force format generate
    gather get give go grab grade grep handle hash hold identify import index initialize inline
    inspect install investigate join jot keep kill know label launch lay lead leave let list load
    locate log look make map mark measure merge migrate monitor mount move navigate note notify
    observe open overwrite parse patch pause peek pin ping plan plot poll pop post prepare
    prerender preview print probe profile prune pull push put query queue read rebase record recover
    redraw refine refresh regenerate register reload remove rename render reorder repair replace
    reply report reproduce request reset resize resolve restart restore resume retry return review
    revert rip run sample save scaffold scan schedule score scroll search see seek select send serve
    set ship show shut simplify simulate skim skip sleep smoke-test snapshot sort spin split spot
    squash stage start stash stat stop stream strip submit sum summarize swap switch sync tag tail
    take tell terminate test think touch trace track train transcribe transfer trigger trim
    truncate try tune type uncomment understand uninstall unlock unpack unzip update upgrade upload
    validate verify view visit wait wake walk watch wrap write zip
`.split(/\s+/).filter(Boolean));

const stripPunct = (w: string) => w.replace(/[,;:.]+$/, "");

export function isVerb(word: string): boolean {
  const low = stripPunct(word.toLowerCase());
  if (VERBS.has(low)) return true;
  for (const pre of ["re-", "re", "auto-", "un", "full-", "pre-"]) {
    if (low.startsWith(pre) && VERBS.has(low.slice(pre.length))) return true;
  }
  const dash = low.lastIndexOf("-");
  return dash > 0 && VERBS.has(low.slice(dash + 1));
}

/** The plain verb behind a summary's first word ("Listing" -> "List", "Checked" -> "Check"), or null. */
export function base(word: string): string | null {
  const w = stripPunct(word);
  const low = w.toLowerCase();
  if (isVerb(low)) return w;
  const cands: string[] = [];
  const rules: [string, string[]][] = [["ing", ["", "e"]], ["ied", ["y"]], ["ies", ["y"]], ["ed", ["", "e"]], ["es", [""]], ["s", [""]]];
  for (const [suf, adds] of rules) {
    if (low.endsWith(suf) && low.length > suf.length + 1) {
      const stem = low.slice(0, -suf.length);
      for (const a of adds) cands.push(stem + a);
      if ((suf === "ing" || suf === "ed") && stem.length > 2 && stem.at(-1) === stem.at(-2)) cands.push(stem.slice(0, -1));
    }
  }
  for (const c of cands) if (isVerb(c)) return w.slice(0, 1) + c.slice(1);
  return null;
}

/** Code-point length and slicing, so a cut never splits a surrogate pair. */
const chars = (s: string) => Array.from(s);

/** Collapse whitespace runs to single spaces and trim. */
export const squash = (text: unknown) => String(text ?? "").split(/\s+/).filter(Boolean).join(" ");

/** Cut at a word boundary, closing an open quote. */
export function clip(text: unknown, n = MAX): string {
  const t = squash(text);
  const cs = chars(t);
  if (cs.length <= n) return t;
  const head = cs.slice(0, n).join("");
  let cut = head.includes(" ") ? head.slice(0, head.lastIndexOf(" ")) : head;
  // Text without spaces (Chinese) cuts anywhere, not at a space far back.
  if (chars(cut).length < n * 0.7) cut = head;
  cut = cut.replace(/[,;:\-/ ]+$/, "");
  if ((cut.match(/"/g)?.length ?? 0) % 2) return cut + '…"';
  return cut + "…";
}

/** Free text in double quotes; text that already carries its own quotes stays as written. */
export function quote(text: unknown, n = 50): string {
  const t = String(text ?? "").trim();
  return t.includes('"') ? clip(t, n) : `"${clip(t, n)}"`;
}

export function num(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? Math.trunc(v) : null;
  if (typeof v === "boolean") return v ? 1 : 0;
  if (typeof v === "string" && /^\s*[+-]?\d+\s*$/.test(v)) return parseInt(v, 10);
  return null;
}

const plural = (n: number, unit: string) => `${n} ${unit}${n === 1 ? "" : "s"}`;

export function span(seconds: unknown): string {
  const s = num(seconds) ?? 0;
  if (s >= 3600 && s % 3600 === 0) return plural(s / 3600, "hour");
  const m = s >= 60 ? Math.max(1, Math.round(s / 60)) : 0;
  return m ? plural(m, "minute") : plural(s, "second");
}

export function cronWords(expr: unknown): string {
  const f = String(expr ?? "").split(/\s+/).filter(Boolean);
  if (f.length !== 5) return `on schedule "${expr}"`;
  const [mi, h, dom, mon, dow] = f;
  const restAll = dom === "*" && mon === "*" && dow === "*";
  const digits = (s: string) => /^\d+$/.test(s);
  let m = /^\*\/(\d+)$/.exec(mi);
  if (m && h === "*" && restAll) return +m[1] === 1 ? "every minute" : `every ${+m[1]} minutes`;
  if (mi === "*" && h === "*" && restAll) return "every minute";
  m = /^\*\/(\d+)$/.exec(h);
  if (digits(mi) && m && restAll) return +m[1] === 1 ? "every hour" : `every ${+m[1]} hours`;
  if (digits(mi) && h === "*" && restAll) return "every hour";
  if (digits(mi) && digits(h) && restAll) return `daily at ${String(+h).padStart(2, "0")}:${String(+mi).padStart(2, "0")}`;
  return `on schedule "${expr}"`;
}

/** The [label] a scheduled prompt opens with, if any. */
export function tag(prompt: unknown): string {
  const m = /^\s*\[([^\]\n]{1,40})\]/.exec(String(prompt ?? ""));
  return m ? m[1].trim() : "";
}
