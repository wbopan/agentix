// The app's telemetry: timings and failures batched to `POST /v1/telemetry`, read back merged with each machine's own.

import { z } from "zod";

/** One event as a device sends it: anything beyond these fields is kept as data. */
export const TelemetryEventInput = z.looseObject({
  kind: z.string(),
  t: z.union([z.number(), z.string()]).nullable().optional(),
  ms: z.union([z.number(), z.string()]).nullable().optional(),
  session: z.string().optional(),
  src: z.string().optional(),
});

/** `POST /v1/telemetry`. */
export const TelemetryBatch = z.looseObject({
  device: z.string().optional(),
  build: z.union([z.string(), z.number()]).optional(),
  events: z.array(z.unknown()).optional(),
});
export type TelemetryBatch = z.infer<typeof TelemetryBatch>;

/** A stored event as reads give it (`GET /v1/telemetry`): `src` is `<device>/<source>`, `machine` names a runner's. */
export const TelemetryEvent = z.looseObject({
  t: z.number(),
  src: z.string(),
  kind: z.string(),
  session: z.string().nullable().optional(),
  ms: z.number().nullable().optional(),
  machine: z.string().optional(),
});
export type TelemetryEvent = z.infer<typeof TelemetryEvent>;

/** `GET /v1/telemetry/summary`: per source and kind, the count and the median, p95 and max of `ms`. */
export const TelemetrySummaryRow = z.object({
  src: z.string(),
  kind: z.string(),
  count: z.number(),
  p50: z.number().optional(),
  p95: z.number().optional(),
  max: z.number().optional(),
  machine: z.string().optional(),
});
export type TelemetrySummaryRow = z.infer<typeof TelemetrySummaryRow>;
