import { describe, expect, it } from "vitest";
import { feedResponse } from "../src/feed";
import { memoryHub } from "./memory-hub";

function open(keepalive = 60_000) {
  const hub = memoryHub();
  const url = new URL("https://hub.test/v1/events");
  url.searchParams.set("since", String(hub.events.head()));
  url.searchParams.set("boot", hub.events.boot());
  const response = feedResponse(hub, url, keepalive);
  return { hub, url, reader: response.body!.getReader() };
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
    const { hub, reader } = open();
    hub.broadcastEvent({ type: "items", session: "a" });
    hub.broadcastEvent({ type: "state" });
    expect(await readEvents(reader, 2)).toEqual([{ type: "items", session: "a", seq: 1e12 }, { type: "state", seq: 1e12 + 1 }]);
    for (const feed of hub.feeds) feed.close(1001, "Going Away");
    expect(hub.feeds.size).toBe(0);
    expect((await reader.read()).done).toBe(true);
  });

  it("replays missed changes on reconnect and releases cancelled streams", async () => {
    const { hub, reader, url } = open();
    await reader.cancel();
    expect(hub.feeds.size).toBe(0);
    hub.broadcastEvent({ type: "state" });
    const next = feedResponse(hub, url).body!.getReader();
    expect(await readEvents(next, 1)).toEqual([{ type: "state", seq: 1e12 }]);
    await next.cancel();
    expect(hub.feeds.size).toBe(0);
  });

  it("sends its own keepalive", async () => {
    const { hub, reader } = open(5);
    expect(await readEvents(reader, 1)).toEqual([": ping"]);
    for (const feed of hub.feeds) feed.close(1001, "Going Away");
    expect(hub.feeds.size).toBe(0);
  });
});
