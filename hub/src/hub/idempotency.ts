// Client-side send/recycle idempotency keyed by `client_msg_id` across persisted SQLite rows and in-flight requests.

import type { Row } from "../board";
import { json, type ClientSendResult } from "./base";
import type { Hub } from "./hub";

/** How long committed client send responses are retained for `client_msg_id` deduplication (7 days). */
export const CLIENT_SEND_TTL_MS = 7 * 86_400_000;
/** Minimum interval between pruning expired `client_sends` rows on write (1 hour). */
const CLIENT_SEND_PRUNE_INTERVAL_MS = 3_600_000;

export interface ClientSendFingerprintInput {
  op: "messages" | "recycle";
  sessionId: string;
  home?: Row;
  text?: string | null;
  invert?: boolean | null;
  attachments?: Array<{ name?: string | null; mime?: string | null; data: string }> | null;
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/** Pure synchronous SHA-256 hex digest (zero async yield before claiming `clientSendInFlight`). */
function sha256HexSync(input: string): string {
  const bytes = new TextEncoder().encode(input);
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const buf = new Uint8Array(paddedLen);
  buf.set(bytes);
  buf[bytes.length] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
  let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
  const w = new Uint32Array(64);
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));

  for (let off = 0; off < paddedLen; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(off + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0;
      d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7].map((n) => n.toString(16).padStart(8, "0")).join("");
}

function replayClientSend(h: Hub, hit: ClientSendResult): Response {
  const headers = new Headers({
    "Content-Type": "application/json",
    "X-Agentix-Idempotent-Replay": "1",
  });
  const machine = hit.machine ?? h.board.machineOf(hit.session) ?? h.found.get(hit.session);
  if (machine) headers.set("X-Agentix-Machine", machine);
  return new Response(hit.body, { status: hit.status, headers });
}

function conflictResponse(): Response {
  return json({ error: "client_msg_id already used for a different request" }, 409);
}

function effectiveSessionFromBody(bodyText: string, fallbackSession: string): string {
  try {
    const parsed = JSON.parse(bodyText) as Record<string, unknown>;
    if (typeof parsed?.recycled_to === "string" && parsed.recycled_to) return parsed.recycled_to;
  } catch { /* non-JSON body */ }
  return fallbackSession;
}

/** Resolves a stable target scope so retries against either the pre-recycle or post-recycle
 *  session ID of the same board agent share one scope, while different sessions/agents conflict. */
function resolveIdempotencyScope(h: Hub, sessionId: string, home?: Row): string {
  if (home?.name) return `agent:${String(home.name)}`;
  const active = h.board.bySession(sessionId);
  if (active?.name) return `agent:${String(active.name)}`;
  const retired = h.board.activeSessionForRetired(sessionId);
  if (retired?.agent) return `agent:${retired.agent}`;
  const named = h.board.agent(sessionId);
  if (named?.name) return `agent:${String(named.name)}`;
  return `session:${sessionId}`;
}

function buildFingerprint(h: Hub, input: ClientSendFingerprintInput): string {
  const scope = resolveIdempotencyScope(h, input.sessionId, input.home);
  const canonical = input.op === "messages"
    ? {
        op: "messages",
        text: input.text ?? "",
        invert: Boolean(input.invert),
        attachments: (input.attachments ?? []).map((a) => ({
          name: a.name ?? "",
          mime: a.mime ?? "",
          data: a.data,
        })),
      }
    : {
        op: "recycle",
        text: input.text ?? "",
      };
  return `${input.op}:${scope}:${sha256HexSync(JSON.stringify(canonical))}`;
}

const PERSIST_OUTCOME_HEADER = "X-Agentix-Persist-Outcome";

function stripInternalHeaders(resp: Response): Response {
  if (!resp.headers.has(PERSIST_OUTCOME_HEADER)) return resp;
  const headers = new Headers(resp.headers);
  headers.delete(PERSIST_OUTCOME_HEADER);
  return new Response(resp.body, { status: resp.status, statusText: resp.statusText, headers });
}

function saveAndPrune(
  h: Hub,
  clientMsgId: string,
  session: string,
  fingerprint: string,
  status: number,
  body: string,
  savedAt: number,
): void {
  h.board.sql.exec(
    "INSERT OR REPLACE INTO client_sends (id, session, fingerprint, status, body, ts) VALUES (?, ?, ?, ?, ?, ?)",
    clientMsgId,
    session,
    fingerprint,
    status,
    body,
    savedAt,
  );
  if (savedAt - h.lastClientSendPrune >= CLIENT_SEND_PRUNE_INTERVAL_MS) {
    h.board.sql.exec("DELETE FROM client_sends WHERE ts < ?", savedAt - CLIENT_SEND_TTL_MS);
    h.lastClientSendPrune = savedAt;
  }
}

