// APNs notification payload builders for the Agentix runner.
// Delivery and cross-machine badge summation happen in hub (hub/src/push.ts, POST /sync/push).

export interface AlertPayloadOptions {
  title: string;
  body: string;
  subtitle?: string | null;
  threadId?: string | null;
  category?: string | null;
  interruptionLevel?: string | null;
  badge?: number | null;
  sound?: string | null;
  userInfo?: Record<string, unknown> | null;
}

export function buildAlertPayload(opts: AlertPayloadOptions): Record<string, unknown> {
  const alert: Record<string, unknown> = {
    title: String(opts.title || ""),
    body: String(opts.body || ""),
  };
  if (opts.subtitle) alert.subtitle = String(opts.subtitle);
  const aps: Record<string, unknown> = { alert };
  const sound = opts.sound === undefined ? "default" : opts.sound;
  if (sound) aps.sound = sound;
  if (opts.threadId) aps["thread-id"] = String(opts.threadId);
  if (opts.category) aps.category = String(opts.category);
  const interruptionLevel = opts.interruptionLevel === undefined ? "active" : opts.interruptionLevel;
  if (interruptionLevel) aps["interruption-level"] = String(interruptionLevel);
  if (opts.badge !== undefined && opts.badge !== null) {
    aps.badge = Math.max(0, Math.trunc(opts.badge));
  }
  if (opts.userInfo && opts.userInfo.sender) {
    // The app's notification service extension draws the sender's mark (a communication notification).
    aps["mutable-content"] = 1;
  }
  const payload: Record<string, unknown> = { aps };
  if (opts.userInfo) {
    for (const [k, v] of Object.entries(opts.userInfo)) {
      if (k !== "aps" && v !== undefined && v !== null) payload[k] = v;
    }
  }
  return payload;
}

/** Build an APNs silent background push payload to clear a session's notifications.
 *  Per Apple's APNs spec for apns-push-type: background, aps contains only content-available: 1. */
export function buildBackgroundClearPayload(
  sessionId: string | string[],
  badge?: number | null,
  extraSessionIds?: string[] | null,
): Record<string, unknown> {
  const rawItems = Array.isArray(sessionId) ? [...sessionId] : [sessionId];
  if (extraSessionIds) rawItems.push(...extraSessionIds);
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const item of rawItems) {
    const val = String(item || "").trim();
    if (val && !seen.has(val)) {
      seen.add(val);
      ids.push(val);
    }
  }
  const payload: Record<string, unknown> = {
    aps: { "content-available": 1 },
    swarm_clear: ids.length === 1 ? ids[0] : ids,
  };
  if (badge !== undefined && badge !== null) {
    payload.swarm_badge = Math.max(0, Math.trunc(badge));
  }
  return payload;
}
