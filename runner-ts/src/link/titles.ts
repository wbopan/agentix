import { TITLE_BATCH_SIZE, type HubMessage, type RunnerMessage } from "@agentix/protocol";

// Local board history includes retired sessions. Wait for the live directory
// before synchronizing, and send only missing briefs to hubs that request them.
export class BoardTitles {
  private wanted = new Set<string>();
  private seen = new Map<string, string>();
  private batch = false;

  directory(msg: Extract<HubMessage, { type: "names" }>): void {
    this.batch = msg.missing_titles !== undefined;
    this.wanted = new Set(msg.missing_titles ?? Object.values(msg.agents).map(a => a.session));
    for (const sid of this.seen.keys()) if (!this.wanted.has(sid)) this.seen.delete(sid);
  }

  sync(titles: Record<string, string>, send: (msg: RunnerMessage) => void): void {
    const entries: [string, string][] = [];
    for (const sid of this.wanted) {
      const title = titles[sid];
      if (typeof title !== "string" || !title || this.seen.get(sid) === title) continue;
      this.seen.set(sid, title);
      if (this.batch) entries.push([sid, title.slice(0, 80)]);
      else send({ type: "title", session_id: sid, title });
    }
    for (let i = 0; i < entries.length; i += TITLE_BATCH_SIZE) {
      send({ type: "titles", entries: entries.slice(i, i + TITLE_BATCH_SIZE) });
    }
  }
}
