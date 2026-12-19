// The single-layer CodeMirror 6 Markdown source editor the Wiki's files and the rules open in
// (vendor/codemirror-wiki.min.js, the WikiCM global). It highlights the Wiki's own marks
// ([stated], [[links]], dates) and the lines added or changed in the picked days.
import { useLayoutEffect, useRef } from "react";
import { S, type Any } from "./state";
import { entryText, fileAt, inRange, isEntry, rangeItems, saveEditorNow, scheduleFileSave, scheduleSave } from "./wiki-data";

const CM: Any = (window as any).WikiCM;
const refreshDecoEffect = CM ? CM.StateEffect.define() : null;
const lineDecos = new Map<string, Any>();
const lineDeco = (cls: string) => {
  let d = lineDecos.get(cls);
  if (!d) { d = CM.Decoration.line({ class: cls }); lineDecos.set(cls, d); }
  return d;
};
const mark = (cls: string) => (CM ? CM.Decoration.mark({ class: cls }) : null);
const MARK_MK = mark("tok-mk");
const MARK_FMK = mark("tok-fmk");
const MARK_H = mark("tok-h");
const MARK_CODE = mark("tok-code");
const MARK_WLINK = mark("tok-wlink");
const MARK_STATED = mark("tok-stated");
const MARK_OBS = mark("tok-obs");
const MARK_INF = mark("tok-inf");
const MARK_DATE = mark("tok-date");

export interface EditorSpec { kind: "file" | "instr"; key: string; id: string; label: string; text: string; readOnly: boolean }

// The editor on screen, for Cmd-S and for focusing it after a file or rule is created.
export const editor: { current: { kind: string; key: string; view: Any } | null } = { current: null };

export function focusEditor(toEnd?: boolean) {
  if (!editor.current) return;
  const view = editor.current.view;
  if (toEnd) view.dispatch({ selection: { anchor: view.state.doc.length } });
  view.focus();
}

