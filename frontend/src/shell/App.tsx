// The web client's shell: the agents, Channels and the Wiki on the left (a drawer on a phone), the page
// on the right (the app's own pages, in frames), and the composer under a chat.
import { Fragment, useEffect, useLayoutEffect, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { Badge as BadgeApi } from "../shared/badge";
const Badge: typeof BadgeApi = window.Badge;
import { annotationPillLabel, annotationTargetPreview, composeAnnotations, singleLine } from "../chat/annotations";
import { plain } from "../shared/hub-data";
import { AgentDetail } from "./AgentDetail";
import { recycle, send, setModel, toChat } from "./chat";
import { openAgentDetail } from "./detail";
import { homeShortcut, pageOf, PAGES } from "./host";
import { lookOf, stateOf } from "./looks";
import { changed, getDraft, removePendingAnnotation, routeChat, S, setDraft, touch, updatePendingAnnotationNote, useShell } from "./store";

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
        <span className="row-title">{plain(s.title) || S.agents[conv] || "Untitled"}</span>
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
  // Every badge's corner: what its agent is doing.
  useEffect(() => {
    Badge.setMembers([...S.sessions.values()].map((s) => ({
      ...lookOf(s.id),
      state: stateOf(s) === "idle" ? "still" : stateOf(s),
      unread: (S.route.name !== "chat" || S.route.id !== s.id) && (s.unreadAt || 0) > (s.readAt || 0),
    })));
  });
  return <div id="agents">{rows}</div>;
}

