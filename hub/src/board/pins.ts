// The pin tree: `toplevel` pins and at most one level of children under them, ordered by `pin_order`.

import type { Board } from "./board";
import { PIN_STEP, refuse, type Row } from "./base";
import { avoidSiblingCollisions, avoidSiblingCollisionsBatch, clearAutoColor } from "./look";

export function nextPinOrder(b: Board, host: string): number {
  const max = Number(b.one("SELECT coalesce(max(pin_order), 0) AS m FROM agents WHERE pin = ?", host)?.m) || 0;
  return max + PIN_STEP;
}

/** Resolves a pin target string ("none" | "toplevel" | "<host>") and enforces the 1-layer invariant. */
export function resolvePinTarget(b: Board, selfName: string, rawTarget: unknown): string {
  const cleaned = String(rawTarget ?? "").trim().replace(/^@/, "");
  if (selfName === b.link.homeAgent?.() && cleaned.toLowerCase() !== "toplevel") refuse("the home agent is permanently pinned");
  if (!cleaned || cleaned.toLowerCase() === "none") return "none";
  if (cleaned.toLowerCase() === "toplevel") return "toplevel";
  const host = b.existing(cleaned);
  if (host.name === b.link.homeAgent?.()) return "toplevel";
  if (host.name === selfName) refuse("an agent cannot be pinned under itself");
  if (host.archived_at || host.pin !== "toplevel") {
    refuse(`${host.name} is not pinned at top level; only top-level pinned agents can host children (max 1 nesting level)`);
  }
  return String(host.name);
}

/** App Pin only. Resolve against the same board that commits the move. A stale menu or
 *  duplicate request must not override a manual move. Hosts without a session have no row. */
export function pinByCreator(b: Board, a: Row): Row {
  // An archived row may still carry an old pin. It must reach writePin to reopen.
  if (!a.archived_at && a.pin !== "none") {
    if (a.pin === "toplevel") return a;
    const host = b.agent(a.pin);
    if (host?.pin === "toplevel" && !host.archived_at && host.name !== b.link.homeAgent?.()) return a;
  }
  const creator = a.spawned_by ? b.agent(a.spawned_by) : undefined;
  if (creator?.session_id && !creator.archived_at && creator.pin === "toplevel" && creator.name !== b.link.homeAgent?.()) {
    return b.setPin(a.name, creator.name).agent;
  }
  if (creator?.session_id && !creator.archived_at && creator.pin !== "none" && creator.pin !== "toplevel") {
    const host = b.agent(creator.pin);
    if (host?.session_id && !host.archived_at && host.pin === "toplevel") {
      // Only two levels: insert immediately after the creator in its group.
      const rows = b.all("SELECT name, pin_order FROM agents WHERE pin = ? ORDER BY pin_order, name", host.name);
      const index = rows.findIndex(r => r.name === creator.name) + 1;
      if (index === rows.length) return b.setPin(a.name, host.name).agent;
      const left = Number(creator.pin_order), right = Number(rows[index].pin_order);
      let order = left + (right - left) / 2;
      if (!(left < order && order < right)) {
        rankPins(b, rows.map(r => r.name));
        order = (index + 0.5) * PIN_STEP;
      }
      return b.setPin(a.name, host.name, order).agent;
    }
  }
  const first = b.one("SELECT min(pin_order) AS m FROM agents WHERE pin = 'toplevel' AND name != ?", b.link.homeAgent?.() ?? "")?.m;
  const order = first == null ? PIN_STEP : first > 0 ? first / 2 : first - PIN_STEP;
  return b.setPin(a.name, "toplevel", order).agent;
}

/** Sets an agent's pin state (`none` | `toplevel` | `<host>`), enforcing max-1 nesting and cascading
 *  children up to `toplevel` tail when a `toplevel` host is unpinned or demoted. */
export function setPin(b: Board, name: string, target: unknown, order?: number): { agent: Row; promoted: string[] } {
  return writePin(b, name, target, order)();
}

