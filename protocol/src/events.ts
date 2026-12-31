// The app's stream of changes (`GET /v1/events?since=&boot=`, Server-Sent Events, one JSON object per `data:` line).
// Every machine's changes are numbered by the hub (`seq`, from 1e12); a `reset` means reload: what the client holds may
// be stale. Runners may add event types: clients ignore types they do not know.

import { z } from "zod";

const base = { seq: z.number() };

export const ResetEvent = z.looseObject({ type: z.literal("reset"), ...base, boot: z.string(), models: z.unknown().optional() });
/** The conversation list changed: fetch `GET /v1/sessions` again. */
export const ListEvent = z.looseObject({ type: z.literal("list"), ...base });
/** Items of an open conversation were added, changed (`upsert`) or removed. */
export const ItemsEvent = z.looseObject({
  type: z.literal("items"), ...base, session: z.string(),
  upsert: z.array(z.record(z.string(), z.unknown())).optional(),
  remove: z.array(z.string()).optional(),
});
export const StateEvent = z.looseObject({ type: z.literal("state"), ...base, session: z.string(), state: z.record(z.string(), z.unknown()) });
export const ProgressEvent = z.looseObject({ type: z.literal("progress"), ...base, session: z.string(), progress: z.unknown() });
export const LiveSummaryEvent = z.looseObject({ type: z.literal("live_summary"), ...base, session: z.string(), live_summary: z.unknown() });
export const ArtifactsEvent = z.looseObject({ type: z.literal("artifacts"), ...base, session: z.string(), artifacts: z.array(z.unknown()) });
/** Invalidate the source and any projection containing this decision. */
export const DecisionEvent = z.looseObject({ type: z.literal("decision"), ...base, id: z.string() });
/** The pin tree changed (from the hub). */
export const PinsEvent = z.looseObject({ type: z.literal("pins"), ...base });
/** A config file changed (from the hub), and a machine reported applying one. */
export const ConfigEvent = z.looseObject({ type: z.literal("config"), ...base, name: z.string(), version: z.number(), by: z.string() });
export const ConfigStatusEvent = z.looseObject({ type: z.literal("config_status"), ...base, name: z.string(), machine: z.string() });

export const FeedEvent = z.discriminatedUnion("type", [
  ResetEvent, ListEvent, ItemsEvent, StateEvent, ProgressEvent, LiveSummaryEvent, ArtifactsEvent, DecisionEvent, PinsEvent, ConfigEvent, ConfigStatusEvent,
]);
export type FeedEvent = z.infer<typeof FeedEvent>;
export type FeedEventType = FeedEvent["type"];

/** A `data:` line of the stream, or null for a type this client does not know (or a malformed line). */
export function parseFeedEvent(data: string): FeedEvent | null {
  try {
    const result = FeedEvent.safeParse(JSON.parse(data));
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}

/** Frames of the hibernatable socket the Worker holds for the app's stream: the head first, then whole SSE text. */
export const FeedFrame = z.union([
  z.object({ h: z.number(), headers: z.record(z.string(), z.string()).optional() }),
  z.object({ e: z.string() }),
]);
export type FeedFrame = z.infer<typeof FeedFrame>;
