// The Channels page's React tree: the static frame of the four areas, and what renders from the
// page's state — the channel list, the posts, the graph's settings and time range. The diagram and
// the graph are drawn by hand into the elements this tree hands over (dom.ts `els`).
import { memo, useState, useSyncExternalStore } from "react";
import { annotationsToMarkdown } from "../chat/annotations";
import { esc } from "../shared/html";
import type { SwarmMarkdown as SwarmMarkdownApi } from "../markdown";
const SwarmMarkdown: typeof SwarmMarkdownApi = window.SwarmMarkdown;
import { C, chip, clock, dayLabel, look, rangeOf, RANGES, recips, S, type Post } from "./data";
import { els, motion, subscribe, version } from "./dom";
import { zoomButton } from "./graph";
import { pickPost, select, setForce, setHours, setLevel, setPerson, setSilent } from "./sync";
import { lang, t } from "../shared/i18n";

const usePart = (part: Parameters<typeof version>[0]) => useSyncExternalStore(subscribe, () => version(part));

// ---- Channel list -----------------------------------------------------------------------------
function ChannelList() {
  usePart("channels");
  return (
    <div id="chlist">
      <button className={`ch all${S.channel ? "" : " on"}`} data-ch="" onClick={() => select("")}><span className="n">{t("All Channels")}</span></button>
      <div className="chhead">{t(rangeOf(C.hours).label)}</div>
      {S.channels.map((c) => (
        <button key={c.name} className={`ch${c.name === S.channel ? " on" : ""}`} data-ch={c.name} title={c.name} onClick={() => select(c.name)}>
          <span className="n">{c.name}</span>
        </button>
      ))}
    </div>
  );
}

// ---- Posts ------------------------------------------------------------------------------------
SwarmMarkdown.mention = (id) => (look(id).known ? chip(id, 13) : null);
// Rendered Markdown is kept per text and invalidated whenever agent looks or the language change (bounded LRU-ish map).
const BODY_CACHE_MAX = 600;
const bodyCache = new Map<string, string>();
let bodyCacheKey = "";
function body(text: string, looksVer: number) {
  const key = `${looksVer}|${lang()}`;
  if (bodyCacheKey !== key) {
    bodyCache.clear();
    bodyCacheKey = key;
    SwarmMarkdown.contextKey = key;
  }
  let html = bodyCache.get(text);
  if (html === undefined) {
    // The @ids a post opens with are its addressees, shown in its head already.
    const t = annotationsToMarkdown(String(text || "").replace(/^\s*(?:@[\w.-]+[ \t,，]*)+/, "").replace(/^\s+/, ""));
    try { html = SwarmMarkdown.render(t); } catch (_) { html = `<p>${esc(t)}</p>`; }
    if (bodyCache.size >= BODY_CACHE_MAX) {
      const oldest = bodyCache.keys().next().value;
      if (oldest !== undefined) bodyCache.delete(oldest);
    }
    bodyCache.set(text, html);
  }
  return html;
}
const ARR = '<svg class="arr" width="10" height="10" viewBox="0 0 10 10" aria-hidden="true"><path d="M1.5 5h7M6 2.5L8.5 5 6 7.5" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>';

// One post. Its `cur` and `flash` marks are set by sync.ts (setAnchor), never by React.
const PostRow = memo(function PostRow({ p, showChannel, looksVer }: { p: Post; showChannel: boolean; looksVer: number; spoken: string }) {
  const rs = recips(p);
  const head = `<span class="t">${clock(new Date(p.ts))}</span>${chip(p.sender)}` +
    `${rs.length ? ARR + rs.slice(0, 4).map((r) => chip(r)).join(" ") + (rs.length > 4 ? ` +${rs.length - 4}` : "") : ""}` +
    `${showChannel ? `<span class="chn"># ${esc(p.channel)}</span>` : ""}`;
  return (
    <article className="post" data-seq={p.seq}>
      <div className="hd" dangerouslySetInnerHTML={{ __html: head }} />
      {p.title ? <div className="tt">{p.title}</div> : null}
      {p.cite ? <div className="post-cite" dangerouslySetInnerHTML={{ __html: body(p.cite, looksVer) }} /> : null}
      {p.text ? <div className="bd" dangerouslySetInnerHTML={{ __html: body(p.text, looksVer) }} /> : null}
    </article>
  );
});

function Posts() {
  usePart("posts");
  let inner: React.ReactNode;
  if (S.loading) inner = <div className="wait waits"><span className="spinner" /></div>;
  else if (S.error) inner = <div className="empty">{S.error}</div>;
  else if (!S.posts.length) inner = <div className="empty">{t("No Posts")}</div>;
  else {
    const rows: React.ReactNode[] = [];
    let lastDay = "";
    for (const p of S.posts) {
      const d = new Date(p.ts);
      if (d.toDateString() !== lastDay) { lastDay = d.toDateString(); rows.push(<div key={`d${p.seq}`} className="day">{dayLabel(d)}</div>); }
      rows.push(<PostRow key={p.seq} p={p} showChannel={!S.channel} looksVer={S.looksVer} spoken={lang()} />);
    }
    inner = rows;
  }
  return (
    <div
      id="posts"
      ref={(el) => { if (el) els.postsEl = el; }}
      onClick={(e) => {
        if (String(window.getSelection() || "")) return;
        const row = (e.target as Element).closest<HTMLElement>(".post");
        if (row) pickPost(Number(row.dataset.seq));
      }}
    >
      {inner}
    </div>
  );
}

