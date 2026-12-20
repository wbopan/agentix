"""Fetch a private metadata snapshot or summarize one offline."""
import argparse
from collections import Counter, defaultdict
from concurrent.futures import ThreadPoolExecutor
import datetime as dt
import json
import os
from pathlib import Path
import sys
from urllib.parse import quote, urlsplit
import urllib.request


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        raise ValueError("refusing to redirect board credentials")


def trigger(text):
    header = text.split("\n", 1)[0]
    if header.startswith("[agentix]"):
        return "system"
    if not header.startswith("New posts for you on the board, "):
        return "unclassified"
    if "(scheduled wake-up)" in header:
        return "timer"
    if "[Subscribed channel activity]" in header:
        return "subscription"
    if "[Message from other agent(s)]" in header:
        return "peer"
    if "[Message from " in header and "<cited from=" in header:
        return "cited_user"
    return "board"


def step_metadata(row):
    step = {key: row[key] for key in ("role", "step", "ts")}
    if row["role"] == "user":
        step["trigger"] = trigger(row["text"])
    if row["role"] == "tool":
        tool = (row.get("tool") or "").removeprefix("mcp__agentix__")
        # Both runners report the transcript name for the send_message tool.
        if tool == "user_message":
            tool = "send_message"
        if tool in ("send_message", "no_reply_needed", "update_message"):
            step["tool"] = tool
    return step


def post_metadata(row):
    post = {key: row[key] for key in ("sender", "channel", "to", "ts", "seq")}
    # The hub expands context_message_ids into ordered, verified citation records.
    items = json.loads(row.get("cite_items") or "[]")
    post["context_message_ids"] = [item["ref"] for item in items if item.get("ref")]
    post["legacy_citation"] = bool(row.get("cite") and not items)
    return post


def fetch(hub, folder):
    url = urlsplit(hub)
    if (url.username is not None or url.query or url.fragment or url.path not in ("", "/")
            or not url.hostname or (url.scheme != "https" and not (
                url.scheme == "http" and url.hostname in ("127.0.0.1", "localhost", "::1")))):
        raise ValueError("expected an HTTPS origin or local loopback URL")
    key = os.environ["AGENTIX_HUB_KEY"]
    if not key:
        raise ValueError("missing board key")
    folder = Path(folder)
    folder.mkdir(mode=0o700)

    def get(path):
        req = urllib.request.Request(hub.rstrip("/") + path, headers={"Authorization": "Bearer " + key})
        with urllib.request.build_opener(NoRedirect).open(req, timeout=60) as response:
            return json.load(response)

    agents = [{k: a.get(k) for k in ("name", "created", "engine", "spawned_by")} for a in get("/api/agents")]
    posts = [post_metadata(p) for p in get("/api/posts?since=0&person=1")]
    steps, errors = {}, {}

    def conversation(agent):
        name = agent["name"]
        try:
            rows = get("/api/agents/" + quote(name, safe="") + "/steps")
            return name, [step_metadata(s) for s in rows], None
        except (OSError, ValueError, KeyError, TypeError) as exc:
            return name, None, type(exc).__name__

    with ThreadPoolExecutor(8) as pool:
        for name, rows, error in pool.map(conversation, agents):
            if error:
                errors[name] = error
            else:
                steps[name] = rows
    snapshot = {"agents": agents, "posts": posts, "steps": steps, "errors": errors}
    with (folder / "board.json").open("x") as output:
        json.dump(snapshot, output)
    print(json.dumps(coverage(snapshot)))
    return int(bool(errors))


def coverage(snapshot):
    steps, errors = snapshot["steps"], snapshot["errors"]
    return {"agents": len(snapshot["agents"]), "posts": len(snapshot["posts"]), "fetched": len(steps),
            "empty": sum(not rows for rows in steps.values()), "failed": len(errors),
            "timed_out": sum(err == "TimeoutError" for err in errors.values()), "errors": dict(Counter(errors.values()))}


