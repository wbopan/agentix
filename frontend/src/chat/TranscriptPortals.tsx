// Single persistent React 19 portal host for keyed transcript blocks and the live question slot.
// Commits all block trees into their keyed DOM containers in one synchronous flush without detached
// HTML serialization (`renderReactToHtml`) or per-block React roots.
import { Fragment, type ReactNode } from "react";
import { createPortal, flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";

interface PortalEntry {
  el: HTMLElement;
  node: ReactNode;
}

export class TranscriptPortalHost {
  private hostEl: HTMLDivElement | null = null;
  private root: Root | null = null;
  private entries = new Map<string, PortalEntry>();
  private dirty = false;

  private ensureRoot(): Root {
    if (!this.hostEl) {
      this.hostEl = document.createElement("div");
      this.hostEl.hidden = true;
      this.hostEl.setAttribute("aria-hidden", "true");
      document.body.appendChild(this.hostEl);
    }
    if (!this.root) {
      this.root = createRoot(this.hostEl);
    }
    return this.root;
  }

  set(id: string, el: HTMLElement, node: ReactNode): void {
    this.entries.set(id, { el, node });
    this.dirty = true;
  }

  delete(id: string): void {
    if (this.entries.delete(id)) {
      this.dirty = true;
    }
  }

  has(id: string): boolean {
    return this.entries.has(id);
  }

  flush(): void {
    if (!this.dirty) return;
    this.dirty = false;
    if (!this.entries.size) {
      if (this.root) {
        flushSync(() => { this.root!.render(null); });
      }
      return;
    }
    const root = this.ensureRoot();
    const portals: ReactNode[] = [];
    for (const [id, entry] of this.entries) {
      portals.push(<Fragment key={id}>{createPortal(entry.node, entry.el, id)}</Fragment>);
    }
    flushSync(() => {
      root.render(portals);
    });
  }

  clear(): void {
    if (!this.entries.size && !this.dirty) return;
    this.entries.clear();
    this.dirty = false;
    if (this.root) {
      flushSync(() => { this.root!.render(null); });
    }
  }
}
