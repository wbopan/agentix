// The web client's shell: the agents, Channels and the Wiki on the left (a drawer on a phone), the page
// on the right (the app's own pages, in frames), and the composer under a chat.
import { Fragment, useEffect, useLayoutEffect, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { Badge as BadgeApi } from "../shared/badge";
const Badge: typeof BadgeApi = window.Badge;
import { annotationPillLabel, annotationTargetPreview, composeAnnotations, singleLine } from "../chat/annotations";
import { userHistory } from "../chat/format";
import { plain } from "../shared/hub-data";
import { AgentDetail } from "./AgentDetail";
import { Onboarding } from "./Onboarding";
import { recycle, send, setModel, toChat } from "./chat";
import { openAgentDetail } from "./detail";
import { homeShortcut, openFind, pageOf, PAGES } from "./host";
import { lookOf, stateOf } from "./looks";
import { changed, chatCovered, getDraft, removePendingAnnotation, routeChat, S, setDraft, touch, updatePendingAnnotationNote, useShell } from "./store";
import { t } from "../shared/i18n";

const Icon = ({ children }: { children: ReactNode }) => <svg viewBox="0 0 24 24" aria-hidden="true">{children}</svg>;
const Mark = ({ html, className }: { html: string; className: string }) => <span className={className} dangerouslySetInnerHTML={{ __html: html }} />;

function AgentRow({ conv, child }: { conv: string; child: boolean }) {
  const s = S.sessions.get(conv);
  if (!s) return null;
  const on = S.route.name === "chat" && S.route.id === conv;
  return (
    <a className={`row agent${child ? " child" : ""}${on ? " on" : ""}`} href={`#/chat/${encodeURIComponent(conv)}`}>
      <Mark className="row-mark" html={Badge.svg(lookOf(conv), 26)} />
      <span className="row-text">
        <span className="row-title">{plain(s.title) || S.agents[conv] || t("Untitled")}</span>
        <span className="row-sub">{plain(s.preview)}</span>
      </span>
    </a>
  );
}

function Agents() {
  const rows: ReactNode[] = [];
  const seen = new Set<string>();
  for (const p of S.pins) {
    if (p.session === S.homeID) continue;
    rows.push(<AgentRow key={p.session} conv={p.session} child={false} />);
    seen.add(p.session);
    for (const c of p.children || []) { rows.push(<AgentRow key={c.session} conv={c.session} child />); seen.add(c.session); }
  }
  // Pinned conversations the pin list did not name yet (it comes with the next list).
  for (const conv of S.sessions.keys()) if (conv !== S.homeID && !seen.has(conv)) rows.push(<AgentRow key={conv} conv={conv} child={false} />);
  const lastMembers = useRef("");
  useEffect(() => {
    const records = new Map(S.board.map(a => [a.name, a]));
    const members = [...S.sessions.values()].map((s) => ({
      name: S.agents[s.id],
      label: records.get(S.agents[s.id])?.display_name || plain(s.title),
      ...lookOf(s.id, records.get(S.agents[s.id])),
      state: stateOf(s) === "idle" ? "still" : stateOf(s),
      unread: !!s.manualUnread || (s.unreadAt || 0) > (s.readAt || 0),
    }));
    // Mentions can point outside the pinned list. Include those peers in the
    // transcript's badge updates without adding them to the sidebar.
    for (const a of records.values()) {
      if (!a.session_id || a.archived_at || S.sessions.has(a.session_id)) continue;
      members.push({ name: a.name, label: a.display_name || a.name, ...lookOf(a.session_id, a),
        state: a.state, unread: !!a.unread });
    }
    Badge.setMembers(members);
    if (!S.chat?.loaded) return;
    const key = JSON.stringify([S.chat.id, members]);
    if (key === lastMembers.current) return;
    lastMembers.current = key;
    toChat({ type: "patch", sessionId: S.chat.id, members });
  });
  return <div id="agents">{rows}</div>;
}

function Side() {
  const r = S.route.name;
  return (
    <aside id="side" aria-label={t("Navigation")}>
      <div className="brand">
        <span className="brand-name">Agentix</span>

      </div>
      <nav className="side-scroll">
        {S.homeID && <AgentRow conv={S.homeID} child={false} />}
        <a className={`row${r === "channels" ? " on" : ""}`} href="#/channels" data-route="channels">
          <span className="row-sym"><Icon><path d="M9 3 7 21M17 3l-2 18M4 8.5h17M3 15.5h17" /></Icon></span>
          <span className="row-text"><span className="row-title">{t("Channels")}</span></span>
        </a>
        <a className={`row${r === "wiki" ? " on" : ""}`} href="#/wiki" data-route="wiki">
          <span className="row-sym"><Icon><path d="M5 4.5h9.5a2 2 0 0 1 2 2v13H7a2 2 0 0 1-2-2Z" /><path d="M5 17.5a2 2 0 0 1 2-2h9.5" /></Icon></span>
          <span className="row-text"><span className="row-title">{t("Wiki")}</span></span>
        </a>
        <div className="side-head">{t("Agents")}</div>
        <Agents />
      </nav>
    </aside>
  );
}

// The board agent a conversation is, when it is one (only those recycle).
const isBoardAgent = (id: string) => !!(S.agents[id] || S.board.some((b) => b.session_id === id));

function Bar() {
  const r = S.route;
  let mark = "", title: string, sub = "";
  if (r.name === "chat") {
    const s = S.sessions.get(r.id) || (S.chat && S.chat.id === r.id ? S.chat.state : null);
    mark = Badge.svg(lookOf(r.id), 28);
    title = plain(s && s.title) || t("Conversation");
    sub = (s && s.cwd) || "";
  } else title = r.name === "channels" ? t("Channels") : r.name === "wiki" ? t("Wiki") : S.note || t("Waiting for Everything");
  useEffect(() => { document.title = `${title} - Agentix`; });
  const chat = routeChat();
  const working = !!(chat && chat.state.working);
  const readOnly = !!(chat && (chat.state.canSend === false || chat.state.subagent));
  return (
    <header id="bar">
      <button className="icon-btn" id="menu" type="button" aria-label={t("Show navigation")} onClick={() => { S.drawer = true; changed(); }}>
        <Icon><path d="M4 7h16M4 12h16M4 17h16" /></Icon>
      </button>
      <span id="bar-mark" role={r.name === "chat" ? "button" : undefined} tabIndex={r.name === "chat" ? 0 : undefined}
        aria-label={r.name === "chat" ? t("Open agent details") : undefined}
        style={r.name === "chat" ? { cursor: "pointer" } : undefined}
        onClick={r.name === "chat" ? () => { void openAgentDetail(r.id, "status"); } : undefined}
        onKeyDown={r.name === "chat" ? (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); void openAgentDetail(r.id, "status"); } } : undefined}
        dangerouslySetInnerHTML={{ __html: mark }} />
      <span className="bar-text" role={r.name === "chat" ? "button" : undefined} tabIndex={r.name === "chat" ? 0 : undefined}
        style={r.name === "chat" ? { cursor: "pointer" } : undefined}
        onClick={r.name === "chat" ? () => { void openAgentDetail(r.id, "status"); } : undefined}
        onKeyDown={r.name === "chat" ? (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); void openAgentDetail(r.id, "status"); } } : undefined}>
        <span id="bar-title">{title}</span><span id="bar-sub">{sub.replace(/^\/(?:home|Users)\/[^/]+/, "~")}</span>
      </span>
      {chat?.loaded && <button className="icon-btn" id="find" type="button" aria-label={t("Find in conversation")}
        title={t("Find in conversation")} aria-expanded={!!S.find} onClick={openFind}>
        <Icon><circle cx="10" cy="10" r="6.5" /><path d="m15 15 5.5 5.5" /></Icon>
      </button>}
      <button className="icon-btn" id="recycle" type="button" aria-label={t("Recycle context")} title={t("Recycle context")}
        hidden={!(r.name === "chat" && isBoardAgent(r.id) && !S.archivedSessions.has(r.id) && !readOnly)} disabled={S.sending || working} onClick={() => recycle()}>
        <Icon><path d="M21 12a9 9 0 1 1-2.64-6.36" /><path d="M21 3v6h-6" /></Icon>
      </button>
    </header>
  );
}

