"""Plugins page: what each installed agy plugin holds, whether it actually works, and how its tools
are used.

- Inventory: ~/.gemini/config/plugins/<name>/ (plugin.json, mcp_config.json, skills/<skill>/SKILL.md,
  skills/<skill>/scripts/<cli>) plus the plugin's entry in ~/.gemini/config/hooks.json.
- Check: a real call of one side-effect-free tool over MCP (initialize, tools/list, tools/call) whose
  result is inspected, every 30 minutes (paid tools less often). A server that answers but returns an
  error, nothing, or stale data fails the check.
- Calls: every MCP tool call agents made, read from the conversation files (agy: step 132,
  call_mcp_tool; Claude Code: mcp__<server>__<tool> tool_use and its tool_result in the transcripts under
  ~/.claude/projects; Codex: the McpToolCall items in ~/.codex/sessions), with its latency, outcome and an
  estimate of the tokens it returned. Only these numbers are kept, never the arguments or the returned text
  (2026-12-15: storing them made plugins.db 116 MB for a view nobody used).

Everything lives in STATE/plugins.db. Standard library only, Python 3.9.
"""

import datetime
import glob
import json
import os
import re
import sqlite3
import threading
import time
import urllib.error
import urllib.request

HOME = os.path.expanduser("~")
PLUGINS_DIR = os.path.join(HOME, ".gemini", "config", "plugins")
HOOKS_FILE = os.path.join(HOME, ".gemini", "config", "hooks.json")
CLAUDE_PROJECTS = os.path.join(HOME, ".claude", "projects")
CODEX_SESSIONS = os.path.join(HOME, ".codex", "sessions")
CHECK_EVERY = 30 * 60
SCAN_EVERY = 60
SCAN_DAYS = 30
KEEP_DAYS = 90
CHECK_TEXT_MAX = 300
UA = "agentix-runner/1"


def _newest_date_within(days):
    def check(text):
        dates = re.findall(r"\b(20\d\d-\d\d-\d\d)\b", text)
        if not dates:
            return "no dates in the result"
        newest = max(dates)
        age = (datetime.date.today() - datetime.date.fromisoformat(newest)).days
        return None if age <= days else "newest day is %s" % newest
    return check


def _contains(word):
    return lambda text: None if word.lower() in text.lower() else "result has no %r" % word


def _matches(pattern, problem):
    return lambda text: None if re.search(pattern, text) else problem


# plugin name -> (tool, arguments, extra check or None, seconds between checks). An extension module registers its
# plugins' checks here (personal.py); a plugin with none is only counted.
CANARIES = {}

ERROR_TEXT = re.compile(r"\A\s*(error|exception|traceback|failed|internal server error)\b", re.I)


def tokens_of(text):
    """Rough token count: a CJK character is about one token, other text about four characters."""
    cjk = len(re.findall(r"[　-鿿가-힯＀-￯]", text))
    return cjk + (len(text) - cjk + 3) // 4


# ---- inventory ---------------------------------------------------------------

def _read_json(path, default=None):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return default


def _skill_description(path):
    try:
        with open(path, encoding="utf-8") as f:
            head = f.read(4000)
    except OSError:
        return ""
    m = re.search(r"^description:\s*(.+)$", head, re.M)
    return m.group(1).strip().strip('"') if m else ""


def mcp_of(name):
    """(server, url) of a plugin's MCP server, or (None, None)."""
    servers = (_read_json(os.path.join(PLUGINS_DIR, name, "mcp_config.json"), {}) or {}).get("mcpServers") or {}
    for server, conf in servers.items():
        if isinstance(conf, dict) and conf.get("url"):
            return server, conf["url"]
    return None, None


def mcp_headers_of(name):
    """Extra HTTP headers configured for a plugin's MCP server, or {}."""
    servers = (_read_json(os.path.join(PLUGINS_DIR, name, "mcp_config.json"), {}) or {}).get("mcpServers") or {}
    for conf in servers.values():
        if isinstance(conf, dict) and conf.get("url"):
            hdrs = conf.get("headers")
            return dict(hdrs) if isinstance(hdrs, dict) else {}
    return {}


