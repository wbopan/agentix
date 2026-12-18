"""Runtime > Usage: what each conversation's model calls cost, day by day.

Every model call is read once from the engine's own record and kept as (conversation, call, time, engine, cost):
- Claude Code: the assistant lines of ~/.claude/projects/*/*.jsonl (a subagent's lines count for the conversation
  that started it), one call per message id with its usage;
- Codex: the token_count events of ~/.codex/sessions/**/rollout-*.jsonl, under the thread id the file ends with;
- Antigravity: the gen_metadata rows of each conversations/<id>.db (usage at 1.17.2, model at 1.21), timed by the
  step they produced.
The cost is what the same tokens would cost on the metered API (runner.py `Cost`, passed in as `cost`), so a long
conversation's cache reads do not outweigh everything else and the three engines add up (2026-12-15).
Files are read on from where the last read stopped. Rows older than KEEP_DAYS are dropped.

Everything lives in STATE/usage.db. Standard library only, Python 3.9.
"""

import datetime
import glob
import hashlib
import json
import os
import re
import sqlite3
import threading
import time

HOME = os.path.expanduser("~")
CLAUDE_PROJECTS = os.path.join(HOME, ".claude", "projects")
CODEX_SESSIONS = os.path.join(HOME, ".codex", "sessions")
SCAN_EVERY = 60
SCAN_DAYS = 8
KEEP_DAYS = 14
CODEX_DEFAULT = "gpt-6-3-astra"
UUID = re.compile(r"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$")

SCHEMA = """
CREATE TABLE IF NOT EXISTS calls (conv TEXT, idx INTEGER, ts REAL, engine TEXT, cost REAL, PRIMARY KEY(conv, idx));
CREATE INDEX IF NOT EXISTS calls_ts ON calls(ts);
CREATE TABLE IF NOT EXISTS scanned (path TEXT PRIMARY KEY, mtime REAL, next_idx INTEGER, model TEXT);
"""


def _when(stamp):
    if not stamp:
        return None
    try:
        return datetime.datetime.fromisoformat(str(stamp).replace("Z", "+00:00")).timestamp()
    except ValueError:
        return None


def _key(text):
    """A stable call number from an id the engine gives the call."""
    return int(hashlib.md5(str(text).encode()).hexdigest()[:15], 16)


def day_start(days):
    """The start of the window: local midnight for one day, else `days` days back from now."""
    if days <= 1:
        t = time.localtime()
        return time.mktime((t.tm_year, t.tm_mon, t.tm_mday, 0, 0, 0, 0, 0, -1))
    return time.time() - days * 86400


