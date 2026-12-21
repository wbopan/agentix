// Agent badge selection: automatic glyph ranking, sibling-aware color/glyph collision avoidance for
// pinned groups, and preservation of manually chosen marks across renames, brief updates and repinning.

import { AUTO_COLORS, GLYPHS, autoColor, badgeHash, rankGlyphs } from "../badges";
import type { Board } from "./board";
import type { Row } from "./base";

export interface StoredLook {
  shape?: string;
  color?: string;
  manualShape?: boolean;
  manualColor?: boolean;
}

const SIBLING_GLYPH_RATIO = 0.72;

export function parseLook(raw: unknown): StoredLook {
  try {
    const parsed = JSON.parse(String(raw || "{}"));
    return parsed && typeof parsed === "object" ? (parsed as StoredLook) : {};
  } catch {
    return {};
  }
}

/** Public badge fields sent over the wire (`organize`, views, sessions); omits internal manual flags. */
export function wireLook(look: StoredLook): { shape?: string; color?: string } {
  const out: { shape?: string; color?: string } = {};
  if (look.shape) out.shape = look.shape;
  if (look.color) out.color = look.color;
  return out;
}

/** Legacy rows stored only `{ shape }` without `manualShape`, so an existing valid glyph without
 *  `manualShape: false` is conservatively preserved until explicitly reset to Automatic. */
export function isManualShape(look: StoredLook): boolean {
  return look.manualShape === true || (Boolean(look.shape && GLYPHS.includes(look.shape)) && look.manualShape !== false);
}

/** Legacy rows never had auto-stored colors, so a stored color without `manualColor: false` is treated as manual. */
export function isManualColor(look: StoredLook): boolean {
  return look.manualColor === true || (Boolean(look.color) && look.manualColor !== false);
}

interface SiblingStats {
  glyphs: Set<string>;
  colors: Map<string, number>;
}

function siblingStats(b: Board, exclude: Set<string>, pinGroup: string): SiblingStats {
  const glyphs = new Set<string>();
  const colors = new Map<string, number>();
  if (!pinGroup || pinGroup === "none") return { glyphs, colors };
  const siblings = b.all("SELECT name, look FROM agents WHERE pin = ?", pinGroup);
  for (const s of siblings) {
    const sName = String(s.name);
    if (exclude.has(sName)) continue;
    const sl = parseLook(s.look);
    if (sl.shape && GLYPHS.includes(sl.shape)) glyphs.add(sl.shape);
    const ink = (sl.color || autoColor(sName)).toUpperCase();
    colors.set(ink, (colors.get(ink) ?? 0) + 1);
  }
  return { glyphs, colors };
}

export function pickAutoShape(b: Board, a: Row, siblingGlyphs?: Set<string>): string {
  const name = String(a.name);
  if (name === b.link.homeAgent?.()) return "sparkle";
  const ranked = rankGlyphs(name, String(a.display_name || ""), String(a.brief_title || ""));
  if (!ranked.length) return "asterisk";
  const top = ranked[0];
  if (siblingGlyphs?.has(top.glyph)) {
    const alt = ranked.find((r) => r.score >= top.score * SIBLING_GLYPH_RATIO && !siblingGlyphs.has(r.glyph));
    if (alt) return alt.glyph;
  }
  return top.glyph;
}

export function pickSiblingColor(agentName: string, colorCounts: Map<string, number>, current?: string): string {
  let minCount = Infinity;
  for (const ink of AUTO_COLORS) {
    const cnt = colorCounts.get(ink) ?? 0;
    if (cnt < minCount) minCount = cnt;
  }
  const curUp = current ? current.toUpperCase() : "";
  if (curUp && AUTO_COLORS.includes(curUp) && (colorCounts.get(curUp) ?? 0) <= minCount) {
    return curUp;
  }
  const start = badgeHash(agentName) % AUTO_COLORS.length;
  for (let i = 0; i < AUTO_COLORS.length; i++) {
    const ink = AUTO_COLORS[(start + i) % AUTO_COLORS.length];
    if ((colorCounts.get(ink) ?? 0) <= minCount) return ink;
  }
  return autoColor(agentName);
}

