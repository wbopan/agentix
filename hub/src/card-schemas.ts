import { LiveRequestDecision, PostWidget, z } from "@agentix/protocol";

function inputFields(schema: z.ZodType) {
  return z.toJSONSchema(schema, { io: "input", target: "draft-7" }).properties as Record<string, object>;
}

export const decisionFields = inputFields(LiveRequestDecision);
export const widgetFields = inputFields(PostWidget);
