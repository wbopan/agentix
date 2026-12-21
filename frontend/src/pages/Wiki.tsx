// The Wiki page. Wide windows: the day strip as a card across the top (#top), the tree a card on the
// left (#list), what is picked a card on the right (#detail). Narrow: strip and tree in one grouped
// column; a file or the changes push in.
import { Fragment, useLayoutEffect, useRef, type ReactNode } from "react";
import { post } from "../shared/page-bridge";
import { Editor, focusEditor } from "./editor";
import { agoShort, dayName, durShort, keyDate, kfmt, md, MON, rangeName, short, toDate, tokensOf, utf8, WD } from "./format";
import { Ic } from "./Icon";
import { popDetail } from "./nav";
import { render, S, type Any, type Rule } from "./state";
import { confirmDlg, menu, motion } from "./ui";
import {
  CHANGES, countsByPath, createFile, createRule, deleteRuleItem, fileAt, fileDraft, frontmatter, inRange, isNew, libraryBytes,
  pick, prettyName, rangeItems, revertFileDraft, revertInstr, ruleOf, SIDECAR, sizeDelta, triggerDream, writeFile,
} from "./wiki-data";
import { Empty, Loading } from "./common";

// ---- Small marks ------------------------------------------------------------------------------
const MARK: Record<string, string> = {
  agentix: '<path d="M19 4.5 4.5 9.6l6 2.9 2.9 6Z" fill="#fff" stroke="#fff" stroke-width="1.6" stroke-linejoin="round"/>',
  gemini: '<path d="M12 3.5 13.8 10 20.5 12l-6.7 2L12 20.5 10.2 14 3.5 12l6.7-2Z" fill="none" stroke="#fff" stroke-width="2.4" stroke-linejoin="round"/>',
  claude: '<path d="M12 3.5v17M3.5 12h17M6 6l12 12M18 6 6 18" stroke="#fff" stroke-width="2.6" stroke-linecap="round"/>',
  codex: '<path d="M5.5 8 10.5 12 5.5 16M12.5 16h6" fill="none" stroke="#fff" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/>',
};
const InstrIcon = ({ k }: { k: string }) => (
  <span className={`imark ${k}`}><svg aria-hidden="true" width="10" height="10" viewBox="0 0 24 24" dangerouslySetInnerHTML={{ __html: MARK[k] }} /></span>
);
const DocIcon = () => <Ic name="doc" size={S.narrow ? 18 : 15} color="var(--ink3)" sw={1.6} />;
function RuleIcon({ r }: { r: Rule }) {
  const eng = (r && r.engines) || [];
  if (eng.length >= 2) return <InstrIcon k="agentix" />;
  if (eng.includes("gemini")) return <InstrIcon k="gemini" />;
  if (eng.includes("claude")) return <InstrIcon k="claude" />;
  if (eng.includes("codex")) return <InstrIcon k="codex" />;
  return <DocIcon />;
}
function EngineChips({ r }: { r: Rule }) {
  const eng = (r && r.engines) || [];
  return (
    <>
      {eng.includes("claude") && <span className="chip claude">Claude</span>}
      {eng.includes("codex") && <span className="chip codex">Codex</span>}
      {eng.includes("gemini") && <span className="chip gemini">Gemini</span>}
      {r && r.editable === false && <span className="chip grey">Read-only</span>}
      {r && r.trigger && r.trigger !== "always_on" && <span className="chip grey">{r.trigger}</span>}
    </>
  );
}
const FolderIcon = () => (
  <svg aria-hidden="true" className="fold" width="18" height="14" viewBox="0 0 30 24"><path d="M2 5a3 3 0 0 1 3-3h6.5l2.5 3h11a3 3 0 0 1 3 3v12a3 3 0 0 1-3 3H5a3 3 0 0 1-3-3Z" fill="#5ac8fa" /><path d="M2 9h26v11a3 3 0 0 1-3 3H5a3 3 0 0 1-3-3Z" fill="#32ade6" /></svg>
);
const ChevRow = () => <Ic name="chev" size={13} color="var(--chev)" sw={2.2} className="chev" />;
function Badge({ c }: { c?: { n: number; c: number } }) {
  if (!c || !(c.n + c.c)) return null;
  return <span className="bdg num">{c.n ? <b className="add">+{c.n}</b> : null}{c.c ? <b className="chg">~{c.c}</b> : null}</span>;
}
const Tokens = ({ bytes }: { bytes: number }) => <span className="v num">{kfmt(tokensOf(bytes))}</span>;

