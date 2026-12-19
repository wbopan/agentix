// How the Channels and Wiki/Runtime pages talk to the app (PagesWeb.swift, PageWebHost): they post
// to the `page` message handler, and the app answers a call through `Page.reply(id, status, text)`.
// In a browser the shell (web/bridge.js) stands in for the app. This protocol is shared with Swift
// and must not change shape.

import type { bridge } from "@agentix/protocol";

export type PageMessage = bridge.PageOp | { op: string; [key: string]: unknown };

export function post(msg: PageMessage) {
  try {
    window.webkit?.messageHandlers?.page?.postMessage(msg);
  } catch (_) {
    /* opened outside the app */
  }
}

export interface HttpError extends Error { status?: number }

const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: HttpError) => void }>();
let seq = 0;

// Posts {...msg, id} and resolves with what the app answers (parsed JSON, or the text).
export function call<T = unknown>(msg: PageMessage): Promise<T> {
  const id = ++seq;
  return new Promise<T>((resolve, reject) => {
    pending.set(id, { resolve: (v) => resolve(v as T), reject });
    post({ ...msg, id });
  });
}

// One request to the hub or runner, proxied by the app.
export const api = <T = unknown>(method: string, path: string, body?: unknown) =>
  call<T>({ op: "api", method, path, body: body === undefined ? null : body });
export const get = <T = unknown>(path: string) => api<T>("GET", path);

// The app's answer to call #id.
export function reply(id: number, status: number, text: string) {
  const p = pending.get(id);
  if (!p) return;
  pending.delete(id);
  let data: unknown = null;
  try { data = text ? JSON.parse(text) : null; } catch (_) { data = text; }
  if (status >= 200 && status < 300) p.resolve(data);
  else {
    const errMsg = data && typeof data === "object" && "error" in data && typeof (data as { error?: unknown }).error === "string"
      ? (data as { error: string }).error
      : (typeof data === "string" && data) || `HTTP ${status}`;
    const e: HttpError = new Error(errMsg);
    e.status = status;
    p.reject(e);
  }
}
