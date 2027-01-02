import { useEffect, useRef, useState } from "react";
import type { DecisionAnswer, LiveDecision } from "@agentix/protocol";
import { CheckSvg, ChevSvg, InteractiveCard, type CardRenderCtx } from "./Cards";
import { FoldingCard } from "./FoldingCard";
import { draftStore } from "./draft-store";
import { formatCardRelative, formatClock, L, parseCardPress, sameOriginFetchUrl } from "./format";
import { withRequestTimeout } from "./local-request";
import type { ChatBlock } from "./types";

const path = (id: string) => sameOriginFetchUrl("/v1/decisions/" + id);

// Embedded transcripts share their shell's socket or native SSE stream.
// Standalone browser transcripts have no host to forward those events.
let feed: EventSource | undefined;
let subscribers = 0;
function subscribeStandalone() {
  if (window !== window.top || !/^https?:$/.test(location.protocol)) return;
  if (!feed) {
    feed = new EventSource("/v1/events");
    feed.onmessage = event => {
      const change = JSON.parse(event.data);
      if (change.type === "decision" || change.type === "reset") {
        window.dispatchEvent(new CustomEvent("decisionChanged", { detail: change.id }));
      }
    };
  }
  subscribers++;
  return () => {
    if (--subscribers === 0) {
      feed?.close();
      feed = undefined;
    }
  };
}

async function answer(ctx: CardRenderCtx, id: string, input: DecisionAnswer) {
  const payload = JSON.stringify(input);
  if (location.protocol !== "swarm:") {
    const res = await withRequestTimeout(15_000, signal => fetch(path(id), {
      method: "POST", headers: { "Content-Type": "application/json" }, body: payload, signal,
    }));
    if (!res.ok) throw new Error(res.status >= 400 && res.status < 500 ? "Rejected" : "Unconfirmed");
    return;
  }
  // WebKit can drop POST bodies for custom schemes. Send through the native host.
  await new Promise<void>((resolve, reject) => {
    const requestId = Array.from(crypto.getRandomValues(new Uint32Array(4))).join("-");
    const finish = (ok: boolean) => {
      clearTimeout(timer);
      window.removeEventListener("decisionResult", receive);
      if (ok) resolve(); else reject();
    };
    const receive = (event: Event) => {
      const detail = (event as CustomEvent).detail;
      if (detail.requestId === requestId) finish(detail.ok);
    };
    const timer = setTimeout(() => finish(false), 15000);
    window.addEventListener("decisionResult", receive);
    ctx.postToSwift({ action: "decisionAnswer", requestId, id, payload });
  });
}

const REPLY_PREFIX_RE = /^Reply to card msg_\d+:\s*/;

function cleanDecisionAnswer(raw?: string): string {
  const trimmed = String(raw || "").trim();
  if (!trimmed || parseCardPress(trimmed)) return "";
  return trimmed.replace(REPLY_PREFIX_RE, "").trim();
}

const MutedDotSvg = () => (
  <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
    <circle cx="8" cy="8" r="6" stroke="currentColor" strokeWidth="1.4" opacity=".65" />
    <path d="M5.5 8h5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
  </svg>
);