/** Deduplicates a logical client send/recycle by `client_msg_id` across both concurrent in-flight
 *  attempts (`clientSendInFlight`) and persisted SQLite records (`client_sends`, 7d TTL).
 *  Validates operation, target scope, and payload digest (returning 409 on conflict), awaits any
 *  in-flight matching request before reading persisted fallback rows, protects post-2xx-head
 *  stream-loss windows (including unconfirmed recycles without fabricating 200), and never caches
 *  ordinary non-2xx failures. */
export async function withClientSendIdempotency(
  h: Hub,
  rawClientMsgId: string | null | undefined,
  input: ClientSendFingerprintInput,
  run: () => Promise<Response>,
): Promise<Response> {
  const clientMsgId = typeof rawClientMsgId === "string" ? rawClientMsgId.trim() : "";
  if (!clientMsgId) return stripInternalHeaders(await run());

  const fingerprint = buildFingerprint(h, input);

  while (true) {
    // Check in-flight FIRST so concurrent retries await the full response instead of reading
    // an intermediate fallback row written between a 2xx head and a slow streamed body.
    const existing = h.clientSendInFlight.get(clientMsgId);
    if (existing) {
      if (existing.fingerprint !== fingerprint) return conflictResponse();
      const settled = await existing.promise;
      if (settled) return replayClientSend(h, settled);
      continue;
    }

    const now = h.board.now();
    const row = h.board.one(
      "SELECT session, fingerprint, status, body, ts FROM client_sends WHERE id = ?",
      clientMsgId,
    );
    if (row && now - Number(row.ts) < CLIENT_SEND_TTL_MS) {
      if (String(row.fingerprint) !== fingerprint) return conflictResponse();
      const rowStatus = Number(row.status);
      const rowSession = String(row.session);
      if (rowStatus >= 500) {
        // An earlier recycle accepted a 200 head but lost its body stream before Hub saw newSid.
        // If the session has since retired to a confirmed active session, upgrade and replay 200.
        const moved = h.board.activeSessionForRetired(rowSession);
        if (moved && moved.sessionId !== rowSession) {
          const recoveredBody = JSON.stringify({
            ok: true,
            recycled_to: moved.sessionId,
            agent: moved.agent,
            already_recycled: true,
          });
          h.board.sql.exec(
            "UPDATE client_sends SET session = ?, status = 200, body = ? WHERE id = ?",
            moved.sessionId,
            recoveredBody,
            clientMsgId,
          );
          return replayClientSend(h, {
            status: 200,
            body: recoveredBody,
            session: moved.sessionId,
            fingerprint,
          });
        }
      }
      return replayClientSend(h, {
        status: rowStatus,
        body: String(row.body),
        session: rowSession,
        fingerprint,
      });
    }

    let resolveInFlight!: (result: ClientSendResult | null) => void;
    const promise = new Promise<ClientSendResult | null>((resolve) => {
      resolveInFlight = resolve;
    });
    h.clientSendInFlight.set(clientMsgId, { fingerprint, promise });
    let settled: ClientSendResult | null = null;
    try {
      const resp = await run();
      const persistUnconfirmed = resp.headers.get(PERSIST_OUTCOME_HEADER) === "1";
      if (!resp.ok && !persistUnconfirmed) return resp;

      const savedAt = h.board.now();
      const machine = resp.headers.get("X-Agentix-Machine") ?? undefined;
      if (persistUnconfirmed) {
        const bodyText = await resp.text();
        saveAndPrune(h, clientMsgId, input.sessionId, fingerprint, resp.status, bodyText, savedAt);
        settled = {
          status: resp.status,
          body: bodyText,
          session: input.sessionId,
          fingerprint,
          machine,
        };
        const headers = new Headers(resp.headers);
        headers.delete(PERSIST_OUTCOME_HEADER);
        headers.delete("Content-Length");
        return new Response(bodyText, { status: resp.status, statusText: resp.statusText, headers });
      }

      const fallbackBody = JSON.stringify({ ok: true });
      // Persist immediately on 2xx head before awaiting streamed body: runner and board
      // have already accepted the request, so a lost response stream must not allow re-dispatch.
      saveAndPrune(h, clientMsgId, input.sessionId, fingerprint, resp.status, fallbackBody, savedAt);
      settled = {
        status: resp.status,
        body: fallbackBody,
        session: input.sessionId,
        fingerprint,
        machine,
      };

      let bodyText: string;
      try {
        bodyText = await resp.text();
      } catch (e) {
        // The runner already accepted the 2xx request and the fallback record is committed.
        // Return a clean retryable 502 so clients retry and receive the deduplicated 2xx replay.
        const msg = e instanceof Error ? e.message : String(e);
        return json({ error: msg || "response stream lost" }, 502);
      }
      const effectiveSession = effectiveSessionFromBody(bodyText, input.sessionId);
      h.board.sql.exec(
        "UPDATE client_sends SET session = ?, body = ? WHERE id = ?",
        effectiveSession,
        bodyText,
        clientMsgId,
      );
      settled = {
        status: resp.status,
        body: bodyText,
        session: effectiveSession,
        fingerprint,
        machine,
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
