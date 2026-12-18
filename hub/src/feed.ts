// The app's stream of changes (GET /v1/events), held by the Worker rather than the Hub object.
//
// A request open inside a Durable Object keeps it awake and billed for as long as it lasts, and the Mac app keeps
// this stream open all day: the Hub was awake 23 to 24 hours a day (2026-12-02). So the Worker answers the app and
// takes the changes from the Hub over a WebSocket the Hub accepts as hibernatable: the Hub then wakes only for what
// the runners send and sleeps in between. The Hub sends:
//
//   {"h": status, "headers": {...}}   the stream began (the app gets this status and headers)
//   {"e": text}                       whole events, numbered by the Hub for every machine (src/events.ts)
//
// The Hub closing the socket ends the app's stream, and the app connects again. The runners' keepalives are not
// forwarded (each would wake the Hub); this side sends its own.

import { say } from "./text";

const KEEPALIVE_MS = 15_000;
const HEAD_TIMEOUT_MS = 45_000;

export interface FeedSocket {
  accept?(): void;
  addEventListener(type: "message" | "close" | "error", listener: (event: any) => void): void;
  close(code?: number, reason?: string): void;
}

/** The app's response for a feed socket the Hub accepted: waits for the head, then streams numbered events. */
export function feedResponse(ws: FeedSocket, keepaliveMs = KEEPALIVE_MS): Promise<Response> {
  ws.accept?.();
  const encoder = new TextEncoder();
  let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
  let closed = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  const early: Uint8Array[] = [];

  const enqueue = (bytes: Uint8Array) => {
    if (closed) return;
    if (!controller) return void early.push(bytes);
    try { controller.enqueue(bytes); } catch { finish(); }
  };
  const finish = () => {
    if (closed) return;
    closed = true;
    clearInterval(timer);
    try { controller?.close(); } catch { /* already closed */ }
    try { ws.close(1000, "done"); } catch { /* already closed */ }
  };

  return new Promise<Response>((resolve) => {
    let headed = false;
    const fail = (status: number, error: string) => {
      if (headed) return finish();
      headed = true;
      finish();
      resolve(Response.json({ error }, { status }));
    };
    const giveUp = setTimeout(() => fail(504, "no answer"), HEAD_TIMEOUT_MS);
    ws.addEventListener("message", (event) => {
      const m = JSON.parse(typeof event.data === "string" ? event.data : new TextDecoder().decode(event.data));
      if (m.h !== undefined) {
        clearTimeout(giveUp);
        if (headed) return;
        headed = true;
        if (m.h < 200 || m.h >= 300) {
          finish();
          return resolve(new Response(null, { status: m.h, headers: m.headers }));
        }
        const stream = new ReadableStream<Uint8Array>({
          start: (c) => {
            controller = c;
            for (const bytes of early.splice(0)) c.enqueue(bytes);
            timer = setInterval(() => enqueue(encoder.encode(": ping\n\n")), keepaliveMs);
          },
          cancel: () => finish(),
        });
        // no-transform: Cloudflare (a Worker's own answers, a cloudflared tunnel to the Node host) compresses an
        // answer a browser accepts compressed, and holds a stream back until it ends to do so.
        const headers = new Headers(m.headers);
        headers.set("Cache-Control", "no-cache, no-transform");
        headers.set("X-Accel-Buffering", "no");
        resolve(new Response(stream, { status: m.h, headers }));
      } else if (m.e !== undefined) {
        enqueue(encoder.encode(m.e));
      }
    });
    ws.addEventListener("close", () => { clearTimeout(giveUp); fail(503, say("机器离线", "machine offline")); });
    ws.addEventListener("error", () => { clearTimeout(giveUp); fail(503, say("机器离线", "machine offline")); });
  });
}
