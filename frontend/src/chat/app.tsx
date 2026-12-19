// Swarm WebKit main controller: Swift <-> JS bridge, Block.build / StepText
// parity with Transcript.swift, keyed incremental DOM patching, smart sticky
// bottom scrolling, and standalone demo mode.
import {
  artifactIcon, boardBody, boardPosts, boardToolName, boardWho, cardHeaderText, dayStamp,
  FENCE_RE, findCardButton as findCardButtonBase, formatCardCountdown as formatCardCountdownBase,
  formatClock, formatNote, formatSpan, inferArtifactKind, isConnectionError, isExplicitMessagingTool,
  isExplicitSilentTool, isExplicitUpdateTool, isExplicitUserMsgTool, isNoReply, isPendingLook,
  isPendingUserItem, L as LBase, lookSig, mentionsIn, MONTHS_EN, needsTimeGap, normalizeItem, normalizeUserMsg,
  parseCardPress, pendingContentKey, pendingKind, sameOriginFetchUrl, seqIn, SLASH_COMPACT_RE,
  SLASH_RECYCLE_BARE_RE, splitLeadingQuote, squash, stepIcon, stepLine, stepParts, stepSummary,
  stepWaits, stripNoReplyLines, subagentCall, thoughtSections, timeSepLabel as timeSepLabelBase,
  userAttachmentCount,
} from "./format";
import { capsulePhrase } from "./capsule";
import { createThemeAndRichHost } from "./theme";
import { ChatPlaceholder, HomeView, RootSurface } from "./HomeView";
import { PendingTrayController } from "./PendingTray";
import { ArtifactView, buildCodeArtifactPayload } from "./ArtifactHost";
import {
  AnsweredCard, ArtifactCard, AttachedOutputs, InteractiveCard, LiveQuestionCard, QuickReplies,
  renderReactToHtml, type CardRenderCtx,
} from "./Cards";
import { createGestureController } from "./gestures";
import "../fileview/main";

