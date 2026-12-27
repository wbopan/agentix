import type { Hub } from "./hub/hub";
import { completion, enqueueCI } from "./board/ci";

export const GITHUB_PATH = "/hooks/github";
const LIMIT = 2 * 1024 * 1024;

// Both the public Worker and the Hub verify the signed bytes. Only a matching
// completion needs to cross the Durable Object boundary.
export async function verifyGithub(request: Request, secret?: string) {
  if (!secret) return new Response(null, { status: 404 });
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } });
  const sig = request.headers.get("X-Hub-Signature-256") ?? "";
  if (!/^sha256=[a-f0-9]{64}$/.test(sig)) return new Response(null, { status: 401 });
  const length = Number(request.headers.get("Content-Length"));
  if (length > LIMIT) return new Response(null, { status: 413 });
  const reader = request.body?.getReader();
  if (!reader) return new Response(null, { status: 400 });
  let timedOut = false;
  const cancel = () => { void reader.cancel().catch(() => {}); };
  const deadline = setTimeout(() => { timedOut = true; cancel(); }, 10_000);
  // Bound memory even if the body arrives one byte at a time.
  let buffer = new Uint8Array(4096);
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (timedOut) return new Response(null, { status: 408 });
      if (done) break;
      const next = size + value.byteLength;
      if (next > LIMIT) {
        cancel();
        return new Response(null, { status: 413 });
      }
      if (next > buffer.length) {
        const larger = new Uint8Array(Math.min(LIMIT, Math.max(next, buffer.length * 2)));
        larger.set(buffer);
        buffer = larger;
      }
      buffer.set(value, size);
      size = next;
    }
  } catch {
    return new Response(null, { status: timedOut ? 408 : 400 });
  } finally {
    clearTimeout(deadline);
  }
  const bytes = buffer.subarray(0, size);
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  const mac = Uint8Array.from(sig.slice(7).match(/../g)!, hex => parseInt(hex, 16));
  if (!await crypto.subtle.verify("HMAC", key, mac, bytes)) return new Response(null, { status: 401 });

  let payload;
  try { payload = JSON.parse(new TextDecoder().decode(bytes)); }
  catch { return new Response(null, { status: 400 }); }
  const c = completion(request.headers.get("X-GitHub-Event") ?? "", payload);
  return c ? { c, bytes } : new Response(null, { status: 204 });
}

export async function githubWebhook(h: Hub, request: Request): Promise<Response> {
  const verified = await verifyGithub(request, h.env.GITHUB_WEBHOOK_SECRET);
  if (verified instanceof Response) return verified;
  // Delivery headers are unsigned. Deduplicate by signed content even across re-registration.
  const hash = await crypto.subtle.digest("SHA-256", verified.bytes);
  const digest = btoa(String.fromCharCode(...new Uint8Array(hash)));
  const wake = h.ctx.storage.transactionSync(() => enqueueCI(h.board, verified.c, digest));
  for (const agent of wake) h.board.pump(agent);
  return new Response(null, { status: 204 });
}