def inventory(enabled=None):
    """Every installed plugin: [{name, display, version, description, enabled, server, skills, clis, hooks}]."""
    enabled = enabled or {}
    hooks = _read_json(HOOKS_FILE, {}) or {}
    out = []
    for d in sorted(glob.glob(os.path.join(PLUGINS_DIR, "*", "plugin.json"))):
        root = os.path.dirname(d)
        name = os.path.basename(root)
        meta = _read_json(d, {}) or {}
        skills, clis = [], []
        for sk in sorted(glob.glob(os.path.join(root, "skills", "*", "SKILL.md"))):
            sdir = os.path.dirname(sk)
            skills.append({"name": os.path.basename(sdir), "description": _skill_description(sk)})
            for s in sorted(glob.glob(os.path.join(sdir, "scripts", "*"))):
                base = os.path.basename(s)
                if os.path.isfile(s) and os.access(s, os.X_OK) and "." not in base and base not in clis:
                    clis.append(base)
        server, url = mcp_of(name)
        if not server:  # a local (stdio) server: listed, not checked
            server = next(iter((_read_json(os.path.join(root, "mcp_config.json"), {}) or {}).get("mcpServers") or {}), None)
        out.append({
            "name": name,
            "display": meta.get("displayName") or name,
            "version": meta.get("version") or "",
            "description": meta.get("description") or "",
            "enabled": enabled.get(name, True),
            "server": server,
            "checkable": bool(url),
            "skills": skills,
            "clis": clis,
            "hooks": sorted((hooks.get(name) or {}).keys()),
            "icon": os.path.isfile(os.path.join(root, "icon.png")),
        })
    return out


def icon_path(name):
    p = os.path.join(PLUGINS_DIR, os.path.basename(name), "icon.png")
    return p if os.path.isfile(p) else None


# ---- MCP client --------------------------------------------------------------

class McpError(Exception):
    pass


class Mcp:
    """A minimal streamable-HTTP MCP client: JSON or SSE answers, keeps Mcp-Session-Id."""

    def __init__(self, url, timeout=45, headers=None):
        self.url, self.timeout, self.session, self.seq = url, timeout, None, 0
        self.headers = dict(headers) if isinstance(headers, dict) else {}

    def _post(self, payload):
        headers = {"Content-Type": "application/json", "Accept": "application/json, text/event-stream",
                   "User-Agent": UA, "MCP-Protocol-Version": "2025-06-18", **self.headers}
        if self.session:
            headers["Mcp-Session-Id"] = self.session
        req = urllib.request.Request(self.url, json.dumps(payload).encode(), headers, method="POST")
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as r:
                self.session = r.headers.get("Mcp-Session-Id") or self.session
                body = r.read().decode("utf-8", "replace")
                ctype = r.headers.get("Content-Type") or ""
        except urllib.error.HTTPError as e:
            body = e.read(2000).decode("utf-8", "replace").strip()
            try:
                doc = json.loads(body)
                body = doc.get("title") or (doc.get("error") or {}).get("message") or body
            except (ValueError, AttributeError):
                pass
            raise McpError("HTTP %d %s" % (e.code, str(body)[:200]))
        except (urllib.error.URLError, OSError) as e:
            raise McpError(str(getattr(e, "reason", e)))
        if "id" not in payload:
            return None
        msgs = []
        if "text/event-stream" in ctype:
            for block in body.split("\n\n"):
                data = "\n".join(l[5:].lstrip() for l in block.splitlines() if l.startswith("data:"))
                if data:
                    try:
                        msgs.append(json.loads(data))
                    except ValueError:
                        pass
        elif body.strip():
            try:
                doc = json.loads(body)
            except ValueError:
                raise McpError("unreadable answer: %s" % body[:200])
            msgs = doc if isinstance(doc, list) else [doc]
        for m in msgs:
            if isinstance(m, dict) and m.get("id") == payload["id"]:
                if m.get("error"):
                    raise McpError(str(m["error"].get("message") or m["error"]))
                return m.get("result") or {}
        raise McpError("no answer to %s" % payload.get("method"))

    def call(self, method, params=None):
        self.seq += 1
        return self._post({"jsonrpc": "2.0", "id": self.seq, "method": method, "params": params or {}})

    def notify(self, method):
        self._post({"jsonrpc": "2.0", "method": method})

    def open(self):
        self.call("initialize", {"protocolVersion": "2025-06-18", "capabilities": {},
                                 "clientInfo": {"name": "agentix-runner", "version": "1"}})
        self.notify("notifications/initialized")


