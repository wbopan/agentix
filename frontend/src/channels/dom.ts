// The page's elements the imperative parts (diagram, graph, scroll sync) draw into. React renders
// them once (App) and hands them over before anything loads.
export interface Els {
  seqScroll: HTMLDivElement;
  seqCanvas: HTMLDivElement;
  seqSvg: SVGSVGElement;
  seqBand: HTMLDivElement;
  seqHead: HTMLDivElement;
  lanesEl: HTMLDivElement;
  tlEl: HTMLElement;
  postsEl: HTMLDivElement;
  graphEl: HTMLElement;
  gview: HTMLDivElement;
  linksEl: SVGSVGElement;
  nodesEl: HTMLDivElement;
}

export const els = {} as Els;

// What React draws from the page's state, by part: a change bumps a part and its components render
// again (synchronously, so the code that changed it can measure the result right after).
type Part = "channels" | "posts" | "settings";
const versions: Record<Part, number> = { channels: 0, posts: 0, settings: 0 };
const listeners = new Set<() => void>();
export const subscribe = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; };
export const version = (part: Part) => versions[part];
let flush: (fn: () => void) => void = (fn) => fn();
export const setFlush = (f: (fn: () => void) => void) => { flush = f; };
export function bump(...parts: Part[]) {
  for (const p of parts) versions[p] += 1;
  flush(() => { for (const fn of listeners) fn(); });
}

export const motion = () => (window as any).SwarmMotion as
  | { present(el: Element, open: boolean, variant?: string): void; reveal(el: Element, delay?: number, opts?: object): void; swap(el: Element): void }
  | undefined;
