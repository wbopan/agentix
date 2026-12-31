import { useEffect, useRef, useState } from "react";
import type { DecisionAnswer, LiveDecision } from "@agentix/protocol";
import { InteractiveCard, type CardRenderCtx } from "./Cards";
import { FoldingCard } from "./FoldingCard";
import { L, sameOriginFetchUrl } from "./format";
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
    const res = await fetch(path(id), { method: "POST", headers: { "Content-Type": "application/json" }, body: payload });
    if (!res.ok) throw new Error("Decision answer rejected");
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

function Decision({ d, ctx }: { d: LiveDecision; ctx: CardRenderCtx }) {
  const [expanded, expand] = useState(false);
  const [draft, edit] = useState("");
  const [busy, pending] = useState(false);
  const [failed, fail] = useState(false);
  const [showAnswer, reveal] = useState(false);
  const { lang } = ctx;
  const options = d.card_design.options ?? [];
  const open = d.status === "open" || (d.status === "withdrawn" && expanded);
  const ref = d.answer_message_id;
  const quote = useRef<HTMLQuoteElement>(null);
  useEffect(() => {
    if (showAnswer) quote.current?.scrollIntoView({ block: "nearest" });
  }, [showAnswer]);
  const submit = async (input: DecisionAnswer) => {
    pending(true);
    fail(false);
    try {
      await answer(ctx, d.message_id, input);
    } catch {
      fail(true);
    } finally {
      window.dispatchEvent(new CustomEvent("decisionChanged", { detail: d.message_id }));
      pending(false);
    }
  };
  const markdown = (text: string) => <div className="icard-section-body md" dangerouslySetInnerHTML={{ __html: window.SwarmMarkdown.render(text) }} />;
  const label = d.chose == null ? L(lang, "Answered in chat", "已在聊天中回复") : options[d.chose]?.label;
  const withdrawn = d.status === "withdrawn";
  return <FoldingCard open={open} trackFold={ctx.trackFold} className="icard decision live-decision" data-card-msg={d.message_id}>
    <div className="icard-date-eyebrow">@{d.owner}</div>
    {open ? <>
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
            <span className="icard-radio-head"><span className="icard-radio-label">{o.label}</span>
              {o.id === d.card_design.pick_button_id && <span className="icard-rec-pill">{L(lang, "Recommended", "推荐")}</span>}
            </span>
            {o.line && <span className="icard-radio-conseq">{o.line}</span>}
            {(["pro", "con", "warn"] as const).map((kind, j) => o[kind] &&
              <span key={kind} className={`icard-note-tag kind-${kind}`}>{["+", "−", "!"][j]} {o[kind]}</span>)}
          </span>
        </button>)}
      </div>
      {d.allow_custom_reply && <div className="icard-actions">
        <textarea rows={1} placeholder={L(lang, "Write a reply", "自定义回复")} value={draft}
          onChange={e => edit(e.target.value)} disabled={busy} />
        <button type="button" className="icard-btn primary" disabled={busy || !draft.trim()}
          onClick={() => submit({ text: draft.trim() })}>{L(lang, "Send", "发送")}</button>
      </div>}
      {failed && <span role="alert">{L(lang, "Could not confirm reply. Check the card and try again.", "未能确认回复，请核对卡片后重试。")}</span>}
    </> : <>
      <strong>{d.question}</strong>
      {withdrawn ? <button type="button" className="icard-btn default" onClick={() => expand(true)}>
        {L(lang, "Withdrawn. Answer anyway", "已撤回，仍要回答")}
      </button> : d.status === "revised" ? <span>{L(lang, "Superseded", "已被新版替代")} {d.revised_by}</span> :
        <div>
          {d.status === "closed_by_agent" && L(lang, "Agent note ", "助手记录 ")}
          {ref && <a href={"#" + ref} onClick={e => {
            e.preventDefault();
            const target = document.querySelector<HTMLElement>(`[data-message-ref="${CSS.escape(ref)}"]`);
            if (target) target.scrollIntoView({ block: "center" });
            else reveal(!showAnswer);
          }}>{label} {ref}</a>}
          {showAnswer && <blockquote ref={quote} data-answer-ref={ref}>{d.answer_text}</blockquote>}
        </div>}
    </>}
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
    let observed = false;
    const observer = new IntersectionObserver(entries => {
      visible = entries[entries.length - 1].isIntersecting;
      if (!visible) historyReads.delete(read);
      else if (observed || !eager) resume();
      observed = true;
    });
    observer.observe(container.current!);
    document.addEventListener("visibilitychange", resume);
    window.addEventListener("decisionChanged", changed);
    const unsubscribe = subscribeStandalone();
    return () => {
      disposed = true;
      historyReads.delete(read);
      request?.abort();
      clearTimeout(timer);
      observer.disconnect();
      document.removeEventListener("visibilitychange", resume);
      window.removeEventListener("decisionChanged", changed);
      unsubscribe?.();
    };
  }, [id, sources, attempt]);
  return <>
    {daySep && <div className="time-sep">{daySep}</div>}
    <div className="decision-stack" ref={container}>
      {cards?.map(d => <Decision key={d.message_id} d={d} ctx={ctx} />)}
      {cards?.length === 0 && block.card && <InteractiveCard block={block} ctx={ctx} />}
      {failed ? <div role="alert">
        {L(ctx.lang, "Decision unavailable", "暂时无法读取决策")}{" "}
        <button type="button" className="icard-btn default" onClick={() => { fail(false); retry(n => n + 1); }}>
          {L(ctx.lang, "Retry", "重试")}
        </button>
      </div> : (!cards || (!cards.length && !block.card)) && <span className="spinner sm" role="status" aria-label={L(ctx.lang, "Loading decision", "正在加载决策")} />}
    </div>
  </>;
}
