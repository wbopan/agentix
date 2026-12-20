import WebSocket from "ws";

// This is the only frame allowed after the runner seals ingress and flushes state.
// Never enqueue it for another connection.
export async function acknowledgeHandoff(ws: WebSocket | null): Promise<void> {
  if (!ws || ws.readyState !== WebSocket.OPEN) throw new Error("Handoff socket closed before acknowledgement");
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Handoff acknowledgement timed out")), 5000);
    ws.send(JSON.stringify({ type: "handed_off" }), error => {
      clearTimeout(timer);
      if (error) reject(error);
      else resolve();
    });
  });
  ws.close(1000);
}