def result_text(result):
    return "\n".join(c.get("text") or "" for c in result.get("content") or [] if c.get("type") == "text").strip()


def probe(name):
    """Call the plugin's canary tool and judge the result: {ok, secs, tool, text, error, tools}."""
    canary = CANARIES.get(name)
    server, url = mcp_of(name)
    if not url:
        return None
    headers = mcp_headers_of(name)
    t0 = time.time()
    canary_tool = canary[0] if canary and canary[0] else None
    out = {"ts": t0, "tool": canary_tool or "tools/list", "ok": False, "error": "", "text": "", "tools": None}
    try:
        c = Mcp(url, headers=headers)
        c.open()
        listed = c.call("tools/list")
        out["tools"] = [{"name": t.get("name"), "description": (t.get("description") or "").strip()}
                        for t in listed.get("tools") or []]
        if canary_tool:
            tool, args, check, _ = canary
            if tool not in [t["name"] for t in out["tools"]]:
                raise McpError("%s is not offered" % tool)
            res = c.call("tools/call", {"name": tool, "arguments": args})
            text = result_text(res)
            out["text"] = text[:CHECK_TEXT_MAX]
            if res.get("isError"):
                raise McpError(text[:300] or "the tool returned an error")
            if not text:
                raise McpError("empty result")
            if ERROR_TEXT.match(text):
                raise McpError(text[:300])
            problem = check(text) if check else None
            if problem:
                raise McpError(problem)
        elif not out["tools"]:
            raise McpError("no tools")
        out["ok"] = True
    except McpError as e:
        out["error"] = str(e)[:500]
    except Exception as e:  # a broken server must not stop the checker
        out["error"] = "%s: %s" % (type(e).__name__, e)
    out["secs"] = round(time.time() - t0, 2)
    return out


# ---- the store ---------------------------------------------------------------

SCHEMA = """
CREATE TABLE IF NOT EXISTS calls (conv TEXT, idx INTEGER, ts REAL, plugin TEXT, tool TEXT, secs REAL,
  ok INTEGER, tokens INTEGER, PRIMARY KEY (conv, idx));
CREATE INDEX IF NOT EXISTS calls_plugin ON calls (plugin, ts);
CREATE TABLE IF NOT EXISTS scanned (path TEXT PRIMARY KEY, mtime REAL, next_idx INTEGER);
CREATE TABLE IF NOT EXISTS checks (plugin TEXT, ts REAL, ok INTEGER, secs REAL, tool TEXT, text TEXT, error TEXT);
CREATE INDEX IF NOT EXISTS checks_plugin ON checks (plugin, ts);
CREATE TABLE IF NOT EXISTS toolsets (plugin TEXT PRIMARY KEY, ts REAL, tools TEXT);
"""


def _pct(values, p):
    if not values:
        return None
    s = sorted(values)
    return round(s[min(len(s) - 1, int(round(p * (len(s) - 1))))], 2)


def plugin_of_server(server, by_server):
    """The plugin a Claude Code MCP server name belongs to: `plugin_<marketplace>-infra_infra` (installed plugin),
    `claude_ai_infra` or `claude_ai_infra_2` (claude.ai connector), `agentix` (a server of its own); by_server maps
    a plugin's server name, lowercased, to the plugin. None when it is no plugin's (Google Calendar, Notion...)."""
    m = re.match(r"plugin_(.+?)_[^_]+$", server)
    if m:
        return m.group(1)
    name = re.sub(r"_\d+$", "", re.sub(r"^claude_ai_", "", server)).lower()
    return by_server.get(name)


