// One writer per state directory. Different HTTP ports still share engine sockets, pending messages and
// the machine's hub identity. Python and Node take the same flock(2) on runner.lock. A small Perl process
// holds it for Node until stdin closes on exit (including SIGKILL).

import { spawn, ChildProcess } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

const HOLD = String.raw`
use Fcntl qw(:flock :seek O_WRONLY O_APPEND O_CREAT O_NOFOLLOW);
my ($path, $pid, $timeout) = @ARGV;
sysopen(my $fh, $path, O_WRONLY | O_APPEND | O_CREAT | O_NOFOLLOW, 0600) or exit 2;
my $deadline = time + $timeout;
until (flock($fh, LOCK_EX | LOCK_NB)) {
  exit 1 if time >= $deadline;
  select(undef, undef, undef, 0.2);
}
if ($pid) {
  truncate($fh, 0); seek($fh, 0, SEEK_SET);
  syswrite($fh, "$pid\n");
}
syswrite(STDOUT, "ok\n");
1 while sysread(STDIN, my $buf, 4096);
`;

/** Takes the runner lock within `timeoutS` seconds. Resolves with the holder (kill it to release), or null when another
 * runner holds it. */
export function acquireRunnerLock(state: string, timeoutS = 3): Promise<ChildProcess | null> {
  return acquireLock(state, "runner.lock", String(process.pid), timeoutS);
}

/** A backup holds this inode through snapshot and upload staging. Never wait for it on the pump. */
export function tryUploadLock(state: string): Promise<ChildProcess | null> {
  return acquireLock(state, "uploads.lock", "", 0);
}

function acquireLock(state: string, name: string, pid: string, timeoutS: number): Promise<ChildProcess | null> {
  mkdirSync(state, { recursive: true });
  const child = spawn("perl", ["-e", HOLD, join(state, name), pid, String(timeoutS)], {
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
