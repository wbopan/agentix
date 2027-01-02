use strict;
use warnings;
use Fcntl qw(:flock);

# Worktrees share a home even when their sandboxes have separate /tmp mounts.
open my $lock, '>>', "$ENV{HOME}/.agentix-playwright.lock" or die "open browser lock: $!";
unless (flock($lock, LOCK_EX | LOCK_NB)) {
    warn "Waiting for another local Playwright run to finish.\n";
    flock($lock, LOCK_EX) or die "lock browser suite: $!";
}
syswrite STDOUT, "lock acquired\n";
# Playwright owns the pipe. EOF also releases the lock if the test runner crashes.
1 while sysread STDIN, my $buffer, 4096;
