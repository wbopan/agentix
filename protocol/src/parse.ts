// Turning a schema's verdict into one line a person or an agent can act on.

import type { z } from "zod";

/** The first problem a parse found, as its message (the schemas word each one as a refusal). */
export function issueText(error: z.ZodError): string {
  return error.issues[0]?.message ?? "invalid input";
}

/** Parses `raw` with `schema`, or calls `fail` with the first problem (which throws). */
export function parseOr<S extends z.ZodType>(schema: S, raw: unknown, fail: (message: string) => never): z.output<S> {
  const result = schema.safeParse(raw);
  return result.success ? result.data : fail(issueText(result.error));
}
