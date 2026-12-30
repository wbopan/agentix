import { CARD_BLOCK_TYPES, MAX_CARD_BLOCKS, PostWidget, RequestDecision, z } from "@agentix/protocol";

// Use the common subset of MCP client schemas. Describe shared block fields once,
// leaving variant-specific requirements and budgets to the protocol validators.
const text = { type: "string" };
const number = { type: "number" };
const list = (items: object) => ({ type: "array", items });
const object = (properties: Record<string, object>, ...required: string[]) => ({
  type: "object", properties, ...(required.length && { required }),
});
const choice = (...values: string[]) => ({ type: "string", enum: values });
const caption = { label: text, value: text };
const time = { timestamp: number, iso: text, style: choice("clock", "countdown", "relative") };
const block = object({
  type: choice(...CARD_BLOCK_TYPES),
  text, label: text,
  accessory: object({ type: choice("badge", "time"), text, tone: choice("neutral", "positive", "negative", "attention"), ...time }, "type"),
  fields: list(object(caption, "label", "value")),
  columns: list(object({ ...caption, caption: text }, "label", "value")),
  headers: list(text), rows: list(list(text)),
  value: number, max: number,
  legs: list(object({ from: text, to: text, meta: text }, "from", "to")),
  ...time,
  elements: list(object({ id: text, label: text, done_label: text, style: choice("default", "primary", "danger") }, "id", "label")),
}, "type");

export const cardFields = {
  card: {
    ...object({ blocks: { ...list(block), minItems: 1, maxItems: MAX_CARD_BLOCKS }, source: text }, "blocks"),
    description: 'Prefer request_decision for choices and post_widget for visuals. Use up to 5 non-divider blocks, 1 data block and 240 characters per section. Header, section and context take text. Table takes headers and rows, progress takes value, time takes timestamp or iso, actions take elements (4 buttons max, one primary). Replies read: Pressed the button "<label>" (action_id: <id>) on card <message_id>.',
  },
  card_design: {
    ...object({
      theme: text, accent: text, layout: text,
      answers: choice("rows", "chips", "one_by_one", "buttons"), answers_heading: text, date: text,
      options: list(object({ id: text, button_id: text, label: text, line: text, tradeoff: text }, "label")),
      pick_button_id: text, confirm_label: text, dismiss_label: text,
    }),
    description: "Optional overlay for card. Options match actions in order, id and label, or supply options without actions.",
  },
  card_as_is: { type: "boolean", description: "Retry after reviewing a density warning. Structural and byte limits still apply." },
};

function inputFields(schema: z.ZodType) {
  return z.toJSONSchema(schema, { io: "input", target: "draft-7" }).properties as Record<string, object>;
}

export const decisionFields = inputFields(RequestDecision);
export const widgetFields = inputFields(PostWidget);