function FindBar() {
  const field = useRef<HTMLInputElement>(null);
  const api = S.frames.get("chat")?.win?.ChatFind;
  const find = S.find;
  useLayoutEffect(() => {
    field.current?.select();
    field.current?.focus();
  }, []);
  useEffect(() => { if (find) api?.find(find.query); }, [api, find?.query]);
  if (!find || !api) return null;
  const chat = routeChat();
  const close = () => {
    S.find = null;
    api.findClear();
    changed();
    document.getElementById("find")?.focus();
  };
  return <div className="chat-find" role="search" onKeyDown={e => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(); }
    if (e.key === "Enter" && e.target === field.current) {
      e.preventDefault();
      api.findStep(e.shiftKey ? -1 : 1);
    }
  }}>
    <input ref={field} id="find-text" type="text" placeholder={t("Find in conversation")} aria-label={t("Find in conversation")}
      value={find.query} onChange={e => { find.query = e.target.value; changed(); }} />
    <span role="status">{find.query && (find.total ? `${find.index} / ${find.total}${find.hasOlder ? "+" : ""}` : t("No matches"))}</span>
    {find.hasOlder && find.query && <button type="button" className="find-earlier" disabled={!!chat?.loadingOlder} onClick={() => {
      api.searchEarlier();
      field.current?.focus({ preventScroll: true });
    }}>{chat?.loadingOlder ? t("Searching…") : chat?.olderFailed ? t("Retry search") : t("Search earlier")}</button>}
    <button type="button" className="icon-btn" aria-label={t("Previous match")} disabled={!find.total} onClick={() => api.findStep(-1)}>
      <Icon><path d="m6 15 6-6 6 6" /></Icon>
    </button>
    <button type="button" className="icon-btn" aria-label={t("Next match")} disabled={!find.total} onClick={() => api.findStep(1)}>
      <Icon><path d="m6 9 6 6 6-6" /></Icon>
    </button>
    <button type="button" className="icon-btn" aria-label={t("Close find")} onClick={close}>
      <Icon><path d="m6 6 12 12M6 18 18 6" /></Icon>
    </button>
  </div>;
}

