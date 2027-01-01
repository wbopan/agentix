// The hub, as the shell reads it: /v1 and /api over this site, signed in by its cookie.
import { camel } from "../shared/hub-data";

export interface HttpError extends Error { status?: number }

export async function api<T = unknown>(method: string, path: string, body?: unknown, extraHeaders?: Record<string, string>): Promise<T> {
  const headers = { ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...(extraHeaders || {}) };
  // A stalled snapshot must not hold the reconnect loop indefinitely.
  // Leave writes alone: timing out a send does not tell us whether it arrived.
  const signal = method === "GET" ? AbortSignal.timeout(20_000) : undefined;
  const r = await fetch(path, { method, signal, credentials: "same-origin", headers, body: body === undefined ? undefined : JSON.stringify(body) });
  // The cookie went (signed out elsewhere, or the key changed): the sign-in page.
  if (r.status === 401) { location.reload(); throw new Error("Signed out"); }
  const text = await r.text();
  let data: unknown = null;
  try { data = text ? JSON.parse(text) : null; } catch (_) { data = text; }
  if (!r.ok) {
    const errMsg = data && typeof data === "object" && "error" in data && typeof (data as { error?: unknown }).error === "string"
      ? (data as { error: string }).error
      : (typeof data === "string" && data.trim()) || `HTTP ${r.status}`;
    const e: HttpError = new Error(errMsg);
    e.status = r.status;
    throw e;
  }
  return data as T;
}

// The same, with the answer in camelCase.
export const apiCamel = async <T = unknown>(method: string, path: string, body?: unknown, extraHeaders?: Record<string, string>) =>
  camel<T>(await api(method, path, body, extraHeaders));

// A page's request, answered to the page as the app would: [status, body text]. A file wanted `as`
// a data URL (the Wiki's images) comes back as one.
export async function pageApi(method: string, path: string, body: unknown, asDataURL: boolean): Promise<[number, string]> {
  try {
    const r = await fetch(path, {
      method, credentials: "same-origin",
      headers: body ? { "Content-Type": "application/json" } : {},
      body: body && method !== "GET" ? JSON.stringify(body) : method === "POST" || method === "PUT" ? "{}" : undefined,
    });
    if (r.status === 401) location.reload();
    if (asDataURL && r.ok) {
      const blob = await r.blob();
      const url = await new Promise<string>((res) => { const fr = new FileReader(); fr.onload = () => res(fr.result as string); fr.readAsDataURL(blob); });
      return [200, JSON.stringify(url)];
    }
    return [r.status, await r.text()];
  } catch (e) {
    return [599, JSON.stringify({ error: (e as Error).message })];
  }
}