// ---- Timeline ---------------------------------------------------------------------------------
// The day strip keeps its scroll position across draws and starts at the newest day.
let stripLeft: number | null = null;
function Strip() {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const s = ref.current!;
    s.scrollLeft = stripLeft == null ? s.scrollWidth : stripLeft;
  }, []);
  const days: Any[] = S.tl.days;
  const max = Math.max(1, ...days.map((d) => Math.max(d.added, d.changed)));
  const H = S.narrow ? 24 : 22;
  const bar = (n: number, cls: string) => <i className={cls} style={{ height: `${n ? Math.max(3, Math.round((n / max) * H)) : 0}px` }} />;
  const span = S.range![0] !== S.range![1];
  return (
    <div className="dstrip" id="dstrip" ref={ref} onScroll={(e) => { stripLeft = e.currentTarget.scrollLeft; }}>
      {days.map((d) => {
        const on = inRange(d.day), a = d.day === S.range![0], b = d.day === S.range![1];
        const dt = keyDate(d.day);
        const wd = dt.getUTCDate() === 1 ? MON[dt.getUTCMonth()] : WD[dt.getUTCDay()];
        return (
          <div key={d.day} className={`tday${on ? " on" : ""}${a || b ? " end" : ""}`} data-day={d.day} role="button" aria-label={`${dayName(d.day)}, ${d.added} new, ${d.changed} changed`}>
            <span className="wd">{wd}</span>
            <span className="num">{on && span && <span className={`cap${a ? " f" : ""}${b ? " l" : ""}`} />}<b>{dt.getUTCDate()}</b></span>
            <span className="act">{d.added + d.changed ? <>{bar(d.added, "n")}{bar(d.changed, "c")}</> : <i className="z" />}</span>
          </div>
        );
      })}
    </div>
  );
}
export function TimelineCard() {
  const items = rangeItems();
  const n = items.filter(isNew).length, c = items.length - n;
  const delta = tokensOf(sizeDelta());
  return (
    <div className="mcard tl">
      <div className="tl-head">
        <div className="tl-l">
          <div className="tl-title">{rangeName(S.range!)}</div>
          <div className="tl-sub num"><span className="add">{n} new</span>, <span className="chg">{c} changed</span>, {delta < 0 ? "−" : "+"}{kfmt(Math.abs(delta))} tokens</div>
        </div>
        <div className="tl-r">
          <div className="tl-size num">{kfmt(tokensOf(libraryBytes()))} <small>tokens</small></div>
          <div className="tl-sub num">{S.files!.length} files</div>
        </div>
      </div>
      <Strip />
    </div>
  );
}

// ---- Tree -------------------------------------------------------------------------------------
function sidecarSummary() {
  const st = S.status;
  if (!st) return { dot: "quiet", label: "", bad: false, dreaming: false };
  const r = st.runner || {};
  const pending = (st.inbox && st.inbox.pending) || 0;
  const failing = (r.failing && r.failing.length) || 0;
  const dreaming = !!(r.dream && r.dream.running) || st.dream_requested > 0;
  if (st.stale) return { dot: "bad", label: pending ? `${pending} queued` : "Offline", bad: true, dreaming: false };
  if (failing || pending >= 20) return { dot: "bad", label: pending ? `${pending} stuck` : "Error", bad: true, dreaming };
  if (dreaming) return { dot: "ok", label: "Dreaming", bad: false, dreaming: true };
  return { dot: "ok", label: agoShort(r.last_pass_at), bad: false, dreaming: false };
}

function Row({ act, v, icon, name, right, kid, twisty }: { act: "pick" | "folder"; v: string; icon: ReactNode; name: string; right: ReactNode; kid?: boolean; twisty?: boolean | null }) {
  const on = S.pick === v && !S.narrow;
  const click = act === "pick" ? () => pick(v) : () => toggleFolder(v);
  return (
    <div className={`frow${on ? " on" : ""}${kid ? " kid" : ""}`} data-act={act} data-v={v} onClick={click}>
      <span className="tw">{twisty != null && <Ic name={twisty ? "chevd" : "chev"} size={10} color="var(--ink4)" sw={2.6} />}</span>
      {icon}<span className="n">{name}</span>{right}{act === "folder" ? <span className="chev-pad" /> : <ChevRow />}
    </div>
  );
}
function toggleFolder(v: string) {
  const opening = !S.open.has(v);
  if (opening) S.open.add(v); else S.open.delete(v);
  render();
  const m = motion();
  if (opening && m) {
    const kids = [...document.querySelectorAll(`#list .frow.kid[data-v^="${CSS.escape(v)}/"]`)].slice(0, 12);
    for (const k of kids) m.reveal(k, 0, { duration: 180 });
  }
}

