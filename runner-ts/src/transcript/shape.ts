// How a transcript is shaped for the app, whatever the engine: questions, silent turns, folded commentary,
// paging, and the mid-stream HTTP 400 self-heal (runner.py's turn-analysis helpers).

import * as messaging from "./messaging";
import { RUNNER_NOTE } from "./board";
import { pyLen, pySlice } from "./text";

export type Item = Record<string, any>;
/** One engine step: its kind, status and size, and the transcript items it renders as. */
export interface Step { kind: number; status: number; size: number; items: Item[] }
export type Steps = Map<number, Step>;

export const sortedIdx = (steps: Steps) => [...steps.keys()].sort((a, b) => a - b);

const words = (s: unknown) => String(s ?? "").split(/\s+/).filter(Boolean).join(" ");

// agy's CortexStepStatus: 1 pending, 2 running, 8 generating, 9 waiting, 11 queued are still going; 3 done,
// 4 invalid, 5 cleared, 6 canceled, 7 error, 12 interrupted are over. agy marks a long conversation's old prefix
// CLEARED (5) once it falls out of the context: those steps are finished.
export const DONE = new Set([3, 4, 5, 6, 7, 12]);
export const STEP_TYPE_CHECKPOINT = 23; // written by /compact with <summary>
export const STEP_STATUS_DONE = 3;
export const STEP_STATUS_CLEARED = 5;

// --- questions (elicitations) ---------------------------------------------------------------------------

export function textOf(content: unknown): string {
  if (Array.isArray(content)) return content.map(textOf).join("");
  if (content && typeof content === "object") return String((content as Item).text || "");
  return "";
}

const RECOMMENDED = /^\s*\(recommended\)\s*/i;

export function choicesOf(schema: Item): Item[] {
  let out: [string, string][] = [];
  for (const o of schema.oneOf || schema.anyOf || []) {
    if (o && typeof o === "object" && !Array.isArray(o) && "const" in o) out.push([String(o.const), String(o.title || o.const)]);
  }
  if (!out.length) out = (schema.enum || []).map((v: unknown) => [String(v), String(v)] as [string, string]);
  return out.map(([id, name]) => ({ id, name: name.replace(RECOMMENDED, ""), ...(RECOMMENDED.test(name) ? { recommended: true } : {}) }));
}

/** An elicitation's JSON schema as the app's questions, in order.
 *
 *  agy's ask_question sends q<n> (oneOf: one answer, array of anyOf: several) and q<n>_other (optional free text);
 *  Claude Code's AskUserQuestion (through claude-agent-acp) the same shape as question_<n> and question_<n>_custom,
 *  with the short header as title and the question as description; other schemas get one question per field. */
export function formQuestions(schema: Item): Item[] {
  const props: Item = schema.properties || {};
  const out: Item[] = [];
  for (const [key, prop] of Object.entries(props)) {
    if (!prop || typeof prop !== "object" || Array.isArray(prop)) continue;
    if ((key.endsWith("_other") && key.slice(0, -6) in props) || (key.endsWith("_custom") && key.slice(0, -7) in props)) continue;
    const multi = prop.type === "array";
    const options = choicesOf(multi ? prop.items || {} : prop);
    const other = ["_other", "_custom"].map((x) => key + x).find((k) => k in props) ?? null;
    const title = key.startsWith("question_") ? prop.description || prop.title : prop.title || prop.description;
    out.push({ key, title: title || key, multi, options, other });
  }
  return out;
}

/** Whether a pending question is Claude Code's refusal-fallback consent form. */
export function isRefusalFallbackQuestion(question: Item | null | undefined): boolean {
  const qs: Item[] = question?.questions || [];
  if (qs.length !== 1 || qs[0]!.key !== "choice" || qs[0]!.other) return false;
  const ids = new Set((qs[0]!.options || []).map((o: Item) => o.id));
  return ids.has("retry_fallback") && ids.has("cancelled");
}

/** An `answers` object when a typed chat message can answer this form, or null to send it normally. */
export function questionTextAnswer(question: Item | null | undefined, text: string): Item | null {
  const qs: Item[] = question?.questions || [];
  if (!qs.length) return null;
  const first = qs[0]!;
  if (first.other) return { [first.other]: text };
  const options: Item[] = first.options || [];
  if (!options.length) return { [first.key]: text };
  const needle = text.trim().toLowerCase();
  if (needle) {
    for (const opt of options) {
      const oid = String(opt.id || "");
      const name = String(opt.name || "");
      if (needle === oid.trim().toLowerCase() || needle === name.trim().toLowerCase())
        return { [first.key]: first.multi ? [oid] : oid };
    }
  }
  return null;
}

