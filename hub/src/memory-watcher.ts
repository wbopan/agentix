import { execFile, type ChildProcess } from "node:child_process";
import path from "node:path";
import type { Hub } from "./hub";

const target = "memory-maintainer";

/** The local Hub schedules one bounded scan at a time. Python owns the cursor and
 * the cross-version lock, including during migration from a standalone service. */
export class MemoryWatcher {
  private timer?: NodeJS.Timeout;
  private child?: ChildProcess;
  private session?: string;
  private generation = 0;
  private result: "starting" | "active" | "legacy" | "error" = "starting";

  constructor(private hub: Hub) {}

  private maintainer() {
    const agent = this.hub.board.agent(target);
    return agent && !agent.archived_at && agent.machine === this.hub.local?.machine && agent.channel === target
      ? agent.session_id as string | undefined : undefined;
  }

  get state() {
    if (!this.maintainer()) return "unavailable";
    if (!this.hub.board.policies.memoryWatcherEnabled) return "disabled";
    if (this.result === "active" && !this.hub.board.upcomingWakes().get(target)?.selfPost) return "waiting";
    return this.result;
  }

  // Called after directory and policy dispatch. Run on the next tick so the
  // embedded engine has written both snapshots before Python opens them.
  reconcile() {
    const session = this.hub.board.policies.memoryWatcherEnabled ? this.maintainer() : undefined;
    if (this.session === session) return;
    this.session = session;
    this.generation++;
    this.result = "starting";
    clearTimeout(this.timer);
    if (session && !this.child) this.schedule(0);
  }

  private schedule(delay: number) {
    this.timer = setTimeout(() => {
      const generation = this.generation;
      const file = path.resolve(__dirname, "../../runtime/watch_memory.py");
      // Exit 75 means another scanner owns watch.lock. Retry on the next normal tick.
      this.child = execFile("python3", [file, "--once"], { timeout: 180_000 }, (error, stdout, stderr) => {
        this.child = undefined;
        if (!this.session) return;
        if (this.generation !== generation) return this.schedule(0);
        if (error && error.code !== 75 && this.result !== "error") {
          console.error("Memory scan failed", error.code, stderr.trim());
        }
        if (error) this.result = error.code === 75 ? "legacy" : "error";
        else this.result = stdout.trim() === "skipped" ? "starting" : "active";
        this.schedule(60_000);
      });
    }, delay);
  }

  close() {
    clearTimeout(this.timer);
    this.session = undefined;
    this.child?.kill();
  }
}