function NewRule() {
  const nr = S.newRule!;
  const eng = nr.engines || ["claude", "codex", "gemini"];
  const mode = eng.length >= 2 ? "all" : eng[0];
  const seg = (id: string, label: string) => (
    <button className={`seg${mode === id ? " on" : ""}`} data-act="rule-eng" data-v={id} onClick={() => {
      nr.engines = id === "all" ? ["claude", "codex", "gemini"] : [id];
      render();
      document.querySelector<HTMLInputElement>("#newrule")?.focus();
    }}>{label}</button>
  );
  return (
    <div className="newrule">
      <input id="newrule" placeholder="rule-name.md" defaultValue={nr.name || ""} autoCapitalize="off" autoComplete="off" spellCheck={false}
        onInput={(e) => { nr.name = e.currentTarget.value; }}
        onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) createRule(); }} />
      <div className="newrule-bar">
        <div className="newrule-eng">{seg("all", "All")}{seg("gemini", "Gemini")}{seg("claude", "Claude")}{seg("codex", "Codex")}</div>
        <button className="pbtn small primary" data-act="create-rule" onClick={() => createRule()}>Create</button>
        <button className="pbtn small" data-act="cancel-new-rule" onClick={() => { S.newRule = null; render(); }}>Cancel</button>
      </div>
    </div>
  );
}