def _result_text(content):
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "\n".join(str(b.get("text") or "") for b in content if isinstance(b, dict) and b.get("type") == "text")
    return ""


def _day_starts(n):
    """The local midnights of the last n days, oldest first."""
    t = time.localtime()
    today = time.mktime((t.tm_year, t.tm_mon, t.tm_mday, 0, 0, 0, 0, 0, -1))
    out = []
    for i in range(n - 1, -1, -1):
        d = time.localtime(today - i * 86400 + 7200)
        out.append(time.mktime((d.tm_year, d.tm_mon, d.tm_mday, 0, 0, 0, 0, 0, -1)))
    return out


def _when(stamp):
    try:
        return datetime.datetime.fromisoformat(str(stamp).replace("Z", "+00:00")).timestamp()
    except ValueError:
        return None


def slim(db):
    """Drop the arguments and returned text a database from before 2026-12-15 kept for every call (116 MB on the
    cloud machine), keeping the numbers, and cut the checks' text to what the page shows. Runs once: afterwards
    `calls` has no `preview` column."""
    if "preview" not in [r[1] for r in db.execute("PRAGMA table_info(calls)")]:
        return
    db.executescript("""
ALTER TABLE calls RENAME TO calls_old;
DROP INDEX IF EXISTS calls_plugin;
""" + SCHEMA + """
INSERT INTO calls SELECT conv, idx, ts, plugin, tool, secs, ok, tokens FROM calls_old;
DROP TABLE calls_old;
UPDATE checks SET text = substr(text, 1, %d) WHERE length(text) > %d;
""" % (CHECK_TEXT_MAX, CHECK_TEXT_MAX))
    db.commit()
    db.execute("VACUUM")


