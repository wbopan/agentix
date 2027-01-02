import type { WebSocket } from "ws";
import type { Hub } from "./hub";

export interface EventFeed {
  localNotifications?: boolean;
  send(text: string): void;
  close(code: number, reason: string): void;
}

/** Replay and subscribe in the same turn so live events cannot overtake the replay. */
function subscribe(hub: Hub, url: URL, feed: EventFeed): void {
  const since = Number(url.searchParams.get("since") ?? -1);
  const missed = hub.events.since(Number.isFinite(since) ? since : -1, url.searchParams.get("boot") ?? "");
  const replay = missed ?? [hub.events.reset()];
  for (let i = 0; i < replay.length;) {
    let text = "";
    while (i < replay.length && text.length < 256 * 1024) text += replay[i++];
    feed.send(text);
  }
  hub.feeds.add(feed);
  hub.trace("feed_open", { feeds: hub.feeds.size, since, missed: missed?.length ?? null });
}

function unsubscribe(hub: Hub, feed: EventFeed): void {
  if (hub.feeds.delete(feed)) hub.trace("feed_close", { feeds: hub.feeds.size });
}

export function socketFeed(hub: Hub, url: URL, socket: WebSocket): void {
  const feed: EventFeed = {
    send: text => socket.send(JSON.stringify({ e: text })),
    close: (code, reason) => socket.close(code, reason),
  };
  socket.on("close", () => unsubscribe(hub, feed));
  socket.on("error", () => unsubscribe(hub, feed));
  socket.on("message", (data, binary) => {
    if (!binary && data.toString() === "ping") socket.send("pong");
  });
  socket.send(JSON.stringify({ h: 200, headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" } }));
  subscribe(hub, url, feed);
}

export function feedResponse(hub: Hub, url: URL, keepaliveMs = 15_000): Response {
  const encoder = new TextEncoder();
  let timer: ReturnType<typeof setInterval>;
  let feed: EventFeed;
  const finish = () => {
    clearInterval(timer);
    unsubscribe(hub, feed);
  };
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      feed = {
        localNotifications: url.searchParams.get("notifications") === "mac",
        send: text => controller.enqueue(encoder.encode(text)),
        close() { finish(); controller.close(); },
      };
      subscribe(hub, url, feed);
      // An opt-in barrier after replay (or reset), including when there was nothing to replay.
      if (url.searchParams.get("resume") === "1") feed.send(": caught-up\n\n");
      timer = setInterval(() => feed.send(": ping\n\n"), keepaliveMs);
    },
    cancel: finish,
  });
  // Avoid proxy compression and buffering of an indefinitely open response.
  return new Response(stream, { headers: {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache, no-transform",
    "X-Accel-Buffering": "no",
    "X-Agentix-APNs": hub.apnsTopic || "off",
  } });
}