function TreeRows() {
  const by = countsByPath(rangeItems());
  const q = S.query.trim().toLowerCase();
  const match = (f: Any) => !q || f.path.toLowerCase().includes(q) || f.content.toLowerCase().includes(q);
  const all = S.tl ? rangeItems() : [];
  const total = { n: all.filter(isNew).length, c: all.length - all.filter(isNew).length };
  const sz = S.narrow ? 18 : 15;
  const out: ReactNode[] = [];
  if (!q) out.push(<Row key="r:changes" act="pick" v={CHANGES} icon={<span className="ti"><Ic name="clock" size={sz} color="var(--blue)" sw={1.8} /></span>} name="Changes" right={<Badge c={total} />} />);
  if (!q || "sidecar dream".includes(q)) {
    const sc = sidecarSummary();
    const icon = <span className={`imark sidecar${sc.bad ? " bad" : ""}`}><span className={`dot ${sc.dot}`} /></span>;
    const right = sc.dreaming ? <span className="v"><span className="spinner sm" /></span>
      : sc.label ? <span className={`v num${sc.bad ? " bad" : ""}`}>{sc.label}</span> : null;
    out.push(<Row key="r:sidecar" act="pick" v={SIDECAR} icon={icon} name="Sidecar" right={right} />);
  }
  const matchedRules = S.rules.filter((r) => {
    const it = S.instr[r.key] || ({} as Any);
    const text = it.draft ?? it.text ?? "";
    if (!q) return true;
    return `${r.title} ${r.path} ${(r.mounts || []).join(" ")} ${(r.engines || []).join(" ")} ${text}`.toLowerCase().includes(q);
  });
  if (!q || matchedRules.length || S.newRule || S.instrError) {
    out.push(
      <div key="h:rules" className="tree-sec"><span>Rules</span>
        <button className="tree-add" data-act="new-rule" aria-label="New Rule" onClick={() => {
          S.newRule = S.newRule || { name: "", engines: ["claude", "codex", "gemini"] };
          render();
          document.querySelector<HTMLInputElement>("#newrule")?.focus();
        }}><Ic name="plus" size={12} color="currentColor" sw={2.2} /></button>
      </div>,
    );
    if (S.newRule) out.push(<NewRule key="newrule" />);
    if (S.instrError && !matchedRules.length) out.push(<div key="rules-err" className="frow"><span className="n err">{S.instrError}</span></div>);
    for (const r of matchedRules) {
      const it = S.instr[r.key] || ({} as Any);
      const text = it.draft ?? it.text ?? "";
      out.push(<Row key={`r:${r.key}`} act="pick" v={r.key} icon={<RuleIcon r={r} />} name={r.title} right={it.error ? null : <Tokens bytes={utf8(text)} />} />);
    }
  }
  const fileRow = (f: Any, kid: boolean) => {
    const b = by.get(f.path);
    return <Row key={`f:${f.path}`} act="pick" v={f.path} icon={<DocIcon />} name={prettyName(f.path)} right={b && b.n + b.c ? <Badge c={b} /> : <Tokens bytes={utf8(f.content)} />} kid={kid} />;
  };
  const files = S.files!;
  const missingDrafts = Object.entries(S.drafts)
    .filter(([path, d]) => d.text != null && !fileAt(path))
    .map(([path, d]) => ({ path, content: d.text || "", missing: true }));
  const allFiles = [...files, ...missingDrafts];
  const top = allFiles.filter((f) => !f.path.includes("/") && match(f));
  const first = ["profile.md", "preferences.md"];
  top.sort((a, b) => ((first.indexOf(a.path) + 1 || 9) - (first.indexOf(b.path) + 1 || 9)) || a.path.localeCompare(b.path));
  const folders = new Map<string, Any[]>();
  for (const f of allFiles) if (f.path.includes("/") && match(f)) {
    const k = f.path.slice(0, f.path.indexOf("/"));
    if (!folders.has(k)) folders.set(k, []);
    folders.get(k)!.push(f);
  }
  if (top.length || folders.size) out.push(<div key="h:memory" className="tree-sec"><span>Memory</span></div>);
  for (const f of top) out.push(fileRow(f, false));
  for (const [k, list] of [...folders.entries()].sort()) {
    const open = !!q || S.open.has(k) || list.some((f) => f.missing);
    const sum = { n: 0, c: 0 };
    for (const f of list) { const c = by.get(f.path); if (c) { sum.n += c.n; sum.c += c.c; } }
    const right = sum.n + sum.c ? <Badge c={sum} /> : <Tokens bytes={list.reduce((n, f) => n + utf8(f.content), 0)} />;
    out.push(<Row key={`d:${k}`} act="folder" v={k} icon={<FolderIcon />} name={prettyName(k)} right={right} twisty={open} />);
    if (open) for (const f of list) out.push(fileRow(f, true));
  }
  return out.length ? <>{out}</> : <div className="empty" style={{ padding: "40px 0" }}>No Files</div>;
}

let searchTimer: ReturnType<typeof setTimeout> | undefined;
export function SearchField({ placeholder }: { placeholder: string }) {
  return (
    <label className="search"><Ic name="search" size={14} />
      <input id="q" type="search" placeholder={placeholder} defaultValue={S.query} autoComplete="off" autoCapitalize="off" spellCheck={false}
        onInput={(e) => {
          S.query = e.currentTarget.value;
          clearTimeout(searchTimer);
          searchTimer = setTimeout(() => { searchTimer = undefined; render(); }, 100);
        }}
        onKeyDown={(e) => {
          if (e.key === "Escape" && S.searching) { clearTimeout(searchTimer); searchTimer = undefined; S.searching = false; S.query = ""; render(); }
        }} />
    </label>
  );
}

function Tree() {
  return (
    <>
      {S.searching && <SearchField placeholder={`Search ${S.files!.length} files`} />}
      {S.newFile != null && (
        <div className="newrow">
          <input id="newfile" placeholder="topics/name.md" defaultValue={S.newFile} autoCapitalize="off" autoComplete="off" spellCheck={false}
            onInput={(e) => { S.newFile = e.currentTarget.value; }}
            onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) createFile(e.currentTarget.value); }} />
          <button className="pbtn small primary" data-act="create-file" onClick={() => createFile(S.newFile || "")}>Create</button>
          <button className="pbtn small" data-act="cancel-new" onClick={() => { S.newFile = null; render(); }}>Cancel</button>
        </div>
      )}
      <div className="tree grp"><TreeRows /></div>
    </>
  );
}

export function MemoryList() {
  if (!S.tl || !S.files) return S.memError ? <Empty title="Wiki Unavailable" sub={S.memError} /> : <Loading />;
  if (S.narrow) return <div className="list-inner"><TimelineCard /><div className="group-h">Files</div><Tree /></div>;
  return <div className="list-inner tree-card"><Tree /></div>;
}

