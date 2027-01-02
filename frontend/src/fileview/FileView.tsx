// React 19 UI components for the unified document & file viewer (`index.html?mode=artifact`).
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, type CSSProperties } from "react";
import {
  detectLang, dirOf, fileBadgeInfo, fmtBytes, fmtDate, parseUnifiedDiff, shortPath, stripAnsi, summarizeJsonlRow,
  type CsvData, type FileMessage, type JsonlRow, type ViewKind, type ViewMode,
} from "./parsers";
import { t } from "../shared/i18n";

export interface Heading { id: string; level: number; text: string }
export interface Inspector { label: string; value: string }

export interface FileViewState {
  active: boolean;
  msg: FileMessage | null;
  viewKind: ViewKind;
  mode: ViewMode;
  wrap: boolean;
  findOpen: boolean;
  findQuery: string;
  findCount: number;
  findIndex: number;
  tocOpen: boolean;
  headings: Heading[];
  csv: CsvData | null;
  csvFilter: string;
  csvSortCol: number | null;
  csvSortDir: number;
  csvShown: number;
  jsonData: unknown;
  jsonError: string | null;
  jsonFilter: string;
  jsonCollapsed: Set<string>;
  jsonlRows: JsonlRow[];
  jsonlFilter: string;
  jsonlOpen: Set<number>;
  jsonlShown: number;
  dirFilter: string;
  markedStart: number | null;
  markedEnd: number | null;
  inspector: Inspector | null;
}

export interface FileViewActions {
  postToSwift: (msg: Record<string, unknown>) => void;
  onMarkLine: (ln: number) => void;
  onSortCsv: (col: number) => void;
  onFilter: (kind: "csv" | "json" | "jsonl" | "dir", value: string) => void;
  onShowMoreCsv: () => void;
  onShowMoreJsonl: () => void;
  onInspect: (label: string, value: string) => void;
  onCloseInspector: () => void;
  onCopyInspector: () => void;
  onToggleJson: (path: string) => void;
  onJsonAll: (mode: "expand" | "collapse") => void;
  onToggleJsonl: (line: number) => void;
  onFindQuery: (q: string) => void;
  onFindStep: (dir: number) => void;
  onFindClose: () => void;
  onTocClose: () => void;
  onTocJump: (id: string) => void;
  onContentReady: (contentEl: HTMLElement | null) => void;
}

const symStyle = (px: number): CSSProperties => ({ "--sym-size": `${px}px` } as CSSProperties);

function PathStrip({ msg }: { msg: FileMessage }) {
  const wrapRef = useRef<HTMLSpanElement>(null);
  const innerRef = useRef<HTMLSpanElement>(null);
  const p = shortPath(msg.path || msg.name || "");
  const idx = p.lastIndexOf("/");
  const dir = idx >= 0 ? p.slice(0, idx + 1) : "";
  const name = idx >= 0 ? p.slice(idx + 1) : p;

  useEffect(() => {
    const el = wrapRef.current;
    const inner = innerRef.current;
    if (!el || !inner) return;
    const sync = () => el.classList.toggle("clipped", inner.offsetWidth > el.clientWidth + 1);
    sync();
    if (typeof ResizeObserver !== "function") return;
    const obs = new ResizeObserver(sync);
    obs.observe(el);
    return () => obs.disconnect();
  }, [p]);

  return (
    <div className="fv-path-strip">
      <span className="fv-path-text" title={p} ref={wrapRef}>
        <span className="fv-path-inner" ref={innerRef}>
          {dir ? <span className="fv-path-dir">{dir}</span> : null}
          <span className="fv-path-name">{name}</span>
        </span>
      </span>
      <span className="fv-tags">
        {msg.source === "r2" ? <span className="fv-tag fv-tag-accent">{t("Imported attachment")}</span> : null}
        {msg.archive && msg.member ? <span className="fv-tag">{t("Archive file")}</span> : null}
        {(msg.size || 0) > 0 && !msg.isDir ? <span className="fv-tag">{fmtBytes(msg.size)}</span> : null}
      </span>
    </div>
  );
}

