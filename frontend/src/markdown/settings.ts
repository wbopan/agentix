// What the pages tell the renderer about where it draws (SwarmMarkdown.<field> = ...), read on every render.

export interface MarkdownSettings {
  // HTML for a [name](conversation://<id>) link, or null for the plain agent span.
  conversationLink: ((id: string, labelHtml: string) => string | null) | null;
  // HTML for an @id the page knows as an agent, or null to leave it as text.
  mention: ((id: string) => string | null) | null;
  // Anything else the rendered HTML depends on (theme, agent list): part of the render cache key.
  contextKey: string;
  // The session whose files <agent-embed> may show.
  sessionId: string | null;
  // A local Markdown document's folder and machine: relative links and images resolve against them.
  fileBaseDir: string;
  fileMachine: string;
  // The standalone preview's demo/ embeds.
  allowDemoEmbed: boolean;
}

export const settings: MarkdownSettings = {
  conversationLink: null,
  mention: null,
  contextKey: "",
  sessionId: null,
  fileBaseDir: "",
  fileMachine: "",
  allowDemoEmbed: false,
};

// Where the hub's files load from: the app's own scheme, or the site itself when the web client hosts the page.
export const apiBase = (): string => (typeof window !== "undefined" && window.AGENTIX_API) || "swarm://api";

const ESC: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export function escapeHtml(value: unknown): string {
  return String(value ?? "").replace(/[&<>"']/g, (ch) => ESC[ch]);
}

const UNESC: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'" };
export function unescapeHtml(value: unknown): string {
  return String(value ?? "").replace(/&(amp|lt|gt|quot|#39);/g, (_, name) => UNESC[name]);
}

// A Material Symbol drawn by the bundled font's ligatures.
export const sym = (name: string, size: number) =>
  `<span class="sym" style="--sym-size:${size}px" aria-hidden="true">${name}</span>`;

// A small LRU over a Map (insertion order is recency).
export class Lru<V> {
  private map = new Map<string, V>();
  constructor(private max: number) {}
  get(key: string): V | undefined {
    const val = this.map.get(key);
    if (val === undefined) return undefined;
    this.map.delete(key);
    this.map.set(key, val);
    return val;
  }
  set(key: string, val: V) {
    if (this.map.size >= this.max) this.map.delete(this.map.keys().next().value as string);
    this.map.set(key, val);
  }
}