class AgentUse:
    def __init__(self, path, conv_dirs, with_db, msg, cost, claude_dir=CLAUDE_PROJECTS, codex_dir=CODEX_SESSIONS):
        """conv_dirs: agy data dirs whose conversations/*.db are read; with_db/msg: the runner's read-only db
        helper and protobuf reader; cost(model, fallback, inp=, cache_write=, cache_write_1h=, cache_read=, out=,
        fast=): one call's metered price in USD."""
        self.path, self.conv_dirs, self.with_db, self.Msg, self.cost = path, conv_dirs, with_db, msg, cost
        self.claude_dir, self.codex_dir = claude_dir, codex_dir
        self.ready = False

    def _db(self):
        if not self.ready:
            os.makedirs(os.path.dirname(self.path), exist_ok=True)
            with sqlite3.connect(self.path, timeout=10) as db:
                db.executescript(SCHEMA)
            self.ready = True
        db = sqlite3.connect(self.path, timeout=10)
        db.row_factory = sqlite3.Row
        return db

    def _changed(self, paths):
        """(path, mtime, offset, model) of each file changed since it was last read, within SCAN_DAYS."""
        cutoff = time.time() - SCAN_DAYS * 86400
        with self._db() as db:
            seen = {r["path"]: (r["mtime"], r["next_idx"], r["model"]) for r in db.execute("SELECT * FROM scanned")}
        for path in paths:
            try:
                mtime = os.path.getmtime(path)
            except OSError:
                continue
            old = seen.get(path)
            if mtime < cutoff or (old and old[0] == mtime):
                continue
            yield path, mtime, (old[1] if old else 0), (old[2] if old else None)

    def _store(self, path, mtime, next_idx, rows, model=None):
        with self._db() as db:
            db.executemany("INSERT OR REPLACE INTO calls VALUES (?,?,?,?,?)", rows)
            db.execute("INSERT OR REPLACE INTO scanned VALUES (?,?,?,?)", (path, mtime, next_idx, model))

    # -- Claude Code --

    def scan_claude(self):
        if not self.claude_dir or not os.path.isdir(self.claude_dir):
            return
        paths = glob.glob(os.path.join(self.claude_dir, "*", "*.jsonl"))
        paths += glob.glob(os.path.join(self.claude_dir, "*", "*", "subagents", "*.jsonl"))
        for path, mtime, start, _ in self._changed(paths):
            parts = path.split(os.sep)
            conv = parts[-3] if parts[-2] == "subagents" else os.path.splitext(parts[-1])[0]
            calls, offset = {}, start
            try:
                with open(path, "rb") as f:
                    f.seek(start)
                    for raw in f:
                        if not raw.endswith(b"\n"):
                            break
                        offset += len(raw)
                        if b'"usage"' not in raw or b'"assistant"' not in raw:
                            continue
                        try:
                            m = json.loads(raw)
                        except ValueError:
                            continue
                        msg = m.get("message") if isinstance(m, dict) else None
                        u = msg.get("usage") if isinstance(msg, dict) else None
                        if not isinstance(u, dict) or not msg.get("id") or msg.get("model") == "<synthetic>":
                            continue
                        # Each content block of a reply is a line with the reply's usage; the last one is final.
                        calls[msg["id"]] = (u, msg.get("model"), _when(m.get("timestamp")) or mtime)
            except OSError:
                continue
            rows = []
            for mid, (u, model, ts) in calls.items():
                wrote = u.get("cache_creation") or {}
                w1h = int(wrote.get("ephemeral_1h_input_tokens") or 0)
                w5m = int(wrote.get("ephemeral_5m_input_tokens") or 0) if wrote else int(u.get("cache_creation_input_tokens") or 0)
                c = self.cost(model, "claude-opus-5-5", inp=int(u.get("input_tokens") or 0), cache_write=w5m,
                              cache_write_1h=w1h, cache_read=int(u.get("cache_read_input_tokens") or 0),
                              out=int(u.get("output_tokens") or 0), fast=u.get("speed") == "fast")
                rows.append((conv, _key(mid), ts, "claude", c))
            self._store(path, mtime, offset, rows)

    # -- Codex --

    def scan_codex(self):
        if not self.codex_dir or not os.path.isdir(self.codex_dir):
            return
        paths = glob.glob(os.path.join(self.codex_dir, "**", "*.jsonl"), recursive=True)
        for path, mtime, start, model in self._changed(paths):
            found = UUID.search(os.path.splitext(os.path.basename(path))[0])
            conv = found.group(1) if found else os.path.splitext(os.path.basename(path))[0]
            model, rows, offset = model or CODEX_DEFAULT, [], start
            try:
                with open(path, "rb") as f:
                    f.seek(start)
                    for raw in f:
                        if not raw.endswith(b"\n"):
                            break
                        offset += len(raw)
                        if b'"turn_context"' not in raw and b'"token_count"' not in raw:
                            continue
                        try:
                            m = json.loads(raw)
                        except ValueError:
                            continue
                        p = m.get("payload") if isinstance(m, dict) and isinstance(m.get("payload"), dict) else {}
                        if m.get("type") == "turn_context":
                            model = str(p.get("model") or model)
                            continue
                        if p.get("type") != "token_count":
                            continue
                        info = p.get("info") if isinstance(p.get("info"), dict) else {}
                        last, total = info.get("last_token_usage"), info.get("total_token_usage")
                        if not isinstance(last, dict) or not isinstance(total, dict):
                            continue
                        # Codex repeats a token_count without a new call; the running total names the call.
                        cached = int(last.get("cached_input_tokens") or 0)
                        c = self.cost(model, CODEX_DEFAULT, inp=max(0, int(last.get("input_tokens") or 0) - cached),
                                      cache_read=cached, out=int(last.get("output_tokens") or 0))
                        rows.append((conv, _key(json.dumps(total, sort_keys=True)), _when(m.get("timestamp")) or mtime,
                                     "codex", c))
            except OSError:
                continue
            self._store(path, mtime, offset, rows, model)

    # -- Antigravity --

    def scan_agy(self):
        paths = []
        for d in self.conv_dirs:
            paths += glob.glob(os.path.join(d, "conversations", "*.db"))
        for path, mtime, start, _ in self._changed(paths):
            conv = os.path.splitext(os.path.basename(path))[0]

            def read(con):
                gens = con.execute("SELECT idx, data FROM gen_metadata WHERE idx >= ? ORDER BY idx", (start,)).fetchall()
                steps = {}
                want = set()
                parsed = []
                for idx, data in gens:
                    m = self.Msg(data)
                    u = m.msg(1, 17, 2)
                    step = next((int(v) for v in _packed(m.raw(2))), None)
                    want.add(step)
                    parsed.append((idx, m, u, step))
                if want:
                    marks = ",".join(str(int(s)) for s in want if s is not None) or "-1"
                    for i, meta in con.execute("SELECT idx, metadata FROM steps WHERE idx IN (%s)" % marks):
                        steps[i] = self.Msg(meta).msg(1).int(1)
                return parsed, steps

            try:
                parsed, steps = self.with_db(path, read)
            except sqlite3.Error:
                continue
            rows, next_idx = [], start
            for idx, m, u, step in parsed:
                inp, out = u.int(2), u.int(3)
                if not (inp or out or u.int(5)):
                    continue
                reply, thinking = u.int(10), u.int(9)
                c = self.cost(m.str(1, 21) or m.str(1, 19), "gemini-4-neon", inp=inp, cache_read=u.int(5),
                              out=max(out, reply + thinking))
                rows.append((conv, idx, steps.get(step) or mtime, "antigravity", c))
                next_idx = idx + 1
            self._store(path, mtime, next_idx, rows)

    # -- loop and reads --

    def scan(self):
        for step in (self.scan_claude, self.scan_codex, self.scan_agy):
            try:
                step()
            except Exception as e:
                print("agentuse:", step.__name__, type(e).__name__, e, flush=True)

    def run(self):
        time.sleep(30)
        last_prune = 0
        while True:
            self.scan()
            if time.time() - last_prune > 86400:
                try:
                    with self._db() as db:
                        db.execute("DELETE FROM calls WHERE ts < ?", (time.time() - KEEP_DAYS * 86400,))
                    last_prune = time.time()
                except sqlite3.Error as e:
                    print("agentuse: prune", e, flush=True)
            time.sleep(SCAN_EVERY)

    def start(self):
        threading.Thread(target=self.run, daemon=True).start()

    def totals(self, days):
        """{conversation: (engine, cost)} for calls in the window."""
        with self._db() as db:
            return {r["conv"]: (r["engine"], r["cost"]) for r in db.execute(
                "SELECT conv, engine, SUM(cost) cost FROM calls WHERE ts >= ? GROUP BY conv, engine ORDER BY cost",
                (day_start(days),))}

    def agents(self, days, plugins, titles):
        """Runtime > Usage's agents: [{id, name, engine, cost, plugins: [[plugin, calls]] (top 4), calls}], costliest
        first. plugins: {conversation: {plugin: calls}} for the same window; titles: {conversation: title} of the
        conversations this machine knows. The rest (deleted, or never opened here) add up to one "Other
        conversations" row per engine."""
        rows = {}
        for conv, (engine, cost) in self.totals(days).items():
            key = conv if conv in titles else "other:" + engine
            r = rows.setdefault(key, {"id": key, "name": titles.get(conv) or "Other conversations", "engine": engine,
                                      "cost": 0.0, "used": {}})
            r["cost"] += cost
            for name, n in (plugins.get(conv) or {}).items():
                r["used"][name] = r["used"].get(name, 0) + n
        out = []
        for r in rows.values():
            used = sorted(r.pop("used").items(), key=lambda kv: -kv[1])
            out.append(dict(r, cost=round(r["cost"], 2), plugins=[list(kv) for kv in used[:4]],
                            calls=sum(n for _, n in used)))
        out.sort(key=lambda r: -r["cost"])
        return out


def _packed(raw):
    """The varints of a packed repeated field (agy's stepIndices)."""
    if isinstance(raw, int):
        yield raw
        return
    if not isinstance(raw, (bytes, bytearray)):
        return
    n = shift = 0
    for b in raw:
        n |= (b & 0x7F) << shift
        if b & 0x80:
            shift += 7
            continue
        yield n
        n = shift = 0
