// One writer per state directory. Different HTTP ports still share engine sockets, pending messages and
// the machine's hub identity. Python and Node take the same flock(2) on runner.lock. A small Perl process
// holds it for Node until stdin closes on exit (including SIGKILL).

import { spawn, ChildProcess } from "node:child_process";
import { closeSync, constants, fstatSync, ftruncateSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, writeSync } from "node:fs";
import { join } from "node:path";

/** A service can exec the local Hub after preparing state under an exclusive lock.
 * The inherited descriptor stays open until Node exits, including during shutdown. */
export function adoptRunnerLock(state: string, fd: number): void {
  const path = join(state, "runner.lock");
  const invalid = new Error("Invalid inherited runner lock");
  if (process.platform !== "linux") throw invalid;
  const file = fstatSync(fd, { bigint: true });
  const target = lstatSync(path, { bigint: true });
  if (!target.isFile() || target.nlink !== 1n || file.dev !== target.dev || file.ino !== target.ino) throw invalid;

  // Never try to take the lock here. A competing owner could release it between
  // probing the path and locking an unrelated open file description.
  const info = readFileSync(`/proc/self/fdinfo/${fd}`, "utf8");
  const flags = parseInt(/^flags:\s+([0-7]+)$/m.exec(info)?.[1] ?? "", 8);
  const owner = /^lock:\s+\d+: FLOCK\s+ADVISORY\s+WRITE\s+(\d+)\s/m.exec(info);
  const closeOnExec = 0o2000000; // Linux O_CLOEXEC, absent from fs.constants.
  if (!(flags & closeOnExec) || (flags & 3) !== constants.O_RDWR || Number(owner?.[1]) !== process.pid) throw invalid;

  // A duplicate can also keep the lock alive in an engine host after the Hub dies.
  for (const name of readdirSync("/proc/self/fd")) {
    if (Number(name) === fd) continue;
    try {
      const other = fstatSync(Number(name), { bigint: true });
      if (other.dev === file.dev && other.ino === file.ino) throw invalid;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EBADF") throw error;
    }
  }
  ftruncateSync(fd, 0);
  const pid = String(process.pid) + "\n";
  if (writeSync(fd, pid, 0) !== pid.length) throw invalid;
}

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

/** Takes the runner lock within `timeoutS` seconds. Resolves with the holder (kill it to release), or null when another
 * runner holds it. */
export function acquireRunnerLock(state: string, timeoutS = 3): Promise<ChildProcess | null> {
  mkdirSync(state, { recursive: true });
  const child = spawn("perl", ["-e", HOLD, join(state, "runner.lock"), String(process.pid), String(timeoutS)], {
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

/** flock is attached to the open file description. The helper locks an inherited
 * duplicate and exits before deletion begins. Node holds the original until done. */
export async function withUploadLock(state: string, cleanup: () => number): Promise<number> {
  const flags = constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  let fd: number;
  try { fd = openSync(join(state, "uploads.lock"), flags, 0o600); }
  catch { return 0; }
  try {
    if (!fstatSync(fd).isFile()) return 0;
    const acquired = await new Promise<boolean>(resolve => {
      const child = spawn("perl", ["-e", "use Fcntl ':flock'; flock(STDIN, LOCK_EX | LOCK_NB) or exit 1;"], {
        stdio: [fd, "ignore", "ignore"], timeout: 3000,
      });
      child.once("error", () => resolve(false));
      child.once("exit", code => resolve(code === 0));
    });
    return acquired ? cleanup() : 0;
  } finally {
    closeSync(fd);
  }
}