function Frames() {
  const page = pageOf(S.route);
  return (
    <div id="frames">
      {[...S.frames.entries()].map(([name, f]) => (
        <iframe key={name} src={PAGES[name]} title={name} hidden={name !== page}
          onLoad={e => e.currentTarget.contentDocument?.addEventListener("keydown", homeShortcut)}
          ref={(el) => { f.el = el; }} />
      ))}
      {S.route.name === "chat" && S.below && <button type="button" className="icon-btn chat-tail"
        aria-label={t("Jump to latest")} data-badge={S.below.badge} onClick={() => toChat({ type: "command", name: "scrollToBottom" })}>
        <Icon><path d="M12 4v16m-7-7 7 7 7-7" /></Icon>
        {S.below.badge && <span>{S.below.badge === "unread" && S.below.count > 1 ? S.below.count : ""}</span>}
      </button>}
    </div>
  );
}

interface Option { value: string; label: string }
interface Group { group: string; items: Option[] }

function modelMenu(): { groups: Group[]; value: string } {
  const chat = routeChat();
  if (chat) {
    const models = chat.state.models || [];
    const groups: Group[] = models.length ? [{ group: "", items: models.map((m) => ({ value: m.id, label: m.name })) }] : [];
    const value = chat.state.model || "";
    if (value && !models.some((m) => m.id === value)) groups.unshift({ group: "", items: [{ value, label: value }] });
    return { groups, value };
  }
  return { groups: [], value: "" };
}