/** Apply the tree change now. Archive publishes the new tree only after its transaction commits. */
export function writePin(b: Board, name: string, target: unknown, order?: number) {
  const a = b.existing(name);
  const resolved = resolvePinTarget(b, String(a.name), target);
  if (a.name === b.link.homeAgent?.()) {
    if (resolved !== "toplevel" || order !== undefined) refuse("the home agent is permanently pinned");
    order = 0;
  }
  const promoted: string[] = [];

  if (a.pin === "toplevel" && resolved !== "toplevel") {
    const children = b.all("SELECT name FROM agents WHERE pin = ? ORDER BY pin_order ASC, name ASC", a.name);
    if (children.length) {
      let nextOrd = nextPinOrder(b, "toplevel");
      for (const child of children) {
        b.sql.exec(
          "UPDATE agents SET pin = 'toplevel', pin_order = ?, pin_folded = 0 WHERE name = ?",
          nextOrd, child.name,
        );
        promoted.push(String(child.name));
        nextOrd += PIN_STEP;
      }
    }
  }

  const prevPin = String(a.pin || "none");
  if (resolved === "none") {
    b.sql.exec("UPDATE agents SET pin = 'none', pin_order = 0, pin_folded = 0 WHERE name = ?", a.name);
  } else {
    const pinOrder = typeof order === "number" && Number.isFinite(order)
      ? order
      : (a.pin === resolved && Number(a.pin_order) > 0 ? Number(a.pin_order) : nextPinOrder(b, resolved));
    const pinFolded = resolved === "toplevel" ? Number(a.pin_folded) : 0;
    b.sql.exec(
      "UPDATE agents SET stopped_at = CASE WHEN archived_at > 0 THEN 0 ELSE stopped_at END, closed_at = CASE WHEN archived_at > 0 THEN NULL ELSE closed_at END, archived_at = 0, pin = ?, pin_order = ?, pin_folded = ? WHERE name = ?",
      resolved, pinOrder, pinFolded, a.name,
    );
  }
  return () => {
    if (prevPin !== resolved) {
      if (resolved === "none") clearAutoColor(b, String(a.name));
      else avoidSiblingCollisions(b, String(a.name));
    }
    if (promoted.length) avoidSiblingCollisionsBatch(b, promoted, "toplevel");
    b.names();
    b.link.onPinsChanged?.();
    return { agent: b.agent(a.name)!, promoted };
  };
}

/** Reorders all siblings under `host` (`"toplevel"` or a `toplevel` agent id/name/session) with step 1000. */
export function reorderPins(b: Board, host: unknown, order: unknown): { host: string; order: string[] } {
  const rawHost = String(host ?? "").trim().replace(/^@/, "");
  let resolvedHost: string;
  if (!rawHost || rawHost.toLowerCase() === "toplevel") {
    resolvedHost = "toplevel";
  } else {
    const h = b.existing(rawHost);
    if (h.archived_at || h.pin !== "toplevel") refuse(`${h.name} is not pinned at top level`);
    resolvedHost = String(h.name);
  }
  const members = b.all("SELECT name, session_id FROM agents WHERE pin = ? AND archived_at = 0 AND name != ? ORDER BY pin_order ASC, name ASC", resolvedHost, b.link.homeAgent?.() ?? "");
  const memberNames = new Set(members.map((m) => String(m.name)));
  const wanted = Array.isArray(order) ? order : [];
  const ordered: string[] = [];
  const seen = new Set<string>();
  for (const ref of wanted) {
    const found = b.find(ref);
    const n = found ? String(found.name) : "";
    if (found && n !== b.link.homeAgent?.() && !memberNames.has(n)) {
      refuse(`${n} is not pinned in this group`);
    }
    if (n && memberNames.has(n) && !seen.has(n)) {
      seen.add(n);
      ordered.push(n);
    }
  }
  for (const m of members) {
    const n = String(m.name);
    if (!seen.has(n)) {
      seen.add(n);
      ordered.push(n);
    }
  }
  rankPins(b, ordered);
  b.link.onPinsChanged?.();
  return { host: resolvedHost, order: ordered };
}

export function rankPins(b: Board, ordered: string[]): void {
  for (let i = 0; i < ordered.length; i++) {
    b.sql.exec("UPDATE agents SET pin_order = ? WHERE name = ?", (i + 1) * PIN_STEP, ordered[i]);
  }
}

/** Updates server-synced `pin_folded` on a `toplevel` pinned host and pushes updated `notify` flags. */
export function setPinFolded(b: Board, name: string, folded: boolean): Row {
  const a = b.existing(name);
  const next = a.pin === "toplevel" && folded ? 1 : 0;
  if (Number(a.pin_folded) !== next) {
    b.sql.exec("UPDATE agents SET pin_folded = ? WHERE name = ?", next, a.name);
    b.names();
    b.link.onPinsChanged?.();
  }
  return b.agent(a.name)!;
}

/** Whether an agent is eligible for APNs pushes and app badge count (pinned & unfolded). */
export function notifiable(b: Board, a: Row | undefined): boolean {
  if (!a || a.archived_at) return false;
  if (a.pin === "toplevel") return true;
  if (a.pin && a.pin !== "none") {
    const host = b.agent(String(a.pin));
    return b.policies.notifyChildren && Boolean(host && !host.archived_at && host.pin === "toplevel" && !host.pin_folded);
  }
  return false;
}

/** Push gate by conversation session id. */
export function notifiableBySession(b: Board, sid: string | undefined): boolean {
  if (!sid) return false;
  return b.notifiable(b.bySession(sid));
}

/** All pinned agents (`toplevel` first, then children), ordered by `pin_order ASC, name ASC`. */
export function pinnedAgents(b: Board): Row[] {
  return b.all(
    `SELECT * FROM agents WHERE pin != 'none' AND archived_at = 0
     ORDER BY CASE WHEN name = ? THEN 0 WHEN pin = 'toplevel' THEN 1 ELSE 2 END, pin_order ASC, name ASC`,
    b.link.homeAgent?.() ?? "",
  );
}
