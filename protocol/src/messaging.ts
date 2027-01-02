// Explicit messages, decision cards and historical payloads rendered by clients.

import { z } from "zod";
export { utf8Bytes } from "./widgets";
import { byteText, LastMessage, utf8Bytes, Widget } from "./widgets";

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
  return z.union([z.string().max(max, { error: message }), z.number(), z.boolean()], { error: message })
    .refine((v) => textLength(v) >= min && textLength(v) <= max, { error: message });
}
/** An optional text field of at most `max` trimmed characters. */
function optionalText(max: number, message: string) {
  return z.string({ error: message }).max(max, { error: message }).optional();
}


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

const timeFields = {
  timestamp: z.number({ error: "card time.timestamp must be a finite number" }).optional(),
  iso: z.string().optional(),
  style: TimeStyle.optional(),
  label: z.string().optional(),
};
const hasTime = (t: { timestamp?: number; iso?: string }) => t.timestamp !== undefined || !!t.iso?.trim();
const timeError = { error: "card time requires timestamp (Unix ms/s) or iso string" };
const Accessory = z.discriminatedUnion("type", [
  z.object({ type: z.literal("badge"), text: z.string().min(1), tone: z.enum(BadgeTone.options, { error: "card badge.tone must be neutral, positive, negative or attention" }).optional() }),
  z.object({ type: z.literal("time"), ...timeFields }).refine(hasTime, timeError),
], { error: "card accessory must be a badge or time" }).optional();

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
  value: z.number({ error: "card progress.value must be a non-negative finite number" }).min(0, { error: "card progress.value must be a non-negative finite number" }),
  max: z.number({ error: "card progress.max must be a positive finite number" }).positive({ error: "card progress.max must be a positive finite number" }).optional(),
  label: optionalText(120, "card progress.label must be at most 120 characters"),
});
export const RouteBlock = block("route", {
  legs: z.array(z.looseObject({
    from: z.string({ error: "card route leg requires from and to (1..80 characters each)" }),
    to: z.string({ error: "card route leg requires from and to (1..80 characters each)" }),
    meta: optionalText(120, "card route leg.meta must be at most 120 characters"),
  }, { error: "each card route leg must be an object" }).refine(
    (l) => textLength(l.from) >= 1 && textLength(l.from) <= 80 && textLength(l.to) >= 1 && textLength(l.to) <= 80,
    { error: "card route leg requires from and to (1..80 characters each)" },
  ), { error: "card route.legs must have 1..4 items" })
    .min(1, { error: "card route.legs must have 1..4 items" }).max(4, { error: "card route.legs must have 1..4 items" }),
});
export const TimeBlock = block("time", timeFields).refine(hasTime, timeError);
export const CardButton = z.looseObject({
  type: z.literal("button", { error: "card actions only support type \"button\"" }).optional(),
  id: text(1, 40, "card button.id must be 1..40 characters"),
  label: text(1, 30, "card button.label must be 1..30 characters"),
  done_label: optionalText(30, "card button.done_label must be at most 30 characters"),
  style: z.enum(ButtonStyle.options, {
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

/** A stored card for decisions and historical replies: at most 12 blocks, 4 buttons (1 primary) and 1 table. */
export const Card = z.object({
  blocks: z.array(CardBlock, { error: "card.blocks must be a non-empty array" })
    .min(1, { error: "card.blocks must be a non-empty array" })
    .max(MAX_CARD_BLOCKS, { error: `card.blocks allows at most ${MAX_CARD_BLOCKS} blocks` }),
  source: z.string().optional(),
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

const choiceId = z.string().trim().regex(/^[A-Za-z0-9_-]{1,40}$/).refine(id => id !== "dismiss", "dismiss is reserved");
const choiceLabel = z.string().trim().min(1).max(40).regex(/^[^"\r\n]+$/);
const storedOptionNotes = {
  pro: byteText(300).optional(),
  con: byteText(300).optional(),
  warn: byteText(300).optional(),
};
const designOption = z.strictObject({
  id: choiceId.optional(),
  button_id: choiceId.optional(),
  ...storedOptionNotes,
  label: choiceLabel,
  line: z.string().trim().min(1).max(300).optional(),
  tradeoff: z.string().trim().min(1).max(240).optional(),
}).refine(o => !(o.id && o.button_id), "Use either id or button_id");

const styleName = z.string().trim().min(1).max(40).nullish();
const answerSizes = { rows: [2, 6], chips: [2, 3], one_by_one: [1, 3], buttons: [2, 2] };

export const CardDesign = z.strictObject({
  theme: styleName, accent: styleName, layout: styleName,
  answers: z.enum(["rows", "chips", "one_by_one", "buttons"]).optional(),
  answers_heading: z.string().trim().min(1).max(80).optional(),
  date: z.iso.date().optional(),
  options: z.array(designOption).min(1).max(6).optional(),
  pick_button_id: choiceId.optional(),
  confirm_label: choiceLabel.optional(),
  dismiss_label: choiceLabel.optional(),
}, { error: issue => issue.code === "unrecognized_keys"
  ? "card_design does not accept " + issue.keys[0] : "card_design must be an object" })
  .transform(({ theme, accent, layout, options, ...rest }) => ({
    ...rest, ...(theme && { theme }), ...(accent && { accent }), ...(layout && { layout }),
    ...(options && { options: options.map(({ button_id, ...o }, i) => ({ ...o, id: o.id ?? button_id ?? "opt_" + (i + 1) })) }),
  })).superRefine((d, ctx) => {
    const fail = (message: string) => ctx.addIssue({ code: "custom", message });
    if (!d.options) {
      if (d.answers || d.answers_heading || d.pick_button_id || d.confirm_label || d.dismiss_label) fail("card_design requires options");
      return;
    }
    const [min, max] = answerSizes[d.answers ?? "rows"];
    if (d.options.length < min || d.options.length > max) fail("Expected " + min + ".." + max + " options for this answer style");
    const ids = new Set(d.options.map(o => o.id));
    if (ids.size !== d.options.length) fail("Duplicate option id");
    if (d.pick_button_id && !ids.has(d.pick_button_id)) fail("Unknown pick_button_id");
  });
export type CardDesign = z.infer<typeof CardDesign>;

const decisionId = z.string().regex(/^msg_[1-9]\d*$/);
const decisionOption = z.strictObject({
  id: choiceId.optional(),
  label: choiceLabel.refine(v => utf8Bytes(v) <= 120, "Option label exceeds 120 bytes"),
  consequence: byteText(200).optional().describe("One short line on the main effect (200 UTF-8 bytes max). Omit if the label says it all."),
  warn: byteText(80).optional().describe("Brief warning for irreversible or high-risk actions only (80 UTF-8 bytes max). Omit otherwise."),
});
const decisionInput = z.strictObject({
  last_message: LastMessage,
  question: byteText(300),
  context: byteText(1200).optional().describe("One line of background (1200 UTF-8 bytes max). Omit if the question stands alone."),
  recommended: z.int().min(0).max(3).optional().describe("Zero-based index. Omit for a neutral choice."),
  reason: byteText(300).optional().describe("Required with recommended."),
  referenced_agent_ids: z.array(z.string()).optional(),
  attached_outputs: z.array(AttachedOutput).max(MAX_ATTACHED_OUTPUTS).optional(),
  notify: z.boolean().optional(),
  see_more: byteText(8192).optional(),
  allow_custom_reply: z.boolean().optional(),
  revises_message_id: decisionId.optional(),
  options: z.array(decisionOption).min(2).max(4),
}).refine(d => d.recommended == null || !!d.reason, "Include reason with recommended")
  .refine(d => d.recommended == null || d.recommended < d.options.length, "recommended must index an option")
  .refine(d => new Set(d.options.map((o, i) => o.id ?? "opt_" + (i + 1))).size === d.options.length, "Duplicate option id");

// Transcripts store the original tool arguments, including retired option fields.
const recordedInput = decisionInput.safeExtend({
  options: z.array(decisionOption.extend({
    ...storedOptionNotes,
    consequence: byteText(300).optional(),
  })).min(2).max(4),
});

function decisionCard(d: z.output<typeof recordedInput>) {
  const options = d.options.map(({ id, consequence, ...option }, i) => ({
    ...option, id: id ?? "opt_" + (i + 1), ...(consequence && { line: consequence }),
  }));
  const blocks: CardBlock[] = [];
  if (d.context) blocks.push({ type: "section", text: d.context });
  // The renderer treats the last section as the question. Longer reasons
  // go above it so historical cards keep their 200-character context limit.
  if (d.reason && d.reason.length > 200) blocks.push({ type: "section", text: d.reason });
  blocks.push({ type: "section", text: d.question });
  if (d.reason && d.reason.length <= 200) blocks.push({ type: "context", text: d.reason });
  return {
    text: d.question, card: { blocks }, last_message: d.last_message,
    see_more: d.see_more, allow_custom_reply: d.allow_custom_reply, revises_message_id: d.revises_message_id,
    referenced_agent_ids: d.referenced_agent_ids, attached_outputs: d.attached_outputs, notify: d.notify ?? true,
    card_design: { layout: "decision", options, ...(d.recommended != null && { pick_button_id: options[d.recommended].id }) },
  };
}
export const RequestDecision = decisionInput.transform(decisionCard);
export const RecordedRequestDecision = recordedInput.transform(decisionCard);
export type RequestDecision = z.input<typeof RequestDecision>;
export const LiveRequestDecision = RequestDecision;

export const DecisionStatus = z.enum(["open", "answered_tap", "answered_text", "closed_by_agent", "withdrawn", "revised"]);
export type DecisionStatus = z.infer<typeof DecisionStatus>;
const choiceIndex = z.int().min(0).max(3);
export const DecisionState = z.object({
  message_id: decisionId,
  owner: z.string().min(1),
  status: DecisionStatus,
  chose: choiceIndex.nullable(),
  answer_message_id: z.string().nullable(),
  revised_by: decisionId.nullable(),
});
export type DecisionState = z.infer<typeof DecisionState>;

export const CloseDecision = z.strictObject({
  message_id: decisionId,
  answer_message_id: z.string().trim().min(1).optional().describe("Post ref (channel#n or #n) of the chat message answering this decision."),
  chose: choiceIndex.optional().describe("Optional zero-based option index matching the prose choice. Requires answer_message_id."),
  withdraw: z.boolean().optional(),
}).refine(d => !d.withdraw || (d.chose === undefined && d.answer_message_id === undefined),
  "A withdrawal cannot record an answer")
  .refine(d => d.chose === undefined || !!d.answer_message_id, "chose requires answer_message_id");
export type CloseDecision = z.infer<typeof CloseDecision>;

export const DecisionAnswer = z.strictObject({
  chose: choiceIndex.optional(), text: byteText(8192).optional(),
}).refine(a => (a.chose == null) !== (a.text == null), "Provide either chose or text");
export type DecisionAnswer = z.infer<typeof DecisionAnswer>;

export const LiveDecision = DecisionState.extend({
  question: z.string(), card: Card, card_design: CardDesign,
  see_more: z.string().optional(), allow_custom_reply: z.boolean(), answer_text: z.string().optional(),
});
export type LiveDecision = z.infer<typeof LiveDecision>;

const decisionIds = z.array(decisionId).optional();
export const SendMessage = z.strictObject({
  text: z.string(),
  last_message: LastMessage,
  notify: z.boolean().optional(),
  referenced_agent_ids: z.array(z.string()).optional(),
  suggested_replies: z.array(z.string()).optional(),
  attached_outputs: z.array(AttachedOutput).optional(),
  decision_ids: decisionIds,
});
export type SendMessage = z.infer<typeof SendMessage>;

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
  widget: Widget.optional(),
  decision: DecisionState.optional(),
  see_more: z.string().optional(),
  allow_custom_reply: z.boolean().optional(),
  revises_message_id: decisionId.optional(),
  decision_ids: decisionIds,
  card: Card.nullable(),
  card_design: CardDesign.nullable(),
  last_message: z.boolean(),
  notify: z.boolean(),
  created_at: z.number(),
  updated_at: z.number(),
});
export type UserMessage = z.infer<typeof UserMessage>;
