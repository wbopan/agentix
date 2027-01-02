import { isQuietReply } from "./block-meta";
import type { ReconcilerController } from "./reconciler";
import type { ScrollController } from "./scroll";
import type { AppState, ChatBlock } from "./types";
import { t } from "../shared/i18n";

function reply(b: ChatBlock) {
  if (isQuietReply(b)) return false;
  return b.type === "board" || (["agent", "card", "widget", "outputs"].includes(b.type) && (!b.item?.live || b.explicit));
}

type Reply = { el: HTMLElement; ts: number; id: string };

// One marker per visit. Keep its timestamp separate from the acknowledged
// watermark so reaching the end doesn't move the reader's starting point.
export function createUnread(state: AppState, transcript: ReconcilerController, scroll: ScrollController,
  post: (msg: Record<string, unknown>) => void) {
  const marker = document.createElement("div");
  marker.className = "unread-sep";
  marker.setAttribute("role", "separator");
  let tracking = false;
  let since: number | undefined;
  let acknowledged: number | undefined;
  let pendingLanding = false;
  let replies: Reply[] = [];
  let timer = 0, frame = 0;
  // An entrance can start at zero height. In a short chat the body stays
  // viewport-sized throughout, so only the reply itself reports its growth.
  const tailSize = new ResizeObserver(schedule);
  // A loaded card can be the same height as its placeholder.
  const cardReady = new MutationObserver(schedule);
  // Observe the initial unread range independently of the visible tail.
  // A card can grow past the viewport before the first visibility check.
  const landingReady = new MutationObserver(land);
  function cancelLanding() {
    landingReady.disconnect();
    pendingLanding = false;
  }
  function pause() {
    clearTimeout(timer);
    timer = 0;
  }
  function reset() {
    pause();
    tailSize.disconnect();
    cardReady.disconnect();
    cancelAnimationFrame(frame);
    frame = 0;
    marker.remove();
    replies = [];
    tracking = false;
    since = acknowledged = undefined;
    cancelLanding();
    scroll.setUnreadCount(0);
  }
  function active() {
    const html = document.documentElement;
    return state.screen === "chat" && !document.hidden && !html.matches(".window-blurred, .host-hidden") &&
      !state.loading && !state.refreshing && !state.linkDown && !scroll.isArriving() && !document.querySelector("dialog[open]");
  }
  function acknowledge() {
    const tail = replies.at(-1);
    if (!tail || tail.ts <= (acknowledged ?? 0) || !state.sessionId) return;
    acknowledged = tail.ts;
    tailSize.disconnect();
    cardReady.disconnect();
    scroll.setUnreadCount(0);
    post({ action: "markReadReached", sessionId: state.sessionId, ts: tail.ts });
  }
  function visible() {
    cardReady.disconnect();
    const tail = replies.at(-1);
    if (!tail?.el.isConnected || !active()) return false;
    const rect = tail.el.getBoundingClientRect();
    const top = scroll.getSafeTop();
    if (!rect.height || rect.bottom <= top || rect.bottom > scroll.readableBottom() + 1) return false;
    // Wait for the visible part of the conversation, including cards above
    // a short final reply. Offscreen history may be loaded lazily.
    for (let i = replies.length - 1; i >= 0; i--) {
      const el = replies[i].el;
      if (el.getBoundingClientRect().bottom <= top) break;
      const placeholder = el.querySelector("[data-read-pending]");
      if (placeholder) {
        cardReady.observe(placeholder, { attributeFilter: ["data-read-pending"] });
        return false;
      }
    }
    return true;
  }
  function check() {
    frame = 0;
    if (!replies.length || replies.at(-1)!.ts <= (acknowledged ?? 0)) return;
    if (pendingLanding && !scroll.isStickToBottom()) cancelLanding();
    if (!visible()) {
      pause();
      const bottom = scroll.readableBottom();
      const ids = new Set<string>();
      for (let i = replies.length - 1; i >= 0 && replies[i].el.getBoundingClientRect().bottom > bottom + 1; i--) {
        ids.add(replies[i].id);
      }
      scroll.setUnreadCount(ids.size);
    } else if (!timer) {
      scroll.setUnreadCount(0);
      timer = window.setTimeout(() => {
        timer = 0;
        if (visible()) acknowledge();
      }, 600);
    }
  }
  function schedule() {
    if (!tracking || !replies.length || replies.at(-1)!.ts <= (acknowledged ?? 0)) return;
    if (timer && !active()) pause();
    if (!frame) frame = requestAnimationFrame(check);
  }
  function update() {
    if (!tracking || state.loading || state.refreshing) return;
    const prev = replies.at(-1);
    replies = [];
    let first: HTMLElement | undefined;
    for (const b of transcript.getLastBlocks()) {
      const ts = b.item?.ts ?? b.items?.at(-1)?.ts ?? 0;
      if (!reply(b) || !ts || ts <= (since ?? acknowledged ?? 0)) continue;
      const el = transcript.blockNodes.get(b.id)?.el;
      if (!el) continue;
      const source = el.previousElementSibling;
      first ??= source instanceof HTMLElement && source.dataset.blockType === "ref-source" ? source : el;
      // A message can render a bubble and an attached card or file.
      if (ts > (acknowledged ?? 0)) replies.push({ el, ts, id: b.msgId || b.item?.msgId || b.headId || b.id });
    }
    // A host can opt in while opening a fully read conversation. Only later
    // replies should start a dwell timer, never that first history snapshot.
    const tail = replies.at(-1);
    if (acknowledged === undefined) {
      acknowledged = tail?.ts ?? 0;
      replies = [];
      return;
    }
    if (tail?.el !== prev?.el || tail?.ts !== prev?.ts) {
      pause();
      tailSize.disconnect();
      if (tail) tailSize.observe(tail.el);
    }
    if (since === undefined && tail && (!scroll.isStickToBottom() || !active())) since = acknowledged;
    if (since !== undefined && first) {
      const label = t("New");
      if (marker.textContent !== label) {
        marker.textContent = label;
        marker.setAttribute("aria-label", label);
      }
      if (marker.nextElementSibling !== first) first.before(marker);
    } else marker.remove();
    if (!tail) scroll.setUnreadCount(0);
    else schedule();
  }
  function land() {
    if (!pendingLanding || !marker.isConnected || state.loading || state.refreshing) return;
    if (!scroll.isStickToBottom()) return cancelLanding();
    landingReady.disconnect();
    const y = marker.getBoundingClientRect().top + scrollY - scroll.getSafeTop() - 16;
    if (scroll.contentHeight() - innerHeight > Math.max(0, y) + 1) {
      scroll.jumpTo(y);
      scroll.setBelowUnread(true);
      scroll.syncBackBottom();
    } else {
      // A short placeholder doesn't tell us whether the whole reply fits.
      let waiting = false;
      for (const { el } of replies) {
        const card = el.querySelector("[data-read-pending]");
        if (card) {
          landingReady.observe(card, { attributeFilter: ["data-read-pending"] });
          waiting = true;
        }
      }
      if (waiting) return;
    }
    pendingLanding = false;
    schedule();
  }
  function setBoundary(ts?: number, landOnOpen = true) {
    if (tracking && (ts === since || ts === undefined)) return;
    reset();
    tracking = true;
    if (typeof ts === "number" && Number.isFinite(ts) && ts >= 0) {
      since = acknowledged = ts;
      pendingLanding = landOnOpen;
    }
  }
  for (const event of ["scroll", "resize", "focus", "pageshow", "swarm:dock"]) window.addEventListener(event, schedule, { passive: true });
  document.addEventListener("visibilitychange", schedule);
  document.addEventListener("close", schedule, true);
  document.addEventListener("toggle", schedule, true);
  new ResizeObserver(schedule).observe(document.body);
  return {
    reset, setBoundary, update, land, schedule, cancelLanding,
    sent() {
      if (!tracking || !active()) return;
      acknowledge();
      pause();
      marker.remove();
      since = undefined;
      cancelLanding();
      replies = [];
      scroll.setUnreadCount(0);
    },
  };
}