function Decision({ d, ctx, ts, previous }: {
  d: LiveDecision; ctx: CardRenderCtx; ts?: number; previous?: string;
}) {
  const store = draftStore<string>(ctx.draftScope, ctx.sessionId, "decision", d.message_id);
  const [earlier] = useState(() => previous && draftStore<string>(ctx.draftScope, ctx.sessionId, "decision", previous).read());
  const [deferred, defer] = useState(false);
  const [expanded, expand] = useState(false);
  const [draft, edit] = useState(() => { const saved = store.read(); return typeof saved === "string" ? saved : ""; });
  const [busy, pending] = useState(false);
  const sending = useRef(false);
  const [failed, fail] = useState<"rejected" | "unknown" | null>(null);
  const [showAnswer, reveal] = useState(false);
  const { lang } = ctx;
  const options = d.card_design.options ?? [];
  const open = d.status === "open" || (d.status === "withdrawn" && expanded);
  const ref = d.answer_message_id;
  useEffect(() => {
    if (d.status !== "open" && d.status !== "withdrawn" && d.status !== "revised") store.write();
    // A polling response can arrive while an answer is still in flight.
    if (!sending.current) pending(false);
  }, [d]);
  const custom = draft.trim();
  const tooLong = new TextEncoder().encode(custom).length > 8192;
  const text = (value: string, interactive = true) =>
    <span dangerouslySetInnerHTML={{ __html: ctx.agentTextHtml(value, { interactive }) }} />;
  const quote = useRef<HTMLQuoteElement>(null);
  useEffect(() => {
    if (showAnswer && quote.current) ctx.revealCardTarget(quote.current);
  }, [showAnswer]);
  const submit = async (input: DecisionAnswer) => {
    if (busy || sending.current) return;
    ctx.onReply();
    sending.current = true;
    pending(true);
    fail(null);
    try {
      await answer(ctx, d.message_id, input);
      store.write();
    } catch (error) {
      fail(error instanceof Error && error.message === "Rejected" ? "rejected" : "unknown");
    } finally {
      // Stay locked until a fresh view confirms whether the reply landed.
      sending.current = false;
      window.dispatchEvent(new CustomEvent("decisionChanged", { detail: d.message_id }));
    }
  };
  const markdown = (text: string) => <div className="icard-section-body md" dangerouslySetInnerHTML={{ __html: window.SwarmMarkdown.render(text) }} />;
  const chosenLabel = d.chose == null ? "" : (options[d.chose]?.label || "");
  const cleanAnswer = cleanDecisionAnswer(d.answer_text);
  const withdrawn = d.status === "withdrawn";
  const revised = d.status === "revised";
  const settled = !open;
  const selfOwner = ctx.isSelfOwner(d.owner);
  const ownerIcon = selfOwner ? "" : ctx.ownerIconHtml(d.owner);
  const clock = ts ? formatClock(ts) : "";
  const pillAnswer = withdrawn
    ? L(lang, "Withdrawn", "已撤回")
    : revised
      ? L(lang, "Updated", "已更新为新版")
      : chosenLabel || cleanAnswer || L(lang, "Answered in chat", "已在聊天中回复");
  const canJumpReply = Boolean(ref && !withdrawn && !revised && (d.status !== "answered_tap" || Boolean(cleanAnswer)));
  return <FoldingCard open={open && !deferred} trackFold={ctx.trackFold}
    className={`icard decision live-decision${settled ? " is-settled" : ""}`} data-card-msg={d.message_id}
    onKeyDown={e => {
      if (e.nativeEvent.isComposing || e.repeat || !open || deferred || busy) return;
      if (e.target instanceof HTMLTextAreaElement) {
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          e.target.blur();
        }
        if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
          e.preventDefault();
          e.stopPropagation();
          if (custom && !tooLong) void submit({ text: custom });
        }
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const buttons = [...e.currentTarget.querySelectorAll<HTMLButtonElement>(".icard-radio")];
      const i = buttons.indexOf(e.target as HTMLButtonElement);
      const next = /^[1-4]$/.test(e.key) ? Number(e.key) - 1 :
        e.key === "ArrowDown" ? i + 1 : e.key === "ArrowUp" ? i - 1 : -1;
      if (buttons[next]) { e.preventDefault(); buttons[next].focus(); }
    }}>
    {!settled && <div className="icard-date-eyebrow decision-meta"><span dangerouslySetInnerHTML={{ __html: ctx.ownerHtml(d.owner) }} />
      {open && previous && <span>{L(lang, "Updated", "已更新")}</span>}
      {open && ts && Date.now() / 1000 - ts > 60 ? <time title={new Date(ts * 1000).toLocaleString()}>{formatCardRelative(ts * 1000, lang)}</time> : null}
    </div>}
    {open && deferred ? <strong className="decision-preview">{text(d.question)}</strong> : open ? <>
      {d.card.blocks.map((b, i) => "text" in b && typeof b.text === "string" ?
        <div key={i} className={b.type === "context" ? "icard-sub" : b.text === d.question ? "decision-question" : ""}>
          {markdown(b.text)}
        </div> : null)}
      {d.see_more && <details><summary>{L(lang, "See more", "查看更多")}</summary>{markdown(d.see_more)}</details>}
      <div className="icard-radios is-decision">
        {options.map((o, i) => <button key={o.id} type="button" className="icard-radio is-decision"
          disabled={busy} onClick={() => submit({ chose: i })}>
          <span className="icard-decision-key">{String.fromCharCode(65 + i)}</span>
          <span className="icard-radio-content">
            <span className="icard-radio-head"><span className="icard-radio-label">{text(o.label, false)}</span>
              {o.id === d.card_design.pick_button_id && <span className="icard-rec-pill">{L(lang, "Recommended", "推荐")}</span>}
            </span>
            {o.line && <span className="icard-radio-conseq">{text(o.line, false)}</span>}
            {(o.pro || o.con || o.warn) && <span className="icard-radio-tags">
              {(["pro", "con", "warn"] as const).map((kind, j) => o[kind] &&
                <span key={kind} className={`icard-note-tag kind-${kind}`}>
                  <span className="icard-note-sign" aria-hidden="true">{["+", "−", "!"][j]}</span>{text(o[kind], false)}
                </span>)}
            </span>}
          </span>
        </button>)}
      </div>
      {typeof earlier === "string" && earlier && !draft && <details className="decision-previous">
        <summary>{L(lang, "Unsent reply to the previous question", "上一版问题的未发送回复")}</summary>
        <blockquote>{earlier}</blockquote>
        {d.allow_custom_reply && <button className="icard-btn default" disabled={busy}
          onClick={() => { edit(earlier); store.write(earlier); }}>{L(lang, "Use this reply", "使用此回复")}</button>}
      </details>}
      {d.allow_custom_reply && <div className="icard-actions">
        <textarea rows={1} aria-label={L(lang, "Write a reply", "自定义回复")} placeholder={L(lang, "Write a reply", "自定义回复")} value={draft}
          onChange={e => { edit(e.target.value); store.write(e.target.value || undefined); }} disabled={busy} />
        <button type="button" data-card-submit="" className="icard-btn primary" disabled={busy || tooLong || !custom}
          onClick={() => submit({ text: draft.trim() })}>{L(lang, "Send", "发送")}</button>
      </div>}
      {tooLong && <span role="alert">{L(lang, "Maximum 8192 UTF-8 bytes", "回复不能超过 8192 字节")}</span>}
      {failed && <span role="alert">{failed === "rejected" ? L(lang, "Reply rejected. Check the options.", "回复未被接受，请核对选项。") :
        L(lang, "Could not confirm reply. Check the card before trying again.", "未能确认回复，请核对卡片后重试。")}</span>}
    </> : <details className="decision-receipt">
      <summary className="decision-pill">
        <span className={`decision-pill-ico ${withdrawn || revised ? "is-muted" : "is-ok"}`}>
          {withdrawn || revised ? <MutedDotSvg /> : <CheckSvg />}
        </span>
        {ownerIcon && <span className="decision-pill-who" title={ctx.agentNames("@" + d.owner)}
          dangerouslySetInnerHTML={{ __html: ownerIcon }} />}
        <span className="decision-pill-body">
          {d.status === "closed_by_agent" && <span className="decision-pill-prefix">{L(lang, "Agent note", "助手记录")}</span>}
          <span className="decision-pill-ans">{text(pillAnswer, false)}</span>
          <span className="decision-pill-sep" aria-hidden="true">·</span>
          <span className="decision-pill-q">{text(d.question, false)}</span>
        </span>
        <span className="decision-pill-chev"><ChevSvg /></span>
      </summary>
      <div className="decision-receipt-body">
        {!selfOwner && <div className="decision-receipt-meta">
          <span dangerouslySetInnerHTML={{ __html: ctx.ownerHtml(d.owner) }} />
          {clock && <time className="decision-receipt-time">{clock}</time>}
        </div>}
        <div className="decision-receipt-q-row">
          <div className="decision-receipt-q">{text(d.question)}</div>
          {selfOwner && clock && <time className="decision-receipt-time">{clock}</time>}
        </div>
        {options.length > 0 && <div className="decision-receipt-opts">
          {options.map((o, i) => <div key={o.id} className={`decision-receipt-opt${i === d.chose ? " is-chosen" : ""}`}>
            <span className="decision-receipt-mark" aria-hidden="true">{i === d.chose ? "✓" : ""}</span>
            <span>{text(o.label)}</span>
          </div>)}
        </div>}
        {cleanAnswer && !showAnswer && (d.chose == null || cleanAnswer !== chosenLabel) &&
          <div className="decision-receipt-answer">{text(cleanAnswer)}</div>}
        {revised && draft && <blockquote className="decision-answer-quote">{draft}</blockquote>}
        {withdrawn && <div className="decision-receipt-actions">
          <button type="button" className="icard-btn default" onClick={() => expand(true)}>
            {L(lang, "Answer anyway", "仍要回答")}
          </button>
        </div>}
        {canJumpReply && <div className="decision-receipt-actions">
          <button type="button" className="decision-jump-btn" data-answer-ref={ref} onClick={() => {
            if (!ctx.scrollToItem(ref!)) reveal(v => !v);
          }}>{L(lang, "View reply", "查看原消息")}</button>
        </div>}
        {showAnswer && cleanAnswer && <blockquote ref={quote} className="decision-answer-quote" data-answer-ref={ref}>
          {text(cleanAnswer)}
        </blockquote>}
      </div>
    </details>}
    {open && <button className="decision-later" type="button" aria-expanded={!deferred} disabled={busy} onClick={() => defer(!deferred)}>
      {deferred ? L(lang, "Resume", "继续回答") : L(lang, "Not now", "稍后回答")}
    </button>}
  </FoldingCard>;
}