class PluginStats:
    def __init__(self, path, conv_dirs, with_db, msg, enabled=None, claude_dir=CLAUDE_PROJECTS,
                 codex_dir=CODEX_SESSIONS):
        """conv_dirs: agy data dirs whose conversations/*.db are scanned; with_db/msg: the runner's
        read-only db helper and protobuf reader; enabled: () -> {plugin: bool}; claude_dir: Claude Code's
        projects folder, whose transcripts (and their subagents') are scanned too; codex_dir: Codex's sessions
        folder (YYYY/MM/DD/rollout-*.jsonl)."""
        self.path, self.conv_dirs, self.with_db, self.Msg = path, conv_dirs, with_db, msg
        self.claude_dir, self.codex_dir = claude_dir, codex_dir
        self.enabled = enabled or (lambda: {})
        self.lock = threading.Lock()
        self.checking = set()
        self.ready = False

    def _db(self):
        if not self.ready:
            os.makedirs(os.path.dirname(self.path), exist_ok=True)
            with sqlite3.connect(self.path, timeout=10) as db:
                slim(db)
                db.executescript(SCHEMA)
            self.ready = True
        db = sqlite3.connect(self.path, timeout=10)
        db.row_factory = sqlite3.Row
        return db

    # -- the call log --

    def _call_row(self, conv, idx, status, payload):
        m = self.Msg(payload)
        call = m.msg(5, 4)
        if call.str(2) != "call_mcp_tool":
            return None
        try:
            a = json.loads(call.str(3) or "{}")
        except ValueError:
            return None
        server = str(a.get("ServerName") or "")
        plugin = server.split("_")[0] if "_" in server else server
        t0, t1 = m.msg(5, 6), m.msg(5, 8)
        start = t0.int(1) + t0.int(2) / 1e9
        end = t1.int(1) + t1.int(2) / 1e9
        text = re.sub(r"\A(Created At: .*\n)?(Completed At: .*\n)?", "", m.msg(140, 2).str(1))
        error = m.str(31, 2)
        size_text = text
        saved = re.search(r"saved to: file://(\S+)", text)
        if saved:
            try:
                with open(saved.group(1), encoding="utf-8", errors="replace") as f:
                    size_text = f.read(4 * 1024 * 1024)
                text = size_text
            except OSError:
                pass
        ok = status == 3 and not error and not ERROR_TEXT.match(text)
        return (conv, idx, start or end, plugin, str(a.get("ToolName") or ""),
                round(end - start, 2) if start and end >= start else None, int(ok), tokens_of(size_text))

    def scan(self):
        """Read new MCP tool calls from conversations changed in the last SCAN_DAYS days."""
        cutoff = time.time() - SCAN_DAYS * 86400
        with self._db() as db:
            seen = {r["path"]: (r["mtime"], r["next_idx"]) for r in db.execute("SELECT * FROM scanned")}
        for d in self.conv_dirs:
            for path in glob.glob(os.path.join(d, "conversations", "*.db")):
                try:
                    mtime = os.path.getmtime(path)
                except OSError:
                    continue
                if mtime < cutoff or seen.get(path, (None,))[0] == mtime:
                    continue
                start = seen.get(path, (0, 0))[1]
                try:
                    rows = self.with_db(path, lambda con: con.execute(
                        "SELECT idx, status, step_payload FROM steps WHERE step_type = 132 AND idx >= ? ORDER BY idx",
                        (start,)).fetchall())
                except sqlite3.Error:
                    continue
                conv = os.path.splitext(os.path.basename(path))[0]
                out, next_idx = [], None
                for idx, status, payload in rows:
                    if status not in (3, 6, 7):
                        next_idx = idx if next_idx is None else next_idx
                        continue
                    r = self._call_row(conv, idx, status, payload)
                    if r:
                        out.append(r)
                if next_idx is None:
                    next_idx = (rows[-1][0] + 1) if rows else start
                self._store(path, mtime, next_idx, out)

    def scan_claude(self):
        """Read new MCP tool calls from Claude Code transcripts changed in the last SCAN_DAYS days. A call is stored
        once its result is in; `scanned.next_idx` is the byte offset to read on from, never past a call still open.
        Before 2026-12-03 only agy conversations were counted, so the Tools page missed every Claude Code agent."""
        if not self.claude_dir or not os.path.isdir(self.claude_dir):
            return
        by_server = self._servers()
        paths = glob.glob(os.path.join(self.claude_dir, "*", "*.jsonl"))
        paths += glob.glob(os.path.join(self.claude_dir, "*", "*", "subagents", "*.jsonl"))
        for path, mtime, start in self._changed(paths):
            conv = os.path.splitext(os.path.basename(path))[0]
            open_calls, out = {}, []
            offset = start
            try:
                with open(path, "rb") as f:
                    f.seek(start)
                    for raw in f:
                        at = offset
                        if not raw.endswith(b"\n"):
                            break
                        offset += len(raw)
                        if b'"tool_use' not in raw:
                            continue
                        try:
                            m = json.loads(raw)
                        except ValueError:
                            continue
                        content = (m.get("message") or {}).get("content") if isinstance(m, dict) else None
                        if not isinstance(content, list):
                            continue
                        for i, b in enumerate(content):
                            if not isinstance(b, dict):
                                continue
                            if b.get("type") == "tool_use" and str(b.get("name") or "").startswith("mcp__"):
                                parts = b["name"].split("__", 2)
                                plugin = plugin_of_server(parts[1], by_server) if len(parts) == 3 else None
                                if plugin:
                                    open_calls[b.get("id")] = (at * 16 + min(i, 15), at, _when(m.get("timestamp")),
                                                               plugin, parts[2])
                            elif b.get("type") == "tool_result" and b.get("tool_use_id") in open_calls:
                                idx, _, t0, plugin, tool = open_calls.pop(b["tool_use_id"])
                                t1 = _when(m.get("timestamp"))
                                text = _result_text(b.get("content"))
                                size_text = text
                                # Claude Code keeps a result too large for the context in a file and says so; the call
                                # itself worked.
                                big = re.match(r"Error: result \([\d,]+ characters\) exceeds maximum allowed tokens", text)
                                saved = re.search(r"saved to:? (/\S+?)\.?(?:\s|$)", text)
                                if saved:
                                    try:
                                        with open(saved.group(1), encoding="utf-8", errors="replace") as g:
                                            size_text = g.read(4 * 1024 * 1024)
                                    except OSError:
                                        pass
                                ok = not b.get("is_error") and (bool(big) or not ERROR_TEXT.match(text))
                                out.append((conv, idx, t0 or t1 or mtime, plugin, tool,
                                            round(t1 - t0, 2) if t0 and t1 and t1 >= t0 else None, int(ok),
                                            tokens_of(size_text)))
            except OSError:
                continue
            # A call still waiting for its result is read again next time, from its own line.
            next_idx = min([c[1] for c in open_calls.values()] + [offset])
            self._store(path, mtime, next_idx, out)

    def scan_codex(self):
        """Read new MCP tool calls from Codex transcripts changed in the last SCAN_DAYS days. Codex writes each call
        once, finished, as one `item_completed` line holding an McpToolCall (server, tool, status, result, timing);
        `scanned.next_idx` is the byte offset to read on from. Before 2026-12-15 Codex calls were not counted."""
        if not self.codex_dir or not os.path.isdir(self.codex_dir):
            return
        by_server = self._servers()
        paths = glob.glob(os.path.join(self.codex_dir, "**", "*.jsonl"), recursive=True)
        for path, mtime, start in self._changed(paths):
            conv = os.path.splitext(os.path.basename(path))[0]
            out, offset = [], start
            try:
                with open(path, "rb") as f:
                    f.seek(start)
                    for raw in f:
                        if not raw.endswith(b"\n"):
                            break
                        at, offset = offset, offset + len(raw)
                        if b'"McpToolCall"' not in raw:
                            continue
                        try:
                            m = json.loads(raw)
                        except ValueError:
                            continue
                        p = m.get("payload") if isinstance(m, dict) else None
                        item = p.get("item") if isinstance(p, dict) and p.get("type") == "item_completed" else None
                        if not isinstance(item, dict) or item.get("type") != "McpToolCall":
                            continue
                        plugin = plugin_of_server(str(item.get("server") or ""), by_server)
                        if not plugin:
                            continue
                        result = item.get("result") if isinstance(item.get("result"), dict) else {}
                        text = _result_text(result.get("content"))
                        ok = (item.get("status") == "completed" and not result.get("isError") and not item.get("error")
                              and not ERROR_TEXT.match(text))
                        t0, t1 = p.get("started_at_ms"), p.get("completed_at_ms")
                        d = item.get("duration") if isinstance(item.get("duration"), dict) else None
                        secs = round(d.get("secs", 0) + d.get("nanos", 0) / 1e9, 2) if d else (
                            round((t1 - t0) / 1000, 2) if t0 and t1 and t1 >= t0 else None)
                        out.append((conv, at, (t0 or t1) / 1000 if (t0 or t1) else _when(m.get("timestamp")) or mtime,
                                    plugin, str(item.get("tool") or ""), secs, int(ok), tokens_of(text)))
            except OSError:
                continue
            self._store(path, mtime, offset, out)

    def _servers(self):
        """{a plugin's MCP server name, lowercased: the plugin}."""
        by_server = {}
        for p in inventory():
            if p["server"]:
                by_server.setdefault(str(p["server"]).lower(), p["name"])
        return by_server

    def _changed(self, paths):
        """(path, mtime, offset to read on from) of each file changed since it was last read, within SCAN_DAYS."""
        cutoff = time.time() - SCAN_DAYS * 86400
        with self._db() as db:
            seen = {r["path"]: (r["mtime"], r["next_idx"]) for r in db.execute("SELECT * FROM scanned")}
        for path in paths:
            try:
                mtime = os.path.getmtime(path)
            except OSError:
                continue
            if mtime < cutoff or seen.get(path, (None,))[0] == mtime:
                continue
            yield path, mtime, seen.get(path, (0, 0))[1]

    def _store(self, path, mtime, next_idx, rows):
        with self._db() as db:
            db.executemany("INSERT OR REPLACE INTO calls VALUES (?,?,?,?,?,?,?,?)", rows)
            db.execute("INSERT OR REPLACE INTO scanned VALUES (?,?,?)", (path, mtime, next_idx))

    # -- checks --

    def check(self, name):
        with self.lock:
            if name in self.checking:
                return None
            self.checking.add(name)
        try:
            r = probe(name)
        finally:
            with self.lock:
                self.checking.discard(name)
        if r is None:
            return None
        with self._db() as db:
            db.execute("INSERT INTO checks VALUES (?,?,?,?,?,?,?)",
                       (name, r["ts"], int(r["ok"]), r["secs"], r["tool"], r["text"], r["error"]))
            if r["tools"]:
                db.execute("INSERT OR REPLACE INTO toolsets VALUES (?,?,?)", (name, r["ts"], json.dumps(r["tools"])))
        return self.last_check(name)

    def due(self):
        now = time.time()
        with self._db() as db:
            last = {r[0]: r[1] for r in db.execute("SELECT plugin, MAX(ts) FROM checks GROUP BY plugin")}
        names = [p["name"] for p in inventory(self.enabled()) if mcp_of(p["name"])[1] and p["enabled"]]
        return [n for n in names if now - last.get(n, 0) >= (CANARIES.get(n) or (0, 0, 0, CHECK_EVERY))[3]]

    def last_check(self, name):
        with self._db() as db:
            r = db.execute("SELECT * FROM checks WHERE plugin = ? ORDER BY ts DESC LIMIT 1", (name,)).fetchone()
        return self._check_json(r) if r else None

    @staticmethod
    def _check_json(r):
        return {"ts": r["ts"], "ok": bool(r["ok"]), "secs": r["secs"], "tool": r["tool"], "text": r["text"],
                "error": r["error"]}

    def run(self):
        """The background loop: scan calls every minute, run due checks, prune old rows daily."""
        time.sleep(20)
        last_prune = 0
        while True:
            try:
                self.scan()
                self.scan_claude()
                self.scan_codex()
                for name in self.due():
                    self.check(name)
                if time.time() - last_prune > 86400:
                    cut = time.time() - KEEP_DAYS * 86400
                    with self._db() as db:
                        db.execute("DELETE FROM calls WHERE ts < ?", (cut,))
                        db.execute("DELETE FROM checks WHERE ts < ?", (cut,))
                    last_prune = time.time()
            except Exception as e:
                print("pluginstats:", type(e).__name__, e, flush=True)
            time.sleep(SCAN_EVERY)

    def start(self):
        threading.Thread(target=self.run, daemon=True).start()

    # -- what the app reads --

    def overview(self, only=None):
        """Every installed plugin with its last check, the day's check strip, 7-day call counts and the calls of
        each of the last 7 local days (`daily`, oldest first, today last); `only` limits it to one plugin. One
        database connection for all of it."""
        since = time.time() - 7 * 86400
        day = time.time() - 86400
        days = _day_starts(7)
        with self._db() as db:
            usage = {r["plugin"]: r for r in db.execute(
                "SELECT plugin, COUNT(*) n, SUM(1 - ok) fails FROM calls WHERE ts >= ? GROUP BY plugin", (since,))}
            daily = {}
            for r in db.execute("SELECT plugin, ts FROM calls WHERE ts >= ?", (days[0],)):
                d = daily.setdefault(r["plugin"], [0] * len(days))
                d[sum(1 for t in days if r["ts"] >= t) - 1] += 1
            counts = {r["plugin"]: len(json.loads(r["tools"] or "[]")) for r in db.execute("SELECT plugin, tools FROM toolsets")}
            strips = {}
            for r in db.execute("SELECT plugin, ts, ok FROM checks WHERE ts >= ? ORDER BY ts", (day,)):
                strips.setdefault(r["plugin"], []).append(bool(r["ok"]))
            last = {r["plugin"]: self._check_json(r) for r in db.execute(
                "SELECT c.* FROM checks c JOIN (SELECT plugin, MAX(ts) ts FROM checks GROUP BY plugin) m "
                "ON c.plugin = m.plugin AND c.ts = m.ts")}
        out = []
        for p in inventory(self.enabled()):
            if only and p["name"] != only:
                continue
            u = usage.get(p["name"])
            p.update(check=last.get(p["name"]) if p["server"] else None, recent=strips.get(p["name"], []),
                     calls=u["n"] if u else 0, fails=u["fails"] if u else 0, tools_count=counts.get(p["name"], 0),
                     daily=daily.get(p["name"], [0] * len(days)))
            out.append(p)
        return out

    def by_conversation(self, since):
        """{conversation id: {plugin: calls}} since a time, for Runtime > Usage's agents. A Claude subagent's calls
        count for the conversation that started it and a Codex rollout's for its thread id, as agentuse.py keys
        them."""
        with self._db() as db:
            parent = {}
            for r in db.execute("SELECT path FROM scanned"):
                parts = r["path"].split(os.sep)
                name = os.path.splitext(parts[-1])[0]
                if len(parts) > 2 and parts[-2] == "subagents":
                    parent[name] = parts[-3]
                elif name.startswith("rollout-"):
                    found = re.search(r"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$", name)
                    if found:
                        parent[name] = found.group(1)
            out = {}
            for r in db.execute("SELECT conv, plugin, COUNT(*) n FROM calls WHERE ts >= ? GROUP BY conv, plugin", (since,)):
                d = out.setdefault(parent.get(r["conv"], r["conv"]), {})
                d[r["plugin"]] = d.get(r["plugin"], 0) + r["n"]
        return out

    def row(self, name):
        got = self.overview(only=name)
        if not got:
            raise KeyError(name)
        return got[0]

    def detail(self, name, days=7):
        p = next((x for x in inventory(self.enabled()) if x["name"] == name), None)
        if p is None:
            raise KeyError(name)
        since = time.time() - days * 86400
        with self._db() as db:
            ts = db.execute("SELECT tools FROM toolsets WHERE plugin = ?", (name,)).fetchone()
            listed = json.loads(ts["tools"]) if ts else []
            rows = db.execute("SELECT tool, ts, secs, ok, tokens FROM calls WHERE plugin = ? AND ts >= ?",
                              (name, since)).fetchall()
            checks = db.execute("SELECT * FROM checks WHERE plugin = ? AND ts >= ? ORDER BY ts",
                                (name, time.time() - 86400)).fetchall()
            last_calls = {r[0]: r[1] for r in db.execute(
                "SELECT tool, MAX(ts) FROM calls WHERE plugin = ? GROUP BY tool", (name,))}
        by = {}
        for r in rows:
            by.setdefault(r["tool"], []).append(r)
        tools = []
        names = [t["name"] for t in listed] + sorted(set(by) - {t["name"] for t in listed})
        desc = {t["name"]: t["description"] for t in listed}
        for t in names:
            rs = by.get(t, [])
            secs = [r["secs"] for r in rs if r["secs"] is not None]
            toks = [r["tokens"] for r in rs if r["ok"]]
            tools.append({
                "name": t, "description": (desc.get(t) or "").split("\n")[0][:300],
                "calls": len(rs), "fails": sum(1 for r in rs if not r["ok"]),
                "p50": _pct(secs, 0.5), "p95": _pct(secs, 0.95),
                "tokens": int(sum(toks) / len(toks)) if toks else None, "max_tokens": max(toks) if toks else None,
                "last": last_calls.get(t), "offered": t in desc,
            })
        tools.sort(key=lambda x: (-x["calls"], x["name"]))
        p.update(check=self.last_check(name) if p["server"] else None, days=days, tools=tools,
                 checks=[self._check_json(r) for r in checks], calls=len(rows),
                 fails=sum(1 for r in rows if not r["ok"]))
        return p
