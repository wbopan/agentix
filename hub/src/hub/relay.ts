// HTTP over a runner's WebSocket: the app's requests carried to a machine, and the machine's stream of changes followed.

import { decodeHttpBody, tunnelLogPath, type TunnelMessage } from "@agentix/protocol";
import type { Hub, Target } from "./hub";
import { FEED, json, type RunnerState } from "./base";

const GET_HEAD_MS = 45_000;

/** A runner's message about a request it answers; `z` marks a deflated answer (on its head and each piece of body). */


export function toBase64(bytes: Uint8Array): string {
  let text = "";
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
}


/** One request made to a machine's runner; the answer streams back as it arrives. */
export function carry(h: Hub, socket: Target, method: string, path: string, contentType: string | null, sent: Uint8Array, copied: () => Response, headers?: Headers): Promise<Response> {
  const id = ++h.tunnelId;
  const started = Date.now();
  const machine = h.machine(socket);
  const timedOut = () => {
    const detail = { machine, id, method, path: tunnelLogPath(path), ms: Date.now() - started };
    h.trace("no_answer", detail);
    console.warn("no_answer", JSON.stringify(detail));
    return json({ error: "runner request timed out" }, 504);
  };
  if ("request" in socket) {
    const forwarded: Record<string, string> = {};
    if (sent.length) forwarded["content-type"] = contentType || "application/json";
    for (const key of ["range", "if-none-match"]) {
      const value = headers?.get(key);
      if (value) forwarded[key] = value;
    }
    const controller = new AbortController();
    const result = socket.request(method, path, forwarded, sent, controller);
    if (method !== "GET") return result;
    return new Promise<Response>((resolve, reject) => {
      const timer = setTimeout(() => {
        resolve(timedOut());
        controller.abort();
      }, GET_HEAD_MS);
      result.then(resolve, reject).finally(() => clearTimeout(timer));
    });
  }
  const traced = !path.startsWith("/v1/telemetry");
  const size = 256 * 1024;
  const chunks = Math.ceil(sent.length / size);
  const range = headers?.get("Range");
  const validator = headers?.get("If-None-Match");
  try {
    socket.send(JSON.stringify({ type: "http", id, method, path, content_type: contentType, chunks, z: 1, binary: 1,
      ...(range ? { range } : {}), ...(validator ? { if_none_match: validator } : {}) }));
    for (let i = 0; i < chunks; i++) socket.send(JSON.stringify({ type: "http_data", id, data: toBase64(sent.subarray(i * size, (i + 1) * size)) }));
  } catch {
    h.webSocketClose(socket);
    return Promise.resolve(copied());
  }
  return new Promise<Response>((resolve) => {
    const tunnel = { socket, answered: false, head: (_: Response, _z?: boolean) => {}, body: null as ReadableStreamDefaultController<Uint8Array> | null };
    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => { tunnel.body = controller; },
      cancel: () => {
        h.tunnels.delete(id);
        try { socket.send(JSON.stringify({ type: "http_abort", id })); } catch { /* the runner is gone too */ }
      },
    });
    // A slow GET says nothing about other requests on this socket. Only the heartbeat check in live()
    // can declare an open connection silent. Writes may legitimately take minutes to start an engine.
    const deadline = method !== "GET" ? undefined : setTimeout(() => {
      h.tunnels.delete(id);
      resolve(timedOut());
      if (h.live(machine, socket) === socket) {
        try { socket.send(JSON.stringify({ type: "http_abort", id })); } catch { /* gone */ }
      }
    }, GET_HEAD_MS);
    tunnel.head = (response, z) => {
      if (tunnel.answered) return;
      tunnel.answered = true;
      clearTimeout(deadline);
      if (traced) h.trace("v1", { machine, method, path: tunnelLogPath(path), status: response.status, ms: Date.now() - started });
      if (response.status === 204 || response.status === 304) {
        tunnel.body = null;
        return resolve(response);
      }
      // A runner that was asked to (`z` on the request) sends the answer deflated: it is inflated here.
      const body = z ? stream.pipeThrough(new DecompressionStream("deflate-raw")) : stream;
      resolve(new Response(body, response));
    };
    h.tunnels.set(id, tunnel);
  });
}

/** Follows a machine's stream of changes from where this object last stopped on it (src/events.ts). The runner
 *  sends it undeflated: one deflate stream would not outlive this object's hibernation between two changes. */
