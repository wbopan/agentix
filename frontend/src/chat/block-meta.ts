// Item partitioning, block identity/signature helpers, and transcript tail/failure queries.
import {
  formatClock, formatHoverTimestamp, isPendingUserItem, pendingContentKey, pendingKind, squash, timeSepLabel,
} from "./format";
import type { AppState, ChatBlock, ChatItem, RenderCtx } from "./types";

export function hiddenRevive(appState: AppState, text: string | undefined): boolean {
  return Boolean(appState.display.hideRevive) &&
    /^\[revive\]/i.test(String(text || "").replace(/^\s*(?:@[\w.#-]+[ \t,，]*)*/, ""));
}

export function hasCite(it: ChatItem | undefined): boolean {
  return Boolean(it && typeof it.cite === "string" && it.cite.trim());
}

export function partitionItems(
  itemsOrder: ChatItem[],
  itemSeenBatch: Map<string, number>,
): { transcriptItems: ChatItem[]; pendingItems: ChatItem[] } {
  const rawPending: ChatItem[] = [];
  const committedUsers: ChatItem[] = [];
  const serverPending: ChatItem[] = [];

  for (const item of itemsOrder) {
    if (isPendingUserItem(item)) {
      rawPending.push(item);
      if (!item.local) serverPending.push(item);
    } else if (item.kind === "user") {
      committedUsers.push(item);
    }
  }

  const usedCandidates = new Set<string>();
  const suppressedLocal = new Set<string>();
  for (const item of rawPending) {
    if (item.local !== "sending") continue;
    const key = pendingContentKey(item);
    const locBatch = itemSeenBatch.get(item.id) || 0;
    let match = serverPending.find((cand) =>
      !usedCandidates.has(cand.id) &&
      pendingContentKey(cand) === key &&
      (itemSeenBatch.get(cand.id) || 0) >= locBatch,
    );
    if (!match) {
      match = committedUsers.find((cand) =>
        !usedCandidates.has(cand.id) &&
        pendingContentKey(cand) === key &&
        (itemSeenBatch.get(cand.id) || 0) > locBatch,
      );
    }
    if (match) {
      usedCandidates.add(match.id);
      suppressedLocal.add(item.id);
    }
  }

  const inTray = (item: ChatItem) => pendingKind(item) !== "sending";
  const pendingItems: ChatItem[] = [];
  const activeTrayIds = new Set<string>();
  for (const item of rawPending) {
    if (suppressedLocal.has(item.id) || !inTray(item)) continue;
    pendingItems.push(item);
    activeTrayIds.add(item.id);
  }

  let lastTranscriptIdx = -1;
  for (let i = itemsOrder.length - 1; i >= 0; i -= 1) {
    const item = itemsOrder[i];
    if (!isPendingUserItem(item) || (!suppressedLocal.has(item.id) && !inTray(item))) {
      lastTranscriptIdx = i;
      break;
    }
  }
  const transcriptItems: ChatItem[] = [];
  for (let i = 0; i < itemsOrder.length; i += 1) {
    const item = itemsOrder[i];
    if (!isPendingUserItem(item)) {
      transcriptItems.push(item);
    } else if (suppressedLocal.has(item.id)) {
      continue;
    } else if (!inTray(item)) {
      transcriptItems.push(item);
    } else if (activeTrayIds.has(item.id) && i < lastTranscriptIdx) {
      transcriptItems.push({ id: `tb:${item.id}`, ord: item.ord, kind: "turn-break", ts: item.ts, text: "" });
    }
  }

  return { transcriptItems, pendingItems };
}

export function blockKey(block: ChatBlock): string | null {
  if (block.type === "meta") return `m:${block.from}`;
  const it = block.item;
  if (!it) return null;
  if (block.type === "user") return `u:${squash(it.text)}|${(it.media || []).length}`;
  if (block.type === "agent") return `a:${squash(it.text)}`;
  if (block.type === "ref-source") return `rs:${block.headId || ""}|${(block.refs || []).join(",")}`;
  if (block.type === "card") return block.msgId ? `card:${block.msgId}` : null;
  if (block.type === "widget") return block.msgId ? `widget:${block.msgId}` : null;
  if (block.type === "outputs") return `out:${block.headId || ""}|${(block.outputs || []).map((o) => o.ref).join(",")}`;
  if (block.type === "quick-replies") return `qr:${block.key || ""}|${(block.replies || []).join("\x01")}`;
  if (block.type === "inbox") return `i:${it.sender || ""}|${it.text || ""}`;
  if (block.type === "event") return `ev:${block.event || ""}|${squash(block.text || it.text)}`;
  if (block.type === "failure") return `f:${squash(it.text)}`;
  return null;
}

export function blockSignature(
  block: ChatBlock,
  ctx: RenderCtx,
  deps: {
    readOnly?: boolean;
    quickRepliesDisabled?: boolean;
    fillReply?: boolean;
    openFolds: Set<string>;
    localCardChoices: Map<string, string>;
    membersKey: () => string;
    relevantMembersKey: (text: string | undefined, requireBacktick: boolean) => string;
  },
): string {
  const { readOnly, openFolds, localCardChoices, membersKey, relevantMembersKey } = deps;

  if (block.type === "user" && block.item) {
    const it = block.item;
    const sep = timeSepLabel(it.ts, ctx.since);
    const isRelayed = hasCite(it);
    const clock = isRelayed ? formatClock(it.ts) : "";
    const hoverTs = formatHoverTimestamp(it.ts);
    return `u:${readOnly ? 1 : 0}|${isRelayed ? `${it.sender}|${membersKey()}` : ""}|${sep}|${clock}|${hoverTs}|${openFolds.has(block.id) ? 1 : 0}|${it.cite || ""}|${it.text || ""}|${JSON.stringify(it.media || [])}|${JSON.stringify(it.attachments || [])}`;
  }
  if (block.type === "event") {
    const sep = block.item ? timeSepLabel(block.item.ts, ctx.since) : "";
    return `ev:${sep}|${block.event || ""}|${block.text || ""}|${JSON.stringify(block.meta || null)}`;
  }
  if (block.type === "agent" && block.item) {
    const day = ctx.afterSource ? "" : timeSepLabel(block.item.ts, ctx.since);
    const hoverTs = formatHoverTimestamp(block.item.ts);
    return `a:${readOnly ? 1 : 0}|${day}|${hoverTs}|${block.explicit ? 1 : 0}|${block.item.text || ""}|${relevantMembersKey(block.item.text, true)}`;
  }
  if (block.type === "inbox" && block.item) {
    return `i:${timeSepLabel(block.item.ts, ctx.since)}|${block.item.text || ""}|${block.item.sender || ""}|${openFolds.has(block.id) ? 1 : 0}|${membersKey()}`;
  }
  if (block.type === "source" && block.item) {
    return `s:${timeSepLabel(block.item.ts, ctx.since)}|${(block.items || []).map((it) => `${it.id}:${it.sender || ""}:${it.source || ""}`).join(";")}|${formatClock(block.item.ts)}|${membersKey()}`;
  }
  if (block.type === "ref-source" && block.item) {
    return `rs:${timeSepLabel(block.item.ts, ctx.since)}|${(block.refs || []).join(",")}|${formatClock(block.item.ts)}|${membersKey()}`;
  }
  if (block.type === "card") {
    const r = block.receipt;
    const picked = block.msgId ? (localCardChoices.get(block.msgId) || "") : "";
    const day = !ctx.afterSource && block.item ? timeSepLabel(block.item.ts, ctx.since) : "";
    return `card:${day}|${block.msgId}|${block.decisionIds?.join(",") || ""}|${picked}|${r ? `${r.actionId}:${r.doneLabel || r.label}` : ""}|${JSON.stringify(block.card || {})}|${JSON.stringify(block.cardDesign || {})}|${membersKey()}`;
  }
  if (block.type === "widget") {
    const r = block.receipt;
    const day = !ctx.afterSource && block.item ? timeSepLabel(block.item.ts, ctx.since) : "";
    const w = block.widget;
    return `widget:${day}|${block.newerMessages ? 1 : 0}|${membersKey()}|${block.msgId || ""}|${w?.type || ""}|${w?.title || ""}|${w?.widget_code || ""}|${block.widgetFallback || ""}|${r ? `${r.actionId}:${r.doneLabel || r.label}` : ""}`;
  }
  if (block.type === "outputs") {
    const day = !ctx.afterSource && block.item ? timeSepLabel(block.item.ts, ctx.since) : "";
    return `out:${day}|${JSON.stringify(block.outputs || [])}`;
  }
  if (block.type === "quick-replies") {
    const replies = (block.replies || []).join("\x01");
    return `qr:${block.key || ""}|${readOnly || deps.quickRepliesDisabled ? 1 : 0}|${deps.fillReply ? 1 : 0}|${replies}|${relevantMembersKey(replies, false)}`;
  }
  if (block.type === "board") {
    return `b:${membersKey()}|` +
      (block.rows || []).map((r) => `${r.post.id}:${r.post.dir}:${r.post.seq || ""}:${r.post.done ? 1 : 0}:${(r.post.text || "").length}`).join(";");
  }
  if (block.type === "asked" && block.item) {
    return `q:${block.item.tool?.args || ""}|${block.item.tool?.output || ""}|${membersKey()}`;
  }
  if (block.type === "artifact") {
    const a = block.artifact;
    const review = a && a.requestFeedback && !a.approved ? 1 : 0;
    return `art:${a?.relPath || ""}|${a?.name || ""}|${a?.kind || ""}|${review}`;
  }
  if (block.type === "checklist") {
    const steps = Array.isArray(block.steps) ? block.steps : [];
    const titles = steps.map((st) => `${st.status}:${st.title}`).join(";");
    return `cl:${block.live ? 1 : 0}|${block.joined ? 1 : 0}|${block.turn || ""}|${titles}|${relevantMembersKey(titles, true)}`;
  }
  if (block.type === "meta") {
    return `m:${block.from}|${block.pending ? 1 : 0}|${block.steps}|${block.ts}|${Math.round(block.secs || 0)}|${block.md ? 1 : 0}`;
  }
  if (block.type === "failure") {
    return `f:${block.item ? block.item.text || "" : ""}|${(block.items || []).length}`;
  }
  if (block.type === "live") {
    return "live";
  }
  return `${block.type}:${block.item ? block.item.text || "" : ""}`;
}

export function latestTurnFailed(appState: AppState, blocks: ChatBlock[]): boolean {
  if (appState.screen !== "chat" || appState.working || appState.readOnly) return false;
  for (let i = blocks.length - 1; i >= 0; i -= 1) {
    const b = blocks[i];
    if (!b || b.type === "meta") continue;
    if (b.type === "failure") return true;
    if (b.type === "live") {
      if (b.stop === "failed") return true;
      if (Array.isArray(b.errors) && b.errors.length > 0) return true;
      continue;
    }
    return false;
  }
  return false;
}

export function isQuietReply(block: ChatBlock): boolean {
  return !!block.explicit && block.item?.tool?.msg?.notify === false;
}

export function transcriptTailKey(appState: AppState, blocks: ChatBlock[]): string {
  for (let i = blocks.length - 1; i >= 0; i -= 1) {
    const b = blocks[i];
    if (!b || b.type === "meta" || b.type === "user" || isQuietReply(b)) continue;
    if (b.type === "agent") return `a:${b.id}:${(b.item && b.item.text ? b.item.text.length : 0)}`;
    if (b.type === "card") return `c:${b.id}`;
    if (b.type === "widget") return `w:${b.id}`;
    if (b.type === "failure") return `f:${b.id}:${(b.items || []).length}`;
    if (b.type === "board") return `b:${b.id}:${(b.posts || []).length}`;
    if (b.type === "asked") return `q:${b.id}`;
    if (b.type === "artifact") return `art:${b.id}`;
  }
  return appState.question ? `question:${appState.question.id}` : "";
}