function ChunkBanner({ msg, position, onChunk }: { msg: FileMessage; position: "top" | "bottom"; onChunk: (kind: string) => void }) {
  if (position === "top") {
    if (!msg.hasPrev) return null;
    return (
      <div className="fv-chunk-bar">
        <span>{t("Showing from byte {size}", { size: fmtBytes(msg.offset || 0) })}</span>
        <div className="fv-chunk-actions">
          <button type="button" className="fv-pill" data-fv-chunk="prev" onClick={() => onChunk("prev")}>{t("Load earlier")}</button>
          <button type="button" className="fv-pill" data-fv-chunk="start" onClick={() => onChunk("start")}>{t("Start")}</button>
        </div>
      </div>
    );
  }
  if (!msg.hasMore) return null;
  return (
    <div className="fv-chunk-bar">
      <span>{t("Showing up to {end} of {size}", { end: fmtBytes(msg.nextOffset || 0), size: fmtBytes(msg.size || 0) })}</span>
      <div className="fv-chunk-actions">
        <button type="button" className="fv-pill" data-fv-chunk="next" onClick={() => onChunk("next")}>{t("Load more")}</button>
        <button type="button" className="fv-pill fv-pill-accent" data-fv-chunk="tail" onClick={() => onChunk("tail")}>{t("Jump to end")}</button>
      </div>
    </div>
  );
}

