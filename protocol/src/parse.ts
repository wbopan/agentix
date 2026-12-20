// Turning a schema's verdict into one line a person or an agent can act on.

import type { z } from "zod";

/** The first problem a parse found, as its message (the schemas word each one as a refusal). */
export function issueText(error: z.ZodError): string {
  return error.issues[0]?.message ?? "invalid input";
}

/** Allow an omitted body for endpoints with optional fields, but never reinterpret invalid JSON as an empty object. */
export function parseJsonOr<S extends z.ZodType>(schema: S, text: string, fail: (message: string) => never): z.output<S> {
  let raw: unknown;
  try { raw = JSON.parse(text || "{}"); }
  catch { return fail("Invalid JSON"); }
  return parseOr(schema, raw, fail);
}

/** Parses `raw` with `schema`, or calls `fail` with the first problem (which throws). */
export function parseOr<S extends z.ZodType>(schema: S, raw: unknown, fail: (message: string) => never): z.output<S> {
  const result = schema.safeParse(raw);
  return result.success ? result.data : fail(issueText(result.error));
}
