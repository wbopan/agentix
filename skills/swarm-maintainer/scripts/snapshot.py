#!/usr/bin/env python3
"""A compact, read-only picture of what the agents on this machine cost and how they run, for the swarm maintainer.

    python3 snapshot.py                     the daily picture (quota, totals, costliest agents, wakes, board
                                            activity, errors)
    python3 snapshot.py --agent NAME        one agent in detail: its calls over 3 days, cold starts, turns, errors
    python3 snapshot.py --record            the daily picture, then remember today's scheduled agents (and the
                                            accounts with a quota) in the state file

It reads the runner's own records and never changes them: usage.db (every model call's metered cost), board.json
(conversation -> agent name, pending wakes, compact_at), the engine maps (claude.json, agy.json, codex.json: which
account a conversation runs on), telemetry.db (turns and turn errors), plugins.db (board posts and spawns) and the
runner on 127.0.0.1 (quota per account,
each conversation's calls with tokens, its current context). Only this machine's conversations are covered.
It never prints e-mail addresses, tokens or other account fields. Its own state lives in STATE (--state); only
--record writes there. Standard library only, Python 3.9.
"""

import argparse
import json
import os
import re
import sqlite3
import sys
import time
import urllib.request

DATA = os.path.expanduser("~/.local/share/agentix")
RUNNER = "http://127.0.0.1:%s" % (os.environ.get("RUNNER_PORT") or 41120)
STATE = os.path.expanduser("~/.local/state/swarm-maintainer/state.json")
DEFAULT_SLOT = {"antigravity": "antigravity", "claude": "claude-code", "codex": "codex"}
COLD_INPUT = 50_000      # a call that pays for this many uncached input tokens re-read (or re-wrote) its context
BIG_CONTEXT = 300_000
H24, H72 = 86400, 3 * 86400
UUID = re.compile(r"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$")  # Codex: rollout-<time>-<id>