function CodeView({ text, lang, msg, s, actions }: { text: string; lang: string; msg: FileMessage; s: FileViewState; actions: FileViewActions }) {
  const lines = useMemo(() => {
    const cleanText = lang === "log" ? stripAnsi(text) : String(text || "");
    const normalized = cleanText.replace(/\r\n?/g, "\n");
    const out: string[] = window.SwarmMarkdown.highlightLines(normalized, lang);
    if (out.length > 1 && out[out.length - 1] === "") out.pop();
    return out;
  }, [text, lang]);

  const baseLine = Number(msg.lineStartOffset) > 0 ? Number(msg.lineStartOffset) : 1;
  const onChunk = (kind: string) => actions.postToSwift({
    action: "loadFileChunk", kind, offset: msg.offset || 0, nextOffset: msg.nextOffset || 0,
  });

  return (
    <>
      {s.jsonError ? <div className="fv-notice">{t("Invalid JSON ({error})", { error: s.jsonError })}</div> : null}
      <ChunkBanner msg={msg} position="top" onChunk={onChunk} />
      <div className={`fv-code-surface${s.wrap ? "" : " nowrap"}`}>
        <div className="fv-code-scroll">
          <table className="fv-code-table">
            <tbody>
              {lines.map((html, idx) => {
                const ln = baseLine + idx;
                const marked = Boolean(s.markedStart && ln >= s.markedStart && ln <= (s.markedEnd || s.markedStart));
                return (
                  <tr key={ln} className={`fv-row${marked ? " marked" : ""}`} id={`fv-L${ln}`}>
                    <td className="fv-ln" data-fv-line={ln} onClick={() => actions.onMarkLine(ln)}>{ln}</td>
                    <td className="fv-code" dangerouslySetInnerHTML={{ __html: html || " " }} />
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
      <ChunkBanner msg={msg} position="bottom" onChunk={onChunk} />
    </>
  );
}

function MarkdownView({ msg }: { msg: FileMessage }) {
  const html = useMemo(() => {
    const md = window.SwarmMarkdown;
    const prevBase = md.fileBaseDir;
    const prevMachine = md.fileMachine;
    md.fileBaseDir = msg.path ? dirOf(msg.path) : "";
    md.fileMachine = msg.machine || "";
    const out: string = md.render(msg.text || "");
    md.fileBaseDir = prevBase;
    md.fileMachine = prevMachine;
    return out;
  }, [msg.text, msg.path, msg.machine]);
  return <article className="artifact-doc md fv-md-article" dangerouslySetInnerHTML={{ __html: html }} />;
}

function CsvView({ s, actions }: { s: FileViewState; actions: FileViewActions }) {
  const csv = s.csv;
  if (!csv || !csv.headers.length) return <div className="empty-state"><div className="empty-title">{t("Empty table")}</div></div>;
  const q = s.csvFilter.trim().toLowerCase();
  let rows = q ? csv.rows.filter((r) => r.cells.some((c) => String(c ?? "").toLowerCase().includes(q))) : csv.rows;
  if (s.csvSortCol !== null) {
    const col = s.csvSortCol;
    const dir = s.csvSortDir;
    const isNum = csv.numCols.has(col);
    rows = rows.slice().sort((a, b) => {
      const va = String(a.cells[col] ?? "").trim();
      const vb = String(b.cells[col] ?? "").trim();
      if (isNum) {
        const na = parseFloat(va.replace(/[,%]/g, ""));
        const nb = parseFloat(vb.replace(/[,%]/g, ""));
        if (!Number.isNaN(na) && !Number.isNaN(nb)) return (na - nb) * dir;
      }
      return va.localeCompare(vb) * dir;
    });
  }
  const visible = rows.slice(0, s.csvShown);
  return (
    <>
      <div className="fv-subbar">
        <div className="fv-search-pill">
          <span className="sym" style={symStyle(15)} aria-hidden="true">search</span>
          <input type="search" className="fv-filter-input" data-fv-filter="csv" value={s.csvFilter} placeholder={t("Filter rows")}
            onChange={(e) => actions.onFilter("csv", e.target.value)} />
        </div>
        <span className="fv-stat">{t("{n} rows", { n: rows.length })}</span>
      </div>
      <div className="fv-table-card">
        <div className="fv-table-scroll">
          <table className="fv-data-table">
            <thead>
              <tr>
                <th className="fv-row-idx">#</th>
                {csv.headers.map((h, i) => (
                  <th key={i} className={csv.numCols.has(i) ? "num" : undefined} data-fv-sort={i} onClick={() => actions.onSortCsv(i)}>
                    {h}
                    {s.csvSortCol === i ? <span className="fv-sort-arrow">{s.csvSortDir > 0 ? "↑" : "↓"}</span> : null}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {visible.map((r) => (
                <tr key={r.idx}>
                  <td className="fv-row-idx">{r.idx}</td>
                  {csv.headers.map((h, i) => {
                    const val = String(r.cells[i] ?? "");
                    const label = `${h} #${r.idx}`;
                    return (
                      <td key={i} className={csv.numCols.has(i) ? "num" : undefined} data-fv-cell-label={label} data-fv-cell-val={val}
                        onClick={() => actions.onInspect(label, val)}>
                        {val}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
      {rows.length > visible.length ? (
        <div className="fv-more-wrap">
          <button type="button" className="fv-pill" data-fv-csv-more="1" onClick={actions.onShowMoreCsv}>
            {t("Show more ({n} remaining)", { n: rows.length - visible.length })}
          </button>
        </div>
      ) : null}
    </>
  );
}

function JsonNode({
  label, val, path, isRoot, depth, s, actions,
}: {
  label: string; val: unknown; path: string; isRoot: boolean; depth: number; s: FileViewState; actions: FileViewActions;
}) {
  const q = s.jsonFilter.trim().toLowerCase();
  const isObj = val !== null && typeof val === "object";
  const isArr = Array.isArray(val);
  const keyEl = isRoot ? null : <><span className="tok-prop">&quot;{label}&quot;</span><span>: </span></>;

  if (!isObj) {
    const valEl = typeof val === "string" ? <span className="tok-str">&quot;{val}&quot;</span>
      : typeof val === "number" ? <span className="tok-num">{val}</span>
      : typeof val === "boolean" ? <span className="tok-kw">{String(val)}</span>
      : <span className="fv-null">null</span>;
    const hit = Boolean(q && (String(label).toLowerCase().includes(q) || String(val).toLowerCase().includes(q)));
    const copyVal = typeof val === "string" ? val : JSON.stringify(val);
    return (
      <div className={`fv-jnode${isRoot ? " root" : ""}`}>
        <div className={`fv-jrow${hit ? " hit" : ""}`} data-fv-cell-label={path} data-fv-cell-val={copyVal}
          onClick={() => actions.onInspect(path, copyVal)}>
          <span className="fv-jcaret" />{keyEl}{valEl}
        </div>
      </div>
    );
  }

  const keys = isArr ? (val as unknown[]).map((_, i) => i) : Object.keys(val as Record<string, unknown>);
  const collapsed = !q && (s.jsonCollapsed.has(path) || (depth >= 3 && !s.jsonCollapsed.has(`!${path}`) && keys.length > 12));
  const openTok = isArr ? "[" : "{";
  const closeTok = isArr ? "]" : "}";
  const meta = t(isArr ? "{n} items" : "{n} keys", { n: keys.length });
  const cap = Math.min(keys.length, 300);

  return (
    <div className={`fv-jnode${isRoot ? " root" : ""}`}>
      <div className="fv-jrow" data-fv-jtoggle={path} onClick={() => actions.onToggleJson(path)}>
        <span className="fv-jcaret">{collapsed ? "▸" : "▾"}</span>
        {keyEl}
        <span>{openTok}</span>
        <span className="fv-jmeta">{meta}</span>
        {collapsed ? <span>{closeTok}</span> : null}
      </div>
      {!collapsed ? (
        <>
          {keys.slice(0, cap).map((k) => {
            const childPath = isArr ? `${path}[${k}]` : `${path}.${k}`;
            const childVal = isArr ? (val as unknown[])[k as number] : (val as Record<string, unknown>)[k as string];
            return (
              <JsonNode key={String(k)} label={String(k)} val={childVal} path={childPath} isRoot={false} depth={depth + 1} s={s} actions={actions} />
            );
          })}
          {keys.length > cap ? (
            <div className="fv-jnode"><div className="fv-jrow"><span className="fv-jcaret" /><span className="fv-jmeta">{t("{n} more omitted", { n: keys.length - cap })}</span></div></div>
          ) : null}
          <div className="fv-jrow"><span className="fv-jcaret" /><span>{closeTok}</span></div>
        </>
      ) : null}
    </div>
  );
}

function JsonView({ s, actions }: { s: FileViewState; actions: FileViewActions }) {
  if (s.jsonError) return <CodeView text={s.msg?.text || ""} lang="json" msg={s.msg!} s={s} actions={actions} />;
  return (
    <>
      <div className="fv-subbar">
        <div className="fv-search-pill">
          <span className="sym" style={symStyle(15)} aria-hidden="true">search</span>
          <input type="search" className="fv-filter-input" data-fv-filter="json" value={s.jsonFilter} placeholder={t("Search keys or values")}
            onChange={(e) => actions.onFilter("json", e.target.value)} />
        </div>
        <button type="button" className="fv-pill" data-fv-json-all="expand" onClick={() => actions.onJsonAll("expand")}>{t("Expand")}</button>
        <button type="button" className="fv-pill" data-fv-json-all="collapse" onClick={() => actions.onJsonAll("collapse")}>{t("Collapse")}</button>
      </div>
      <div className="fv-tree-card">
        <JsonNode label="root" val={s.jsonData} path="$" isRoot depth={0} s={s} actions={actions} />
      </div>
    </>
  );
}

function JsonlView({ s, actions }: { s: FileViewState; actions: FileViewActions }) {
  const q = s.jsonlFilter.trim().toLowerCase();
  const filtered = q ? s.jsonlRows.filter((r) => r.raw.toLowerCase().includes(q)) : s.jsonlRows;
  const visible = filtered.slice(0, s.jsonlShown);
  return (
    <>
      <div className="fv-subbar">
        <div className="fv-search-pill">
          <span className="sym" style={symStyle(15)} aria-hidden="true">search</span>
          <input type="search" className="fv-filter-input" data-fv-filter="jsonl" value={s.jsonlFilter} placeholder={t("Filter records")}
            onChange={(e) => actions.onFilter("jsonl", e.target.value)} />
        </div>
        <span className="fv-stat">{t("{n} records", { n: filtered.length })}</span>
      </div>
      <div className="fv-jsonl-list">
        {visible.map((r) => {
          const open = s.jsonlOpen.has(r.line);
          const sum = r.valid ? summarizeJsonlRow(r.data) : { badge: "raw", badgeCls: "fv-st-warn", title: r.raw, metric: "" };
          return (
            <div key={r.line} className={`fv-jsonl-item${open ? " open" : ""}`}>
              <div className="fv-jsonl-head" data-fv-jsonl-toggle={r.line} onClick={() => actions.onToggleJsonl(r.line)}>
                <span className="fv-jsonl-ln">L{r.line}</span>
                {sum.badge ? <span className={`fv-st ${sum.badgeCls}`}>{sum.badge}</span> : null}
                <span className="fv-jsonl-sum">{sum.title}</span>
                {sum.metric ? <span className="fv-jsonl-metric">{sum.metric}</span> : null}
              </div>
              {open ? (
                <div className="fv-jsonl-detail">
                  {r.valid ? <JsonNode label="root" val={r.data} path={`$[${r.line}]`} isRoot depth={0} s={s} actions={actions} /> : <pre>{r.raw}</pre>}
                </div>
              ) : null}
            </div>
          );
        })}
      </div>
      {filtered.length > visible.length ? (
        <div className="fv-more-wrap">
          <button type="button" className="fv-pill" data-fv-jsonl-more="1" onClick={actions.onShowMoreJsonl}>
            {t("Show more ({n} remaining)", { n: filtered.length - visible.length })}
          </button>
        </div>
      ) : null}
    </>
  );
}

function DiffView({ text, msg, s, actions }: { text: string; msg: FileMessage; s: FileViewState; actions: FileViewActions }) {
  const files = useMemo(() => parseUnifiedDiff(text), [text]);
  if (!files.length) return <CodeView text={text} lang="diff" msg={msg} s={s} actions={actions} />;
  return (
    <>
      {files.map((f, fi) => (
        <div key={fi} className="fv-diff-card">
          <div className="fv-diff-head">
            <span className="fv-diff-name">{f.name}</span>
            <span className="fv-diff-stats"><span className="tok-add">+{f.adds}</span> <span className="tok-del">-{f.dels}</span></span>
          </div>
          <div className="fv-code-scroll">
            <table className="fv-diff-table">
              <tbody>
                {f.rows.map((r, ri) => {
                  if (r.kind === "hunk") return <tr key={ri} className="fv-d-hunk"><td colSpan={4}>{r.text}</td></tr>;
                  const cls = r.kind === "add" ? "fv-d-add" : r.kind === "del" ? "fv-d-del" : undefined;
                  return (
                    <tr key={ri} className={cls}>
                      <td className="fv-d-ln">{r.o}</td>
                      <td className="fv-d-ln">{r.n}</td>
                      <td className="fv-d-sign">{r.sign}</td>
                      <td className="fv-d-code">{r.text || " "}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      ))}
    </>
  );
}

function DirectoryArchiveView({ msg, s, actions }: { msg: FileMessage; s: FileViewState; actions: FileViewActions }) {
  const entries = Array.isArray(msg.entries) ? msg.entries : [];
  const q = s.dirFilter.trim().toLowerCase();
  const filtered = q ? entries.filter((e) => String(e.path || e.name || "").toLowerCase().includes(q)) : entries;
  const isArchive = Boolean(msg.archive);

  const crumbs = useMemo(() => {
    if (isArchive || !msg.path) return [];
    const parts = String(msg.path).split("/").filter(Boolean);
    const list = [{ label: "/", path: "/" }];
    let acc = "";
    for (const seg of parts) { acc += `/${seg}`; list.push({ label: seg, path: acc }); }
    return list;
  }, [isArchive, msg.path]);

  const openPath = (target: string) => {
    const withMachine = msg.machine ? `${msg.machine}:${target}` : target;
    actions.postToSwift({ action: "openFileLink", path: withMachine });
  };
  const openMember = (member: string) => {
    actions.postToSwift({ action: "openArchiveMember", archivePath: msg.path || "", member });
  };

  return (
    <>
      {crumbs.length ? (
        <div className="fv-crumbs">
          {crumbs.map((c, idx) => (
            <Fragment key={c.path}>
              {idx > 0 ? <span className="fv-crumb-sep">/</span> : null}
              <button type="button" className={`fv-crumb${idx === crumbs.length - 1 ? " cur" : ""}`} data-fv-open-path={c.path} onClick={() => openPath(c.path)}>
                {c.label}
              </button>
            </Fragment>
          ))}
        </div>
      ) : null}
      <div className="fv-subbar">
        <div className="fv-search-pill">
          <span className="sym" style={symStyle(15)} aria-hidden="true">search</span>
          <input type="search" className="fv-filter-input" data-fv-filter="dir" value={s.dirFilter} placeholder={t("Filter items")}
            onChange={(e) => actions.onFilter("dir", e.target.value)} />
        </div>
        <span className="fv-stat">{t("{n} items", { n: filtered.length })}</span>
      </div>
      {filtered.length ? (
        <div className="fv-dir-card">
          {filtered.map((e, i) => {
            const ico = fileBadgeInfo(e);
            const meta = e.is_dir ? "" : fmtBytes(e.size);
            const sub = e.modified ? fmtDate(e.modified) : (isArchive && e.path !== e.name ? e.path : "");
            return (
              <button key={`${e.path}:${i}`} type="button" className="fv-dir-row"
                data-fv-open-path={!isArchive ? e.path : undefined}
                data-fv-archive-member={isArchive && !e.is_dir ? e.path : undefined}
                onClick={() => (isArchive ? (!e.is_dir && openMember(e.path)) : openPath(e.path))}>
                <span className={`fv-dir-ico ${ico.cls}`}><span className="sym" style={symStyle(17)} aria-hidden="true">{ico.glyph}</span></span>
                <span className="fv-dir-main">
                  <span className="fv-dir-name">{e.name}</span>
                  {sub ? <span className="fv-dir-sub">{sub}</span> : null}
                </span>
                {meta ? <span className="fv-dir-meta">{meta}</span> : null}
                <span className="sym fv-dir-chev" style={symStyle(16)} aria-hidden="true">chevron_right</span>
              </button>
            );
          })}
        </div>
      ) : (
        <div className="empty-state"><div className="empty-title">{t("No matching items")}</div></div>
      )}
      {msg.entriesTruncated ? <div className="fv-notice">{t("Showing first {n} items", { n: entries.length })}</div> : null}
    </>
  );
}

function Overlays({ s, actions }: { s: FileViewState; actions: FileViewActions }) {
  return (
    <>
      {s.findOpen ? (
        <div className="fv-find-bar glass" id="fv-find-bar">
          <span className="sym" style={symStyle(15)} aria-hidden="true">search</span>
          <input id="fv-find-input" type="search" value={s.findQuery} placeholder={t("Find in file")}
            onChange={(e) => actions.onFindQuery(e.target.value)} />
          <span className="fv-find-count" id="fv-find-count">
            {s.findCount ? `${s.findIndex + 1}/${s.findCount}` : (s.findQuery ? "0" : "")}
          </span>
          <button type="button" className="fv-icon-btn" data-fv-find-step="-1" aria-label={t("Previous match")} onClick={() => actions.onFindStep(-1)}>
            <span className="sym" style={symStyle(16)}>keyboard_arrow_up</span>
          </button>
          <button type="button" className="fv-icon-btn" data-fv-find-step="1" aria-label={t("Next match")} onClick={() => actions.onFindStep(1)}>
            <span className="sym" style={symStyle(16)}>keyboard_arrow_down</span>
          </button>
          <button type="button" className="fv-icon-btn" data-fv-find-close="1" aria-label={t("Close")} onClick={actions.onFindClose}>
            <span className="sym" style={symStyle(16)}>close</span>
          </button>
        </div>
      ) : null}
      {s.tocOpen && s.headings.length ? (
        <div className="fv-toc-card glass" id="fv-toc-card">
          <div className="fv-toc-head">
            <span>{t("Outline")}</span>
            <button type="button" className="fv-icon-btn" data-fv-toc-close="1" aria-label={t("Close")} onClick={actions.onTocClose}>
              <span className="sym" style={symStyle(16)}>close</span>
            </button>
          </div>
          {s.headings.map((h) => (
            <button key={h.id} type="button" className={`fv-toc-item lvl-${h.level}`} data-fv-jump={h.id} onClick={() => actions.onTocJump(h.id)}>
              {h.text}
            </button>
          ))}
        </div>
      ) : null}
      {s.inspector ? (
        <div className="fv-inspector glass" id="fv-inspector">
          <div className="fv-insp-head">
            <span>{s.inspector.label}</span>
            <div className="fv-insp-actions">
              <button type="button" className="fv-pill fv-pill-accent" data-fv-copy-insp="1" onClick={actions.onCopyInspector}>{t("Copy")}</button>
              <button type="button" className="fv-pill" data-fv-close-insp="1" onClick={actions.onCloseInspector}>{t("Close")}</button>
            </div>
          </div>
          <div className="fv-insp-val">{s.inspector.value}</div>
        </div>
      ) : null}
    </>
  );
}

export function FileViewApp({ s, actions }: { s: FileViewState; actions: FileViewActions }) {
  const contentRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    actions.onContentReady(contentRef.current);
  });

  if (!s.active || !s.msg) return null;
  const msg = s.msg;
  const showStrip = s.viewKind !== "directory";

  let body: React.ReactNode = null;
  if (s.viewKind === "directory" || s.viewKind === "archive") {
    body = <DirectoryArchiveView msg={msg} s={s} actions={actions} />;
  } else if (s.mode === "source" || s.viewKind === "code") {
    const lang = s.viewKind === "json" ? "json" : detectLang(msg.name || msg.path);
    let src = msg.text || "";
    if (s.viewKind === "json" && !s.jsonError && s.jsonData !== null) {
      try { src = JSON.stringify(s.jsonData, null, 2); } catch (_) { /* keep raw */ }
    }
    body = <CodeView text={src} lang={lang} msg={msg} s={s} actions={actions} />;
  } else if (s.viewKind === "markdown") {
    body = <MarkdownView msg={msg} />;
  } else if (s.viewKind === "csv") {
    body = <CsvView s={s} actions={actions} />;
  } else if (s.viewKind === "json") {
    body = <JsonView s={s} actions={actions} />;
  } else if (s.viewKind === "jsonl") {
    body = <JsonlView s={s} actions={actions} />;
  } else if (s.viewKind === "diff") {
    body = <DiffView text={msg.text || ""} msg={msg} s={s} actions={actions} />;
  }

  return (
    <div className="fv-shell arrive">
      <Overlays s={s} actions={actions} />
      {showStrip ? <PathStrip msg={msg} /> : null}
      <div className="fv-content" id="fv-content" ref={contentRef}>{body}</div>
    </div>
  );
}