// ---- Changes ----------------------------------------------------------------------------------
// Word-level diff of an edited entry: removed words struck, added ones marked.
const words = (s: string) => s.match(/[A-Za-z0-9_.\-\/]+|\s+|./gu) || [];
function WordDiff({ a, b }: { a: string; b: string }) {
  const A = words(a), B = words(b), n = A.length, m = B.length;
  if (!a || n * m > 250000) return <>{b}</>;
  const L = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i][j] = A[i] === B[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  let i = 0, j = 0, text = "", del = "", ins = "";
  const out: ReactNode[] = [];
  const flushText = () => { if (text) { out.push(text); text = ""; } };
  const flush = () => {
    if (del.trim()) { flushText(); out.push(<del key={out.length}>{del}</del>); }
    if (ins.trim()) { flushText(); out.push(<ins key={out.length}>{ins}</ins>); } else text += ins;
    del = ""; ins = "";
  };
  while (i < n || j < m) {
    if (i < n && j < m && A[i] === B[j]) { flush(); text += B[j]; i++; j++; }
    else if (i < n && (j >= m || L[i + 1][j] >= L[i][j + 1])) del += A[i++];
    else ins += B[j++];
  }
  flush();
  flushText();
  return <>{out}</>;
}
const DTag = ({ cls, verb, k }: { cls: string; verb: string; k: string }) => <span className={`dtag ${cls}`}>{verb ? verb + " " : ""}{dayName(k)}</span>;
function ItemRow({ it }: { it: Any }) {
  const row = (cls: string, body: ReactNode, tag: ReactNode) => <div className={`ent ${cls}`}><span className="t sel-text">{body}</span>{tag}</div>;
  switch (it.kind) {
    case "new": return row("new", it.text, <DTag cls="add" verb="Added" k={it.day} />);
    case "edit": return row("chg", <WordDiff a={it.old || ""} b={it.text} />, <DTag cls="chg" verb="Changed" k={it.day} />);
    case "gone": return it.text === "File deleted" ? row("chg", "File deleted", <DTag cls="chg" verb="" k={it.day} />) : row("chg", <del>{it.text}</del>, <DTag cls="chg" verb="Removed" k={it.day} />);
    case "file": return row("new", it.text || "New file", <DTag cls="add" verb="Created" k={it.day} />);
    case "rewrite": return row("chg", `Rewritten, ${it.add} entries in, ${it.rem} out`, <DTag cls="chg" verb="" k={it.day} />);
    default: return row("chg", <>{it.text} <span className="dim">({it.files} files)</span></>, <DTag cls="chg" verb="" k={it.day} />);
  }
}
function Changes() {
  const items = rangeItems();
  const groups = new Map<string, Any[]>();
  for (const it of items) { if (!groups.has(it.path)) groups.set(it.path, []); groups.get(it.path)!.push(it); }
  const n = items.filter(isNew).length, c = items.length - n;
  const files = [...groups.keys()].filter(Boolean).length;
  return (
    <div className="scroll"><div className="pane-body">
      <div className="c-head"><div className="c-title">{rangeName(S.range!)}</div><div className="c-sub num">{n} new, {c} changed in {files} {files === 1 ? "file" : "files"}</div></div>
      {groups.size ? [...groups.entries()].map(([p, list]) => (
        <Fragment key={p || ""}>
          {!p ? <div className="sec-h">Whole library</div> : fileAt(p)
            ? <button className="sec-h file" data-act="pick" data-v={p} onClick={() => pick(p)}><DocIcon /><span>{prettyName(p)}</span><span className="dim">{p.includes("/") ? prettyName(p.split("/")[0]) : ""}</span></button>
            : <div className="sec-h"><DocIcon /><span>{prettyName(p)}</span></div>}
          <div className="box ents">{list.map((it, i) => <ItemRow key={i} it={it} />)}</div>
        </Fragment>
      )) : <div className="empty" style={{ padding: "60px 0" }}>No Changes</div>}
    </div></div>
  );
}

