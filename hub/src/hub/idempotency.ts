// Client-side send/recycle idempotency keyed by `client_msg_id` across persisted SQLite rows and in-flight requests.

import type { ClientSendResult } from "./base";
import type { Hub } from "./hub";

/** How long committed client send responses are retained for `client_msg_id` deduplication (7 days). */
export const CLIENT_SEND_TTL_MS = 7 * 86_400_000;
/** Minimum interval between pruning expired `client_sends` rows on write (1 hour). */
const CLIENT_SEND_PRUNE_INTERVAL_MS = 3_600_000;

function replayClientSend(h: Hub, hit: ClientSendResult): Response {
  const headers = new Headers({
    "Content-Type": "application/json",
    "X-Agentix-Idempotent-Replay": "1",
  });
  const machine = hit.machine ?? h.board.machineOf(hit.session) ?? h.found.get(hit.session);
  if (machine) headers.set("X-Agentix-Machine", machine);
  return new Response(hit.body, { status: hit.status, headers });
}

function effectiveSessionFromBody(bodyText: string, fallbackSession: string): string {
  try {
    const parsed = JSON.parse(bodyText) as Record<string, unknown>;
    if (typeof parsed?.recycled_to === "string" && parsed.recycled_to) return parsed.recycled_to;
  } catch { /* non-JSON body */ }
  return fallbackSession;
}

/** Deduplicates a logical client send/recycle by `client_msg_id` across both persisted committed
 *  responses (SQLite `client_sends`, 7d TTL) and concurrent in-flight attempts (`clientSendInFlight`).
 *  Only committed 2xx responses are cached so transient 503/409 failures remain cleanly retryable. */
export async function withClientSendIdempotency(
  h: Hub,
  rawClientMsgId: string | null | undefined,
  sessionId: string,
  run: () => Promise<Response>,
): Promise<Response> {
  const clientMsgId = typeof rawClientMsgId === "string" ? rawClientMsgId.trim() : "";
  if (!clientMsgId) return run();

  while (true) {
    const now = h.board.now();
    const row = h.board.one("SELECT session, status, body, ts FROM client_sends WHERE id = ?", clientMsgId);
    if (row && now - Number(row.ts) < CLIENT_SEND_TTL_MS) {
      return replayClientSend(h, {
        status: Number(row.status),
        body: String(row.body),
        session: String(row.session),
      });
    }
    const existing = h.clientSendInFlight.get(clientMsgId);
    if (existing) {
      const settled = await existing;
      if (settled) return replayClientSend(h, settled);
      continue;
    }

    let resolveInFlight!: (result: ClientSendResult | null) => void;
    const promise = new Promise<ClientSendResult | null>((resolve) => {
      resolveInFlight = resolve;
    });
    h.clientSendInFlight.set(clientMsgId, promise);
    let settled: ClientSendResult | null = null;
    try {
      const resp = await run();
      if (!resp.ok) return resp;
      const bodyText = await resp.text();
      const effectiveSession = effectiveSessionFromBody(bodyText, sessionId);
      const savedAt = h.board.now();
      h.board.sql.exec(
        "INSERT OR REPLACE INTO client_sends (id, session, status, body, ts) VALUES (?, ?, ?, ?, ?)",
        clientMsgId,
        effectiveSession,
        resp.status,
        bodyText,
        savedAt,
      );
      if (savedAt - h.lastClientSendPrune >= CLIENT_SEND_PRUNE_INTERVAL_MS) {
        h.board.sql.exec("DELETE FROM client_sends WHERE ts < ?", savedAt - CLIENT_SEND_TTL_MS);
        h.lastClientSendPrune = savedAt;
      }
      settled = {
        status: resp.status,
        body: bodyText,
        session: effectiveSession,
        machine: resp.headers.get("X-Agentix-Machine") ?? undefined,
      };
      const headers = new Headers(resp.headers);
      headers.delete("Content-Length");
      return new Response(bodyText, { status: resp.status, statusText: resp.statusText, headers });
    } finally {
      h.clientSendInFlight.delete(clientMsgId);
      resolveInFlight(settled);
    }
  }
}