(function () {
  const root = (document.getElementById("root") as HTMLElement);
  const rootSurface = new RootSurface(root);
  const composerMask = (document.getElementById("composer-mask") as HTMLElement);
  const dock = (document.getElementById("composer-dock") as HTMLElement);
  const pendingTray = (document.getElementById("pending-tray") as HTMLElement);
  const pendingTrayCtrl = new PendingTrayController(pendingTray);
  const connPill = (document.getElementById("conn-pill") as HTMLElement);
  const dropRing = (document.getElementById("drop-ring") as HTMLElement);
  const selectionReplyBtn = (document.getElementById("selection-reply") as HTMLElement);
  const msgContextMenu = (document.getElementById("msg-context-menu") as HTMLElement);

  const nativeHandler = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.swarm;
  const esc = (s) => window.SwarmMarkdown.escapeHtml(s);
  // Material Symbols by name, drawn with the bundled font's ligatures; unknown names draw `build`.
  const sym = (name, size = 18) => {
    const known = !window.SWARM_ICONS || window.SWARM_ICONS.has(name);
    return `<span class="sym" style="--sym-size:${size}px" aria-hidden="true">${esc(name && known ? name : "build")}</span>`;
  };

  // Phase-lock every `.spinner` on the page to a shared 800 ms clock so simultaneous spinners
  // step in lockstep regardless of when each one mounted.
  function lockSpinner(el) {
    if (!el || el.nodeType !== 1 || el.dataset.spinLocked) return;
    el.dataset.spinLocked = "1";
    const phase = ((performance.now() % 800) / 1000).toFixed(3);
    el.style.setProperty("--spin-delay", `-${phase}s`);
  }
  function lockSpinnersIn(node) {
    if (!node || node.nodeType !== 1) return;
    if (node.classList && node.classList.contains("spinner")) lockSpinner(node);
    const list = node.querySelectorAll && node.querySelectorAll(".spinner");
    if (list) for (let i = 0; i < list.length; i += 1) lockSpinner(list[i]);
  }
  if (typeof MutationObserver === "function" && document.body) {
    lockSpinnersIn(document.body);
    new MutationObserver((mutations) => {
      for (let i = 0; i < mutations.length; i += 1) {
        const added = mutations[i].addedNodes;
        for (let j = 0; j < added.length; j += 1) {
          if (added[j].nodeType === 1) lockSpinnersIn(added[j]);
        }
      }
    }).observe(document.body, { childList: true, subtree: true });
  }

  function postToSwift(message) {
    if (nativeHandler) {
      nativeHandler.postMessage(message);
    } else {
      window.__swarmSent = window.__swarmSent || [];
      window.__swarmSent.push(message);
    }
  }

  // ---- StepText, Board & Time helpers (from ./format.ts) --------------------
  const isZh = () => appState.lang === "zh";
  const L = (en: string, zh: string) => LBase(appState.lang === "zh" ? "zh" : "en", en, zh);
  const timeSepLabel = (ts: unknown, since: unknown) => timeSepLabelBase(ts, since, appState.lang === "zh" ? "zh" : "en");
  const daySepLabel = (ts: unknown, since: unknown) => timeSepLabel(ts, since);
  const findCardButton = (card: any, actionId: string, cardDesign: any) => findCardButtonBase(card, actionId, cardDesign, appState.lang === "zh" ? "zh" : "en");
  const formatCardCountdown = (targetMs: number) => formatCardCountdownBase(targetMs, appState.lang === "zh" ? "zh" : "en");
  function connText() { return L("Cannot reach model service", "连不上模型服务"); }

  // A step's icon: an MCP plugin's own icon ("plugin:wechat", bundled in plugins/) or a Material Symbol.
  function toolIconHtml(name, size) {
    const m = /^plugin:([a-z0-9-]+)$/.exec(name || "");
    if (m) return `<img class="plugin-icon" src="plugins/${m[1]}.png" width="${size}" height="${size}" alt="" aria-hidden="true">`;
    return sym(name, size);
  }

  function cloneHtml(size) {
    const look = appState.look;
    return look && look.shape ? window.Badge.svg({ shape: look.shape, color: look.color, hollow: true }, size) : "";
  }

  // "[revive] …" broadcasts (after any leading @mentions) wake every member after a restart;
  // Settings > Display can hide them, sent or received.
  function hiddenRevive(text) {
    return Boolean(appState.display.hideRevive) &&
      /^\[revive\]/i.test(String(text || "").replace(/^\s*(?:@[\w.#-]+[ \t,，]*)*/, ""));
  }

  const localCardReceipts = new Map();
  const localCardChoices = new Map();
  const dismissedQuickReplies = new Set();
  const pacedBubbleIds = new Set();
  let countdownTimer = 0;

  // Transcript bubbles split at every user message. The footer follows the running
  // assistant instead. Keep its first opener through commentary and steered sends,
  // including replacement of a local bubble by the runner's saved copy.
  function summaryTurn(flat, working) {
    const previous = lastBlocks.find((b) => b.type === "live")?.summaryTurn;
    const sameSession = previous && previous.session === appState.sessionId;
    const continuing = sameSession && (previous.working || previous.last === flat.at(-1)?.id);
    const resumed = sameSession && !previous.working && working;
    let start = 0;
    let reply = false;
    let silent = false;
    let pinned = false;
    for (let i = 0; i < flat.length; i++) {
      const b = flat[i];
      if (b.type === "turn-break" || (b.type === "event" && (b.event === "recycled" || b.event === "moved")) || (resumed && b.id === previous.last && b.type !== "user")) {
        start = i + 1;
        pinned = reply = silent = false;
      } else if (b.type === "agent" && b.item.kind !== "commentary") {
        if (b.explicit) {
          if (b.lastMessage) { reply = true; silent = false; }
        } else if (!b.item.live && String(b.item.text || "").trim()) {
          silent = isNoReply(b.item.text);
          reply = !silent;
        }
      } else if (b.type === "card" && b.lastMessage) {
        reply = true;
        silent = false;
      } else if (b.type === "steps" && (b.items || []).some((it) => isExplicitSilentTool(it) || isExplicitUpdateTool(it))) {
        silent = true;
        reply = false;
      } else if (["user", "source", "inbox"].includes(b.type) || (b.type === "event" && b.event === "card_action")) {
        // Prefer the engine boundary even on cold load. Older snapshots only
        // have the saved reply and the working state observed in this view.
        const user = b.item.kind === "user" || (b.type === "event" && b.event === "card_action");
        const newTask = user || (b.item.kind === "inbox" && b.item.sender !== "agentix");
        const inferred = (reply && !(pinned && user)) || (silent && newTask);
        if (b.item.turnStart ?? inferred) {
          start = i;
          pinned = false;
        }
        // A steer can be the first input on a partial page. Once older items
        // arrive, allow the real opener to replace that provisional anchor.
        if (continuing && b.id === previous.first && b.item.turnStart !== false) {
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
    const steps = blocks.filter((b) => b.type === "steps" || b.type === "board").flatMap((b) => b.items);
    const openerIds = openers.flatMap((b) => b.items.map((it) => it.id));
    return { session: appState.sessionId, working, first: openerIds[0], last: flat.at(-1)?.id, openerIds, steps,
      from: steps[0]?.id, start: openers[0]?.item.ts || 0, reply };
  }

  function turnProgress(turn, progress, rows) {
    if (!rows.length) return [];
    // Progress SSE can arrive ahead of the transcript, or the call can be off-page.
    if (turn.start && progress?.updated > turn.start) return rows;
    if (!turn.first && appState.hasOlder && !turn.reply && rows.some((r) => ["working", "pending"].includes(r.step.status))) return rows;
    return [];
  }

  // A transcript bubble can start at a steer. Only a new engine turn closes
  // the previous commentary. Older engines have no turnStart flag, so look
  // for an input after a saved reply or failure, even across trailing tools.
  function commentaryStart(items, working) {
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

  function hasCite(it) {
    return Boolean(it && typeof it.cite === "string" && it.cite.trim());
  }

  // A Codex task can be interrupted after answering several inputs, without
  // a final message. Keep the last saved text per user input in that case.
  // An actual final (including NO_REPLY) closes the entire task across Steers.
  function repliesWithoutFinal(items, end) {
    const keep = new Set();
    const replies = new Map();
    let input: any = null;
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
        // Only explicit engine boundaries distinguish Steer from a new task.
        const forwarded = it.kind === "inbox" && hasCite(it) && !hiddenRevive(it.text);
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

  function buildBlocks(items, working, phases) {
    const flat: any[] = [];
    let run: any[] = [];
    let board: any[] = [];
    function flushRun() {
      if (!run.length) return;
      flat.push({
        type: "steps",
        id: `g:${run[0].id}`,
        items: run,
      });
      run = [];
    }
    // A board run with something to read becomes a card; one with only status checks and waits
    // goes back to being step rows, so nothing disappears from the work fold.
    function flushBoard() {
      if (!board.length) return;
      const items = board;
      board = [];
      // Messages are content and stay in the transcript; waits, status checks and empty reads are
      // process, so they never get here (they join the run of steps).
      const posts = items.flatMap(boardPosts).filter((p) => !hiddenRevive(p.text));
      const rows = posts.map((p) => ({ post: p }));
      if (!rows.length) return;
      flushRun();
      flat.push({ type: "board", id: `b:${items[0].id}`, items, posts, rows });
    }

    const showFrom = commentaryStart(items, working);
    const savedReplies = repliesWithoutFinal(items, showFrom);

    // Pre-pass for explicit messaging protocol: collect silent update_message patches,
    // card button press receipts (converted into centered card_action timeline events),
    // and the latest visible user/explicit-message index so suggested_replies show on the latest only.
    const updatesByMsgId = new Map();
    const cardReceipts = new Map();
    const cardPressById = new Map();
    let lastVisibleUserIdx = -1;
    let lastExplicitMsgIdx = -1;
    for (let i = 0; i < items.length; i += 1) {
      const it = items[i];
      if (it.kind === "tool" && it.tool && it.tool.name === "update_message" && it.tool.status === "done") {
        const um = it.tool.msg && typeof it.tool.msg === "object" ? it.tool.msg : {};
        const mid = String(um.message_id || um.messageId || "").trim();
        if (mid) {
          const prev = updatesByMsgId.get(mid) || {};
          const next = Object.assign({}, prev);
          if (typeof um.text === "string") next.text = um.text;
          if (um.card && typeof um.card === "object" && Array.isArray(um.card.blocks) && um.card.blocks.length) next.card = um.card;
          const cd = um.card_design || um.cardDesign;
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
      }
    }

    function hasNearbyEvent(idx, evKind) {
      const isTurnStop = (c) => c && (c.kind === "user" || (c.kind === "agent" && !c.live) || isExplicitUserMsgTool(c));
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
            let bubbles = msg.bubbles.slice();
            let card = msg.card;
            let cardDesign = msg.cardDesign;
            // Apply silent in-place update_message edits targeting any bubble id or headId.
            const targetIds = msg.ids.length ? msg.ids : (msg.headId ? [msg.headId] : []);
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
            // Deduplicate fallback text when it simply repeats the card header.
            const hText = cardHeaderText(card);
            if (card && bubbles.length === 1 && hText && bubbles[0].trim() === hText) {
              bubbles = [];
            }
            if (!bubbles.length && !card && !msg.attachedOutputs.length) {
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
            for (let bi = 0; bi < bubbles.length; bi += 1) {
              const bid = targetIds[bi] || msg.headId || item.id;
              flat.push({
                type: "agent",
                id: `${item.id}:b${bi}`,
                item: Object.assign({}, item, { kind: "agent", text: bubbles[bi], live: false, msgId: bid }),
                items: [item],
                explicit: true,
                headId: msg.headId || item.id,
                bubbleIdx: bi,
                bubbleCount: bubbles.length,
                lastMessage: msg.lastMessage && bi === bubbles.length - 1 && !card,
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
            if (card) {
              let receipt: any = null;
              for (const cid of targetIds.concat(msg.headId ? [msg.headId] : [])) {
                const committed = cardReceipts.get(cid);
                const local = localCardReceipts.get(cid);
                if (committed) {
                  const matched = findCardButton(card, committed.actionId, cardDesign);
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
                card,
                cardDesign,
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
          // update_steps reports the whole checklist each time; a turn shows it once (closeTurn).
          if (item.tool && item.tool.name === "update_steps" && Array.isArray(item.tool.steps) && item.tool.steps.length) {
            flushBoard();
            flushRun();
            flat.push({ type: "checklist", id: `cl:${item.id}`, item, items: [item], steps: item.tool.steps });
            break;
          }
          const art = extractToolArtifact(item);
          if (art && item.tool && item.tool.status !== "failed" && item.tool.status !== "canceled") {
            flushBoard();
            flushRun();
            flat.push({ type: "artifact", id: `art:${item.id}`, item, artifact: art, items: [item] });
            break;
          }
          // What an agent sends (a post, a message, a new member's brief) is content when Settings >
          // Display shows agent messages; otherwise, like what it reads from the board, it is a step.
          if (appState.display.showAgentMessages && boardToolName(item) && boardPosts(item).some((p) => p.dir !== "in")) {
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
              meta: { card_msg_id: pressed.msgId, action_id: pressed.actionId, label: pressed.label },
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
          flat.push({ type: "turn-break", id: item.id, items: [] as any[] });
          break;
        case "inbox":
          if (hiddenRevive(item.text)) break;
          flushBoard();
          flushRun();
          // Any board post carrying a user `cite` renders as the user's soft mist-blue user bubble
          // with the forwarding agent named above and no source line.
          if (hasCite(item)) {
            flat.push({ type: "user", id: item.id, item, items: [item] });
            break;
          }
          // Another agent's message opens the turn it wakes. It shows only when asked for; otherwise the
          // turn's source line names who sent it (one line for the posts of one wake).
          if (!hiddenAgentInbox()) {
            flat.push({ type: "inbox", id: item.id, item, items: [item] });
          } else if (!item.turnStart && flat.length && flat[flat.length - 1].type === "source" && flat[flat.length - 1].item.kind === "inbox") {
            flat[flat.length - 1].items.push(item);
          } else {
            flat.push({ type: "source", id: item.id, item, items: [item] });
          }
          break;
        case "wake":
          // The agent's own timer or background job started the turn.
          flushBoard();
          flushRun();
          flat.push({ type: "source", id: item.id, item, items: [item] });
          break;
        case "commentary":
          if (index < showFrom && !savedReplies.has(item.id)) break;
          // Fall through to non-streaming / legacy handling.
        case "agent": {
          // Streaming text is retired across the app: hold back live
          // in-flight assistant tokens while the compact working capsule represents progress,
          // and keep finished pre-cutover history bubbles readable.
          if (item.live) break;
          const cleaned = isNoReply(item.text) ? item.text : stripNoReplyLines(item.text);
          const normalized = cleaned === item.text ? item : Object.assign({}, item, { text: cleaned });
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
          // Notes (background task finished, timer ended, agy's system notices) show only when
          // asked for; hidden, the steps around them stay in one fold.
          if (!appState.display.showEvents) break;
          flushBoard();
          flushRun();
          flat.push({ type: "note", id: item.id, item, items: [item] });
          break;
      }
    }
    flushBoard();
    flushRun();

    const out: any[] = [];
    let turn: any[] = [];
    function dedupeTurnArtifacts(list) {
      const lastByPath = new Map();
      list.forEach((b, idx) => {
        if (b.type === "artifact" && b.artifact && b.artifact.relPath) {
          lastByPath.set(b.artifact.relPath, idx);
        }
      });
      if (!lastByPath.size) return list;
      return list.filter((b, idx) => b.type !== "artifact" || !b.artifact || !b.artifact.relPath || lastByPath.get(b.artifact.relPath) === idx);
    }
    // Two message panels or failures that only process stood between become one block.
    function pushContent(b) {
      if ((b.type === "ref-source" || b.explicit) && opener) {
        // Explicit send_message bubbles only draw a source hairline arc from referenced_agent_ids
        //: drop any automatic wake/timer/task/System/inbox source line,
        // even if a checklist or artifact appeared earlier in the same turn.
        for (let k = out.length - 1; k >= 0; k--) {
          if (out[k].type === "source" && out[k].id === opener) {
            out.splice(k, 1);
            break;
          }
        }
      }
      const prev = out[out.length - 1];
      if (b.type === "board" && prev && prev.type === "board" && prev.turn === b.turn) {
        out[out.length - 1] = Object.assign({}, prev, {
          items: prev.items.concat(b.items), posts: prev.posts.concat(b.posts), rows: prev.rows.concat(b.rows),
        });
        return;
      }
      if (b.type === "failure" && prev && prev.type === "failure" && prev.turn === b.turn) {
        out[out.length - 1] = Object.assign({}, prev, {
          item: b.item,
          items: prev.items.concat(b.items),
        });
        return;
      }
      out.push(b);
    }
    // A turn shows only its content (text, messages, members, artifacts, questions, failures). Its
    // process also appears in the floating steps card and the full Reasoning sheet.
    // The message that opened the turn names its time and steps, which stay put while the turn's own
    // items are renamed (live text once saved).
    let opener: any = null;
    let openerItem: any = null;
    let openerTs = 0;
    let openerSources: any[] = [];
    let trailingSilent: any[] = [];
    function popOrphanSource() {
      const prev = out[out.length - 1];
      if (prev && prev.type === "source" && prev.id === opener) {
        out.pop();
        return prev;
      }
      return null;
    }
    // A turn's checklist is one block, where its first update_steps came, showing the latest list.
    function mergeChecklists(list, live) {
      const all = list.filter((b) => b.type === "checklist");
      if (!all.length) return list;
      const last = all[all.length - 1];
      const one = Object.assign({}, all[0], { item: last.item, steps: last.steps, live: Boolean(live) });
      return list.filter((b) => b.type !== "checklist" || b === all[0]).map((b) => (b === all[0] ? one : b));
    }
    function closeTurn(live, phases?, last?, stop?) {
      const cur = mergeChecklists(dedupeTurnArtifacts(turn), live);
      turn = [];
      // A turn the user stopped keeps its card, with Stopping and then Stopped as its newest line, until
      // the next message; what it said before the stop stays above it.
      if (stop) {
        trailingSilent = [];
        const first = cur.find((b) => b.items && b.items.length);
        const from = first ? first.items[0].id : cur.length ? cur[0].id : opener || "";
        const rows = cur.filter((b) => b.type === "steps" || b.type === "board").flatMap((b) => b.items);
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
        out.push({ type: "live", id: "live", items: rows, from, joined, start: openerTs || (ts.length ? Math.min(...ts) : 0),
          phases: phases || stop.phases, stop: stop.failed ? "failed" : stop.done ? "stopped" : "stopping",
          stopAt: stop.at, stopSecs: stop.done ? (stop.done - stop.at) / 1000 : null });
        return;
      }
      // A turn that has started working (whether the user sent a message here, or another agent, a
      // timer, a brief or another device woke it) shows its card at once before the first step.
      if (!cur.length) {
        if (live) {
          out.push({ type: "live", id: "live", items: [] as any[], from: opener || "", opener: opener || "",
          joined: false, start: openerTs, phases, waiting: !phases });
        } else {
          // A finished wake/turn with no steps and no reply leaves no orphan source line in the stream.
          const popped = popOrphanSource();
          if (popped) {
            const ts = (popped.items || []).reduce((m, it) => Math.max(m, it.ts || 0), 0);
            trailingSilent.push({ from: "", sources: popped.items || [], ts });
          }
        }
        return;
      }
      const first = cur.find((b) => b.items && b.items.length);
      const from = first ? first.items[0].id : cur[0].id;
      const process = cur.filter((b) => b.type === "steps").flatMap((b) => b.items);
      const hasExplicitContent = cur.some((b) => b.explicit);
      const hasExplicitSilent = process.some(isExplicitSilentTool);
      const hasExplicitUpdate = process.some(isExplicitUpdateTool);
      const isExplicitTurn = hasExplicitContent || hasExplicitSilent || hasExplicitUpdate;
      const meta = () => {
        const ends = cur.flatMap((b) => b.items).map((it) => it.ts || 0).filter(Boolean);
        return {
          type: "meta", id: `m:${opener || from}`, items: process, from, pending: Boolean(live),
          steps: process.length, ts: ends.length ? Math.max(...ends) : 0,
          secs: ends.length ? Math.max(...ends) - Math.min(...ends) : 0,
          // What the turn said, as written, for its copy button.
          md: cur.filter((b) => b.type === "agent" && (!isExplicitTurn || b.explicit))
            .map((b) => String(b.item && b.item.text || "").trim())
            .filter((t) => t && !isNoReply(t)).join("\n\n"),
        };
      };
      // The checklist is not where the turn has got to: right after an update the live area stays.
      const tailBlock = cur.filter((b) => b.type !== "checklist").pop();
      const tail = tailBlock ? tailBlock.type : "checklist";
      // The last turn failing before it said anything keeps its card, the error as its newest line
      // (it came in like any step), instead of the card going and a red line taking its place.
      const said = cur.filter((b) => b.type !== "steps" && b.type !== "board" && b.type !== "checklist");
      if (last && said.length && said.every((b) => b.type === "failure")) {
        trailingSilent = [];
        const rows = cur.filter((b) => b.type === "steps" || b.type === "board").flatMap((b) => b.items);
        for (const b of cur) if (b.type === "checklist") pushContent(Object.assign(b, { turn: from }));
        const prev = out[out.length - 1];
        const joined = Boolean(prev && prev.type === "checklist" && prev.turn === from);
        if (joined) prev.joined = true;
        const ts = cur.flatMap((b) => b.items || []).map((it) => it.ts || 0).filter(Boolean);
        out.push({ type: "live", id: "live", items: rows, from, opener: opener || "",
          joined, start: openerTs || (ts.length ? Math.min(...ts) : 0),
          phases, errors: said.map((b) => b.item) });
        return;
      }
      if (live && (tail === "steps" || tail === "board" || tail === "checklist" || tail === "event")) {
        // While the turn works it keeps one fixed area below what it has said so far, showing its
        // latest steps; messages to and from other agents are rows there too, and once the turn
        // ends they stay in the transcript as message panels.
        const rows = cur.filter((b) => b.type === "steps" || b.type === "board").flatMap((b) => b.items);
        for (const b of cur) {
          if (b.type === "steps" || b.type === "board") continue;
          if (isExplicitTurn && b.type === "agent" && !b.explicit) continue;
          if (b.type === "agent" && (isNoReply(b.item.text) || !String(b.item.text || "").trim())) continue;
          pushContent(Object.assign(b, { turn: from }));
        }
        // A checklist right above the live area shares one pane with it.
        const prev = out[out.length - 1];
        const joined = Boolean(prev && prev.type === "checklist" && prev.turn === from);
        if (joined) prev.joined = true;
        const ts = cur.flatMap((b) => b.items || []).map((it) => it.ts || 0).filter(Boolean);
        const start = openerTs || (ts.length ? Math.min(...ts) : 0);
        out.push({ type: "live", id: "live", items: rows, from, opener: opener || "",
          joined, start, phases });
        return;
      }
      const agentBlocks = cur.filter((b) => b.type === "agent" && (!isExplicitTurn || b.explicit));
      const hasVisibleAgent = agentBlocks.some((b) => String(b.item.text || "").trim() && !isNoReply(b.item.text));
      const lastAgent = agentBlocks[agentBlocks.length - 1];
      const isSilentReply = Boolean(
        !hasExplicitContent && (
          hasExplicitSilent || hasExplicitUpdate ||
          (!hasVisibleAgent && lastAgent && isNoReply(lastAgent.item.text))
        )
      );
      // A turn whose only reply starts with NO_REPLY or ended with no_reply_needed / update_message
      // hides plain text scratchpad and folds into the resting avatar. In any explicit-messaging
      // turn, drop stray plain-text scratchpad blocks regardless of position.
      const content = isSilentReply
        ? cur.filter((b) => b.type !== "steps" && b.type !== "agent" && b.type !== "checklist")
        : cur.filter((b) => {
            if (b.type === "steps") return false;
            if (isExplicitTurn && b.type === "agent" && !b.explicit) return false;
            if (b.type === "agent" && (isNoReply(b.item.text) || !String(b.item.text || "").trim())) return false;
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
      if (isSilentReply && content.every((b) => b.type === "event")) {
        popOrphanSource();
      }
      trailingSilent = [];
      for (const b of content) pushContent(Object.assign(b, { turn: from }));
      out.push(meta());
      // Still working after what it wrote: the
      // card rests while the text may be the turn's end, then says it is working (liveArea.update).
      if (live && working) {
        const said = cur[cur.length - 1];
        const it = said.item || (said.items || [])[said.items ? said.items.length - 1 : 0] || {};
        out.push({ type: "live", id: "live", items: [] as any[], from, opener: opener || "",
          joined: false, start: 0, phases: null, rest: true,
          after: `${it.id || said.id}:${String(it.text || "").length}`, silent: [] as any[] });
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
        out.push(block);
        opener = block.id;
        openerItem = block.item || null;
        openerTs = (block.item && block.item.ts) || 0;
        openerSources = block.type === "source" || block.type === "inbox" ? (block.items || []) : [];
      } else {
        turn.push(block);
      }
    }
    // Only a send in the transcript can start the footer clock. Queued sends wait in the tray.
    const mine = phases && openerItem && (openerItem.id === phases.local || (phases.copies || []).includes(openerItem.id));
    // Stop belongs to the turn it was pressed in; the next message starts a turn without it.
    let stop = stopState && stopState.session === appState.sessionId ? stopState : null;
    if (stop && stop.opener === undefined) stop.opener = opener;
    if (stop && stop.opener !== opener) stop = stopState = null;
    closeTurn(Boolean(working) || Boolean(mine), mine ? phases : null, true, stop);
    // Preserve the footer slot even when the turn left no visible content.
    if (appState.look && appState.look.shape && !out.some((b) => b.type === "live")) {
      out.push({ type: "live", id: "live", items: [] as any[], from: "", joined: false, start: 0, phases: null, rest: true,
        silent: trailingSilent });
    }
    const footer = out.find((b) => b.type === "live");
    if (footer) {
      const current = summaryTurn(flat, Boolean(working || mine));
      // An uncommitted wake occupies the avatar row until it has content
      // to introduce. Rebuilding from flat promotes it with the first reply.
      const source = out.at(-2);
      if (working && source?.type === "source" && source.id === opener && out.at(-1) === footer) {
        footer.source = source;
        out.splice(-2, 1);
      }
      footer.summaryTurn = current;
      // The list is session-wide. Only this turn's own progress can drive its avatar status.
      footer.checklist = progressRows(appState.progress);
      footer.topRows = footer.checklist.filter(r => r.step.status !== "cancelled");
      footer.progressRows = turnProgress(current, appState.progress, footer.topRows);
      const hasRealSteps = current.steps.some((it) => it.kind !== "thought" || Boolean(String(it.text || "").trim()));
      if (footer.rest && !current.working) {
        footer.lastSteps = { items: current.steps, from: current.from };
      } else if (hasRealSteps || (current.working && footer.progressRows.length)) {
        footer.items = current.steps;
        footer.from = current.from || footer.from;
        // Keep the footer resting while the reply takes over. Earlier tool
        // calls remain available in Steps but are no longer the current step.
        if (!footer.after || activeSummaryEntries(footer).length) footer.rest = false;
        footer.waiting = false;
        if (!footer.stop) footer.phases = null;
      }
    }
    return out;
  }

  // ---- Application State ----------------------------------------------------

  const appState: Record<string, any> = {
    platform: "ios",
    lang: "en",
    hardwareKeyboard: false,
    theme: "auto", // "light" | "dark" | "auto"
    screen: "none", // "chat" | "home" | "artifact" | "none"
    sessionId: null,
    title: "",
    working: false,
    linkDown: false, // this device's own link to the runner is down (the Reconnecting pill)
    closedThrough: null,
    question: null,
    readOnly: false,
    model: null,
    models: [] as any[],
    members: [] as any[],
    // Every board agent's name by its id (from the app, `Mentions.labels`), for "@id" in sent messages.
    agentLabels: {},
    // Every board agent's mark ({shape, color, name, label, conversation}) by its id and by its
    // conversation, from the app (`Mentions.labels`, i.e. AppModel.look(of:)). The page never makes a mark.
    agentLooks: {},
    artifacts: [] as any[],
    progress: null,
    liveSummary: null,
    look: null, // the conversation's own avatar ({shape, color, state, pose})
    backgroundTasks: [] as any[],
    artifactKey: "",
    artifact: null,
    insetTop: 0,
    insetBottom: 0,
    hasOlder: false,
    loading: false,
    error: null,
    itemsMap: new Map(),
    itemsOrder: [] as any[],
    // Display options from the conversation details (Swift UserDefaults)
    display: { showEvents: false, hideRevive: false, showAgentMessages: false },
    // Home state
    home: {
      active: [] as any[],
      error: null,
    },
  };

  // ---- Theme, Sandboxed Generative UI (<agent-embed>) & Rich Hydration ------
  const themeHost = createThemeAndRichHost({
    getTheme: () => appState.theme,
    setThemeState: (next) => { appState.theme = next; },
    getPlatform: () => appState.platform,
    getScreen: () => appState.screen,
    getInsetTop: () => appState.insetTop,
    getInsetBottom: () => appState.insetBottom,
    getRoot: () => root,
    isReduceMotion: () => reduceMotion.matches,
    isLoopActive: () => Boolean(loopRaf),
    pinBlock: () => pinBlock(),
    stabilize: () => stabilize(),
    followBottom: (ms) => followBottom(ms),
    findSessionArtifact: (relPath) => findSessionArtifact(relPath),
  });
  const {
    liveEmbeds, effectiveTheme, registerEmbed, broadcastInsetToEmbeds,
    applyTheme, goToSlide, hydrateRichContent,
  } = themeHost;

  // ---- Inline Artifact Helpers ----------------------------------------------

  function findSessionArtifact(relPath) {
    if (!relPath || !Array.isArray(appState.artifacts)) return null;
    const norm = String(relPath).replace(/^\/+/, "");
    return appState.artifacts.find((a) => a && (a.relPath === norm || a.id === norm || a.name === norm)) || null;
  }

  function extractToolArtifact(item) {
    if (!item || item.kind !== "tool" || !item.tool) return null;
    const raw = item.tool.artifact && typeof item.tool.artifact === "object" ? item.tool.artifact : null;
    if (!raw || raw.userFacing === false) return null;
    const relPath = String(raw.relPath || raw.name || "").replace(/^\/+/, "");
    if (!relPath) return null;
    const live = findSessionArtifact(relPath);
    const kind = (live && live.kind) || raw.kind || inferArtifactKind(relPath);
    const name = (live && live.name) || raw.name || relPath.split("/").pop();
    const requestFeedback = live ? Boolean(live.requestFeedback) : Boolean(raw.requestFeedback);
    const approved = live ? Boolean(live.approved) : Boolean(raw.approved);
    const convId = raw.sessionId || appState.sessionId || "";
    const url = resolveMediaUrl((live && live.url) || raw.url || (convId ? window.SwarmMarkdown.brainMediaUrl(convId, relPath) : ""));
    return { name, relPath, kind, requestFeedback, approved, sessionId: convId, url };
  }

  function renderArtifactCardHtml(block) {
    return renderReactToHtml(<ArtifactCard block={block} sessionId={appState.sessionId || ""} sym={sym} />);
  }

  // Persistent UI states across incremental patches
  const openFolds = new Set();
  const openQuoteFolds = new Set();
  const blockNodes = new Map(); // blockId -> { el, sig }
  const itemSeenBatch = new Map(); // itemId -> batch number when first seen
  let patchBatch = 0;
  let transcriptEl: any = null;
  let stickToBottom = true;
  const OLDER_TIMEOUT_MS = 8000;
  const OLDER_MAX_RETRIES = 2;
  const OLDER_RETRY_BASE_MS = 2000;
  let olderFill = { session: null, waitingFor: undefined, since: 0, pages: 0, retries: 0, retryAfter: 0 };
  // Older items that arrived while the reader's finger or momentum still moved the page: the
  // transcript keeps starting at this item until the page has settled (see holdOlder).
  let olderHold: any = null;
  let olderHoldTimer = 0;
  let olderTimeoutTimer = 0;
  let olderRetryTimer = 0;
  let renderedFirst: any = null;
  let isAutoScrolling = false;
  let lastBlocks: any[] = [];
  let pendingRenderRaf = 0;
  const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)");

  function distanceFromBottom() {
    const doc = document.documentElement;
    return Math.max(0, doc.scrollHeight - (window.scrollY + window.innerHeight));
  }

  const glideMs = 80;
  const jumpMs = 240;
  const jumpK = 4;
  const jumpNorm = 1 - Math.exp(-jumpK);
  let bottomJump: any = null;
  function scrollToBottom(smooth) {
    // The content's end, never the spacer's: jumping to the spacer's end while a turn worked (when
    // the spacer does not ease) left the whole screen blank until the chat was switched.
    floorTotal = 0;
    setFloor(0);
    floorTotal = contentHeight();
    stickToBottom = true;
    bottomJump = null;
    if (smooth) {
      // A tap ends the previous scroll gesture (touch, wheel, or key). Let the existing follower
      // own the glide so its writes cannot cancel a competing native smooth scroll or be cut short
      // by a trailing wheel/key scroll event.
      lastReaderScroll = -1e9;
      lastWheel = -1e9;
      lastScrollKey = -1e9;
      wheelPending = false;
      releasedAt = 0;
      const end = floorTotal - window.innerHeight;
      const jump = bottomJump = { start: performance.now(), end, gap: end - window.scrollY, force: false };
      // Start the glide at the tap, independent of any queued reader frame.
      if (loopRaf) cancelAnimationFrame(loopRaf);
      loopRaf = 0;
      followBottom();
      // Guarantee bounded settling at jumpMs even when display frames or timers are throttled
      // (e.g. headless Mac under build load) or the transcript is very tall.
      setTimeout(() => {
        if (bottomJump === jump) {
          jump.force = true;
          followNow(loopContent);
        }
      }, jumpMs + 16);
    } else {
      setScroll(Math.max(0, document.documentElement.scrollHeight - window.innerHeight));
    }
    pinBlock();
  }

  // ---- Scroll position ------------------------------------------------------
  // Only three things move the transcript (measured in the iPhone simulator's WKWebView, build 44):
  // 1. Content that changes above what is on screen never moves what is on screen. WebKit has no CSS
  //    scroll anchoring (`overflow-anchor`), so the page does it: the first block on screen keeps its
  //    place, corrected in the same frame before paint. Without it a turn folding its steps above
  //    the screen threw the text being read about 100pt back.
  // 2. At the bottom, new content glides into view (time constant 80 ms).
  // 3. When the page's end comes up while following the bottom (the composer back to one line after
  //    a send, a block folding), a spacer under the transcript takes the lost height. It
  //    waits for what comes next (the sent message, the next tool step) to fill it, then eases away.
  //    Easing it away at once dropped the transcript 57pt in the 20 ms before the sent message arrived.
  // A finger, momentum or the rubber band owns scrolling until the reader stops.
  // While the keyboard moves only the layout correction below can follow the dock.
  let touching = false;
  let touchMoved = false;
  let releasedAt = 0;      // touchend time until the page has settled, then 0
  let lastNativeScroll = 0;
  let viewportBusyUntil = 0;
  let lastScrollY = 0;
  let lastReaderScroll = -1e9; // the reader's last scroll: wheel, trackpad (and its momentum), keys
  function readerScrolling(now) {
    return touching || now - lastReaderScroll < 160 ||
      (releasedAt > 0 && (now - releasedAt < 120 || now - lastNativeScroll < 160));
  }

  function settling(now) {
    return now < viewportBusyUntil || readerScrolling(now);
  }

  let ownScrollY = -1;     // where the page's own last write put it
  function setScroll(y, smooth?) {
    isAutoScrolling = true;
    window.scrollTo({ left: 0, top: y, behavior: smooth ? "smooth" : "auto" });
    lastScrollY = ownScrollY = window.scrollY;
    requestAnimationFrame(() => { isAutoScrolling = false; });
  }

  const topFade = (() => {
    const el = document.createElement("div");
    el.id = "top-fade";
    el.className = "top-fade";
    el.setAttribute("aria-hidden", "true");
    document.body.appendChild(el);
    return el;
  })();
  function syncTopFade() {
    topFade.classList.toggle("on", appState.screen === "chat" && window.scrollY > 4);
  }

  const safeProbe = document.createElement("div");
  safeProbe.setAttribute("aria-hidden", "true");
  safeProbe.style.cssText = "position:fixed;top:0;left:0;width:0;height:0;visibility:hidden;pointer-events:none;padding-top:calc(var(--inset-top) + var(--safe-top));padding-bottom:calc(var(--inset-bottom) + var(--safe-bottom));";
  document.body.appendChild(safeProbe);

  function getSafeTop() {
    return parseFloat(getComputedStyle(safeProbe).paddingTop) || 0;
  }
  function getSafeBottom() {
    return parseFloat(getComputedStyle(safeProbe).paddingBottom) || 0;
  }

  let lastViewportWidth = window.innerWidth;
  let lastVvHeight = 0;
  // The software keyboard under the composer, as the app reports it with the composer (`dock`).
  let lastKbOpen = false;

  function hasHardwareKeyboard() {
    return appState.platform === "mac" || appState.hardwareKeyboard;
  }

  function setHardwareKeyboard(connected) {
    const next = Boolean(connected);
    document.documentElement.dataset.hwKeyboard = next ? "1" : "0";
    appState.hardwareKeyboard = next;
  }

  // The keyboard never resizes the page (the composer is native and rides above the keyboard on its
  // own): what changes the viewport here is the window or the pane.
  function syncVisualViewport() {
    const vv = window.visualViewport;
    const vw = window.innerWidth;
    const vh = vv ? vv.height : window.innerHeight;
    const widthChanged = Math.abs(vw - lastViewportWidth) > 20;
    if (widthChanged) {
      lastViewportWidth = vw;
      // Text reflowing at a new width (the window resized, the pane opened) is not content giving
      // way: a conversation whose lines now fit wider must give the height back instead of keeping
      // it as blank space under the turn. The pinned block holds the reading position through it.
      if (appState.screen === "chat") { floorGiving = true; floorTotal = contentHeight(); setFloor(0); }
    }
    setUserClampHeight(vh);
    const vhPx = Math.round(vh);
    const heightChanged = vhPx !== lastVvHeight;
    if (heightChanged) {
      lastVvHeight = vhPx;
      document.documentElement.style.setProperty("--vv-height", `${vhPx}px`);
    }
    if (widthChanged || heightChanged) {
      syncPendingScrollable();
      syncDock();
      if (appState.screen === "chat" && stickToBottom) followBottom();
    }
  }

  window.addEventListener("resize", syncVisualViewport);
  if (window.visualViewport) {
    window.visualViewport.addEventListener("resize", syncVisualViewport);
    window.visualViewport.addEventListener("scroll", syncVisualViewport);
  }

  // The pinned blocks: where they sat in the document, and the scroll position, when last seen.
  // Reading further up we anchor from the first visible block downward; at the bottom we anchor
  // from the last content block upward, skipping ephemeral turn-source lines (which collapse away
  // when a silent turn finishes) and keeping fallback anchors so a single removed/leaving block
  // never drops the scroll anchor.
  let pin: any = null;
  let foldAnchor: any = null;
  function pinBlock() {
    pin = null;
    if (appState.screen !== "chat" || !transcriptEl) return;
    const anchors = visiblePinAnchors(stickToBottom);
    if (anchors.length) {
      const y = window.scrollY;
      pin = { anchors: anchors.map((el) => ({ el, top: el.getBoundingClientRect().top + y })), y };
    }
  }
  // `lost`: the page just got shorter and WebKit pulled it back to its end. That is undone even while
  // the keyboard moves (the composer's bottom padding drops by the home indicator's 26pt once it is up).
  function holdPin(now, lost) {
    if (!pin || touching || (settling(now) && !lost)) return;
    const anchor = pin.anchors.find((a) => a.el.isConnected && !a.el.classList.contains("leaving") && !a.el.classList.contains("kept"));
    if (!anchor) return;
    // A fold can span many fractional steps. Measure against the answer's
    // original screen position so rounding each scroll write cannot add up.
    const top = anchor.el.getBoundingClientRect().top;
    const moved = stickToBottom && foldAnchor?.el === anchor.el
      ? top + window.scrollY - foldAnchor.top - pin.y
      : top + window.scrollY - anchor.top;
    // The spacer under the transcript keeps the page's height while new content fills it, which
    // would leave no room to scroll for a block growing above the pinned one: it grows by that much.
    const short = pin.y + moved - (document.documentElement.scrollHeight - window.innerHeight);
    if (short > 0.5 && floorHeight() > 0) { floorTotal += short; setFloor(floorTotal - contentHeight()); }
    const want = Math.max(0, Math.min(pin.y + moved, document.documentElement.scrollHeight - window.innerHeight));
    if (Math.abs(want - window.scrollY) >= 0.5) setScroll(want);
  }

  // The spacer under the transcript.
  let floorEl: any = null;
  // The conversation never gets shorter while a turn runs (the user): room that content gives up (the
  // work area resting, a progress list folding, the composer after a send) stays as the spacer until
  // new content fills it, so nothing above slides down. It is never blank space the reader keeps:
  // it holds only what the viewport can see, a draft box or a width reflow gives its room straight
  // back, and once the turn is idle and still it eases to nothing (: 385pt of blank
  // stayed between the resting avatar and the composer).
  let floorTotal = 0;      // the page height the spacer keeps
  let floorKeepUntil = 0;  // a composer that gets shorter until here is a send, not an edited draft
  let sendFollowUntil = 0; // keep scrolling a just-sent user message into view above the composer
  let floorLastN = -1;     // the content's height when it last changed
  let floorSteadyAt = 0;   // when the content's height last stopped changing
  // True from the spacer's first eased frame until anything else moves the page (new content, the
  // reader scrolling): the scroll it causes arrives in its own time, up to 200ms later on a busy
  // Mac, so what marks it is this state and not a window of milliseconds.
  let floorEasing = false;
  // True while the spacer is handing room back on purpose (cut away below the screen, a width
  // reflow, the ease): until the content's height changes again, a page that got shorter got
  // shorter because of this. Both reach the flight recorder, so a bug report reads the spacer's
  // own work as what it is instead of as the page getting shorter under the reader (trace.js).
  let floorGiving = false;
  function tellTrace() {
    if (window.SwarmTrace && window.SwarmTrace.spacer) window.SwarmTrace.spacer(floorGiving, floorEasing, floorHeight);
  }
  function setFloorEasing(on) {
    floorEasing = on;
    if (on) floorGiving = true;
    tellTrace();
  }
  function floorHeight() { return floorEl && floorEl.parentNode === root ? floorEl.offsetHeight : 0; }
  function contentHeight() {
    // The body's 100dvh minimum can still span the pre-keyboard viewport.
    // Following that empty space scrolls a short chat offscreen and the
    // working turn's spacer then preserves the wrong offset.
    const height = appState.screen === "chat" ? root.offsetHeight : document.documentElement.scrollHeight;
    return height - floorHeight();
  }
  function setFloor(h) {
    h = Math.max(0, Math.round(h));
    const was = floorHeight();
    if (h === was) return;
    if (h < was && !floorGiving) { floorGiving = true; tellTrace(); }
    if (!floorEl) {
      floorEl = document.createElement("div");
      floorEl.setAttribute("aria-hidden", "true");
    }
    if (floorEl.parentNode !== root) root.appendChild(floorEl);
    floorEl.style.height = `${h}px`;
  }
  tellTrace(); // the flight recorder reads the spacer's height from the start
  // Before an element shrinks or leaves in-flow layout, hand its room to the spacer first so
  // documentElement.scrollHeight never dips during a synchronous layout (WebKit clamps scrollY).
  let inRenderChat = false;
  function preserveFloor(delta) {
    if (appState.screen !== "chat" || reduceMotion.matches || !(delta > 0.5)) return;
    if (!inRenderChat) floorTotal = Math.max(floorTotal, contentHeight());
    setFloor(floorHeight() + delta);
  }
  function holdFloor(now) {
    const n = contentHeight();
    if (Math.abs(n - floorLastN) > 0.5) {
      floorLastN = n;
      floorSteadyAt = now;
      floorEasing = false;
      floorGiving = false;
      tellTrace();
    }
    // If even the previous height fits, there is no scroll range to preserve.
    // Adding a spacer here would resize the root inside its own ResizeObserver.
    if (appState.screen !== "chat" || reduceMotion.matches || n >= floorTotal ||
        floorTotal <= document.documentElement.clientHeight) {
      floorTotal = n;
      setFloor(0);
      return false;
    }
    const wanted = floorTotal;
    // The spacer stands in for a block or two that just went (a work area, progress list, composer
    // lines), never a whole screenful: a resync that dropped many messages must not leave a blank page.
    floorTotal = Math.min(floorTotal, n + window.innerHeight * 0.6);
    // All the spacer has to do is keep the page's end below the viewport's, so WebKit never pulls
    // the view back: what sits under the viewport is blank space nobody needs. Scrolling up cuts it
    // away in the same frame (the cut is all below the screen, so nothing visible moves) and coming
    // back down lands on the conversation's end instead of scrolling into a blank page.
    // The position to keep is the pinned one, not where the view sits: WebKit has already pulled it
    // back by then, and cutting to there would leave holdPin nothing to put it back with.
    const keepY = pin ? Math.max(pin.y, window.scrollY) : window.scrollY;
    floorTotal = Math.min(floorTotal, Math.max(n, keepY + window.innerHeight));
    // A cap that bit is the page giving room back on purpose, even when the spacer itself grows
    // (an element still folding away takes more room than the cap leaves it).
    if (floorTotal < wanted - 0.5 && !floorGiving) { floorGiving = true; tellTrace(); }
    const lost = floorTotal - n > floorHeight() + 0.5;
    setFloor(floorTotal - n);
    return lost;
  }
  // The turn is over: the spacer gives the room back. Once nothing works, nothing is leaving, the
  // content has held its height for a moment and the reader is not scrolling, it eases to nothing
  // (at most 18px a frame, so the conversation settles down instead of snapping) and the page
  // follows it down. While a turn works, a card collapses or a send lands, it stays put: that is
  // what keeps the text being read from moving.
  function easeFloor(now) {
    const h = floorHeight();
    if (h <= 0 || appState.screen !== "chat" || reduceMotion.matches) return;
    if (appState.working || arriveUntil || now < snapUntil || now < floorKeepUntil) return;
    // A block still folding away is the turn still collapsing, even when it no longer changes the
    // page's height (a row inside the card): it holds the clock back, so the ease starts a clear
    // beat after the collapse has finished instead of blending into its last frames.
    if (document.querySelector<HTMLElement>(".leaving")) { floorSteadyAt = now; return; }
    if (now - floorSteadyAt < 400 || settling(now)) return;
    const n = contentHeight();
    // Per frame, not per millisecond: what must not jump is the frame the reader sees.
    floorTotal = Math.max(n, floorTotal - Math.max(2, Math.min(18, h * 0.12)));
    if (!floorEasing) setFloorEasing(true);
    setFloor(floorTotal - n);
    const end = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
    if (window.scrollY > end + 0.5) setScroll(end);
    pinBlock();
  }
  // Layout changed (a render, an animation frame, a resize): keep the spacer and the pinned block.
  function stabilize() {
    if (appState.screen !== "chat") { pin = null; return; }
    const now = performance.now();
    holdPin(now, holdFloor(now));
    pinBlock();
  }

  // The page transition (DESIGN.md "Page transitions"): natively the previous chat fades out from
  // the tap (a still picture of it, `ChatWebHost.swap`); here the new transcript fades in once it
  // is ready (`#root` in app.css).
  // Opening a chat: its transcript stays hidden until it sits at its end. The native scroll view
  // learns of the new page's height a frame or more late, so the first write to the bottom of a
  // longer chat was cut short at the old chat's end, and the follower then glided the rest of the
  // way: every chat switch looked like a scroll. Hidden, it jumps there instead (at most 300 ms).
  let arriveUntil = 0;
  let arriveOk = 0;
  // What still settles just after (images, fonts, rich content) jumps too instead of gliding.
  let snapUntil = 0;
  // A chat whose cached transcript is being refetched (`refreshing`, after the app was away) waits
  // for the fetched one, up to 500 ms, so the switch shows one transcript instead of the cached one
  // replaced a moment later.
  function reportArrival(sessionId) {
    if (appState.screen !== "chat" || appState.sessionId !== sessionId) return;
    postToSwift({ action: "arrived", sessionId, loading: appState.loading && !appState.itemsMap.size });
  }
  function arrive() {
    if (reduceMotion.matches) {
      const id = appState.sessionId;
      requestAnimationFrame(() => reportArrival(id));
      return;
    }
    snapUntil = performance.now() + 800;
    // A chat opened before its transcript is loaded waits for it too, up to 1 s (--t-wait): only
    // then does its spinner show, and the messages fade in when they come (`fromPlaceholder`).
    arriveUntil = performance.now() + (appState.refreshing ? 500 : appState.loading ? 1000 : 300);
    arriveOk = 0;
    root.classList.add("arriving");
    followBottom(300);
  }
  function arrived() {
    if (!arriveUntil) return;
    arriveUntil = 0;
    root.classList.remove("arriving");
    // A web view that was not on screen is hidden natively until this message, and fades in with it.
    reportArrival(appState.sessionId);
  }
  // The transcript's place shows a spinner: the messages that replace it fade in like a new chat.
  let fromPlaceholder = false;

  // One frame loop does all of it, running while anything moves.
  let loopRaf = 0;
  let loopLast = 0;
  let loopUntil = 0;
  let loopContent = 0; // the content's height at the last frame
  function followBottom(holdMs?) {
    if (reduceMotion.matches) {
      if (stickToBottom) scrollToBottom(false);
      return;
    }
    loopUntil = Math.max(loopUntil, performance.now() + (holdMs || 0));
    if (!loopRaf) {
      loopLast = performance.now();
      loopContent = contentHeight();
      loopRaf = requestAnimationFrame(scrollFrame);
    }
  }
  // Text that grew inside an animation frame is followed in that same frame: the follower's own
  // frame may already have run, and the end of the conversation showed pushed down for a frame.
  // `before`: the content's height before it grew.
  function followNow(before) {
    if (reduceMotion.matches) { scrollToBottom(false); return; }
    if (loopRaf) cancelAnimationFrame(loopRaf);
    else { loopLast = performance.now(); loopContent = before; }
    scrollFrame(performance.now());
  }
  function scrollFrame(now) {
    loopRaf = 0;
    if (appState.screen !== "chat") { bottomJump = null; pin = null; arrived(); return; }
    if (arriveUntil) {
      const target = Math.max(0, contentHeight() - window.innerHeight);
      if (!stickToBottom || now > arriveUntil) arrived();
      else if (appState.refreshing || (appState.loading && !appState.itemsMap.size)) { arriveOk = 0; if (Math.abs(window.scrollY - target) >= 1) setScroll(target); }
      else if (Math.abs(window.scrollY - target) < 1) { if (++arriveOk >= 2) arrived(); }
      else { arriveOk = 0; setScroll(target); }
    }
    // Keep the 80 ms glide on the clock even on busy frames. As in streamStep,
    // discard excess time after a long suspension.
    const dt = Math.min(250, Math.max(0, now - loopLast));
    loopLast = now;
    holdPin(now, holdFloor(now));
    easeFloor(now);
    let gliding = false;
    if (!stickToBottom || settling(now)) bottomJump = null;
    else {
      releasedAt = 0;
      // The content's end, not the spacer's: the follower never moves back.
      const target = Math.max(0, contentHeight() - window.innerHeight);
      const y = window.scrollY;
      const d = target - y;
      // What the content grew since the last frame is taken at once ONLY while a height animation
      // (`growHeight` / `morphBox`) is driving the expansion frame by frame, when dock/keyboard
      // padding increased (`dockGrowth`), or for small sub-24px adjustments. Sudden single-frame
      // content jumps without an active height animation enter a smooth `bottomJump` glide instead
      // of teleporting `scrollY` in 0ms.
      const grew = loopContent ? Math.max(0, contentHeight() - loopContent) : 0;
      const dockGrew = dockGrowth;
      dockGrowth = 0;
      const trackGrew = Math.max(dockGrew, activeHeightAnims > 0 || grew <= 24 ? grew : 0);
      const nonDockJump = Math.max(0, grew - dockGrew);
      if (!bottomJump && nonDockJump > 24 && activeHeightAnims === 0 && now >= snapUntil && d >= 2) {
        const jump = bottomJump = { start: performance.now(), end: target, gap: d, force: false };
        setTimeout(() => {
          if (bottomJump === jump) {
            jump.force = true;
            followNow(loopContent);
          }
        }, jumpMs + 16);
      }
      // An earlier render callback can leave the frame timestamp hundreds of
      // milliseconds behind. Only the explicit tap follows the wall clock.
      // Streaming content beyond the tapped end keeps the normal 250 ms cap.
      let jumpStep = 0;
      if (bottomJump) {
        const { start, gap, end, force } = bottomJump;
        const p = Math.min(1, Math.max(0, (performance.now() - start) / jumpMs));
        if (force || p >= 1 || Math.min(target, end) - y < 2) {
          jumpStep = Math.max(0, target - y);
          bottomJump = null;
        } else {
          const remain = 1 - (1 - Math.exp(-jumpK * p)) / jumpNorm;
          jumpStep = end - gap * remain - y;
        }
      }
      if (d >= 0.5) {
        // At least a whole pixel a frame: WebKit rounds scroll positions, and a smaller step never lands.
        setScroll(d < 2 || now < snapUntil ? target : y + Math.min(d, Math.max(1, trackGrew, jumpStep, d * (1 - Math.exp(-dt / glideMs)))));
        gliding = true;
      }
    }
    pinBlock();
    loopContent = contentHeight();
    // A spacer still standing after the turn keeps the loop running until it has eased away.
    if (gliding || arriveUntil || now < loopUntil || (stickToBottom && settling(now)) ||
        (floorHeight() > 0 && !appState.working)) {
      loopRaf = requestAnimationFrame(scrollFrame);
    }
  }

  window.addEventListener("touchstart", () => { touching = true; touchMoved = false; }, { passive: true });
  window.addEventListener("touchmove", () => { touchMoved = true; }, { passive: true });
  const untouch = () => {
    touching = false;
    lastNativeScroll = performance.now();
    releasedAt = !touchMoved && lastNativeScroll < viewportBusyUntil ? 0 : lastNativeScroll;
    if (appState.screen === "chat") followBottom();
  };
  window.addEventListener("touchend", untouch, { passive: true });
  window.addEventListener("touchcancel", untouch, { passive: true });

  // Only the reader scrolls the transcript: a finger (and the momentum after it), a wheel or
  // trackpad, a scrolling key. Their moves let go of the bottom when they go up, and the pinned
  // block's scroll position follows them. Any other scroll is WebKit's and is undone by the pin:
  // pulling the page back to its end after it got shorter, or the native scroll view, which learns
  // of a new page height a frame late, sending back a stale position (measured: opening a chat
  // scrolled to the end, then came back as 0, which let go of the bottom).
  //
  // On the Mac a wheel or trackpad moves the native scroll view first; the page hears of it frames
  // later, and the bottom follower, writing every frame while new text streams in, used to put the
  // old position back before the page saw the move: scrolling up while an answer streamed barely
  // moved and shook (measured, build 50 on Mac Catalyst). So a wheel or key that goes up lets go of
  // the bottom at once, and nothing writes the scroll position until the reader's scrolling (with
  // its momentum, which comes without wheel events) has been quiet for 160 ms.
  let lastWheel = -1e9;
  let wheelPending = false;
  let lastScrollKey = -1e9;
  function readerGoesUp() {
    if (appState.screen !== "chat" || (distanceFromBottom() <= 0 && window.scrollY <= 0)) return;
    stickToBottom = false;
  }
  window.addEventListener("wheel", (e) => {
    lastWheel = lastReaderScroll = performance.now();
    if (e.deltaY < 0) readerGoesUp();
    // On a slow display the first scroll can arrive after the momentum
    // timeout. Give it a full frame before letting the old pin take over.
    // A wheel at the edge may never produce a scroll.
    const start = lastWheel;
    wheelPending = true;
    requestAnimationFrame(() => requestAnimationFrame(() => {
      if (lastWheel === start) wheelPending = false;
    }));
  }, { passive: true });
  window.addEventListener("keydown", (e) => {
    const typing = (e.target as HTMLElement) && (e.target as HTMLElement).closest && (e.target as HTMLElement).closest<HTMLElement>("input, textarea, [contenteditable]");
    if (!/^(PageUp|PageDown|Home|End|ArrowUp|ArrowDown| )$/.test(e.key) || typing) return;
    lastScrollKey = lastReaderScroll = performance.now();
    if (/^(PageUp|Home|ArrowUp)$/.test(e.key) || (e.key === " " && e.shiftKey)) readerGoesUp();
  }, true);
  window.addEventListener("scroll", () => {
    const y = window.scrollY;
    const now = performance.now();
    const own = isAutoScrolling && Math.abs(y - ownScrollY) < 1;
    const reader = !own && (touching || releasedAt > 0 || wheelPending || now - lastWheel < 300 || now - lastScrollKey < 600 ||
      now - lastReaderScroll < 160);
    if (reader) {
      wheelPending = false;
      if (touching || releasedAt > 0) lastNativeScroll = now;
      else lastReaderScroll = now;
      // Going up lets go of the bottom at once, even a few pixels from it (a rubber band easing back
      // from past the end does not count); coming back down within 60px of the end takes it again.
      const end = document.documentElement.scrollHeight - window.innerHeight;
      if (y < lastScrollY - 0.5 && y < end - 1) stickToBottom = false;
      else if (distanceFromBottom() <= 60) stickToBottom = true;
      if (pin) pin.y = y;
      else pinBlock();
      // Going up gives back the spacer that is now below the screen, in this same event: coming
      // back down lands on the conversation's end, never in blank space.
      if (floorEasing) setFloorEasing(false);
      if (floorHeight() > 0) holdFloor(now);
      // Near the top, the page before loads by itself (fillOlder); the reader scrolling starts a new run.
      if (appState.screen === "chat" && appState.hasOlder && !stickToBottom) {
        olderFill.pages = 0;
        fillOlder();
      }
    } else if (!own && appState.screen === "chat") {
      followBottom(120);
    }
    lastScrollY = y;
    scheduleNavSync();
  }, { passive: true });

  window.addEventListener("resize", () => {
    if (appState.screen === "chat") {
      followBottom(120);
      syncBackBottom();
    }
  });

  // Content that grows or shrinks after a render (images loading, a fold settling, the composer's
  // padding): handled before paint, then the frame loop takes over.
  const contentObserver = new ResizeObserver(() => {
    if (appState.screen !== "chat") return;
    // While WAAPI height/morph animations drive layout, scrollFrame already runs every frame;
    // synchronously mutating floorEl inside ResizeObserver causes "ResizeObserver loop completed".
    if (activeHeightAnims > 0) {
      followBottom(120);
      return;
    }
    stabilize();
    const now = performance.now();
    if (stickToBottom && !settling(now) && now < snapUntil) {
      const target = Math.max(0, contentHeight() - window.innerHeight);
      if (target - window.scrollY >= 0.5) { setScroll(target); pinBlock(); }
    }
    followBottom(120);
  });
  // Border box: the bottom padding follows the composer's height, and a padding change alone must count too.
  contentObserver.observe(root, { box: "border-box" });

  // ---- The composer ----------------------------------------------------------
  // The composer is native (Composer.swift), laid over the foot of the page and held above the
  // keyboard by UIKit. The page hears how much of its foot it covers, with the keyboard under it
  // (`dock`), and keeps the transcript, the queued messages and the progress card clear of it.
  // --dock-height (the transcript's padding) changes at once: the app moves a pinned chat's end in
  // the keyboard's own animation. --dock-float (what hangs above the composer) and --kb-offset
  // (New Chat on iPhone) glide in that animation's time instead (app.css, `@property`).
  const dockState: { covers: number; keyboard: number; panel: number[] | null; mask: number } = { covers: 0, keyboard: 0, panel: null, mask: 0 };
  let dockReported = -1;
  function trayHeight() {
    return pendingTray && !pendingTray.hidden ? Math.ceil(pendingTray.getBoundingClientRect().height) + 8 : 0;
  }
  let dockGrowth = 0;
  function syncDock(duration?) {
    const rootStyle = document.documentElement.style;
    const covers = dockState.covers;
    const h = covers > 0 ? Math.round(covers + trayHeight()) : 0;
    rootStyle.setProperty("--dock-dur", `${Math.max(0, Math.round((duration || 0) * 1000))}ms`);
    rootStyle.setProperty("--native-dock", `${covers}px`);
    rootStyle.setProperty("--dock-float", `${h}px`);
    rootStyle.setProperty("--kb-offset", `${dockState.keyboard}px`);
    if (dockState.panel) {
      const [x, w, ph] = dockState.panel;
      rootStyle.setProperty("--panel-x", `${x}px`);
      rootStyle.setProperty("--panel-w", `${w}px`);
      // The transcript fades out under the panel from its midline down (`.composer-mask`).
      const mask = covers > 0 ? Math.max(0, covers - ph / 2) : 0;
      rootStyle.setProperty("--composer-mask-height", `${mask}px`);
      rootStyle.setProperty("--composer-mask-fade", `${Math.min(mask, ph / 2)}px`);
      if (composerMask) composerMask.hidden = mask <= 0;
    }
    if (h === dockReported) return;
    // A composer that gets shorter by itself (a line deleted, a recording cancelled, the keyboard
    // going down) hands the page its room back: keeping it as the spacer left blank space under the
    // turn. A send is the exception, where the sent message lands in the next moment.
    if (appState.screen === "chat" && dockReported >= 0 && h > dockReported + 0.5) {
      dockGrowth += h - dockReported;
    }
    if (appState.screen === "chat" && dockReported >= 0 && h < dockReported - 0.5 && performance.now() > floorKeepUntil) {
      floorTotal = Math.max(contentHeight() - (dockReported - h), floorTotal - (dockReported - h));
    }
    dockReported = h;
    rootStyle.setProperty("--dock-height", `${h}px`);
    if (appState.screen !== "chat") return;
    stabilize();
    followBottom(120);
  }
  function receiveDock(msg) {
    const prevKeyboard = dockState.keyboard;
    dockState.covers = Math.max(0, Number(msg.height) || 0);
    dockState.keyboard = Math.max(0, Number(msg.keyboard) || 0);
    if (Array.isArray(msg.panel) && msg.panel.length >= 3) dockState.panel = msg.panel.map((v) => Number(v) || 0);
    const kbOpen = dockState.keyboard > 0;
    const kbChanged = Math.abs(dockState.keyboard - prevKeyboard) > 0.5;
    if (kbOpen !== lastKbOpen) {
      lastKbOpen = kbOpen;
      document.documentElement.classList.toggle("keyboard-open", kbOpen);
    }
    const duration = Number(msg.duration) || 0;
    // The app moves a pinned chat with the keyboard; the page's own follower waits until the app says
    // the move is over (`settled`). Composer-only height resizes (typing a new line, clearing draft on
    // send) do not move the native scroll view and must not stall the follower.
    if (msg.settled) {
      viewportBusyUntil = 0;
    } else if (duration > 0 && (msg.keyboardMoving === true || (msg.keyboardMoving !== false && kbChanged))) {
      if (!touchMoved) releasedAt = 0;
      viewportBusyUntil = performance.now() + duration * 1000 + 1000;
    }
    syncDock(duration);
    if (msg.settled && appState.screen === "chat") followBottom(120);
    if (kbOpen) liveArea.dismissCard();
  }
  if (pendingTray) new ResizeObserver(() => syncDock()).observe(pendingTray);

  // A picture that had to load fades in when it comes (DESIGN.md "Page transitions"). One that has
  // shown before (a re-render, the cache) and small marks do not: only what arrives late and large.
  // Natural dimensions are persisted to localStorage for future session opens only—never applied
  // retroactively to an already-mounted image, so opening a chat has zero layout shift on load.
  const IMG_DIMS_KEY = "swarm.imgDims.v1";
  const IMG_DIMS_MAX = 300;
  let sessionImgDims = Object.create(null);
  function readStoredImgDims() {
    try {
      const raw = window.localStorage && window.localStorage.getItem(IMG_DIMS_KEY);
      if (!raw) return Object.create(null);
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object") return Object.create(null);
      const out = Object.create(null);
      for (const [k, v] of Object.entries(parsed)) {
        if (Array.isArray(v) && v[0] > 0 && v[1] > 0) out[k] = [Number(v[0]), Number(v[1])];
      }
      return out;
    } catch (_) {
      return Object.create(null);
    }
  }
  function reloadSessionImgDims() {
    sessionImgDims = readStoredImgDims();
  }
  function cachedImgDims(url) {
    const d = url ? sessionImgDims[url] : null;
    return d ? { w: d[0], h: d[1] } : null;
  }
  function rememberImgDims(url, w, h) {
    if (!url || url.startsWith("data:") || !(w > 0 && h > 0)) return;
    try {
      if (!window.localStorage) return;
      const cur = readStoredImgDims();
      const prev = cur[url];
      if (prev && prev[0] === w && prev[1] === h) return;
      delete cur[url];
      cur[url] = [Math.round(w), Math.round(h)];
      const keys = Object.keys(cur);
      if (keys.length > IMG_DIMS_MAX) {
        for (const k of keys.slice(0, keys.length - IMG_DIMS_MAX)) delete cur[k];
      }
      window.localStorage.setItem(IMG_DIMS_KEY, JSON.stringify(cur));
    } catch (_) {}
  }
  reloadSessionImgDims();

  const shownPictures = new Set();
  document.addEventListener("load", (e) => {
    const img = (e.target as HTMLElement);
    if (!(img instanceof HTMLImageElement)) return;
    const attrSrc = img.getAttribute("src") || "";
    if (img.naturalWidth > 0 && img.naturalHeight > 0) {
      rememberImgDims(attrSrc, img.naturalWidth, img.naturalHeight);
    }
    const src = img.currentSrc || img.src;
    if (!src || src.startsWith("data:") || shownPictures.has(src)) return;
    shownPictures.add(src);
    if (img.width < 48 || img.height < 48 || root.classList.contains("arriving")) return;
    img.classList.add("arrive");
  }, true);

  // What the composer shows of the chat: Continue after a failed turn, Stopping, the progress
  // button, and the user's earlier messages for ↑ (`composerState`).
  const composerState = { canContinue: false, stopping: false, progress: null, history: [] as any[], homeActive: false, below: null };
  let composerStateKey = "";
  let composerStateQueued = false;
  function userHistory() {
    const out: any[] = [];
    for (let i = appState.itemsOrder.length - 1; i >= 0 && out.length < 50; i -= 1) {
      const it = appState.itemsOrder[i];
      if (it.kind !== "user" || !it.text) continue;
      const t = String(it.text).trim();
      if (!t || (out.length && out[out.length - 1] === t)) continue;
      out.push(t);
    }
    return out;
  }
  function pushComposerState() {
    if (composerStateQueued) return;
    composerStateQueued = true;
    queueMicrotask(() => {
      composerStateQueued = false;
      composerState.history = appState.screen === "chat" ? userHistory() : [];
      composerState.homeActive = appState.screen === "home" && (appState.home.active || []).length > 0;
      const key = JSON.stringify(composerState);
      if (key === composerStateKey) return;
      composerStateKey = key;
      postToSwift(Object.assign({ action: "composerState" }, composerState));
    });
  }
  const composer = {
    setCanContinue(on) { composerState.canContinue = Boolean(on); pushComposerState(); },
    setStopping(on) { composerState.stopping = Boolean(on); pushComposerState(); },
    // The native ↓: null hides it, otherwise what its corner shows ("" for nothing).
    setBelow(badge) { (composerState as any).below = badge == null ? null : String(badge); pushComposerState(); },
    setProgress(steps, expanded, hasProgress = false) {
      const count = steps?.length ? steps.filter((r) => r.step.status === "completed").length + "/" + steps.length : hasProgress ? L("Progress", "进度") : "";
      (composerState as any).progress = steps ? { count, expanded: Boolean(expanded), wide: steps.length >= 10 } : null;
      pushComposerState();
    },
    // Adds a "> " quote to the draft. `unique`: not again if the draft holds it; `focus: false`
    // (a swipe on touch) leaves the keyboard down.
    insertQuote(text, opts: any = {}) {
      if (appState.screen !== "chat" || appState.readOnly) return;
      postToSwift({ action: "composerQuote", text: String(text || ""), focus: opts.focus !== false, unique: Boolean(opts.unique) });
    },
    syncHeight: () => syncDock(),
  };
  function markUserSending() {
    const now = performance.now();
    floorKeepUntil = now + 900;
    if (appState.screen === "chat" && (stickToBottom || distanceFromBottom() <= 120)) {
      stickToBottom = true;
      belowUnread = false;
      lastReaderScroll = -1e9;
      releasedAt = 0;
      sendFollowUntil = now + 1500;
      syncBackBottom();
    }
  }
  function continueTurn() {
    if (appState.screen !== "chat" || appState.readOnly || appState.working) return;
    markUserSending();
    composer.setCanContinue(false);
    postToSwift({ action: "send", sessionId: appState.sessionId, text: L("Continue", "继续"), mode: "steer", attachments: [] as any[] });
  }

  // Files dropped anywhere on the page go to the composer (the native panel takes its own drops).
  if (dropRing) {
    let dragDepth = 0;
    const hasFiles = (e) => e.dataTransfer && Array.from(e.dataTransfer.types || []).includes("Files");
    const canDrop = () => appState.screen !== "none" && !appState.readOnly;
    window.addEventListener("dragenter", (e) => {
      if (!hasFiles(e) || !canDrop()) return;
      dragDepth += 1;
      window.SwarmMotion?.present(dropRing, true, "fade");
    });
    window.addEventListener("dragover", (e) => {
      if (hasFiles(e) && canDrop()) e.preventDefault();
    });
    const resetDrag = () => { dragDepth = 0; window.SwarmMotion?.present(dropRing, false, "fade"); };
    window.addEventListener("dragleave", (e) => {
      // Leaving the window (no element to enter) ends the drag, however the enters and leaves counted.
      if (e.relatedTarget == null) { resetDrag(); return; }
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) window.SwarmMotion?.present(dropRing, false, "fade");
    });
    window.addEventListener("dragend", resetDrag);
    window.addEventListener("blur", resetDrag);
    window.addEventListener("drop", (e) => {
      resetDrag();
      if (!hasFiles(e) || !canDrop()) return;
      e.preventDefault();
      const files = Array.from(e.dataTransfer!.files || []).slice(0, 10);
      Promise.all(files.map((f) => new Promise((resolve) => {
        const reader = new FileReader();
        reader.onload = () => resolve({ name: f.name, mime: f.type || "application/octet-stream", data: String(reader.result).replace(/^data:[^,]*,/, "") });
        reader.onerror = () => resolve(null);
        reader.readAsDataURL(f);
      }))).then((list) => {
        const out = list.filter(Boolean);
        if (out.length) postToSwift({ action: "composerFiles", files: out });
      });
    });
  }

  // ---- Back to bottom ------------------------------------------------------
  // The avatar stays under the last message and scrolls away with it. Once the reader leaves the end,
  // the agent's own badge shows above the composer's right end (`composerState.below`), with what waits
  // down there: the rim arc while the agent works, an orange dot for a question or the agent asking,
  // a blue dot for a reply not yet seen.

  let belowUnread = false;
  let lastTailKey = "";
  let navSyncRaf = 0;

  function belowBadge() {
    const st = appState.look && appState.look.state ? String(appState.look.state) : "";
    if (appState.question || st === "asking") return "waiting";
    if (belowUnread) return "unread";
    if (appState.working) return "working";
    return "";
  }

  function latestTurnFailed(blocks) {
    if (appState.screen !== "chat" || appState.working || appState.readOnly) return false;
    for (let i = blocks.length - 1; i >= 0; i -= 1) {
      const b = blocks[i];
      if (!b || b.type === "meta") continue;
      if (b.type === "failure") return true;
      if (b.type === "live") {
        if (b.stop === "failed") return true;
        if (Array.isArray(b.errors) && b.errors.length > 0) return true;
        if (Array.isArray(b.phases) && b.phases.some((p) => p && p.error)) return true;
        continue;
      }
      return false;
    }
    return false;
  }

  function transcriptTailKey(blocks) {
    for (let i = blocks.length - 1; i >= 0; i -= 1) {
      const b = blocks[i];
      if (!b || b.type === "meta" || b.type === "user") continue;
      if (b.type === "agent") return `a:${b.id}:${(b.item && b.item.text ? b.item.text.length : 0)}`;
      if (b.type === "failure") return `f:${b.id}:${(b.items || []).length}`;
      if (b.type === "board") return `b:${b.id}:${(b.posts || []).length}`;
      if (b.type === "asked") return `q:${b.id}`;
      if (b.type === "artifact") return `art:${b.id}`;
    }
    return appState.question ? `question:${appState.question.id}` : "";
  }

  function hideChatNav() {
    belowUnread = false;
    lastTailKey = "";
    composer.setBelow(null);
    composer.setCanContinue(false);
  }

  function syncBackBottom() {
    if (appState.screen !== "chat" || !transcriptEl) {
      belowUnread = false;
      composer.setBelow(null);
      return;
    }
    const dist = distanceFromBottom();
    if (stickToBottom || dist <= 60) belowUnread = false;
    composer.setBelow(!stickToBottom && dist > 120 ? belowBadge() : null);
  }

  function scheduleNavSync() {
    if (navSyncRaf) return;
    navSyncRaf = requestAnimationFrame(() => {
      navSyncRaf = 0;
      if (appState.screen !== "chat") return;
      syncBackBottom();
    });
  }

  // ---- Block Renderers ------------------------------------------------------

  function renderStateGlyph(st, color) {
    if (st === "working") {
      return `<span class="state-glyph"><span class="spinner sm" aria-label="Working"></span></span>`;
    }
    if (st === "asking") {
      return `<span class="state-glyph"><span class="state-dot" style="background:var(--warn)"></span></span>`;
    }
    if (st === "waiting") {
      return `<span class="state-glyph"><span class="state-ring" style="--glyph-color:${esc(color)}"></span></span>`;
    }
    return `<span class="state-glyph"><span class="state-ring" style="--glyph-color:var(--ink3)"></span></span>`;
  }

  function resolveMediaUrl(url) {
    if (!url) return "";
    if (/^(swarm:|https?:|blob:|data:|demo\/)/i.test(url)) return url;
    if (url.startsWith("/v1/")) return `swarm://api${url}`;
    return url;
  }
  // update_steps' checklist, in the live area's rows. In progress shimmers while the turn runs; a
  // tap opens the turn's Reasoning sheet, like the live area.
  const CHECK_GLYPHS = { pending: "pending", in_progress: "working", done: "completed", skipped: "cancelled", failed: "failed" };
  function renderChecklistHtml(block) {
    const rows = block.steps.map((st) => {
      const status = CHECK_GLYPHS[st.status] ? st.status : "pending";
      const moving = status === "in_progress" && block.live;
      return `<div class="check-row ${status}"><span class="live-icon">${statusGlyph(CHECK_GLYPHS[status], null)}</span>` +
        `<span class="check-title${moving ? " shimmer" : ""}">${esc(st.title)}</span></div>`;
    }).join("");
    return `<button class="checklist${block.joined ? " joined" : ""}" type="button" data-open-reasoning="${esc(block.turn || "")}">${rows}</button>`;
  }

  // A member's badge wherever its name appears, as the app sent it.
  // Its identity goes with it: the corner state is that agent's own, never another's that
  // hashed to the same look.
  function memberMarkHtml(member, size?) {
    const look = { conversation: member.conversation, id: member.id, name: member.name,
      shape: member.shape, color: member.color, hollow: !!member.hollow };
    return `<span class="member-ref-icon">${window.Badge.svg(look, size || 18)}</span>`;
  }

  // The one resolver from an @id, a board id, a conversation id or a display name to the agent:
  // a member of this swarm first, else any board agent the app knows (`agentLooks`, from
  // `/v1/agent-labels`, with the mark `AppModel.look(of:)` decided). Every chip on every page asks here.
  // `byLabel`: allow display-name fallback (for board sender names, not `@id` mentions where a
  // coincidental label like "Codex" on `@Codex 异源审计` would hijack an unrelated agent).
  function agentRef(token, byLabel = true) {
    const id = String(token || "").trim().replace(/^@/, "");
    if (!id) return null;
    const member = appState.members.find((m) => m.name === id || (m.conversation || m.id) === id) ||
      (byLabel ? appState.members.find((m) => m.label && m.label === id) : null);
    if (member && member.name) {
      return { id: member.name, conv: member.conversation || member.id || "", label: member.label || member.name, look: member, known: true };
    }
    const looks = appState.agentLooks || {};
    const agent = looks[id] || (byLabel ? Object.values(looks).find((a: any) => a.label === id) : null);
    if (agent) return { id: agent.name || id, conv: agent.conversation || "", label: agent.label || agent.name || id, look: agent, known: true };
    agentLabelsMissed();
    return { id, conv: "", label: id, look: {}, known: false };
  }

  // An agent named in running text: its mark and name as one token that never breaks between them.
  function agentChipHtml(ref, labelHtml?, markHtml?, extraClass?) {
    const name = labelHtml != null ? labelHtml : esc(ref.label);
    const open = ref.conv ? ` role="link" data-open-member="${esc(ref.conv)}"` : "";
    return `<span class="member-ref${ref.known ? "" : " unknown"}${extraClass ? ` ${extraClass}` : ""}"${open} title="@${esc(ref.id)}">` +
      `${markHtml || memberMarkHtml(ref.look)}<span class="member-ref-name">${name}</span></span>`;
  }

  // An @id, bare or alone in backticks (agents write `@id`); the backticks go with it. An agent's id is what
  // swarmd makes of its name: letters, digits and hyphens, so it may start with a digit or be one character
  // (@c). The characters that make an @id something else (a word, a path, an address) are spelled out rather
  // than \w, to stay the same expression as `markdown.js` and `AppModel.agentIDPattern`, where \w would also
  // count the Chinese character before a mention (回帖@parser) as a word.
  const AGENT_ID_RE = /(^|[^A-Za-z0-9_@./&#-])(`?)@([A-Za-z0-9](?:[A-Za-z0-9_-]*[A-Za-z0-9])?)\2/g;
  // Plain text (a tool row, a post title or preview) escaped, with every @id of an agent the app
  // knows as its chip. Unknown @words stay plain text rather than fabricating ghost chips.
  function agentTextHtml(text, { interactive = true } = {}) {
    let out = "";
    let last = 0;
    const src = String(text || "");
    AGENT_ID_RE.lastIndex = 0;
    for (let m; (m = AGENT_ID_RE.exec(src));) {
      const ref = agentRef(m[3], false);
      if (!ref?.known) continue;
      const at = m.index + m[1].length;
      out += esc(src.slice(last, at)) + agentChipHtml(interactive ? ref : { ...ref, conv: "" });
      last = m.index + m[0].length;
    }
    return out + esc(src.slice(last));
  }

  // @id (bare, or alone in inline code): a member of this swarm, else any board agent the app knows,
  // with its mark. Other inline code stays literal, a member's name in it too.
  window.SwarmMarkdown.mention = (id) => {
    const ref = agentRef(id, false);
    return ref && ref.known ? agentChipHtml(ref) : null;
  };
  // [name](conversation://<id>) (how agy names a worker) shows as that agent with its mark; a
  // conversation the app does not know still opens, under the link's own text.
  window.SwarmMarkdown.conversationLink = (conv, labelHtml) => {
    const ref = agentRef(conv);
    if (ref!.known) return agentChipHtml(Object.assign({}, ref, { conv: ref!.conv || conv }));
    return agentChipHtml(Object.assign({}, ref, { conv, known: true }), labelHtml);
  };
  // Message text renders again when the members change, so names turn into links as members arrive.
  function membersKey() {
    return (appState.agentLooksKey || "") + "|" + appState.members.map((m) => `${m.name}:${m.label || ""}:${m.conversation || m.id || ""}:${m.color || ""}:${m.shape || ""}`).join(",");
  }
  function relevantMembersKey(text, requireBacktick) {
    if (!text || (!appState.members.length && !appState.agentLooksKey)) return "";
    if (requireBacktick && !text.includes("`") && !text.includes("@") && !text.includes("conversation://")) return "";
    let out = "";
    for (const m of appState.members) {
      const conv = m.conversation || m.id || "";
      if ((m.name && text.includes(m.name)) || (conv && text.includes(conv))) {
        out += `${m.name}:${m.label || ""}:${m.conversation || m.id || ""}:${m.color || ""}:${m.shape || ""},`;
      }
    }
    return out + (appState.agentLooksKey || "");
  }

  // A member's name in a board card's headline or beside a post: its mark, and a
  // link into that member's conversation when it is still in the swarm.
  // `subagent`: a subagent's report, whose sender is gone once its call returned: this agent's hollow clone.
  function memberChipHtml(name, extraClass, subagent?) {
    const ref = agentRef(boardWho(name)) || { id: "", conv: "", label: "", look: {}, known: false };
    const isMember = ref.known && appState.members.some((m) => m.name === ref.id);
    const clone = !isMember && subagent ? cloneHtml(18) : "";
    const mark = clone ? `<span class="member-ref-icon">${clone}</span>` : "";
    return agentChipHtml(ref, null, mark, `board-who${extraClass ? ` ${extraClass}` : ""}`);
  }

  // Board messages are frequent and mostly read in passing, so each one is a quiet row: a
  // direction glyph (↙ received, ↗ sent, + spawned), who it is from or for, and its first
  // paragraph. Writers put the point first and the detail after it, so the rest of the message
  // only shows once the block is opened (a tap anywhere on it). No fill, border or headline.
  const BOARD_DIR_GLYPH = { in: "south_west", out: "north_east", spawn: "person_add" };

  function leadingMentions(text) {
    const m = String(text || "").match(/^\s*(?:@[\w.#-]+[ \t,，]*)+/);
    return m ? mentionsIn(m[0]) : [];
  }

  function boardWhoHtml(post) {
    if (post.dir !== "out") {
      const who = boardWho(post.agent || "");
      if (!who) return "";
      const done = post.done ? `<span class="msg-done" aria-label="Done">${sym("check", 14)}</span>` : "";
      return memberChipHtml(who, "lead", post.subagent) + done;
    }
    const to = (leadingMentions(post.text).length ? leadingMentions(post.text) : (post.to || [])).map(boardWho);
    if (!to.length) return `<span class="board-who lead plain">Board</span>`;
    return to.map((w) => (w === "all" || w.startsWith("#")
      ? `<span class="board-who lead plain">${esc(w === "all" ? "All" : w)}</span>`
      : memberChipHtml(w, "lead"))).join("");
  }

  // A message as plain text, for its row. Writers put the
  // point first; the rest opens in the native board pane.
  function plainMarkdown(text) {
    return String(text || "")
      .replace(/```[\s\S]*?(```|$)/g, " ")
      .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
      .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
      .replace(/^\s{0,3}(#{1,6}\s+|>\s?|[-*+]\s+|\d+[.)]\s+)/gm, "")
      .replace(/(\*\*|__|`|~~)/g, "")
      .replace(/(^|\s)[*_]([^*_\n]+)[*_](?=\s|$)/g, "$1$2");
  }

  // A message row shows the message's first line; when more follows, the line's closing
  // punctuation gives way to an ellipsis.
  function firstLine(body) {
    const text = plainMarkdown(body).trim();
    if (!text) return { line: "", more: false };
    const cut = text.indexOf("\n");
    const line = (cut < 0 ? text : text.slice(0, cut)).replace(/\s+/g, " ").trim();
    const more = cut >= 0 && text.slice(cut).trim().length > 0;
    return { line: more ? line.replace(/[\s.,;:!?。，、；：！？…]+$/u, "") : line, more };
  }

  function renderBoardRowHtml(post, key) {
    // A post's title is its row; older posts show their first line.
    const { line, more } = post.title ? { line: post.title, more: false } : firstLine(boardBody(post));
    boardMessages.set(key, post);
    return `<div class="bpanel-row msg-row dir-${esc(post.dir)}" role="button" data-open-board-msg="${esc(key)}">` +
      `<span class="msg-dir">${sym(BOARD_DIR_GLYPH[post.dir] || "forum", 15)}</span>` +
      `<div class="bpanel-text">${boardWhoHtml(post)}` +
      `${line ? `<span class="bpanel-line">${agentTextHtml(line)}${more ? "…" : ""}</span>` : ""}</div></div>`;
  }

  const BOARD_PANEL_ROWS = 5;

  // Board messages on screen, by row key, for the native pane a tap on one opens.
  const boardMessages = new Map();

  function boardMessagePayload(p) {
    const out = p.dir === "out";
    const who = out ? (leadingMentions(p.text).length ? leadingMentions(p.text) : (p.to || [])).map(boardWho)
      : [boardWho(p.agent || "")];
    return {
      dir: p.dir || "in",
      who: who.filter(Boolean).map((w) => (w === "all" ? "All" : w)),
      seq: typeof p.seq === "number" ? p.seq : -1,
      done: Boolean(p.done),
      ts: typeof p.ts === "number" ? p.ts : 0,
      title: p.title || "",
      text: boardBody(p),
    };
  }

  // Board messages in a row of steps share one bordered panel, a hairline between messages.
  // The panel shows each message's first line; a tap on one opens it in the native pane.
  function renderBoardHtml(block, ctx) {
    const posts = block.posts || [];
    const rows = block.rows || posts.map((p) => ({ post: p }));
    // Keep the newest rows: the last one is what the agent is doing now.
    const shown = rows.length > BOARD_PANEL_ROWS ? rows.slice(rows.length - BOARD_PANEL_ROWS) : rows;
    const hidden = rows.length - shown.length;
    return `<div class="bpanel">` +
      `${hidden > 0 ? `<div class="bpanel-row bpanel-more">${hidden} earlier</div>` : ""}` +
      shown.map((r, i) => renderBoardRowHtml(r.post, `${block.id}:${hidden + i}`)).join("") +
      `</div>`;
  }

  // splitLeadingQuote, isPendingUserItem, pendingKind, userAttachmentCount, pendingContentKey imported from ./format.ts

  // A sent message goes into the transcript at once, as the newest bubble, and stays there while the
  // agent is still busy and has not taken it in yet (agy only writes it at its next step, which in a
  // long session can be a minute away). Only queued and failed sends float in the tray above the
  // composer. An in-flight local "sending" copy is dropped once the server's live/queued or saved
  // copy for that send arrives (SSE often delivers the runner's copy before the HTTP send response
  // clears the local placeholder), so the message never shows twice.
  function partitionItems(itemsOrder) {
    const rawPending: any[] = [];
    const committedUsers: any[] = [];
    const serverPending: any[] = [];

    for (const item of itemsOrder) {
      if (isPendingUserItem(item)) {
        rawPending.push(item);
        if (!item.local) serverPending.push(item);
      } else if (item.kind === "user") {
        committedUsers.push(item);
      }
    }

    const usedCandidates = new Set();
    const suppressedLocal = new Set();
    for (const item of rawPending) {
      if (item.local !== "sending") continue;
      const key = pendingContentKey(item);
      const locBatch = itemSeenBatch.get(item.id) || 0;
      let match = serverPending.find((cand) =>
        !usedCandidates.has(cand.id) &&
        pendingContentKey(cand) === key &&
        (itemSeenBatch.get(cand.id) || 0) >= locBatch
      );
      if (!match) {
        match = committedUsers.find((cand) =>
          !usedCandidates.has(cand.id) &&
          pendingContentKey(cand) === key &&
          (itemSeenBatch.get(cand.id) || 0) > locBatch
        );
      }
      if (match) {
        usedCandidates.add(match.id);
        suppressedLocal.add(item.id);
      }
    }

    const inTray = (item) => pendingKind(item) !== "sending";
    const pendingItems: any[] = [];
    const activeTrayIds = new Set();
    for (const item of rawPending) {
      if (suppressedLocal.has(item.id) || !inTray(item)) continue;
      pendingItems.push(item);
      activeTrayIds.add(item.id);
    }

    // A queued or failed send in the tray still closes the turn before it when later transcript
    // items follow it.
    let lastTranscriptIdx = -1;
    for (let i = itemsOrder.length - 1; i >= 0; i -= 1) {
      const item = itemsOrder[i];
      if (!isPendingUserItem(item) || (!suppressedLocal.has(item.id) && !inTray(item))) {
        lastTranscriptIdx = i;
        break;
      }
    }
    const transcriptItems: any[] = [];
    for (let i = 0; i < itemsOrder.length; i += 1) {
      const item = itemsOrder[i];
      if (!isPendingUserItem(item)) {
        transcriptItems.push(item);
      } else if (suppressedLocal.has(item.id)) {
        continue;
      } else if (!inTray(item)) {
        transcriptItems.push(item);
      } else if (activeTrayIds.has(item.id) && i < lastTranscriptIdx) {
        transcriptItems.push({ id: `tb:${item.id}`, ord: item.ord, kind: "turn-break" });
      }
    }

    return { transcriptItems, pendingItems };
  }

  // A sent message as text with its Markdown styled but every marker kept (SwarmMarkdown.renderSource):
  // a leading /command stands out, and "@<id>" naming an agent reads as "@<its name>", as the composer
  // showed it when it was written.
  const MENTION_ATOM = Object.assign(/@([A-Za-z0-9](?:[A-Za-z0-9_-]*[A-Za-z0-9])?)/y, {
    html(m) {
      const member = appState.members.find((x) => x.name === m[1]);
      const label = (member && member.label) || appState.agentLabels[m[1]];
      return label && label !== m[1]
        ? `<span class="mention-chip" title="${esc(m[1])}">@${esc(label)}</span>`
        : esc(m[0]);
    },
  });
  // A brief (an agent's words in a blue bubble): every agent it names, as @id or as
  // [name](conversation://<id>), is the agent span (DESIGN.md "Agent span"), as in a reply.
  const BRIEF_AGENT_ATOM = Object.assign(/@([A-Za-z0-9](?:[A-Za-z0-9_-]*[A-Za-z0-9])?)|\[([^\]\n]+)\]\(conversation:\/\/([A-Za-z0-9_-]+)\/?\)/y, {
    html(m) {
      if (m[3]) return window.SwarmMarkdown.conversationLink(m[3], esc(m[2]));
      return window.SwarmMarkdown.mention(m[1]) || MENTION_ATOM.html(m);
    },
  });
  // What the app answers at `path` (ChatWebHost serves it); outside the app (web-shots) SwarmDemoComplete stands in.
  function appJSON(path) {
    if (window.location && window.location.protocol === "swarm:") {
      return fetch(sameOriginFetchUrl(path)).then((r) => (r.ok ? r.json() : null));
    }
    return Promise.resolve(window.SwarmDemoComplete ? window.SwarmDemoComplete(path) : null);
  }
  // Every board agent's name and mark (`Mentions.labels`). Asked again when text names an agent the
  // page does not know yet (one spawned since), at most every 20 s, and retried while the host is
  // not ready. Pages that drew chips render again when it arrives (`agentlooks`).
  var agentLabelsAt = 0;
  function loadAgentLabels(tries?) {
    agentLabelsAt = Date.now();
    appJSON("/v1/agent-labels").then((res) => {
      if (!res) throw new Error("no labels");
      if (res.labels) appState.agentLabels = res.labels;
      if (res.looks) {
        // Keyed by the whole list (a color can change at the same length).
        const json = JSON.stringify(res.looks);
        let h = 5381;
        for (let i = 0; i < json.length; i += 1) h = ((h * 33) ^ json.charCodeAt(i)) >>> 0;
        const key = Object.keys(res.looks).length + ":" + h.toString(36);
        if (key !== appState.agentLooksKey) {
          appState.agentLooks = res.looks;
          appState.agentLooksKey = key;
          window.SwarmMarkdown.contextKey = membersKey();
          if (appState.screen === "chat") scheduleChatRender({});
          window.dispatchEvent(new Event("agentlooks"));
        }
      }
      // Some workers' marks wait on their lead's swarm loading in the app: ask again.
      if (res.pending && (tries || 0) < 6) setTimeout(() => loadAgentLabels((tries || 0) + 1), 2000);
    }).catch(() => {
      if ((tries || 0) < 5) setTimeout(() => loadAgentLabels((tries || 0) + 1), 1500);
    });
  }
  function agentLabelsMissed() {
    if (Date.now() - agentLabelsAt <= 20000) return;
    agentLabelsAt = Date.now();
    setTimeout(() => loadAgentLabels(4), 0);
  }
  loadAgentLabels();
  const QUOTE_CHEVRON_SVG = `<svg viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 4.25L6 7.75l3.5-3.5"/></svg>`;

  function renderUserSegment(src, atom, allowSlash) {
    const html = window.SwarmMarkdown.renderSource(src, atom);
    return allowSlash ? html.replace(/^\/([A-Za-z0-9][\w:.-]*)/, (all) => `<span class="slash-chip">${all}</span>`) : html;
  }

  function userTextHtml(text, brief?, id?) {
    const raw = String(text || "").replace(/\r\n?/g, "\n");
    const atom = brief ? BRIEF_AGENT_ATOM : MENTION_ATOM;
    if (!id || !/^\s*>/m.test(raw)) {
      return renderUserSegment(raw, atom, true);
    }
    const lines = raw.split("\n");
    const segs: any[] = [];
    let fence = "";
    let buf: any[] = [];
    let kind = "";
    const flush = () => {
      if (!buf.length) return;
      segs.push({ kind, lines: buf });
      buf = [];
    };
    for (const line of lines) {
      const fm = FENCE_RE.exec(line);
      if (fm) {
        if (!fence) fence = fm[1][0].repeat(fm[1].length);
        else if (line.trimStart().startsWith(fence) && !line.trimStart().slice(fence.length).trim()) fence = "";
        if (kind !== "text") { flush(); kind = "text"; }
        buf.push(line);
        continue;
      }
      const nextKind = !fence && /^\s*(?:>\s?)+/.test(line) ? "quote" : "text";
      if (nextKind !== kind) { flush(); kind = nextKind; }
      buf.push(line);
    }
    flush();
    if (!segs.some((s) => s.kind === "quote")) return renderUserSegment(raw, atom, true);

    let quoteIdx = 0;
    const out: any[] = [];
    for (let i = 0; i < segs.length; i += 1) {
      const seg = segs[i];
      const sep = i > 0 ? ((segs[i - 1].kind === "quote" || seg.kind === "quote") ? `<span class="user-quote-nl">\n</span>` : "\n") : "";
      if (seg.kind === "quote") {
        const foldKey = `${id}:${quoteIdx++}`;
        const isOpen = openQuoteFolds.has(foldKey);
        const qHtml = window.SwarmMarkdown.renderSource(seg.lines.join("\n"), atom);
        out.push(sep +
          `<span class="user-quote-fold${isOpen ? " open" : ""}" data-quote-fold="${esc(foldKey)}">` +
            `<span class="user-quote-body">${qHtml}</span>` +
            `<span class="user-quote-toggle" role="button" tabindex="0" aria-label="Toggle quote" aria-expanded="${isOpen ? "true" : "false"}">${QUOTE_CHEVRON_SVG}</span>` +
          `</span>`);
      } else {
        let leadBlank = 0;
        if (i > 0 && segs[i - 1].kind === "quote") {
          while (leadBlank < seg.lines.length && seg.lines[leadBlank].trim() === "") leadBlank += 1;
        }
        if (leadBlank > 0 && leadBlank < seg.lines.length) {
          out.push(sep + `<span class="user-quote-gap">${"\n".repeat(leadBlank)}</span>` +
            renderUserSegment(seg.lines.slice(leadBlank).join("\n"), atom, false));
        } else {
          out.push(sep + renderUserSegment(seg.lines.join("\n"), atom, i === 0));
        }
      }
    }
    return out.join("");
  }

  // Single attached_outputs image box: fitted inside 380 × 300 (min 160 × 110) when dimensions
  // are known before paint; otherwise CSS holds a fixed 4:3 frame so loading never shifts scroll.
  const ATT_IMG_MAX_W = 380, ATT_IMG_MAX_H = 300, ATT_IMG_MIN_W = 160, ATT_IMG_MIN_H = 110;
  function attSingleBox(w, h) {
    w = Number(w);
    h = Number(h);
    if (!(w > 0 && h > 0)) return null;
    const scale = Math.min(1, ATT_IMG_MAX_W / w, ATT_IMG_MAX_H / h);
    let bw = Math.round(w * scale);
    let bh = Math.round(h * scale);
    if (bw < ATT_IMG_MIN_W) {
      const up = Math.min(ATT_IMG_MIN_W / Math.max(bw, 1), ATT_IMG_MAX_H / Math.max(bh, 1));
      bw = Math.round(bw * up);
      bh = Math.round(bh * up);
    }
    if (bh < ATT_IMG_MIN_H) {
      const up = Math.min(ATT_IMG_MIN_H / Math.max(bh, 1), ATT_IMG_MAX_W / Math.max(bw, 1));
      bw = Math.round(bw * up);
      bh = Math.round(bh * up);
    }
    return {
      w: Math.max(ATT_IMG_MIN_W, Math.min(ATT_IMG_MAX_W, bw)),
      h: Math.max(ATT_IMG_MIN_H, Math.min(ATT_IMG_MAX_H, bh)),
    };
  }

  // A lone picture's box, from the size the runner or the composer gave it: fitted into 280 × 260
  // (never enlarged), at least 80 × 60, so the conversation keeps its length while the picture loads.
  const MEDIA_MAX_W = 280, MEDIA_MAX_H = 260, MEDIA_MIN_W = 80, MEDIA_MIN_H = 60;
  function singleMediaBox(m) {
    const w = Number(m.w), h = Number(m.h);
    if (!(w > 0 && h > 0)) return null;
    const scale = Math.min(1, MEDIA_MAX_W / w, MEDIA_MAX_H / h);
    return {
      w: Math.round(Math.min(MEDIA_MAX_W, Math.max(MEDIA_MIN_W, w * scale))),
      h: Math.round(Math.min(MEDIA_MAX_H, Math.max(MEDIA_MIN_H, h * scale))),
    };
  }

  // iOS 26 Messages-style bottom-right bubble tail (0 px right overhang, tangent to --sq-20 squircle).
  const USER_TAIL_SVG = `<svg viewBox="0 0 24 16" fill="currentColor" aria-hidden="true"><path d="M2 6 L16 4.1 C13.8 6.0 13.4 8.9 14.2 11.6 C14.8 13.3 15.7 14.2 15.5 14.7 C15.3 15.2 14.6 15.2 13.7 14.7 C10.2 13.1 6.5 10.3 2.6 8.5 Z"/></svg>`;

  function renderUserHtml(item, since, id) {
    const parts: any[] = [];
    const media = Array.isArray(item.media) ? item.media : [];
    const images = media.filter((m) => (m.mime || "").toLowerCase().startsWith("image/") || m.isImage);
    const nonImgMedia = media.filter((m) => !images.includes(m));
    const mediaNames = new Set(media.map((m) => m.name));
    const extraFiles = (Array.isArray(item.attachments) ? item.attachments : []).filter((n) => !mediaNames.has(n));

    if (images.length) {
      const cls = images.length === 1 ? "count-1" : (images.length === 2 ? "count-2" : "count-many");
      const fullUrls = images.map((m) => resolveMediaUrl(m.url || m.thumbUrl));
      parts.push(`<div class="user-media-grid ${cls}" data-media-urls="${esc(JSON.stringify(fullUrls))}">` +
        images.map((m, idx) => {
          const thumb = resolveMediaUrl(m.thumbUrl || m.url);
          const dims = (Number(m.w) > 0 && Number(m.h) > 0) ? m : cachedImgDims(thumb);
          const box = images.length === 1 && dims ? singleMediaBox(dims) : null;
          const style = box ? ` style="width:${box.w}px;height:${box.h}px"` : "";
          return `<button class="user-media-tile${box ? " sized" : ""}" type="button" data-media-idx="${idx}" aria-label="${esc(m.name || "Image")}"${style}>` +
            `<img src="${esc(thumb)}" alt="${esc(m.name || "Image")}" loading="lazy"></button>`;
        }).join("") + `</div>`);
    }

    const fileChips = [...nonImgMedia.map((m) => m.name), ...extraFiles];
    if (fileChips.length) {
      parts.push(`<div class="user-files">${fileChips.map((name) =>
        `<span class="user-file-chip">${sym("attach_file", 15)}<span>${esc(name)}</span></span>`
      ).join("")}</div>`);
    }

    const citedText = typeof item.cite === "string" ? item.cite.trim() : "";
    const relayNote = citedText ? String(item.text || "").trim() : "";
    let hasDetachedQuote = false;
    if (citedText || item.text) {
      // Quoted replies (leading "> " lines + reply body) render the quoted text in a detached
      // quiet gray pill above the blue user bubble.
      // Show More / Show Less lives inside `.user-card` so consecutive user bubbles
      // keep their tight 4 px burst spacing and clamped bubbles keep their bottom tail.
      const moreBtn = id
        ? `<button class="user-more" type="button" data-user-more="${esc(id)}">` +
          `<span class="more">Show More</span><span class="less">Show Less</span></button>`
        : "";
      let quotePill = "";
      let inner;
      if (citedText) {
        inner = `<div class="user-cited">${userTextHtml(citedText, false, id ? `${id}:cite` : "")}</div>` +
          (relayNote ? `<div class="user-relay-note">${userTextHtml(relayNote, true, id ? `${id}:note` : "")}</div>` : "");
      } else {
        const parsed = splitLeadingQuote(item.text);
        if (parsed.quote && parsed.body.trim()) {
          hasDetachedQuote = true;
          const foldKey = `${id || "u"}:lead`;
          const isOpen = openQuoteFolds.has(foldKey);
          const qHtml = renderUserSegment(parsed.quote, false, false);
          quotePill = `<div class="user-quote-pill user-quote-fold${isOpen ? " open" : ""}" data-quote-fold="${esc(foldKey)}">` +
            `<span class="user-quote-body">${qHtml}</span>` +
            `<span class="user-quote-toggle" role="button" tabindex="0" aria-label="Toggle quote" aria-expanded="${isOpen ? "true" : "false"}">${QUOTE_CHEVRON_SVG}</span>` +
            `</div>`;
          inner = userTextHtml(parsed.body, false, id);
        } else {
          inner = userTextHtml(item.text, false, id);
        }
      }
      const body = `<div class="user-bubble">${quotePill}<div class="user-card">` +
        `<div class="user-text${citedText ? " has-cite" : ""}">${inner}</div>${moreBtn}</div>` +
        `<span class="user-tail" aria-hidden="true">${USER_TAIL_SVG}</span></div>`;
      parts.push(body);
    }

    const sep = timeSepLabel(item.ts, since);
    const clock = formatClock(item.ts);
    let hasHeader = false;
    if (citedText && item.sender) {
      const ref = agentRef(boardWho(item.sender));
      const who = ref ? agentChipHtml(ref) : "";
      const when = clock ? `<span class="turn-source-time">${esc(clock)}</span>` : "";
      if (who || when) {
        parts.unshift(`<div class="user-from">${who}${when}</div>`);
        hasHeader = true;
      }
    }
    const open = id && openFolds.has(id) ? " open" : "";
    const withTime = sep || hasHeader ? " with-time" : "";
    const withQuote = hasDetachedQuote ? " has-quote" : "";
    return (sep ? `<div class="time-sep">${esc(sep)}</div>` : "") + `<div class="block-user${open}${withTime}${withQuote}">${parts.join("")}</div>`;
  }

  // A message of yours taller than ~32% of the screen shows its top, with Show More under it
  //. Long "> " quote runs fold independently to
  // 3 lines first so your reply underneath stays visible instead of being clipped away.
  const USER_CLAMP_RATIO = 0.32;
  const USER_CLAMP_SLACK = 44;
  const USER_CLAMP_HYSTERESIS = 16;
  const USER_QUOTE_LINES = 3;
  const USER_QUOTE_SLACK_LINES = 0.75;
  const USER_QUOTE_HYSTERESIS = 4;
  let userClampHeight = 0;
  const userClampSeen = new WeakSet();
  const userClampObserver = typeof ResizeObserver === "function"
    ? new ResizeObserver((entries) => syncUserClamps(entries.map((e) => (e.target as HTMLElement))))
    : null;

  function setUserClampHeight(viewHeight) {
    const h = Math.round(viewHeight * USER_CLAMP_RATIO);
    if (!h || h === userClampHeight) return;
    userClampHeight = h;
    document.documentElement.style.setProperty("--user-clamp-h", `${h}px`);
    syncUserClamps(Array.from(document.querySelectorAll<HTMLElement>(".block-user .user-text")));
  }

  // Pass 1 folds long quote runs inside each bubble; Pass 2 clamps whole bubbles that still exceed
  // the 32% cap (exempting bubbles that only crossed the cap because the user opened a quote).
  // Measurement normalizes out `.clamp`'s reduced `padding-bottom` (8.5px/7px -> 2px) and applies
  // hysteresis (`USER_CLAMP_HYSTERESIS`) so boundary-height bubbles never oscillate in ResizeObserver
  //.
  function syncUserClamps(textEls) {
    const connected = textEls.filter((el) => el && el.isConnected);
    if (!connected.length) return;
    const quoteJobs: any[] = [];
    for (const el of connected) {
      const scope = el.closest(".block-user") || el;
      const folds = scope.querySelectorAll(".user-quote-fold");
      if (!folds.length) continue;
      folds.forEach((fold) => {
        const body = fold.querySelector(".user-quote-body");
        if (!body) { quoteJobs.push([fold, false]); return; }
        const lineH = parseFloat(getComputedStyle(body).lineHeight) || parseFloat(getComputedStyle(el).lineHeight) || 20;
        const limit = Math.round(lineH * (USER_QUOTE_LINES + USER_QUOTE_SLACK_LINES));
        const wasClamped = fold.classList.contains("clamp");
        const cutoff = wasClamped ? (limit - USER_QUOTE_HYSTERESIS) : limit;
        quoteJobs.push([fold, body.scrollHeight > cutoff]);
      });
    }
    for (const [fold, isLong] of quoteJobs) {
      if (fold.classList.contains("clamp") !== isLong) fold.classList.toggle("clamp", isLong);
    }
    if (!userClampHeight) return;
    const threshold = userClampHeight + USER_CLAMP_SLACK;
    const decisions = connected.map((el) => {
      const block = el.closest(".block-user");
      if (!block) return [null, false];
      const wasClamped = block.classList.contains("clamp");
      if (!wasClamped && el.querySelector(".user-quote-fold.open")) return [null, false];
      const cs = getComputedStyle(el);
      const padTop = parseFloat(cs.paddingTop) || 0;
      const padBottom = parseFloat(cs.paddingBottom) || 0;
      const measuredH = el.scrollHeight - padBottom + padTop;
      const shouldClamp = wasClamped
        ? measuredH > threshold - USER_CLAMP_HYSTERESIS
        : measuredH > threshold;
      return [block, shouldClamp];
    });
    for (const [block, shouldClamp] of decisions) {
      if (block && block.classList.contains("clamp") !== shouldClamp) {
        block.classList.toggle("clamp", shouldClamp);
      }
    }
  }

  function watchUserClamp(blockEl, pending) {
    const textEl = blockEl.querySelector(".block-user .user-text");
    if (!textEl || userClampSeen.has(textEl)) return;
    userClampSeen.add(textEl);
    pending.push(textEl);
    if (userClampObserver) userClampObserver.observe(textEl);
  }

  // ---- Pending message tray (React 19, ./PendingTray.tsx) -------------------
  const syncPendingScrollable = () => pendingTrayCtrl.syncScrollable();
  const clearPendingTray = () => pendingTrayCtrl.clear();
  function renderPendingTray(items, animate) {
    if (appState.screen !== "chat") return pendingTrayCtrl.clear();
    return pendingTrayCtrl.render(items, animate, { sym, resolveMediaUrl, userTextHtml }, reduceMotion.matches);
  }

  // Every message one agent sends another is the same kind of row, shown only when Display >
  // Show Agent Messages is on, whoever sent it. Only what the user typed is a blue bubble.
  function hiddenAgentInbox() {
    return !appState.display.showAgentMessages;
  }

  function inboxPost(block) {
    const it = block.item;
    return { id: it.id, dir: "in", agent: String(it.sender || "").replace(/^@/, ""), text: it.text || "", ts: it.ts,
      subagent: Boolean(it.subagent) };
  }

  // A turn the user did not start opens with one quiet line saying what started it (the user picked A,
  // 2026-12-02): a short link mark, then the agents whose posts woke it (a tap opens the post), an
  // alarm for a wake-up it set itself or a timer of its own, a terminal for a background job of its
  // own, a worker whose turn failed in the warning color; the time at its end.
  // A quarter circle: from above the first letter of the turn's text up to the middle of the line.
  // Agentix's own mark (the app icon's pointer), for swarmd's notices.
  const AGENTIX_MARK = `<svg class="turn-source-mark" viewBox="0 0 24 24" aria-hidden="true"><path d="M4.6 10.4L18.2 5.5c.8-.3 1.5.5 1.2 1.3L13.9 19.6c-.3.8-1.4.9-1.8.1L9.4 15c-.1-.2-.3-.4-.5-.5L4.4 12.2c-.8-.4-.7-1.5.2-1.8z"/></svg>`;

  function sourceClock(ts) {
    return formatClock(ts);
  }

  function agentPrefixParts(ts, since, afterSource) {
    const sep = afterSource ? "" : timeSepLabel(ts, since);
    return { day: sep, clock: "" };
  }

  function agentPrefixHtml(ts, since, afterSource) {
    const { day } = agentPrefixParts(ts, since, afterSource);
    return day ? `<div class="time-sep">${esc(day)}</div>` : "";
  }

  // Unified centered timeline events (the user picked Option B, 2026-12-18): context boundaries
  // (compacted / recycled / moved) carry subtle symmetric fading hairlines; inline action events
  // (card_action / generic notice) stay feather-light without rules.
  const CHAT_EVENT_ICONS = {
    compacted: `<svg class="ev-icon" width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M8 2.2v3.6M5.8 4L8 6.1 10.2 4" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"/><path d="M3 8h10" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" opacity=".55"/><path d="M8 13.8v-3.6M5.8 12L8 9.9 10.2 12" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
    recycled: `<svg class="ev-icon" width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M12.6 6.2A5 5 0 0 0 3.7 5.1M3.4 9.8a5 5 0 0 0 8.9 1.1" stroke="currentColor" stroke-width="1.45" stroke-linecap="round"/><path d="M12.9 3.6v2.7h-2.7M3.1 12.4V9.7h2.7" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
    moved: `<svg class="ev-icon" width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M3 5.5h9.5M10 3l2.5 2.5L10 8" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"/><path d="M13 10.5H3.5M6 8l-2.5 2.5L6 13" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
    card_action: `<svg class="ev-icon" width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="8" cy="8" r="5.6" stroke="currentColor" stroke-width="1.35" opacity=".72"/><path d="M5.5 8.1l1.7 1.7 3.4-3.6" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  };
  const BOUNDARY_EVENTS = new Set(["compacted", "recycled", "moved"]);

  function eventDisplayText(block) {
    const ev = String(block.event || "notice");
    const meta = (block.meta && typeof block.meta === "object") ? block.meta : null;
    const raw = String(block.text || (block.item && block.item.text) || "").trim();
    if (ev === "compacted") {
      if (!raw || raw === "Context compacted" || raw === "上下文已压缩") return L("Context compacted", "上下文已压缩");
      return raw;
    }
    if (ev === "recycled") {
      if (!raw || raw === "Context recycled" || raw === "上下文已回收") return L("Context recycled", "上下文已回收");
      return raw;
    }
    if (ev === "moved") {
      const target = meta && (meta.to_model || meta.to_engine);
      if (raw && !/^Moved from /i.test(raw) && !/^Switched to /i.test(raw) && raw !== "Switched session engine" && !/^已切换/.test(raw)) return raw;
      return target ? L(`Switched to ${target}`, `已切换至 ${target}`) : L("Switched session engine", "已切换会话引擎");
    }
    if (ev === "card_action") {
      if (meta && meta.label) return L(`Selected "${meta.label}"`, `已选择「${meta.label}」`);
      return raw || L("Option selected", "已选择卡片选项");
    }
    return raw;
  }

  function eventTooltipText(block) {
    const ev = String(block.event || "");
    const meta = (block.meta && typeof block.meta === "object") ? block.meta : null;
    const ts = block.item && block.item.ts;
    const parts: any[] = [];
    if (ev === "compacted" && meta && meta.trigger) {
      parts.push(meta.trigger === "manual" ? L("Manual compact", "手动压缩") : L("Auto compact", "自动压缩"));
    } else if (ev === "recycled" && meta && meta.trigger) {
      parts.push(meta.trigger === "manual" ? L("Manual recycle", "手动回收") : L("Auto recycle", "自动回收"));
    }
    if (typeof ts === "number" && ts > 0) {
      const d = new Date(ts * 1000);
      const clock = formatClock(ts);
      parts.push(isZh() ? `${d.getMonth() + 1}月${d.getDate()}日 ${clock}` : `${MONTHS_EN[d.getMonth()]} ${d.getDate()} ${clock}`);
    }
    return parts.join(isZh() ? "，" : ", ");
  }

  function renderEventHtml(block, ctx) {
    const ev = String(block.event || "notice");
    const safeEv = /^[a-z0-9_-]+$/i.test(ev) ? ev : "notice";
    const label = eventDisplayText(block);
    const sep = block.item ? timeSepLabel(block.item.ts, ctx.since) : "";
    if (!label) return sep ? `<div class="time-sep">${esc(sep)}</div>` : "";
    const icon = CHAT_EVENT_ICONS[safeEv] || "";
    const isBoundary = BOUNDARY_EVENTS.has(safeEv);
    const tip = eventTooltipText(block);
    const titleAttr = tip ? ` title="${esc(tip)}"` : "";
    const core = `<span class="ev-core">${icon}<span class="ev-label">${esc(label)}</span></span>`;
    const body = isBoundary
      ? `<div class="chat-event ev-${safeEv} is-boundary" data-event-kind="${safeEv}"${titleAttr}><span class="ev-rule" aria-hidden="true"></span>${core}<span class="ev-rule" aria-hidden="true"></span></div>`
      : `<div class="chat-event ev-${safeEv}" data-event-kind="${safeEv}"${titleAttr}>${core}</div>`;
    return (sep ? `<div class="time-sep">${esc(sep)}</div>` : "") + body;
  }

  function renderSourceHtml(block, since, inline = false) {
    if (Array.isArray(block.refs) && block.refs.length) {
      const seenRef = new Set();
      const parts = block.refs.slice(0, 3).map((rawId) => {
        const who = boardWho(rawId);
        if (!who || seenRef.has(who)) return "";
        seenRef.add(who);
        const ref = agentRef(who);
        if (!ref || !ref.known) return "";
        return `<span class="turn-source-who">${agentChipHtml(ref, null, "", "quiet")}</span>`;
      }).join("");
      const day = !inline && daySepLabel(block.item.ts, since);
      const clock = sourceClock(block.item.ts);
      // Strict referenced_agent_ids rule: never draw an arc without a resolved chip.
      if (!parts) return day ? `<div class="time-sep">${esc(day)}</div>` : "";
      return (day ? `<div class="time-sep">${esc(day)}</div>` : "") +
        `<div class="turn-source${inline ? " inline" : ""}">${parts}${clock ? `<span class="turn-source-time">${esc(clock)}</span>` : ""}</div>`;
    }
    const seen = new Set();
    const parts = block.items.map((it) => {
      // swarmd's own posts (sender agentix), whatever they say: the Agentix mark and System.
      const glyph = it.kind === "wake" ? (it.source === "task" ? "terminal" : "alarm") : it.source === "wake" ? "alarm"
        : it.sender === "agentix" ? "system" : "";
      const who = boardWho(it.sender);
      const id = glyph ? `g:${glyph}` : `a:${who}`;
      if (seen.has(id)) return "";
      seen.add(id);
      if (glyph === "system") return `<span class="turn-source-glyph">${AGENTIX_MARK}</span><span class="turn-source-system">System</span>`;
      if (glyph) return `<span class="turn-source-glyph">${sym(glyph, 15)}</span>`;
      // The chip opens that agent's conversation, as a chip in the text does. A sender the app cannot
      // name shows nothing: the line keeps only its time.
      const ref = agentRef(who);
      if (!ref || (!ref.known && !it.subagent)) return "";
      const member = ref.known && appState.members.some((m) => m.name === ref.id);
      const clone = it.subagent && !member ? cloneHtml(18) : "";
      const chip = agentChipHtml(ref, null, clone ? `<span class="member-ref-icon">${clone}</span>` : "", "quiet");
      return `<span class="turn-source-who">${chip}</span>`;
    }).join("");
    const day = !inline && daySepLabel(block.item.ts, since);
    return (day ? `<div class="time-sep">${esc(day)}</div>` : "") +
      `<div class="turn-source${inline ? " inline" : ""}">${parts}<span class="turn-source-time">${esc(sourceClock(block.item.ts))}</span></div>`;
  }

  function renderInboxHtml(block, since) {
    const post = inboxPost(block);
    const day = daySepLabel(block.item.ts, since);
    return (day ? `<div class="time-sep">${esc(day)}</div>` : "") +
      `<div class="bpanel inbox-card">` +
      renderBoardRowHtml(post, `${block.id}:0`).replace('class="bpanel-text"', 'class="bpanel-text inbox-body"') +
      `</div>`;
  }

  function renderBlockHtml(block, ctx) {
    switch (block.type) {
      case "user":
        return renderUserHtml(block.item, ctx.since, block.id);
      case "inbox":
        return renderInboxHtml(block, ctx.since);
      case "source":
      case "ref-source":
        return renderSourceHtml(block, ctx.since);
      case "agent": {
        const html = window.SwarmMarkdown.render(block.item.text || "");
        const hoverBar = html
          ? `<div class="msg-hover-bar" role="toolbar" aria-label="Message actions">` +
            `<button class="msg-hover-btn" type="button" data-hover-action="copy" aria-label="Copy">${HOVER_COPY_SVG}</button>` +
            `<button class="msg-hover-btn" type="button" data-hover-action="reply" aria-label="Reply">${HOVER_REPLY_SVG}</button>` +
            `<button class="msg-hover-btn" type="button" data-hover-action="more" aria-label="More">${HOVER_MORE_SVG}</button>` +
            `</div>`
          : "";
        return agentPrefixHtml(block.item.ts, ctx.since, ctx.afterSource) +
          `<div class="agent-body md">${html}</div>${hoverBar}`;
      }
      case "card": {
        const day = !ctx.afterSource && block.item ? daySepLabel(block.item.ts, ctx.since) : "";
        return (day ? `<div class="time-sep">${esc(day)}</div>` : "") + renderCardHtml(block);
      }
      case "outputs":
        return renderOutputsHtml(block);
      case "quick-replies":
        return renderQuickRepliesHtml(block);
      case "meta":
        // A finished turn's time, steps and Markdown, read by the message menu (turnOfMessage). It
        // shows nothing and takes no room: consecutive turns read like one reply's paragraphs.
        return "";
      case "live":
        return "";
      case "board":
        return renderBoardHtml(block, ctx);
      case "event":
        return renderEventHtml(block, ctx);
      case "note":
        return `<div class="block-note">${esc(formatNote(block.item.text))}</div>`;
      case "failure": {
        const count = (block.items && block.items.length) || 1;
        const badge = count > 1 ? ` <span class="block-failure-count">×${count}</span>` : "";
        const conn = Boolean(block.item.conn);
        return `<div class="block-failure${conn ? " conn" : ""}">${sym(conn ? "cloud_off" : "error", 16)}` +
          `<span class="block-failure-text">${esc(conn ? connText() : block.item.text || "")}${badge}</span></div>`;
      }
      case "asked":
        return renderAskedHtml(block.item);
      case "artifact":
        return renderArtifactCardHtml(block);
      case "checklist":
        return renderChecklistHtml(block);
      default:
        return "";
    }
  }

  // ---- Explicit Messaging: Interactive Block-kit Cards, Outputs & Quick Replies (React 19, ./Cards.tsx) ----
  const HOVER_COPY_SVG = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>`;
  const HOVER_CHECK_SVG = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>`;
  const HOVER_REPLY_SVG = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="9 17 4 12 9 7"/><path d="M20 18v-2a4 4 0 0 0-4-4H4"/></svg>`;
  const HOVER_MORE_SVG = `<svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="6" cy="12" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="18" cy="12" r="1.8"/></svg>`;

  function cardCtx(): CardRenderCtx {
    return {
      lang: appState.lang === "zh" ? "zh" : "en",
      agentTextHtml,
      sym,
      resolveMediaUrl,
      cachedImgDims,
      attSingleBox,
      localCardChoices,
    };
  }

  function syncCardCountdowns() {
    const nodes = root.querySelectorAll<HTMLElement>("[data-countdown-ts]");
    if (!nodes.length) {
      if (countdownTimer) { clearInterval(countdownTimer); countdownTimer = 0; }
      return;
    }
    if (countdownTimer) return;
    countdownTimer = setInterval(() => {
      const live = root.querySelectorAll<HTMLElement>("[data-countdown-ts]");
      if (!live.length) { clearInterval(countdownTimer); countdownTimer = 0; return; }
      for (const el of live) {
        const ms = Number(el.dataset.countdownTs || "0");
        const span = el.querySelector<HTMLElement>("span");
        if (ms && span) span.textContent = formatCardCountdown(ms);
      }
    }, 1000);
  }

  const renderCardHtml = (block) => renderReactToHtml(<InteractiveCard block={block} ctx={cardCtx()} />);
  const renderOutputsHtml = (block) => renderReactToHtml(<AttachedOutputs block={block} ctx={cardCtx()} />);
  const renderQuickRepliesHtml = (block) => renderReactToHtml(<QuickReplies block={block} />);
  const answeredCardHtml = (rows) => renderReactToHtml(<AnsweredCard rows={rows} />);
  const renderQuestionHtml = (q) => renderReactToHtml(<LiveQuestionCard q={q} sym={sym} />);

  // An answered ask_question: each question with what was picked or typed.
  function renderAskedHtml(item) {
    let questions: any[] = [];
    try { questions = (JSON.parse(item.tool.args || "{}").questions || []); } catch (e) { questions = []; }
    const answers = {};
    for (const line of String(item.tool.output || "").split("\n")) {
      const m = /^A(\d+):\s?(.*)$/.exec(line);
      if (m) answers[Number(m[1])] = m[2];
    }
    const rows = questions.length ? questions.map((q, i) => ({ title: q.question || "", answer: answers[i + 1] }))
      : [{ title: "", answer: item.tool.output || "" }];
    return answeredCardHtml(rows.map((r) => ({ title: r.title, answer: String(r.answer || "").replace(/\(recommended\)\s*/gi, "").trim() })));
  }

  function questionAnswers(card) {
    const answers = {};
    let any = false;
    card.querySelectorAll(".question-opt[aria-pressed='true']").forEach((b) => {
      const key = b.dataset.qKey;
      any = true;
      if (b.dataset.qMulti) (answers[key] = answers[key] || []).push(b.dataset.qOpt);
      else answers[key] = b.dataset.qOpt;
    });
    card.querySelectorAll("[data-q-text]").forEach((t) => {
      const v = t.value.trim();
      if (v) { answers[t.dataset.qText] = v; any = true; }
    });
    return any ? answers : null;
  }

  function syncQuestionCard(card) {
    const submit = card.querySelector("[data-q-submit]");
    if (submit && !card.classList.contains("sending")) submit.disabled = !questionAnswers(card);
  }

  // The answer just sent, as the read-only card it will become. It takes the live card's place as soon
  // as the runner has the answer and stays until the answered ask_question step arrives, which then grows
  // from its height: the page does not collapse and slide when the live card goes.
  let answered: any = null;

  function answeredSnapshot(card, payload) {
    const rows = [...card.querySelectorAll(".question-item")].map((it) => {
      const title = (it.querySelector(".question-title") || {}).textContent || "";
      if (payload.decline) return { title, answer: "" };
      const picked = [...it.querySelectorAll(".question-opt[aria-pressed='true'] .question-opt-name")].map((n) => {
        const c = n.cloneNode(true);
        c.querySelectorAll(".question-rec").forEach((r) => r.remove());
        return c.textContent.trim();
      });
      const typed = [...it.querySelectorAll("[data-q-text]")].map((t) => t.value.trim()).filter(Boolean);
      return { title, answer: picked.concat(typed).join(", ") };
    });
    return answeredCardHtml(rows.length ? rows : [{ title: "", answer: "" }]);
  }

  function takeAnswered() {
    const qSlot = transcriptEl && transcriptEl.querySelector("[data-slot='question']");
    if (!answered || !qSlot || answered.done) return 0;
    answered.done = true;
    if (qSlot.hidden || qSlot.dataset.qid !== answered.id) return 0;
    const h = qSlot.offsetHeight;
    qSlot.hidden = true;
    qSlot.innerHTML = "";
    return h;
  }

  function sendQuestion(card, qid, payload) {
    // The step this answers is an ask_question still running now.
    const steps = new Set(appState.itemsOrder.filter((it) => it.tool && it.tool.name === "ask_question" && it.tool.status !== "done").map((it) => it.id));
    const mine = { id: qid, steps, html: answeredSnapshot(card, payload) };
    answered = mine;
    setTimeout(() => {
      if (answered !== mine) return;
      answered = null;
      if (appState.screen === "chat") scheduleChatRender({});
    }, 30000);
    card.classList.add("sending");
    card.querySelectorAll("button, textarea").forEach((el) => { el.disabled = true; });
    postToSwift({ action: "answer", questionId: qid, payload: JSON.stringify(payload) });
    // Still on screen after a while: the answer did not get through, so it can be sent again.
    setTimeout(() => {
      if (!card.isConnected || !card.classList.contains("sending")) return;
      card.classList.remove("sending");
      card.querySelectorAll("button, textarea").forEach((el) => { el.disabled = false; });
      syncQuestionCard(card);
    }, 8000);
  }

  function blockSignature(block, ctx) {
    if (block.type === "user") {
      const it = block.item;
      const sep = timeSepLabel(it.ts, ctx.since);
      const isRelayed = hasCite(it);
      const clock = isRelayed ? formatClock(it.ts) : "";
      // Omit non-visual delivery flags (local/queued/live) so server echo & commit keep the
      // live DOM node and running .user-in entrance animation intact.
      return `u:${isRelayed ? `${it.sender}|${membersKey()}` : ""}|${sep}|${clock}|${openFolds.has(block.id) ? 1 : 0}|${it.cite || ""}|${it.text || ""}|${JSON.stringify(it.media || [])}|${JSON.stringify(it.attachments || [])}`;
    }
    if (block.type === "event") {
      const sep = block.item ? timeSepLabel(block.item.ts, ctx.since) : "";
      return `ev:${sep}|${block.event || ""}|${block.text || ""}|${JSON.stringify(block.meta || null)}`;
    }
    if (block.type === "agent") {
      const { day, clock } = agentPrefixParts(block.item.ts, ctx.since, ctx.afterSource);
      return `a:${day}|${clock}|${block.explicit ? 1 : 0}|${block.item.text || ""}|${relevantMembersKey(block.item.text, true)}`;
    }
    if (block.type === "inbox") {
      return `i:${daySepLabel(block.item.ts, ctx.since)}|${block.item.text || ""}|${block.item.sender || ""}|${openFolds.has(block.id) ? 1 : 0}|${membersKey()}`;
    }
    if (block.type === "source") {
      return `s:${daySepLabel(block.item.ts, ctx.since)}|${block.items.map((it) => `${it.id}:${it.sender || ""}:${it.source || ""}`).join(";")}|${sourceClock(block.item.ts)}|${membersKey()}`;
    }
    if (block.type === "ref-source") {
      return `rs:${daySepLabel(block.item.ts, ctx.since)}|${(block.refs || []).join(",")}|${sourceClock(block.item.ts)}|${membersKey()}`;
    }
    if (block.type === "card") {
      const r = block.receipt;
      const picked = localCardChoices.get(block.msgId) || "";
      const day = !ctx.afterSource && block.item ? daySepLabel(block.item.ts, ctx.since) : "";
      return `card:${day}|${block.msgId}|${picked}|${r ? `${r.actionId}:${r.doneLabel || r.label}` : ""}|${JSON.stringify(block.card || {})}|${JSON.stringify(block.cardDesign || {})}|${membersKey()}`;
    }
    if (block.type === "outputs") {
      return `out:${JSON.stringify(block.outputs || [])}`;
    }
    if (block.type === "quick-replies") {
      return `qr:${block.key || ""}|${(block.replies || []).join("\x01")}`;
    }
    if (block.type === "board") {
      return `b:${membersKey()}|` +
        (block.rows || []).map((r) => `${r.post.id}:${r.post.dir}:${r.post.seq || ""}:${r.post.done ? 1 : 0}:${(r.post.text || "").length}`).join(";");
    }
    if (block.type === "asked") {
      return `q:${block.item.tool.output || ""}`;
    }
    if (block.type === "artifact") {
      const a = block.artifact || {};
      const review = a.requestFeedback && !a.approved ? 1 : 0;
      return `art:${a.relPath || ""}|${a.name || ""}|${a.kind || ""}|${review}`;
    }
    if (block.type === "checklist") {
      return `cl:${block.live ? 1 : 0}|${block.joined ? 1 : 0}|${block.turn || ""}|` + block.steps.map((st) => `${st.status}:${st.title}`).join(";");
    }
    if (block.type === "meta") {
      return `m:${block.from}|${block.pending ? 1 : 0}|${block.steps}|${block.ts}|${Math.round(block.secs || 0)}|${block.md ? 1 : 0}`;
    }
    if (block.type === "failure") {
      return `f:${block.item ? block.item.text || "" : ""}|${(block.items || []).length}`;
    }
    if (block.type === "live") {
      return "live"; // the live area updates itself (liveArea.update)
    }
    return `${block.type}:${block.item ? block.item.text || "" : ""}`;
  }


  // ---- Live area and turn meta ----------------------------------------------
  // A single status line follows the transcript. The composer opens Progress or the latest
  // steps in an overlay, with row actions routed to the same turn's Reasoning sheet.
  const LIVE_ROWS = 5;

  function liveSecs(item) {
    const s = item.tool && item.tool.secs;
    return typeof s === "number" && s >= 1 ? formatSpan(s) : "";
  }

  // Whether a phase or head line is actively running (carries shimmer on the avatar's row).
  function liveRunning(item) {
    if (item.kind === "phase") return Boolean(item.running);
    if (item.kind === "thought-line" || item.kind === "summary") return true;
    const t = item.tool || {};
    return t.status === "running" && !stepWaits(item);
  }

  function liveRowHtml(item, done) {
    const t = item.tool || {};
    const waits = t.status === "running" && stepWaits(item);
    const running = !done && t.status === "running" && !waits;
    const [act, detail] = stepParts(item, running);
    let right = `<span class="live-time">${esc(liveSecs(item))}</span>`;
    if (waits) right = `<span class="live-time">${item.ts ? `since ${esc(metaClock(item.ts))}` : ""}</span>`;
    else if (t.status === "failed") right = `<span class="live-state failed">${sym("error", 14)}</span>`;
    else if (t.status === "canceled") right = `<span class="live-state">${sym("block", 14)}</span>`;
    const code = t.name === "run_command" || (Array.isArray(t.act) && /^(Run|Ran|Running) on /.test(t.act[running ? 0 : 1] || ""));
    // Running tool calls replace their fixed 16px left icon slot with the 8-spoke spinner (zero shift, no shimmer).
    const icon = running
      ? `<span class="spinner sm"></span>`
      : ((subagentCall(item) && cloneHtml(16)) || toolIconHtml(stepIcon(item), 16));
    return `<span class="live-icon">${icon}</span>` +
      `<span class="live-act">${toolTextHtml(t, act)}</span>` +
      `<span class="live-detail${code && t.name !== "run_command" ? " mono" : ""}">${toolTextHtml(t, detail)}</span>${right}`;
  }

  // A tool row's words, with the known agents it names as chips. Unknown @words (including failed
  // board tool calls or mistyped display names) stay plain text instead of fabricating ghost chips
  //.
  function toolTextHtml(_t, text) {
    return agentTextHtml(text);
  }

  function phaseRowHtml(item) {
    return `<span class="live-icon">${sym(item.icon, 16)}</span><span class="live-act">${esc(item.act)}</span>` +
      `<span class="live-detail"></span><span class="live-time">${esc(item.secs || "")}</span>`;
  }

  // A thought's lines in the live area, one per paragraph: the paragraph's own **heading** if it has
  // one, else its first sentence (the summaries agy gets have no headings and lead with their point).
  // A paragraph still being written shows once its first sentence is whole, or once anything follows.
  function thoughtLines(item, done) {
    const sections = thoughtSections(item.text || "");
    const out: any[] = [];
    sections.forEach((sec, k) => {
      const lines = sec.split("\n");
      const head = /^\s*\*\*([^*\n]+)\*\*\s*$/.exec(lines[0] || "");
      const body = (head ? lines.slice(1) : lines).join(" ").replace(/\*\*/g, "").replace(/\s+/g, " ").trim()
        .replace(/\s*(?:\.\.\.|…)$/, "");
      const whole = done || k < sections.length - 1;
      let text = head ? head[1].trim() : "";
      if (!text) {
        // A paragraph that starts inside a sentence (cut) starts at its first whole one.
        let from = 0;
        if (/^[a-z]/.test(body)) {
          const m = /[.!?](?:["')\]]*)\s+|[。！？]\s*/.exec(body);
          from = m ? m.index + m[0].length : body.length;
        }
        const rest = body.slice(from);
        const m = /^[\s\S]*?[.!?。！？](?:["')\]]*)(?=\s|$)/.exec(rest);
        if (!m && !whole) return;
        text = (m ? m[0] : rest).trim();
      }
      // A filler line some summaries open with says nothing.
      if (!text || /^I'm thinking through how to approach this\.?$/i.test(text)) return;
      out.push({ id: `${item.id}#${k}`, kind: "thought-line", text, ts: item.ts });
    });
    return out;
  }

  // Entries come in one at a time at a steady pace, whatever the real gaps: the model often writes
  // several paragraphs or starts several tools at once, then works quietly for many seconds (in
  // agy's logs the median gap between steps is 7 s, and 28% come within 0.3 s of the one before).
  // A step every 3 s, a thought line 5 s (the user); a backlog of more than four halves it. The queue
  // never holds up the answer: once the turn writes text the area goes (see closeTurn), whatever it
  // had still to show.
  const LIVE_BEAT = 3000;
  const THOUGHT_BEAT = 5000;

  // The newest send's latency, timed on this device so the clocks agree: tapped (the local copy's
  // time), sent (the runner's copy of it came, or its reply replaced the local copy), taken (agy wrote it
  // into the conversation, so the runner's live or queued copy became the saved one: until then it waits
  // behind the running step or turn), first token (the first item after the saved copy came). It
  // lasts until the turn that took the message stops working. Kept per conversation, so looking at
  // another chat and coming back neither loses the send's times nor starts its clock again
  //.
  const sendPhasesBy = new Map();
  const currentSendPhases = () => {
    const p = sendPhasesBy.get(appState.sessionId);
    return p && !p.done ? p : null;
  };

  // Stop shows the moment it is pressed: the button spins and the reasoning card gets a Stopping line
  // (its times freeze there) until the runner reports the turn over, then Stopped. Pressed again
  // after STOP_RETRY with the turn still going, it asks the runner again.
  const STOP_RETRY = 6000;
  let stopState: any = null; // {session, at, opener, phases, done, failed}
  function requestStop() {
    if (appState.readOnly || appState.screen !== "chat" || !appState.working) return;
    const cur = stopState && stopState.session === appState.sessionId && !stopState.done ? stopState : null;
    if (cur && !cur.failed && Date.now() - cur.at < STOP_RETRY) return;
    const p = currentSendPhases();
    stopState = { session: appState.sessionId, at: Date.now(), opener: cur ? cur.opener : undefined,
      phases: cur ? cur.phases : p, done: 0, failed: false };
    postToSwift({ action: "stop", sessionId: appState.sessionId });
    syncStop();
    scheduleChatRender();
  }
  function syncStop() {
    const st = stopState && stopState.session === appState.sessionId ? stopState : null;
    if (st && !st.done && !st.failed && !appState.working) st.done = Date.now();
    const left = st && !st.done && !st.failed ? STOP_RETRY - (Date.now() - st.at) : 0;
    composer.setStopping(left > 0);
    clearTimeout((syncStop as any).timer);
    if (left > 0) (syncStop as any).timer = setTimeout(syncStop, left + 50);
  }

  // What the model itself wrote: a thought or text with words in it, a tool call, a question, an error.
  function modelOutput(it) {
    if (it.kind === "thought" || it.kind === "agent" || it.kind === "commentary") return Boolean(String(it.text || "").trim());
    return it.kind === "tool" || it.kind === "question" || it.kind === "error";
  }

  function trackSend(items) {
    const now = Date.now();
    const local = items.filter((it) => it.kind === "user" && it.local === "sending" && !it.queued).pop();
    const had = sendPhasesBy.get(appState.sessionId);
    if (local && !(had && had.local === local.id)) {
      sendPhasesBy.set(appState.sessionId, {
        session: appState.sessionId, local: local.id, key: pendingContentKey(local), busy: appState.working,
        before: new Set(items.filter((it) => it.id !== local.id).map((it) => it.id)),
        t0: local.ts ? Math.min(now, local.ts * 1000) : now, sent: 0, taken: 0, first: 0, worked: false, done: false,
      });
    } else if (!local && appState.working && !had) {
      // A chat that opens on a message sent from somewhere else (the first message of a new chat,
      // sent from the home screen, or this device before the page was loaded again) has no local
      // copy to time: its card starts from the runner's copy, as long as nothing has come after it
      // yet. A copy the agent has not taken in yet (live) is timed from when the runner got it,
      // however long ago that was; a saved one only when it is recent.
      const last = items[items.length - 1];
      const at = last && last.ts ? Math.min(now, last.ts * 1000) : 0;
      if (last && last.kind === "user" && !last.local && !last.queued && at && (last.live || now - at < 120000)) {
        sendPhasesBy.set(appState.sessionId, {
          session: appState.sessionId, local: last.id, key: pendingContentKey(last), busy: false, adopted: true,
          before: new Set(items.filter((it) => it.id !== last.id).map((it) => it.id)),
          t0: at, sent: last.live ? at : now, taken: last.live ? 0 : now, first: 0, worked: false, done: false,
        });
      }
    }
    const p = sendPhasesBy.get(appState.sessionId);
    if (!p || p.done) return null;
    const isNew = (it) => !p.before.has(it.id) && it.id !== p.local;
    const copies = items.filter((it) => isNew(it) && it.kind === "user" && !it.local && pendingContentKey(it) === p.key);
    const mine = items.find((it) => it.id === p.local);
    const saved = copies.find((it) => !it.live && !it.queued) || (p.adopted && mine && !mine.live ? mine : undefined);
    if (mine && mine.local === "failed") { p.done = true; return null; }
    if (!p.sent && (copies.length || !mine)) p.sent = now;
    // The runner had to start agy, or load the conversation into it, before handing the message on.
    // The runner handed the message into a turn that was still at work (agy takes it in at its next
    // step, which may be minutes away while the model writes a long tool call): it waits behind that
    // step, it is not stuck on the way.
    // Claude Code and Codex take a steer in at once ("held"), but read it only after the model call in
    // flight, which can run for minutes: the same wait.
    const live = copies.find((it) => it.live) || (mine && mine.live ? mine : undefined);
    if (live && !p.taken) p.behind = Boolean(live.behind || live.held);
    for (const c of copies.concat(saved ? [saved] : [])) {
      if (c.starting && !p.starting) { p.starting = c.starting; p.startT0 = now; }
      if (c.startSecs != null) { p.startMs = c.startSecs * 1000; p.startKind = c.startKind || p.starting; }
    }
    if (!p.taken && saved) p.taken = now;
    // agy's own time to first token for the first model call after the message, once that call is
    // over: it replaces the time this device saw between the message being taken and the first item.
    if (saved && saved.ttft) {
      p.ttft = saved.ttft * 1000;
      // And from agy's times, where the wait before the call went: the message waiting to be
      // recorded, then agy getting ready to call the model.
      if (saved.pendingSecs != null) p.pendingMs = saved.pendingSecs * 1000;
      if (saved.prepSecs != null) p.prepMs = saved.prepSecs * 1000;
    }
    const after = saved ? items.slice(items.indexOf(saved) + 1) : p.busy ? [] : items;
    if (!p.first) {
      // Only what comes after the message counts: the running turn's own next steps do not. And only
      // what the model wrote: a notice, another agent's message or an empty step came before it did.
      if (after.some((it) => isNew(it) && modelOutput(it))) {
        p.first = now;
        // The message was taken and answered between two looks (the app was away, or both came in one
        // update): this device never saw the wait, so it shows no time until agy's own comes.
        if (!p.taken || p.taken === now) p.blind = true;
      }
    }
    if (p.first && !p.taken) p.taken = p.first;
    if (p.taken && !p.sent) p.sent = p.taken;
    p.copies = copies.map((it) => it.id);
    if (p.taken && appState.working) p.worked = true;
    // Close out immediately when returning to a session whose turn already finished in the background
    //: never reset the 120 s timeout clock via a freshly-stamped `p.taken = now`.
    const answeredAndIdle = !appState.working && Boolean(p.first) && !after.some((it) => isNew(it) && it.live);
    const savedAt = saved && saved.ts ? saved.ts * 1000 : 0;
    const refTs = savedAt && savedAt <= now ? Math.min(p.t0 || savedAt, savedAt) : (p.sent || p.t0 || now);
    const idle = !appState.working && (p.worked || answeredAndIdle || now - refTs > 120000);
    if (idle && (p.taken || (!mine && !copies.length))) { p.done = true; sendPhasesBy.delete(p.session); return null; }
    return p;
  }

  function phaseSpan(ms) {
    const s = Math.max(0, ms) / 1000;
    if (s < 1) return `${Math.round(s * 1000)}ms`;
    if (s < 10) return `${s.toFixed(1)}s`;
    return formatSpan(s);
  }

  // The send's phases as entries of the live area, oldest first: send, start the agent or load the
  // conversation (only when the runner had to), hand over (until the agent took the message in), wait
  // for the model's first token. Plain verbs like the step rows (the user 2026-11-30). A phase in progress counts its time on the right; a finished one keeps it.
  // How long a send phase may run before it shows as failed instead of waiting forever. A late
  // answer still moves the card on: the phase then ends as usual.
  // Full-lifecycle Chinese verb phrases beside the avatar (avatar is the subject; the user 2026-12-06).
  // Past Sending the runner has the message, so the words say it was received: a lost link on this
  // device never reaches them (it shows the Reconnecting pill instead), and "没接上" read as exactly
  // that. A third entry is what it says once nothing runs any more.
  function phaseLimit(id) {
    switch (id) {
      case "ph:send": return [30000, L("Message failed to send", "消息没发出去")];
      case "ph:start": return [120000, L("Failed to start", "一直没启动起来")];
      case "ph:prep": return [90000, L("Received, but never started", "收到了，但一直没开始处理")];
      case "ph:behind": return [600000, L("Received, queued behind previous step", "收到了，还排在上一步后面"), L("Received, but never started", "收到了，但一直没开始处理")];
      case "ph:ttft": return [300000, L("Timed out waiting for a response", "等了太久没回应")];
      default: return null;
    }
  }

  function timedOutPhase(id, ms) {
    const failed = id === "ph:send" || !appState.working;
    const limit = phaseLimit(id);
    return { kind: "phase", id, icon: failed ? "error" : "hourglass_top", running: false, error: failed, quiet: !failed,
      act: (failed && limit![2]) || limit![1], secs: phaseSpan(ms), since: 0 };
  }

  function phaseEntries(p, now) {
    const out: any[] = [];
    const add = (id, icon, running, doing, done, ms) => {
      const limit = running && !appState.linkDown && phaseLimit(id);
      if (limit && ms > (limit[0] as number)) {
        if (!p.timedOut) { p.timedOut = id; postToSwift({ action: "retryLoad" }); }
        out.push(timedOutPhase(id, ms));
        return;
      }
      out.push({ kind: "phase", id, icon, running, act: running ? doing : done, secs: ms == null ? "" : phaseSpan(ms), since: running ? now - ms : 0 });
    };
    const sentLbl = L("Received your message", "收到你的消息");
    add("ph:send", "arrow_upward", !p.sent, sentLbl, sentLbl, p.sent ? p.sent - p.t0 : null);
    if (!p.sent) return out;
    const startKind = p.startKind || p.starting;
    const starting = Boolean(p.starting) && p.startMs == null && !p.taken;
    if (startKind) {
      const load = startKind === "load";
      const label = load ? L("Loading previous context", "正在载入上次上下文") : L("Starting", "正在启动");
      add("ph:start", "rocket_launch", starting, label, label,
        p.startMs != null ? p.startMs : now - (p.startT0 || p.sent));
      if (starting) return out;
    }
    const startMs = p.startMs || 0;
    const from = p.sent + startMs;
    const hand = p.behind
      ? ["ph:behind", L("Finishing previous step", "还在处理上一步")]
      : ["ph:prep", L("Preparing to handle", "准备开始处理")];
    if (!p.taken) {
      add(hand[0], "hourglass_top", true, hand[1], hand[1], now - from);
      return out;
    }
    const pending = (p.pendingMs != null ? p.pendingMs : p.taken - p.sent) - startMs;
    add(hand[0], "hourglass_top", false, hand[1], hand[1], Math.max(0, pending) + (p.prepMs || 0));
    const thinkLbl = L("Thinking", "正在组织思路");
    if (!p.first) add("ph:ttft", "bolt", true, thinkLbl, thinkLbl, now - p.taken);
    else add("ph:ttft", "bolt", false, thinkLbl, thinkLbl, p.ttft || (p.blind ? null : p.first - p.taken));
    return out;
  }

  function waitPhaseEntry(st, now) {
    const ms = Math.max(0, now - st.waitStart);
    const limit = !appState.linkDown && phaseLimit("ph:ttft");
    if (limit && ms > (limit[0] as number)) {
      if (!st.waitTimedOut) { st.waitTimedOut = true; postToSwift({ action: "retryLoad" }); }
      return timedOutPhase("ph:ttft", ms);
    }
    return { kind: "phase", id: "ph:ttft", icon: "bolt", running: true, act: L("Thinking", "正在组织思路"), secs: phaseSpan(ms), since: st.waitStart };
  }

  let hostHidden = false;

  const SUMMARY_PLAYED_KEY = "agentix.liveSummary.played";
  function readPlayedSeq(sid) {
    if (!sid) return 0;
    try {
      const map = JSON.parse(localStorage.getItem(SUMMARY_PLAYED_KEY) || "{}");
      return typeof map[sid] === "number" ? map[sid] : 0;
    } catch (_) { return 0; }
  }
  function writePlayedSeq(sid, seq) {
    if (!sid || typeof seq !== "number" || seq <= 0) return;
    try {
      const map = JSON.parse(localStorage.getItem(SUMMARY_PLAYED_KEY) || "{}");
      if ((map[sid] || 0) >= seq) return;
      map[sid] = seq;
      const keys = Object.keys(map);
      if (keys.length > 80) for (const k of keys.slice(0, keys.length - 80)) delete map[k];
      localStorage.setItem(SUMMARY_PLAYED_KEY, JSON.stringify(map));
    } catch (_) {}
  }

  function currentTurnAnchorId(block) {
    if (block && block.opener) return String(block.opener);
    for (let i = appState.itemsOrder.length - 1; i >= 0; i--) {
      const it = appState.itemsOrder[i];
      if (!it) continue;
      if (it.kind === "user" || it.kind === "wake" || (it.kind === "inbox" && !hiddenRevive(it.text))) {
        if (it.kind === "inbox") {
          while (i > 0 && appState.itemsOrder[i - 1] && appState.itemsOrder[i - 1].kind === "inbox" &&
            !hasCite(appState.itemsOrder[i - 1]) &&
            !hiddenRevive(appState.itemsOrder[i - 1].text)) {
            i -= 1;
          }
          return String(appState.itemsOrder[i].id || appState.itemsOrder[i].ord || "");
        }
        return String(it.id || it.ord || "");
      }
    }
    return "";
  }

  function activeSummaryEntries(block) {
    const sum = appState.liveSummary;
    if (!sum || !Array.isArray(sum.entries) || !sum.entries.length) return [];
    const turnId = String(sum.turnId || sum.turn_id || "");
    const anchor = currentTurnAnchorId(block);
    const openerIds = block.summaryTurn.openerIds;
    const matched = !turnId || !anchor || turnId === anchor || openerIds.includes(turnId);
    if (!matched) return [];
    return sum.entries.filter((e) => e && typeof e.text === "string" && e.text.trim());
  }

  // Collapsed capsule phrase engine imported from ./capsule.ts

  const AFTER_TEXT_MS = 3000;
  const liveArea = {
    states: new WeakMap(), // each card's own state, by its element
    tracked: new Set(),    // live states that may need a phase clock

    stopClock(st) {
      if (st && st.clock) {
        clearInterval(st.clock);
        st.clock = 0;
      }
    },

    needsClock(st) {
      if (!st || !st.el.isConnected || st.done || st.rest || st.restingCard || hostHidden || document.hidden) return false;
      if (st.phases) return phaseEntries(st.phases, Date.now()).some((it) => it.running);
      return Boolean(st.waiting && st.waitStart && !st.waitTimedOut);
    },

    syncClock(st) {
      if (!st) return;
      if (!st.el.isConnected) {
        this.stopClock(st);
        this.tracked.delete(st);
        return;
      }
      if (this.needsClock(st)) {
        this.tracked.add(st);
        if (!st.clock) st.clock = setInterval(() => this.tick(st), 100);
      } else {
        this.stopClock(st);
        if ((!st.phases && !st.waiting) || st.done) this.tracked.delete(st);
      }
    },

    setHidden(hidden) {
      for (const st of Array.from(this.tracked) as any[]) {
        if (!st.el.isConnected) {
          this.stopClock(st);
          this.tracked.delete(st);
          continue;
        }
        if (hidden || document.hidden) {
          this.stopClock(st);
        } else {
          this.tick(st);
          this.syncClock(st);
        }
      }
    },

    cleanup(el) {
      const st = this.states.get(el);
      if (st) {
        this.stopClock(st);
        clearTimeout(st.afterTimer);
        clearTimeout(st.timer);
        clearTimeout(st.summaryTimer);
        this.tracked.delete(st);
        this.states.delete(el);
      }
      composer.setProgress(null, false);
    },

    dismissCard() {
      const el = blockNodes.get("live")?.el;
      if (this.states.get(el)?.expanded) this.toggleCard(el);
    },

    toggleCard(el = blockNodes.get("live")?.el) {
      const st = this.states.get(el);
      if (!st) return;
      const motion = !reduceMotion.matches && !document.hidden;
      st.expanded = !st.expanded;
      this.render(st, motion);
    },

    update(el, block, animate?) {
      let st = this.states.get(el);
      const fresh = !st;
      const phases = block.phases || null;
      const opener = block.summaryTurn.first || block.opener || "";
      const sameSendOpener = Boolean(
        phases && st && st.phases === phases && opener &&
        ((phases.copies || []).includes(opener) || opener === phases.local)
      );
      if (!st || (!block.rest && opener && st.opener && st.opener !== opener && !sameSendOpener)) {
        const oldLook = st ? st.look : "";
        if (st) {
          this.stopClock(st);
          clearTimeout(st.afterTimer);
          clearTimeout(st.timer);
          clearTimeout(st.summaryTimer);
          this.tracked.delete(st);
        }
        st = {
          el, phases, opener, rows: new Map(), block: null, seen: new Set(), items: new Map(), order: [] as any[],
          last: -1e9, lastKind: "", timer: 0, clock: 0, summaryTimer: 0,
          summaryPlaying: null, summaryQueue: [] as any[], summarySession: appState.sessionId || "",
          capsuleKey: "",
          expanded: st?.expanded ?? false,
          look: "",
        };
        const prev = el.querySelector(".live-area");
        if (prev && prev.querySelector(".live-shell") && prev.querySelector(".live-capsule-body") && prev.querySelector(".live-card")) {
          prev.querySelector(".live-pane").replaceChildren();
          prev.classList.add("no-card");
          prev.classList.remove("collapsed");
          // Keep the running capsule & shimmer phase intact across same-turn opener transitions;
          // `render()` will smoothly collapse to rest if `block.rest` is true.
          if (block.rest) {
            prev.querySelector(".live-capsule-body").replaceChildren();
            prev.classList.remove("working-capsule");
          }
          st.look = oldLook;
        } else {
          el.innerHTML = `<div class="live-area paned no-card">` +
            `<div class="live-shell">` +
            `<div class="live-head"><span class="live-avatar"></span>` +
            `<div class="live-head-main"><div class="live-capsule-body" hidden></div></div>` +
            `</div></div>` +
            `<div class="live-card glass" data-open-reasoning=""><div class="live-pane live-tools"></div></div></div>`;
        }
        this.states.set(el, st);
      } else if (opener && (!st.opener || sameSendOpener)) {
        st.opener = opener;
        if (!sameSendOpener) st.last = -1e9;
      }
      st.phases = phases;
      st.block = block;
      const area = el.querySelector(".live-area");
      const card = el.querySelector(".live-card");
      let rest = Boolean(block.rest);
      clearTimeout(st.afterTimer);
      if (block.after && appState.working) {
        if (st.after !== block.after) { st.after = block.after; st.afterAt = Date.now(); }
        const left = st.afterAt + AFTER_TEXT_MS - Date.now();
        if (left > 0) st.afterTimer = setTimeout(() => { if (this.states.get(el) === st && st.block === block) this.update(el, block, animate); }, left + 20);
        else rest = false;
      } else {
        st.after = "";
      }
      const steps = block.items.filter((it) => it.kind === "tool" || (it.kind === "thought" && Boolean(String(it.text || "").trim())));
      st.rawSteps = steps;
      st.progress = block.checklist;
      const restingCard = rest && st.progress.length > 0;
      st.rest = rest && !restingCard;
      st.restingCard = restingCard;
      // Idle last-turn Steps (when no active Progress card): up to LIVE_ROWS (5) recent tool/thought entries,
      // available from the composer.
      const idleStepEntries: any[] = [];
      if (st.rest && !block.after && block.lastSteps && Array.isArray(block.lastSteps.items) && block.lastSteps.items.length) {
        const idleCopies = new Map();
        for (const it of block.lastSteps.items) {
          if (it.kind === "tool") { idleStepEntries.push(it); continue; }
          if (it.kind === "thought") {
            for (const line of thoughtLines(it, true)) {
              const n = (idleCopies.get(line.text) || 0) + 1;
              idleCopies.set(line.text, n);
              idleStepEntries.push(Object.assign(line, { id: `it:${n}:${line.text}` }));
            }
          }
        }
      }
      st.idleStepRows = idleStepEntries.slice(-LIVE_ROWS).reverse();
      st.idleStepFrom = st.idleStepRows.length && block.lastSteps && block.lastSteps.from ? block.lastSteps.from : "";
      area.classList.toggle("rest", st.rest);
      area.classList.toggle("rest-progress", restingCard);
      const latestSilent = Array.isArray(block.silent) ? [...block.silent].reverse().find((s) => s && s.from) : null;
      const silentFrom = latestSilent ? latestSilent.from : "";
      let cardOpenReasoning = "";
      if (st.rest) {
        cardOpenReasoning = st.idleStepFrom || silentFrom || (block.after ? block.from : "");
      } else if (isPendingLook(appState.look)) {
        cardOpenReasoning = "";
      } else {
        cardOpenReasoning = block.from || "";
      }
      if (card) {
        const checklist = st.progress.length > 0;
        card.classList.toggle("checklist-card", checklist);
        card.dataset.openReasoning = checklist ? "" : cardOpenReasoning;
        card.tabIndex = card.dataset.openReasoning ? 0 : -1;
      }
      area.classList.toggle("has-silent-steps", Boolean(st.rest && silentFrom));
      area.classList.toggle("pending", isPendingLook(appState.look));
      area.classList.toggle("static", restingCard && !cardOpenReasoning);
      area.classList.toggle("joined", Boolean(block.joined));
      this.avatar(st);
      st.waiting = Boolean(block.waiting) && !phases && !rest && !steps.length && !(block.errors && block.errors.length) && !block.stop;
      if (st.waiting) {
        if (!st.waitStart || st.waitFrom !== block.from) {
          st.waitFrom = block.from;
          st.waitTimedOut = false;
          const now = Date.now();
          const startedMs = block.start ? block.start * 1000 : 0;
          st.waitStart = startedMs > 0 && now >= startedMs && now - startedMs < (phaseLimit("ph:ttft")![0] as number) ? startedMs : now;
        }
      } else {
        st.waitStart = 0;
        st.waitFrom = "";
        st.waitTimedOut = false;
      }
      const entries = phases ? phaseEntries(phases, block.stop ? block.stopAt : Date.now()) : [];
      if (st.waiting) entries.push(waitPhaseEntry(st, Date.now()));
      for (const it of entries) st.seen.add(it.id);
      const copies = new Map();
      steps.forEach((it, k) => {
        if (it.kind === "tool") { entries.push(it); return; }
        for (const line of thoughtLines(it, !it.live || k < steps.length - 1)) {
          const n = (copies.get(line.text) || 0) + 1;
          copies.set(line.text, n);
          entries.push(Object.assign(line, { id: `t:${n}:${line.text}` }));
        }
      });
      const errs = block.errors || [];
      st.done = errs.length > 0;
      if (errs.length) {
        const lastErr = errs[errs.length - 1];
        entries.push({
          kind: "phase",
          id: "ph:error",
          icon: lastErr.conn ? "cloud_off" : "error",
          error: !lastErr.conn,
          quiet: Boolean(lastErr.conn),
          running: false,
          act: lastErr.conn ? connText() : lastErr.text || L("Run failed", "执行出错"),
          secs: errs.length > 1 ? `×${errs.length}` : "",
        });
        st.seen.add("ph:error");
      }
      if (block.stop) {
        st.done = true;
        const stopping = block.stop === "stopping";
        const failed = block.stop === "failed";
        entries.push({ kind: "phase", id: "ph:stop", icon: "stop_circle", running: stopping, error: failed,
          act: failed ? L("Could not stop", "没能停下来") : stopping ? L("Stopping", "正在停下来") : L("Stopped", "已停下"),
          secs: block.stopSecs != null ? phaseSpan(block.stopSecs * 1000) : "" });
        st.seen.add("ph:stop");
      }
      if (st.done) for (const it of entries) if (it.kind === "phase" && it.id !== "ph:stop") it.running = false;
      if (!entries.length && !rest) {
        entries.push({ kind: "phase", id: "ph:work", icon: "more_horiz", running: true, act: L("Working on your request", "开始处理你的请求"), secs: "" });
        st.seen.add("ph:work");
      }
      st.items = new Map(entries.map((it) => [it.id, it]));
      st.order = entries.map((it) => it.id);
      // Show all arrived entries immediately in the multi-line card so thinking and tools never lag.
      for (const it of entries) st.seen.add(it.id);
      st.primed = true;
      const motion = animate !== false && !reduceMotion.matches && !document.hidden;
      this.syncSummary(st, motion);
      this.render(st, motion);
      if (!fresh && !stickToBottom) holdFloor(performance.now());
      this.syncClock(st);
    },

    // Quietly plays unseen buffered notices (e.g. Codex retry backoff) when present.
    syncSummary(st, motion) {
      const sid = appState.sessionId || "";
      if (st.summarySession !== sid) {
        clearTimeout(st.summaryTimer);
        st.summaryTimer = 0;
        st.summaryPlaying = null;
        st.summaryQueue = [];
        st.summarySession = sid;
      }
      const list = activeSummaryEntries(st.block);
      if (!list.length || st.rest || st.restingCard || st.done) {
        clearTimeout(st.summaryTimer);
        st.summaryTimer = 0;
        st.summaryQueue = [];
        if (!st.block.summaryTurn.working || !st.block.summaryTurn.steps.length || st.done) st.summaryPlaying = null;
        return;
      }
      const played = readPlayedSeq(sid);
      const unseen = list.filter((e) => e.seq > played).slice(-8);
      const canPlay = !reduceMotion.matches && !document.hidden;
      if (st.summaryPlaying) {
        const curSeq = st.summaryPlaying.seq;
        const more = list.filter((e) => e.seq > curSeq);
        st.summaryQueue = more;
        if (!st.summaryTimer && more.length) this.scheduleNextSummary(st, canPlay);
        return;
      }
      if (!canPlay || unseen.length <= 1) {
        const latest = list[list.length - 1];
        st.summaryPlaying = latest;
        st.summaryQueue = [];
        writePlayedSeq(sid, latest.seq);
        return;
      }
      st.summaryPlaying = unseen[0];
      st.summaryQueue = unseen.slice(1);
      writePlayedSeq(sid, unseen[0].seq);
      this.scheduleNextSummary(st, canPlay);
    },

    scheduleNextSummary(st, motion) {
      clearTimeout(st.summaryTimer);
      st.summaryTimer = 0;
      if (!st.summaryQueue.length) return;
      const curText = (st.summaryPlaying && st.summaryPlaying.text) || "";
      const delay = Math.min(2500, Math.max(1500, 1150 + curText.length * 48));
      st.summaryTimer = setTimeout(() => {
        st.summaryTimer = 0;
        if (this.states.get(st.el) !== st || !st.el.isConnected || st.rest || st.restingCard || st.done) return;
        const next = st.summaryQueue.shift();
        if (!next) return;
        st.summaryPlaying = next;
        writePlayedSeq(appState.sessionId || "", next.seq);
        this.render(st, motion && !reduceMotion.matches && !document.hidden);
        if (st.summaryQueue.length) this.scheduleNextSummary(st, motion);
      }, delay);
    },

    avatar(st) {
      const look = appState.look;
      const pending = isPendingLook(look);
      const key = pending ? "pending" : (look && look.shape ? `${look.conversation || ""}/${look.shape}/${look.color}` : "");
      if (st.look === key) return;
      const wasPending = st.look === "pending";
      st.look = key;
      const slot = st.el.querySelector(".live-avatar");
      if (slot) {
        slot.classList.toggle("pending", pending);
        if (!pending && look?.shape) {
          slot.setAttribute("role", "button");
          slot.setAttribute("aria-label", "Agent menu");
          slot.tabIndex = 0;
        } else {
          slot.removeAttribute("role");
          slot.removeAttribute("aria-label");
          slot.removeAttribute("tabindex");
        }
        if (pending) {
          slot.innerHTML = `<span class="spinner" aria-hidden="true"></span>`;
        } else if (look && look.shape) {
          slot.innerHTML = window.Badge.svg(look, 32);
          if (wasPending && !reduceMotion.matches && !document.hidden) {
            const mark = slot.firstElementChild;
            if (mark) mark.classList.add("arrive");
          }
        } else {
          slot.innerHTML = "";
        }
      }
    },

    // Check live send-phase timeouts while working so the capsule switches to timeout text on time.
    tick(st) {
      if (!st.el.isConnected) { this.stopClock(st); this.tracked.delete(st); return; }
      if ((!st.phases && !st.waiting) || st.done || st.rest || st.restingCard || hostHidden || document.hidden) { this.stopClock(st); return; }
      const now = Date.now();
      const list = st.phases ? phaseEntries(st.phases, now) : st.waitStart ? [waitPhaseEntry(st, now)] : [];
      let anyRunning = false;
      let runningSecs = "";
      for (const it of list) {
        const shown = st.items.get(it.id);
        if ((it.error || it.quiet) && shown && !shown.error && !shown.quiet) { if (st.block) this.update(st.el, st.block); return; }
        if (it.running) {
          anyRunning = true;
          runningSecs = it.secs || "";
        }
      }
      const cap = st.el.querySelector(".live-capsule-body");
      if (cap && runningSecs) cap.dataset.elapsed = runningSecs;
      if (!anyRunning) {
        this.stopClock(st);
        this.tracked.delete(st);
      }
    },

    setCapsuleContent(slot, iconHtml, textHtml) {
      let icoEl = slot.querySelector(":scope > .live-capsule-ico");
      let textEl = slot.querySelector(":scope > .live-capsule-text");
      if (!icoEl || !textEl) {
        slot.replaceChildren();
        icoEl = document.createElement("span");
        icoEl.className = "live-capsule-ico";
        icoEl.setAttribute("aria-hidden", "true");
        textEl = document.createElement("span");
        textEl.className = "live-capsule-text";
        slot.append(icoEl, textEl);
      }
      if (iconHtml) {
        icoEl.hidden = false;
        if (icoEl.dataset.iconHtml !== iconHtml) {
          icoEl.innerHTML = iconHtml;
          icoEl.dataset.iconHtml = iconHtml;
        }
      } else {
        icoEl.hidden = true;
        if (icoEl.dataset.iconHtml) {
          icoEl.replaceChildren();
          icoEl.dataset.iconHtml = "";
        }
      }
      if (textEl.dataset.textHtml !== textHtml) {
        textEl.innerHTML = textHtml;
        textEl.dataset.textHtml = textHtml;
      }
    },

    renderCapsule(st, all, terminal) {
      const slot = st.el.querySelector(".live-capsule-body");
      if (!slot) return;
      let iconHtml = "";
      let text = "Working";
      let isErr = false;
      let isQuiet = false;
      let isRunning = true;
      let elapsed = "";
      if (terminal) {
        iconHtml = sym(terminal.icon || "error", 15);
        text = String(terminal.act || L("Run failed", "执行出错")) + (terminal.id === "ph:error" && terminal.secs ? ` ${terminal.secs}` : "");
        isErr = Boolean(terminal.error);
        isQuiet = Boolean(terminal.quiet);
        isRunning = terminal.id === "ph:stop" ? Boolean(terminal.running) : false;
        elapsed = terminal.secs || "";
      } else if (st.summaryPlaying) {
        iconHtml = sym("info", 15);
        text = String(st.summaryPlaying.text || "Working");
      } else {
        const rawSteps = st.rawSteps || [];
        const latest = rawSteps.length ? rawSteps[rawSteps.length - 1] : null;
        if (latest && latest.kind === "tool") {
          const t = latest.tool || {};
          const running = t.status === "running" && !stepWaits(latest);
          iconHtml = (subagentCall(latest) && cloneHtml(15)) || toolIconHtml(stepIcon(latest), 15);
          text = capsulePhrase(latest, running);
        } else if (latest && latest.kind === "thought") {
          iconHtml = sym("lightbulb", 15);
          text = capsulePhrase(latest, true);
        } else {
          const ph = all[all.length - 1];
          iconHtml = sym((ph && ph.icon) || "more_horiz", 15);
          text = (ph && (ph.act || ph.text)) || "Working";
          isErr = Boolean(ph && ph.error);
          isQuiet = Boolean(ph && ph.quiet);
          isRunning = Boolean(ph && !st.done && !ph.error && !ph.quiet && liveRunning(ph));
          elapsed = (ph && ph.secs) || "";
        }
      }
      slot.dataset.elapsed = elapsed;
      const key = `work|${isErr ? 1 : 0}|${isQuiet ? 1 : 0}|${isRunning ? 1 : 0}|${iconHtml}|${text}`;
      if (st.capsuleKey === key) return;
      st.capsuleKey = key;
      slot.classList.toggle("live-error", isErr);
      slot.classList.toggle("live-quiet", isQuiet);
      slot.classList.toggle("running", isRunning);
      this.setCapsuleContent(slot, iconHtml, agentTextHtml(text));
    },

    render(st, motion) {
      const all = st.order.filter((id) => st.seen.has(id)).map((id) => st.items.get(id));
      const terminal = all.slice().reverse().find((it) => it.id === "ph:error" || it.id === "ph:stop");
      const area = st.el.querySelector(".live-area");
      const shell = st.el.querySelector(".live-shell");
      const prevMode = area && area.classList.contains("working-capsule")
        ? "capsule"
        : "rest";
      const working = !st.rest && !st.restingCard;
      const showCapsule = working;
      const nextMode = showCapsule ? "capsule" : "rest";
      const shouldMorph = Boolean(motion && shell && shell.isConnected && !reduceMotion.matches && !document.hidden);
      const prevCapsuleKey = st.capsuleKey;
      const beforeRect = shouldMorph && (prevMode !== nextMode || nextMode === "capsule")
        ? shell.getBoundingClientRect()
        : null;
      const beforeStyle = beforeRect ? getComputedStyle(shell) : null;
      const beforeRadius = beforeStyle ? beforeStyle.borderRadius : "";
      const beforeVisual = prevMode === "capsule" && nextMode === "rest" && beforeStyle
        ? {
          backgroundColor: beforeStyle.backgroundColor,
          borderColor: beforeStyle.borderColor,
          boxShadow: beforeStyle.boxShadow,
        }
        : null;
      if (area) {
        area.classList.toggle("working-capsule", working);
      }
      const capsuleBody = st.el.querySelector(".live-capsule-body");
      if (capsuleBody) {
        capsuleBody.hidden = !showCapsule;
        if (!showCapsule && st.capsuleKey) {
          capsuleBody.replaceChildren();
          st.capsuleKey = "";
        }
      }

      const recent = all.filter((it) => it.kind === "tool" || it.kind === "thought-line");
      if (showCapsule) {
        this.renderCapsule(st, all, terminal);
      }

      if (shouldMorph) {
        if (prevMode === "rest" && nextMode === "capsule") {
          const headH = Math.max(32, Math.round((beforeRect && beforeRect.height) || 40));
          const originRect = { width: headH, height: headH };
          animateBoxFrom(shell, originRect, `${headH / 2}px`, { duration: 260 });
          if (capsuleBody) {
            // Use WAAPI opacity fade instead of toggling CSS `animation` class so `live-capsule-shimmer`
            // never gets overridden or restarted.
            const fade = capsuleBody.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 180, easing: "cubic-bezier(.2, .8, .2, 1)" });
            syncAnimStart(fade);
          }
        } else if (prevMode === "capsule" && nextMode === "rest" && beforeRect && beforeRect.width > 44) {
          const restH = Math.max(32, Math.round(shell.getBoundingClientRect().height || beforeRect.height || 40));
          animateBoxFrom(shell, beforeRect, beforeRadius, {
            duration: 240,
            toRect: { width: restH, height: restH },
            toRadius: `${restH / 2}px`,
            fromStyle: beforeVisual || undefined,
            toStyle: { backgroundColor: "transparent", borderColor: "transparent", boxShadow: "none" },
          });
        } else if (prevMode === "capsule" && nextMode === "capsule" && st.capsuleKey !== prevCapsuleKey &&
                   beforeRect && beforeRect.width > 0) {
          window.SwarmMotion?.cancelMorph(shell);
          const afterRect = shell.getBoundingClientRect();
          if (Math.abs(afterRect.width - beforeRect.width) >= 4 || Math.abs(afterRect.height - beforeRect.height) >= 4) {
            animateBoxFrom(shell, beforeRect, beforeRadius, { duration: 220 });
          }
          const capText = capsuleBody && capsuleBody.querySelector(".live-capsule-text");
          if (capText) {
            const fade = capText.animate([{ opacity: 0.35 }, { opacity: 1 }], { duration: 180, easing: "cubic-bezier(.2, .8, .2, 1)" });
            syncAnimStart(fade);
          }
        }
      }

      const cardRows = st.progress.length ? st.progress : st.rest && !st.block.after ? st.idleStepRows : recent.slice(-LIVE_ROWS).reverse();
      this.patchRows(st, cardRows, motion, !st.expanded);
      composer.setProgress(st.block.topRows, st.expanded, st.progress.length > 0);
    },

    sig(st, it) {
      if (it.kind === "progress") return JSON.stringify(it.step);
      if (it.kind === "phase") return `ph|${it.act}|${it.running ? "" : it.secs}`;
      const rowDone = Boolean(st.done || st.rest);
      return it.kind === "thought-line" ? `t|${it.text}` : `${rowDone ? 1 : 0}|${liveRowSig(it)}`;
    },

    fill(st, r, it) {
      r.dataset.sig = this.sig(st, it);
      if (it.kind === "progress") {
        r.className = `live-row progress-row ${["working", "completed", "cancelled"].includes(it.step.status) ? it.step.status : "pending"}`;
        r.innerHTML = progressRowHtml(it);
        return;
      }
      // Thinking rows inside the Steps card carry the lightbulb icon so all left icons align flush.
      r.className = "live-row";
      r.innerHTML = it.kind === "thought-line"
        ? `<span class="live-icon">${sym("lightbulb", 16)}</span><span class="live-thought-line">${esc(it.text)}</span>`
        : it.kind === "phase" ? phaseRowHtml(it) : liveRowHtml(it, Boolean(st.done || st.rest));
      r.classList.toggle("live-error", Boolean(it.error));
      r.classList.toggle("live-quiet", Boolean(it.quiet));
    },

    row(st, it) {
      const r = document.createElement("div");
      r.className = "live-row";
      r.dataset.id = it.id;
      st.rows.set(it.id, r);
      return r;
    },

    patchRows(st, shown, animate, collapsed) {
      const pane = st.el.querySelector(".live-pane");
      const area = st.el.querySelector(".live-area");
      const card = st.el.querySelector(".live-card");
      const keep = new Set(shown.map((it) => it.id));
      const opening = !collapsed && area.classList.contains("no-card");
      const motion = !opening && !st.progress.length && !pane.querySelector(".progress-row") && animate !== false && !reduceMotion.matches && !document.hidden;
      const hideCard = Boolean(collapsed);
      area.classList.toggle("collapsed", hideCard);
      card.inert = hideCard;
      card.style.setProperty("--shown-rows", Math.max(1, shown.length));
      const before = new Map();
      if (motion && !hideCard) for (const [id, r] of st.rows) before.set(id, r.getBoundingClientRect().top);
      const leaving: any[] = [];
      for (const [id, r] of st.rows) {
        if (keep.has(id)) continue;
        st.rows.delete(id);
        if (!motion || hideCard) { r.remove(); continue; }
        r.style.top = `${r.offsetTop}px`;
        r.classList.add("leaving");
        leaving.push(r);
      }
      const entering: any[] = [];
      shown.forEach((it, i) => {
        let r = st.rows.get(it.id);
        if (!r) { r = this.row(st, it); entering.push(r); }
        if (pane.children[i] !== r) pane.insertBefore(r, pane.children[i] || null);
        if (r.dataset.sig !== this.sig(st, it)) this.fill(st, r, it);
        const newest = i === 0 && !st.progress.length;
        r.classList.toggle("newest", newest);
      });
      area.classList.toggle("no-card", hideCard);
      if (st.progress.length) {
        pane.classList.remove("over");
        if (opening) card.scrollTop = 0;
        return;
      }
      const row = parseFloat(getComputedStyle(pane).getPropertyValue("--live-row")) || 26;
      const content = [...pane.children].reduce((h, r) => h + (r.classList.contains("leaving") ? 0 : (r.offsetHeight || row)), 0);
      const max = LIVE_ROWS * row;
      pane.classList.toggle("over", content > max + 1 || leaving.length > 0);
      if (!motion || hideCard) {
        if (!motion && !opening) {
          area.classList.add("still");
          void area.offsetHeight;
          area.classList.remove("still");
        }
        return;
      }
      const ease = { duration: 320, easing: "cubic-bezier(.2,.8,.2,1)" };
      const done = (r) => { r.remove(); pane.classList.toggle("over", [...pane.children].reduce((h, x) => h + x.offsetHeight, 0) > max + 1); };
      let shift = 0;
      const moves: any[] = [];
      for (const [id, r] of st.rows) {
        const from = before.get(id);
        if (from === undefined) continue;
        const dy = from - r.getBoundingClientRect().top;
        shift = Math.max(shift, -dy);
        if (Math.abs(dy) > 0.5) moves.push([r, dy]);
      }
      if (!shift) shift = entering.reduce((h, r) => h + r.offsetHeight, 0);
      for (const [r, dy] of moves) r.animate([{ transform: `translateY(${dy}px)` }, { transform: "none" }], ease);
      for (const r of leaving) {
        const a = r.animate([{ transform: "none", opacity: 1 }, { transform: `translateY(${shift}px)`, opacity: 0 }],
          Object.assign({ fill: "forwards" }, ease));
        a.onfinish = a.oncancel = () => done(r);
      }
      for (const r of entering) {
        r.animate([{ transform: `translateY(${-shift}px)`, opacity: 0 }, { transform: "none", opacity: 1 }], ease);
      }
    },
  };

  // The conversation's progress is its engine's latest checklist: one flat list of steps.
  function progressRows(progress) {
    return (progress?.groups || []).flatMap((g, gi) => (Array.isArray(g.steps) ? g.steps : [])
      .map(step => ({ kind: "progress", id: `p:${gi}:${step.id}`, step })));
  }

  // One mark for a step's state wherever steps are listed (a progress, update_steps' checklist):
  // every state fills the same 14px circle in a 16px box. Not started is a hollow circle, working a
  // ring filled as far as its figure goes or, with no figure, the system's spinner, done a filled
  // circle with a check, cancelled a circle with a bar.
  function statusGlyph(state, fraction) {
    const open = `<svg class="glyph ${state}" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">`;
    if (state === "completed") return `${open}<circle cx="8" cy="8" r="7" class="fill"/><path d="M4.9 8.2l2.1 2.1 4.1-4.5" fill="none" class="mark" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
    if (state === "failed") return `${open}<circle cx="8" cy="8" r="7" class="fill"/><path d="M8 4.6v4.2M8 11.3v.1" fill="none" class="mark" stroke-width="1.6" stroke-linecap="round"/></svg>`;
    if (state === "cancelled") return `${open}<circle cx="8" cy="8" r="6.25" fill="none" class="line" stroke-width="1.5"/><path d="M5.3 8h5.4" fill="none" class="line" stroke-width="1.5" stroke-linecap="round"/></svg>`;
    if (state === "working" && fraction !== null && fraction !== undefined) {
      const c = 2 * Math.PI * 5.9;
      return `${open}<circle cx="8" cy="8" r="5.9" fill="none" stroke-width="2.2" class="track"/>` +
        `<circle cx="8" cy="8" r="5.9" fill="none" stroke-width="2.2" stroke-linecap="round" class="arc" stroke-dasharray="${(c * Math.max(0.04, fraction)).toFixed(2)} ${c.toFixed(2)}" transform="rotate(-90 8 8)"/></svg>`;
    }
    if (state === "working") {
      return `<span class="glyph working" aria-hidden="true"><span class="spinner sm"></span></span>`;
    }
    return `${open}<circle cx="8" cy="8" r="6.25" fill="none" class="line" stroke-width="1.5"/></svg>`;
  }

  // A step's state mark and its title; an @id in the title is a link to that agent.
  function progressRowHtml({ step }) {
    const state = ["working", "completed", "cancelled"].includes(step.status) ? step.status : "pending";
    return `<span class="progress-marks">${statusGlyph(state, null)}</span><span class="progress-title">${agentTextHtml(step.title)}</span>`;
  }

  function liveRowSig(it) {
    const t = it.tool || {};
    return `${t.status}|${(t.act || []).join("/")}|${t.detail || ""}|${t.secs || ""}|${t.doing || ""}|${t.done || ""}`;
  }

  function metaClock(ts) {
    if (!ts) return "";
    const d = new Date(ts * 1000);
    const now = new Date();
    const hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
    if (d.toDateString() === now.toDateString()) return hm;
    const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    return `${months[d.getMonth()]} ${d.getDate()} ${hm}`;
  }


  // ---- Keyed Transcript Reconciliation --------------------------------------

  function ensureTranscriptShell() {
    if (transcriptEl && root.contains(transcriptEl)) return;
    rootSurface.unmount();
    blockNodes.clear();
    root.innerHTML = `<div class="transcript">` +
      `<div class="earlier-wrap" data-slot="earlier" hidden>` +
      `<button class="earlier-btn" type="button" data-load-older="1">Earlier messages</button>` +
      `<span class="earlier-wait waits" aria-hidden="true"><span class="spinner"></span></span></div>` +
      `<div class="transcript-blocks" data-slot="blocks" style="display:flex;flex-direction:column;gap:8px"></div>` +
      `<div data-slot="question" hidden></div>` +
      `</div>`;
    transcriptEl = root.querySelector<HTMLElement>(".transcript");
  }

  function renderChat(opts?) {
    const forceScrollBottom = Boolean(opts && opts.forceScrollBottom);
    const preservePrepend = Boolean(opts && opts.preservePrepend);
    const noAnimate = Boolean(opts && opts.noAnimate);
    const tailEntranceOnly = Boolean(opts && opts.tailEntranceOnly);

    if (appState.error && appState.itemsOrder.length === 0) {
      if (fromPlaceholder) {
        fromPlaceholder = false;
        arrive();
      }
      transcriptEl = null;
      blockNodes.clear();
      clearPendingTray();
      hideChatNav();
      syncTopFade();
      composer.syncHeight();
      rootSurface.render(<ChatPlaceholder mode="error" error={appState.error} symHtml={sym("sync", 28)} />);
      window.SwarmMotion?.swap(root);
      return;
    }

    if (appState.loading && appState.itemsOrder.length === 0) {
      transcriptEl = null;
      blockNodes.clear();
      clearPendingTray();
      hideChatNav();
      syncTopFade();
      composer.syncHeight();
      rootSurface.render(<ChatPlaceholder mode="loading" />);
      fromPlaceholder = true;
      return;
    }
    if (fromPlaceholder) {
      fromPlaceholder = false;
      queueMicrotask(() => { if (appState.screen === "chat") arrive(); });
    }

    const wasSticky = forceScrollBottom || stickToBottom;
    // The pinned block keeps its place through this render (see holdPin); blocks above the first one
    // on screen change without animating, since nobody sees them.
    if (!loopRaf) pinBlock();
    if (preservePrepend) unpinFirstBlock();
    if (!reduceMotion.matches) floorTotal = Math.max(floorTotal, contentHeight());
    const onScreen = firstVisibleBlock();
    inRenderChat = true;
    try {

    ensureTranscriptShell();
    // New blocks fade in only on incremental patches, never on a fresh transcript, older-page
    // prepend, same-session full snapshot resync, or while a chat switch is still hidden (`arriving`).
    const rawAnimate = blockNodes.size > 0 && !preservePrepend && !forceScrollBottom && !noAnimate && !root.classList.contains("arriving");

    const parts = partitionItems(appState.itemsOrder);
    const pendingItems = parts.pendingItems;
    const transcriptItems = holdOlder(parts.transcriptItems, preservePrepend, forceScrollBottom);
    if (renderPendingTray(pendingItems, rawAnimate && !tailEntranceOnly)) {
      composer.syncHeight();
    }

    syncEarlier();

    const blocksSlot = transcriptEl.querySelector("[data-slot='blocks']");
    syncStop();
    const blocks = buildBlocks(transcriptItems, appState.working, trackSend(appState.itemsOrder));
    const previous = lastBlocks;
    lastBlocks = blocks;
    composer.setCanContinue(latestTurnFailed(blocks));
    const nextTailKey = transcriptTailKey(blocks);
    if (rawAnimate && !stickToBottom && distanceFromBottom() > 80 && nextTailKey && nextTailKey !== lastTailKey) {
      belowUnread = true;
    }
    lastTailKey = nextTailKey;

    const keepIds = new Set();
    // A block whose id changes but whose content doesn't (a sent message once stored, live text
    // once saved) keeps its element instead of disappearing and coming back.
    const nextIds = new Set(blocks.map((b) => b.id));
    for (const [id, entry] of blockNodes.entries()) {
      if (entry.kept && nextIds.has(id)) {
        entry.kept = false;
        entry.el.classList.remove("kept");
      }
    }
    const orphans = new Map();
    // A board card or collapsed failure under a new id keeps its element when it shares an item:
    // the window moving on drops a block's first items.
    const sharedByItem = new Map();
    for (const [id, entry] of blockNodes.entries()) {
      if (nextIds.has(id) || entry.kept) continue;
      if (entry.key && !orphans.has(entry.key)) orphans.set(entry.key, id);
      const kind = id.startsWith("b:") ? "board" : entry.el.dataset.blockType === "failure" ? "failure" : "";
      if (kind) {
        for (const itemId of entry.itemIds || []) sharedByItem.set(`${kind}:${itemId}`, id);
      }
    }
    // Remap renamed ids before walking the DOM cursor so in-place reused nodes keep their exact
    // sibling position without calling insertBefore (which restarts WebKit CSS animations).
    for (let i = 0; i < blocks.length; i += 1) {
      const block = blocks[i];
      if (blockNodes.has(block.id)) continue;
      const key = blockKey(block);
      const orphanKey = key && orphans.has(key) ? key : null;
      let oldId = orphanKey ? orphans.get(orphanKey) : null;
      if (orphanKey) orphans.delete(orphanKey);
      if (!oldId && (block.type === "board" || block.type === "failure") && block.items && block.items.length) {
        for (const it of block.items) {
          const hit = sharedByItem.get(`${block.type}:${it.id}`);
          if (hit) { oldId = hit; break; }
        }
        if (oldId) {
          for (const [k, v] of sharedByItem) if (v === oldId) sharedByItem.delete(k);
        }
      }
      if (oldId && blockNodes.has(oldId)) {
        const entry = blockNodes.get(oldId);
        blockNodes.delete(oldId);
        blockNodes.set(block.id, entry);
        entry.el.dataset.blockId = block.id;
      }
    }
    const enteringGroups = new Set();
    for (let i = 0; i < blocks.length; i += 1) {
      const b = blocks[i];
      if (blockNodes.has(b.id) || b.type === "meta" || b.type === "live") continue;
      // All sibling blocks from one explicit send_message (ref-source, bubbles, outputs, card, quick-replies)
      // count as one logical entering turn so multi-bubble replies always animate sequentially.
      const groupKey = b.explicit && b.items && b.items[0] ? `exp:${b.items[0].id}` : b.id;
      enteringGroups.add(groupKey);
    }
    const enteringCount = enteringGroups.size;
    let leavingCount = 0;
    let substantiveLeaving = 0;
    for (const [id, entry] of blockNodes.entries()) {
      if (!nextIds.has(id) && !entry.kept && !(rawAnimate && keptAtTop(entry.el))) {
        leavingCount += 1;
        const bt = entry.el.dataset.blockType || "";
        if (bt !== "meta" && bt !== "live" && bt !== "source" && bt !== "quick-replies") {
          substantiveLeaving += 1;
        }
      }
    }
    // On a same-session snapshot refresh (`tailEntranceOnly`), only newly appended tail blocks at
    // the end of the transcript (up to 6 visible blocks) animate in sequentially; older blocks settle silently.
    const tailAnimatedIds = new Set();
    if (tailEntranceOnly && rawAnimate) {
      for (let i = blocks.length - 1; i >= 0 && tailAnimatedIds.size < 6; i -= 1) {
        const b = blocks[i];
        if (b.type === "meta" || b.type === "live") continue;
        if (blockNodes.has(b.id)) break;
        tailAnimatedIds.add(b.id);
      }
    }
    // Bulk snapshot/replay replacements must settle in place instead of fading the transcript out and in.
    const animate = tailEntranceOnly
      ? (rawAnimate && tailAnimatedIds.size > 0)
      : (rawAnimate && substantiveLeaving < 3 && enteringCount < 6);
    // On a same-session snapshot refresh (`tailEntranceOnly`), ONLY newly appended tail blocks animate
    // in; in-place updates, live-area diffs, top-eviction pinning, and block removals settle immediately.
    const patchAnimate = animate && !tailEntranceOnly;
    // Finishing a turn can retire many rows at once, including hidden meta
    // blocks. This is a single fold, even above the bulk replacement limit.
    const fold = new Set();
    // A refresh of this same chat can also deliver the finish. A fresh
    // transcript, older-page load or a row evicted by pagination cannot.
    if (!forceScrollBottom && !preservePrepend && !reduceMotion.matches && !document.hidden && leavingCount) {
      for (const b of previous) {
        if (b.type !== "agent" || nextIds.has(b.id) || !blockNodes.has(b.id)) continue;
        const saved = appState.itemsMap.get(b.id);
        if (saved?.kind === "commentary" || (!appState.working && b.item.live && !saved)) fold.add(b.id);
      }
      if (fold.size) {
        for (const b of previous) {
          if (b.type === "source" && !nextIds.has(b.id) && appState.itemsMap.has(b.id)) fold.add(b.id);
        }
      }
    }
    // Blocks on their way out stay where they are while the others are placed, so a dropped block
    // at the top is still at the top when it is time to decide whether it stays.
    const skipStale = (el) => {
      el = skipLeaving(el);
      while (el && !nextIds.has(el.dataset.blockId)) el = skipLeaving(el.nextElementSibling);
      return el;
    };
    let cursor = skipStale(blocksSlot.firstElementChild);
    const grown: any[] = [];
    const cardMorphs: any[] = [];
    const newUserTexts: any[] = [];
    let staggerIdx = 0;
    let maxEnterDelayMs = 0;
    let enteredUser = false;

    // The time of the latest message so far: what a time stamp measures the pause from. A turn's
    // meta block (its tool steps) is not a message.
    let lastTs = 0;
    let prevVisibleType = "";
    for (let i = 0; i < blocks.length; i += 1) {
      const block = blocks[i];
      const since = lastTs || null;
      const afterSource = prevVisibleType === "source" || prevVisibleType === "ref-source";
      if (block.type !== "meta" && block.type !== "live") {
        for (const it of block.items || []) if (it.ts > lastTs) lastTs = it.ts;
        prevVisibleType = block.type;
      }
      const ctx = { isLast: i === blocks.length - 1, since, afterSource };
      const sig = blockSignature(block, ctx);
      keepIds.add(block.id);

      const key = blockKey(block);
      let entry = blockNodes.get(block.id);
      const text = block.type === "agent" ? block.item.text || "" : null;
      const animateThisBlock = animate && (!tailEntranceOnly || tailAnimatedIds.has(block.id));
      if (!entry) {
        const el = document.createElement("div");
        el.dataset.blockId = block.id;
        entry = { el, sig, key };
        el.innerHTML = renderBlockHtml(block, ctx);
        entry.textLength = text === null ? 0 : text.length;
        const fromAnswer = block.type === "asked" && answered && answered.steps.has(block.id) ? takeAnswered() : 0;
        if (block.type === "user") enteredUser = true;
        if (fromAnswer && animateThisBlock) {
          grown.push([el, fromAnswer, 0]);
        } else if (animateThisBlock) {
          let delayMs = 0;
          if (!reduceMotion.matches && !document.hidden) {
            if (block.type === "user") {
              el.className = "user-in";
              setTimeout(() => el.classList.remove("user-in"), 360);
            } else if (block.type === "ref-source") {
              // Lead smoothly alongside the first bubble it introduces (no extra pause before bubble 0).
              delayMs = Math.min(425, staggerIdx * 85);
              el.className = "bubble-pop";
              if (delayMs > 0) el.style.animationDelay = `${delayMs}ms`;
              setTimeout(() => { el.classList.remove("bubble-pop"); el.style.animationDelay = ""; }, 360 + delayMs);
            } else if (block.type === "agent" || block.type === "card" || block.type === "outputs" || block.type === "quick-replies") {
              const seqIdx = staggerIdx;
              staggerIdx += 1;
              if (block.type === "quick-replies" && seqIdx === 0 && block.headId &&
                  lastStaggerTurn.headId === block.headId && performance.now() < lastStaggerTurn.nextStartAt) {
                delayMs = Math.min(425, Math.max(0, Math.round(lastStaggerTurn.nextStartAt - performance.now())));
              } else {
                delayMs = Math.min(425, seqIdx * 85);
              }
              if (block.explicit && block.headId && block.type !== "quick-replies") {
                const nextSlot = performance.now() + delayMs + 85;
                if (lastStaggerTurn.headId !== block.headId || nextSlot > lastStaggerTurn.nextStartAt) {
                  lastStaggerTurn = { headId: block.headId, nextStartAt: nextSlot };
                }
              }
              maxEnterDelayMs = Math.max(maxEnterDelayMs, delayMs);
              el.className = "bubble-pop";
              if (block.explicit) pacedBubbleIds.add(block.id);
              if (delayMs > 0) el.style.animationDelay = `${delayMs}ms`;
              setTimeout(() => { el.classList.remove("bubble-pop"); el.style.animationDelay = ""; }, 360 + delayMs);
            } else {
              el.className = "fade-in";
              setTimeout(() => el.classList.remove("fade-in"), 320);
            }
          }
          // Every newly sent user bubble and every arriving reply bubble unfolds smoothly from 0 height
          // so `scrollFrame` glides instead of teleporting.
          grown.push([el, 0, delayMs]);
        }
        blockNodes.set(block.id, entry);
      } else {
        if (entry.sig !== sig) {
          if (entry.el.classList.contains("user-in")) entry.el.classList.remove("user-in");
          if (patchAnimate && block.type === "card" && entry.el.isConnected) {
            const oldCard = entry.el.querySelector(".icard");
            const fromRect = oldCard ? oldCard.getBoundingClientRect() : null;
            const fromRadius = oldCard ? getComputedStyle(oldCard).borderRadius : "";
            preserveFloor(entry.el.offsetHeight);
            entry.el.innerHTML = renderBlockHtml(block, ctx);
            if (fromRect && fromRect.height > 0) cardMorphs.push([entry.el, fromRect, fromRadius]);
          } else if (patchAnimate && text === null && entry.el.isConnected) {
            const from = entry.el.offsetHeight;
            preserveFloor(from);
            entry.el.innerHTML = renderBlockHtml(block, ctx);
            grown.push([entry.el, from]);
          } else {
            if (entry.el.isConnected) preserveFloor(entry.el.offsetHeight);
            entry.el.innerHTML = renderBlockHtml(block, ctx);
          }
          entry.textLength = text === null ? 0 : text.length;
          entry.sig = sig;
          entry.key = key;
        }
      }

      entry.itemIds = (block.items || []).map((it) => it.id);
      entry.el.dataset.blockType = block.type;
      if (block.type === "agent" && block.explicit && (block.bubbleIdx || 0) > 0) {
        entry.el.dataset.clusterCont = "1";
      } else {
        delete entry.el.dataset.clusterCont;
      }
      entry.el.classList.toggle("meta-host", block.type === "meta");
      if (entry.el !== cursor) {
        blocksSlot.insertBefore(entry.el, cursor);
      } else {
        cursor = skipStale(cursor.nextElementSibling);
      }
      if (block.type === "live") liveArea.update(entry.el, block, patchAnimate);
      if (block.type === "user") watchUserClamp(entry.el, newUserTexts);
    }
    // Before anything measures the new blocks' heights (growHeight below), so a long message grows
    // in already folded.
    syncUserClamps(newUserTexts);

    const folding: any[] = [];

    for (const [id, entry] of blockNodes.entries()) {
      if (keepIds.has(id)) continue;
      // The app shows the last 80 items, so each new item drops the oldest. Taking that block out
      // shortened the page above the reader: on iOS the scroll view then sat past its end until the
      // page was pulled back, an instant jump on every new message. A dropped block at the top
      // stays where it is (it is still a real, older message) until older messages load or the
      // chat changes.
      if (!fold.has(id) && !preservePrepend && (entry.kept || (patchAnimate && keptAtTop(entry.el)))) {
        entry.kept = true;
        entry.el.classList.add("kept");
        continue;
      }
      blockNodes.delete(id);
      if (fold.has(id)) {
        folding.push(entry.el);
        continue;
      }
      if (id === "live") {
        // The work area gives way to the text taking its place (its room kept by the spacer), so
        // that text starts where the area was.
        liveArea.cleanup(entry.el);
        if (entry.el.parentNode === blocksSlot) blocksSlot.appendChild(entry.el);
      }
      leave(entry.el, patchAnimate && !preservePrepend && !entry.el.classList.contains("meta-host") && !anchorAbove(entry.el, onScreen));
    }
    if (folding.length) foldCommentary(folding);
    for (const [el, from, delayMs] of grown) growHeight(el, from, true, delayMs || 0);
    for (const [wrapEl, fromRect, fromRadius] of cardMorphs) {
      const nextCard = wrapEl.querySelector(".icard");
      if (nextCard) animateBoxFrom(nextCard, fromRect, fromRadius, { duration: 260, morphWidth: false });
    }
    hydrateRichContent(blocksSlot);
    syncCardCountdowns();

    // Question card
    const qSlot = transcriptEl.querySelector("[data-slot='question']");
    if (appState.question && !(answered && answered.done && answered.id === appState.question.id)) {
      const q = appState.question;
      const wasHidden = qSlot.hidden;
      window.SwarmMotion?.present(qSlot, true, "fade", { animate: false });
      if (qSlot.dataset.qid !== q.id || qSlot.dataset.answered) {
        delete qSlot.dataset.answered;
        qSlot.dataset.qid = q.id;
        qSlot.innerHTML = renderQuestionHtml(q);
        if (wasHidden && patchAnimate && !reduceMotion.matches && !document.hidden) {
          qSlot.classList.remove("bubble-pop");
          void qSlot.offsetWidth;
          qSlot.classList.add("bubble-pop");
          setTimeout(() => qSlot.classList.remove("bubble-pop"), 360);
          growHeight(qSlot, 0, false, 0);
        }
      }
    } else if (!appState.question && answered && !answered.done && qSlot.dataset.qid === answered.id) {
      if (!qSlot.dataset.answered) {
        qSlot.dataset.answered = "1";
        qSlot.innerHTML = answered.html;
      }
    } else {
      const wasShown = !qSlot.hidden;
      if (wasShown && qSlot.offsetHeight > 0) preserveFloor(qSlot.offsetHeight);
      delete qSlot.dataset.answered;
      delete qSlot.dataset.qid;
      if (wasShown) {
        window.SwarmMotion?.present(qSlot, false, "fade", { animate: patchAnimate });
      } else {
        qSlot.hidden = true;
      }
      qSlot.innerHTML = "";
    }

    let sendJump = false;
    if (enteredUser && performance.now() < sendFollowUntil) {
      stickToBottom = true;
      belowUnread = false;
      sendFollowUntil = 0;
      snapUntil = 0;
      if (!wasSticky || distanceFromBottom() > 24) sendJump = true;
    }
    if (enteredUser && animate) snapUntil = 0;
    if (wasSticky && !animate && !folding.length && !(preservePrepend && !forceScrollBottom)) {
      scrollToBottom(false);
    } else {
      // Older messages loaded above, a turn folding, a block leaving above: the pinned block stays put.
      stabilize();
      if (sendJump && !reduceMotion.matches) {
        const end = Math.max(0, contentHeight() - window.innerHeight);
        const gap = end - window.scrollY;
        if (gap > 2) {
          const jump = bottomJump = { start: performance.now(), end, gap, force: false };
          setTimeout(() => {
            if (bottomJump === jump) {
              jump.force = true;
              followNow(loopContent);
            }
          }, jumpMs + 16);
        }
      }
      followBottom(Math.max(320, 360 + maxEnterDelayMs));
    }
    fillOlder();
    syncBackBottom();
    syncTopFade();
    } finally {
      inRenderChat = false;
    }
  }

  // Earlier messages load by themselves: while the transcript is shorter than two
  // screens (folds and hidden events can make a page of items look like almost nothing), and when the
  // reader scrolls up to within a screen of its top. One request at a time, until the first item
  // changes; at most 12 in a row without the reader scrolling. A request that brings nothing in 8 s
  // stops them, and the slot at the top shows the Earlier messages button instead of the spinner
  // (which itself only shows after 1 s, DESIGN.md "Placeholders wait"). The slot keeps one height
  // whichever it shows, so nothing above the reader moves when it changes.
  function resetOlderFill(sessionId) {
    clearTimeout(olderTimeoutTimer);
    olderTimeoutTimer = 0;
    clearTimeout(olderRetryTimer);
    olderRetryTimer = 0;
    olderFill = { session: sessionId, waitingFor: undefined, since: 0, pages: 0, retries: 0, retryAfter: 0 };
  }
  function expireOlderWait(now) {
    if (olderFill.session !== appState.sessionId || olderFill.waitingFor === undefined) return false;
    if (now - olderFill.since < OLDER_TIMEOUT_MS) return false;
    clearTimeout(olderTimeoutTimer);
    olderTimeoutTimer = 0;
    olderFill.waitingFor = undefined;
    olderFill.retries += 1;
    if (olderFill.retries <= OLDER_MAX_RETRIES) {
      const sid = olderFill.session;
      const delay = olderFill.retries * OLDER_RETRY_BASE_MS;
      olderFill.retryAfter = now + delay;
      clearTimeout(olderRetryTimer);
      olderRetryTimer = setTimeout(() => {
        olderRetryTimer = 0;
        if (olderFill.session === sid) olderFill.retryAfter = 0;
        fillOlder();
      }, delay);
    } else {
      olderFill.retryAfter = Infinity;
    }
    return true;
  }
  function fillingOlder() {
    return olderFill.session === appState.sessionId && olderFill.waitingFor !== undefined && Date.now() - olderFill.since < OLDER_TIMEOUT_MS;
  }
  function olderNearTop() {
    return !stickToBottom && window.scrollY <= Math.max(600, window.innerHeight);
  }
  function requestOlder() {
    clearTimeout(olderRetryTimer);
    olderRetryTimer = 0;
    olderFill.session = appState.sessionId;
    olderFill.waitingFor = appState.itemsOrder[0] ? appState.itemsOrder[0].id : null;
    olderFill.since = Date.now();
    olderFill.retryAfter = 0;
    olderFill.pages += 1;
    postToSwift({ action: "loadOlder", sessionId: appState.sessionId });
    clearTimeout(olderTimeoutTimer);
    olderTimeoutTimer = setTimeout(() => {
      olderTimeoutTimer = 0;
      expireOlderWait(Date.now());
      syncEarlier();
    }, OLDER_TIMEOUT_MS + 50);
    syncEarlier();
  }
  function fillOlder() {
    if (appState.screen !== "chat" || !transcriptEl) return;
    if (olderFill.session !== appState.sessionId) resetOlderFill(appState.sessionId);
    const first = appState.itemsOrder[0] ? appState.itemsOrder[0].id : null;
    if (olderFill.waitingFor !== undefined && olderFill.waitingFor !== first) {
      clearTimeout(olderTimeoutTimer);
      olderTimeoutTimer = 0;
      clearTimeout(olderRetryTimer);
      olderRetryTimer = 0;
      olderFill.waitingFor = undefined;
      olderFill.retries = 0;
      olderFill.retryAfter = 0;
    }
    const now = Date.now();
    if (olderFill.waitingFor !== undefined && now - olderFill.since >= OLDER_TIMEOUT_MS) {
      expireOlderWait(now);
    }
    const short = document.documentElement.scrollHeight < window.innerHeight * 2;
    if (appState.hasOlder && !olderHold && olderFill.waitingFor === undefined && olderFill.pages < 12 &&
        olderFill.retries <= OLDER_MAX_RETRIES && now >= olderFill.retryAfter &&
        (short || olderNearTop())) {
      requestOlder();
    }
    syncEarlier();
  }
  function syncEarlier() {
    const slot = transcriptEl && transcriptEl.querySelector("[data-slot='earlier']");
    if (!slot) return;
    slot.hidden = !appState.hasOlder;
    const state = fillingOlder() || olderHold ? "load" : "button";
    if (slot.dataset.state !== state) slot.dataset.state = state;
  }
  // Older items never go in above the reader while the page still moves under the finger or its
  // momentum: nothing may write the scroll position then (see "Scroll position"), so the block on
  // screen could not be kept in place and would jump down by everything added. They wait, off
  // screen, until the page has settled, and then go in with the pinned block held in the same frame.
  function holdOlder(items, prepend, fresh) {
    if (fresh) olderHold = null;
    else if (!olderHold && prepend && renderedFirst && settling(performance.now())) olderHold = renderedFirst;
    if (olderHold) {
      const at = items.findIndex((it) => it.id === olderHold);
      if (at > 0) {
        items = items.slice(at);
        if (!olderHoldTimer) olderHoldTimer = setTimeout(releaseOlder, 80);
      } else {
        olderHold = null;
      }
    }
    renderedFirst = items[0] ? items[0].id : null;
    return items;
  }
  function releaseOlder() {
    olderHoldTimer = 0;
    if (!olderHold) return;
    if (appState.screen !== "chat") { olderHold = null; return; }
    if (settling(performance.now())) { olderHoldTimer = setTimeout(releaseOlder, 80); return; }
    olderHold = null;
    renderChat({ preservePrepend: true, noAnimate: true });
  }

  // What a block shows, for recognizing the same message under a new id.
  function blockKey(block) {
    // A turn's time line is named by the message that opened the turn; when that message drops out
    // of the window the line keeps its element under the turn's own first item.
    if (block.type === "meta") return `m:${block.from}`;
    const it = block.item;
    if (!it) return null;
    // Whitespace and media URLs differ between a live copy and the saved one; the words don't.
    if (block.type === "user") return `u:${squash(it.text)}|${(it.media || []).length}`;
    if (block.type === "agent") return `a:${squash(it.text)}`;
    if (block.type === "ref-source") return `rs:${block.headId || ""}|${(block.refs || []).join(",")}`;
    if (block.type === "card") return block.msgId ? `card:${block.msgId}` : null;
    if (block.type === "outputs") return `out:${block.headId || ""}|${(block.outputs || []).map((o) => o.ref).join(",")}`;
    if (block.type === "quick-replies") return `qr:${block.key || ""}|${(block.replies || []).join("\x01")}`;
    if (block.type === "inbox") return `i:${it.sender || ""}|${it.text || ""}`;
    if (block.type === "event") return `ev:${block.event || ""}|${squash(block.text || it.text)}`;
    if (block.type === "failure") return `f:${squash(it.text)}`;
    return null;
  }

  // Older messages were loaded above only when the old first item is still there, now further down.
  // The app shows the last 80 items, so each new item at the bottom also drops the first one: that
  // window moving forward is an ordinary update, not a prepend (which renders without animation and
  // scrolls by the height added above).
  function olderAbove(prevFirst, nextFirst) {
    return Boolean(prevFirst && nextFirst && prevFirst !== nextFirst && appState.itemsMap.has(prevFirst));
  }

  function skipLeaving(el) {
    while (el && (el.classList.contains("leaving") || el.classList.contains("kept"))) el = el.nextElementSibling;
    return el;
  }

  // A dropped block can stay only above the screen with nothing but other kept blocks above it.
  function keptAtTop(el) {
    if (!el.isConnected || el.getBoundingClientRect().bottom > 0) return false;
    for (let p = el.previousElementSibling; p; p = p.previousElementSibling) {
      if (!p.classList.contains("kept")) return false;
    }
    return true;
  }

  function visiblePinAnchors(fromBottom) {
    if (!transcriptEl) return [];
    const slot = transcriptEl.querySelector("[data-slot='blocks']");
    if (!slot) return [];
    const out: any[] = [];
    if (fromBottom) {
      for (let el = slot.lastElementChild; el && out.length < 6; el = el.previousElementSibling) {
        // A turn's meta block, turn-source line and the agent's card are not what is being read:
        // the text above them is (and an orphan source line collapses when a silent turn ends).
        if (el.classList.contains("leaving") || el.classList.contains("kept") || el.classList.contains("meta-host") ||
            el.dataset.blockId === "live" || el.dataset.blockType === "source") continue;
        if (el.getBoundingClientRect().top < window.innerHeight) out.push(el);
      }
    } else {
      for (const el of slot.children) {
        if (out.length >= 6) break;
        if (el.classList.contains("leaving") || el.classList.contains("kept") || el.classList.contains("meta-host")) continue;
        if (el.getBoundingClientRect().bottom > 0) out.push(el);
      }
    }
    return out;
  }

  // Older items going in above take the date line (and the time over the user's bubble) from the old
  // first block, so its top moves by that much against everything under it: kept in place it threw
  // the text being read 39 px up (measured, iPhone width). The block under it is kept instead.
  function unpinFirstBlock() {
    if (!pin || pin.anchors.length < 2) return;
    const slot = transcriptEl && transcriptEl.querySelector("[data-slot='blocks']");
    let top = slot && slot.firstElementChild;
    while (top && (top.classList.contains("leaving") || top.classList.contains("kept") || top.classList.contains("meta-host"))) top = top.nextElementSibling;
    if (top && pin.anchors[0].el === top) pin.anchors.shift();
  }

  function firstVisibleBlock() {
    return visiblePinAnchors(false)[0] || null;
  }

  // True when el sits above the anchor block, where an animated collapse would move what is read.
  function anchorAbove(el, anchor) {
    return Boolean(anchor && (el.compareDocumentPosition(anchor) & Node.DOCUMENT_POSITION_FOLLOWING));
  }

  // Keep the rows in flow. The scroll loop pins the answer (or the first
  // visible history row) as the height and inter-row gaps shrink together.
  function foldCommentary(rows) {
    // Include the first gap even on a silent wake above the resting avatar.
    const gap = parseFloat(getComputedStyle(rows[0].parentNode).rowGap) || 0;
    const sizes = rows.map((el) => [el, el.getBoundingClientRect().height, el.nextElementSibling ? gap : 0]);
    const joins: any[] = [];
    for (const [el, height, after] of sizes) {
      el.inert = true;
      el.classList.remove("fade-in");
      for (const a of el.getAnimations()) a.cancel();
      el.style.setProperty("--fold-height", `${height}px`);
      el.style.setProperty("--fold-gap", `${-after}px`);
      el.classList.add("leaving", "folding");
    }
    const answer = stickToBottom && visiblePinAnchors(true)[0];
    const fixed = answer && answer.dataset.blockType === "agent" && { el: answer, top: answer.getBoundingClientRect().top };
    foldAnchor = fixed;
    // When the fold brings a Steer next to the previous user bubble,
    // close their extra spacing now, not in a jump on the last frame.
    for (const el of rows) {
      const prev = el.previousElementSibling;
      if (prev?.dataset.blockType !== "user") continue;
      const next = skipLeaving(el);
      if (next?.querySelector(":scope > .block-user:not(.with-time)")) {
        prev.classList.add("joins-next");
        next.classList.add("joins-prev");
        joins.push(prev, next);
      }
    }
    Promise.allSettled(rows.flatMap((el) => el.getAnimations().map((a) => a.finished))).then(() => {
      if (foldAnchor === fixed) foldAnchor = null;
      if (!rows[0].isConnected) return;
      for (const el of rows) el.remove();
      for (const el of joins) el.classList.remove("joins-next", "joins-prev");
      stabilize();
    });
    followBottom(300);
  }

  // A removed block fades out and folds its height away, so nothing below it jumps.
  function leave(el, animated) {
    if (!animated || !el.isConnected || reduceMotion.matches) {
      if (el.isConnected) preserveFloor(el.offsetHeight + gapAbove(el));
      el.remove();
      return;
    }
    // At the bottom of a scrolled chat, shrinking an in-flow block via CSS height transition dips
    // scrollHeight between JS ticks and WebKit clamps scrollY. Hand its room to the spacer first
    // and fade it out of flow so scrollHeight never shrinks by a pixel.
    if (stickToBottom && appState.screen === "chat") {
      crossfadeOut(el);
      return;
    }
    el.inert = true;
    el.classList.remove("fade-in", "user-in", "bubble-pop");
    el.classList.add("leaving");
    el.style.height = `${el.offsetHeight}px`;
    el.getBoundingClientRect();
    // All of it goes, padding and the gap above it too: what was left snapped away on removal.
    el.style.height = "0px";
    el.style.paddingTop = el.style.paddingBottom = "0px";
    el.style.borderTopWidth = el.style.borderBottomWidth = "0px";
    el.style.marginTop = `${-gapAbove(el)}px`;
    el.style.opacity = "0";
    setTimeout(() => {
      if (el.isConnected) preserveFloor(el.offsetHeight + gapAbove(el));
      el.remove();
      if (appState.screen === "chat") stabilize();
    }, 260);
    followBottom(300);
  }

  // The work area giving way to the turn's text: it leaves the flow and fades out in place, laid
  // over the text that starts where it was, so nothing folds or moves; the text fades in under it.
  function crossfadeOut(el) {
    // Its room goes to the spacer first, so the page is never shorter for a layout (WebKit would
    // pull the scroll position back to the shorter page's end).
    const top = el.offsetTop; // where it is, and where the text (after it) moves up to
    floorTotal = Math.max(floorTotal, contentHeight());
    if (stickToBottom && appState.screen === "chat") setFloor(floorHeight() + el.offsetHeight + gapAbove(el));
    el.inert = true;
    el.classList.remove("fade-in", "user-in", "bubble-pop");
    el.classList.add("leaving");
    el.style.position = "absolute";
    el.style.left = "0";
    el.style.right = "0";
    el.style.top = `${top}px`;
    el.style.zIndex = "1";
    holdFloor(performance.now());
    const a = el.animate([{ opacity: 1, transform: "none" }, { opacity: 0, transform: "translateY(-6px)" }],
      { duration: 240, easing: "cubic-bezier(.4, 0, .2, 1)", fill: "forwards" });
    const done = () => { if (el.isConnected) el.remove(); };
    a.onfinish = a.oncancel = done;
    setTimeout(done, 300);
    followBottom(300);
  }

  // Active WAAPI height/morph animations driving per-frame growth (followed smoothly by `scrollFrame`).
  let activeHeightAnims = 0;
  let lastStaggerTurn = { headId: "", nextStartAt: 0 };
  function syncAnimStart(anim) {
    window.SwarmMotion?.syncStart(anim);
  }
  function trackHeightAnim(anim, maxMs) {
    if (!anim) return;
    activeHeightAnims += 1;
    let ended = false;
    const finish = () => {
      if (ended) return;
      ended = true;
      activeHeightAnims = Math.max(0, activeHeightAnims - 1);
    };
    anim.addEventListener("finish", finish, { once: true });
    anim.addEventListener("cancel", finish, { once: true });
    setTimeout(finish, (maxMs || 320) + 120);
  }

  // Unified Web box morph primitive: delegates WAAPI interpolation to SwarmMotion while keeping
  // transcript floor-spacer and bottom-follow coordination in sync.
  function animateBoxFrom(el, beforeRect, beforeRadius, opts: any = {}) {
    if (!window.SwarmMotion) return null;
    return window.SwarmMotion.morphFrom(el, beforeRect, beforeRadius, Object.assign({}, opts, {
      onBeforeAnimate(fromR, toR) {
        if (toR.height < fromR.height - 1) preserveFloor(fromR.height - toR.height);
        if (opts.onBeforeAnimate) opts.onBeforeAnimate(fromR, toR);
      },
      onTrack(anim, dur) {
        trackHeightAnim(anim, dur);
        followBottom(dur + 80);
        if (opts.onTrack) opts.onTrack(anim, dur);
      },
    }));
  }

  function morphBox(el, mutate, opts: any = {}) {
    if (!el || !el.isConnected || reduceMotion.matches || document.hidden || !window.SwarmMotion) {
      mutate();
      return null;
    }
    window.SwarmMotion.cancelMorph(el);
    const beforeRect = el.getBoundingClientRect();
    const beforeRadius = getComputedStyle(el).borderRadius;
    mutate();
    return animateBoxFrom(el, beforeRect, beforeRadius, opts);
  }

  // A block that appears or changes size grows from its old height (0 when new) to the new one,
  // so content never jumps by a whole block. Its gap above grows with it.
  function gapAbove(el) {
    return el.previousElementSibling && el.parentNode ? parseFloat(getComputedStyle(el.parentNode).rowGap) || 0 : 0;
  }
  function growHeight(el, from, inGap, delayMs = 0) {
    if (reduceMotion.matches || document.hidden || !el.isConnected) return;
    const to = el.offsetHeight;
    if (Math.abs(to - from) < 2) return;
    let frames: Keyframe[] = [{ height: `${from}px` }, { height: `${to}px` }];
    if (from === 0) {
      // From nothing at all: no padding, and the gap above it closed.
      const cs = getComputedStyle(el);
      const gap = inGap ? gapAbove(el) : 0;
      frames = [
        { height: "0px", paddingTop: "0px", paddingBottom: "0px", marginTop: `${-gap}px` },
        { height: `${to}px`, paddingTop: cs.paddingTop, paddingBottom: cs.paddingBottom, marginTop: cs.marginTop },
      ];
    }
    for (const frame of frames as any[]) frame.overflow = "hidden";
    const duration = !inGap ? TEXT_FADE_MS : from === 0 ? 280 : 240;
    const opts: any = {
      duration,
      easing: from === 0 ? "cubic-bezier(.22, 1, .36, 1)" : "cubic-bezier(.2, .8, .2, 1)",
    };
    if (delayMs > 0) {
      opts.delay = delayMs;
      opts.fill = "backwards";
    }
    const a = el.animate(frames, opts);
    syncAnimStart(a);
    trackHeightAnim(a, duration + delayMs);
    followBottom(duration + 80 + delayMs);
    return a;
  }

  // Duration for eased block height changes (token-by-token streaming text is retired).
  const TEXT_FADE_MS = 220;

  function scheduleChatRender(opts?) {
    if (opts && (opts.forceScrollBottom || opts.preservePrepend)) {
      cancelAnimationFrame(pendingRenderRaf);
      pendingRenderRaf = 0;
      renderChat(opts);
      return;
    }
    if (pendingRenderRaf) return;
    pendingRenderRaf = requestAnimationFrame(() => {
      pendingRenderRaf = 0;
      if (appState.screen === "chat") renderChat();
    });
  }

  // ---- Home View (React 19, ./HomeView.tsx) ---------------------------------

  function renderHome() {
    syncTopFade();
    pushComposerState();
    const fresh = !root.querySelector(".home-view");
    if (fresh) {
      transcriptEl = null;
      blockNodes.clear();
      clearPendingTray();
      composer.syncHeight();
    }
    rootSurface.render(
      <HomeView
        active={appState.home.active || []}
        error={appState.home.error || ""}
        renderStateGlyph={renderStateGlyph}
        agentTextHtml={agentTextHtml}
      />,
    );
    if (fresh) window.scrollTo(0, 0);
  }

  // ---- Standalone Artifact Preview Host (React 19, ./ArtifactHost.tsx) ------

  let artifactFetchToken = 0;

  function enterArtifactChrome() {
    document.documentElement.dataset.mode = "artifact";
    hideChatNav();
    if (dock) dock.hidden = true;
    if (composerMask) composerMask.hidden = true;
    if (pendingTray) pendingTray.hidden = true;
    hideSelectionPill();
    hideContextMenu();
    syncNativeSelectionState(false);
    clearLastSelection();
  }

  function renderArtifact(msg) {
    enterArtifactChrome();
    appState.screen = "artifact";
    syncTopFade();
    transcriptEl = null;
    blockNodes.clear();
    clearPendingTray();

    if (msg.sessionId) {
      appState.sessionId = msg.sessionId;
      window.SwarmMarkdown.sessionId = msg.sessionId;
    }
    if (msg.theme) applyTheme(msg.theme);

    const relPath = String(msg.relPath || msg.name || "");
    const name = String(msg.name || relPath.split("/").pop() || "Artifact");
    const kind = msg.kind || inferArtifactKind(relPath || name);
    const url = resolveMediaUrl(msg.url || (appState.sessionId && relPath ? window.SwarmMarkdown.brainMediaUrl(appState.sessionId, relPath) : ""));
    const hasInlineContent = typeof msg.content === "string";
    let contentSig = "";
    if (hasInlineContent) {
      let h = 2166136261 >>> 0;
      for (let i = 0; i < msg.content.length; i += 1) {
        h ^= msg.content.charCodeAt(i);
        h = Math.imul(h, 16777619) >>> 0;
      }
      contentSig = `${msg.content.length}:${h}`;
    }
    const key = `${appState.sessionId || ""}|${relPath}|${kind}|${msg.updatedAt || ""}|${contentSig}|${url}`;
    if (appState.artifactKey === key && root.childElementCount > 0) return;
    appState.artifactKey = key;
    appState.artifact = { sessionId: appState.sessionId, relPath, name, kind, url, updatedAt: msg.updatedAt || "" };

    const token = ++artifactFetchToken;
    if (window.SwarmFileView) window.SwarmFileView.clear();
    root.classList.toggle("artifact-kind-html", kind === "html");

    const mountArtifact = (payload: Parameters<typeof ArtifactView>[0]["payload"]) => {
      rootSurface.render(
        <ArtifactView payload={payload} registerEmbed={registerEmbed} hydrateRichContent={hydrateRichContent} />,
      );
    };

    if (kind === "image") {
      mountArtifact({ kind: "image", url, name });
      window.scrollTo(0, 0);
      return;
    }

    const paintLoaded = (text: string, arrive: boolean) => {
      if (token !== artifactFetchToken || appState.screen !== "artifact") return;
      if (kind === "html") {
        mountArtifact({
          kind: "html", name, url, html: text,
          theme: effectiveTheme(), platform: appState.platform,
          insetTop: appState.insetTop, insetBottom: appState.insetBottom, arrive,
        });
        return;
      }
      if (kind === "markdown") {
        mountArtifact({ kind: "markdown", html: window.SwarmMarkdown.render(text), arrive });
        window.scrollTo(0, 0);
        return;
      }
      if (window.SwarmFileView) {
        rootSurface.unmount();
        window.SwarmFileView.set({ path: relPath || name, name, text, size: text.length });
        return;
      }
      mountArtifact(buildCodeArtifactPayload(relPath, name, text, arrive));
      window.scrollTo(0, 0);
    };

    if (hasInlineContent) {
      paintLoaded(msg.content, false);
      return;
    }
    if (!url) {
      mountArtifact({ kind: "empty" });
      return;
    }

    mountArtifact({ kind: "loading" });
    const versionedUrl = msg.updatedAt && /^swarm:\/\/api\//i.test(url) && !url.includes("?")
      ? `${url}?v=${encodeURIComponent(String(msg.updatedAt))}`
      : url;
    fetch(sameOriginFetchUrl(versionedUrl))
      .then((r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.text();
      })
      .then((text) => paintLoaded(text, true))
      .catch((err) => {
        if (token !== artifactFetchToken || appState.screen !== "artifact") return;
        root.classList.remove("artifact-kind-html");
        mountArtifact({
          kind: "error",
          message: err && err.message ? err.message : "Failed to load",
          symHtml: sym("error", 24),
        });
      });
  }

  // ---- Event Delegation on Transcript & Home --------------------------------

  // Strip one-shot entrance classes once finished so WebKit never replays them on later layout/DOM updates.
  root.addEventListener("animationend", (e) => {
    if (e.animationName === "swarm-fade-in" && (e.target as HTMLElement) && (e.target as HTMLElement).classList && (e.target as HTMLElement).classList.contains("fade-in")) {
      (e.target as HTMLElement).classList.remove("fade-in");
    } else if (e.animationName === "user-bubble-in" && (e.target as HTMLElement) && (e.target as HTMLElement).closest) {
      const host = (e.target as HTMLElement).closest<HTMLElement>(".user-in");
      if (host) host.classList.remove("user-in");
    }
  });
  if (pendingTray) {
    pendingTray.addEventListener("animationend", (e) => {
      if (e.animationName === "pending-in" && (e.target as HTMLElement) && (e.target as HTMLElement).classList && (e.target as HTMLElement).classList.contains("pending-in")) {
        (e.target as HTMLElement).classList.remove("pending-in");
      }
    });
  }

  root.addEventListener("keydown", (e) => {
    if ((e.key === "Enter" || e.key === " ") && (e.target as HTMLElement) && (e.target as HTMLElement).closest) {
      const toggle = (e.target as HTMLElement).closest<HTMLElement>(".user-quote-toggle");
      if (toggle) {
        e.preventDefault();
        toggle.click();
      }
    }
  });

  // Keep an open checklist through Steer, including keyboard submission.
  document.addEventListener("pointerdown", (e) => {
    if (!(e.target as HTMLElement).closest<HTMLElement>(".live-card, .live-head")) liveArea.dismissCard();
  }, true);

  root.addEventListener("click", (e) => {
    // Copy code block
    const copyBtn = (e.target as HTMLElement).closest<HTMLElement>("[data-copy-code]");
    if (copyBtn) {
      const codeEl = copyBtn.closest<HTMLElement>(".md-code") && copyBtn.closest<HTMLElement>(".md-code")!.querySelector<HTMLElement>("pre code");
      const text = codeEl ? codeEl.textContent || "" : "";
      // The app writes plain text to the pasteboard itself; WebKit's own write would land after
      // it and replace it with an item other apps cannot read.
      postToSwift({ action: "copyText", text });
      if (!nativeHandler && navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).catch(() => {});
      if (copyBtn.classList.contains("copied")) return;
      copyBtn.classList.add("copied");
      const label = copyBtn.querySelector<HTMLElement>("span:last-child");
      const icon = copyBtn.querySelector<HTMLElement>(".sym");
      const glyph = icon && icon !== label ? icon.textContent : null;
      if (label && label.textContent === "Copy") label.textContent = "Copied";
      if (glyph) icon!.textContent = "check";
      setTimeout(() => {
        copyBtn.classList.remove("copied");
        if (label && label.textContent === "Copied") label.textContent = "Copy";
        if (glyph) icon!.textContent = glyph;
      }, 1400);
      return;
    }

    // Artifact card, brain artifact link, or <agent-embed> expand button
    const artifactEl = (e.target as HTMLElement).closest<HTMLElement>("[data-open-artifact-path]");
    if (artifactEl) {
      e.preventDefault();
      const relPath = artifactEl.dataset.openArtifactPath || "";
      const sessionId = artifactEl.dataset.openArtifactConv || appState.sessionId || "";
      const url = artifactEl.dataset.openArtifactUrl || "";
      if (relPath) {
        const msg: any = { action: "openArtifact", sessionId, relPath };
        if (url) msg.url = url;
        postToSwift(msg);
      }
      return;
    }

    // Swarm sidecar / Overview jump link (sidecar://swarm/..., or Progress card "Show all progress" row)
    const swarmEl = (e.target as HTMLElement).closest<HTMLElement>("[data-open-swarm-target]");
    if (swarmEl) {
      e.preventDefault();
      e.stopPropagation();
      const msg: any = { action: "openSwarmPane", target: swarmEl.dataset.openSwarmTarget || "board" };
      if (swarmEl.dataset.openSwarmSeq) msg.seq = Number(swarmEl.dataset.openSwarmSeq);
      if (swarmEl.dataset.openSwarmChannel) msg.channel = swarmEl.dataset.openSwarmChannel;
      if (swarmEl.dataset.openSwarmFocus) msg.focus = swarmEl.dataset.openSwarmFocus;
      postToSwift(msg);
      return;
    }

    // Hover quick actions on Mac agent bubbles (Copy / Reply / More)
    const hoverBtn = (e.target as HTMLElement).closest<HTMLElement>("[data-hover-action]");
    if (hoverBtn) {
      e.preventDefault();
      e.stopPropagation();
      const slot = hoverBtn.closest<HTMLElement>('[data-block-type="agent"]');
      const body = slot && slot.querySelector<HTMLElement>(".agent-body");
      const act = hoverBtn.dataset.hoverAction;
      if (body) {
        const text = extractMessageText(body);
        const turn = turnOfMessage(body);
        if (act === "copy") {
          const toCopy = (turn && turn.md) ? turn.md : text;
          if (toCopy) {
            postToSwift({ action: "copyText", text: toCopy });
            if (navigator.clipboard && navigator.clipboard.writeText) {
              navigator.clipboard.writeText(toCopy).catch(() => {});
            }
            hoverBtn.classList.add("copied");
            hoverBtn.innerHTML = HOVER_CHECK_SVG;
            setTimeout(() => {
              hoverBtn.classList.remove("copied");
              hoverBtn.innerHTML = HOVER_COPY_SVG;
            }, 1200);
          }
        } else if (act === "reply") {
          if (text) applyQuoteReply(text);
        } else if (act === "more") {
          const r = hoverBtn.getBoundingClientRect();
          showContextMenu(r.left, r.bottom + 4, text, "", turn);
        }
      }
      return;
    }

    // Inline attached_outputs image lightbox preview
    const attImgBtn = (e.target as HTMLElement).closest<HTMLElement>(".att-media-tile[data-att-media-idx]");
    if (attImgBtn) {
      e.preventDefault();
      const group = attImgBtn.closest<HTMLElement>("[data-att-media-urls]");
      let urls: any[] = [];
      try { urls = JSON.parse(group?.dataset.attMediaUrls || "[]"); } catch (_) {}
      const idx = Number(attImgBtn.dataset.attMediaIdx) || 0;
      if (urls.length) postToSwift({ action: "previewImage", urls, index: idx });
      return;
    }

    // Code file reference link (file:///...#L10-L20)
    const fileLinkEl = (e.target as HTMLElement).closest<HTMLElement>("[data-open-file-path]");
    if (fileLinkEl) {
      e.preventDefault();
      const msg: any = {
        action: "openFileLink",
        path: fileLinkEl.dataset.openFilePath || "",
        href: fileLinkEl.getAttribute("href") || "",
      };
      if (fileLinkEl.dataset.lineStart) msg.lineStart = Number(fileLinkEl.dataset.lineStart);
      if (fileLinkEl.dataset.lineEnd) msg.lineEnd = Number(fileLinkEl.dataset.lineEnd);
      postToSwift(msg);
      return;
    }

    // Carousel navigation (prev/next/dots)
    const carDirBtn = (e.target as HTMLElement).closest<HTMLElement>("[data-carousel-dir]");
    if (carDirBtn && !(carDirBtn as HTMLButtonElement).disabled) {
      const carousel = carDirBtn.closest<HTMLElement>(".md-carousel");
      const track = carousel && carousel.querySelector<HTMLElement>(".md-carousel-track");
      if (track) {
        const slides = track.querySelectorAll<HTMLElement>(".md-carousel-slide");
        const cur = Number(carousel.dataset.carouselIdx || "0");
        const next = Math.max(0, Math.min(slides.length - 1, cur + Number(carDirBtn.dataset.carouselDir || "0")));
        goToSlide(carousel, track, next, slides.length);
      }
      return;
    }
    const carDotBtn = (e.target as HTMLElement).closest<HTMLElement>("[data-carousel-to]");
    if (carDotBtn) {
      const carousel = carDotBtn.closest<HTMLElement>(".md-carousel");
      const track = carousel && carousel.querySelector<HTMLElement>(".md-carousel-track");
      if (track) {
        const slides = track.querySelectorAll<HTMLElement>(".md-carousel-slide");
        const next = Math.max(0, Math.min(slides.length - 1, Number(carDotBtn.dataset.carouselTo || "0")));
        goToSlide(carousel, track, next, slides.length);
      }
      return;
    }

    // Markdown or artifact image lightbox preview
    const mdImg = (e.target as HTMLElement).closest<HTMLElement>("img[data-md-img], img[data-artifact-img]");
    if (mdImg && !(e.target as HTMLElement).closest<HTMLElement>("a")) {
      const scope = mdImg.closest<HTMLElement>(".md-carousel") || mdImg.closest<HTMLElement>(".md") || mdImg.parentElement;
      const imgs = scope ? Array.from(scope.querySelectorAll<HTMLElement>("img[data-md-img], img[data-artifact-img]")) : [mdImg];
      const urls = imgs.map((im) => im.getAttribute("src") || (im as HTMLImageElement).currentSrc || "").filter(Boolean);
      const idx = Math.max(0, imgs.indexOf(mdImg));
      if (urls.length) {
        postToSwift({ action: "previewImage", urls, index: idx });
      }
      return;
    }

    // A member's name opens that member, also inside a header that folds.
    const memberBtn = (e.target as HTMLElement).closest<HTMLElement>("[data-open-member]");
    if (memberBtn && !(memberBtn as HTMLButtonElement).disabled && memberBtn.dataset.openMember) {
      postToSwift({ action: "openMember", sessionId: memberBtn.dataset.openMember });
      return;
    }

    // Independent quote fold inside a user bubble: tap anywhere on a collapsed quote (or its
    // chevron when expanded) to toggle without affecting whole-bubble folding or text selection.
    const quoteToggle = (e.target as HTMLElement).closest<HTMLElement>(".user-quote-toggle");
    const collapsedQuote = !quoteToggle && !(e.target as HTMLElement).closest<HTMLElement>("a, .member-ref")
      ? (e.target as HTMLElement).closest<HTMLElement>(".user-quote-fold.clamp:not(.open)")
      : null;
    if (quoteToggle || collapsedQuote) {
      const sel = window.getSelection();
      if (collapsedQuote && sel && !sel.isCollapsed) return;
      const fold = (quoteToggle || collapsedQuote)!.closest<HTMLElement>(".user-quote-fold");
      if (fold && fold.classList.contains("clamp")) {
        const key = fold.dataset.quoteFold;
        const morphTarget = fold.closest<HTMLElement>(".user-quote-pill") || fold;
        const beforeRect = morphTarget.getBoundingClientRect();
        const beforeRadius = getComputedStyle(morphTarget).borderRadius;
        const beforeBottom = fold.getBoundingClientRect().bottom;
        const opening = !fold.classList.contains("open");
        if (key) {
          if (opening) openQuoteFolds.add(key);
          else openQuoteFolds.delete(key);
        }
        fold.classList.toggle("open", opening);
        const btn = fold.querySelector<HTMLElement>(".user-quote-toggle");
        if (btn) btn.setAttribute("aria-expanded", String(opening));
        const textEl = fold.closest<HTMLElement>(".block-user")?.querySelector<HTMLElement>(".user-text") || fold.closest<HTMLElement>(".user-text");
        if (textEl) syncUserClamps([textEl]);
        if (!opening) {
          const moved = fold.getBoundingClientRect().bottom - beforeBottom;
          if (Math.abs(moved) >= 1) setScroll(Math.max(0, window.scrollY + moved));
        }
        animateBoxFrom(morphTarget, beforeRect, beforeRadius, { morphWidth: false, duration: 220 });
      }
      return;
    }

    // Show More / Show Less under a long message of yours. Folding keeps the button where it was
    // on screen, so the reader stays at the message instead of somewhere far below it.
    const moreBtn = (e.target as HTMLElement).closest<HTMLElement>("[data-user-more]");
    if (moreBtn) {
      const id = moreBtn.dataset.userMore;
      const box = moreBtn.closest<HTMLElement>(".block-user");
      const card = box && box.querySelector<HTMLElement>(".user-card");
      const beforeRect = card ? card.getBoundingClientRect() : null;
      const beforeRadius = card ? getComputedStyle(card).borderRadius : "";
      const before = moreBtn.getBoundingClientRect().top;
      const opening = !openFolds.has(id);
      if (opening) openFolds.add(id);
      else openFolds.delete(id);
      if (box) box.classList.toggle("open", opening);
      if (!opening) {
        const moved = moreBtn.getBoundingClientRect().top - before;
        if (Math.abs(moved) >= 1) setScroll(Math.max(0, window.scrollY + moved));
      }
      if (card && beforeRect) {
        animateBoxFrom(card, beforeRect, beforeRadius, { morphWidth: false, duration: 240 });
      }
      pinBlock();
      return;
    }

    // A board message opens in full in the native pane.
    const boardEl = (e.target as HTMLElement).closest<HTMLElement>("[data-open-board-msg]");
    if (boardEl) {
      const post = boardMessages.get(boardEl.dataset.openBoardMsg);
      if (post) postToSwift({ action: "openBoardMessage", message: boardMessagePayload(post) });
      return;
    }

    // A tap on `.live-avatar` opens Agent Detail on the Status tab (the pending placeholder ignores taps).
    const liveAvatar = (e.target as HTMLElement).closest<HTMLElement>(".live-avatar");
    if (liveAvatar) {
      e.preventDefault();
      e.stopPropagation();
      if (!liveAvatar.classList.contains("pending")) {
        openLiveAvatarMenu(liveAvatar, "status");
      }
      return;
    }

    // Tapping the fixed-height working capsule opens Agent Detail directly on the Steps tab.
    const liveCapsule = (e.target as HTMLElement).closest<HTMLElement>(".live-area.working-capsule .live-shell");
    if (liveCapsule) {
      e.preventDefault();
      openLiveAvatarMenu(liveCapsule, "steps");
      return;
    }

    // The Reasoning sheet: every step of a turn.
    const reasonBtn = (e.target as HTMLElement).closest<HTMLElement>("[data-open-reasoning]");
    if (reasonBtn && reasonBtn.dataset.openReasoning) {
      postToSwift({ action: "openReasoning", fromId: reasonBtn.dataset.openReasoning });
      return;
    }

    // Open member / active session
    const sessionBtn = (e.target as HTMLElement).closest<HTMLElement>("[data-open-session]");
    if (sessionBtn && sessionBtn.dataset.openSession) {
      postToSwift({ action: "openSession", sessionId: sessionBtn.dataset.openSession });
      return;
    }

    // Image thumbnail preview
    const mediaBtn = (e.target as HTMLElement).closest<HTMLElement>("[data-media-idx]");
    if (mediaBtn) {
      const grid = mediaBtn.closest<HTMLElement>("[data-media-urls]");
      if (grid) {
        try {
          const urls = JSON.parse(grid.dataset.mediaUrls || "[]");
          postToSwift({ action: "previewImage", urls, index: Number(mediaBtn.dataset.mediaIdx) || 0 });
        } catch (_) {}
      }
      return;
    }

    // Interactive Block-kit choice radio row (card_design.options): update in place inside
    // `morphBox` so the radio ring spring and callout morph play smoothly without destroying DOM.
    const choiceRadio = (e.target as HTMLElement).closest<HTMLElement>(".icard-radio[data-icard-choice-msg]");
    if (choiceRadio) {
      const msgId = choiceRadio.dataset.icardChoiceMsg || "";
      const choiceId = choiceRadio.dataset.icardChoiceId || "";
      if (msgId && choiceId) {
        const prevChoice = localCardChoices.get(msgId) || "";
        localCardChoices.set(msgId, choiceId);
        const cardEl = choiceRadio.closest<HTMLElement>(".icard");
        const blockEl = choiceRadio.closest<HTMLElement>("[data-block-id]");
        const entry = blockEl ? blockNodes.get(blockEl.dataset.blockId) : null;
        if (cardEl) {
          const optLabel = choiceRadio.dataset.optLabel || "";
          const optNote = choiceRadio.dataset.optNote || "";
          const optTradeoff = choiceRadio.dataset.optTradeoff || "";
          morphBox(cardEl, () => {
            cardEl.querySelectorAll<HTMLElement>(".icard-radio[data-icard-choice-msg]").forEach((btn) => {
              btn.setAttribute("aria-checked", btn === choiceRadio ? "true" : "false");
            });
            const bodyEl = cardEl.querySelector<HTMLElement>(".icard-body");
            const radiosEl = cardEl.querySelector<HTMLElement>(".icard-radios");
            if (bodyEl && radiosEl) {
              let subEl = bodyEl.querySelector<HTMLElement>(".icard-sub");
              if (optNote) {
                if (!subEl) {
                  subEl = document.createElement("div");
                  subEl.className = "icard-sub";
                  bodyEl.insertBefore(subEl, bodyEl.querySelector<HTMLElement>(".icard-callout") || radiosEl);
                }
                subEl.innerHTML = agentTextHtml(optNote);
                subEl.classList.remove("morph-in");
                void subEl.offsetWidth;
                subEl.classList.add("morph-in");
              } else if (subEl) {
                subEl.remove();
              }
              let calloutEl = bodyEl.querySelector<HTMLElement>(".icard-callout");
              if (optTradeoff) {
                if (!calloutEl) {
                  calloutEl = document.createElement("div");
                  calloutEl.className = "icard-callout";
                  bodyEl.insertBefore(calloutEl, radiosEl);
                }
                calloutEl.innerHTML = `<strong>${esc(L("Trade-off", "取舍"))}</strong>${agentTextHtml(optTradeoff)}`;
                calloutEl.classList.remove("morph-in");
                void calloutEl.offsetWidth;
                calloutEl.classList.add("morph-in");
              } else if (calloutEl) {
                calloutEl.remove();
              }
            }
            const primaryBtn = cardEl.querySelector<HTMLElement>(".icard-btn.primary[data-icard-msg]");
            if (primaryBtn && optLabel) {
              primaryBtn.dataset.icardAction = choiceId;
              primaryBtn.dataset.icardLabel = optLabel;
              primaryBtn.dataset.icardDone = L(`Selected ${optLabel}`, `已选择 ${optLabel}`);
            }
          }, { duration: 240, morphWidth: false });
          if (entry && typeof entry.sig === "string") {
            const needle = `|${msgId}|${prevChoice}|`;
            if (entry.sig.includes(needle)) {
              entry.sig = entry.sig.replace(needle, `|${msgId}|${choiceId}|`);
            }
          }
        } else if (appState.screen === "chat") {
          renderChat({ noAnimate: true });
        }
      }
      return;
    }

    // Interactive Block-kit card button press -> in-place receipt + send structured press text.
    const cardBtn = (e.target as HTMLElement).closest<HTMLElement>(".icard-btn[data-icard-msg]");
    if (cardBtn && !(cardBtn as HTMLButtonElement).disabled) {
      const msgId = cardBtn.dataset.icardMsg || "";
      const actionId = cardBtn.dataset.icardAction || "";
      const label = cardBtn.dataset.icardLabel || "";
      const doneLabel = cardBtn.dataset.icardDone || label;
      const style = cardBtn.dataset.icardStyle || "default";
      if (msgId && actionId) {
        localCardReceipts.set(msgId, { actionId, label, doneLabel, style, ts: Date.now() / 1000 });
        markUserSending();
        if (appState.screen === "chat") renderChat({ noAnimate: false });
        postToSwift({
          action: "send",
          sessionId: appState.sessionId,
          text: `Pressed the button "${label}" (action_id: ${actionId}) on card ${msgId}.`,
          mode: "steer",
          attachments: [] as any[],
        });
      }
      return;
    }

    // Suggested quick-reply capsule -> dismiss chips immediately and send reply text.
    const qrBtn = (e.target as HTMLElement).closest<HTMLElement>(".qr-chip[data-quick-reply]");
    if (qrBtn && !(qrBtn as HTMLButtonElement).disabled) {
      const text = qrBtn.dataset.quickReply || "";
      const key = qrBtn.dataset.quickReplyKey || "";
      if (key) dismissedQuickReplies.add(key);
      if (text) markUserSending();
      if (appState.screen === "chat") renderChat({ noAnimate: false });
      if (text) {
        postToSwift({ action: "send", sessionId: appState.sessionId, text, mode: "steer", attachments: [] as any[] });
      }
      return;
    }

    // Retry / Discard failed user message
    const retryBtn = (e.target as HTMLElement).closest<HTMLElement>("[data-retry]");
    if (retryBtn) {
      postToSwift({ action: "retry", itemId: retryBtn.dataset.retry });
      return;
    }
    const discardBtn = (e.target as HTMLElement).closest<HTMLElement>("[data-discard]");
    if (discardBtn) {
      handleDiscardClick(discardBtn);
      return;
    }

    // Retry load after error empty state
    const retryLoadBtn = (e.target as HTMLElement).closest<HTMLElement>("[data-retry-load]");
    if (retryLoadBtn) {
      postToSwift({ action: "retryLoad" });
      return;
    }

    // Earlier messages
    const olderBtn = (e.target as HTMLElement).closest<HTMLElement>("[data-load-older]");
    if (olderBtn) {
      olderFill.pages = 0;
      olderFill.retries = 0;
      olderFill.retryAfter = 0;
      olderFill.waitingFor = undefined;
      requestOlder();
      return;
    }

    // Question card
    const ansBtn = (e.target as HTMLElement).closest<HTMLElement>("[data-answer-q]");
    if (ansBtn) {
      const card = ansBtn.closest<HTMLElement>(".question-card");
      sendQuestion(card, ansBtn.dataset.answerQ, { option: ansBtn.dataset.answerV });
      return;
    }
    const optBtn = (e.target as HTMLElement).closest<HTMLElement>("[data-q-opt]");
    if (optBtn) {
      const card = optBtn.closest<HTMLElement>(".question-card")!;
      const on = optBtn.getAttribute("aria-pressed") !== "true";
      if (!optBtn.dataset.qMulti) {
        card.querySelectorAll<HTMLElement>(`.question-opt[data-q-key="${CSS.escape(optBtn.dataset.qKey || "")}"]`).forEach((b) => {
          b.setAttribute("aria-pressed", "false");
          b.querySelector<HTMLElement>(".question-mark")!.innerHTML = sym("radio_button_unchecked", 20);
        });
      }
      optBtn.setAttribute("aria-pressed", on ? "true" : "false");
      optBtn.querySelector<HTMLElement>(".question-mark")!.innerHTML = optBtn.dataset.qMulti
        ? sym(on ? "check_box" : "check_box_outline_blank", 20)
        : sym(on ? "radio_button_checked" : "radio_button_unchecked", 20);
      syncQuestionCard(card);
      return;
    }
    const submitBtn = (e.target as HTMLElement).closest<HTMLElement>("[data-q-submit]");
    if (submitBtn) {
      const card = submitBtn.closest<HTMLElement>(".question-card");
      const answers = questionAnswers(card);
      if (answers) sendQuestion(card, submitBtn.dataset.qSubmit, { answers });
      return;
    }
    const skipBtn = (e.target as HTMLElement).closest<HTMLElement>("[data-q-skip]");
    if (skipBtn) {
      sendQuestion(skipBtn.closest<HTMLElement>(".question-card"), skipBtn.dataset.qSkip, { decline: true });
      return;
    }
  });

  let armedDiscardBtn: any = null;
  let armedDiscardTimer = 0;
  function disarmDiscard(btn?) {
    const target = btn || armedDiscardBtn;
    if (!target) return;
    if (target === armedDiscardBtn) {
      clearTimeout(armedDiscardTimer);
      armedDiscardTimer = 0;
      armedDiscardBtn = null;
    }
    if (target.dataset.armed) {
      delete target.dataset.armed;
      target.classList.remove("armed");
      if (typeof target._origHtml === "string") target.innerHTML = target._origHtml;
      target.setAttribute("aria-label", "Discard");
    }
  }
  function handleDiscardClick(btn) {
    if (!btn || !btn.dataset.discard) return;
    if (btn.dataset.armed === "1") {
      const id = btn.dataset.discard;
      disarmDiscard(btn);
      postToSwift({ action: "discard", itemId: id });
      return;
    }
    disarmDiscard();
    armedDiscardBtn = btn;
    btn._origHtml = btn.innerHTML;
    btn.dataset.armed = "1";
    btn.classList.add("armed");
    btn.textContent = "Delete";
    btn.setAttribute("aria-label", "Confirm delete");
    armedDiscardTimer = setTimeout(() => disarmDiscard(btn), 3000);
  }

  if (pendingTray) {
    pendingTray.addEventListener("click", (e) => {
      const retryBtn = (e.target as HTMLElement).closest<HTMLElement>("[data-retry]");
      if (retryBtn) {
        e.stopPropagation();
        disarmDiscard();
        postToSwift({ action: "retry", itemId: retryBtn.dataset.retry });
        return;
      }
      const discardBtn = (e.target as HTMLElement).closest<HTMLElement>("[data-discard]");
      if (discardBtn) {
        e.stopPropagation();
        handleDiscardClick(discardBtn);
        return;
      }
      const mediaBtn = (e.target as HTMLElement).closest<HTMLElement>("[data-media-idx]");
      if (mediaBtn) {
        const grid = mediaBtn.closest<HTMLElement>("[data-media-urls]");
        if (grid) {
          try {
            const urls = JSON.parse(grid.dataset.mediaUrls || "[]");
            postToSwift({ action: "previewImage", urls, index: Number(mediaBtn.dataset.mediaIdx) || 0 });
          } catch (_) {}
        }
      }
    });
  }

  // ---- Selection Floating Reply Pill, Context Menu & Swipe-to-quote (./gestures.ts) ----
  const gestures = createGestureController({
    root,
    dock,
    selectionReplyBtn,
    msgContextMenu,
    nativeHandler,
    esc,
    sym,
    postToSwift,
    getScreen: () => appState.screen,
    getPlatform: () => appState.platform,
    isReadOnly: () => Boolean(appState.readOnly),
    getSessionId: () => appState.sessionId,
    getLook: () => appState.look,
    getSafeTop,
    getSafeBottom,
    syncTopFade,
    isAutoScrolling: () => isAutoScrolling,
    getLastBlocks: () => lastBlocks,
    metaClock,
    insertQuote: (text, opts) => composer.insertQuote(text, opts),
    syncQuestionCard,
    dismissLiveCard: () => liveArea.dismissCard(),
  });
  const {
    hideSelectionPill, hideContextMenu, syncNativeSelectionState, clearLastSelection,
    applyQuoteReply, pickSelectionAction, pickContextAction, trackpad,
    openLiveAvatarMenu, extractMessageText, turnOfMessage, showContextMenu,
  } = gestures;

  // ---- Swift -> JS Message Router -------------------------------------------

  document.addEventListener("visibilitychange", () => {
    liveArea.setHidden(hostHidden || document.hidden);
  });

  function applySessionMeta(msg) {
    if (typeof msg.title === "string") appState.title = msg.title;
    if (typeof msg.readOnly === "boolean") appState.readOnly = msg.readOnly;
    if (typeof msg.hasOlder === "boolean") appState.hasOlder = msg.hasOlder;
    if (typeof msg.refreshing === "boolean") appState.refreshing = msg.refreshing;
    if (typeof msg.loading === "boolean") appState.loading = msg.loading;
    if ("error" in msg) appState.error = msg.error || null;
    if ("model" in msg) appState.model = msg.model || null;
    if (Array.isArray(msg.models)) appState.models = msg.models;
    if (typeof msg.engine === "string") appState.engine = msg.engine;
    const hasMembers = Array.isArray(msg.members);
    if (hasMembers) {
      appState.members = msg.members;
      const key = membersKey();
      // Another chat or a member came or went: the board's names and marks again (at most every 20 s).
      if (key !== window.SwarmMarkdown.contextKey) agentLabelsMissed();
      window.SwarmMarkdown.contextKey = key;
    }
    // The page's own look is this conversation's mark: keyed by it, so it matches its member row
    // (when it is in `members`) and never another agent's that shares its look.
    if ("look" in msg) appState.look = msg.look ? Object.assign({ conversation: appState.sessionId || "" }, msg.look) : null;
    if (hasMembers || ("look" in msg && appState.look && appState.look.shape)) {
      // Always the whole set: a mark whose agent is not in it rests.
      const batch = appState.members.slice();
      if (appState.look && appState.look.shape) batch.push(appState.look);
      window.Badge.setMembers(batch);
    }
    if (Array.isArray(msg.artifacts)) appState.artifacts = msg.artifacts;
    if ("progress" in msg) appState.progress = msg.progress || null;
    if ("liveSummary" in msg) appState.liveSummary = msg.liveSummary || null;
    if (Array.isArray(msg.backgroundTasks)) appState.backgroundTasks = msg.backgroundTasks;
    if (typeof msg.connection === "string") renderConnection(msg.connection);

    // Support string state ("loading" | "working" | "asking" | "idle" | "error") and object state
    if (typeof msg.state === "string") {
      appState.loading = msg.state === "loading";
      if (typeof msg.working !== "boolean") appState.working = msg.state === "working";
    } else if (msg.state && typeof msg.state === "object") {
      if (typeof msg.state.working === "boolean") appState.working = msg.state.working;
      if ("question" in msg.state) appState.question = msg.state.question || null;
      if (msg.state.canSend === false) appState.readOnly = true;
      else if (msg.state.canSend === true && typeof msg.readOnly !== "boolean") appState.readOnly = false;
    }
    if (typeof msg.working === "boolean") appState.working = msg.working;
    if ("question" in msg) appState.question = msg.question || null;
    scheduleNavSync();
  }

  /// Reconnecting or offline: a small pill floating above the composer, not in the header.
  function renderConnection(text) {
    appState.linkDown = Boolean(text);
    if (!connPill) return;
    if (text && connPill.textContent !== text) connPill.textContent = text;
    window.SwarmMotion?.present(connPill, Boolean(text), "pill");
  }

  function rebuildSortedItems() {
    appState.itemsOrder = Array.from(appState.itemsMap.values()).sort((a: any, b: any) => a.ord - b.ord);
  }

  function handleCommand(name, payload) {
    switch (name) {
      case "menuPick":
        if (payload && payload.menu === "message") pickContextAction(payload.id);
        else if (payload && payload.menu === "selection") pickSelectionAction(payload.id);
        break;
      case "submitQueue": {
        // ⌘⏎ in a question's free-form field answers it; the composer takes it otherwise.
        const qInput = document.activeElement && document.activeElement.closest && document.activeElement.closest<HTMLElement>("[data-q-text]");
        const btn = qInput && qInput.closest<HTMLElement>(".question-card")?.querySelector<HTMLElement>("[data-q-submit]");
        if (btn && !(btn as HTMLButtonElement).disabled) btn.click();
        else if (!qInput) postToSwift({ action: "composerKey", key: "queue" });
        break;
      }
      case "continueTurn":
        continueTurn();
        break;
      case "scrollToBottom":
        belowUnread = false;
        scrollToBottom(!reduceMotion.matches);
        syncBackBottom();
        break;
      case "toggleProgress":
        liveArea.toggleCard();
        break;
      case "dismissProgress":
        liveArea.dismissCard();
        break;
      case "stop":
        requestStop();
        break;
      case "stopFailed":
        if (stopState && stopState.session === appState.sessionId && !stopState.done) {
          stopState.failed = true;
          syncStop();
          scheduleChatRender();
        }
        break;
      case "replySelection":
        applyQuoteReply(typeof payload === "string" ? payload : undefined);
        break;
      default:
        break;
    }
  }

  // Settings > Display > Text Size: scales the transcript's text, not the app's controls.
  function applyTextScale() {
    const scale = Number(appState.display.textScale) || 1;
    document.documentElement.style.setProperty("--text-scale", String(Math.min(1.5, Math.max(0.7, scale))));
  }

  function receive(rawMsg) {
    const msg = typeof rawMsg === "string" ? JSON.parse(rawMsg) : rawMsg;
    if (!msg || typeof msg !== "object") return;

    switch (msg.type) {
      case "init":
        appState.platform = msg.platform === "mac" ? "mac" : "ios";
        appState.lang = msg.lang === "zh" ? "zh" : "en";
        document.documentElement.dataset.platform = appState.platform;
        document.documentElement.dataset.lang = appState.lang;
        document.documentElement.dataset.phone = (typeof msg.phone === "boolean" ? msg.phone : (appState.platform === "ios" && window.innerWidth < 500)) ? "1" : "0";
        // The iPhone's composer sits concentric with the screen's corners while it rests at the bottom.
        if (typeof msg.screenRadius === "number" && msg.screenRadius > 0) {
          document.documentElement.style.setProperty("--screen-radius", `${msg.screenRadius}px`);
        }
        appState.hardwareKeyboard = typeof msg.hardwareKeyboard === "boolean"
          ? msg.hardwareKeyboard
          : (appState.platform === "mac");
        document.documentElement.dataset.hwKeyboard = appState.hardwareKeyboard ? "1" : "0";
        if (msg.display) appState.display = Object.assign({}, appState.display, msg.display);
        if (typeof msg.theme === "string") applyTheme(msg.theme);
        applyTextScale();
        syncVisualViewport();
        break;

      case "hardwareKeyboard":
        setHardwareKeyboard(Boolean(msg.connected));
        break;

      case "setTheme":
        applyTheme(msg.theme);
        break;

      case "setHidden": {
        const nextHidden = Boolean(msg.hidden);
        if (hostHidden === nextHidden) break;
        hostHidden = nextHidden;
        document.documentElement.classList.toggle("host-hidden", hostHidden);
        liveArea.setHidden(hostHidden);
        break;
      }

      case "display":
        appState.display = Object.assign({}, appState.display, msg.display || {});
        applyTextScale();
        if (appState.screen === "chat") renderChat({});
        break;

      case "dock":
        receiveDock(msg);
        break;

      case "composerSent":
        // The draft box emptied: hold its room until the sent message lands, and if the reader is at
        // the bottom keep scrolling smoothly so the new bubble rises cleanly above the composer.
        markUserSending();
        break;

      case "inset":
        if (typeof msg.top === "number") {
          appState.insetTop = msg.top;
          document.documentElement.style.setProperty("--inset-top", `${msg.top}px`);
        }
        if (typeof msg.bottom === "number") {
          appState.insetBottom = msg.bottom;
          document.documentElement.style.setProperty("--inset-bottom", `${msg.bottom}px`);
        }
        broadcastInsetToEmbeds();
        composer.syncHeight();
        break;

      case "setArtifact":
          renderArtifact(msg);
        break;

      case "setFile":
        enterArtifactChrome();
        rootSurface.unmount();
        document.documentElement.dataset.mode = "artifact";
        appState.screen = "file";
        appState.artifactKey = "";
        root.classList.remove("artifact-kind-html");
        transcriptEl = null;
        blockNodes.clear();
        clearPendingTray();
        if (msg.theme) applyTheme(msg.theme);
        if (window.SwarmFileView) window.SwarmFileView.set(msg);
        break;

      case "fileCommand":
        if (window.SwarmFileView) window.SwarmFileView.command(msg);
        break;

      case "setSession": {
        if (window.SwarmFileView) window.SwarmFileView.clear();
        const promoted = Boolean(
          appState.screen === "chat" &&
          msg.promotedFrom &&
          appState.sessionId === msg.promotedFrom &&
          msg.sessionId &&
          msg.sessionId !== msg.promotedFrom
        );
        const changed = (appState.screen !== "chat" || appState.sessionId !== msg.sessionId) && !promoted;
        if (changed) reloadSessionImgDims();
        if (changed || promoted) agentLabelsMissed();
        delete document.documentElement.dataset.mode;
        root.classList.remove("artifact-kind-html");
        appState.artifactKey = "";
        appState.artifact = null;
        appState.screen = "chat";
        if (dock) dock.hidden = false;
        delete root.dataset.pane;
        appState.sessionId = msg.sessionId || null;
        window.SwarmMarkdown.sessionId = appState.sessionId;
        appState.question = null;
        appState.error = null;
        appState.loading = false;
        if (changed) {
          fromPlaceholder = false;
          appState.refreshing = false;
          appState.closedThrough = null;
          appState.progress = null;
          appState.artifacts = [];
          appState.liveSummary = null;
          appState.backgroundTasks = [];
          if (!("look" in msg)) appState.look = null;
          if (window.Badge) window.Badge.reset();
        } else if (promoted) {
          const prevPhases = sendPhasesBy.get(msg.promotedFrom);
          if (prevPhases && !sendPhasesBy.has(appState.sessionId)) {
            prevPhases.session = appState.sessionId;
            sendPhasesBy.delete(msg.promotedFrom);
            sendPhasesBy.set(appState.sessionId, prevPhases);
          }
          if (stopState && stopState.session === msg.promotedFrom) {
            stopState.session = appState.sessionId;
          }
        }
        applySessionMeta(msg);

        if (changed) {
          hideChatNav();
          floorTotal = 0;
          setFloor(0);
          openFolds.clear();
          openQuoteFolds.clear();
          localCardReceipts.clear();
          localCardChoices.clear();
          dismissedQuickReplies.clear();
          pacedBubbleIds.clear();
          lastStaggerTurn = { headId: "", nextStartAt: 0 };
          if (countdownTimer) { clearInterval(countdownTimer); countdownTimer = 0; }
          const prevLive = blockNodes.get("live");
          if (prevLive) liveArea.cleanup(prevLive.el);
          blockNodes.clear();
          clearPendingTray();
          itemSeenBatch.clear();
          transcriptEl = null;
          stickToBottom = true;
          hideSelectionPill();
          hideContextMenu();
          syncNativeSelectionState(false);
          clearLastSelection();
        }

        const prevFirst = appState.itemsOrder[0] ? appState.itemsOrder[0].id : null;
        patchBatch += 1;
        appState.itemsMap.clear();
        for (const raw of (msg.items || [])) {
          const it = normalizeItem(raw);
          appState.itemsMap.set(it.id, it);
          if (!itemSeenBatch.has(it.id)) itemSeenBatch.set(it.id, patchBatch);
        }
        for (const id of Array.from(itemSeenBatch.keys())) {
          if (!appState.itemsMap.has(id)) itemSeenBatch.delete(id);
        }
        rebuildSortedItems();
        if (!appState.working) appState.closedThrough = appState.itemsOrder.at(-1)?.id;
        const nextFirst = appState.itemsOrder[0] ? appState.itemsOrder[0].id : null;
        const prepended = !changed && olderAbove(prevFirst, nextFirst);


        const hadRenderedBlocks = blockNodes.size > 0;
        const coldArrival = !changed && !hadRenderedBlocks && appState.itemsOrder.length > 0;
        const sameSessionRefresh = !changed && !prepended && hadRenderedBlocks && !root.classList.contains("arriving");

        renderChat({
          forceScrollBottom: changed || coldArrival,
          preservePrepend: prepended,
          noAnimate: !sameSessionRefresh,
          tailEntranceOnly: sameSessionRefresh,
        });
        if (changed || coldArrival) arrive();
        break;
      }

      case "patch": {
        if (appState.screen !== "chat") break;
        if (msg.sessionId && msg.sessionId !== appState.sessionId) break;
        const hasRemove = Array.isArray(msg.remove) && msg.remove.length > 0;
        const hasUpsert = Array.isArray(msg.upsert) && msg.upsert.length > 0;
        const checkQuestion = "question" in msg || (msg.state && typeof msg.state === "object" && "question" in msg.state);
        const checkProgress = "progress" in msg;
        const checkLiveSummary = "liveSummary" in msg;
        const checkLook = "look" in msg;
        const checkMembers = Array.isArray(msg.members);
        const checkArtifacts = Array.isArray(msg.artifacts);
        const prevHasOlder = appState.hasOlder;
        const prevLoading = appState.loading;
        const prevError = appState.error;
        const prevWorking = appState.working;
        const prevQuestion = checkQuestion ? JSON.stringify(appState.question) : "";
        const prevProgress = checkProgress ? JSON.stringify(appState.progress) : "";
        const prevLiveSummary = checkLiveSummary ? JSON.stringify(appState.liveSummary) : "";
        const prevLook = checkLook ? lookSig(appState.look) : "";
        const prevMembers = checkMembers ? membersKey() : "";
        const prevArtifacts = checkArtifacts ? JSON.stringify(appState.artifacts) : "";

        applySessionMeta(msg);

        const prevFirst = appState.itemsOrder[0] ? appState.itemsOrder[0].id : null;
        patchBatch += 1;
        if (hasRemove) {
          for (const id of msg.remove) {
            appState.itemsMap.delete(id);
            itemSeenBatch.delete(id);
          }
        }
        if (hasUpsert) {
          for (const raw of msg.upsert) {
            const it = normalizeItem(raw);
            appState.itemsMap.set(it.id, it);
            if (!itemSeenBatch.has(it.id)) itemSeenBatch.set(it.id, patchBatch);
          }
        }
        if (hasRemove || hasUpsert) {
          rebuildSortedItems();
        }
        // State and item events can arrive separately. Remember a finish,
        // never a new text chunk that arrived ahead of its working state.
        if (prevWorking && !appState.working) appState.closedThrough = appState.itemsOrder.at(-1)?.id;
        const nextFirst = appState.itemsOrder[0] ? appState.itemsOrder[0].id : null;
        const prepended = olderAbove(prevFirst, nextFirst);


        const nextLook = checkLook ? lookSig(appState.look) : "";
        const transcriptDirty = hasRemove || hasUpsert ||
          appState.hasOlder !== prevHasOlder ||
          appState.loading !== prevLoading ||
          appState.error !== prevError ||
          appState.working !== prevWorking ||
          (checkQuestion && JSON.stringify(appState.question) !== prevQuestion) ||
          (checkProgress && JSON.stringify(appState.progress) !== prevProgress) ||
          (checkLiveSummary && JSON.stringify(appState.liveSummary) !== prevLiveSummary) ||
          (checkLook && nextLook !== prevLook) ||
          (checkMembers && membersKey() !== prevMembers) ||
          (checkArtifacts && JSON.stringify(appState.artifacts) !== prevArtifacts);
        if (transcriptDirty) {
          scheduleChatRender({ preservePrepend: prepended });
        }
        break;
      }

      case "setHome": {
          hideChatNav();
        const changed = appState.screen !== "home";
        delete document.documentElement.dataset.mode;
        root.classList.remove("artifact-kind-html");
        appState.artifactKey = "";
        appState.artifact = null;
        appState.screen = "home";
        if (dock) dock.hidden = false;
        delete root.dataset.pane;
        appState.sessionId = null;
        window.SwarmMarkdown.sessionId = null;
        appState.artifacts = [];
        appState.itemsMap.clear();
        appState.itemsOrder = [];
        itemSeenBatch.clear();
        hideSelectionPill();
        hideContextMenu();
        syncNativeSelectionState(false);
        clearLastSelection();
        if (changed) {
          const prevLive = blockNodes.get("live");
          if (prevLive) liveArea.cleanup(prevLive.el);
          if (window.Badge) window.Badge.reset();
        }
        appState.home = {
          active: Array.isArray(msg.active) ? msg.active : [],
          error: msg.error || null,
        };
        renderHome();
        break;
      }

      case "command":
        handleCommand(msg.name, msg.payload);
        break;

      default:
        break;
    }
  }

  window.SwarmChat = {
    receive,
    trackpad,
    setArtifact: (msg) => receive(Object.assign({ type: "setArtifact" }, msg)),
    setFile: (msg) => receive(Object.assign({ type: "setFile" }, msg)),
    fileCommand: (msg) => receive(Object.assign({ type: "fileCommand" }, msg)),
    setTheme: (theme) => receive({ type: "setTheme", theme }),
    getState: () => ({
      platform: appState.platform,
      hardwareKeyboard: appState.hardwareKeyboard,
      hasHardwareKeyboard: hasHardwareKeyboard(),
      theme: effectiveTheme(),
      screen: appState.screen,
      sessionId: appState.sessionId,
      working: appState.working,
      openFolds: Array.from(openFolds),
      stickToBottom,
      // True while the spacer is giving its room back, so a test can tell the turn's own frames
      // and scrolls (nothing may move) from the ease's that follow it (`easeFloor`).
      floorEasing,
      itemCount: appState.itemsOrder.length,
      artifactCount: appState.artifacts.length,
      embedCount: liveEmbeds.size,
      pendingCount: pendingTrayCtrl.count,
      kbOpen: lastKbOpen,
      dock: Object.assign({}, dockState),
    }),
  };

  // Notify Swift or enter standalone preview mode
  const initialParams = new URLSearchParams(location.search);
  const initialMode = initialParams.get("mode");
  if (initialMode === "artifact") {
    enterArtifactChrome();
    appState.screen = initialMode;
  }

  if (nativeHandler) {
    postToSwift({ action: "ready" });
  } else {
    document.documentElement.classList.add("standalone");
    window.SwarmMarkdown.allowDemoEmbed = true;
    const platform = initialParams.get("platform") || (window.innerWidth >= 700 ? "mac" : "ios");
    const hwParam = initialParams.get("hwKeyboard");
    const theme = initialParams.get("theme");
    const lang = initialParams.get("lang");
    const initMsg: any = { type: "init", platform };
    if (theme) initMsg.theme = theme;
    if (lang) initMsg.lang = lang;
    if (hwParam === "1" || hwParam === "true") initMsg.hardwareKeyboard = true;
    else if (hwParam === "0" || hwParam === "false") initMsg.hardwareKeyboard = false;
    receive(initMsg);
    const demoName = initialParams.get("demo") || (initialMode === "artifact" ? "none" : "chat");
    if (demoName !== "none") {
      fetch(`demo/${demoName}.json`)
        .then((r) => r.json())
        .then((payload) => {
          if (Array.isArray(payload)) {
            for (const msg of payload) receive(msg);
          } else {
            receive(payload);
          }
        })
        .catch(() => {});
    }
  }
})();
