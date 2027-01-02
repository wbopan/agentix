// Agent Detail: the Unified Trace Studio on a wide window (timeline, triggers drawer, the turns and a
// reader for the selected step), Status and Steps tabs on a narrow one.
import { Overview } from "./Overview";
import { useLayoutEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { plain } from "../shared/hub-data";
import { loadOlder } from "./chat";
import { bodyText, CAT_COLOR, CATS, classify, clockOf, closeAgentDetail, detail, expandStep, isProseStep, relCountdown, shortMoney, shortTok } from "./detail";
import { changed, S, type Chat, type ShellItem, type ShellSession, type ShellSessionInfo } from "./store";
import { TimelineBand } from "./Timeline";
import { t } from "../shared/i18n";

function Triggers({ st, info }: { st: Partial<ShellSession>; info: ShellSessionInfo | null }) {
  const d = detail();
  const bgTasks = Array.isArray(st.backgroundTasks) ? st.backgroundTasks : [];
  const wakes = info?.triggers && Array.isArray(info.triggers.scheduledWakes) ? info.triggers.scheduledWakes : [];
  const subs = info?.triggers && Array.isArray(info.triggers.subscriptions) ? info.triggers.subscriptions : [];
  const shownSubs = d.showAllSubs ? subs : subs.slice(0, 3);
  const hiddenSubs = Math.max(0, subs.length - shownSubs.length);
  if (!bgTasks.length && !wakes.length && !subs.length) {
    return <div className="ad-quiet"><b>{t("Passive only")}</b><span>{t("No scheduled check-ins, subscriptions, or background tasks")}</span></div>;
  }
  const toggleSubs = () => { d.showAllSubs = !d.showAllSubs; changed(); };
  return (
    <div className="ad-tgroup">
      {bgTasks.map((bg, i) => (
        <div key={`bg${i}`} className="ad-trow"><div className="ad-tmain"><b>{bg.title || t("Background task")}</b><span>{t("Background task")}</span></div><div className="ad-tright live">{t("Running")}</div></div>
      ))}
      {wakes.map((w, i) => (
        <div key={`w${i}`} className="ad-trow">
          <div className="ad-tmain"><b>{w.title || t("Scheduled check-in")}</b><span>{w.selfWake ? t("Check-in in #{channel}", { channel: w.channel }) : t("Check-in from @{sender}", { sender: w.sender })}</span></div>
          <div className="ad-tright"><b>{clockOf(w.at)}</b><span>{relCountdown(w.at)}</span></div>
        </div>
      ))}
      {shownSubs.map((s, i) => (
        <div key={`s${i}`} className="ad-trow">
          <div className="ad-tmain"><b>{s.sender ? t("{channel} from @{sender}", { channel: s.channel === "*" ? t("All channels") : `#${s.channel}`, sender: s.sender }) : t("{channel} all posts", { channel: s.channel === "*" ? t("All channels") : `#${s.channel}` })}</b><span>{s.once ? t("One-shot subscription") : t("Persistent subscription")}</span></div>
          <div className="ad-tright"><span className="ad-pill">{s.once ? t("Once") : t("Always")}</span></div>
        </div>
      ))}
      {hiddenSubs > 0 ? (
        <button type="button" className="ad-trow ad-tbtn" onClick={toggleSubs}><div className="ad-tmain"><b>{t("+{n} more subscriptions", { n: hiddenSubs })}</b><span>{t("Show all {n} channel listeners", { n: subs.length })}</span></div></button>
      ) : d.showAllSubs && subs.length > 3 ? (
        <button type="button" className="ad-trow ad-tbtn" onClick={toggleSubs}><div className="ad-tmain"><span>{t("Show fewer subscriptions")}</span></div></button>
      ) : null}
    </div>
  );
}

interface Turn { kind: "turn"; id: string; num: number; opener: ShellItem | null; steps: ShellItem[]; all: ShellItem[]; isRunning: boolean }
type Entry = Turn | { kind: "event"; item: ShellItem };

const OPENERS = ["user", "inbox", "wake"];
const STEPS = ["tool", "thought", "agent", "commentary", "error"];
// Users' messages and wakes count together.
const bucket = (it: ShellItem) => { const c = classify(it); return c === "wake" ? "user" : c; };
const isUnstartedPending = (it: ShellItem) =>
  (it.kind === "user" && (Boolean(it.queued) || it.local === "failed" || Boolean(it.behind) || Boolean(it.held))) ||
  ((it.kind === "inbox" || it.kind === "wake") && (Boolean(it.queued) || Boolean(it.behind) || Boolean(it.held)));

function Trace({ chat, st, wide }: { chat: Chat | null; st: Partial<ShellSession>; wide: boolean }) {
  const d = detail();
  const turns = useRef<HTMLDivElement>(null);
  const reveal = d.revealId;
  useLayoutEffect(() => {
    if (!reveal) return;
    const target = turns.current?.querySelector<HTMLElement>(`[data-ad-item="${CSS.escape(reveal)}"]`);
    d.revealId = undefined;
    if (!target) return;
    const turn = target.closest<HTMLElement>("[data-ad-turn]")?.dataset.adTurn;
    if (turn) d.collapsedTurns.delete(turn);
    target.focus({ preventScroll: true });
    target.scrollIntoView({ block: "center", behavior: "instant" });
  }, [reveal, d]);
  const rawItems = chat ? [...chat.items.values()].sort((a, b) => (a.ord || 0) - (b.ord || 0)) : [];
  const items: ShellItem[] = [];
  const pendingItems: ShellItem[] = [];
  for (const it of rawItems) {
    if (isUnstartedPending(it)) pendingItems.push(it);
    else items.push(it);
  }
  const q = d.search.trim().toLowerCase();
  const totals: Record<string, number> = {};
  for (const it of rawItems) {
    if (![...OPENERS, ...STEPS].includes(it.kind)) continue;
    totals[bucket(it)] = (totals[bucket(it)] || 0) + 1;
  }
  const totalAll = Object.values(totals).reduce((a, b) => a + b, 0);
  const matches = (it: ShellItem) => {
    if (d.filters.size && !d.filters.has(bucket(it))) return false;
    if (q) return `${bodyText(it)} ${it.sender || ""} ${(it.tool && it.tool.name) || ""}`.toLowerCase().includes(q);
    return true;
  };

  // The items as turns: what opened each one, then its steps.
  const entries: Entry[] = [];
  const visibleFlat: ShellItem[] = [];
  let opener: ShellItem | null = null, steps: ShellItem[] = [], turnNum = 0;
  const flush = (isLatest: boolean) => {
    const all = [...(opener ? [opener] : []), ...steps];
    if (all.length) {
      turnNum += 1;
      const vis = all.filter(matches);
      if (vis.length) {
        entries.push({ kind: "turn", id: (opener && opener.id) || all[0].id || `t-${turnNum}`, num: turnNum, opener, steps: vis, all, isRunning: isLatest && !!st.working });
        visibleFlat.push(...vis);
      }
    }
    opener = null; steps = [];
  };
  for (const it of items) {
    if (it.kind === "event" && ["compacted", "recycled", "moved"].includes(it.event || "")) { flush(false); entries.push({ kind: "event", item: it }); continue; }
    if (OPENERS.includes(it.kind)) { if (opener || steps.length) flush(false); opener = it; continue; }
    if (STEPS.includes(it.kind)) steps.push(it);
  }
  flush(true);
  const visiblePending = pendingItems.filter(matches);
  const selectableFlat = visibleFlat.concat(visiblePending);
  const boundary = entries.find(e => e.kind === "event" && e.item.id === d.expandedId);
  if (boundary?.kind === "event") selectableFlat.push(boundary.item);

  // A wide window always reads one step: the latest active one when none is picked.
  if (wide && (!d.expandedId || !selectableFlat.some((x) => x.id === d.expandedId))) {
    const pick = visibleFlat[visibleFlat.length - 1] || visiblePending[visiblePending.length - 1];
    if (pick) d.expandedId = pick.id;
  }

  const toggleFilter = (k: string) => {
    if (k === "all") d.filters.clear();
    else if (d.filters.has(k)) d.filters.delete(k);
    else d.filters.add(k);
    changed();
  };
  const turnIds = entries.filter((e): e is Turn => e.kind === "turn").map((e) => e.id);
  const foldAll = () => {
    const allFolded = turnIds.length > 0 && turnIds.every((id) => d.collapsedTurns.has(id));
    d.collapsedTurns = allFolded ? new Set() : new Set(turnIds);
    changed();
  };
  const toggleTurn = (id: string) => {
    if (d.collapsedTurns.has(id)) d.collapsedTurns.delete(id);
    else d.collapsedTurns.add(id);
    changed();
  };

  const toolbar = (
    <div className="ad-toolbar">
      <input type="search" className="ad-search" value={d.search} placeholder={t("Search messages, tools, output")} onChange={(e) => { d.search = e.target.value; changed(); }} />
      <div className="ad-filters">
        <button type="button" className={`ad-chip${!d.filters.size ? " active" : ""}`} onClick={() => toggleFilter("all")}>{t("All")} <b>{totalAll}</b></button>
        {CATS.map(([k, lbl, col]) => {
          const n = totals[k] || 0;
          const on = d.filters.has(k);
          if (!n && !on) return null;
          return <button key={k} type="button" className={`ad-chip${on ? " active-sub" : ""}${k === "error" ? " err" : ""}`} onClick={() => toggleFilter(k)}><i style={{ background: col }} />{t(lbl)} <b>{n}</b></button>;
        })}
      </div>
      <button type="button" className="ad-tact" onClick={foldAll}>{t("Fold turns")}</button>
      <button type="button" className={`ad-tact${st.working && d.autoFollow ? " live" : ""}`} onClick={() => { d.autoFollow = !d.autoFollow; changed(); }}>{t("Live")}</button>
    </div>
  );

  const list = (
    <>
      {chat && chat.hasOlder ? <div className="ad-older-wrap"><button type="button" className="ad-older" onClick={() => loadOlder()}>{t("Load earlier turns")}</button></div> : null}
      <div className="ad-turns" ref={turns}>
        {entries.map((e) => {
          if (e.kind === "event") {
            const it = e.item;
            return <div key={`ev-${it.id}`} className="ad-event" tabIndex={-1} data-ad-item={it.id}>{`${it.event === "compacted" ? t("Context compacted") : it.event === "recycled" ? t("Context recycled") : it.text || t("Session moved")} ${clockOf(it.ts)}`}</div>;
          }
          const folded = !q && d.collapsedTurns.has(e.id) && !(reveal && e.steps.some(it => it.id === reveal));
          const isUser = e.opener && (e.opener.kind === "user" || !!(e.opener.cite && e.opener.cite.trim()));
          const badge = isUser ? t("You") : e.opener && e.opener.sender ? `@${e.opener.sender}` : e.opener && e.opener.source === "timer" ? t("Timer") : t("System");
          const prev = plain(bodyText(e.opener || e.steps[0])).slice(0, 120) || t("Turn #{n}", { n: e.num });
          return (
            <div key={e.id} className={`ad-turn${isUser ? " user" : ""}${e.isRunning ? " live" : ""}${folded ? " folded" : ""}`} data-ad-turn={e.id}>
              <button type="button" className="ad-turn-head" onClick={() => toggleTurn(e.id)}>
                <span className="ad-chev">{folded ? "▸" : "▾"}</span><span className="ad-tnum">#{e.num}</span>
                <span className={`ad-tbadge${isUser ? " user" : ""}`}>{badge}</span>
                <span className="ad-tprev">{prev}</span>
                <span className="ad-tmeta">{clockOf((e.opener || e.steps[0]).ts)}</span>
              </button>
              {folded ? <div className="ad-tfold">{t(e.all.length === 1 ? "{n} step" : "{n} steps", { n: e.all.length })}</div> : (
                <div className="ad-turn-steps">
                  {e.steps.map((it) => {
                    const cat = classify(it);
                    const isRunning = e.isRunning && it.kind === "tool" && it.tool && it.tool.status === "running";
                    const selected = d.expandedId === it.id;
                    const line = plain(bodyText(it)).slice(0, 160) || (it.tool && it.tool.name) || it.kind;
                    const meta = isRunning ? t("running") : it.tool && it.tool.secs ? `${Number(it.tool.secs).toFixed(1)}s` : clockOf(it.ts);
                    const fullStep = d.fullItems.get(it.id) || it;
                    const prose = isProseStep(fullStep);
                    return (
                      <div key={it.id} tabIndex={-1} data-ad-item={it.id} className={`ad-step${cat === "error" ? " err" : ""}${selected ? " selected" : ""}${isRunning ? " running" : ""}`} onClick={() => expandStep(it.id, wide)}>
                        <div className="ad-step-line">
                          <span className="ad-step-l"><i className="ad-dot" style={{ background: CAT_COLOR[cat] || "#8E8E93" }} /><span className="ad-step-title">{line}</span></span>
                          <span className="ad-step-meta">{meta}</span>
                        </div>
                        {!wide && selected ? <pre className={`ad-step-pre${prose ? " ad-step-prose" : ""}`}>{prose ? bodyText(fullStep) : bodyText(fullStep).slice(0, 24000)}</pre> : null}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          );
        })}
        {visiblePending.length ? (
          <div className="ad-turn pending" data-ad-pending="1">
            <div className="ad-turn-head ad-pending-head">
              <span className="ad-tbadge">{visiblePending.every((it) => it.local === "failed") ? t("Not sent") : t("Queued")}</span>
              <span className="ad-tprev">{t(visiblePending.length === 1 ? "{n} pending message" : "{n} pending messages", { n: visiblePending.length })}</span>
            </div>
            <div className="ad-turn-steps">
              {visiblePending.map((it) => {
                const failed = it.local === "failed";
                const selected = d.expandedId === it.id;
                const isUserLike = it.kind === "user" || Boolean(it.cite && it.cite.trim());
                const who = !isUserLike && it.sender ? `@${it.sender}` : !isUserLike && it.source === "timer" ? t("Scheduled") : "";
                const text = plain(bodyText(it)).slice(0, 160);
                const line = [who, text].filter(Boolean).join(" ") || it.kind;
                const fullStep = d.fullItems.get(it.id) || it;
                const prose = isProseStep(fullStep);
                return (
                  <div key={it.id} className={`ad-step${failed ? " err" : ""}${selected ? " selected" : ""}`} onClick={() => expandStep(it.id, wide)}>
                    <div className="ad-step-line">
                      <span className="ad-step-l"><i className="ad-dot" style={{ background: failed ? CAT_COLOR.error : isUserLike ? CAT_COLOR.user : CAT_COLOR.wake }} /><span className="ad-step-title">{line}</span></span>
                      <span className="ad-step-meta">{failed ? t("not sent") : t("queued {time}", { time: clockOf(it.ts) })}</span>
                    </div>
                    {!wide && selected ? <pre className={`ad-step-pre${prose ? " ad-step-prose" : ""}`}>{prose ? bodyText(fullStep) : bodyText(fullStep).slice(0, 24000)}</pre> : null}
                  </div>
                );
              })}
            </div>
          </div>
        ) : null}
        {!entries.length && !visiblePending.length ? <div className="ad-empty">{q ? t("No matching steps") : t("No steps yet")}</div> : null}
      </div>
    </>
  );

  if (!wide) return <>{toolbar}<div className="ad-mobile-scroll">{list}</div></>;
  const sel = selectableFlat.find((x) => x.id === d.expandedId);
  const full = sel ? d.fullItems.get(sel.id) || sel : null;
  let reader = <div className="ad-empty">{t("Select a message or step")}</div>;
  if (full) {
    const col = CAT_COLOR[classify(full)] || "#8E8E93";
    const text = bodyText(full);
    reader = (
      <>
        <div className="ad-reader-head">
          <span className="ad-reader-pill" style={{ color: col }}><i className="ad-dot" style={{ background: col }} />{full.tool && full.tool.name ? full.tool.name : full.kind}</span>
          <span className="ad-reader-meta">{`${clockOf(full.ts)} ${t("{n} chars", { n: text.length })}`}</span>
        </div>
        <pre className={`ad-step-pre ad-pane-pre${isProseStep(full) ? " ad-step-prose" : ""}`}>{text}</pre>
      </>
    );
  }
  return <>{toolbar}<div className="ad-steps-split"><div className="ad-steps-col">{list}</div><div className="ad-detail-col">{reader}</div></div></>;
}

export function AgentDetail() {
  const d = S.detail;
  if (!d) return null;
  const chat = S.chat && S.chat.id === d.sessionId ? S.chat : null;
  const st: Partial<ShellSession> = (chat && chat.state) || S.sessions.get(d.sessionId) || {};
  const info = d.info;
  const t72 = info && info.timeline72h;
  const c48 = info && info.cost48h;
  const ctx = info && info.context;
  const modelLabel = (info && (info.modelName || info.model)) || st.model || "";
  const stateLabel = S.archivedSessions.has(d.sessionId) ? t("Archived") : st.waitingOnYou ? t("Asking") : st.working ? t("Working") : t("Idle");
  const cost = t72 ? shortMoney(t72.spend24h || 0, t72.estimated) : c48 ? shortMoney(c48.total, c48.estimated) : "–";
  const wide = window.matchMedia("(min-width: 900px)").matches;
  const items = chat ? [...chat.items.values()] : [];
  const setTab = (tab: typeof d.tab) => { d.tab = tab; changed(); };

  let body;
  if (d.tab === "overview") {
    body = <Overview key={d.sessionId} session={d.sessionId} />;
  } else if (wide) {
    body = (
      <div className="ad-body ad-studio">
        {d.timelineOpen ? <TimelineBand t72={t72} ctx={ctx} items={items} /> : null}
        {d.showTriggers ? <div className="ad-triggers-drawer"><div className="ad-sec-hdr"><span>{t("Active & Upcoming")}</span></div><Triggers st={st} info={info} /></div> : null}
        <Trace chat={chat} st={st} wide />
      </div>
    );
  } else if (d.tab === "status") {
    const ctxPct = ctx && ctx.max > 0 ? Math.min(100, Math.round((ctx.used / ctx.max) * 100)) : 0;
    body = (
      <div className="ad-body">
        <div className="ad-status-wrap">
          <TimelineBand t72={t72} ctx={ctx} items={items} />
          <div className="ad-sec"><div className="ad-sec-hdr"><span>{t("Context")}</span><b>{ctx ? `${shortTok(ctx.used)} / ${shortTok(ctx.max)}` : "–"}</b></div><div className="ad-bar"><div className="ad-bar-fill" style={{ width: `${ctxPct}%` }} /></div></div>
          <div className="ad-sec"><div className="ad-sec-hdr"><span>{t("Active & Upcoming")}</span></div><Triggers st={st} info={info} /></div>
        </div>
      </div>
    );
  } else {
    body = <div className="ad-body"><Trace chat={chat} st={st} wide={false} /></div>;
  }

  return createPortal(
    <div id="agent-detail-modal" hidden={!d.open}>
      <div className="ad-scrim" onClick={closeAgentDetail} />
      <div className="ad-sheet" role="dialog" aria-modal="true" aria-label={t("Agent Detail")}>
        <div className="ad-head">
          <div className="ad-title-wrap">
            <span className="ad-title">{plain(st.title) || d.sessionId}</span>
            <span className="ad-sub">{[modelLabel, stateLabel, ctx && ctx.max ? t("Ctx {used} / {max}", { used: shortTok(ctx.used), max: shortTok(ctx.max) }) : ""].filter(Boolean).join("  ")}</span>
          </div>
          <div className="ad-tabs" role="tablist">
            {(["status", "steps"] as const).map((tab) => (
              <button key={tab} type="button" className={`ad-tab${d.tab === tab ? " active" : ""}`} role="tab" aria-selected={d.tab === tab ? "true" : "false"} onClick={() => setTab(tab)}>{tab === "status" ? t("Status") : t("Steps")}</button>
            ))}
          </div>
          <div className="ad-head-right">
            <button type="button" className="ad-tab" onClick={() => setTab(d.tab === "overview" ? "status" : "overview")}>
              {d.tab === "overview" ? t("Back") : t("Overview")}
            </button>
            <span className="ad-head-cost">{cost}</span>
            <button type="button" disabled={d.tab === "overview"} className="ad-hbtn" onClick={() => { d.timelineOpen = !d.timelineOpen; changed(); }}>{t("Timeline")}</button>
            <button type="button" disabled={d.tab === "overview"} className="ad-hbtn" onClick={() => { d.showTriggers = !d.showTriggers; changed(); }}>{t("Triggers")}</button>
            <button type="button" className="ad-close" aria-label={t("Close")} onClick={closeAgentDetail}>&times;</button>
          </div>
        </div>
        {d.open ? body : null}
      </div>
    </div>,
    document.body,
  );
}