function Side() {
  const r = S.route.name;
  return (
    <aside id="side" aria-label="Navigation">
      <div className="brand">
        <span className="brand-name">Agentix</span>

      </div>
      <nav className="side-scroll">
        {S.homeID && <AgentRow conv={S.homeID} child={false} />}
        <a className={`row${r === "channels" ? " on" : ""}`} href="#/channels" data-route="channels">
          <span className="row-sym"><Icon><path d="M9 3 7 21M17 3l-2 18M4 8.5h17M3 15.5h17" /></Icon></span>
          <span className="row-text"><span className="row-title">Channels</span></span>
        </a>
        <a className={`row${r === "wiki" ? " on" : ""}`} href="#/wiki" data-route="wiki">
          <span className="row-sym"><Icon><path d="M5 4.5h9.5a2 2 0 0 1 2 2v13H7a2 2 0 0 1-2-2Z" /><path d="M5 17.5a2 2 0 0 1 2-2h9.5" /></Icon></span>
          <span className="row-text"><span className="row-title">Wiki</span></span>
        </a>
        <div className="side-head">Agents</div>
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
    title = plain(s && s.title) || "Conversation";
    sub = (s && s.cwd) || "";
  } else title = r.name === "channels" ? "Channels" : r.name === "wiki" ? "Wiki" : S.note || "Waiting for Everything";
  useEffect(() => { document.title = `${title} - Agentix`; });
  const chat = routeChat();
  const working = !!(chat && chat.state.working);
  const readOnly = !!(chat && (chat.state.canSend === false || chat.state.subagent));
  return (
    <header id="bar">
      <button className="icon-btn" id="menu" type="button" aria-label="Show navigation" onClick={() => { S.drawer = true; changed(); }}>
        <Icon><path d="M4 7h16M4 12h16M4 17h16" /></Icon>
      </button>
      <span id="bar-mark" role={r.name === "chat" ? "button" : undefined} tabIndex={r.name === "chat" ? 0 : undefined}
        aria-label={r.name === "chat" ? "Open agent details" : undefined}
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
      <button className="icon-btn" id="recycle" type="button" aria-label="Recycle context" title="Recycle context"
        hidden={!(r.name === "chat" && isBoardAgent(r.id) && !S.archivedSessions.has(r.id) && !readOnly)} disabled={S.sending || working} onClick={() => recycle()}>
        <Icon><path d="M21 12a9 9 0 1 1-2.64-6.36" /><path d="M21 3v6h-6" /></Icon>
      </button>
    </header>
  );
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
  const { text: draft, annotations } = getDraft(r);
  const [inspectId, setInspectId] = useState<string | null>(null);
  const [inspectNote, setInspectNote] = useState("");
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

  // The field grows with its text, up to 40% of the window.
  useLayoutEffect(() => {
    const el = area.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, Math.round(window.innerHeight * 0.4))}px`;
  }, [draft, annotations]);

  useEffect(() => {
    if (r.name === "waiting") return;
    if (S.composerFocusTick !== lastFocusTick.current) {
      lastFocusTick.current = S.composerFocusTick;
      if (r.name === "chat") area.current?.focus();
    }
  }, [S.composerFocusTick, r.name]);

  const canSend = Boolean(draft.trim() || annotations.length);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = draft.trim();
    if (!trimmed && !annotations.length) return;
    const prevDraft = draft;
    const prevAnnotations = annotations;
    const payload = prevAnnotations.length ? composeAnnotations(prevAnnotations, trimmed) : prevDraft;
    const targetRoute = r;
    setInspectId(null);
    setDraft({ text: "", annotations: [] }, targetRoute);
    toChat({ type: "composerSent" });
    // A message that did not go out comes back to the field, unless something new was typed.
    if (!(await send(payload, false))) {
      const cur = getDraft(targetRoute);
      setDraft({
        text: cur.text || prevDraft,
        annotations: cur.annotations.length ? cur.annotations : prevAnnotations,
      }, targetRoute);
    }
  };
  const keyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key !== "Enter" || e.shiftKey || e.nativeEvent.isComposing || touch()) return;
    e.preventDefault();
    e.currentTarget.form?.requestSubmit();
  };
  const pick = setModel;

  return (
    <form id="composer" hidden={r.name !== "chat"} autoComplete="off" onSubmit={submit}>
      {inspected ? (
        <div className="composer-ann-inspector" role="dialog" aria-label="Annotation details">
          <div className="composer-ann-insp-head">
            <span>{inspected.source.label || "Annotation"}</span>
            <button type="button" className="composer-quote-clear" aria-label="Close" onClick={() => setInspectId(null)}>×</button>
          </div>
          {inspected.excerpt ? <div className="composer-ann-insp-excerpt">{inspected.excerpt}</div> : null}
          <input
            type="text"
            className="composer-ann-insp-input"
            value={inspectNote}
            placeholder="Reply"
            aria-label="Edit annotation note"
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
              Remove
            </button>
            <button type="button" className="composer-ann-insp-btn primary" onClick={() => { updatePendingAnnotationNote(inspected.id, inspectNote, r); setInspectId(null); }}>
              Save
            </button>
          </div>
        </div>
      ) : null}
      <div className="composer-box">
        <div className="composer-field">
          {annotations.length ? (
            <div className="composer-ann-shelf" role="list" aria-label="Annotations">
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
                    aria-label="Remove quote"
                    onClick={(e) => { e.stopPropagation(); removePendingAnnotation(ann.id, r); }}
                  >×</button>
                </div>
              ))}
            </div>
          ) : null}
          <textarea id="draft" ref={area} rows={1} aria-label="Message" value={draft} disabled={readOnly}
            placeholder={readOnly ? "This conversation takes no messages" : "Ask anything"}
            onChange={(e) => setDraft({ text: e.target.value }, r)} onKeyDown={keyDown} />
        </div>
        <div className="composer-row">
          <label className="model-pick" hidden={!groups.length}>
            <span id="model-name">{label}</span>
            <select id="model" aria-label="Model" value={value} onChange={(e) => pick(e.target.value)}>
              {groups.map((g, i) => {
                const options = g.items.map((o) => <option key={o.value} value={o.value}>{o.label}</option>);
                return g.group ? <optgroup key={g.group} label={g.group}>{options}</optgroup> : <Fragment key={i}>{options}</Fragment>;
              })}
            </select>
          </label>
          <span className="composer-note" id="composer-note" role="status">{S.note}</span>
          <button className="round-btn" id="stop" type="button" aria-label="Stop" hidden={!working} onClick={() => toChat({ type: "command", name: "stop" })}>
            <Icon><rect x="7" y="7" width="10" height="10" rx="2" /></Icon>
          </button>
          <button className="round-btn send" id="send" type="submit" aria-label="Send" disabled={S.sending || !canSend || readOnly}>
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
      <button type="button" className="lightbox-close" aria-label="Close" onClick={close}>×</button>
      <img alt="" src={S.lightbox} />
    </div>,
    document.body,
  );
}

export function App() {
  useShell();
  useEffect(() => { document.body.classList.toggle("drawer-open", S.drawer); });
  return (
    <>
      <Side />
      <div id="scrim" hidden={!S.drawer} onClick={() => { S.drawer = false; changed(); }} />
      <main id="main">
        <Bar />
        <Frames />
        <Composer />
      </main>
      <AgentDetail />
      <Lightbox />
    </>
  );
}
