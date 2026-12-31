import { requestLogPath, type LocalEngine } from "@agentix/protocol";
import type { Hub } from "./hub";
import { json } from "./base";

const GET_HEAD_MS = 45_000;

/** Forward local reads with a deadline. Starting an engine on a write may take minutes. */
export function carry(h: Hub, engine: LocalEngine, method: string, path: string, contentType: string | null, sent: Uint8Array, headers?: Headers): Promise<Response> {
  const started = Date.now();
  const machine = engine.machine;
  const timedOut = () => {
    const detail = { machine, method, path: requestLogPath(path), ms: Date.now() - started };
    h.trace("no_answer", detail);
    console.warn("no_answer", JSON.stringify(detail));
    return json({ error: "runner request timed out" }, 504);
  };
  const forwarded: Record<string, string> = {};
  if (sent.length) forwarded["content-type"] = contentType || "application/json";
  for (const key of ["range", "if-none-match"]) {
    const value = headers?.get(key);
    if (value) forwarded[key] = value;
  }
  const controller = new AbortController();
  const result = engine.request(method, path, forwarded, sent, controller);
  if (method !== "GET") return result;
  return new Promise<Response>((resolve, reject) => {
    const timer = setTimeout(() => {
      resolve(timedOut());
      controller.abort();
    }, GET_HEAD_MS);
    result.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}
