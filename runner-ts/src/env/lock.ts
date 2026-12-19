// One runner per port. The lock is an flock(2) on ~/.local/share/agentix/runner.lock (runner-<port>.lock for another
// port), the same lock the Python runner takes, so the two never run on one machine at once. Node has no flock, so a
// small perl process holds it: it takes the lock, writes our pid into the file, and keeps the lock until its stdin
// closes, which happens when this process exits for any reason (including SIGKILL).

import { spawn, ChildProcess } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { STATE } from "./paths";

const HOLD = String.raw`
use Fcntl qw(:flock :seek);
my ($path, $pid, $timeout) = @ARGV;
open(my $fh, ">>", $path) or exit 2;
my $deadline = time + $timeout;
until (flock($fh, LOCK_EX | LOCK_NB)) {
  exit 1 if time >= $deadline;
  select(undef, undef, undef, 0.2);
}
truncate($fh, 0); seek($fh, 0, SEEK_SET);
syswrite($fh, "$pid\n");
syswrite(STDOUT, "ok\n");
1 while sysread(STDIN, my $buf, 4096);
`;

export const lockPath = (port: number, state = STATE) => join(state, port === 41120 ? "runner.lock" : `runner-${port}.lock`);

/** Takes the runner lock within `timeoutS` seconds. Resolves with the holder (kill it to release), or null when another
 * runner holds it. */
export function acquireRunnerLock(port: number, timeoutS = 3, state = STATE): Promise<ChildProcess | null> {
  mkdirSync(state, { recursive: true });
  const child = spawn("perl", ["-e", HOLD, lockPath(port, state), String(process.pid), String(timeoutS)], {
    stdio: ["pipe", "pipe", "ignore"],
  });
  return new Promise((resolve) => {
    let out = "";
    child.stdout!.on("data", (d) => {
      out += d;
      if (out.includes("ok\n")) {
        child.stdout!.removeAllListeners("data");
        child.unref();
        (child.stdout as (NodeJS.ReadableStream & { unref?: () => void }) | null)?.unref?.();
        resolve(child);
      }
    });
    child.on("exit", () => resolve(null));
    child.on("error", () => resolve(null));
  });
}