/** A model id or display name as a canonical model id when known. */
export function resolveModelId(raw: unknown, models: Item[]): string | null {
  if (typeof raw !== "string") return null;
  const val = raw.trim();
  if (!val) return null;
  const low = val.toLowerCase();
  for (const m of models) {
    const mid = String(m.id || "").trim();
    if (mid && mid.toLowerCase() === low) return mid;
  }
  for (const m of models) {
    const mid = String(m.id || "").trim();
    const name = String(m.name || "").trim();
    if (mid && name && name.toLowerCase() === low) return mid;
  }
  return val;
}

// --- NO_REPLY --------------------------------------------------------------------------------------------

const NO_REPLY_LINE = /^[ \t]*[*_`]*NO_REPLY(?:[*_`]*[ \t.。!！]*$|(?=[A-Z]))/;
const NO_REPLY_TAIL_PREFIX = /^[ \t]*[*_`]*([A-Z_]+)$/;
const FENCE = /^[ \t]*(`{3,}|~{3,})/;

/** A turn ending that starts with NO_REPLY (allowing leading whitespace, backticks or emphasis). */
export const isNoReply = (text: unknown): boolean =>
  typeof text === "string" && text.replace(/^[ \t\r\n`*_]+/, "").startsWith("NO_REPLY");

/** Python's splitlines() for the line terminators assistant text carries. */
const splitLines = (text: string) => {
  const lines = text.split(/\r\n|[\n\r\v\f\x1c\x1d\x1e\x85\u2028\u2029]/);
  if (lines.length && lines[lines.length - 1] === "") lines.pop();
  return lines;
};

/** Strip stray standalone NO_REPLY lines from assistant text (outside fenced code blocks). A pure or prefix
 *  NO_REPLY message is kept so silent-turn detection suppresses push, unread and sort, and the app folds it. */
export function stripNoReplyLines(text: unknown, live = false): string {
  if (typeof text !== "string" || !text) return "";
  if (isNoReply(text)) return text.trim();
  if (!text.includes("NO_REPLY") && !live) return text.trim();
  const lines = splitLines(text);
  const out: string[] = [];
  let fence: string | null = null;
  let removed = false;
  lines.forEach((line, i) => {
    const fm = FENCE.exec(line);
    if (fm) {
      const mark = fm[1]!;
      if (fence === null) fence = mark[0]!.repeat(mark.length);
      else {
        const t = line.trimStart();
        if (t.startsWith(fence) && t.slice(fence.length).trim() === "") fence = null;
      }
      out.push(line);
      return;
    }
    if (fence === null) {
      if (NO_REPLY_LINE.test(line)) { removed = true; return; }
      if (live && i === lines.length - 1) {
        const pm = NO_REPLY_TAIL_PREFIX.exec(line);
        if (pm && "NO_REPLY".startsWith(pm[1]!)) { removed = true; return; }
      }
    }
    out.push(line);
  });
  if (!removed) return text.trim();
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

// --- paging ----------------------------------------------------------------------------------------------

export const PAGE_RAW_MIN = 800;
export const PAGE_RAW_MAX = 1600;

/** Whether an item renders as a visible block in the chat transcript (as the app's buildBlocks). */
export function isVisiblePageItem(item: Item): boolean {
  const kind = item.kind;
  if (kind === "user") return true;
  if (kind === "agent") return typeof item.text === "string" && !!item.text.trim() && !isNoReply(item.text);
  if (kind === "inbox") return typeof item.cite === "string" && !!item.cite.trim();
  if (kind === "error" || kind === "question" || kind === "event") return true;
  if (kind === "tool") {
    const tool = item.tool;
    if (!tool || typeof tool !== "object") return false;
    if ((tool.name === "ask_question" || tool.name === "user_message") && tool.status === "done") return true;
    const art = tool.artifact;
    if (art && typeof art === "object" && art.userFacing !== false && (art.relPath || art.name)
        && tool.status !== "failed" && tool.status !== "canceled") return true;
  }
  return false;
}

export const isPageTurnOpener = (item: Item) => ["user", "inbox", "wake", "turn-break"].includes(item.kind);
const isInternalInbox = (item: Item) => item.kind === "inbox" && !(typeof item.cite === "string" && item.cite.trim());

/** The tail page of `window` by visible transcript units rather than raw folded steps.
 *  - `limit` null: the entire window, nothing older.
 *  - `limit <= 0`: nothing.
 *  - `limit == 1`: a one-item tail probe.
 *  - `limit > 1`: walk back until `limit` visible items (or `rawCap` raw items), then align the cut back to the
 *    owning turn opener within `rawCap` without crossing earlier visible items, so a turn stays intact. */
export function selectPageItems(window: Item[], limit: number | null): [Item[], boolean] {
  if (limit === null) return [window, false];
  if (limit <= 0 || !window.length) return [[], false];
  if (limit === 1) return [window.slice(-1), window.length > 1];
  const rawCap = Math.max(limit, Math.min(Math.max(limit * 10, PAGE_RAW_MIN), PAGE_RAW_MAX));
  const n = window.length;
  let visible = 0;
  let start = n;
  for (let i = n - 1; i >= 0; i--) {
    start = i;
    if (isVisiblePageItem(window[i]!)) visible++;
    if (visible >= limit || n - start >= rawCap) break;
  }
  if (start > 0 && n - start < rawCap) {
    if (isInternalInbox(window[start]!)) {
      while (start > 0 && n - start < rawCap && isInternalInbox(window[start - 1]!)) start--;
    } else if (!isPageTurnOpener(window[start]!)) {
      let j = start - 1;
      while (j >= 0 && n - j <= rawCap) {
        const it = window[j]!;
        if (isPageTurnOpener(it)) {
          start = j;
          if (isInternalInbox(it)) {
            while (start > 0 && n - start < rawCap && isInternalInbox(window[start - 1]!)) start--;
          }
          break;
        }
        if (isVisiblePageItem(it)) break;
        start = j;
        j--;
      }
    }
  }
  return [window.slice(start), start > 0];
}

// --- folded commentary -----------------------------------------------------------------------------------

const NET_NOTICE = /^\s*(?:⚠️?\s*)?There was a network issue connecting to the server/u;
const isNetNotice = (text: unknown) => typeof text === "string" && NET_NOTICE.test(text);
const isReplyGateBounce = (item: Item) =>
  item.kind === "inbox" && typeof item.text === "string" && item.text.trimStart().startsWith("[System check]");

/** Where explicit messaging starts in `items`, or null for a legacy session.
 *  - `explicitOrigin` (created while explicit messaging was on): 0, so turn 1's plain-text scratchpad never
 *    resurfaces.
 *  - Otherwise a Reply Gate "[System check]" inbox proves explicit messaging was active on the turn before it,
 *    and the first explicit messaging tool (including failed or running calls) marks its own turn opener as the
 *    cutover, so legacy replies before a mid-session switch stay visible.
 *  - Neither yet: 0 when the session is explicit, else null. */
export function explicitCutoffIndex(items: Item[], sessionExplicit = false, explicitOrigin = false): number | null {
  if (explicitOrigin) return 0;
  let prevTurnStart = 0;
  let turnStart = 0;
  let seenOpener = false;
  for (let idx = 0; idx < items.length; idx++) {
    const it = items[idx]!;
    if (isPageTurnOpener(it) || it.kind === "note") {
      if (seenOpener) prevTurnStart = turnStart;
      turnStart = idx;
      seenOpener = true;
      if (isReplyGateBounce(it)) return prevTurnStart;
      continue;
    }
    if (messaging.isExplicitMessagingItem(it, true)) return turnStart;
  }
  return sessionExplicit ? 0 : null;
}

/** Ids of agent items folded as commentary, classified over the full transcript before paging. Every block of
 *  a multi-part answer is kept. Legacy records need a tool followed by another answer (an idle worker can post
 *  or park after its final answer; a note can be a hidden wake). From the first explicit-messaging turn on,
 *  every plain-text agent item except canned network notices is private scratchpad and folded. */
export function commentaryIds(
  items: Item[],
  { active = false, inFlight = false, explicit = false, explicitOrigin = false } = {},
): Set<string> {
  const folded = new Set<string>();
  const cutoff = explicitCutoffIndex(items, explicit, explicitOrigin);
  let legacyItems = items;
  let legacyActive = active;
  let legacyInFlight = inFlight;
  if (cutoff !== null) {
    legacyItems = items.slice(0, cutoff);
    for (const it of items.slice(cutoff)) if (it.kind === "agent" && !isNetNotice(it.text)) folded.add(it.id);
    legacyActive = legacyInFlight = false;
  }
  let beforeTool = false;
  let laterAnswer = false;
  for (let i = legacyItems.length - 1; i >= 0; i--) {
    const it = legacyItems[i]!;
    const kind = it.kind;
    if (kind === "agent") {
      const phase = it.phase;
      if (phase !== "final_answer" && !isNoReply(it.text) && (phase === "commentary" || beforeTool || legacyActive)) folded.add(it.id);
      laterAnswer = true;
    } else if (kind === "tool") {
      // Starting a stream must not retract an earlier settled answer across a tool boundary. Only a running
      // prompt or a later committed response can tie that tool to the same generation.
      beforeTool = laterAnswer || legacyInFlight;
      legacyActive = false;
    } else if (isPageTurnOpener(it) || kind === "note") {
      legacyActive = beforeTool = laterAnswer = legacyInFlight = false;
    }
  }
  return folded;
}

/** Drop standalone NO_REPLY agent items before a later agent item in the same turn, keeping a turn's final
 *  NO_REPLY so silent-turn suppression and the app's folding still work. */
export function dropMidTurnNoReply(items: Item[]): Item[] {
  if (!items.some((it) => it.kind === "agent" && isNoReply(it.text))) return items;
  const out: Item[] = [];
  let turn: Item[] = [];
  const flush = () => {
    if (!turn.length) return;
    let last = -1;
    for (let i = turn.length - 1; i >= 0; i--) if (turn[i]!.kind === "agent") { last = i; break; }
    turn.forEach((it, i) => {
      if (i !== last && it.kind === "agent" && isNoReply(it.text)) return;
      out.push(it);
    });
    turn = [];
  };
  for (const it of items) {
    if (["user", "inbox", "wake"].includes(it.kind)) flush();
    turn.push(it);
  }
  flush();
  return out;
}

// --- mid-stream HTTP 400 / transient 404 self-heal --------------------------------------------------------

// Upstream 400 / InvalidArgument error signatures across Antigravity (Cloud Code) and Claude Code.
const HTTP_400 =
  /\b(?:INVALID_ARGUMENT|InvalidArgument|invalid_request_error)\b|\bHTTP\s*400\b|\bcode\s*400\b|\bAPI\s+Error:\s*400\b|\bstatus(?:\s*code)?\s*[:=]?\s*400\b/i;
// Input-side, structural or persistent 400 reasons that never trigger the generation-side auto-heal.
const NON_RECOVERABLE_400 = new RegExp(
  [
    String.raw`context[_\s-]*length|maximum\s+context|prompt\s+is\s+too\s+long`,
    String.raw`too\s+many\s+tokens|token\s+(?:count|limit)\s+exceed|exceeds?\s+the\s+maximum\s+(?:number\s+of\s+)?tokens?`,
    String.raw`input\s+token|max_tokens|thinking[_\s-]*budget|payload\s+too\s+large|request\s+payload\s+size`,
    String.raw`image|mime[\s_-]*type|media[\s_-]*type|base64|attachment|\bpdf\b|\baudio\b|\bvideo\b`,
    String.raw`function_declarations|missing\s+field|invalid\s+schema|json\s+schema`,
    String.raw`tool_use_id|tool_result|without\s+tool_result|unexpected\s+tool_use`,
    String.raw`messages\.\d+|contents\[\d+\]|thinking\s+block|invalid\s+signature|redacted_thinking`,
    String.raw`cannot\s+be\s+empty|must\s+be\s+followed\s+by`,
    String.raw`api[_\s-]*key|unauthoriz|authentication|permission|forbidden|billing|credit\s+balance`,
    String.raw`invalid\s+model|model\s+not\s+found|unsupported\s+model`,
    String.raw`safety|content\s+filter|usage\s+policy|refusal|quota|resource_exhausted|\b429\b`,
  ].join("|"),
  "i",
);
const ERROR_ECHO_PREFIX = /^(?:(?:internal|api|transport|agent\s+executor)\s+)?error\b|^request\s+failed\b/i;
// Cloud Code (Antigravity) now and then fails one model call with "NOT_FOUND (code 404): Requested entity was
// not found." The conversation is intact and the next call succeeds, so the turn is retried once.
const TRANSIENT_404 = /Requested entity was not found/i;

export const MIDSTREAM_400_RETRY_DELAY_MS = 500;
export const MIDSTREAM_400_HEAL_MARKER = "The previous streamed response was interrupted mid-turn by HTTP 400";
export const MIDSTREAM_400_HEAL_TEXT =
  RUNNER_NOTE +
  MIDSTREAM_400_HEAL_MARKER +
  " (InvalidArgument). This usually happens when too many concurrent tool calls are issued in one turn, or a single tool argument payload is too large" +
  " (such as embedding long prose or deeply nested JSON).\n\n" +
  "Please adjust this step and continue the original task (do not repeat steps that already succeeded):\n" +
  "1. Split concurrent tool calls into smaller sequential steps (one or a few lightweight calls at a time);\n" +
  "2. If an argument carries long text or complex data, write it to a file first and reference it concisely;\n" +
  "3. Keep the original goal and continue.";
export const TRANSIENT_404_HEAL_MARKER = "The previous model request returned a transient HTTP 404";
export const TRANSIENT_404_HEAL_TEXT =
  RUNNER_NOTE +
  TRANSIENT_404_HEAL_MARKER +
  " (NOT_FOUND). This is a temporary upstream model error and the session is intact. " +
  "Please continue the original task without repeating steps that already succeeded.";
export const CODEX_401_HEAL_TEXT =
  RUNNER_NOTE +
  "The previous request hit HTTP 401 due to an expired ChatGPT session or plan change; the runner refreshed credentials and restarted the Codex host. " +
  "Please respond to and complete the previous user message.";

/** Whether a step's items are the runner's own mid-stream recovery prompt. */
export const isMidstreamHealItems = (items: Item[] | null | undefined) =>
  (items || []).some(
    (it) =>
      it && typeof it === "object" &&
      (it.sender === "agentix" || String(it.text || "").startsWith(RUNNER_NOTE)) &&
      [MIDSTREAM_400_HEAL_MARKER, TRANSIENT_404_HEAL_MARKER].some((m) => String(it.text || "").includes(m)),
  );

/** Error steps (kind 17) the run got past. agy writes one for every failed model call and then retries, several
 *  in a row when the upstream keeps failing. Only an error the run stopped on is worth showing: any model response
 *  (kind 15, a silent NO_REPLY one too) later in the same turn means it did not. A turn starts with new input (14
 *  or 101); the runner's own recovery prompt continues the turn so a successful retry hides the transient 400. */
export function retriedErrors(steps: Steps): Set<number> {
  const retried = new Set<number>();
  let pending: number[] = [];
  for (const idx of sortedIdx(steps)) {
    const { kind, items } = steps.get(idx)!;
    if (kind === 17) pending.push(idx);
    else if (kind === 15) { for (const p of pending) retried.add(p); pending = []; }
    else if (kind === 14) { if (!isMidstreamHealItems(items)) pending = []; }
    else if (kind === 101) pending = [];
  }
  return retried;
}

/** Per-prompt stream progress, with a per-model-call wave that resets whenever a tool call finishes so an
 *  input-side 400 caused by a tool's output is never mistaken for mid-stream generation progress. */
export interface StreamState {
  start: number;
  first: number | null;
  text: number | null;
  last: number | null;
  gap: number;
  updates: number;
  waveStart: number;
  waveThoughtChars: number;
  waveTextChars: number;
  waveTextCount: number;
  waveTextHead: string;
  waveToolStarted: number;
}

export const newStreamState = (t0: number): StreamState => ({
  start: t0, first: null, text: null, last: null, gap: 0, updates: 0,
  waveStart: t0, waveThoughtChars: 0, waveTextChars: 0, waveTextCount: 0, waveTextHead: "", waveToolStarted: 0,
});

export function resetStreamWave(st: StreamState, t: number): void {
  Object.assign(st, { waveStart: t, waveThoughtChars: 0, waveTextChars: 0, waveTextCount: 0, waveTextHead: "", waveToolStarted: 0 });
}

export function recordStreamUpdate(st: StreamState, kind: string, update: Item | null, t: number, text = ""): void {
  if (kind === "agent_thought_chunk") {
    const s = (text || "").trim();
    if (s) st.waveThoughtChars += pyLen(s);
  } else if (kind === "agent_message_chunk") {
    const s = (text || "").trim();
    if (s) {
      st.waveTextChars += pyLen(s);
      st.waveTextCount += 1;
      const head = st.waveTextHead;
      if (pyLen(head) < 512) st.waveTextHead = pySlice(head + (head ? " " : "") + s, 0, 512);
    }
  } else if (kind === "tool_call" || kind === "tool_call_update") {
    const status = String(update?.status || "").toLowerCase();
    if (["completed", "failed", "cancelled"].includes(status)) resetStreamWave(st, t);
    else if (kind === "tool_call") st.waveToolStarted += 1;
  }
}

/** Whether streamed assistant text is just the engine echoing the API error itself. */
function isErrorEchoText(sample: string, error: string): boolean {
  const s = words(sample);
  const e = words(error);
  if (!s) return true;
  if (HTTP_400.test(s) || ERROR_ECHO_PREFIX.test(s)) return true;
  return !!e && (e.includes(s) || s.includes(e));
}

export interface TurnDbError { errIdx: number; errText: string; prevProgress: boolean; prevNonModel: boolean }

/** The new unretried error step (kind 17) a turn ended on after `afterIdx`, if any. `agy acp` often catches
 *  model-call errors internally, writes kind 17 (after a failed kind 15), and returns end_turn without an ACP error. */
export function extractTurnDbError(steps: Steps, retried: Set<number>, afterIdx: number): TurnDbError | null {
  const ordered = sortedIdx(steps).filter((i) => i > afterIdx);
  if (!ordered.length) return null;
  let errPos: number | null = null;
  ordered.forEach((idx, pos) => {
    const kind = steps.get(idx)!.kind;
    if (kind === 17 && !retried.has(idx)) errPos = pos;
    else if (kind === 14 || kind === 15 || kind === 101) errPos = null;
  });
  if (errPos === null) return null;
  const pos: number = errPos;
  const errIdx = ordered[pos]!;
  const items = steps.get(errIdx)!.items || [];
  const errItem = items.find((it) => it.kind === "error");
  const errText = errItem ? String(errItem.text || "").trim() : "";
  let prevProgress = false;
  let prevNonModel = false;
  if (pos > 0) {
    const prev = steps.get(ordered[pos - 1]!)!;
    if (prev.kind === 15) prevProgress = (prev.items || []).some((it) => (it.kind === "thought" || it.kind === "agent") && !!String(it.text || "").trim());
    else if ([14, 132, 101].includes(prev.kind)) prevNonModel = true;
  }
  return { errIdx, errText, prevProgress, prevNonModel };
}

/** Whether a failed prompt hit a generation-side mid-stream HTTP 400 (or a transient 404) that is safe to heal
 *  once, versus an input-side or persistent 400 or another failure. Returns [shouldHeal, reason]. */
export function classifyMidstream400(
  errorText: string | null | undefined,
  st: StreamState | null | undefined,
  o: { prevProgress?: boolean; prevNonModel?: boolean; stop?: string | null; cancelled?: boolean; detached?: boolean; alreadyRetried?: boolean } = {},
): [boolean, string] {
  if (o.detached) return [false, "detached"];
  if (o.cancelled || o.stop === "cancelled") return [false, "cancelled"];
  if (o.alreadyRetried) return [false, "already_retried"];
  const err = (errorText || "").trim();
  if (!err) return [false, "no_error"];
  if (TRANSIENT_404.test(err)) return [true, "transient_404"];
  if (!HTTP_400.test(err)) return [false, "not_400"];
  if (NON_RECOVERABLE_400.test(err)) return [false, "non_recoverable_400"];
  const thought = st?.waveThoughtChars ?? 0;
  const toolStarted = o.prevNonModel ? 0 : st?.waveToolStarted ?? 0;
  const textChars = st?.waveTextChars ?? 0;
  const hasText = textChars > 0 && !isErrorEchoText(st?.waveTextHead ?? "", err);
  if (!(thought > 0 || hasText || toolStarted > 0 || o.prevProgress)) return [false, "no_generation_progress"];
  return [true, "midstream_400"];
}

// --- silent turns ----------------------------------------------------------------------------------------

/** Whether `text` is a `/compact` slash command (auto or manual). */
export const isCompactCommand = (text: unknown) => {
  const first = String(text || "").trim().split(/\s+/)[0] || "";
  return first.toLowerCase() === "/compact";
};

type TurnStep = [number, number, number, Item[]];

/** Whether the turn was opened by a `/compact` command (never mid-turn auto-compaction). */
function isCompactTurn(turn: TurnStep[]): boolean {
  const first = turn[0];
  if (!first || first[1] !== 14) return false;
  const firstItems = first[3];
  if (firstItems.length) return firstItems.some((it) => (it.kind === "user" || it.kind === "inbox") && isCompactCommand(it.text));
  // stepItems suppresses `/compact` user steps to []; confirm the turn actually ran a compaction checkpoint so
  // empty non-compact user steps are never misclassified.
  return turn.some(([, kind, , items]) => kind === STEP_TYPE_CHECKPOINT || items.some((it) => it.kind === "event" && it.event === "compacted"));
}

/** Step indices of agy background-task or idle-task notifications that follow a finished reply, waking a new turn.
 *  Promoted to a task wake when the transcript is built, and turn boundaries for silentTurnSteps. */
export function taskWakeSteps(steps: Steps): Set<number> {
  const wakes = new Set<number>();
  let prev: { kind: number; status: number; items: Item[] } | null = null;
  for (const idx of sortedIdx(steps)) {
    const { kind, status, items } = steps.get(idx)!;
    if (
      kind === 101 && items.length === 1 && items[0]!.kind === "note" && items[0]!._task_wake && prev && DONE.has(prev.status) &&
      ((prev.kind === 15 && prev.items.some((it) => it.kind === "agent")) ||
        (prev.kind === 132 && prev.items.some((it) => messaging.isTerminalMessagingItem(it))))
    ) wakes.add(idx);
    if (items.length || [14, 15, 17, 132].includes(kind)) prev = { kind, status, items };
  }
  return wakes;
}

/** Step indices of turns whose final finished reply is NO_REPLY (or that only sent silent explicit messages), and
 *  of `/compact` turns. They stay in the transcript but send no push, mark nothing unread and do not reorder the
 *  sidebar; unretried errors still notify. */
export function silentTurnSteps(steps: Steps): Set<number> {
  const silent = new Set<number>();
  let turn: TurnStep[] = [];
  const taskWakes = taskWakeSteps(steps);
  const flush = () => {
    if (!turn.length) return;
    const all = () => turn.forEach(([idx]) => silent.add(idx));
    if (isCompactTurn(turn)) { all(); turn = []; return; }
    // Explicit messaging: any done user message that notifies makes the turn audible; otherwise a done
    // no_reply_needed, update_message or quiet user message marks it silent.
    let audible = false;
    let silentExplicit = false;
    for (const [, kind, status, items] of turn) {
      if (kind !== 132 || !DONE.has(status)) continue;
      for (const it of items) {
        if (messaging.isUserMessageItem(it)) {
          if (messaging.userMessageNotify(it)) audible = true;
          else silentExplicit = true;
        } else if (messaging.isNoReplyItem(it) || messaging.isUpdateMessageItem(it)) silentExplicit = true;
      }
    }
    if (audible) { turn = []; return; }
    if (silentExplicit) { all(); turn = []; return; }
    let lastAgent: Item | null = null;
    for (let i = turn.length - 1; i >= 0 && !lastAgent; i--) {
      const [, kind, status, items] = turn[i]!;
      if (kind === 15 && DONE.has(status)) {
        lastAgent = [...items].reverse().find((it) => it.kind === "agent" && String(it.text || "").trim()) ?? null;
      }
    }
    if (lastAgent && isNoReply(lastAgent.text)) all();
    turn = [];
  };
  for (const idx of sortedIdx(steps)) {
    const { kind, status, items } = steps.get(idx)!;
    if (kind === 14 || taskWakes.has(idx) || (kind === 101 && items.some((it) => it.kind === "wake" || it.kind === "inbox"))) flush();
    turn.push([idx, kind, status, items]);
  }
  flush();
  return silent;
}
