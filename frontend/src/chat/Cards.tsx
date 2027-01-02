// Live React 19 components for Interactive Block-kit Cards, Attached Outputs, Quick Replies,
// Question Cards (with native React state), Answered Cards, and Inline Artifact Cards.
import { Fragment, useEffect, useState, type CSSProperties, type ReactNode } from "react";
import { flushSync } from "react-dom";
import type { AgentHelpers } from "./agents";
import {
  artifactIcon, fileOutputSub, findCardButton, formatCardCountdown, formatCardRelative,
  formatClock, L, parseCardTimestampMs, type Lang,
} from "./format";
import type { AppState, AttachedOutput, ChatBlock, QuestionItem, QuestionOption, QuestionState } from "./types";
import type { TrackCardFold } from "./FoldingCard";

type CardMembers = Pick<AgentHelpers, "agentTextHtml" | "agentNames">;

// The shared renderer escapes prose before inserting known members.
// Inside a button the name is a label, never a second activation target.
export function cardText({ agentTextHtml }: CardMembers) {
  return (text = "", interactive = true) => text.includes("@")
    ? <span dangerouslySetInnerHTML={{ __html: agentTextHtml(text, { interactive }) }} /> : text;
}

export interface CardRenderCtx extends CardMembers {
  onReply: () => void;
  scrollToItem: (id: string) => boolean;
  revealCardTarget: (el: HTMLElement) => void;
  ownerHtml: (id: string) => string;
  ownerIconHtml: (id: string) => string;
  isSelfOwner: (id: string) => boolean;
  trackFold: TrackCardFold;
  draftScope: string;
  sessionId: string;
  lang: Lang;
  sym: (name: string, size?: number) => string;
  resolveMediaUrl: (url: string) => string;
  cachedImgDims: (url: string) => { w: number; h: number } | null;
  attSingleBox: (w: number, h: number) => { w: number; h: number } | null;
  localCardChoices: Map<string, string>;
  postToSwift: (message: Record<string, unknown>) => void;
}

