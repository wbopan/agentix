// Explicit messaging: what `send_message` / `update_message` carry (cards, attachments, reply chips) and the stored
// user-facing message the clients render. The hub validates agents' MCP arguments with these schemas, so every error
// message here is the refusal text an agent reads: keep them specific.

import { z } from "zod";

export const NO_REPLY_REASONS = [
  "nothing_to_add",
  "duplicate",
  "user_requested_silence",
  "not_for_me",
  "holding_updates",
  "other",
] as const;
export const NoReplyReason = z.enum(NO_REPLY_REASONS);
export type NoReplyReason = z.infer<typeof NoReplyReason>;

/** Where a turn stands on the Reply Gate (agents.turn_outcome). */
export const TurnOutcome = z.enum(["idle", "pending", "interim_sent", "answered", "no_reply", "held", "not_given", "stopped", "failed"]);
export type TurnOutcome = z.infer<typeof TurnOutcome>;

export const MAX_BUBBLES = 4;
export const MAX_ATTACHED_OUTPUTS = 6;
export const MAX_SUGGESTED_REPLIES = 3;
export const MAX_CARD_BLOCKS = 12;
export const MAX_CARD_BUTTONS = 4;
/** Ceiling on `JSON.stringify({card, card_design})` in UTF-8 bytes. */
export const MAX_CARD_BYTES = 32 * 1024;
/** Ceiling on a message's text, in UTF-8 bytes, when it carries a card. */
export const MAX_CARD_TEXT_BYTES = 2048;

// Scalars ---------------------------------------------------------------------------------------------------------

const textLength = (v: unknown) => String(v ?? "").trim().length;

/** A required text field of `min..max` trimmed characters, with one refusal message for every way it can be wrong.
 *  A model may also give it as a number or boolean (a table cell of 42): it is checked by its string's length. */
function text(min: number, max: number, message: string) {
  return z.union([z.string(), z.number(), z.boolean()], { error: message })
    .refine((v) => textLength(v) >= min && textLength(v) <= max, { error: message });
}
/** An optional text field of at most `max` trimmed characters. */
function optionalText(max: number, message: string) {
  return z.unknown().refine((v) => v === undefined || textLength(v) <= max, { error: message }).optional();
}
const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

// Attachments and reply chips -------------------------------------------------------------------------------------

export const AttachedOutput = z.object({
  kind: z.enum(["file", "link"]),
  ref: z.string(),
  title: z.string().optional(),
});
export type AttachedOutput = z.infer<typeof AttachedOutput>;

/** `send_message.attached_outputs` as an agent gives it: normalized (trimmed, titles cut to 120), at most 6. */
export const AttachedOutputsInput = z.unknown().transform((raw, ctx): AttachedOutput[] => {
  const fail = (message: string) => { ctx.addIssue({ code: "custom", message }); return z.NEVER; };
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) return fail("attached_outputs must be an array");
  if (raw.length > MAX_ATTACHED_OUTPUTS) return fail(`attached_outputs allows at most ${MAX_ATTACHED_OUTPUTS} items`);
  const out: AttachedOutput[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") return fail("each attached_outputs entry must be an object");
    const e = entry as Record<string, unknown>;
    const kind = String(e.kind ?? "").trim();
    if (kind !== "file" && kind !== "link") return fail(`attached_outputs.kind must be "file" or "link" (got "${kind}")`);
    const ref = String(e.ref ?? "").trim();
    if (!ref || ref.length > 2048) return fail("attached_outputs.ref must be 1..2048 characters");
    if (kind === "link" && !/^https?:\/\//i.test(ref)) return fail("attached_outputs link ref must be an http(s) URL");
    if (kind === "file" && !ref.startsWith("/") && !ref.startsWith("~/")) return fail("attached_outputs file ref must be an absolute path or ~/ path");
    const title = typeof e.title === "string" && e.title.trim() ? e.title.trim().slice(0, 120) : undefined;
    out.push(title ? { kind, ref, title } : { kind, ref });
  }
  return out;
});