function saveLook(b: Board, name: string, look: StoredLook): void {
  b.sql.exec("UPDATE agents SET look = ? WHERE name = ?", JSON.stringify(look), name);
}

/** Ensures an agent has a valid glyph (and a sibling-aware color when pinned and uncolored). */
export function ensureLook(b: Board, name: string): StoredLook {
  const a = b.agent(name);
  if (!a) return {};
  const look = parseLook(a.look);
  const pinGroup = String(a.pin || "none");
  const isHome = name === b.link.homeAgent?.();
  let dirty = false;
  let siblings: SiblingStats | undefined;
  const getSiblings = () => (siblings ??= siblingStats(b, new Set([name]), pinGroup));

  if (!look.shape || !GLYPHS.includes(look.shape)) {
    look.shape = pickAutoShape(b, a, pinGroup !== "none" ? getSiblings().glyphs : undefined);
    look.manualShape = false;
    dirty = true;
  }
  if (!isHome && pinGroup !== "none" && !look.color && !isManualColor(look)) {
    look.color = pickSiblingColor(name, getSiblings().colors, autoColor(name));
    look.manualColor = false;
    dirty = true;
  }
  if (dirty) saveLook(b, name, look);
  return look;
}

/** Re-evaluates an automatic glyph after an agent's display name or brief title changes.
 *  Never overrides a manually chosen (or legacy pre-flag) glyph. */
export function refreshAutoShape(b: Board, name: string, notifyRunner = true): boolean {
  const a = b.agent(name);
  if (!a || name === b.link.homeAgent?.()) return false;
  const look = parseLook(a.look);
  if (isManualShape(look)) return false;
  const pinGroup = String(a.pin || "none");
  const sib = pinGroup !== "none" ? siblingStats(b, new Set([name]), pinGroup).glyphs : undefined;
  const next = pickAutoShape(b, a, sib);
  if (next === look.shape) return false;
  look.shape = next;
  look.manualShape = false;
  saveLook(b, name, look);
  if (notifyRunner && a.session_id) {
    b.link.send(String(a.machine), { type: "organize", session: String(a.session_id), shape: next });
  }
  return true;
}

function resolveCollisionWithStats(
  b: Board,
  a: Row,
  sib: SiblingStats,
  preseeded?: { manualShape: boolean; manualColor: boolean },
): void {
  const name = String(a.name);
  if (name === b.link.homeAgent?.()) return;
  const look = parseLook(a.look);
  const fixedShape = preseeded ? preseeded.manualShape : isManualShape(look);
  const fixedColor = preseeded ? preseeded.manualColor : isManualColor(look);
  let dirty = false;

  if (!fixedShape) {
    const curValid = Boolean(look.shape && GLYPHS.includes(look.shape));
    if (!curValid || sib.glyphs.has(look.shape!)) {
      const nextShape = pickAutoShape(b, a, sib.glyphs);
      if (nextShape !== look.shape) {
        look.shape = nextShape;
        look.manualShape = false;
        dirty = true;
      }
    }
  }

  if (!fixedColor) {
    const current = look.color || autoColor(name);
    const nextColor = pickSiblingColor(name, sib.colors, current);
    if (nextColor !== look.color) {
      look.color = nextColor;
      look.manualColor = false;
      dirty = true;
    }
  }

  if (dirty) {
    saveLook(b, name, look);
    if (a.session_id) {
      b.link.send(String(a.machine), { type: "organize", session: String(a.session_id), ...wireLook(look) });
    }
  }

  if (!preseeded?.manualShape && look.shape && GLYPHS.includes(look.shape)) sib.glyphs.add(look.shape);
  if (!preseeded?.manualColor) {
    const effectiveInk = (look.color || autoColor(name)).toUpperCase();
    sib.colors.set(effectiveInk, (sib.colors.get(effectiveInk) ?? 0) + 1);
  }
}