// ---- A file -----------------------------------------------------------------------------------
const slugOf = (path: string) => path.replace(/^.*\//, "").replace(/\.md$/, "");
function resolveSlug(slug: string) {
  const lower = String(slug || "").toLowerCase();
  return (S.files || []).find((f) => slugOf(f.path).toLowerCase() === lower || (frontmatter(f.content).fields.name || "").toLowerCase() === lower) || null;
}
function outgoingLinks(text: string) {
  const out: string[] = [], re = /\[\[([^\]]+)\]\]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text || ""))) if (!out.includes(m[1])) out.push(m[1]);
  return out;
}
function backlinksOf(path: string) {
  const needle = `[[${slugOf(path)}]]`;
  return (S.files || []).filter((f) => f.path !== path && f.content.includes(needle));
}
function LinksBar({ text }: { text: string }) {
  const links = outgoingLinks(text);
  if (!links.length) return null;
  return (
    <div className="md-links"><span className="lbl">Links</span>
      {links.map((slug) => {
        const target = resolveSlug(slug);
        return target
          ? <button key={slug} className="wchip" data-act="pick" data-v={target.path} onClick={() => pick(target.path)}>{slug}</button>
          : <span key={slug} className="wchip missing">{slug}</span>;
      })}
    </div>
  );
}
const Check = () => <Ic name="check" size={12} color="var(--green)" sw={2.4} />;
function FileFoot({ path }: { path: string }) {
  const f = fileAt(path);
  const d = fileDraft(path);
  if (!f) {
    if (d.text == null) return null;
    return (
      <>
        <span className="err">Deleted elsewhere</span>
        <button className="pbtn small" data-act="file-copy-draft" onClick={() => post({ op: "copy", text: d.text || "" })}>Copy</button>
        <button className="pbtn small" data-act="file-revert" onClick={() => revertFileDraft(path)}>Discard</button>
      </>
    );
  }
  const st = d.state;
  if (st === "editing") return <>Edited</>;
  if (st === "saving") return <>Saving…</>;
  if (st.startsWith("error:")) return <><span className="err">{st.slice(6)}</span><button className="pbtn small" data-act="file-revert" onClick={() => revertFileDraft(path)}>Revert</button></>;
  return <><Check />{st === "saved" ? "Saved" : "Loaded"} {kfmt(tokensOf(utf8(d.text ?? f.content)))} tokens</>;
}
const MoreButton = ({ act, onMore }: { act: string; onMore: (el: Element) => void }) => (
  <div className="c-top"><div className="c-btns">
    <button className="rbtn" aria-label="More" title="More" data-act={act} onClick={(e) => onMore(e.currentTarget)}><Ic name="more" size={16} /></button>
  </div></div>
);
function FileDetail() {
  const path = S.pick || "";
  const f = fileAt(path);
  const d = fileDraft(path);
  if (!f) {
    if (d.text == null) return <Empty title="File Deleted" />;
    return (
      <>
        <div className="c-head instr-head"><div className="c-title">{prettyName(path)}</div></div>
        <Editor key={`missing:${path}`} spec={{ kind: "file", key: path, id: "mdtext", label: prettyName(path), text: d.text, readOnly: true }} />
        <div className="pane-foot"><span className="mono">{path}</span>
          <span className="foot-r">
            <span id="filesavestate" className="num"><FileFoot path={path} /></span>
          </span>
        </div>
      </>
    );
  }
  const text = d.text ?? f.content;
  const backlinks = backlinksOf(f.path);
  const more = (el: Element) => menu(el, [
    { label: "Copy Path", icon: "copy", run: () => post({ op: "copy", text: f.path }) },
    "-",
    { label: "Delete File…", icon: "trash", danger: true, run: () => confirmDlg(`Delete ${f.path}?`, "", "Delete File", true, () => { writeFile(f.path, null, f.sha); S.pick = null; popDetail(); render(); }) },
  ]);
  return (
    <>
      <MoreButton act="file-more" onMore={more} />
      <div className="c-head instr-head"><div className="c-title">{prettyName(f.path)}</div></div>
      <Editor key={`file:${f.path}`} spec={{ kind: "file", key: f.path, id: "mdtext", label: prettyName(f.path), text, readOnly: false }} />
      <div id="mdlinks-slot"><LinksBar text={text} /></div>
      <div className="pane-foot"><span className="mono">{f.path}</span>
        <span className="foot-r">
          {backlinks.length > 0 && <button className="wchip back num" data-act="backlinks" onClick={(e) => menu(e.currentTarget, backlinks.map((b) => ({ label: prettyName(b.path), icon: "doc", run: () => pick(b.path) })))}>{backlinks.length} {backlinks.length === 1 ? "backlink" : "backlinks"}</button>}
          <span id="filesavestate" className="num"><FileFoot path={f.path} /></span>
        </span>
      </div>
    </>
  );
}