function Composer() {
  const r = S.route;
  const chat = routeChat();
  const { text: typed, annotations } = getDraft(r);
  const [history, recall] = useState<{ chat: string; index: number; texts: string[] } | null>(null);
  const browsing = !!history && history.chat === chat?.id && !annotations.length;
  const draft = browsing ? history.texts[history.index] : typed;
  const [inspectId, setInspectId] = useState<string | null>(null);
  const [inspectNote, setInspectNote] = useState("");
  const [expanded, expand] = useState(false);
  const [clipped, setClipped] = useState(false);
  const area = useRef<HTMLTextAreaElement>(null);
  const { groups, value } = modelMenu();
  const label = groups.flatMap((g) => g.items).find((i) => i.value === value)?.label || "";
  const working = !!(chat && chat.state.working);
  const readOnly = !!(chat && (chat.state.canSend === false || chat.state.subagent));
  const lastFocusTick = useRef(S.composerFocusTick);
  const inspected = inspectId ? annotations.find((a) => a.id === inspectId) || null : null;

  useEffect(() => {
    if (inspectId && !annotations.some((a) => a.id === inspectId)) setInspectId(null);
  }, [annotations, inspectId]);

  useLayoutEffect(() => { recall(null); expand(false); }, [chat?.id, r.name]);
  useEffect(() => { if (annotations.length) recall(null); }, [annotations.length]);
  // Keep long messages usable above a phone's keyboard and on narrow splits.
  useLayoutEffect(() => {
    const el = area.current;
    if (!el || r.name !== "chat") return;
    const size = () => {
      const y = el.scrollTop;
      el.style.height = "auto";
      const available = (visualViewport?.height ?? innerHeight);
      const room = Math.max(44, available - (el.form!.offsetHeight - el.offsetHeight) - (document.getElementById("bar")?.offsetHeight ?? 0)
        - (document.querySelector(".chat-find")?.clientHeight ?? 0) - 20);
      const cap = Math.min(room, Math.round(available * .4));
      const content = el.scrollHeight;
      setClipped(content > cap && room > cap);
      el.style.height = `${Math.min(content, expanded ? room : cap)}px`;
      el.scrollTop = y;
    };
    size();
    window.addEventListener("resize", size);
    visualViewport?.addEventListener("resize", size);
    return () => {
      window.removeEventListener("resize", size);
      visualViewport?.removeEventListener("resize", size);
    };
  }, [draft, annotations.length, expanded, r.name, !!S.find, inspectId]);

  useEffect(() => {
    if (r.name === "waiting") return;
    if (S.composerFocusTick !== lastFocusTick.current) {
      lastFocusTick.current = S.composerFocusTick;
      recall(null);
      if (r.name === "chat") area.current?.focus();
    }
  }, [S.composerFocusTick, r.name]);

  const canSend = Boolean(draft.trim() || annotations.length);

  const submit = async (queue: boolean) => {
    const trimmed = draft.trim();
    if (S.sending || readOnly || (!trimmed && !annotations.length)) return;
    const prevDraft = draft;
    const prevAnnotations = annotations;
    const payload = prevAnnotations.length ? composeAnnotations(prevAnnotations, trimmed) : prevDraft;
    const targetRoute = r;
    setInspectId(null);
    recall(null);
    expand(false);
    if (!browsing) setDraft({ text: "", annotations: [] }, targetRoute);
    toChat({ type: "composerSent" });
    // A message that did not go out comes back to the field, unless something new was typed.
    if (!(await send(payload, queue))) {
      const cur = getDraft(targetRoute);
      setDraft({
        text: cur.text || prevDraft,
        annotations: cur.annotations.length ? cur.annotations : prevAnnotations,
      }, targetRoute);
    }
  };
  const keyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    const el = e.currentTarget;
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === "Escape" && (browsing || expanded)) {
      e.preventDefault();
      e.stopPropagation();
      if (browsing) recall(null);
      else expand(false);
      return;
    }
    if (chat && !annotations.length && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey &&
        el.selectionStart === el.selectionEnd && ((e.key === "ArrowUp" && el.selectionStart === 0) ||
        (e.key === "ArrowDown" && browsing && (el.selectionEnd === draft.length || !draft.includes("\n"))))) {
      const texts = browsing ? history.texts : userHistory([...chat.items.values()].filter(it => !it.local).sort((a, b) => a.ord - b.ord));
      if (!texts.length) return;
      e.preventDefault();
      const index = Math.min(texts.length - 1, (browsing ? history.index : -1) + (e.key === "ArrowUp" ? 1 : -1));
      const text = index < 0 ? typed : texts[index];
      recall(index < 0 ? null : { chat: chat.id, index, texts });
      queueMicrotask(() => {
        const at = e.key === "ArrowUp" ? 0 : text.length;
        el.setSelectionRange(at, at);
      });
      return;
    }
    if (e.key !== "Enter" || e.shiftKey || e.altKey || (touch() && !e.metaKey && !e.ctrlKey)) return;
    e.preventDefault();
    if (!e.repeat) void submit(e.metaKey || e.ctrlKey);
  };
  const pick = setModel;

  return (
    <form id="composer" hidden={r.name !== "chat"} autoComplete="off" onSubmit={(e: FormEvent) => { e.preventDefault(); void submit(false); }}>
      {inspected ? (
        <div className="composer-ann-inspector" role="dialog" aria-label={t("Annotation details")}>
          <div className="composer-ann-insp-head">
            <span>{inspected.source.label || t("Annotation")}</span>
            <button type="button" className="composer-quote-clear" aria-label={t("Close")} onClick={() => setInspectId(null)}>×</button>
          </div>
          {inspected.excerpt ? <div className="composer-ann-insp-excerpt">{inspected.excerpt}</div> : null}
          <input
            type="text"
            className="composer-ann-insp-input"
            value={inspectNote}
            placeholder={t("Reply")}
            aria-label={t("Edit annotation note")}
            onChange={(e) => setInspectNote(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === "Enter") {
                e.preventDefault();
                updatePendingAnnotationNote(inspected.id, inspectNote, r);
                setInspectId(null);
              } else if (e.key === "Escape") {
                e.preventDefault();
                setInspectId(null);
              }
            }}
          />
          <div className="composer-ann-insp-actions">
            <button type="button" className="composer-ann-insp-btn danger" onClick={() => { removePendingAnnotation(inspected.id, r); setInspectId(null); }}>
              {t("Remove")}
            </button>
            <button type="button" className="composer-ann-insp-btn primary" onClick={() => { updatePendingAnnotationNote(inspected.id, inspectNote, r); setInspectId(null); }}>
              {t("Save")}
            </button>
          </div>
        </div>
      ) : null}
      <div className="composer-box">
        <div className="composer-field">
          {annotations.length ? (
            <div className="composer-ann-shelf" role="list" aria-label={t("Annotations")}>
              {annotations.map((ann) => (
                <div
                  key={ann.id}
                  className={`composer-quote${inspectId === ann.id ? " active" : ""}`}
                  role="listitem"
                  onClick={() => {
                    if (inspectId === ann.id) { setInspectId(null); }
                    else { setInspectId(ann.id); setInspectNote(ann.note); }
                  }}
                >
                  <span className="composer-quote-ico" aria-hidden="true">
                    <Icon><polyline points="9 17 4 12 9 7" /><path d="M20 18v-2a4 4 0 0 0-4-4H4" /></Icon>
                  </span>
                  <span className="composer-quote-text">
                    {singleLine(ann.note) ? (
                      <>
                        <span className="composer-quote-ref">{annotationTargetPreview(ann)}</span>
                        {" "}
                        <span className="composer-quote-note">{singleLine(ann.note)}</span>
                      </>
                    ) : annotationPillLabel(ann)}
                  </span>
                  <button
                    className="composer-quote-clear"
                    type="button"
                    aria-label={t("Remove quote")}
                    onClick={(e) => { e.stopPropagation(); removePendingAnnotation(ann.id, r); }}
                  >×</button>
                </div>
              ))}
            </div>
          ) : null}
          <textarea id="draft" ref={area} rows={1} aria-label={t("Message")} value={draft} disabled={readOnly}
            placeholder={readOnly ? t("This conversation takes no messages") : t("Ask anything")}
            onChange={(e) => { recall(null); setDraft({ text: e.target.value }, r); }} onKeyDown={keyDown} />
        </div>
        <div className="composer-row">
          <label className="model-pick" hidden={!groups.length}>
            <span id="model-name">{label}</span>
            <select id="model" aria-label={t("Model")} value={value} onChange={(e) => pick(e.target.value)}>
              {groups.map((g, i) => {
                const options = g.items.map((o) => <option key={o.value} value={o.value}>{o.label}</option>);
                return g.group ? <optgroup key={g.group} label={g.group}>{options}</optgroup> : <Fragment key={i}>{options}</Fragment>;
              })}
            </select>
          </label>
          <span className="composer-note" id="composer-note" role="status">{S.note}</span>
          {S.canContinue && !working && !readOnly && !canSend &&
            <button className="continue-btn" type="button" disabled={S.sending}
              onClick={() => toChat({ type: "command", name: "continueTurn" })}>{t("Continue")}</button>}
          {(clipped || expanded) && <button type="button" className="icon-btn" aria-controls="draft" aria-expanded={expanded}
            aria-label={expanded ? t("Collapse message") : t("Expand message")} onClick={() => {
              expand(!expanded);
              area.current?.focus({ preventScroll: true });
            }}>
            <Icon><path d={expanded ? "M5 13h6v6M19 11h-6V5M11 13l-7 7m9-9 7-7" : "M9 20H4v-5M15 4h5v5M4 20l6-6m4-4 6-6"} /></Icon>
          </button>}
          <button className="round-btn" id="stop" type="button" aria-label={t("Stop")} hidden={!working} onClick={() => toChat({ type: "command", name: "stop" })}>
            <Icon><rect x="7" y="7" width="10" height="10" rx="2" /></Icon>
          </button>
          <button className="round-btn send" id="send" type="submit" aria-label={t("Send")} disabled={S.sending || !canSend || readOnly}>
            <Icon><path d="M12 19V5M6 11l6-6 6 6" /></Icon>
          </button>
        </div>
      </div>
    </form>
  );
}

function Lightbox() {
  if (!S.lightbox) return null;
  const close = () => { S.lightbox = ""; changed(); };
  return createPortal(
    <div id="lightbox" role="dialog" aria-modal="true" onClick={(e) => { if (e.target === e.currentTarget) close(); }}>
      <button type="button" className="lightbox-close" aria-label={t("Close")} onClick={close}>×</button>
      <img alt="" src={S.lightbox} />
    </div>,
    document.body,
  );
}

export function App() {
  useShell();
  const covered = chatCovered();
  useLayoutEffect(() => { toChat({ type: "setHidden", hidden: covered }); }, [covered]);
  useEffect(() => { document.body.classList.toggle("drawer-open", S.drawer); });
  return (
    <>
      <Side />
      <div id="scrim" hidden={!S.drawer} onClick={() => { S.drawer = false; changed(); }} />
      <main id="main">
        <Bar />
        {S.route.name === "chat" && S.route.id === S.homeID && <Onboarding />}
        {S.find && <FindBar />}
        <Frames />
        <Composer />
      </main>
      <AgentDetail />
      <Lightbox />
    </>
  );
}