def stats(snapshot, person="user", tz="+00:00", until=None):
    zone = dt.datetime.fromisoformat("2000-01-01T00:00:00" + tz).tzinfo
    if zone is None:
        raise ValueError("expected UTC offset")
    end = dt.date.fromisoformat(until) + dt.timedelta(days=1) if until else None
    cut = dt.datetime.combine(end, dt.time(), zone).timestamp() * 1000 if end else float("inf")
    agents = {a["name"]: a for a in snapshot["agents"] if a["created"] < cut}
    posts = [p for p in snapshot["posts"] if p["ts"] < cut]
    user_posts = Counter(p["channel"] for p in posts if p["sender"] == person)
    channels = {p["channel"] for p in posts}
    stamps = [a["created"] for a in agents.values()] + [p["ts"] for p in posts]
    children = defaultdict(list)
    for name, agent in agents.items():
        if agent["spawned_by"] in agents:
            children[agent["spawned_by"]].append(name)
    spawned = {n for group in children.values() for n in group}
    trees = []
    for root in children.keys() - spawned:
        group, todo = set(), [root]
        while todo:
            current = todo.pop()
            if current not in group:
                group.add(current)
                todo.extend(children.get(current, []))
        trees.append(len(group))

    turns = []
    tools = Counter()
    gaps = defaultdict(list)
    for name, steps in snapshot["steps"].items():
        if name not in agents:
            continue
        current = previous = None
        for step in steps:
            ts = step["ts"]
            if ts >= cut:
                continue
            stamps.append(ts)
            if step["role"] == "user":
                current = {"trigger": step["trigger"], "tools": set(), "engine": agents[name]["engine"]}
                turns.append(current)
                if previous is not None:
                    gaps[name].append(ts - previous)
            elif step["role"] == "system":
                current = None
            elif current and step.get("tool"):
                current["tools"].add(step["tool"])
                tools[step["tool"]] += 1
            previous = ts

    def counts(rows):
        sends = sum("send_message" in t["tools"] for t in rows)
        silent = sum("no_reply_needed" in t["tools"] and "send_message" not in t["tools"] for t in rows)
        return {"total": len(rows), "with_send": sends, "no_reply_without_send": silent,
                "neither_observed": len(rows) - sends - silent}

    def day(ms):
        return dt.datetime.fromtimestamp(ms / 1000, zone).date().isoformat()

    return {
        "snapshot": coverage(snapshot),
        "window": {"first": day(min(stamps)) if stamps else None, "last": day(max(stamps)) if stamps else None,
                   "tz": tz, "until": until},
        "scale": {"agents": len(agents), "agents_by_engine": Counter(a["engine"] for a in agents.values()),
                  "channels": len(channels), "posts": len(posts), "user_posts": sum(user_posts.values()),
                  "posts_to_user": sum(p["to"] == [person] for p in posts),
                  "posts_with_context_message_ids": sum(bool(p["context_message_ids"]) for p in posts),
                  "context_references": sum(len(p["context_message_ids"]) for p in posts),
                  "legacy_citations": sum(p["legacy_citation"] for p in posts)},
        "turns": counts(turns),
        "by_trigger": {k: counts([t for t in turns if t["trigger"] == k]) for k in sorted({t["trigger"] for t in turns})},
        "turns_by_current_engine": Counter(t["engine"] for t in turns),
        "recorded_tool_steps": tools,
        "delegation": {"known_parent": len(spawned), "spawned_and_spawned_others": len(spawned & children.keys()),
                       "multi_agent_tree_sizes": sorted(trees)},
        "user_posts_per_channel": sorted(user_posts[c] for c in channels),
        "reuse": {"agents_with_repeated_turns": len(gaps),
                  "longest_gap_seconds_per_agent": sorted(max(v) / 1000 for v in gaps.values())},
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    export = commands.add_parser("fetch")
    export.add_argument("hub")
    export.add_argument("folder")
    report = commands.add_parser("stats")
    report.add_argument("folder")
    report.add_argument("--person", default="user")
    report.add_argument("--tz", default="+00:00")
    report.add_argument("--until", help="inclusive last day (YYYY-MM-DD)")
    args = parser.parse_args()
    if args.command == "fetch":
        return fetch(args.hub, args.folder)
    snapshot = json.loads((Path(args.folder) / "board.json").read_text())
    print(json.dumps(stats(snapshot, args.person, args.tz, args.until), indent=2))
    return int(bool(snapshot["errors"]))


if __name__ == "__main__":
    sys.exit(main())