// ---- A rule -----------------------------------------------------------------------------------
function InstrFoot({ k }: { k: string }) {
  const x = S.instr[k];
  if (!x) return null;
  const bytes = utf8(x.draft ?? x.text);
  const sizeText = x.max ? `${kfmt(tokensOf(bytes))} tokens, ${(bytes / 1000).toFixed(1)} / ${Math.round(x.max / 1000)} KB` : `${kfmt(tokensOf(bytes))} tokens`;
  if (x.editable === false) return <>Read-only, {sizeText}</>;
  const st = x.state;
  if (st === "editing") return <>Edited</>;
  if (st === "saving") return <>Saving…</>;
  if (st.startsWith("error:")) return <><span className="err">{st.slice(6)}</span><button className="pbtn small" data-act="instr-revert" onClick={() => revertInstr(k)}>Revert</button></>;
  return <><Check />{st === "saved" ? "Saved" : "Loaded"} {sizeText}</>;
}
function InstrDetail({ k }: { k: string }) {
  const meta = ruleOf(k)!, x = S.instr[k];
  if (!meta || !x) return <Loading />;
  const more = (el: Element) => menu(el, [
    { label: "Copy Path", icon: "copy", run: () => post({ op: "copy", text: meta.path }) },
    ...(meta.deletable ? ["-" as const, { label: "Delete Rule…", icon: "trash", danger: true, run: () => confirmDlg(`Delete ${meta.title}?`, meta.path, "Delete Rule", true, () => deleteRuleItem(meta.key)) }] : []),
  ]);
  return (
    <>
      <MoreButton act="rule-more" onMore={more} />
      <div className="c-head instr-head"><div className="c-title">{meta.title}</div><div className="rule-meta"><div className="chips"><EngineChips r={meta} /></div></div></div>
      {x.error ? <Empty title="Rules Unavailable" sub={x.error} /> : (
        <>
          <Editor key={`instr:${k}:${x.editable === false}`} spec={{ kind: "instr", key: k, id: "instrtext", label: meta.title, text: x.draft ?? x.text, readOnly: x.editable === false }} />
          <div className="pane-foot"><span className="mono">{meta.path}</span><span id="savestate" className="num"><InstrFoot k={k} /></span></div>
        </>
      )}
    </>
  );
}

