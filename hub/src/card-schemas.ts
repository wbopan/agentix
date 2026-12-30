import { Card, CardDesign, PostWidget, RequestDecision, z } from "@agentix/protocol";

// Describe the input before normalization. Inline nested shapes so each MCP tool stands alone.
function input(schema: z.ZodType) {
  const { $schema, ...fields } = z.toJSONSchema(schema, { io: "input", target: "draft-7" });
  return fields;
}

export const cardFields = {
  card: { ...input(Card), description: "Use blocks for compact facts or actions. Prefer request_decision for a choice and post_widget for a visualization. Button taps return the label, action_id and message id." },
  card_design: { ...input(CardDesign), description: "Optional overlay for card. Options correspond to actions in order, id and label, or supply options without actions." },
  card_as_is: { type: "boolean", description: "Retry after reviewing a density warning. Structural and byte limits still apply." },
};

export const decisionFields = input(RequestDecision).properties as Record<string, object>;
export const widgetFields = input(PostWidget).properties as Record<string, object>;
