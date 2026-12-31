#!/bin/sh
# Foreground fallback on hosts without a service manager. Send TERM to stop.
set -eu
cd "$(dirname "$0")"
case "$*" in
    local|watch) ;;
    *) echo "usage: runtime/keep.sh local|watch" >&2; exit 2 ;;
esac
child=
stop() {
    if [ -n "$child" ]; then
        kill -TERM "$child" 2>/dev/null || true
        wait "$child" || true
    fi
    exit 0
}
trap stop INT TERM
while :; do
    python3 bootstrap.py "$@" &
    child=$!
    status=0
    wait "$child" || status=$?
    child=
    echo "Agentix exited ($status), restarting in 5s" >&2
    sleep 5 &
    child=$!
    wait "$child"
    child=
done