def load(name, default):
    try:
        with open(os.path.join(DATA, name), encoding="utf8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return default


def get(path, timeout=20):
    try:
        with urllib.request.urlopen(RUNNER + path, timeout=timeout) as r:
            return json.load(r)
    except Exception as e:  # the runner being down is worth saying, not fatal
        return {"_error": "%s: %s" % (type(e).__name__, e)}


def ro(name):
    return sqlite3.connect("file:%s?mode=ro" % os.path.join(DATA, name), uri=True, timeout=10)


def money(x):
    return "$%.0f" % x if x >= 100 else "$%.1f" % x if x >= 1 else "$%.2f" % x


def ktok(n):
    return "%dk" % round(n / 1000) if n else "-"


def when(ts, now):
    if not ts:
        return "-"
    lt = time.localtime(ts)
    return time.strftime("%H:%M" if time.localtime(now).tm_yday == lt.tm_yday else "%m-%d %H:%M", lt)


def ago(ts, now):
    if not ts:
        return "-"
    s = now - ts
    return "%dm" % (s // 60) if s < 3600 else "%dh" % (s // 3600) if s < 172800 else "%dd" % (s // 86400)


class World:
    def __init__(self, now, state):
        self.now = now
        board = load("board.json", {})
        self.name = board.get("agents", {})                       # conversation -> agent name
        self.label = board.get("labels", {})                      # agent name -> display name
        self.wakes = board.get("wakes", {})                       # conversation -> next wake (epoch)
        self.wake_title = board.get("wake_titles", {})
        self.compact_at = board.get("compact_at", {})
        self.pinned = board.get("pinned", {})
        self.claude, self.agy, self.codex = load("claude.json", {}), load("agy.json", {}), load("codex.json", {})
        sessions = get("/v1/sessions")
        self.runner_error = sessions.get("_error")
        self.sessions = {s["id"]: s for s in sessions.get("sessions", [])}
        usage = get("/v1/usage")
        self.quota_error = usage.get("_error")
        self.accounts = usage.get("accounts", [])
        # Slots with a quota of their own are what the subscriptions pay for. Without the runner, use the set the last
        # --record saw; with neither, billing is unknown and nothing is called free.
        if self.accounts:
            self.subscription, self.billing = {a.get("slot") for a in self.accounts}, "live"
        elif state.get("subscription_slots"):
            self.subscription = set(state["subscription_slots"])
            self.billing = "as of %s" % state.get("recorded_at", "?")
        else:
            self.subscription, self.billing = None, None
        self.cost = {}                                             # conv -> [engine, cost24, cost72, calls72]
        try:
            with ro("usage.db") as db:
                for conv, engine, ts, cost in db.execute("SELECT conv, engine, ts, cost FROM calls WHERE ts >= ?",
                                                         (now - H72,)):
                    row = self.cost.setdefault(conv, [engine, 0.0, 0.0, 0])
                    row[2] += cost or 0
                    row[3] += 1
                    if ts >= now - H24:
                        row[1] += cost or 0
        except sqlite3.Error:
            pass
        self.posts, self.spawns = {}, {}                           # conv -> [24h, 72h] posts; conv -> spawns 72h
        try:
            with ro("plugins.db") as db:
                for conv, tool, ts in db.execute(
                        "SELECT conv, tool, ts FROM calls WHERE plugin LIKE '%agentix' AND ts >= ?"
                        " AND tool IN ('post', 'forward', 'spawn')", (now - H72,)):
                    found = UUID.search(conv or "")
                    conv = found.group(1) if found else conv
                    if tool == "spawn":
                        self.spawns[conv] = self.spawns.get(conv, 0) + 1
                        continue
                    row = self.posts.setdefault(conv, [0, 0])
                    row[1] += 1
                    if ts >= now - H24:
                        row[0] += 1
        except sqlite3.Error:
            pass
        self.turns, self.errors = {}, {}                           # conv -> turns 24h; conv -> {error: count}
        try:
            with ro("telemetry.db") as db:
                for session, data in db.execute("SELECT session, data FROM events WHERE kind = 'prompt' AND t >= ?",
                                                (now - H24,)):
                    if not session:
                        continue
                    self.turns[session] = self.turns.get(session, 0) + 1
                    err = (json.loads(data or "{}") or {}).get("error")
                    if err:
                        key = " ".join(str(err).split())[:70]
                        self.errors.setdefault(session, {})
                        self.errors[session][key] = self.errors[session].get(key, 0) + 1
        except sqlite3.Error:
            pass

    def engine(self, conv):
        if conv in self.cost:
            return self.cost[conv][0]
        src = (self.sessions.get(conv) or {}).get("engine") or ""
        return {"agy": "antigravity"}.get(src, src or "?")

    def slot(self, conv, engine):
        rec = {"claude": self.claude, "antigravity": self.agy}.get(engine, {}).get(conv) or {}
        return rec.get("account") or DEFAULT_SLOT.get(engine, engine)

    def model(self, conv, engine):
        rec = (self.claude if engine == "claude" else self.codex if engine == "codex" else {}).get(conv) or {}
        return rec.get("model") or (self.sessions.get(conv) or {}).get("model") or "?"

    def who(self, conv):
        name = self.name.get(conv)
        if name:
            return "@" + name
        title = (self.sessions.get(conv) or {}).get("title") or ""
        return "(no agent) " + (title[:24] or conv[:8])

    def billed(self, slot):
        """True or False, or None when billing is unknown."""
        return None if self.subscription is None else slot in self.subscription

    def key(self, conv):
        """An agent's conversations count together (a model switch across engines starts a new one)."""
        return self.name.get(conv) or "conv:" + conv

    def agents(self):
        """{key: {convs, current, engine, c24, c72, calls}}; current = the conversation it runs on now."""
        out = {}
        for conv, (engine, c24, c72, n) in self.cost.items():
            a = out.setdefault(self.key(conv), {"convs": [], "c24": 0.0, "c72": 0.0, "calls": 0})
            a["convs"].append(conv)
            a["c24"] += c24
            a["c72"] += c72
            a["calls"] += n
        for a in out.values():
            a["current"] = max(a["convs"], key=lambda c: (c in self.wakes, (self.sessions.get(c) or {}).get("updated") or 0))
            a["engine"] = self.cost[a["current"]][0]
        return out

    def turns_of(self, convs):
        return sum(self.turns.get(c, 0) for c in convs)

    def errors_of(self, convs):
        merged = {}
        for c in convs:
            for k, v in (self.errors.get(c) or {}).items():
                merged[k] = merged.get(k, 0) + v
        return merged

    def calls(self, convs, since):
        """Every model call of these conversations since `since`, or None when the runner did not answer."""
        out = []
        for conv in convs:
            data = get("/v1/sessions/%s/calls" % conv, timeout=30)
            if "_error" in data:
                return None
            out += [c for c in data.get("calls", []) if (c.get("at") or 0) >= since]
        return out


def context(w, conv):
    """'now 233k/1000k' from the runner, with FULL when it is within 15% of the window; '?' when unknown."""
    info = get("/v1/sessions/%s/info" % conv, timeout=20)
    ctx = info.get("context") or {}
    used, top = ctx.get("used") or 0, ctx.get("max") or 0
    if "_error" in info or not used:
        return "?"
    return "%s/%s%s" % (ktok(used), ktok(top), " FULL" if top and used >= 0.85 * top else "")


def efficiency(calls):
    """cold calls, their share of the cost, peak context, output tokens (None when the calls are unknown)."""
    if calls is None:
        return None
    total = sum(c.get("cost") or 0 for c in calls)
    cold = [c for c in calls if (c.get("input") or 0) >= COLD_INPUT]
    cold_cost = sum(c.get("cost") or 0 for c in cold)
    peak = max([(c.get("input") or 0) + (c.get("cached") or 0) for c in calls] or [0])
    out = sum((c.get("output") or 0) + (c.get("thinking") or 0) for c in calls)
    return len(cold), (cold_cost / total if total else 0), peak, out


def quota(w):
    print("## Quota")
    if w.quota_error:
        print("runner unreachable for /v1/usage: %s" % w.quota_error)
        return
    for a in w.accounts:
        parts = []
        for lim in a.get("limits", []):
            if lim.get("disabled"):
                continue
            rem = lim.get("remaining")
            reset = lim.get("reset")
            parts.append("%s %s%s" % (lim.get("title"), "?" if rem is None else "%d%%" % round(rem * 100),
                                      " (resets %s)" % when(reset, w.now) if reset and rem is not None and rem < 0.2 else ""))
        print("- %s [%s, %s]: %s" % (a.get("name"), a.get("slot"), a.get("plan") or "?", "; ".join(parts)))


def totals(w):
    by = {}
    for conv, (engine, c24, c72, n) in w.cost.items():
        slot = w.slot(conv, engine)
        row = by.setdefault(slot, [0.0, 0.0, 0])
        row[0] += c24
        row[1] += c72
        row[2] += n
    print("\n## Metered cost by account (API-equivalent USD; [free] = no quota of its own)")
    if w.billing is None:
        print("billing unknown: the runner gave no quota and no earlier --record saw one, so no account is marked free"
              " and there is no subscription total")
    else:
        sub24 = sum(v[0] for k, v in by.items() if w.billed(k))
        sub72 = sum(v[1] for k, v in by.items() if w.billed(k))
        print("subscription total: 24h %s, 72h %s (%s/day)%s" % (
            money(sub24), money(sub72), money(sub72 / 3), "" if w.billing == "live" else
            " (accounts with a quota %s; the runner did not answer)" % w.billing))
    for slot, (c24, c72, n) in sorted(by.items(), key=lambda kv: -kv[1][1]):
        if c72 < 0.5:
            continue
        print("- %s%s: 24h %s, 72h %s, %d calls" % (slot, " [free]" if w.billed(slot) is False else "", money(c24),
                                                   money(c72), n))


def top(w, n, state):
    exempt = state.get("exempt", {})
    flagged = state.get("flagged", {})
    today = time.strftime("%Y-%m-%d", time.localtime(w.now))
    rows = sorted(w.agents().items(), key=lambda kv: (-kv[1]["c24"], -kv[1]["c72"]))[:n]
    print("\n## Costliest %d agents over 24h (an agent's conversations added up; account and model are its current ones)"
          % len(rows))
    print("cold = calls paying >=%dk uncached input (the context re-read after its cache lapsed); "
          "ctx now = used/window, FULL at 85%%+"
          % (COLD_INPUT // 1000))
    for key, a in rows:
        conv, engine = a["current"], a["engine"]
        slot = w.slot(conv, engine)
        eff = efficiency(w.calls(a["convs"], w.now - H72))
        s = w.sessions.get(conv) or {}
        tags = []
        if w.billed(slot) is False:
            tags.append("free")
        if len(a["convs"]) > 1:
            tags.append("%d conversations" % len(a["convs"]))
        if conv in w.wakes:
            tags.append("wake %s" % when(w.wakes[conv], w.now))
        if conv in w.compact_at:
            tags.append("compact_at %s" % ktok(w.compact_at[conv]))
        if s.get("working"):
            tags.append("working")
        if key in exempt:
            until = str(exempt[key].get("until") or "")
            tags.append("EXEMPT until %s" % until if until >= today else "exemption EXPIRED %s" % (until or "?"))
        if key in flagged:
            tags.append("flagged %s" % flagged[key])
        errs = sum(w.errors_of(a["convs"]).values())
        if errs:
            tags.append("%d turn errors" % errs)
        if eff is None:
            detail = "calls unavailable"
        else:
            ncold, share, peak, out = eff
            detail = "cold %d (%d%% of cost) | out %s | ctx peak %s" % (ncold, round(share * 100), ktok(out), ktok(peak))
        print("- %s %s/%s: 24h %s, 72h %s | %d turns/24h, %d calls/72h | %s, now %s | last %s ago%s" % (
            w.who(conv), slot, w.model(conv, engine), money(a["c24"]), money(a["c72"]), w.turns_of(a["convs"]),
            a["calls"], detail, context(w, conv), ago(s.get("updated"), w.now),
            (" | " + ", ".join(tags)) if tags else ""))


def wakes(w, state):
    agents = w.agents()
    print("\n## Scheduled wakes (%d; cost and turns are the agent's)" % len(w.wakes))
    for conv, at in sorted(w.wakes.items(), key=lambda kv: kv[1]):
        a = agents.get(w.key(conv)) or {"c24": 0.0, "convs": [conv]}
        late = "  OVERDUE" if at < w.now - 900 else ""
        print("- %s at %s%s: %s | 24h %s over %d turns | %s, ctx %s%s" % (
            w.who(conv), when(at, w.now), late, (w.wake_title.get(conv) or "")[:60], money(a["c24"]),
            w.turns_of(a["convs"]), w.slot(conv, w.engine(conv)), context(w, conv),
            ", compact_at %s" % ktok(w.compact_at[conv]) if conv in w.compact_at else ""))
    before = state.get("watchers") or []
    now_names = {w.name.get(c, c) for c in w.wakes}
    dropped = [x for x in before if x not in now_names]
    if before:
        print("no longer scheduled since %s: %s" % (state.get("recorded_at", "?"), ", ".join("@" + x for x in dropped)
                                                    if dropped else "none"))


def board(w, n=8):
    agents = w.agents()
    posts, spawns = {}, {}
    for conv, (p24, p72) in w.posts.items():
        row = posts.setdefault(w.key(conv), [0, 0, conv])
        row[0] += p24
        row[1] += p72
    for conv, k in w.spawns.items():
        row = spawns.setdefault(w.key(conv), [0, conv])
        row[0] += k
    print("\n## Board activity (posts and forwards; spawns)")
    rows = sorted(posts.items(), key=lambda kv: (-kv[1][0], -kv[1][1]))[:n]
    print("most posts in 24h: " + ("; ".join("%s %d (72h %d, %d turns/24h)" % (
        w.who(conv), p24, p72, w.turns_of((agents.get(key) or {}).get("convs", [conv])))
        for key, (p24, p72, conv) in rows if p24) or "none"))
    rows = sorted(spawns.items(), key=lambda kv: -kv[1][0])[:n]
    print("spawned agents in 72h: " + ("; ".join("%s %d" % (w.who(conv), k) for key, (k, conv) in rows) or "none"))


def errors(w):
    known = set(w.sessions) | set(w.name)
    by = {}
    for conv in w.errors:
        if conv in known:
            by.setdefault(w.key(conv), []).append(conv)
    rows = sorted(by.items(), key=lambda kv: -sum(w.errors_of(kv[1]).values()))
    print("\n## Turn errors in 24h (%d agents)" % len(rows))
    for key, convs in rows[:12]:
        conv = max(convs, key=lambda c: sum((w.errors.get(c) or {}).values()))  # where the errors happened
        errs = w.errors_of(convs)
        detail = "; ".join("%dx %s" % (v, k) for k, v in sorted(errs.items(), key=lambda kv: -kv[1])[:2])
        print("- %s (on %s, %d turns/24h): %s" % (w.who(conv), w.slot(conv, w.engine(conv)), w.turns_of(convs),
                                                  detail))


def agent(w, wanted):
    wanted = wanted.lstrip("@")
    convs = [c for c, n in w.name.items() if n == wanted] or [c for c in w.sessions if c.startswith(wanted)]
    if not convs:
        print("no conversation of %s on this machine" % wanted)
        return
    recent = [c for c in convs if c in w.cost or c in w.wakes]
    convs = recent or [max(convs, key=lambda c: (w.sessions.get(c) or {}).get("updated") or 0)]
    for conv in convs:
        engine, c24, c72, n = w.cost.get(conv, ["?", 0.0, 0.0, 0])
        s = w.sessions.get(conv) or {}
        info = get("/v1/sessions/%s/info" % conv)
        ctx = info.get("context") or {}
        calls = w.calls([conv], w.now - H72)
        if calls is None:
            print("## %s conversation %s: the runner did not answer for its calls" % (w.who(conv), conv))
            continue
        ncold, share, peak, out = efficiency(calls)
        print("## %s (%s) conversation %s" % (w.who(conv), w.label.get(wanted, ""), conv))
        print("%s/%s, created %s, last activity %s ago, context %s of %s, compact_at %s" % (
            w.slot(conv, engine), w.model(conv, engine), when(info.get("created"), w.now), ago(s.get("updated"), w.now),
            ktok(ctx.get("used") or 0), ktok(ctx.get("max") or 0), ktok(w.compact_at.get(conv, 0))))
        print("cost 24h %s, 72h %s; %d calls/72h, %d turns/24h; cold %d calls = %d%% of cost; peak ctx %s; output %s"
              % (money(c24), money(c72), n, w.turns.get(conv, 0), ncold, round(share * 100), ktok(peak), ktok(out)))
        if conv in w.wakes:
            print("next wake %s: %s" % (when(w.wakes[conv], w.now), w.wake_title.get(conv, "")))
        for k, v in sorted((w.errors.get(conv) or {}).items(), key=lambda kv: -kv[1]):
            print("error x%d: %s" % (v, k))
        # Turns as bursts of calls: a gap of 10+ minutes starts a new burst.
        bursts, last = [], None
        for c in sorted(calls, key=lambda c: c.get("at") or 0):
            if last is None or (c.get("at") or 0) - last > 600:
                bursts.append([c.get("at"), 0, 0.0, 0, 0])
            b = bursts[-1]
            b[1] += 1
            b[2] += c.get("cost") or 0
            b[3] = max(b[3], c.get("input") or 0)
            b[4] += (c.get("output") or 0) + (c.get("thinking") or 0)
            last = c.get("at") or 0
        print("last %d of %d bursts (start, calls, cost, largest uncached input, output):" % (min(12, len(bursts)),
                                                                                            len(bursts)))
        for at, k, cost, cold, o in bursts[-12:]:
            print("  %s  %3d calls  %7s  %6s%s  out %s" % (when(at, w.now), k, money(cost), ktok(cold),
                                                         " COLD" if cold >= COLD_INPUT else "     ", ktok(o)))


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--agent", help="show one agent (name or conversation id) in detail")
    p.add_argument("--top", type=int, default=15, help="how many of the costliest agents to list")
    p.add_argument("--state", default=STATE, help="the maintainer's state file (exempt, flagged, watchers)")
    p.add_argument("--record", action="store_true",
                   help="after printing, save today's scheduled agents and the accounts with a quota in the state file")
    a = p.parse_args()
    now = time.time()
    try:
        with open(a.state, encoding="utf8") as f:
            state = json.load(f)
    except (OSError, ValueError):
        state = {}
    w = World(now, state)
    print("# Swarm snapshot %s (this machine only)" % time.strftime("%Y-%m-%d %H:%M %z", time.localtime(now)))
    if w.runner_error:
        print("runner unreachable: %s (names and costs still come from the files)" % w.runner_error)
    if a.agent:
        agent(w, a.agent)
        return
    quota(w)
    totals(w)
    top(w, a.top, state)
    wakes(w, state)
    board(w)
    errors(w)
    if a.record:
        state["watchers"] = sorted({w.name.get(c, c) for c in w.wakes})
        state["recorded_at"] = time.strftime("%Y-%m-%d %H:%M", time.localtime(now))
        if w.billing == "live":
            state["subscription_slots"] = sorted(w.subscription)
        os.makedirs(os.path.dirname(a.state), exist_ok=True)
        tmp = a.state + ".tmp"
        with open(tmp, "w", encoding="utf8") as f:
            json.dump(state, f, ensure_ascii=False, indent=1)
        os.replace(tmp, a.state)
        print("\n(recorded %d scheduled agents in %s)" % (len(state["watchers"]), a.state))


if __name__ == "__main__":
    sys.exit(main())
