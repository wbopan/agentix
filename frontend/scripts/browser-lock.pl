use strict;
use warnings;
use Fcntl qw(:flock F_SETFD);
use IO::Select;

# Worktrees share a home even when their sandboxes have separate /tmp mounts.
open my $lock, '>>', "$ENV{HOME}/.agentix-playwright.lock" or die "open browser lock: $!";
unless (flock($lock, LOCK_EX | LOCK_NB)) {
    warn "Waiting for another local Playwright run to finish.\n";
    my $parent = IO::Select->new(\*STDIN);
    until (flock($lock, LOCK_EX | LOCK_NB)) {
        die "lock browser suite: $!" unless $!{EWOULDBLOCK};
        exit 0 if $parent->can_read(0.25);  # CLI exited while queued
    }
}
# Keep the lock in the server itself until it stops listening.
fcntl($lock, F_SETFD, 0) or die "inherit browser lock: $!";
exec 'node', 'tests/serve.mjs', $ARGV[0], '--playwright' or die "start browser server: $!";