/** Reply chips are filtered, never refused: 1..3 plain single-line strings of at most 24 characters, deduplicated. */
export function normalizeSuggestedReplies(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const s = item.trim();
    if (!s || s.length > 24 || /[\r\n<`]|&amp;|\]\(/.test(s) || out.includes(s)) continue;
    out.push(s);
    if (out.length >= MAX_SUGGESTED_REPLIES) break;
  }
  return out;
}

// Card blocks -----------------------------------------------------------------------------------------------------

export const BadgeTone = z.enum(["neutral", "positive", "negative", "attention"]);
export const ButtonStyle = z.enum(["default", "primary", "danger"]);
export const TimeStyle = z.enum(["clock", "countdown", "relative"]);

/** `accessory` on a header or section: a badge (its tone checked) or a time; anything else passes as it is. */
const Accessory = z.unknown().refine((acc) => {
  if (!acc || typeof acc !== "object") return true;
  const a = acc as Record<string, unknown>;
  return a.type !== "badge" || a.tone === undefined || BadgeTone.safeParse(String(a.tone)).success;
}, { error: "card badge.tone must be neutral, positive, negative or attention" }).optional();

const block = <T extends string, S extends z.ZodRawShape>(type: T, shape: S) =>
  z.looseObject({ type: z.literal(type), accessory: Accessory, ...shape });

export const HeaderBlock = block("header", { text: text(1, 80, "card header.text must be 1..80 characters") });
export const SectionBlock = block("section", { text: text(1, 5000, "card section.text must be 1..5000 characters") });
export const ContextBlock = block("context", { text: text(1, 200, "card context.text must be 1..200 characters") });
export const DividerBlock = block("divider", {});
export const FieldsBlock = block("fields", {
  fields: z.array(z.looseObject({
    label: text(1, 80, "card field.label must be 1..80 characters"),
    value: text(1, 240, "card field.value must be 1..240 characters"),
  }, { error: "each card field must be an object" }), { error: "card fields.fields must have 1..10 items" })
    .min(1, { error: "card fields.fields must have 1..10 items" }).max(10, { error: "card fields.fields must have 1..10 items" }),
});
export const ColumnsBlock = block("columns", {
  columns: z.array(z.looseObject({
    label: text(1, 60, "card column.label must be 1..60 characters"),
    value: text(1, 120, "card column.value must be 1..120 characters"),
    caption: optionalText(120, "card column.caption must be at most 120 characters"),
  }, { error: "each card column must be an object" }), { error: "card columns.columns must have 2..3 items" })
    .min(2, { error: "card columns.columns must have 2..3 items" }).max(3, { error: "card columns.columns must have 2..3 items" }),
});
export const TableBlock = block("table", {
  headers: z.array(text(1, 60, "card table header must be 1..60 characters"), { error: "card table.headers must have 1..5 columns" })
    .min(1, { error: "card table.headers must have 1..5 columns" }).max(5, { error: "card table.headers must have 1..5 columns" }),
  rows: z.array(z.array(z.unknown().refine((cell) => String(cell ?? "").length <= 200, { error: "card table cell must be at most 200 characters" }),
    { error: "card table row must be an array matching headers" }), { error: "card table.rows allows at most 10 rows" })
    .max(10, { error: "card table.rows allows at most 10 rows" }),
}).refine((t) => t.rows.every((row) => row.length <= t.headers.length), { error: "card table row must be an array matching headers" });
export const ProgressBlock = block("progress", {
  value: z.unknown().refine((v) => finite(v) && v >= 0, { error: "card progress.value must be a non-negative finite number" }),
  max: z.unknown().refine((v) => v === undefined || (finite(v) && v > 0), { error: "card progress.max must be a positive finite number" }).optional(),
  label: optionalText(120, "card progress.label must be at most 120 characters"),
});
export const RouteBlock = block("route", {
  legs: z.array(z.looseObject({
    from: z.unknown().optional(),
    to: z.unknown().optional(),
    meta: optionalText(120, "card route leg.meta must be at most 120 characters"),
  }, { error: "each card route leg must be an object" }).refine(
    (l) => textLength(l.from) >= 1 && textLength(l.from) <= 80 && textLength(l.to) >= 1 && textLength(l.to) <= 80,
    { error: "card route leg requires from and to (1..80 characters each)" },
  ), { error: "card route.legs must have 1..4 items" })
    .min(1, { error: "card route.legs must have 1..4 items" }).max(4, { error: "card route.legs must have 1..4 items" }),
});
export const TimeBlock = block("time", {
  timestamp: z.unknown().refine((v) => v === undefined || finite(v), { error: "card time.timestamp must be a finite number" }).optional(),
  iso: z.unknown().optional(),
  style: z.unknown().optional(),
  label: z.unknown().optional(),
}).refine((t) => t.timestamp !== undefined || (typeof t.iso === "string" && t.iso.trim() !== ""), { error: "card time requires timestamp (Unix ms/s) or iso string" });
export const CardButton = z.looseObject({
  type: z.literal("button", { error: "card actions only support type \"button\"" }).optional(),
  id: text(1, 40, "card button.id must be 1..40 characters"),
  label: text(1, 30, "card button.label must be 1..30 characters"),
  done_label: optionalText(30, "card button.done_label must be at most 30 characters"),
  style: z.unknown().refine((s) => s === undefined || ButtonStyle.safeParse(String(s)).success, {
    error: (iss) => `card button.style must be default, primary or danger (got "${String(iss.input)}")`,
  }).optional(),
}, { error: "each card action element must be an object" });
export type CardButton = z.infer<typeof CardButton>;
export const ActionsBlock = block("actions", {
  elements: z.array(CardButton, { error: "card actions.elements must be a non-empty array" })
    .min(1, { error: "card actions.elements must be a non-empty array" }),
});

export const CARD_BLOCK_TYPES = ["header", "section", "fields", "columns", "table", "progress", "route", "time", "context", "divider", "actions"] as const;

export const CardBlock = z.discriminatedUnion("type", [
  HeaderBlock, SectionBlock, ContextBlock, DividerBlock, FieldsBlock, ColumnsBlock,
  TableBlock, ProgressBlock, RouteBlock, TimeBlock, ActionsBlock,
], {
  error: (iss) => {
    const input = iss.input;
    if (!input || typeof input !== "object" || Array.isArray(input)) return "each card block must be an object";
    return `unsupported card block type "${String((input as Record<string, unknown>).type ?? "").trim()}"`;
  },
});
export type CardBlock = z.infer<typeof CardBlock>;

/** An interactive Block-kit card (`send_message.card`): at most 12 blocks, 4 buttons (1 primary) and 1 table. */
export const Card = z.object({
  blocks: z.array(CardBlock, { error: "card.blocks must be a non-empty array" })
    .min(1, { error: "card.blocks must be a non-empty array" })
    .max(MAX_CARD_BLOCKS, { error: `card.blocks allows at most ${MAX_CARD_BLOCKS} blocks` }),
  source: z.unknown().optional(),
}, { error: "card must be an object" }).superRefine((card, ctx) => {
  const fail = (message: string) => ctx.addIssue({ code: "custom", message });
  if (card.blocks.filter((b) => b.type === "table").length > 1) fail("card allows at most 1 table block");
  const buttons = card.blocks.flatMap((b) => (b.type === "actions" ? b.elements : []));
  const ids = new Set<string>();
  for (const b of buttons) {
    const id = String(b.id).trim();
    if (ids.has(id)) fail(`duplicate card button.id "${id}"`);
    ids.add(id);
  }
  if (buttons.length > MAX_CARD_BUTTONS) fail(`card allows at most ${MAX_CARD_BUTTONS} buttons total`);
  if (buttons.filter((b) => b.style === "primary").length > 1) fail("card allows at most 1 primary button");
  if (typeof card.source === "string" && card.source.trim().length > 80) fail("card.source must be at most 80 characters");
}).transform((card) => {
  const out: { blocks: CardBlock[]; source?: string } = { blocks: card.blocks };
  if (typeof card.source === "string" && card.source.trim()) out.source = card.source.trim();
  return out;
});
export type Card = z.infer<typeof Card>;

/** The styled overlay paired with a card: only `theme`, `accent` and `layout`, each 1..40 characters. */
export const CardDesign = z.record(z.string(), z.unknown(), { error: "card_design must be an object" })
  .refine((d) => !Array.isArray(d), { error: "card_design must be an object" })
  .transform((design, ctx) => {
    const out: { theme?: string; accent?: string; layout?: string } = {};
    for (const [k, v] of Object.entries(design)) {
      if (k !== "theme" && k !== "accent" && k !== "layout") {
        ctx.addIssue({ code: "custom", message: `card_design does not accept ${k}` });
        return z.NEVER;
      }
      if (v === undefined || v === null) continue;
      const s = String(v).trim();
      if (!s || s.length > 40) {
        ctx.addIssue({ code: "custom", message: `card_design.${k} must be 1..40 characters` });
        return z.NEVER;
      }
      out[k] = s;
    }
    return out;
  });
export type CardDesign = z.infer<typeof CardDesign>;

/** UTF-8 bytes of a string. */
export const utf8Bytes = (s: string) => new TextEncoder().encode(s).length;

/** Whether a card and its design together fit MAX_CARD_BYTES. */
export function cardFitsBudget(card: Card | undefined, design: CardDesign | undefined): boolean {
  if (!card && !design) return true;
  return utf8Bytes(JSON.stringify({ card: card ?? null, card_design: design ?? null })) <= MAX_CARD_BYTES;
}

// What clients render ---------------------------------------------------------------------------------------------

/** One stored bubble of a `send_message` (one call splits into up to 4 bubbles sharing `head_id`). */
export const UserMessage = z.object({
  id: z.string(),
  head_id: z.string(),
  seq_in_batch: z.number(),
  text: z.string(),
  referenced_agent_ids: z.array(z.string()),
  suggested_replies: z.array(z.string()),
  attached_outputs: z.array(AttachedOutput),
  card: Card.nullable(),
  card_design: CardDesign.nullable(),
  last_message: z.boolean(),
  notify: z.boolean(),
  created_at: z.number(),
  updated_at: z.number(),
});
export type UserMessage = z.infer<typeof UserMessage>;