const ATT_IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif|heic|heif|avif)(?:[?#].*)?$/i;

export const CheckSvg = () => (
  <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
    <circle cx="8" cy="8" r="7" fill="currentColor" opacity=".16" />
    <path d="M5 8.2L7.1 10.3L11.2 5.8" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);
const ClockSvg = () => (
  <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
    <circle cx="8" cy="8" r="6" stroke="currentColor" strokeWidth="1.4" />
    <path d="M8 4.8V8.2L10.3 9.6" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);
const FileSvg = () => (
  <svg width="17" height="17" viewBox="0 0 20 20" fill="none" aria-hidden="true">
    <path d="M5 2.5h6.5L15.5 6.5V17.5H5V2.5Z" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
    <path d="M11.5 2.5V6.5H15.5M7.5 10.5H13M7.5 13.5H11" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
  </svg>
);
const LinkSvg = () => (
  <svg width="17" height="17" viewBox="0 0 20 20" fill="none" aria-hidden="true">
    <path d="M8.5 11.5L11.5 8.5M7 13.5l-1.5 1.5a2.8 2.8 0 0 1-4-4L3 9.5M13 6.5l1.5-1.5a2.8 2.8 0 0 1 4 4L17 10.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
  </svg>
);
export const ChevSvg = () => (
  <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
    <path d="M6 3.5L10.5 8L6 12.5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);

function outputImageUrl(o: AttachedOutput, resolveMediaUrl: (u: string) => string): string {
  const ref = String(o?.ref || "").trim();
  if (!ref) return "";
  const isImg = o.kind === "image" || ATT_IMAGE_EXT_RE.test(ref);
  if (!isImg) return "";
  if (/^(https?:|swarm:|blob:|data:image\/)/i.test(ref)) return ref;
  const raw = ref.startsWith("/") ? `file://${ref}` : ref;
  const resolved = window.SwarmMarkdown?.safeUrl ? window.SwarmMarkdown.safeUrl(raw, "img") : "";
  return resolved ? resolveMediaUrl(resolved) : "";
}

function CardTime({ spec, lang }: { spec: Record<string, unknown>; lang: Lang }) {
  const ms = parseCardTimestampMs(spec);
  const style = String(spec.style || spec.mode || "clock").toLowerCase();
  const [, setTick] = useState(0);

  useEffect(() => {
    if (!ms || style !== "countdown" || Date.now() >= ms) return;
    const id = window.setInterval(() => {
      if (Date.now() >= ms) {
        window.clearInterval(id);
        setTick((t) => t + 1);
        return;
      }
      if (!document.hidden) setTick((t) => t + 1);
    }, 1000);
    return () => window.clearInterval(id);
  }, [ms, style]);

  if (!ms) return null;
  if (style === "countdown") {
    return (
      <span className="icard-time countdown" data-countdown-ts={ms}>
        <ClockSvg />
        <span>{formatCardCountdown(ms, lang)}</span>
      </span>
    );
  }
  const label = style === "relative" ? formatCardRelative(ms, lang) : formatClock(ms / 1000);
  return <span className={`icard-time${style === "relative" ? " relative" : ""}`}><span>{label}</span></span>;
}

function CardAccessory({ acc, answeredTone, ctx }: { acc: unknown; answeredTone: string; ctx: CardRenderCtx }) {
  if (!acc || typeof acc !== "object") return null;
  const a = acc as Record<string, unknown>;
  if (a.type === "badge") {
    const rawTone = String(a.tone || "");
    let tone = ["neutral", "positive", "negative", "attention"].includes(rawTone) ? rawTone : "neutral";
    let text = String(a.text || "").trim();
    if (answeredTone && tone === "attention") {
      tone = answeredTone === "danger" ? "negative" : "positive";
      text = answeredTone === "danger" ? L(ctx.lang, "Declined", "已退回") : L(ctx.lang, "Confirmed", "已确认");
    }
    if (!text) return null;
    return <span className={`icard-badge ${tone}`} dangerouslySetInnerHTML={{ __html: ctx.agentTextHtml(text, { interactive: false }) }} />;
  }
  if (a.type === "time") return <CardTime spec={a} lang={ctx.lang} />;
  return null;
}

export function InteractiveCard({ block, ctx, daySep }: { block: ChatBlock; ctx: CardRenderCtx; daySep?: string }) {
  const memberText = cardText(ctx);
  const names = ctx.agentNames;
  const card = (block.card || {}) as Record<string, unknown>;
  const blocks = Array.isArray(card.blocks) ? (card.blocks.slice(0, 12) as Record<string, unknown>[]) : [];
  const design = (block.cardDesign && typeof block.cardDesign === "object" ? block.cardDesign : {}) as Record<string, unknown>;
  const layout = String(design.layout || "").toLowerCase();
  const accent = String(design.accent || design.theme || "").toLowerCase();
  const isDecision = layout === "decision" || accent === "warn" || accent === "attention" || accent === "warm";
  const answersModeRaw = String(design.answers || "rows").toLowerCase();
  const answersMode = ["rows", "chips", "one_by_one", "buttons"].includes(answersModeRaw) ? answersModeRaw : "rows";
  const designDate = typeof design.date === "string" ? design.date.trim() : "";
  const answersHeading = typeof design.answers_heading === "string"
    ? design.answers_heading.trim()
    : (typeof design.answersHeading === "string" ? design.answersHeading.trim() : "");

  const receipt = block.receipt || null;
  const matchedBtn = receipt ? findCardButton(card, receipt.actionId, design, ctx.lang) : null;
  const answeredStyle = receipt ? (receipt.style || (matchedBtn && matchedBtn.style) || "default") : "";
  const answeredLabel = receipt ? (receipt.doneLabel || (matchedBtn && (matchedBtn.done_label || matchedBtn.doneLabel)) || receipt.label) : "";

  const bodyParts: ReactNode[] = [];
  const tailParts: ReactNode[] = [];
  let seenActions = false;

  if (designDate) {
    bodyParts.push(<div key="d-date" className="icard-date-eyebrow">{names(designDate)}</div>);
  }

  const sectionIndices = layout === "decision"
    ? blocks.reduce<number[]>((acc, b, idx) => {
        if (b && typeof b === "object" && String(b.type || "") === "section") acc.push(idx);
        return acc;
      }, [])
    : [];
  const decisionQuestionIdx = sectionIndices.length ? sectionIndices[sectionIndices.length - 1] : -1;

  blocks.forEach((b, idx) => {
    if (!b || typeof b !== "object") return;
    const type = String(b.type || "");
    if (type === "header") {
      const acc = b.accessory ? <CardAccessory acc={b.accessory} answeredTone={answeredStyle} ctx={ctx} /> : null;
      bodyParts.push(
        <div key={idx} className="icard-header">
          <div className="icard-title" dangerouslySetInnerHTML={{ __html: ctx.agentTextHtml(String(b.text || "")) }} />
          {acc ? <div className="icard-acc">{acc}</div> : null}
        </div>,
      );
    } else if (type === "section") {
      const acc = b.accessory ? <CardAccessory acc={b.accessory} answeredTone={answeredStyle} ctx={ctx} /> : null;
      const roleCls = layout === "decision"
        ? (idx === decisionQuestionIdx ? " is-decision-q" : " is-decision-ctx")
        : "";
      bodyParts.push(
        <div key={idx} className={`icard-section${roleCls}`}>
          <div className="icard-section-body md" dangerouslySetInnerHTML={{ __html: window.SwarmMarkdown.render(String(b.text || "")) }} />
          {acc ? <div className="icard-acc">{acc}</div> : null}
        </div>,
      );
    } else if (type === "fields") {
      const list = Array.isArray(b.fields) ? (b.fields.slice(0, 10) as Record<string, unknown>[]) : [];
      if (list.length) {
        bodyParts.push(
          <div key={idx} className="icard-fields">
            {list.map((f, fi) => {
              const k = String(f && (f.label ?? f.key ?? f.title) || "");
              const v = String(f && (f.value ?? f.text) || "");
              return (
                <div key={fi} className="icard-field">
                  <span className="icard-field-k">{memberText(k)}</span>
                  <span className="icard-field-v" dangerouslySetInnerHTML={{ __html: ctx.agentTextHtml(v) }} />
                </div>
              );
            })}
          </div>,
        );
      }
    } else if (type === "columns") {
      const cols = Array.isArray(b.columns) ? (b.columns.slice(0, 3) as Record<string, unknown>[]) : [];
      if (cols.length >= 2) {
        bodyParts.push(
          <div key={idx} className={`icard-columns cols-${cols.length}`}>
            {cols.map((c, ci) => {
              const lbl = String(c && (c.label ?? c.title) || "");
              const val = String(c && (c.value ?? c.text) || "");
              const cap = String(c && (c.caption ?? c.sub) || "");
              return (
                <div key={ci} className="icard-col">
                  <span className="icard-col-lbl">{memberText(lbl)}</span>
                  <span className="icard-col-val">{memberText(val)}</span>
                  {cap ? <span className="icard-col-cap">{memberText(cap)}</span> : null}
                </div>
              );
            })}
          </div>,
        );
      }
    } else if (type === "table") {
      const headers = Array.isArray(b.headers) ? b.headers.slice(0, 5) : [];
      const rows = Array.isArray(b.rows) ? b.rows.slice(0, 10) : [];
      if (headers.length) {
        bodyParts.push(
          <div key={idx} className="icard-table-wrap">
            <table className="icard-table">
              <thead><tr>{headers.map((h, hi) => <th key={hi}>{memberText(String(h ?? ""))}</th>)}</tr></thead>
              <tbody>
                {rows.map((r, ri) => (
                  <tr key={ri}>
                    {(Array.isArray(r) ? r.slice(0, headers.length) : []).map((cell: unknown, ci: number) => (
                      <td key={ci}>{memberText(String(cell ?? ""))}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>,
        );
      }
    } else if (type === "progress") {
      const rawVal = Number(b.value ?? b.current ?? b.percent ?? 0);
      const rawMax = Number(b.max ?? b.total ?? 100);
      const max = Number.isFinite(rawMax) && rawMax > 0 ? rawMax : 100;
      const pct = Math.max(0, Math.min(100, Math.round((Number.isFinite(rawVal) ? rawVal : 0) / max * 100)));
      const lbl = String(b.label || "").trim();
      bodyParts.push(
        <div key={idx} className="icard-progress">
          <div className="icard-progress-head">
            <span className="icard-progress-lbl">{memberText(lbl || `${pct}%`)}</span>
            <span className="icard-progress-val">{pct}%</span>
          </div>
          <div className="icard-progress-track">
            <div className={`icard-progress-fill${pct >= 100 ? " done" : ""}`} style={{ width: `${pct}%` }} />
          </div>
        </div>,
      );
    } else if (type === "route") {
      const legs = Array.isArray(b.legs) ? (b.legs.slice(0, 4) as Record<string, unknown>[]) : [];
      if (legs.length) {
        const carrier = String(b.carrier || b.operator || "").trim();
        const price = String(b.price || b.fare || "").trim();
        const hasDate = legs.some((l) => l && String(l.date || "").trim());
        const legEls = legs.map((l, li) => {
          const date = String(l?.date || "").trim();
          const from = String(l?.from || l?.origin || l?.place || "").trim();
          const to = String(l?.to || l?.destination || "").trim();
          const dep = String(l?.dep || l?.time || l?.depart || "").trim();
          const arr = String(l?.arr || l?.arrive || l?.end_time || "").trim();
          const dur = String(l?.duration || "").trim();
          const meta = String(l?.meta || "").trim();
          const stopsList = Array.isArray(l?.stops) ? l.stops.map((s) => String(s || "").trim()).filter(Boolean) : [];
          const stopCount = stopsList.length || (Number.isFinite(Number(l?.stops)) ? Math.max(0, Math.min(3, Number(l?.stops))) : 0);
          const stopNote = stopsList.length
            ? L(ctx.lang, `${stopsList.length} ${stopsList.length === 1 ? "stop" : "stops"}: ${stopsList.join(", ")}`, `${stopsList.length} 站：${stopsList.join("、")}`)
            : meta;
          if (!from && !to) return null;
          const dateLines = date.split("\n");
          return (
            <div key={li} className={`icard-route-leg${hasDate ? "" : " no-date"}`}>
              {hasDate ? (
                <div className="icard-route-date">
                  {dateLines.map((dl, di) => <Fragment key={di}>{di > 0 ? <br /> : null}{names(dl)}</Fragment>)}
                </div>
              ) : null}
              <div className="icard-route-end">
                {dep ? <div className="icard-route-time">{names(dep)}</div> : null}
                <div className="icard-route-place">{names(from)}</div>
              </div>
              <div className="icard-route-mid">
                <div className="icard-route-rail">
                  <div className="icard-route-dots">
                    <span className="icard-route-dot" />
                    {Array.from({ length: Math.min(stopCount, 3) }, (_, s) => <span key={s} className="icard-route-dot stop" />)}
                    <span className="icard-route-dot" />
                  </div>
                </div>
                {dur ? <div className="icard-route-dur">{names(dur)}</div> : null}
                {stopNote ? <div className="icard-route-meta">{names(stopNote)}</div> : null}
              </div>
              <div className="icard-route-end right">
                {arr ? <div className="icard-route-time">{names(arr)}</div> : null}
                <div className="icard-route-place">{names(to)}</div>
              </div>
            </div>
          );
        }).filter(Boolean);
        if (legEls.length) {
          bodyParts.push(
            <div key={idx} className="icard-route">
              {carrier || price ? (
                <div className="icard-route-top">
                  <span className="icard-route-carrier">{names(carrier)}</span>
                  <span className="icard-route-price">{names(price)}</span>
                </div>
              ) : null}
              {legEls}
            </div>,
          );
        }
      }
    } else if (type === "time") {
      const ms = parseCardTimestampMs(b);
      if (ms) {
        const lbl = String(b.label || "").trim();
        bodyParts.push(
          <div key={idx} className="icard-time-row">
            {lbl ? <span className="icard-time-label">{memberText(lbl)}</span> : null}
            <CardTime spec={b} lang={ctx.lang} />
          </div>,
        );
      }
    } else if (type === "divider") {
      bodyParts.push(<div key={idx} className="icard-divider" />);
    } else if (type === "context") {
      const ctxText = String(b.text || "").trim();
      if (ctxText) {
        const el = <div key={idx} className="icard-context" dangerouslySetInnerHTML={{ __html: ctx.agentTextHtml(ctxText) }} />;
        (seenActions ? tailParts : bodyParts).push(el);
      }
    } else if (type === "actions") {
      seenActions = true;
      if (receipt) {
        const toneCls = answeredStyle === "primary" ? " tone-primary" : answeredStyle === "danger" ? " tone-danger" : "";
        const clock = formatClock(receipt.ts || block.item?.ts);
        tailParts.push(
          <div key={idx} className={`icard-receipt${toneCls}`}>
            <span className="icard-receipt-left"><CheckSvg /><span dangerouslySetInnerHTML={{ __html: ctx.agentTextHtml(answeredLabel) }} /></span>
            {clock ? <span className="icard-receipt-time">{clock}</span> : null}
          </div>,
        );
      } else {
        const els = Array.isArray(b.elements) ? (b.elements.slice(0, 4) as Record<string, unknown>[]) : [];
        if (els.length) {
          tailParts.push(
            <div key={idx} className="icard-actions">
              {els.map((el, ei) => {
                const bid = String(el.id || "");
                const lbl = String(el.label || "");
                const doneLbl = String(el.done_label || el.doneLabel || lbl);
                const rawStyle = String(el.style || "");
                const style = ["default", "primary", "danger"].includes(rawStyle) ? rawStyle : "default";
                return (
                  <button key={bid || ei} className={`icard-btn ${style}`} type="button"
                    data-icard-msg={block.msgId} data-icard-action={bid} data-icard-label={lbl} data-icard-done={doneLbl} data-icard-style={style}>
                    <span dangerouslySetInnerHTML={{ __html: ctx.agentTextHtml(lbl, { interactive: false }) }} />
                  </button>
                );
              })}
            </div>,
          );
        }
      }
    }
  });

  const designOpts = Array.isArray(design.options)
    ? (design.options as Record<string, unknown>[]).filter((o) => o && typeof o === "object")
    : [];
  if (designOpts.length && !receipt) {
    const pickDefault = String(design.pick_button_id || design.pickButtonId || design.pick || "");
    const normOpts = designOpts.map((o, i) => ({
      id: String(o.button_id || o.button || o.id || `opt_${i + 1}`),
      label: String(o.label || o.title || o.text || ""),
      note: String(o.consequence || o.line || o.note || "").trim(),
      tradeoff: String(o.tradeoff || o.callout || "").trim(),
      notes: Array.isArray(o.notes)
        ? (o.notes as Record<string, unknown>[]).filter((n) => n && typeof n === "object" && n.text).map((n) => ({
            kind: String(n.kind || "note").toLowerCase(),
            text: String(n.text || "").trim(),
          }))
        : [],
    })).filter((o) => o.label);
    if (normOpts.length) {
      const savedId = block.msgId ? ctx.localCardChoices.get(block.msgId) : undefined;
      const activeIdx = Math.max(0, normOpts.findIndex((o) => o.id === savedId || (!savedId && o.id === pickDefault)));
      const active = normOpts[activeIdx] || normOpts[0];
      const recLabel = L(ctx.lang, "Recommended", "推荐");
      const confirmLbl = String(design.confirm_label || design.confirmLabel || L(ctx.lang, "Confirm", "就这个"));
      const dismissLbl = String(design.dismiss_label || design.dismissLabel || L(ctx.lang, "Later", "稍后再说"));

      if (answersHeading) {
        bodyParts.push(<div key="d-heading" className="icard-answers-heading">{memberText(answersHeading)}</div>);
      }

      if (answersMode === "buttons") {
        if (!seenActions) {
          seenActions = true;
          tailParts.push(
            <div key="d-btn-acts" className="icard-actions">
              {normOpts.slice(0, 4).map((o) => {
                const isPick = Boolean(pickDefault && o.id === pickDefault);
                const style = isPick ? "primary" : "default";
                return (
                  <button key={o.id} className={`icard-btn ${style}`} type="button"
                    data-icard-msg={block.msgId} data-icard-action={o.id}
                    data-icard-label={o.label} data-icard-done={L(ctx.lang, `Selected ${o.label}`, `已选择 ${o.label}`)}
                    data-icard-style={style}>
                    {memberText(o.label, false)}
                  </button>
                );
              })}
            </div>,
          );
        }
      } else if (answersMode === "one_by_one") {
        const prevIdx = (activeIdx - 1 + normOpts.length) % normOpts.length;
        const nextIdx = (activeIdx + 1) % normOpts.length;
        const isPick = Boolean(pickDefault && active.id === pickDefault);
        bodyParts.push(
          <div key="d-step" className="icard-stepper">
            <div className="icard-step-head">
              <div className="icard-step-title">
                <span dangerouslySetInnerHTML={{ __html: ctx.agentTextHtml(active.label, { interactive: false }) }} />
                {isPick ? <span className="icard-rec-pill">{recLabel}</span> : null}
              </div>
              {normOpts.length > 1 ? (
                <div className="icard-step-nav">
                  <button type="button" className="icard-radio icard-step-btn"
                    aria-label={L(ctx.lang, "Previous option", "上一个选项")}
                    data-icard-choice-msg={block.msgId} data-icard-choice-id={normOpts[prevIdx].id}>‹</button>
                  <span className="icard-step-count">{activeIdx + 1} / {normOpts.length}</span>
                  <button type="button" className="icard-radio icard-step-btn"
                    aria-label={L(ctx.lang, "Next option", "下一个选项")}
                    data-icard-choice-msg={block.msgId} data-icard-choice-id={normOpts[nextIdx].id}>›</button>
                </div>
              ) : null}
            </div>
            {active.note ? <div className="icard-step-note" dangerouslySetInnerHTML={{ __html: ctx.agentTextHtml(active.note) }} /> : null}
            {active.tradeoff ? (
              <div className="icard-callout">
                <strong>{L(ctx.lang, "Trade-off", "取舍")}</strong>
                <span style={{ display: "contents" }} dangerouslySetInnerHTML={{ __html: ctx.agentTextHtml(active.tradeoff) }} />
              </div>
            ) : null}
          </div>,
        );
        if (!seenActions) {
          tailParts.push(
            <div key="d-acts" className="icard-actions">
              <button className="icard-btn quiet" type="button" data-icard-msg={block.msgId} data-icard-action="dismiss"
                data-icard-label={dismissLbl} data-icard-done={L(ctx.lang, "Deferred", "已暂缓")} data-icard-style="default">{memberText(dismissLbl, false)}</button>
              <button className="icard-btn primary" type="button" data-icard-msg={block.msgId} data-icard-action={active.id}
                data-icard-label={active.label} data-icard-done={L(ctx.lang, `Selected ${active.label}`, `已选择 ${active.label}`)} data-icard-style="primary">{memberText(confirmLbl, false)}</button>
            </div>,
          );
        }
      } else if (answersMode === "chips") {
        bodyParts.push(
          <div key="d-chips" className="icard-chips" role="radiogroup">
            {normOpts.map((o) => {
              const isPick = Boolean(pickDefault && o.id === pickDefault);
              return (
                <button key={o.id} className="icard-radio icard-chip-opt" type="button" role="radio"
                  aria-checked={o.id === active.id ? "true" : "false"}
                  data-icard-choice-msg={block.msgId} data-icard-choice-id={o.id}
                  data-opt-label={o.label} data-opt-note={o.note} data-opt-tradeoff={o.tradeoff}>
                  <span dangerouslySetInnerHTML={{ __html: ctx.agentTextHtml(o.label, { interactive: false }) }} />
                  {isPick ? <span className="icard-rec-dot" aria-label={recLabel} /> : null}
                </button>
              );
            })}
          </div>,
        );
        if (active.note) bodyParts.push(<div key="d-sub" className="icard-sub" dangerouslySetInnerHTML={{ __html: ctx.agentTextHtml(active.note) }} />);
        if (active.tradeoff) {
          bodyParts.push(
            <div key="d-trade" className="icard-callout">
              <strong>{L(ctx.lang, "Trade-off", "取舍")}</strong>
              <span style={{ display: "contents" }} dangerouslySetInnerHTML={{ __html: ctx.agentTextHtml(active.tradeoff) }} />
            </div>,
          );
        }
        if (!seenActions) {
          tailParts.push(
            <div key="d-acts" className="icard-actions">
              <button className="icard-btn quiet" type="button" data-icard-msg={block.msgId} data-icard-action="dismiss"
                data-icard-label={dismissLbl} data-icard-done={L(ctx.lang, "Deferred", "已暂缓")} data-icard-style="default">{memberText(dismissLbl, false)}</button>
              <button className="icard-btn primary" type="button" data-icard-msg={block.msgId} data-icard-action={active.id}
                data-icard-label={active.label} data-icard-done={L(ctx.lang, `Selected ${active.label}`, `已选择 ${active.label}`)} data-icard-style="primary">{memberText(confirmLbl, false)}</button>
            </div>,
          );
        }
      } else {
        const inlineConsequence = layout === "decision";
        if (!inlineConsequence && active.note) {
          bodyParts.push(<div key="d-sub" className="icard-sub" dangerouslySetInnerHTML={{ __html: ctx.agentTextHtml(active.note) }} />);
        }
        if (active.tradeoff) {
          bodyParts.push(
            <div key="d-trade" className="icard-callout">
              <strong>{L(ctx.lang, "Trade-off", "取舍")}</strong>
              <span style={{ display: "contents" }} dangerouslySetInnerHTML={{ __html: ctx.agentTextHtml(active.tradeoff) }} />
            </div>,
          );
        }
        bodyParts.push(
          <div key="d-radios" className={`icard-radios${inlineConsequence ? " is-decision" : ""}`} role="radiogroup">
            {normOpts.map((o, oi) => {
              const isPick = Boolean(pickDefault && o.id === pickDefault);
              const letter = String.fromCharCode(65 + oi);
              return (
                <button key={o.id} className={`icard-radio${inlineConsequence ? " is-decision" : ""}`} type="button" role="radio"
                  aria-checked={o.id === active.id ? "true" : "false"}
                  data-icard-choice-msg={block.msgId} data-icard-choice-id={o.id}
                  data-opt-label={o.label} data-opt-note={o.note} data-opt-tradeoff={o.tradeoff}>
                  {inlineConsequence ? (
                    <span className="icard-decision-key">{letter}</span>
                  ) : (
                    <span className="icard-radio-ring" />
                  )}
                  <span className="icard-radio-content">
                    <span className="icard-radio-head">
                      <span className="icard-radio-label" dangerouslySetInnerHTML={{ __html: ctx.agentTextHtml(o.label, { interactive: false }) }} />
                      {isPick ? <span className="icard-rec-pill">{recLabel}</span> : null}
                    </span>
                    {inlineConsequence && o.note ? (
                      <span className="icard-radio-conseq" dangerouslySetInnerHTML={{ __html: ctx.agentTextHtml(o.note, { interactive: false }) }} />
                    ) : null}
                    {inlineConsequence && o.notes.length ? (
                      <span className="icard-radio-tags">
                        {o.notes.slice(0, 3).map((n, ni) => (
                          <span key={ni} className={`icard-note-tag kind-${n.kind}`}>{memberText(n.text, false)}</span>
                        ))}
                      </span>
                    ) : null}
                  </span>
                </button>
              );
            })}
          </div>,
        );
        if (!seenActions) {
          tailParts.push(
            <div key="d-acts" className="icard-actions">
              <button className="icard-btn quiet" type="button" data-icard-msg={block.msgId} data-icard-action="dismiss"
                data-icard-label={dismissLbl} data-icard-done={L(ctx.lang, "Deferred", "已暂缓")} data-icard-style="default">{memberText(dismissLbl, false)}</button>
              <button className="icard-btn primary" type="button" data-icard-msg={block.msgId} data-icard-action={active.id}
                data-icard-label={active.label} data-icard-done={L(ctx.lang, `Selected ${active.label}`, `已选择 ${active.label}`)} data-icard-style="primary">{memberText(confirmLbl, false)}</button>
            </div>,
          );
        }
      }
    }
  } else if (designOpts.length && receipt && !seenActions) {
    const toneCls = answeredStyle === "primary" ? " tone-primary" : answeredStyle === "danger" ? " tone-danger" : "";
    const clock = formatClock(receipt.ts || block.item?.ts);
    tailParts.push(
      <div key="d-rcpt" className={`icard-receipt${toneCls}`}>
        <span className="icard-receipt-left"><CheckSvg /><span dangerouslySetInnerHTML={{ __html: ctx.agentTextHtml(answeredLabel) }} /></span>
        {clock ? <span className="icard-receipt-time">{clock}</span> : null}
      </div>,
    );
  }

  return (
    <>
      {daySep ? <div className="time-sep">{daySep}</div> : null}
      <div className={`icard${isDecision ? " decision" : ""}${receipt ? " is-answered" : ""}`} data-card-msg={block.msgId}>
        {bodyParts.length ? <div className="icard-body">{bodyParts}</div> : null}
        {tailParts}
      </div>
    </>
  );
}

export function AttachedOutputs({ block, ctx }: { block: ChatBlock; ctx: CardRenderCtx }) {
  const list = Array.isArray(block.outputs) ? block.outputs : [];
  if (!list.length) return null;
  const imgs: { url: string; thumbUrl: string; title: string; hasTitle: boolean; ref: string; w: number; h: number }[] = [];
  const others: AttachedOutput[] = [];
  for (const o of list) {
    const imgUrl = outputImageUrl(o, ctx.resolveMediaUrl);
    if (imgUrl) {
      const ref = String(o.ref || "").trim();
      const base = ref.split(/[?#]/)[0].split("/").filter(Boolean).pop() || "Image";
      const thumbUrl = window.SwarmMarkdown?.fsThumbUrl ? window.SwarmMarkdown.fsThumbUrl(imgUrl) : imgUrl;
      imgs.push({
        url: imgUrl,
        thumbUrl,
        title: String(o.title || "").trim() || base,
        hasTitle: Boolean(String(o.title || "").trim()),
        ref,
        w: Number(o.w) || 0,
        h: Number(o.h) || 0,
      });
    } else {
      others.push(o);
    }
  }
  return (
    <>
      {imgs.length ? (
        <div className={`att-media-group ${imgs.length === 1 ? "single" : "grid"}`} data-att-media-urls={JSON.stringify(imgs.map((x) => x.url))}>
          {imgs.map((im, idx) => {
            const dims = imgs.length === 1 ? (im.w > 0 && im.h > 0 ? { w: im.w, h: im.h } : ctx.cachedImgDims(im.thumbUrl)) : null;
            const box = dims ? ctx.attSingleBox(dims.w, dims.h) : null;
            const tileStyle: CSSProperties | undefined = box ? { width: `min(${box.w}px, 100%)` } : undefined;
            const imgStyle: CSSProperties | undefined = box ? { aspectRatio: `${box.w} / ${box.h}` } : undefined;
            return (
              <button key={idx} className={`att-media-tile${box ? " sized" : ""}`} type="button" data-att-media-idx={idx} aria-label={im.title} style={tileStyle}>
                <img src={im.thumbUrl} alt={im.title} loading="lazy" data-att-img="1" style={imgStyle} />
                {im.hasTitle ? <span className="att-media-cap" dangerouslySetInnerHTML={{ __html: ctx.agentTextHtml(im.title, { interactive: false }) }} /> : null}
              </button>
            );
          })}
        </div>
      ) : null}
      {others.length ? (
        <div className="att-outputs">
          {others.map((o, idx) => {
            const kind = o.kind === "link" ? "link" : "file";
            const ref = String(o.ref || "").trim();
            let title = String(o.title || "").trim();
            let sub = ref;
            if (kind === "file") {
              const base = ref.split("/").filter(Boolean).pop() || ref;
              if (!title) title = base;
              sub = fileOutputSub(ref);
              return (
                <button key={idx} className="att-output-row is-file" type="button" data-open-file-path={ref}>
                  <span className="att-output-ico"><FileSvg /></span>
                  <span className="att-output-text">
                    <span className="att-output-title" dangerouslySetInnerHTML={{ __html: ctx.agentTextHtml(title, { interactive: false }) }} />
                    <span className="att-output-sub">{sub}</span>
                  </span>
                  <span className="att-output-chev"><ChevSvg /></span>
                </button>
              );
            }
            try {
              const u = new URL(ref);
              sub = u.host + (u.pathname && u.pathname !== "/" ? u.pathname : "");
              if (!title) title = u.host;
            } catch {
              if (!title) title = ref;
            }
            return (
              <a key={idx} className="att-output-row is-link" href={ref} target="_blank" rel="noopener noreferrer">
                <span className="att-output-ico"><LinkSvg /></span>
                <span className="att-output-text">
                  <span className="att-output-title" dangerouslySetInnerHTML={{ __html: ctx.agentTextHtml(title, { interactive: false }) }} />
                  <span className="att-output-sub">{sub}</span>
                </span>
                <span className="att-output-chev"><ChevSvg /></span>
              </a>
            );
          })}
        </div>
      ) : null}
    </>
  );
}

export function QuickReplies({ block, state, agents }: { block: ChatBlock; state: AppState; agents: CardMembers }) {
  const memberText = cardText(agents);
  const list = Array.isArray(block.replies) ? block.replies : [];
  if (!list.length) return null;
  const hint = state.fillReply ? L(state.lang, "Send reply / Insert text (⌥-click)", "发送回复 / 填入输入框（⌥ 点击）") :
    L(state.lang, "Send reply", "发送回复");
  return (
    <div className="qr-row">
      {list.map((r, i) => (
        <button key={i} className="qr-chip" type="button" data-quick-reply={r} data-quick-reply-key={block.key || ""}
          disabled={state.readOnly || state.quickRepliesDisabled} title={hint}>
          {memberText(r, false)}
        </button>
      ))}
    </div>
  );
}

export function AnsweredCard({ rows, agents }: { rows: { title: string; answer: string }[]; agents: CardMembers }) {
  const memberText = cardText(agents);
  return (
    <div className="question-card answered">
      {rows.map((r, i) => (
        <div key={i} className="question-item">
          {r.title ? <div className="question-title">{memberText(r.title)}</div> : null}
          <div className={`question-answer${r.answer ? "" : " empty"}`}>{memberText(r.answer || "No answer")}</div>
        </div>
      ))}
    </div>
  );
}

const RECOMMENDED_RE = /^\s*\(recommended\)\s*/i;

export function LiveQuestionCard({
  q,
  agents,
  sym,
  onSend,
}: {
  q: QuestionState;
  agents: CardMembers;
  sym: (name: string, size?: number) => string;
  onSend: (qid: string, payload: Record<string, unknown>, rows: { title: string; answer: string }[]) => void;
}) {
  const memberText = cardText(agents);
  const qs: QuestionItem[] = q.questions || [];
  const [selected, setSelected] = useState<Record<string, string[]>>({});
  const [typed, setTyped] = useState<Record<string, string>>({});
  const [sending, setSending] = useState(false);

  useEffect(() => {
    setSelected({});
    setTyped({});
    setSending(false);
  }, [q.id]);

  useEffect(() => {
    if (!sending) return;
    const timer = window.setTimeout(() => setSending(false), 8000);
    return () => window.clearTimeout(timer);
  }, [sending]);

  const buildAnswers = (): Record<string, string | string[]> | null => {
    const answers: Record<string, string | string[]> = {};
    let hasAny = false;
    for (const it of qs) {
      const picks = selected[it.key] || [];
      if (picks.length) {
        hasAny = true;
        answers[it.key] = it.multi ? picks.slice() : picks[0];
      }
      const freeKey = it.other || (!(it.options || []).length ? it.key : "");
      if (freeKey) {
        const v = (typed[freeKey] || "").trim();
        if (v) { answers[freeKey] = v; hasAny = true; }
      }
    }
    return hasAny ? answers : null;
  };

  const snapshotRows = (decline: boolean): { title: string; answer: string }[] => {
    if (!qs.length) return [{ title: "", answer: "" }];
    return qs.map((it) => {
      const title = it.title || "";
      if (decline) return { title, answer: "" };
      const picks = selected[it.key] || [];
      const optMap = new Map((it.options || []).map((o) => [
        String(o.id || ""),
        String(o.name || o.id || "").replace(RECOMMENDED_RE, "").trim(),
      ]));
      const pickedNames = picks.map((id) => optMap.get(id) || id);
      const freeKey = it.other || (!(it.options || []).length ? it.key : "");
      const freeText = freeKey ? (typed[freeKey] || "").trim() : "";
      return { title, answer: pickedNames.concat(freeText ? [freeText] : []).join(", ") };
    });
  };

  const dispatch = (payload: Record<string, unknown>, decline = false) => {
    if (sending) return;
    setSending(true);
    onSend(q.id, payload, snapshotRows(decline));
  };

  if (!qs.length) {
    return (
      <div className={`question-card live${sending ? " sending" : ""}`}>
        <div className="question-title">{memberText(q.title)}</div>
        <div className="question-options inline">
          {(q.options || []).map((o: QuestionOption, idx: number) => {
            const val = o.id || o.value || o.name || "";
            return (
              <button key={idx} className={`question-btn${idx === 0 ? " primary" : ""}`} type="button"
                disabled={sending} data-answer-q={q.id} data-answer-v={val}
                onClick={() => dispatch({ option: val })}>
                {memberText(o.name || o.label || "OK", false)}
              </button>
            );
          })}
        </div>
      </div>
    );
  }

  const toggleOpt = (it: QuestionItem, optId: string) => {
    if (sending) return;
    setSelected((prev) => {
      const cur = prev[it.key] || [];
      const has = cur.includes(optId);
      if (it.multi) {
        return { ...prev, [it.key]: has ? cur.filter((x) => x !== optId) : [...cur, optId] };
      }
      return { ...prev, [it.key]: has ? [] : [optId] };
    });
  };

  const answers = buildAnswers();

  return (
    <div className={`question-card live${sending ? " sending" : ""}`} data-q-card={q.id}>
      {qs.map((it, qi) => {
        const opts = it.options || [];
        const free = it.other || (!opts.length ? it.key : "");
        const picks = selected[it.key] || [];
        return (
          <div key={it.key || qi} className="question-item">
            <div className="question-title">{memberText(it.title)}</div>
            {opts.length ? (
              <div className="question-options">
                {opts.map((o, oi) => {
                  const oid = String(o.id || "");
                  const on = picks.includes(oid);
                  const name = String(o.name || o.id || "").replace(RECOMMENDED_RE, "");
                  const iconName = it.multi
                    ? (on ? "check_box" : "check_box_outline_blank")
                    : (on ? "radio_button_checked" : "radio_button_unchecked");
                  return (
                    <button key={oid || oi} className="question-opt" type="button"
                      disabled={sending} aria-pressed={on ? "true" : "false"}
                      data-q-key={it.key} data-q-opt={oid} data-q-multi={it.multi ? "1" : undefined}
                      onClick={() => toggleOpt(it, oid)}>
                      <span className="question-mark" dangerouslySetInnerHTML={{ __html: sym(iconName, 20) }} />
                      <span className="question-opt-name">
                        {memberText(name, false)}
                        {o.recommended ? <span className="question-rec">Recommended</span> : null}
                      </span>
                    </button>
                  );
                })}
              </div>
            ) : null}
            {free ? (
              <textarea
                key={`${q.id}:${free}`}
                className="question-other"
                rows={1}
                disabled={sending}
                data-q-text={free}
                placeholder={opts.length ? "Other" : "Answer"}
                defaultValue=""
                onInput={(e) => {
                  const el = e.currentTarget;
                  el.style.height = "auto";
                  el.style.height = `${el.scrollHeight}px`;
                  const val = el.value;
                  flushSync(() => setTyped((prev) => ({ ...prev, [free]: val })));
                }}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                  if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                    e.preventDefault();
                    const cur = buildAnswers();
                    if (cur && !sending) dispatch({ answers: cur });
                  }
                }}
              />
            ) : null}
          </div>
        );
      })}
      <div className="question-actions">
        <button className="question-btn" type="button" disabled={sending} data-q-skip={q.id}
          onClick={() => dispatch({ decline: true }, true)}>Skip</button>
        <button className="question-btn primary" type="button" disabled={sending || !answers} data-q-submit={q.id}
          onClick={() => { if (answers) dispatch({ answers }); }}>Submit</button>
      </div>
    </div>
  );
}

export function ArtifactCard({ block, sessionId, sym }: { block: ChatBlock; sessionId: string; sym: (name: string, size?: number) => string }) {
  const art = block.artifact;
  if (!art) return null;
  const needsReview = Boolean(art.requestFeedback) && !art.approved;
  const icon = artifactIcon(art.kind || "code");
  return (
    <button className="artifact-card" type="button"
      data-open-artifact-conv={art.sessionId || sessionId || ""}
      data-open-artifact-path={art.relPath}
      data-open-artifact-url={art.url || ""}>
      <span className="artifact-card-icon" dangerouslySetInnerHTML={{ __html: sym(icon, 18) }} />
      <span className="artifact-card-name">{art.name}</span>
      {needsReview ? (
        <span className="artifact-card-review"><span className="artifact-review-dot" /><span>Review</span></span>
      ) : null}
      <span className="artifact-card-chev" dangerouslySetInnerHTML={{ __html: sym("chevron_right", 18) }} />
    </button>
  );
}
