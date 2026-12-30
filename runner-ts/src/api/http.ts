// The runner's /v1 API as plain values: a request in, a response out. The localhost HTTP server (server.ts) and the
// hub tunnel (link/tunnel.ts) both drive the same router, so a request from the app never makes a loopback hop.

import { api, parseJsonOr, type z } from "@agentix/protocol";

export interface ApiRequest {
  viaHub?: boolean;
  method: string;
  /** Path with its query string, as sent ("/v1/sessions/x?limit=40"). */
  url: string;
  headers: Record<string, string | undefined>;
  body: Buffer;
  /** Aborted when the client goes away. */
  signal: AbortSignal;
}

export interface ApiResponse {
  status: number;
  headers: Record<string, string>;
  /** A whole body, or a stream (server-sent events) that ends when the client aborts. */
  body: Buffer | AsyncIterable<Buffer>;
}

/** An error that answers with its status code and `{error: message}`. */
export class HttpError extends Error {
  constructor(readonly status: number, message: string, readonly extra: Record<string, unknown> = {}) { super(message); }
}
export const notFound = (what = "not found") => new HttpError(404, what === "not found" ? what : "not found");
export const badRequest = (message: string) => new HttpError(400, message);

export function json(status: number, obj: unknown, headers: Record<string, string> = {}): ApiResponse {
  // No gzip: a port proxy may forward Accept-Encoding but drop Content-Encoding.
  return { status, headers: { "Content-Type": "application/json; charset=utf-8", ...headers }, body: Buffer.from(JSON.stringify(obj)) };
}

export function bytes(status: number, data: Buffer, contentType: string, extra: Record<string, string> = {}): ApiResponse {
  return { status, headers: { "Content-Type": contentType, ...extra }, body: data };
}

export function requestBody<S extends z.ZodType>(req: ApiRequest, schema: S): z.output<S> {
  return parseJsonOr(schema, req.body.toString("utf8"), message => { throw badRequest(message); });
}

export function bodyObject(req: ApiRequest): Record<string, unknown> {
  return requestBody(req, api.JsonObject);
}

export const truthy = (v: string | null | undefined) => ["1", "true", "yes"].includes(String(v ?? "").trim().toLowerCase());

/** An integer query value; a malformed one is a 400 like Python's int(). */
export function intParam(v: string | null, fallback: number): number {
  if (v === null || v.trim() === "") return fallback;
  if (!/^\s*[+-]?\d+\s*$/.test(v)) throw badRequest(`invalid literal for int() with base 10: '${v}'`);
  return parseInt(v, 10);
}