export function follow(h: Hub, ws: WebSocket): void {
  const machine = h.ctx.getTags(ws)[0];
  const state = (ws.deserializeAttachment() as RunnerState | null) ?? {};
  if (state.events !== undefined) try { ws.send(JSON.stringify({ type: "http_abort", id: state.events })); } catch { /* gone */ }
  h.events.ended(machine);
  h.decoders.delete(machine);
  const id = 1e9 + Math.floor(Math.random() * 2 ** 50);
  try {
    ws.send(JSON.stringify({ type: "http", id, method: "GET", path: h.events.path(machine), content_type: null, chunks: 0 }));
    ws.serializeAttachment({ ...state, events: id } satisfies RunnerState);
  } catch { /* gone */ }
}

/** A piece of a machine's stream of changes: numbered and passed to every app watching. */
export function followed(h: Hub, ws: WebSocket, m: TunnelMessage): void {
  const machine = h.ctx.getTags(ws)[0];
  if (m.type === "http_body") {
    let decoder = h.decoders.get(machine);
    if (!decoder) h.decoders.set(machine, (decoder = new TextDecoder()));
    const blocks = h.events.take(machine, decoder.decode(Uint8Array.from(atob(m.data!), (c) => c.charCodeAt(0)), { stream: true }));
    const text = blocks.join("");
    if (!text) return;
    if (blocks.some((b) => {
      if (!b.startsWith("data: ")) return false;
      try {
        const t = (JSON.parse(b.slice(6)) as { type?: unknown }).type;
        return t === "progress" || t === "state";
      } catch {
        return false;
      }
    })) {
      h.boardLiveGen += 1;
      h.boardLiveInFlight = undefined;
      h.boardLiveAt = 0;
    }
    for (const feed of h.ctx.getWebSockets(FEED)) {
      try { feed.send(JSON.stringify({ e: text })); } catch { /* the client disconnected */ }
    }
  } else if (m.type === "http_head" && m.status !== 200) {
    h.trace("follow_failed", { machine, status: m.status });
  } else if (m.type === "http_end") {
    // The runner ends its stream every 10 minutes; a failed one is asked again a little later.
    if (m.error) h.trace("follow_failed", { machine, error: m.error });
    setTimeout(() => {
      if (h.ctx.getWebSockets(machine).pop() === ws && (ws.deserializeAttachment() as RunnerState | null)?.events === m.id) follow(h, ws);
    }, m.error ? 5000 : 1000);
  }
}

function enqueue(body: ReadableStreamDefaultController<Uint8Array> | null, data: Uint8Array): void {
  try { body?.enqueue(data); } catch { /* the reader closed before this frame arrived */ }
}

export function binaryBody(h: Hub, ws: WebSocket, data: ArrayBuffer): void {
  const frame = decodeHttpBody(data);
  if (!frame) return;
  if (frame.ack) {
    try { ws.send('{"type":"http_ack"}'); }
    catch { return h.webSocketClose(ws); }
  }
  const tunnel = h.tunnels.get(frame.id);
  if (tunnel?.socket === ws && tunnel.answered) enqueue(tunnel.body, frame.bytes);
}

export function tunneled(h: Hub, ws: WebSocket, m: TunnelMessage): void {
  const tunnel = h.tunnels.get(m.id);
  if (!tunnel) {
    if ((ws.deserializeAttachment() as RunnerState | null)?.events === m.id) followed(h, ws, m);
    return;
  }
  if (tunnel.socket !== ws) return;
  if (m.type === "http_head") tunnel.head(new Response(null, { status: m.status, headers: m.headers }), !!m.z);
  else if (m.type === "http_body") enqueue(tunnel.body, Uint8Array.from(atob(m.data!), (c) => c.charCodeAt(0)));
  else if (m.type === "http_end") {
    h.tunnels.delete(m.id);
    if (m.error) fail(h, tunnel, m.error, 502);
    else try { tunnel.body?.close(); } catch { /* the app already left */ }
  }
}

/** A request that cannot be answered in full. Before its status went out it gets an error status; after, its body
 *  is broken off as an error, never closed as if complete: a closed body ended a 200 halfway, and the app read the
 *  cut JSON as "isn't in the correct format" (96 chats a day failed to open, 2026-12-02, each time the runner's
 *  link dropped or a read failed mid-answer). */
export function fail(h: Hub, tunnel: { answered: boolean; head: (r: Response, z?: boolean) => void; body: ReadableStreamDefaultController<Uint8Array> | null }, error: string, status: number): void {
  if (!tunnel.answered) {
    tunnel.head(json({ error }, status));
    try { tunnel.body?.close(); } catch { /* the app already left */ }
  } else {
    try { tunnel.body?.error(new Error(error)); } catch { /* the app already left */ }
  }
}
