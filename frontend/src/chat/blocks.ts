// Pure block builder and turn structuring (Transcript.swift parity).
import { onlyDividers } from "@agentix/protocol/dividers";
import { hasCite, hiddenRevive } from "./block-meta";
import {
  boardPosts, boardToolName, cardHeaderText, findCardButton, inferArtifactKind,
  isExplicitMessagingTool, isExplicitSilentTool, isExplicitUpdateTool, isExplicitUserMsgTool,
  isNoReply, L as LBase, normalizeUserMsg, parseCardPress,
  SLASH_COMPACT_RE, SLASH_RECYCLE_BARE_RE, stripNoReplyLines,
} from "./format";
import { activeSummaryEntries, progressRows } from "./phases";
import type {
  AppState, BoardPost, CardReceipt, ChatBlock, ChatItem, ProgressRow,
  SendPhases, SilentTurnRef, StopState, SummaryTurnInfo, ToolArtifact,
} from "./types";

export { hasCite, hiddenRevive } from "./block-meta";

export function findSessionArtifact(appState: AppState, relPath: string): ToolArtifact | null {
  if (!relPath || !Array.isArray(appState.artifacts)) return null;
  return appState.artifacts.find((a) => a && a.relPath === relPath) || null;
}

export function extractToolArtifact(appState: AppState, item: ChatItem): ToolArtifact | null {
  if (!item || !item.tool || !item.tool.artifact) return null;
  const a = item.tool.artifact;
  const relPath = String(a.relPath || "").trim();
  if (!relPath) return null;
  const live = findSessionArtifact(appState, relPath);
  const merged: ToolArtifact = Object.assign({}, a, live || {});
  return {
    relPath,
    name: merged.name || relPath.split("/").pop() || relPath,
    kind: merged.kind || inferArtifactKind(relPath),
    requestFeedback: Boolean(merged.requestFeedback),
    approved: Boolean(merged.approved),
    url: merged.url || (appState.sessionId ? window.SwarmMarkdown.brainMediaUrl(appState.sessionId, relPath) : ""),
    sessionId: merged.sessionId || appState.sessionId || "",
  };
}

function summaryTurn(appState: AppState, lastBlocks: ChatBlock[], flat: ChatBlock[], working: boolean): SummaryTurnInfo {
  const previous = lastBlocks.find((b) => b.type === "live")?.summaryTurn;
  const sameSession = Boolean(previous && previous.session === appState.sessionId);
  const continuing = Boolean(sameSession && previous && (previous.working || previous.last === flat.at(-1)?.id));
  const resumed = Boolean(sameSession && previous && !previous.working && working);
  let start = 0;
  let reply = false;
  let silent = false;
  let pinned = false;
  for (let i = 0; i < flat.length; i++) {
    const b = flat[i];
    if (b.type === "turn-break" || (b.type === "event" && (b.event === "recycled" || b.event === "moved")) ||
        (resumed && previous && b.id === previous.last && b.type !== "user")) {
      start = i + 1;
      pinned = reply = silent = false;
    } else if (b.type === "agent" && b.item && b.item.kind !== "commentary") {
      if (b.explicit) {
        if (b.lastMessage) { reply = true; silent = false; }
      } else if (!b.item.live && String(b.item.text || "").trim()) {
        silent = isNoReply(b.item.text);
        reply = !silent;
      }
    } else if ((b.type === "card" || b.type === "widget") && b.lastMessage) {
      reply = true;
      silent = false;
    } else if (b.type === "steps" && (b.items || []).some((it) => isExplicitSilentTool(it) || isExplicitUpdateTool(it))) {
      silent = true;
      reply = false;
    } else if (["user", "source", "inbox"].includes(b.type) || (b.type === "event" && b.event === "card_action")) {
      const item = b.item!;
      const user = item.kind === "user" || (b.type === "event" && b.event === "card_action");
      const newTask = user || (item.kind === "inbox" && item.sender !== "agentix");
      const inferred = (reply && !(pinned && user)) || (silent && newTask);
      if (item.turnStart ?? inferred) {
        start = i;
        pinned = false;
      }
      if (continuing && previous && b.id === previous.first && item.turnStart !== false) {
        start = i;
        pinned = true;
      }
      reply = silent = false;
    } else if (b.type !== "note") {
      reply = silent = false;
    }
  }
  const blocks = flat.slice(start);
  const openers = blocks.filter((b) => ["user", "source", "inbox"].includes(b.type));
  const steps = blocks.filter((b) => b.type === "steps" || b.type === "board").flatMap((b) => b.items || []);
  const openerIds = openers.flatMap((b) => (b.items || []).map((it) => it.id));
  return {
    session: appState.sessionId,
    working,
    first: openerIds[0],
    last: flat.at(-1)?.id,
    openerIds,
    steps,
    from: steps[0]?.id,
    start: openers[0]?.item?.ts || 0,
    reply,
  };
}

