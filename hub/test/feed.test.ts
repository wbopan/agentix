import { describe, expect, it } from "vitest";
import { feedResponse, type FeedSocket } from "../src/feed";

const event = (data: object) => `data: ${JSON.stringify(data)}\n\n`;

/** The Worker's end of a feed socket: the test plays the Hub. */
function socket() {
  const listeners: Record<string, ((e: any) => void)[]> = { message: [], close: [], error: [] };
  let closed = false;
  const ws: FeedSocket = {
    accept() {},
    addEventListener(type, l) { listeners[type].push(l); },
    close() { closed = true; },
  };
  const send = (m: object) => listeners.message.forEach((l) => l({ data: JSON.stringify(m) }));
  const end = () => listeners.close.forEach((l) => l({}));
  return { ws, send, end, closed: () => closed };
}

async function readEvents(reader: ReadableStreamDefaultReader<Uint8Array>, n: number) {
  const dec = new TextDecoder();
  let text = "";
  const out: any[] = [];
  while (out.length < n) {
    const { value, done } = await reader.read();
    if (done) break;
    text += dec.decode(value, { stream: true });
    for (let e = text.indexOf("\n\n"); e >= 0; e = text.indexOf("\n\n")) {
      const chunk = text.slice(0, e);
      text = text.slice(e + 2);
      out.push(chunk.startsWith("data: ") ? JSON.parse(chunk.slice(6)) : chunk);
    }
  }
  return out;
}

describe("feedResponse", () => {
  it("streams the Hub's numbered events as they come", async () => {
    const s = socket();
    const pending = feedResponse(s.ws, 60_000);
    s.send({ h: 200, headers: { "content-type": "text/event-stream" } });
    const reader = (await pending).body!.getReader();
    s.send({ e: event({ type: "items", session: "a", seq: 1e12 }) + event({ type: "state", seq: 1e12 + 1 }) });
    expect(await readEvents(reader, 2)).toEqual([{ type: "items", session: "a", seq: 1e12 }, { type: "state", seq: 1e12 + 1 }]);
    s.end();
    expect((await reader.read()).done).toBe(true);
  });

  it("passes on a failed head, and a socket that closes first is the machine being offline", async () => {
    const s = socket();
    const pending = feedResponse(s.ws, 60_000);
    s.send({ h: 404, headers: {} });
    expect((await pending).status).toBe(404);
    expect(s.closed()).toBe(true);
    const t = socket();
    const offline = feedResponse(t.ws, 60_000);
    t.end();
    expect((await offline).status).toBe(503);
  });

  it("sends its own keepalive", async () => {
    const s = socket();
    const pending = feedResponse(s.ws, 5);
    s.send({ h: 200, headers: {} });
    const reader = (await pending).body!.getReader();
    expect(await readEvents(reader, 1)).toEqual([": ping"]);
    s.end();
  });
});