/** Resolves color (and close-runner-up glyph) collisions when an agent is pinned into a group.
 *  Manual picks are preserved; non-colliding automatic picks stay unchanged. */
export function avoidSiblingCollisions(b: Board, name: string): void {
  const a = b.agent(name);
  if (!a || name === b.link.homeAgent?.()) return;
  const pinGroup = String(a.pin || "none");
  if (pinGroup === "none") return;
  const sib = siblingStats(b, new Set([name]), pinGroup);
  resolveCollisionWithStats(b, a, sib);
}

/** Batch variant for promoting multiple children into the same pin group with a single sibling query.
 *  Pre-seeds every fixed (manual/home) shape and color in the batch before resolving automatic fields
 *  so earlier automatic siblings never collide with later manual picks. */
export function avoidSiblingCollisionsBatch(b: Board, names: string[], pinGroup: string): void {
  if (!names.length || !pinGroup || pinGroup === "none") return;
  const sib = siblingStats(b, new Set(names), pinGroup);
  const home = b.link.homeAgent?.();
  const entries: { row: Row; manualShape: boolean; manualColor: boolean }[] = [];

  for (const name of names) {
    const row = b.agent(name);
    if (!row || String(row.pin || "none") !== pinGroup) continue;
    const look = parseLook(row.look);
    const isHome = name === home;
    const manualShape = isHome || isManualShape(look);
    const manualColor = isHome || isManualColor(look);
    if (manualShape && look.shape && GLYPHS.includes(look.shape)) sib.glyphs.add(look.shape);
    if (manualColor) {
      const ink = (look.color || autoColor(name)).toUpperCase();
      sib.colors.set(ink, (sib.colors.get(ink) ?? 0) + 1);
    }
    entries.push({ row, manualShape, manualColor });
  }

  for (const entry of entries) {
    resolveCollisionWithStats(b, entry.row, sib, entry);
  }
}

/** Clears a Hub-assigned sibling color when an agent is unpinned so it returns to deterministic `autoColor(id)`.
 *  Manually picked colors are preserved. */
export function clearAutoColor(b: Board, name: string): void {
  const a = b.agent(name);
  if (!a || name === b.link.homeAgent?.()) return;
  const look = parseLook(a.look);
  if (look.manualColor !== false || !look.color) return;
  delete look.color;
  delete look.manualColor;
  saveLook(b, name, look);
  if (a.session_id) {
    b.link.send(String(a.machine), { type: "organize", session: String(a.session_id), color: "" });
  }
}

/** Applies a manual restyle (`shape` and/or `color`); empty/null clears the field back to automatic. */
export function applyRestyle(b: Board, a: Row, change: Row): StoredLook {
  const name = String(a.name);
  const fresh = b.agent(name) ?? a;
  const look = parseLook(fresh.look);
  const pinGroup = String(fresh.pin || "none");
  const isHome = name === b.link.homeAgent?.();
  const getSiblings = () => siblingStats(b, new Set([name]), pinGroup);

  if ("shape" in change) {
    const raw = change.shape === null || change.shape === undefined ? "" : String(change.shape).trim();
    if (!raw || !GLYPHS.includes(raw)) {
      delete look.shape;
      delete look.manualShape;
    } else {
      look.shape = raw;
      look.manualShape = true;
    }
  }

  if ("color" in change) {
    const raw = change.color === null || change.color === undefined ? "" : String(change.color).trim();
    if (!raw) {
      delete look.color;
      delete look.manualColor;
      if (!isHome && pinGroup !== "none") {
        look.color = pickSiblingColor(name, getSiblings().colors, autoColor(name));
        look.manualColor = false;
      }
    } else {
      look.color = raw;
      look.manualColor = true;
    }
  }

  if (!look.shape || !GLYPHS.includes(look.shape)) {
    look.shape = pickAutoShape(b, fresh, pinGroup !== "none" ? getSiblings().glyphs : undefined);
    look.manualShape = false;
  }

  saveLook(b, name, look);
  return look;
}
