// A numbered log of changes that clients follow over server-sent events (/v1/events). A client that fell off the
// log, or holds another boot's number, reloads.

import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { shuttingDown } from "./env/lifecycle";

export const EVENT_KEEP = 4000;
export type RunnerEvent = Record<string, unknown> & { type: string; seq: number };

export class Events {
  readonly boot = randomBytes(4).toString("hex");
  seq = 0;
  private items: RunnerEvent[] = [];
  private readonly bus = new EventEmitter();

  constructor() { this.bus.setMaxListeners(0); }

  emit(type: string, data: Record<string, unknown> = {}): boolean {
    if (shuttingDown()) return false;
    const ev = { ...data, type, seq: ++this.seq } as RunnerEvent;
    this.items.push(ev);
    if (this.items.length > EVENT_KEEP) this.items.splice(0, this.items.length - EVENT_KEEP);
    this.bus.emit("event", ev);
    return true;
  }

  /** Every event after `seq`, or null when `seq` fell off the log (the client reloads). */
  since(seq: number): RunnerEvent[] | null {
    if (this.items.length && seq < this.items[0].seq - 1) return null;
    const i = this.items.findIndex((e) => e.seq > seq);
    return i < 0 ? [] : this.items.slice(i);
  }

  /** Events after `seq`, waiting up to `timeoutMs` for the first one. */
  async wait(seq: number, timeoutMs: number, signal?: AbortSignal): Promise<RunnerEvent[] | null> {
    const now = this.since(seq);
    if (now === null || now.length || shuttingDown()) return now;
    await new Promise<void>((resolve) => {
      const done = () => { clearTimeout(t); this.bus.off("event", done); this.bus.off("close", done); signal?.removeEventListener("abort", done); resolve(); };
      const t = setTimeout(done, timeoutMs);
      this.bus.on("event", done);
      this.bus.on("close", done);
      signal?.addEventListener("abort", done, { once: true });
    });
    return shuttingDown() ? [] : this.since(seq);
  }

  /** In-process listeners (the hub link). Returns the unsubscribe function. */
  on(listener: (ev: RunnerEvent) => void): () => void {
    this.bus.on("event", listener);
    return () => this.bus.off("event", listener);
  }

  /** Wake every waiting stream so it ends right away (the runner is exiting). */
  close(): void { this.bus.emit("close"); }
}