function turnProgress(appState: AppState, turn: SummaryTurnInfo, progress: AppState["progress"], rows: ProgressRow[]): ProgressRow[] {
  if (!rows.length) return [];
  if (turn.start && (progress?.updated || 0) > turn.start) return rows;
  if (!turn.first && appState.hasOlder && !turn.reply && rows.some((r) => ["working", "pending"].includes(r.step.status))) return rows;
  return [];
}

function commentaryStart(appState: AppState, items: ChatItem[], working: boolean): number {
  if (!working) return items.length;
  let input = items.length;
  for (let i = items.length - 1; i >= 0; --i) {
    const it = items[i];
    if (it.id === appState.closedThrough) return i + 1;
    if (it.turnStart === true) return i;
    if (it.turnStart !== false && ["user", "inbox", "wake"].includes(it.kind)) input = i;
    if (input < items.length && (it.kind === "error" || (it.kind === "agent" && !it.live) || isExplicitMessagingTool(it))) return input;
  }
  return 0;
}

function repliesWithoutFinal(appState: AppState, items: ChatItem[], end: number): Set<string> {
  const keep = new Set<string>();
  const replies = new Map<string, string>();
  let input: string | null = null;
  let terminal = false;
  for (let i = 0; i < end; i++) {
    const it = items[i];
    if (it.live || it.queued || it.local) continue;
    if (it.kind === "user" || it.kind === "inbox" || it.kind === "wake") {
      if (it.turnStart !== false) {
        for (const id of replies.values()) keep.add(id);
        replies.clear();
        terminal = false;
      }
      const forwarded = it.kind === "inbox" && hasCite(it) && !hiddenRevive(appState, it.text);
      input = typeof it.turnStart === "boolean" && (it.kind === "user" || forwarded) ? it.id : null;
    } else if (it.kind === "error" || (it.kind === "agent" && it.text?.trim()) || isExplicitMessagingTool(it)) {
      terminal = true;
      replies.clear();
    } else if (input && !terminal && it.kind === "commentary" && it.text?.trim() && !isNoReply(it.text)) {
      replies.set(input, it.id);
    }
  }
  for (const id of replies.values()) keep.add(id);
  return keep;
}

export interface BuildBlocksEnv {
  appState: AppState;
  lastBlocks: ChatBlock[];
  localCardReceipts: Map<string, CardReceipt>;
  dismissedQuickReplies: Set<string>;
  getStopState: () => StopState | null;
  clearStopState: () => void;
}

