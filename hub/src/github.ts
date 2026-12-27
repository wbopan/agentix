import type { Hub } from "./hub/hub";
import { completion, enqueueCI } from "./board/ci";

export const GITHUB_PATH = "/hooks/github";
const LIMIT = 2 * 1024 * 1024;

export async function githubWebhook(h: Hub, request: Request): Promise<Response> {
  const secret = h.env.GITHUB_WEBHOOK_SECRET;
  if (!secret) return new Response(null, { status: 404 });
  if (request.method !== "POST") return new Response(null, { status: 405 });
  const sig = request.headers.get("X-Hub-Signature-256") ?? "";
  if (!/^sha256=[a-f0-9]{64}$/.test(sig)) return new Response(null, { status: 401 });
  const reader = request.body?.getReader();
  if (!reader) return new Response(null, { status: 400 });
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > LIMIT) {
      void reader.cancel();
      return new Response(null, { status: 413 });
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  const mac = Uint8Array.from(sig.slice(7).match(/../g)!, hex => parseInt(hex, 16));
  if (!await crypto.subtle.verify("HMAC", key, mac, bytes)) return new Response(null, { status: 401 });

  let payload;
  try { payload = JSON.parse(new TextDecoder().decode(bytes)); }
  catch { return new Response(null, { status: 400 }); }
  const c = completion(request.headers.get("X-GitHub-Event") ?? "", payload);
  if (c) {
    // Delivery headers are unsigned. Deduplicate by signed content even across re-registration.
    const hash = await crypto.subtle.digest("SHA-256", bytes);
    const digest = btoa(String.fromCharCode(...new Uint8Array(hash)));
    const wake = h.ctx.storage.transactionSync(() => enqueueCI(h.board, c, digest));
    for (const agent of wake) h.board.pump(agent);
  }
  return new Response(null, { status: 204 });
}
