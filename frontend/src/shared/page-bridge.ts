// How the Channels and Wiki/Runtime pages talk to the app (PagesWeb.swift, PageWebHost): they post
// to the `page` message handler, and the app answers a call through `Page.reply(id, status, text)`.
// In a browser the shell (web/bridge.js) stands in for the app. This protocol is shared with Swift
// and must not change shape.

export interface PageMessage { op: string; [key: string]: unknown }

export function post(msg: PageMessage) {
  try {
    (window as any).webkit.messageHandlers.page.postMessage(msg);
  } catch (_) {
    /* opened outside the app */
  }
}

export interface HttpError extends Error { status?: number }

const pending = new Map<number, { resolve: (v: any) => void; reject: (e: HttpError) => void }>();
let seq = 0;

// Posts {...msg, id} and resolves with what the app answers (parsed JSON, or the text).
export function call<T = any>(msg: PageMessage): Promise<T> {
  const id = ++seq;
  return new Promise<T>((resolve, reject) => {
    pending.set(id, { resolve, reject });
    post({ ...msg, id });
  });
}

// One request to the hub or runner, proxied by the app.
export const api = <T = any>(method: string, path: string, body?: unknown) =>
  call<T>({ op: "api", method, path, body: body === undefined ? null : body });
export const get = <T = any>(path: string) => api<T>("GET", path);

// The app's answer to call #id.
export function reply(id: number, status: number, text: string) {
  const p = pending.get(id);
  if (!p) return;
  pending.delete(id);
  let data: any = null;
  try { data = text ? JSON.parse(text) : null; } catch (_) { data = text; }
  if (status >= 200 && status < 300) p.resolve(data);
  else {
    const e: HttpError = new Error((data && data.error) || (typeof data === "string" && data) || `HTTP ${status}`);
    e.status = status;
    p.reject(e);
  }
}