// Leave connections available for new cards, replies and the transcript itself.
// A queued historical read can disappear before a slot opens.
const historyReads = new Set<() => Promise<void>>();
let activeReads = 0;
function drainHistory() {
  for (const read of historyReads) {
    if (activeReads >= 3) break;
    historyReads.delete(read);
    activeReads++;
    void read().finally(() => {
      activeReads--;
      drainHistory();
    });
  }
}

export function DecisionStack({ block, ctx, daySep }: { block: ChatBlock; ctx: CardRenderCtx; daySep?: string }) {
  const [cards, setCards] = useState<LiveDecision[]>();
  const [failed, fail] = useState(false);
  const [attempt, retry] = useState(0);
  const container = useRef<HTMLDivElement>(null);
  const revisions = useRef(new Map<string, string>());
  const id = block.msgId!;
  // Re-read revised projections without remounting sibling reply editors.
  const sources = block.decisionIds!.join(",");
  useEffect(() => {
    let disposed = false;
    let visible = false;
    let request: AbortController | undefined;
    let timer: ReturnType<typeof setTimeout>;
    let current = cards;
    const changes = new Set<string | undefined>();
    const active = () => !current || current.some(d => d.status === "open" || d.status === "withdrawn");
    const read = async () => {
      clearTimeout(timer);
      const controller = request = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 15000);
      changes.clear();
      try {
        const res = await fetch(path(id), { cache: "no-store", signal: controller.signal });
        if (!res.ok) throw new Error();
        const next: LiveDecision[] = await res.json();
        if (disposed || request !== controller) return;
        if (!Array.isArray(next)) throw new Error();
        for (const [i, card] of next.entries()) {
          const prior = current?.[i];
          // The server replaces the ID of a revised question in the same
          // projection slot. Offer the old text separately, never submit it.
          if (prior && current?.length === next.length && prior.owner === card.owner &&
              !next.some(d => d.message_id === prior.message_id) && !current.some(d => d.message_id === card.message_id)) {
            revisions.current.set(card.message_id, prior.message_id);
          }
        }
        current = next;
        setCards(next);
        fail(!next.length && !block.card);
      } catch {
        if (disposed || request !== controller) return;
        current = undefined;
        fail(true);
      } finally {
        clearTimeout(timeout);
        if (request === controller) request = undefined;
      }
      // A projection can be revised during a read. Match against the IDs
      // actually returned, and reconcile at most once for this batch of events.
      if (current && (changes.has(undefined) || current.some(d => changes.has(d.message_id)))) {
        enqueue();
      } else if (active()) {
        timer = setTimeout(resume, current ? 30000 : 3000);
      }
    };
    const enqueue = () => {
      if (disposed || request) return;
      historyReads.add(read);
      drainHistory();
    };
    const resume = () => { if (visible && !document.hidden && active()) enqueue(); };
    const changed = (event: Event) => {
      const source = (event as CustomEvent).detail || undefined;
      // A receipt or revision supersedes an older snapshot. Do not queue
      // it behind slow historical reads, even during the initial lookup.
      if (source && (current?.some(d => d.message_id === source) || (request && block.decisionIds?.includes(source)))) {
        historyReads.delete(read);
        request?.abort();
        void read();
      } else if (request) changes.add(source);
      else if (!source && current && active()) enqueue();
    };
    // A new projection can arrive before the host reveals the transcript.
    // It must not wait for an intersection or sit behind historical reads.
    const eager = block.newestDecision || attempt > 0;
    if (eager) void read();
    // An explicitly searched page may never intersect the viewport. Use
    // the same bounded queue and withdraw offscreen work when Find moves on.
    const stack = container.current!;
    let search: AbortSignal | undefined;
    const stopSearch = () => {
      search = undefined;
      if (!visible) historyReads.delete(read);
    };
    const find = (event: Event) => {
      if (current || request || search) return;
      search = (event as CustomEvent<AbortSignal>).detail;
      search.addEventListener("abort", stopSearch, { once: true });
      enqueue();
    };
    stack.addEventListener("findDecision", find);
    let observed = false;
    const observer = new IntersectionObserver(entries => {
      visible = entries[entries.length - 1].isIntersecting;
      if (!visible && !search) historyReads.delete(read);
      else if (observed || !eager) resume();
      observed = true;
    });
    observer.observe(stack);
    document.addEventListener("visibilitychange", resume);
    window.addEventListener("decisionChanged", changed);
    const unsubscribe = subscribeStandalone();
    return () => {
      disposed = true;
      historyReads.delete(read);
      request?.abort();
      clearTimeout(timer);
      observer.disconnect();
      stack.removeEventListener("findDecision", find);
      search?.removeEventListener("abort", stopSearch);
      document.removeEventListener("visibilitychange", resume);
      window.removeEventListener("decisionChanged", changed);
      unsubscribe?.();
    };
  }, [id, sources, attempt]);
  const waiting = !cards || (!cards.length && !block.card);
  return <>
    {daySep && <div className="time-sep">{daySep}</div>}
    <div className="decision-stack" ref={container} data-read-pending={waiting ? "" : undefined}>
      {cards?.map(d => <Decision key={d.message_id} d={d} ctx={ctx} ts={block.item?.ts} previous={revisions.current.get(d.message_id)} />)}
      {cards?.length === 0 && block.card && <InteractiveCard block={block} ctx={ctx} />}
      {failed ? <div role="alert">
        {L(ctx.lang, "Decision unavailable", "暂时无法读取决策")}{" "}
        <button type="button" className="icard-btn default" onClick={() => { fail(false); retry(n => n + 1); }}>
          {L(ctx.lang, "Retry", "重试")}
        </button>
      </div> : waiting && <span className="spinner sm" role="status" aria-label={L(ctx.lang, "Loading decision", "正在加载决策")} />}
    </div>
  </>;
}