// ---- Graph controls: settings card, time range, zoom -------------------------------------------
const SETTINGS_ICON = (
  <svg width="15" height="15" viewBox="0 0 15 15" aria-hidden="true">
    <path d="M2 4h6.5M11.5 4H13M2 11h1.5M6.5 11H13" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    <circle cx="10" cy="4" r="1.75" fill="none" stroke="currentColor" strokeWidth="1.5" />
    <circle cx="5" cy="11" r="1.75" fill="none" stroke="currentColor" strokeWidth="1.5" />
  </svg>
);
const FIT_ICON = (
  <svg width="14" height="14" viewBox="0 0 14 14">
    <path d="M1.5 5V1.5H5M9 1.5h3.5V5M12.5 9v3.5H9M5 12.5H1.5V9" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);
const LEVELS: [typeof C.level, string][] = [["top", "Pinned Hosts"], ["cross", "Cross-Group"], ["all", "All"]];
const FORCES: ["repel" | "link" | "size", string, number, number, number][] = [
  ["repel", "Repel", 60, 800, 10],
  ["link", "Link Length", 10, 160, 2],
  ["size", "Mark Size", 0.6, 1.8, 0.05],
];

function GraphControls() {
  usePart("settings");
  const [open, setOpen] = useState(false);
  const toggle = () => {
    const card = document.getElementById("gcard");
    const next = card ? card.hidden : !open;
    if (card) motion()?.present(card, next, "pop");
    setOpen(next);
  };
  return (
    <>
      <button id="gset" className={open ? "on" : undefined} aria-label={t("Graph Settings")} onClick={toggle}>{SETTINGS_ICON}</button>
      <div id="grange" role="radiogroup" aria-label={t("Time Range")}>
        {RANGES.map((r) => (
          <button key={r.hours} role="radio" data-hours={r.hours} className={r.hours === C.hours ? "on" : undefined}
            aria-checked={r.hours === C.hours ? "true" : "false"} onClick={() => setHours(r.hours)}>{r.short}</button>
        ))}
      </div>
      <div id="gcard" ref={(el) => { if (el && !el.dataset.motionInit) { el.dataset.motionInit = "1"; el.hidden = true; } }}>
        <div className="gsec">{t("Agents")}</div>
        <div className="seg" role="radiogroup" aria-label={t("Agents Shown")}>
          {LEVELS.map(([lv, label]) => (
            <button key={lv} data-level={lv} className={C.level === lv ? "on" : undefined} onClick={() => setLevel(lv)}>{t(label)}</button>
          ))}
        </div>
        <label className="grow"><span>{t("Agents Without Posts")}</span><input type="checkbox" id="g-silent" className="sw" checked={C.silent} onChange={(e) => setSilent(e.target.checked)} /></label>
        <label className="grow"><span>{t("Show Me")}</span><input type="checkbox" id="g-person" className="sw" checked={!!C.person} onChange={(e) => setPerson(e.target.checked)} /></label>
        <div className="gsec">{t("Forces")}</div>
        {FORCES.map(([k, label, min, max, step]) => (
          <label key={k} className="grow"><span>{t(label)}</span>
            <input type="range" id={`g-${k}`} min={min} max={max} step={step} value={C[k]} onChange={(e) => setForce(k, Number(e.target.value))} />
          </label>
        ))}
      </div>
      <div id="zoom">
        <button data-z="out" aria-label={t("Zoom Out")} onClick={() => zoomButton("out")}>−</button>
        <button data-z="fit" aria-label={t("Fit")} onClick={() => zoomButton("fit")}>{FIT_ICON}</button>
        <button data-z="in" aria-label={t("Zoom In")} onClick={() => zoomButton("in")}>+</button>
      </div>
    </>
  );
}

// ---- The page -----------------------------------------------------------------------------------
// Rendered once, and again when the language changes. Otherwise only the parts above render again.
export function App() {
  return (
    <>
      <nav id="chans" className="card" aria-label={t("Channels")}><ChannelList /></nav>
      <section id="seq" className="card" aria-label={t("Sequence")}>
        <div id="seqscroll" ref={(el) => { if (el) els.seqScroll = el; }}>
          <div id="seqcanvas" ref={(el) => { if (el) els.seqCanvas = el; }}>
            <div id="band" ref={(el) => { if (el) els.seqBand = el; }} />
            <svg id="seqsvg" aria-hidden="true" ref={(el) => { if (el) els.seqSvg = el; }} />
            <div id="head" ref={(el) => { if (el) els.seqHead = el; }} />
          </div>
        </div>
        <div id="lanebox"><div id="lanes" ref={(el) => { if (el) els.lanesEl = el; }} /></div>
      </section>
      <section id="graph" className="card" aria-label={t("Agents")} ref={(el) => { if (el) els.graphEl = el; }}>
        <div id="gview" ref={(el) => { if (el) els.gview = el; }}>
          <svg id="links" aria-hidden="true" ref={(el) => { if (el) els.linksEl = el; }} />
          <div id="nodes" ref={(el) => { if (el) els.nodesEl = el; }} />
        </div>
        <GraphControls />
      </section>
      <section id="timeline" aria-label={t("Posts")} ref={(el) => { if (el) els.tlEl = el; }}><Posts /></section>
    </>
  );
}