function addInlineMarks(ranges: Any[], base: number, str: string) {
  const codeSpans: [number, number][] = [];
  let m: RegExpExecArray | null;
  const codeRe = /`([^`]+)`/g;
  while ((m = codeRe.exec(str))) {
    const s = m.index, e = s + m[0].length;
    codeSpans.push([s, e]);
    ranges.push(MARK_MK.range(base + s, base + s + 1));
    ranges.push(MARK_CODE.range(base + s + 1, base + e - 1));
    ranges.push(MARK_MK.range(base + e - 1, base + e));
  }
  const inCode = (s: number, e: number) => codeSpans.some(([a, b]) => s < b && e > a);
  const linkRe = /\[\[([^\]]+)\]\]/g;
  while ((m = linkRe.exec(str))) {
    const s = m.index, e = s + m[0].length;
    if (inCode(s, e)) continue;
    ranges.push(MARK_MK.range(base + s, base + s + 2));
    ranges.push(MARK_WLINK.range(base + s + 2, base + e - 2));
    ranges.push(MARK_MK.range(base + e - 2, base + e));
  }
  const tagRe = /\[(stated|observed|inferred)\]/g;
  while ((m = tagRe.exec(str))) {
    const s = m.index, e = s + m[0].length;
    if (inCode(s, e)) continue;
    ranges.push((m[1] === "stated" ? MARK_STATED : m[1] === "observed" ? MARK_OBS : MARK_INF).range(base + s, base + e));
  }
  const dateRe = /（20\d{2}[^）]*）|\(20\d{2}[^)]*\)/g;
  while ((m = dateRe.exec(str))) {
    const s = m.index, e = s + m[0].length;
    if (inCode(s, e)) continue;
    ranges.push(MARK_DATE.range(base + s, base + e));
  }
}

function buildWikiDecorations(view: Any, spec: EditorSpec) {
  const doc = view.state.doc;
  let fmEnd = 0;
  if (doc.lines >= 1 && doc.line(1).text === "---") {
    fmEnd = doc.lines;
    for (let i = 2; i <= doc.lines; i++) {
      if (doc.line(i).text === "---") { fmEnd = i; break; }
    }
  }
  const f = spec.kind === "file" ? fileAt(spec.key) : null;
  const bornMap = f ? S.born[f.path] : null;
  const edited = f ? new Set(rangeItems().filter((it) => it.path === f.path && it.kind === "edit").map((it) => it.text)) : null;
  const ranges: Any[] = [];
  const seen = new Set<number>();
  for (const { from, to } of view.visibleRanges) {
    let pos = from;
    while (pos <= to) {
      const line = doc.lineAt(pos);
      if (!seen.has(line.number)) {
        seen.add(line.number);
        const text: string = line.text;
        const isFm = fmEnd > 0 && line.number <= fmEnd;
        let cls = "mline";
        if (f && isEntry(text)) {
          if (edited!.has(entryText(text))) cls += " ln-chg";
          else {
            const born = bornMap && bornMap.get(text);
            if (born && inRange(born)) cls += " ln-new";
          }
        }
        if (isFm) cls += " ln-fm";
        ranges.push(lineDeco(cls).range(line.from));
        if (isFm) {
          if (line.number === 1 || (line.number === fmEnd && text === "---")) {
            if (line.from < line.to) ranges.push(MARK_MK.range(line.from, line.to));
          } else {
            const fm = /^([\w-]+:)/.exec(text);
            if (fm) ranges.push(MARK_FMK.range(line.from, line.from + fm[1].length));
          }
        } else {
          const hm = /^(#{1,6}\s+)(.*)$/.exec(text);
          if (hm) {
            ranges.push(MARK_MK.range(line.from, line.from + hm[1].length));
            if (hm[2].length) {
              const start = line.from + hm[1].length;
              ranges.push(MARK_H.range(start, line.to));
              addInlineMarks(ranges, start, hm[2]);
            }
          } else {
            const bm = /^(\s*[-*]\s+)(.*)$/.exec(text);
            if (bm) {
              ranges.push(MARK_MK.range(line.from, line.from + bm[1].length));
              if (bm[2].length) addInlineMarks(ranges, line.from + bm[1].length, bm[2]);
            } else if (text.length) {
              addInlineMarks(ranges, line.from, text);
            }
          }
        }
      }
      if (line.to >= to) break;
      pos = line.to + 1;
    }
  }
  return CM.Decoration.set(ranges, true);
}

function wikiHighlighter(spec: EditorSpec) {
  return CM.ViewPlugin.fromClass(class {
    decorations: Any;
    constructor(view: Any) { this.decorations = buildWikiDecorations(view, spec); }
    update(u: Any) {
      if (u.docChanged || u.viewportChanged || u.transactions.some((tr: Any) => tr.effects.some((e: Any) => e.is(refreshDecoEffect)))) {
        this.decorations = buildWikiDecorations(u.view, spec);
      }
    }
  }, { decorations: (v: Any) => v.decorations });
}

function mount(host: HTMLElement, spec: EditorSpec) {
  const state = CM.EditorState.create({
    doc: spec.text || "",
    extensions: [
      CM.EditorView.lineWrapping,
      ...(spec.readOnly ? [CM.EditorState.readOnly.of(true)] : []),
      CM.EditorView.theme({ "&.cm-focused": { outline: "none" } }),
      CM.EditorView.contentAttributes.of({
        id: spec.id,
        "data-v": spec.key,
        "aria-label": spec.label,
        spellcheck: "false",
        autocapitalize: "off",
        autocorrect: "off",
      }),
      CM.Prec.highest(CM.keymap.of([{ key: "Mod-s", run: () => saveEditorNow() }])),
      CM.history(),
      CM.keymap.of([...CM.historyKeymap, ...CM.defaultKeymap]),
      wikiHighlighter(spec),
      CM.EditorView.updateListener.of((u: Any) => {
        if (!u.docChanged) return;
        if (u.transactions.every((tr: Any) => tr.isUserEvent("external.sync"))) return;
        const next = u.state.doc.toString();
        if (spec.kind === "file") scheduleFileSave(spec.key, next);
        else scheduleSave(spec.key, next);
      }),
    ],
  });
  const view = new CM.EditorView({ state, parent: host });
  Object.defineProperty(view.contentDOM, "value", { get: () => view.state.doc.toString(), configurable: true });
  return view;
}

// The editor's host. Mounted once per file or rule (the caller keys it); a later draw only brings in
// text that changed elsewhere and redraws the line marks when the picked days or the timeline change.
export function Editor({ spec }: { spec: EditorSpec }) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<Any>(null);
  const marksKey = useRef("");
  useLayoutEffect(() => {
    if (!CM || !host.current) return;
    const v = mount(host.current, spec);
    view.current = v;
    editor.current = { kind: spec.kind, key: spec.key, view: v };
    marksKey.current = `${S.range}|${S.tlVersion}`;
    return () => {
      v.destroy();
      if (editor.current && editor.current.view === v) editor.current = null;
      view.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useLayoutEffect(() => {
    const v = view.current;
    if (!v) return;
    const cur = v.state.doc.toString();
    const desired = spec.text || "";
    if (cur !== desired) {
      v.dispatch({
        changes: { from: 0, to: cur.length, insert: desired },
        annotations: [CM.Transaction.userEvent.of("external.sync"), CM.Transaction.addToHistory.of(false)],
      });
    }
    const key = `${S.range}|${S.tlVersion}`;
    if (key !== marksKey.current) {
      marksKey.current = key;
      v.dispatch({ effects: refreshDecoEffect.of(null) });
    }
  });
  return <div className="mdedit" id="mdhost" ref={host} />;
}