export function buildBlocks(
  env: BuildBlocksEnv,
  items: ChatItem[],
  working: boolean,
  phases: SendPhases | null,
): ChatBlock[] {
  const { appState, lastBlocks, localCardReceipts, dismissedQuickReplies } = env;
  const L = (en: string, zh: string) => LBase(appState.lang, en, zh);
  const isHiddenRevive = (t: string | undefined) => hiddenRevive(appState, t);
  const hiddenAgentInbox = () => !appState.display.showAgentMessages;

  const flat: ChatBlock[] = [];
  let run: ChatItem[] = [];
  let board: ChatItem[] = [];

  function flushRun() {
    if (!run.length) return;
    flat.push({ type: "steps", id: `g:${run[0].id}`, items: run });
    run = [];
  }

  function flushBoard() {
    if (!board.length) return;
    const bItems = board;
    board = [];
    const posts = (bItems.flatMap(boardPosts) as BoardPost[]).filter((p) => !isHiddenRevive(p.text));
    const rows = posts.map((p) => ({ post: p }));
    if (!rows.length) return;
    flushRun();
    flat.push({ type: "board", id: `b:${bItems[0].id}`, items: bItems, posts, rows });
  }

  const showFrom = commentaryStart(appState, items, working);
  const savedReplies = repliesWithoutFinal(appState, items, showFrom);

  const updatesByMsgId = new Map<string, { text?: string; card?: Record<string, unknown>; cardDesign?: Record<string, unknown> }>();
  const cardReceipts = new Map<string, { actionId: string; label: string; ts: number }>();
  const cardPressById = new Map<string, { msgId: string; actionId: string; label: string }>();
  const liveDecisionIds = new Set<string>();
  let lastVisibleUserIdx = -1;
  let lastExplicitMsgIdx = -1;

  for (let i = 0; i < items.length; i += 1) {
    const it = items[i];
    if (it.kind === "tool" && it.tool && it.tool.name === "update_message" && it.tool.status === "done") {
      const um = it.tool.msg && typeof it.tool.msg === "object" ? it.tool.msg : {};
      const mid = String(um.message_id || um.messageId || "").trim();
      if (mid) {
        const next = { ...(updatesByMsgId.get(mid) || {}) };
        if (typeof um.text === "string") next.text = um.text;
        const umCard = um.card as { blocks?: unknown[] } | undefined;
        if (umCard && typeof umCard === "object" && Array.isArray(umCard.blocks) && umCard.blocks.length) {
          next.card = umCard as Record<string, unknown>;
        }
        const cd = (um.card_design || um.cardDesign) as Record<string, unknown> | undefined;
        if (cd && typeof cd === "object") next.cardDesign = cd;
        updatesByMsgId.set(mid, next);
      }
    } else if (it.kind === "user") {
      const pressed = parseCardPress(it.text);
      if (pressed) {
        lastVisibleUserIdx = i;
        cardReceipts.set(pressed.msgId, { actionId: pressed.actionId, label: pressed.label, ts: it.ts || 0 });
        cardPressById.set(it.id, pressed);
      } else {
        const trimmedUser = String(it.text || "").trim();
        const noAttach = !(Array.isArray(it.media) && it.media.length) && !(Array.isArray(it.attachments) && it.attachments.length);
        if (!(noAttach && (SLASH_COMPACT_RE.test(trimmedUser) || SLASH_RECYCLE_BARE_RE.test(trimmedUser)))) {
          lastVisibleUserIdx = i;
        }
      }
    } else if (isExplicitUserMsgTool(it)) {
      lastExplicitMsgIdx = i;
      const um = normalizeUserMsg(it.tool);
      if (um.live && um.decisionIds) {
        for (const did of um.decisionIds) liveDecisionIds.add(did);
        for (const mid of um.ids) liveDecisionIds.add(mid);
        if (um.headId) liveDecisionIds.add(um.headId);
      }
    }
  }

  function hasNearbyEvent(idx: number, evKind: string): boolean {
    const isTurnStop = (c: ChatItem | undefined) => Boolean(c && (c.kind === "user" || (c.kind === "agent" && !c.live) || isExplicitUserMsgTool(c)));
    for (let j = idx - 1; j >= Math.max(0, idx - 3); j -= 1) {
      const cand = items[j];
      if (cand && cand.kind === "event" && cand.event === evKind) return true;
      if (isTurnStop(cand)) break;
    }
    for (let j = idx + 1; j <= Math.min(items.length - 1, idx + 4); j += 1) {
      const cand = items[j];
      if (cand && cand.kind === "event" && cand.event === evKind) return true;
      if (isTurnStop(cand)) break;
    }
    return false;
  }

  for (const [index, item] of items.entries()) {
    switch (item.kind) {
      case "thought":
        flushBoard();
        run.push(item);
        break;
      case "tool": {
        if (item.tool && item.tool.name === "user_message") {
          if (item.tool.status !== "done") {
            flushBoard();
            run.push(item);
            break;
          }
          const msg = normalizeUserMsg(item.tool);
          let bubbles: string[] = msg.bubbles.slice();
          let card = msg.card as Record<string, unknown> | null;
          let cardDesign = msg.cardDesign as Record<string, unknown> | null;
          const targetIds: string[] = msg.ids.length ? msg.ids : (msg.headId ? [msg.headId] : []);
          for (let bi = 0; bi < targetIds.length; bi += 1) {
            const patch = updatesByMsgId.get(targetIds[bi]);
            if (!patch) continue;
            if (typeof patch.text === "string") {
              if (bi < bubbles.length) bubbles[bi] = patch.text;
              else if (bi === 0) bubbles = [patch.text];
            }
            if (patch.card) card = patch.card;
            if (patch.cardDesign) cardDesign = patch.cardDesign;
          }
          const cardMsgId = targetIds[targetIds.length - 1] || msg.headId || item.id;
          const headPatch = msg.headId && !targetIds.includes(msg.headId) ? updatesByMsgId.get(msg.headId) : null;
          if (headPatch) {
            if (typeof headPatch.text === "string" && bubbles.length) bubbles[0] = headPatch.text;
            if (headPatch.card) card = headPatch.card;
            if (headPatch.cardDesign) cardDesign = headPatch.cardDesign;
          }
          const widget = msg.widget;
          const widgetFallback = widget && bubbles.length ? bubbles[0] : "";
          const hText = cardHeaderText(card);
          const isDecisionCard = Boolean(card && cardDesign && String(cardDesign.layout || "").toLowerCase() === "decision");
          const matchesDecisionSection = Boolean(
            isDecisionCard && bubbles.length === 1 && Array.isArray(card?.blocks) &&
            (card!.blocks as Record<string, unknown>[]).some(
              (b) => b && b.type === "section" && typeof b.text === "string" && b.text.trim() === bubbles[0].trim(),
            ),
          );
          if (card && bubbles.length === 1 && ((hText && bubbles[0].trim() === hText) || matchesDecisionSection)) {
            bubbles = [];
          }
          if (widget && !card && bubbles.length <= 1) {
            bubbles = [];
          }
          // Apply edits by original ID first. Only the visible cluster is renumbered.
          const visible = bubbles.map((text, bi) => ({ text, bi })).filter(b => !onlyDividers(b.text));
          if (!visible.length && !card && !widget && !msg.attachedOutputs.length && !msg.live) {
            flushBoard();
            run.push(item);
            break;
          }
          flushBoard();
          flushRun();
          if (msg.refs.length) {
            flat.push({
              type: "ref-source",
              id: `${item.id}:ref`,
              item,
              items: [item],
              explicit: true,
              headId: msg.headId || item.id,
              refs: msg.refs,
            });
          }
          for (const [idx, { text, bi }] of visible.entries()) {
            const bid = targetIds[bi] || msg.headId || item.id;
            flat.push({
              type: "agent",
              id: `${item.id}:b${bi}`,
              item: { ...item, kind: "agent", text, live: false, msgId: bid },
              items: [item],
              explicit: true,
              headId: msg.headId || item.id,
              bubbleIdx: idx,
              bubbleCount: visible.length,
              lastMessage: msg.lastMessage && idx === visible.length - 1 && !card && !widget && !msg.live,
            });
          }
          if (msg.attachedOutputs.length) {
            flat.push({
              type: "outputs",
              id: `${item.id}:out`,
              item,
              items: [item],
              explicit: true,
              headId: msg.headId || item.id,
              outputs: msg.attachedOutputs,
            });
          }
          if (card || msg.live) {
            let receipt: CardReceipt | null = null;
            for (const cid of targetIds.concat(msg.headId ? [msg.headId] : [])) {
              const committed = cardReceipts.get(cid);
              const local = localCardReceipts.get(cid);
              if (committed) {
                const matched = findCardButton(card, committed.actionId, cardDesign, appState.lang);
                const localMatch = local && local.actionId === committed.actionId ? local : null;
                receipt = {
                  actionId: committed.actionId,
                  label: committed.label,
                  doneLabel: (localMatch && localMatch.doneLabel) || (matched && (matched.done_label || matched.doneLabel)) || committed.label,
                  style: (localMatch && localMatch.style) || (matched && matched.style) || "default",
                  ts: committed.ts,
                };
                break;
              }
              if (local) { receipt = local; break; }
            }
            flat.push({
              type: "card",
              id: `${item.id}:card`,
              item,
              items: [item],
              explicit: true,
              headId: msg.headId || item.id,
              msgId: cardMsgId,
              card: card ?? undefined,
              decisionIds: msg.decisionIds,
              cardDesign,
              receipt,
              lastMessage: msg.lastMessage && !widget,
            });
          }
          if (widget) {
            let receipt: CardReceipt | null = null;
            for (const cid of targetIds.concat(msg.headId ? [msg.headId] : [])) {
              const committed = cardReceipts.get(cid);
              const local = localCardReceipts.get(cid);
              if (committed) {
                const localMatch = local && local.actionId === committed.actionId ? local : null;
                receipt = {
                  actionId: committed.actionId,
                  label: committed.label,
                  doneLabel: (localMatch && localMatch.doneLabel) || committed.label,
                  style: (localMatch && localMatch.style) || "default",
                  ts: committed.ts,
                };
                break;
              }
              if (local) { receipt = local; break; }
            }
            flat.push({
              type: "widget",
              id: `${item.id}:widget`,
              item,
              items: [item],
              explicit: true,
              headId: msg.headId || item.id,
              msgId: cardMsgId,
              widget,
              widgetFallback,
              receipt,
              lastMessage: msg.lastMessage,
            });
          }
          if (msg.suggestedReplies.length && !working && index === lastExplicitMsgIdx && index > lastVisibleUserIdx &&
              !dismissedQuickReplies.has(cardMsgId) && !dismissedQuickReplies.has(item.id)) {
            flat.push({
              type: "quick-replies",
              id: `${item.id}:qr`,
              item,
              items: [item],
              explicit: true,
              headId: msg.headId || item.id,
              key: cardMsgId,
              replies: msg.suggestedReplies,
            });
          }
          break;
        }
        if (item.tool && (item.tool.name === "no_reply_needed" || item.tool.name === "update_message")) {
          flushBoard();
          run.push(item);
          break;
        }
        if (item.tool && item.tool.name === "ask_question" && item.tool.status === "done") {
          flushBoard();
          flushRun();
          flat.push({ type: "asked", id: item.id, item, items: [item] });
          break;
        }
        if (item.tool && item.tool.name === "update_steps" && Array.isArray(item.tool.steps) && item.tool.steps.length) {
          flushBoard();
          flushRun();
          flat.push({ type: "checklist", id: `cl:${item.id}`, item, items: [item], steps: item.tool.steps });
          break;
        }
        const art = extractToolArtifact(appState, item);
        if (art && item.tool && item.tool.status !== "failed" && item.tool.status !== "canceled") {
          flushBoard();
          flushRun();
          flat.push({ type: "artifact", id: `art:${item.id}`, item, artifact: art, items: [item] });
          break;
        }
        if (appState.display.showAgentMessages && boardToolName(item) && (boardPosts(item) as BoardPost[]).some((p) => p.dir !== "in")) {
          flushRun();
          board.push(item);
          break;
        }
        flushBoard();
        run.push(item);
        break;
      }
      case "user": {
        const pressed = cardPressById.get(item.id);
        if (pressed) {
          flushBoard();
          flushRun();
          flat.push({
            type: "event",
            id: item.id,
            item,
            items: [item],
            event: "card_action",
            text: L(`Selected "${pressed.label}"`, `已选择「${pressed.label}」`),
            meta: {
              card_msg_id: pressed.msgId,
              action_id: pressed.actionId,
              label: pressed.label,
              ...(liveDecisionIds.has(pressed.msgId) ? { suppressed: true } : {}),
            },
          });
          break;
        }
        const noAttach = !(Array.isArray(item.media) && item.media.length) && !(Array.isArray(item.attachments) && item.attachments.length);
        const trimmed = String(item.text || "").trim();
        if (noAttach && SLASH_COMPACT_RE.test(trimmed)) {
          if (item.live || hasNearbyEvent(index, "compacted")) break;
          flushBoard();
          flushRun();
          flat.push({
            type: "event",
            id: item.id,
            item,
            items: [item],
            event: "compacted",
            text: L("Context compacted", "上下文已压缩"),
            meta: { trigger: "manual" },
          });
          break;
        }
        if (noAttach && SLASH_RECYCLE_BARE_RE.test(trimmed)) {
          if (item.live || hasNearbyEvent(index, "recycled")) break;
          flushBoard();
          flushRun();
          flat.push({
            type: "event",
            id: item.id,
            item,
            items: [item],
            event: "recycled",
            text: L("Context recycled", "上下文已回收"),
            meta: { trigger: "manual" },
          });
          break;
        }
        flushBoard();
        flushRun();
        flat.push({ type: "user", id: item.id, item, items: [item] });
        break;
      }
      case "event":
        flushBoard();
        flushRun();
        flat.push({
          type: "event",
          id: item.id,
          item,
          items: [item],
          event: String(item.event || "notice"),
          text: String(item.text || ""),
          meta: (item.meta && typeof item.meta === "object") ? item.meta : null,
        });
        break;
      case "turn-break":
        flushBoard();
        flushRun();
        flat.push({ type: "turn-break", id: item.id, items: [] });
        break;
      case "inbox":
        if (isHiddenRevive(item.text)) break;
        flushBoard();
        flushRun();
        if (hasCite(item)) {
          flat.push({ type: "user", id: item.id, item, items: [item] });
          break;
        }
        if (!hiddenAgentInbox()) {
          flat.push({ type: "inbox", id: item.id, item, items: [item] });
        } else if (!item.turnStart && flat.length && flat[flat.length - 1].type === "source" && flat[flat.length - 1].item?.kind === "inbox") {
          flat[flat.length - 1].items!.push(item);
        } else {
          flat.push({ type: "source", id: item.id, item, items: [item] });
        }
        break;
      case "wake":
        flushBoard();
        flushRun();
        flat.push({ type: "source", id: item.id, item, items: [item] });
        break;
      case "commentary":
        if (index < showFrom && !savedReplies.has(item.id)) break;
        // fall through
      case "agent": {
        if (item.live) break;
        const cleaned = isNoReply(item.text) ? item.text : stripNoReplyLines(item.text);
        if (onlyDividers(cleaned || "")) break;
        const normalized = cleaned === item.text ? item : { ...item, text: cleaned };
        flushBoard();
        flushRun();
        flat.push({ type: "agent", id: item.id, item: normalized, items: [normalized] });
        break;
      }
      case "error":
        flushBoard();
        flushRun();
        flat.push({ type: "failure", id: item.id, item, items: [item] });
        break;
      default:
        if (!appState.display.showEvents) break;
        flushBoard();
        flushRun();
        flat.push({ type: "note", id: item.id, item, items: [item] });
        break;
    }
  }
  flushBoard();
  flushRun();

  const out: ChatBlock[] = [];
  let turn: ChatBlock[] = [];

  function dedupeTurnArtifacts(list: ChatBlock[]): ChatBlock[] {
    const lastByPath = new Map<string, number>();
    list.forEach((b, idx) => {
      if (b.type === "artifact" && b.artifact && b.artifact.relPath) lastByPath.set(b.artifact.relPath, idx);
    });
    if (!lastByPath.size) return list;
    return list.filter((b, idx) => b.type !== "artifact" || !b.artifact || !b.artifact.relPath || lastByPath.get(b.artifact.relPath) === idx);
  }

  let opener: string | null = null;
  let openerItem: ChatItem | null = null;
  let openerTs = 0;
  let openerSources: ChatItem[] = [];
  let trailingSilent: SilentTurnRef[] = [];

  function pushContent(b: ChatBlock) {
    if ((b.type === "ref-source" || b.explicit) && opener) {
      for (let k = out.length - 1; k >= 0; k--) {
        if (out[k].type === "source" && out[k].id === opener) {
          out.splice(k, 1);
          break;
        }
      }
    }
    const prev = out[out.length - 1];
    if (b.type === "board" && prev && prev.type === "board" && prev.turn === b.turn) {
      out[out.length - 1] = {
        ...prev,
        items: (prev.items || []).concat(b.items || []),
        posts: (prev.posts || []).concat(b.posts || []),
        rows: (prev.rows || []).concat(b.rows || []),
      };
      return;
    }
    if (b.type === "failure" && prev && prev.type === "failure" && prev.turn === b.turn) {
      out[out.length - 1] = { ...prev, item: b.item, items: (prev.items || []).concat(b.items || []) };
      return;
    }
    out.push(b);
  }

  function popOrphanSource(): ChatBlock | null {
    const prev = out[out.length - 1];
    if (prev && prev.type === "source" && prev.id === opener) {
      out.pop();
      return prev;
    }
    return null;
  }

  function mergeChecklists(list: ChatBlock[], live: boolean): ChatBlock[] {
    const all = list.filter((b) => b.type === "checklist");
    if (!all.length) return list;
    const last = all[all.length - 1];
    const one: ChatBlock = { ...all[0], item: last.item, steps: last.steps, live: Boolean(live) };
    return list.filter((b) => b.type !== "checklist" || b === all[0]).map((b) => (b === all[0] ? one : b));
  }

  function closeTurn(live: boolean, turnPhases?: SendPhases | null, last?: boolean, stop?: StopState | null) {
    const cur = mergeChecklists(dedupeTurnArtifacts(turn), live);
    turn = [];
    if (stop) {
      trailingSilent = [];
      const first = cur.find((b) => b.items && b.items.length);
      const from = first ? first.items![0].id : cur.length ? cur[0].id : opener || "";
      const rows = cur.filter((b) => b.type === "steps" || b.type === "board").flatMap((b) => b.items || []);
      const isExplicitStop = cur.some((b) => b.explicit) || rows.some(isExplicitMessagingTool);
      for (const b of cur) {
        if (b.type === "steps" || b.type === "board") continue;
        if (isExplicitStop && b.type === "agent" && !b.explicit) continue;
        pushContent(Object.assign(b, { turn: from }));
      }
      const prev = out[out.length - 1];
      const joined = Boolean(prev && prev.type === "checklist" && prev.turn === from);
      if (joined) prev.joined = true;
      const ts = cur.flatMap((b) => b.items || []).map((it) => it.ts || 0).filter(Boolean);
      out.push({
        type: "live", id: "live", items: rows, from, joined,
        start: openerTs || (ts.length ? Math.min(...ts) : 0),
        phases: turnPhases || stop.phases,
        stop: stop.failed ? "failed" : stop.done ? "stopped" : "stopping",
        stopAt: stop.at,
        stopSecs: stop.done ? (stop.done - stop.at) / 1000 : null,
      });
      return;
    }
    if (!cur.length) {
      if (live) {
        out.push({
          type: "live", id: "live", items: [], from: opener || "", opener: opener || "",
          joined: false, start: openerTs, phases: turnPhases || null, waiting: !turnPhases,
        });
      } else {
        const popped = popOrphanSource();
        if (popped) {
          const ts = (popped.items || []).reduce((m, it) => Math.max(m, it.ts || 0), 0);
          trailingSilent.push({ from: "", sources: popped.items || [], ts });
        }
      }
      return;
    }
    const first = cur.find((b) => b.items && b.items.length);
    const from = first ? first.items![0].id : cur[0].id;
    const process = cur.filter((b) => b.type === "steps").flatMap((b) => b.items || []);
    const hasExplicitContent = cur.some((b) => b.explicit);
    // A historical divider-only send is still explicit. Never reveal private prose.
    const hasExplicitSilent = process.some(it => isExplicitSilentTool(it) || isExplicitUserMsgTool(it));
    const hasExplicitUpdate = process.some(isExplicitUpdateTool);
    const isExplicitTurn = hasExplicitContent || hasExplicitSilent || hasExplicitUpdate;
    const meta = (): ChatBlock => {
      const ends = cur.flatMap((b) => b.items || []).map((it) => it.ts || 0).filter(Boolean);
      return {
        type: "meta", id: `m:${opener || from}`, items: process, from, pending: Boolean(live),
        steps: process.length, ts: ends.length ? Math.max(...ends) : 0,
        secs: ends.length ? Math.max(...ends) - Math.min(...ends) : 0,
        md: cur.filter((b) => b.type === "agent" && (!isExplicitTurn || b.explicit))
          .map((b) => String(b.item && b.item.text || "").trim())
          .filter((t) => t && !isNoReply(t)).join("\n\n"),
      };
    };
    const tailBlock = cur.filter((b) => b.type !== "checklist").pop();
    const tail = tailBlock ? tailBlock.type : "checklist";
    const said = cur.filter((b) => b.type !== "steps" && b.type !== "board" && b.type !== "checklist");
    if (last && said.length && said.every((b) => b.type === "failure")) {
      trailingSilent = [];
      const rows = cur.filter((b) => b.type === "steps" || b.type === "board").flatMap((b) => b.items || []);
      for (const b of cur) if (b.type === "checklist") pushContent(Object.assign(b, { turn: from }));
      const prev = out[out.length - 1];
      const joined = Boolean(prev && prev.type === "checklist" && prev.turn === from);
      if (joined) prev.joined = true;
      const ts = cur.flatMap((b) => b.items || []).map((it) => it.ts || 0).filter(Boolean);
      out.push({
        type: "live", id: "live", items: rows, from, opener: opener || "",
        joined, start: openerTs || (ts.length ? Math.min(...ts) : 0),
        phases: turnPhases || null, errors: said.map((b) => b.item!),
      });
      return;
    }
    if (live && (tail === "steps" || tail === "board" || tail === "checklist" || tail === "event")) {
      const rows = cur.filter((b) => b.type === "steps" || b.type === "board").flatMap((b) => b.items || []);
      for (const b of cur) {
        if (b.type === "steps" || b.type === "board") continue;
        if (isExplicitTurn && b.type === "agent" && !b.explicit) continue;
        if (b.type === "agent" && (isNoReply(b.item?.text) || !String(b.item?.text || "").trim())) continue;
        pushContent(Object.assign(b, { turn: from }));
      }
      const prev = out[out.length - 1];
      const joined = Boolean(prev && prev.type === "checklist" && prev.turn === from);
      if (joined) prev.joined = true;
      const ts = cur.flatMap((b) => b.items || []).map((it) => it.ts || 0).filter(Boolean);
      const start = openerTs || (ts.length ? Math.min(...ts) : 0);
      out.push({ type: "live", id: "live", items: rows, from, opener: opener || "", joined, start, phases: turnPhases || null });
      return;
    }
    const agentBlocks = cur.filter((b) => b.type === "agent" && (!isExplicitTurn || b.explicit));
    const hasVisibleAgent = agentBlocks.some((b) => String(b.item?.text || "").trim() && !isNoReply(b.item?.text));
    const lastAgent = agentBlocks[agentBlocks.length - 1];
    const isSilentReply = Boolean(
      !hasExplicitContent && (
        hasExplicitSilent || hasExplicitUpdate ||
        (!hasVisibleAgent && lastAgent && isNoReply(lastAgent.item?.text))
      ),
    );
    const content = isSilentReply
      ? cur.filter((b) => b.type !== "steps" && b.type !== "agent" && b.type !== "checklist")
      : cur.filter((b) => {
          if (b.type === "steps") return false;
          if (isExplicitTurn && b.type === "agent" && !b.explicit) return false;
          if (b.type === "agent" && (isNoReply(b.item?.text) || !String(b.item?.text || "").trim())) return false;
          return true;
        });
    if (!content.length) {
      const popped = (!live || isSilentReply) ? popOrphanSource() : null;
      if (isSilentReply || (!live && (popped || process.length))) {
        const ends = cur.flatMap((b) => b.items || []).map((it) => it.ts || 0).filter(Boolean);
        const ts = ends.length ? Math.max(...ends) : openerTs;
        trailingSilent.push({ from: process.length || isSilentReply ? from : "", sources: openerSources, ts });
      }
      return;
    }
    if (isSilentReply && content.every((b) => b.type === "event")) popOrphanSource();
    trailingSilent = [];
    for (const b of content) pushContent(Object.assign(b, { turn: from }));
    out.push(meta());
    if (live && working) {
      const saidLast = cur[cur.length - 1];
      const it = saidLast.item || (saidLast.items || [])[(saidLast.items?.length || 1) - 1];
      out.push({
        type: "live", id: "live", items: [], from, opener: opener || "",
        joined: false, start: 0, phases: null, rest: true,
        after: `${it?.id || saidLast.id}:${String(it?.text || "").length}`, silent: [],
      });
    }
  }

  for (const block of flat) {
    if (block.type === "turn-break") {
      closeTurn(false);
      opener = `${block.id}:`;
      openerTs = 0;
      openerSources = [];
    } else if (block.type === "user" || block.type === "inbox" || block.type === "source" || (block.type === "event" && block.event !== "compacted")) {
      closeTurn(false);
      if (block.type === "user" || block.type === "inbox" || block.type === "event") trailingSilent = [];
      if (!(block.type === "event" && block.event === "card_action" && block.meta?.suppressed)) {
        out.push(block);
      }
      opener = block.id;
      openerItem = block.item || null;
      openerTs = (block.item && block.item.ts) || 0;
      openerSources = block.type === "source" || block.type === "inbox" ? (block.items || []) : [];
    } else {
      turn.push(block);
    }
  }

  const mine = Boolean(phases && openerItem && (openerItem.id === phases.local || (phases.copies || []).includes(openerItem.id)));
  const rawStop = env.getStopState();
  let stop = rawStop && rawStop.session === appState.sessionId ? rawStop : null;
  if (stop && stop.opener === undefined) stop.opener = opener;
  if (stop && stop.opener !== opener) { stop = null; env.clearStopState(); }
  closeTurn(Boolean(working) || mine, mine ? phases : null, true, stop);

  if (appState.look && appState.look.shape && !out.some((b) => b.type === "live")) {
    out.push({ type: "live", id: "live", items: [], from: "", joined: false, start: 0, phases: null, rest: true, silent: trailingSilent });
  }
  const footer = out.find((b) => b.type === "live");
  if (footer) {
    const current = summaryTurn(appState, lastBlocks, flat, Boolean(working || mine));
    const source = out.at(-2);
    if (working && source?.type === "source" && source.id === opener && out.at(-1) === footer) {
      footer.source = source;
      out.splice(-2, 1);
    }
    footer.summaryTurn = current;
    footer.checklist = progressRows(appState.progress);
    footer.topRows = footer.checklist.filter((r) => r.step.status !== "cancelled");
    footer.progressRows = turnProgress(appState, current, appState.progress, footer.topRows);
    const hasRealSteps = current.steps.some((it) => it.kind !== "thought" || Boolean(String(it.text || "").trim()));
    if (footer.rest && !current.working) {
      footer.lastSteps = { items: current.steps, from: current.from };
    } else if (hasRealSteps || (current.working && footer.progressRows.length)) {
      footer.items = current.steps;
      footer.from = current.from || footer.from;
      if (!footer.after || activeSummaryEntries(appState, footer, isHiddenRevive, hasCite).length) footer.rest = false;
      footer.waiting = false;
      if (!footer.stop) footer.phases = null;
    }
  }
  // Only the newest decision should start loading before layout.
  for (let i = out.length - 1; i >= 0; i--) {
    if (out[i].decisionIds) {
      out[i].newestDecision = true;
      break;
    }
  }
  return out;
}