// ---- Sidecar ----------------------------------------------------------------------------------
function Sidecar() {
  if (!S.status) return S.statusError ? <Empty title="Sidecar Unavailable" sub={S.statusError} /> : <Loading />;
  const st = S.status;
  const r = st.runner || {};
  const inbox = st.inbox || { pending: 0, oldest_at: null, sessions: [] };
  const dream = r.dream || {};
  const cad = r.cadence || { every_n: 5, idle_s: 120, dream_hours: 168, dream_sessions: 5, auto_dream: true };
  const counts = r.counts_24h || { fed: 0, skipped: 0, writes: 0, errors: 0 };
  const failing: Any[] = r.failing || [];
  const sc = sidecarSummary();
  const isDreaming = !!dream.running || st.dream_requested > 0 || S.dreamTriggering;
  const stateWord = st.stale ? "Offline" : sc.bad ? `Stuck, ${inbox.pending} queued` : isDreaming ? "Dreaming" : "Running";
  const whenText = st.stale
    ? (st.reported_at ? `Last seen ${agoShort(st.reported_at / 1000)}` : "No heartbeat")
    : (r.last_pass_at ? `Last pass ${agoShort(r.last_pass_at)}` : "Waiting for turns");
  const stripArr: number[] = Array.isArray(r.strip) && r.strip.length === 48 ? r.strip : Array(48).fill(0);
  const errText = (r.last_error && r.last_error.detail) ? `${r.last_error.session || "runner"} ${short(r.last_error.at)}: ${r.last_error.detail}` : "";
  const oldestWait = inbox.oldest_at ? `, oldest ${agoShort(inbox.oldest_at / 1000)}` : "";
  const pendingVal = inbox.pending ? `${inbox.pending}${oldestWait}` : "0";
  const h24 = `${counts.fed} fed, ${counts.skipped} skipped, ${counts.writes} writes${counts.errors ? `, ${counts.errors} errors` : ""}`;
  const idleMin = Math.round((cad.idle_s || 120) / 60);
  const dreamDays = Math.round((cad.dream_hours || 168) / 24);
  const dreamLast = dream.last_at ? `${short(dream.last_at)}${dream.last_secs ? `, ${durShort(dream.last_secs)}` : ""}` : "Never";
  const dreamNext = dream.next_due_at ? `${md(toDate(dream.next_due_at))}, ${dream.reviewed_since || 0} of ${cad.dream_sessions || 5} sessions` : `${dream.reviewed_since || 0} of ${cad.dream_sessions || 5} sessions`;
  const recent: Any[] = (r.recent || []).slice(0, 20);
  const sub = [r.host, r.model].filter(Boolean).join(", ");
  return (
    <div className="scroll"><div className="sc-body">
      <div className="sc-head">
        <div className="c-head" style={{ paddingRight: 0 }}><div className="c-title">Sidecar</div>{sub && <div className="c-sub">{sub}</div>}</div>
        <button className="pbtn small" data-act="run-dream" disabled={isDreaming} onClick={() => triggerDream()}>{isDreaming ? <><span className="spinner sm" />Dreaming</> : "Run Dream"}</button>
      </div>
      <div className="tcard">
        <div className="st-l1"><span className={`dot ${sc.dot}`} /><b className={sc.bad ? "bad" : ""}>{stateWord}</b><span className="st-when num">{whenText}</span></div>
        <div className="strip" aria-label="Sidecar activity in the last 24 hours">{stripArr.map((v, i) => <span key={i} className={v === 2 ? "bad" : v === 1 ? "" : "none"} />)}</div>
        {(sc.bad || counts.errors > 0) && errText && <div className="sc-err sel-text">{errText}</div>}
      </div>
      <div className="tcard">
        <div className="tcard-h"><b>Inbox and Cadence</b><span>Every {cad.every_n || 5} turns or {idleMin}m idle</span></div>
        <div className="kv"><span className="k">Pending turns</span><span className={`v num${sc.bad ? " bad" : ""}`}>{pendingVal}</span></div>
        <div className="kv"><span className="k">Last 24 hours</span><span className="v num">{h24}</span></div>
        {failing.length > 0 && <div className="kv"><span className="k">Backing off</span><span className="v num bad">{failing.map((f) => `${f.session} (${f.failures})`).join(", ")}</span></div>}
      </div>
      <div className="tcard">
        <div className="tcard-h"><b>Weekly Consolidation</b><span>{cad.auto_dream ? `Auto every ${dreamDays} days` : "Manual"}</span></div>
        <div className="kv"><span className="k">Last run</span><span className="v num">{dreamLast}</span></div>
        <div className="kv"><span className="k">Next due</span><span className="v num">{dreamNext}</span></div>
        {dream.last_status && dream.last_status !== "ok" && <div className="sc-err sel-text">{dream.last_status}</div>}
        {dream.last_summary && <div className="sc-sum sel-text">{dream.last_summary}</div>}
      </div>
      <div className="tcard">
        <div className="tcard-h"><b>Recent Passes</b><span>Last 24 hours</span></div>
        {recent.length ? recent.map((e, i) => {
          const cls = e.outcome === "wrote" ? "wrote" : e.outcome === "skipped" ? "skip" : e.outcome === "error" ? "err" : "";
          return <div key={i} className="sc-pass"><span className="tm num">{short(e.at)}</span><span className="sid">{e.session || ""}</span><span className={`out ${cls} sel-text`}>{e.detail || (e.outcome === "skipped" ? "Skipped" : "Nothing to save")}</span></div>;
        }) : <div className="tnote">No passes recorded yet</div>}
      </div>
    </div></div>
  );
}

export function MemoryDetail() {
  if (!S.tl || !S.files) return S.narrow || S.memError ? null : <Loading />;
  if (S.pick === SIDECAR) return <Sidecar />;
  if (ruleOf(S.pick)) return <InstrDetail k={S.pick!} />;
  if (S.pick && S.pick !== CHANGES) return <FileDetail />;
  return <Changes />;
}

export { focusEditor };
