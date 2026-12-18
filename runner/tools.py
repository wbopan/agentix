"""How a tool step reads in one row: an icon, a short action and the one detail that tells you
what the step is about.

    [icon] Read chat  Team chat, last 40 messages
    [icon] Run on build-mac  xcrun altool --list-builds

`row()` returns {"icon", "act": [act, act], "detail"}. `act` is a verb phrase of two or three
words in the plain (imperative) form, the same while the step runs and once it has finished: the
row's shimmer and time say which (2026-11-30: no -ing / past tense). The pair keeps the shape
older app builds read. `detail` is
the key argument (a file, a query, a contact, a machine, a command, a date range), possibly empty.
MCP tools carry their plugin's own icon as "plugin:<plugin dir>" (the app ships those PNGs);
built-in tools carry a Material Symbol name.

Every built-in agy tool and every tool of every plugin in `plugins/*/tools-cache.json` has an
entry (test_tools.py checks the plugins). Anything else falls back to a verb found in its name.

Standard library only, Python 3.9 (the work Mac's system Python).
"""

import json
import os
import re

from phrases import VERBS, is_verb, base, clip, quote, cron_words, _span, _tag, _num

ACT_MAX = 40
# The app ellipsizes to the width it has; this only bounds the payload.
DETAIL_MAX = 200
MONTHS = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split()


# ---- helpers ----------------------------------------------------------------

def cap(t):
    return t[:1].upper() + t[1:]


def A(verb, rest=""):
    """("read", "chat") → ("Read chat", "Read chat"): the plain form, twice (see the module doc)."""
    t = cap(" ".join(x for x in (verb, rest) if x))
    return t, t


def same(t):
    return t, t


def J(*parts):
    """The non-empty parts, joined with commas."""
    return ", ".join(str(p) for p in parts if p not in (None, "", [], {}))


def q(v, n=40):
    return quote(v, n) if v not in (None, "") else ""


def s(v, n=40):
    """A short scalar as text ("" for nothing, lists joined)."""
    if v in (None, "", [], {}):
        return ""
    if isinstance(v, (list, tuple)):
        v = ", ".join(str(x) for x in v if x not in (None, ""))
    return clip(str(v), n)


def day(v):
    """"2026-11-25" or an ISO time → "Nov 25"; words like "today" stay as written."""
    t = str(v or "").strip()
    m = re.match(r"(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}))?", t)
    if not m:
        return t
    out = "%s %d" % (MONTHS[int(m.group(2)) - 1], int(m.group(3)))
    if m.group(4) and (m.group(4), m.group(5)) not in (("00", "00"), ("23", "59")):
        out += " %s:%s" % (m.group(4), m.group(5))
    return out


def span(start, end=None):
    a, b = day(start), day(end)
    if a and b:
        return a if a == b else "%s – %s" % (a, b)
    if a:
        # A relative start ("7d", "2h") is a window back from now.
        return ("last " + a) if re.fullmatch(r"\d+[mhdw]", a) else "from " + a
    if b:
        return "until " + b
    return ""


def last(n, what):
    n = _num(n)
    return ("last %d %s" % (n, what)) if n else ""


def count(v, what):
    n = len(v) if isinstance(v, (list, tuple)) else _num(v)
    if not n:
        return ""
    return "%d %s%s" % (n, what, "" if n == 1 else "s")


def host(url):
    u = re.sub(r"^[a-z]+://", "", str(url or ""))
    u = u.split("?")[0].split("#")[0].rstrip("/")
    return u if len(u) <= 48 else u.split("/")[0]


def fname(path):
    return os.path.basename(str(path or "").rstrip("/"))


def cmd(text, n=60):
    """A command line on one row."""
    return clip(" ".join(str(text or "").split()), n)


def at(node):
    return (" on " + str(node)) if node else ""


AGENT_ID = re.compile(r"^[A-Za-z0-9](?:[A-Za-z0-9_-]*[A-Za-z0-9])?$")


def member(name):
    name = str(name or "").strip()
    if not name:
        return ""
    raw = name[1:] if name.startswith("@") else name
    return ("@" + raw) if AGENT_ID.fullmatch(raw) else name


# ---- MCP tools ---------------------------------------------------------------
# Rows for plugin tools are registered by an extension module (personal.py for the owner's plugins): `MCP` maps a tool to
# f(args) → ((doing, done), detail); `FROM_OUTPUT` names what the arguments only number, from the result; `ARGS_FROM_OUTPUT`
# rewrites the arguments from the result before the row is made (a WeChat id becomes the chat's name); `PLUGINS` are
# the plugin directories whose icons the app ships. A tool in none of them falls back to `guess`.

MCP = {}
FROM_OUTPUT = {}
ARGS_FROM_OUTPUT = {}
PLUGINS = ()


def _bare_id(v):
    """Numbers and hashes (a doc id, a chat gid, an exec id) say nothing on a row."""
    return bool(re.fullmatch(r"[0-9a-fx]{8,}|\d{6,}", str(v or "").strip()))


def plugin_of(server):
    """ServerName "acme-search_search" → "search" (the plugin directory); "" when not ours."""
    srv = str(server or "")
    key = srv.rsplit("_", 1)[-1].lower()  # Claude Code's "plugin_acme-search_search" too
    return key if key in PLUGINS else ""


def guess(tool, server=""):
    """A tool not in any table: the verb in its name first ("things_find_tasks" → "Found tasks")."""
    words = [w for w in str(tool).lower().split("_") if w]
    prefix = str(server or "").lower().split("_")[-1].split("-")[-1]
    if len(words) > 1 and words[0] in (prefix, "mcp"):
        words = words[1:]
    if words and words[-1] == "status":
        return A("check", " ".join(words[:-1]) or "status")
    for i, w in enumerate(words):
        if w in VERBS or w == "exec":
            rest = " ".join(words[:i] + words[i + 1:])
            if w == "get":
                return A("fetch", rest)
            return A("run" if w == "exec" else w, rest)
    return A("call", str(tool))


def _first_scalar(a):
    if not isinstance(a, dict):
        return ""
    for k in ("query", "q", "keyword", "name", "title", "path", "url", "id"):
        v = a.get(k)
        if isinstance(v, (str, int)) and str(v).strip() and not (k == "id" and _bare_id(v)):
            return q(v) if k in ("query", "q", "keyword", "title") else s(v, 40)
    return ""


# Agentix MCP tool formatting (scoped to the `agentix` server so generic names never collide).
_AGENTIX_MCP = {
    "post": lambda a: (
        A("post", "to #" + s(a.get("channel"), 24)) if a.get("channel") else A("post", "to board"),
        q(a.get("title"), 50),
    ),
    "read": lambda a: (A("read", "board"), s(a.get("channel"), 30)),
    "spawn": lambda a: (
        A("spawn", "agent"),
        J(s(a.get("name") or a.get("id"), 24), q(a.get("brief_title") or a.get("title"), 40)),
    ),
    "agents": lambda a: (A("list", "agents"), s(a.get("channel"), 24)),
    "subscribe": lambda a: (
        A("subscribe", "to #" + s(a.get("channel"), 24)) if a.get("channel") else A("subscribe"),
        "",
    ),
    "update": lambda a: (A("update", "agent"), s(a.get("agent"), 24)),
    "settings": lambda a: (A("check", "settings"), s(a.get("key"), 30)),
    "configs": lambda a: (A("check", "configs"), s(a.get("name"), 24)),
    "read_conversation": lambda a: (A("read", "conversation"), s(a.get("agent"), 24)),
}


def mcp_row(server, tool, args, out=""):
    a = args if isinstance(args, dict) else {}
    tool = str(tool)
    srv = str(server or "").lower()
    if srv == "agentix" or srv.endswith(("_agentix", "-agentix")):
        fa = _AGENTIX_MCP.get(tool)
        if fa:
            try:
                act, detail = fa(a)
                return "extension", act, detail
            except Exception:
                pass
    plugin = plugin_of(server)
    icon = ("plugin:" + plugin) if plugin else "extension"
    rewrite = ARGS_FROM_OUTPUT.get(tool)
    if rewrite and out:
        a = rewrite(a, str(out)) or a
    f = MCP.get(tool)
    if f:
        try:
            act, detail = f(a)
            more = FROM_OUTPUT.get(tool)
            if more and not detail and out:
                detail = more(str(out))
            return icon, act, detail
        except Exception:
            pass
    detail = _first_scalar(a)
    if _bare_id(detail):
        detail = ""
    if not plugin and server:
        detail = J(detail, "on " + str(server).split("_")[-1])
    return icon, guess(tool, server), detail


# ---- built-in agy tools -----------------------------------------------------

def _summary_act(summary, verb="run", obj="a command"):
    """A model-written summary ("check skills and CLI tools"): its first word is the action, the rest
    the detail, as written ("Check" + "skills and CLI tools")."""
    t = " ".join(str(summary or "").split())
    if not t:
        return A(verb, obj), ""
    head, _, rest = t.partition(" ")
    plain = base(head)
    if not plain:
        return A(verb), t
    return same(cap(plain)), rest


def _read(a, summary):
    path = str(a.get("Path") or "")
    if re.search(r"\.system_generated/steps/\d+/output\.txt$", path):
        return A("read", "saved output"), ""
    if re.search(r"\.system_generated/logs/transcript", path):
        return A("read", "subagent transcript"), ""
    m = re.search(r"/antigravity-cli/mcp/[^/]*?([a-z]+)/([\w-]+)\.json$", path)
    if m:
        return A("read", "tool docs"), "%s/%s" % (m.group(1), m.group(2))
    name = fname(path) if path else (summary or "a file")
    start, end = _num(a.get("StartLine")), _num(a.get("EndLine"))
    if start and end and start <= 1:
        return A("read"), "%s, first %d lines" % (name, end)
    if start and end:
        return A("read"), "%s, lines %d–%d" % (name, start, end)
    if start and start > 1:
        return A("read"), "%s, from line %d" % (name, start)
    return A("read"), name


def builtin_row(tool, verb, summary, a, post, out=""):
    """(icon, act, detail) for agy's own tools; None when `tool` is not one."""
    t = " ".join(str(summary or "").split())
    out = str(out or "")
    if tool == "run_command":
        act, detail = _summary_act(t or a.get("toolSummary"))
        return "terminal", act, detail
    if tool == "read_file":
        act, detail = _read(a, t)
        return "description", act, detail
    if tool == "edit_file":
        return "edit", A("edit"), fname(a.get("Path")) or t
    if tool == "write_file":
        f = fname(a.get("Path")) or t
        if a.get("Append"):
            return "edit", A("append to"), f
        if verb == "Edited" or a.get("Overwrite"):
            return "edit", A("rewrite"), f
        return "note_add", A("create"), f
    if tool == "search_web":
        where = a.get("domain")
        return "travel_explore", A("search", where or "the web"), q(a.get("query") or a.get("Query") or t)
    if tool == "search_marketplace":
        return "storefront", A("search", "the marketplace"), J(*[q(x, 30) for x in (a.get("queries") or []) if x][:3])
    if tool == "read_url":
        return "globe", A("read"), host(a.get("Url") or a.get("url") or t)
    if tool == "execute_url":
        return "globe", A("open"), host(a.get("Url") or a.get("url") or t)
    if tool == "webview_browser":
        act, detail = _summary_act(a.get("intention") or "", "use", "the browser")
        return "web", act, detail
    if tool == "read_board":
        return "forum", A("read", "the board"), "no new posts" if re.search(r"No posts after #", out) else ""
    if tool == "post_message":
        body = str(post or a.get("text") or a.get("message") or a.get("body") or "")
        to = re.match(r"\s*(@[\w.#-]+)", body)
        where = to.group(1) if to else "the board"
        text = re.sub(r"^\s*(?:@[\w.#-]+[ \t]*)+", "", body)
        return "send", A("post to", where), clip(" ".join(str(a.get("title") or "").split()) or text, DETAIL_MAX)
    if tool == "user_message":
        return "chat", A("message", "user"), clip(str(a.get("text") or ""), DETAIL_MAX)
    if tool == "update_message":
        return "edit", A("update", "message"), s(a.get("message_id") or "", 40)
    if tool == "no_reply_needed":
        return "notifications_off", A("stay silent"), clip(str(a.get("note") or a.get("reason") or ""), DETAIL_MAX)
    if tool == "send_message":
        inner = re.search(r"\(([^)]+)\)\s*$", t)  # "Swarm Worker (hard-env-15)": the name is in the brackets
        who = member(inner.group(1)) if inner else (t or "an agent")
        if who == "Parent Agent":
            who = "the parent agent"
        return "send", A("message", who), clip(str(a.get("Message") or a.get("message") or a.get("text") or ""), DETAIL_MAX)
    if tool == "swarm":
        acts = ("add", "kill", "status", "title", "model")
        action = a.get("action") or (t if t in acts else "")
        who = member(a.get("name") or ("" if t in acts else re.sub(r"^worker\s+", "", t)))
        if action == "add":
            return "person_add", A("start"), J(who, q(a.get("title"))) if a.get("title") else who
        if action == "kill":
            return "person_remove", A("stop"), who
        if action == "status":
            return "hive", A("check", "the swarm"), ""
        if action == "title":
            return "hive", A("rename", "the swarm"), q(a.get("title"))
        if action == "model":
            model = re.sub(r"\s*\([\w.-]+\)$", "", t.split(" to ", 1)[-1]) if " to " in t else s(a.get("model"))
            return "hive", A("switch", who), ("to " + model) if model else ""
        return "hive", A("update", "the swarm"), who
    if tool == "read_conversation":
        return "forum", A("read", "conversation"), member(a.get("agent"))
    if tool == "invoke_subagent":
        return "robot_2", A("run", "subagent"), q(a.get("Role") or a.get("TypeName"))
    if tool == "manage_subagents":
        action = str(a.get("Action") or "").lower()
        if action == "kill" or str(verb).lower().startswith("kill"):
            roles = re.search(r"Killed roles?: (.+)", out)
            names = [re.sub(r"^.*\(([^)]+)\)$", r"\1", x.strip()) for x in roles.group(1).split(",")] if roles else []
            ids = a.get("ConversationIds") if isinstance(a.get("ConversationIds"), list) else []
            return "robot_2", A("stop", "subagent" if len(names or ids) <= 1 else "subagents"), J(*names) or count(ids, "subagent")
        n = re.match(r"You have (\d+) active", out) or re.match(r"(\d+) subagents?", t)
        return "robot_2", A("list", "subagents"), ("%s active" % n.group(1)) if n else ""
    if tool == "manage_task":
        action = str(a.get("Action") or "").lower()
        if action == "list":
            n = _num(t.split(" ")[0]) if t else None
            if n == 0:
                return "task_alt", A("list", "background tasks"), "none"
            return "task_alt", A("list", "background tasks"), ("%d running" % n) if n else ""
        if action == "kill":
            return "task_alt", A("stop", "background task"), q(t)
        return "task_alt", A("check", "background task"), q(t)
    if tool == "schedule":
        tag = _tag(a.get("Prompt"))
        if a.get("CronExpression"):
            return "alarm", A("schedule", "a repeat"), J(q(tag), cron_words(a["CronExpression"]))
        return "alarm", A("wake up in"), J(_span(a.get("DurationSeconds")), q(tag))
    if tool == "update_steps":
        steps = [x for x in (a.get("steps") or []) if isinstance(x, dict)] if isinstance(a.get("steps"), list) else []
        done = sum(1 for x in steps if x.get("status") == "done")
        now_ = next((str(x.get("title") or "") for x in steps if x.get("status") == "in_progress"), "")
        detail = J("%d of %d done" % (done, len(steps)) if steps else "", q(now_, 60) if now_ else "")
        return "checklist", A("update", "steps"), detail
    if tool == "enter_plan_mode":
        return "map", A("switch", "to planning"), ""
    if tool == "exit_plan_mode":
        return "map", A("propose", "a plan"), ""
    if tool == "ask_question":
        qs = a.get("questions") if isinstance(a.get("questions"), list) else []
        first = qs[0].get("question") if qs and isinstance(qs[0], dict) else a.get("question")
        return "help", A("ask"), q(first, 60)
    if tool == "list_resources":
        return "extension", A("list", "resources"), str(a.get("ServerName") or "").split("_")[-1]
    if tool == "list_plugin_accounts":
        return "extension", A("list", "plugin accounts"), ""
    return None


# ---- Claude Code's own tools -------------------------------------------------

def _claude_read(a):
    name = fname(a.get("file_path")) or "a file"
    off, lim = _num(a.get("offset")), _num(a.get("limit"))
    if off and lim:
        return A("read"), "%s, lines %d–%d" % (name, off, off + lim - 1)
    if lim:
        return A("read"), "%s, first %d lines" % (name, lim)
    return A("read"), name


def claude_row(tool, a):
    """(icon, act, detail) for Claude Code's built-in tools; None when `tool` is not one."""
    if tool == "Bash":
        desc = " ".join(str(a.get("description") or "").split())
        if desc:
            act, detail = _summary_act(desc)
            return "terminal", act, detail or cmd(a.get("command"))
        return "terminal", A("run", "a command"), cmd(a.get("command"))
    if tool == "BashOutput":
        return "terminal", A("check", "a background command"), ""
    if tool in ("KillShell", "KillBash"):
        return "terminal", A("stop", "a background command"), ""
    if tool == "Read":
        act, detail = _claude_read(a)
        return "description", act, detail
    if tool in ("Edit", "MultiEdit", "NotebookEdit"):
        return "edit", A("edit"), fname(a.get("file_path") or a.get("notebook_path"))
    if tool == "Write":
        return "note_add", A("write"), fname(a.get("file_path"))
    if tool == "Grep":
        return "search", A("search", "code"), J(q(a.get("pattern")), fname(a.get("path")))
    if tool == "Glob":
        return "search", A("find", "files"), J(q(a.get("pattern")), fname(a.get("path")))
    if tool == "WebSearch":
        return "travel_explore", A("search", "the web"), q(a.get("query"))
    if tool == "WebFetch":
        return "globe", A("read"), host(a.get("url"))
    if tool in ("Agent", "Task"):
        return "robot_2", A("run", "subagent"), q(a.get("description") or a.get("subagent_type"))
    if tool == "Skill":
        return "extension", A("use", "a skill"), s(a.get("skill") or a.get("command"), 40)
    if tool == "ToolSearch":
        query = str(a.get("query") or "")
        if query.startswith("select:"):
            names = [x.split("__")[-1] for x in query[7:].split(",") if x.strip()]
            servers = {x.split("__")[1].split("_")[-1] for x in query[7:].split(",") if x.count("__") >= 2}
            prefix = (servers.pop() + ": ") if len(servers) == 1 else ""
            return "extension", A("load", "tools"), prefix + ", ".join(names[:4])
        return "extension", A("search", "tools"), q(query)
    if tool == "TaskStop":
        return "task_alt", A("stop", "background task"), ""
    if tool == "TaskOutput":
        return "task_alt", A("check", "background task"), ""
    if tool in ("ExitPlanMode", "EnterPlanMode"):
        return "map", A("propose", "a plan") if tool == "ExitPlanMode" else A("switch", "to planning"), ""
    if tool in ("ScheduleWakeup", "CronCreate"):
        return "alarm", A("schedule", "a wakeup"), ""
    if tool == "Monitor":
        return "hourglass_empty", A("watch", "a command"), ""
    return None


_JS_IDENT_RE = re.compile(r"[A-Za-z_$][A-Za-z0-9_$]*")
_JS_NUM_RE = re.compile(r"-?\d+(?:\.\d+)?")
_JS_ALL_TOOLS_QUERY_RE = re.compile(
    r"""ALL_TOOLS\b[^\n;]{0,160}?(?:includes|startsWith|===|==)\s*\(?\s*["'`]([^"'`]{1,48})["'`]|ALL_TOOLS\b[^\n;]{0,160}?/([^/\n]{1,48})/[a-z]*\.test""",
    re.S,
)
_JS_STR_VALUE_CAP = 512


def _unquote_js_lit(lit):
    if not lit or len(lit) < 2:
        return ""
    if lit[0] == '"':
        try:
            return str(json.loads(lit))
        except ValueError:
            return lit[1:-1]
    return lit[1:-1]


def _js_skip_ws_and_comments(raw, i):
    n = len(raw)
    while i < n:
        ch = raw[i]
        if ch in " \t\r\n":
            i += 1
        elif ch == "/" and i + 1 < n and raw[i + 1] == "/":
            nl = raw.find("\n", i + 2)
            i = n if nl < 0 else nl + 1
        elif ch == "/" and i + 1 < n and raw[i + 1] == "*":
            end = raw.find("*/", i + 2)
            i = n if end < 0 else end + 2
        else:
            break
    return i


def _js_read_string(raw, i, max_chars=_JS_STR_VALUE_CAP):
    """Consume a JS string literal starting at `raw[i]` (`"`, `'`, or `` ` ``) of arbitrary length,
    returning `(unquoted_value_capped, next_index)`. Never truncates the scan before the closing quote."""
    quote = raw[i]
    n = len(raw)
    j = i + 1
    esc = False
    while j < n:
        ch = raw[j]
        if esc:
            esc = False
        elif ch == "\\":
            esc = True
        elif ch == quote:
            lit = raw[i : j + 1]
            if len(lit) > max_chars + 2:
                # Decode prefix safely for double-quoted JSON escapes if needed, else slice raw interior.
                body = lit[1 : max_chars + 1]
                if quote == '"':
                    body = body.replace('\\"', '"').replace("\\n", "\n").replace("\\t", "\t").replace("\\\\", "\\")
                return body, j + 1
            return _unquote_js_lit(lit), j + 1
        j += 1
    return raw[i + 1 : min(n, i + 1 + max_chars)], n


def _js_skip_balanced(raw, i, open_ch, close_ch):
    """Skip a balanced `{...}` or `[...]` expression starting at `raw[i]`, respecting strings and comments."""
    n = len(raw)
    depth = 0
    while i < n:
        i = _js_skip_ws_and_comments(raw, i)
        if i >= n:
            return n
        ch = raw[i]
        if ch in ('"', "'", "`"):
            _, i = _js_read_string(raw, i, max_chars=0)
        elif ch == open_ch:
            depth += 1
            i += 1
        elif ch == close_ch:
            depth -= 1
            i += 1
            if depth <= 0:
                return i
        else:
            i += 1
    return n


def _parse_js_object_top(raw, start_pos):
    """Parse top-level scalar fields (plus `groups[0].title` for Agentix progress) from a JS object literal
    starting after `(` without failing on long string values (>4KB) or regex bleeding into string contents."""
    n = len(raw)
    i = _js_skip_ws_and_comments(raw, start_pos)
    if i >= n or raw[i] != "{":
        return {}
    i += 1
    parsed = {}
    while i < n:
        i = _js_skip_ws_and_comments(raw, i)
        if i >= n or raw[i] == "}":
            break
        if raw[i] == ",":
            i += 1
            continue
        if raw[i] in ('"', "'", "`"):
            key, i = _js_read_string(raw, i, max_chars=128)
        else:
            km = _JS_IDENT_RE.match(raw, i)
            if not km:
                i += 1
                continue
            key, i = km.group(0), km.end()
        i = _js_skip_ws_and_comments(raw, i)
        if i >= n or raw[i] != ":":
            # Shorthand property or unexpected token: advance to next comma or closing brace.
            while i < n and raw[i] not in (",", "}"):
                if raw[i] in ('"', "'", "`"):
                    _, i = _js_read_string(raw, i, max_chars=0)
                else:
                    i += 1
            continue
        i = _js_skip_ws_and_comments(raw, i + 1)
        if i >= n:
            break
        ch = raw[i]
        if ch in ('"', "'", "`"):
            val, i = _js_read_string(raw, i)
            if key not in parsed:
                parsed[key] = val
        elif ch == "{":
            end_i = _js_skip_balanced(raw, i, "{", "}")
            i = end_i
        elif ch == "[":
            i = _js_skip_balanced(raw, i, "[", "]")
        else:
            vm = _JS_IDENT_RE.match(raw, i)
            nm = _JS_NUM_RE.match(raw, i) if not vm else None
            if vm:
                tok = vm.group(0)
                if tok in ("true", "false") and key not in parsed:
                    parsed[key] = tok == "true"
                i = vm.end()
            elif nm:
                tok = nm.group(0)
                if key not in parsed:
                    try:
                        parsed[key] = int(tok) if "." not in tok else float(tok)
                    except ValueError:
                        pass
                i = nm.end()
            # Consume any remainder of a compound expression up to the top-level comma or `}`.
            while i < n:
                i = _js_skip_ws_and_comments(raw, i)
                if i >= n or raw[i] in (",", "}"):
                    break
                c2 = raw[i]
                if c2 in ('"', "'", "`"):
                    _, i = _js_read_string(raw, i, max_chars=0)
                elif c2 == "{":
                    i = _js_skip_balanced(raw, i, "{", "}")
                elif c2 == "[":
                    i = _js_skip_balanced(raw, i, "[", "]")
                elif c2 == "(":
                    i = _js_skip_balanced(raw, i, "(", ")")
                else:
                    i += 1
    return parsed


def _scan_codex_exec_js(raw):
    """Lexically scan a Codex JS-mode `exec` script outside strings and comments, returning
    `(tool_calls, has_all_tools)` where `tool_calls` is a list of `(tool_name, open_paren_end)`."""
    n = len(raw)
    i = 0
    calls = []
    has_all_tools = False
    while i < n:
        ch = raw[i]
        if ch in ('"', "'", "`"):
            _, i = _js_read_string(raw, i, max_chars=0)
            continue
        if ch == "/" and i + 1 < n and raw[i + 1] == "/":
            nl = raw.find("\n", i + 2)
            i = n if nl < 0 else nl + 1
            continue
        if ch == "/" and i + 1 < n and raw[i + 1] == "*":
            end = raw.find("*/", i + 2)
            i = n if end < 0 else end + 2
            continue
        if ch.isalpha() or ch in ("_", "$"):
            m = _JS_IDENT_RE.match(raw, i)
            if not m:
                i += 1
                continue
            ident = m.group(0)
            i = m.end()
            if ident == "ALL_TOOLS":
                has_all_tools = True
                continue
            if ident == "tools":
                j = _js_skip_ws_and_comments(raw, i)
                if j < n and raw[j] == ".":
                    j = _js_skip_ws_and_comments(raw, j + 1)
                    tm = _JS_IDENT_RE.match(raw, j)
                    if tm:
                        tname = tm.group(0)
                        k = _js_skip_ws_and_comments(raw, tm.end())
                        if k < n and raw[k] == "(":
                            calls.append((tname, k + 1))
                            i = k + 1
                            continue
            continue
        i += 1
    return calls, has_all_tools


def _extract_codex_exec_mcp(raw):
    """Find real (non-string, non-comment) `tools.mcp__<server>__<tool>(...)` calls in a Codex JS-mode `exec` snippet."""
    tool_calls, _ = _scan_codex_exec_js(raw)
    out = []
    for tname, arg_pos in tool_calls:
        if tname.startswith("mcp__") and tname.count("__") >= 2:
            _, server, tool_name = tname.split("__", 2)
            out.append((server, tool_name, _parse_js_object_top(raw, arg_pos)))
    return out


def _js_literal(raw, i):
    """The JS object or array literal at `raw[i]` as a Python value (unquoted keys, any quotes, trailing
    commas), or None when it holds anything else (a variable, a call, a template with `${}`)."""
    n = len(raw)
    out = []
    depth = 0
    while i < n:
        i = _js_skip_ws_and_comments(raw, i)
        if i >= n:
            return None
        ch = raw[i]
        if ch in "{[":
            depth += 1
            out.append(ch)
            i += 1
        elif ch in "}]":
            if out and out[-1] == ",":
                out.pop()
            depth -= 1
            out.append(ch)
            i += 1
            if depth == 0:
                break
        elif ch in ",:":
            out.append(ch)
            i += 1
        elif ch in "\"'`":
            if ch == "`" and "${" in raw[i:raw.find("`", i + 1)]:
                return None
            s, i = _js_read_string(raw, i, max_chars=1 << 20)
            out.append(json.dumps(s, ensure_ascii=False))
        else:
            m = _JS_IDENT_RE.match(raw, i) or re.compile(r"-?\d+(?:\.\d+)?").match(raw, i)
            if not m or depth == 0:
                return None
            tok, i = m.group(0), m.end()
            if _js_skip_ws_and_comments(raw, i) < n and raw[_js_skip_ws_and_comments(raw, i)] == ":":
                out.append(json.dumps(tok))
            elif tok in ("true", "false", "null") or tok[0] in "-0123456789":
                out.append(tok)
            else:
                return None
    try:
        return json.loads("".join(out))
    except ValueError:
        return None


def extract_codex_plan(a):
    """The arguments of the last `tools.update_plan({...})` in a Codex JS-mode `exec` snippet, or None."""
    raw = str(a.get("input") or a.get("code") or a.get("script") or "")
    if "update_plan" not in raw:
        return None
    found = None
    for tname, arg_pos in _scan_codex_exec_js(raw)[0]:
        if tname == "update_plan":
            obj = _js_literal(raw, _js_skip_ws_and_comments(raw, arg_pos))
            if isinstance(obj, dict) and isinstance(obj.get("plan"), list):
                found = obj
    return found


_CODEX_MSG_PRIORITY = {"send_message": 3, "no_reply_needed": 2, "update_message": 1}


def extract_codex_messaging(a):
    """Extract an Agentix explicit messaging call (`send_message`, `no_reply_needed`, `update_message`)
    from a Codex JS-mode `exec` snippet (including Promise.all parallel batches), or None."""
    raw = str(a.get("input") or a.get("code") or a.get("script") or "")
    if not raw or ("send_message" not in raw and "no_reply_needed" not in raw and "update_message" not in raw):
        return None
    best = None
    best_prio = 0
    for tname, arg_pos in _scan_codex_exec_js(raw)[0]:
        if not (tname.startswith("mcp__") and tname.count("__") >= 2):
            continue
        _, server, mtool = tname.split("__", 2)
        if "agentix" not in server or mtool not in _CODEX_MSG_PRIORITY:
            continue
        obj = _js_literal(raw, _js_skip_ws_and_comments(raw, arg_pos))
        if not isinstance(obj, dict):
            obj = _parse_js_object_top(raw, arg_pos)
        if not isinstance(obj, dict):
            obj = {}
        prio = _CODEX_MSG_PRIORITY[mtool]
        if prio >= best_prio:
            best = (mtool, obj)
            best_prio = prio
    return best


def extract_codex_exec(a):
    """Extract the inner shell command from Codex GPT-6 JS-mode `exec` tool input, or fall back to
    `cmd`/`command` JSON keys or the first meaningful JS line."""
    c = a.get("cmd") or a.get("command")
    if isinstance(c, list):
        c = " ".join(str(x) for x in c)
    if isinstance(c, str) and c.strip():
        return c.strip(), "exec"
    raw = str(a.get("input") or a.get("code") or a.get("script") or "").strip()
    if not raw:
        return "", "exec"
    tool_calls, has_all_tools = _scan_codex_exec_js(raw)
    for tname, arg_pos in tool_calls:
        if tname == "exec_command":
            obj = _parse_js_object_top(raw, arg_pos)
            cmd_val = obj.get("cmd") or obj.get("command")
            if isinstance(cmd_val, str) and cmd_val.strip():
                return cmd_val.strip(), "exec"
    for tname, arg_pos in tool_calls:
        if tname == "apply_patch":
            files = re.findall(r"\*\*\* (?:Update|Add|Delete) File: ([^\n\\\"'`]+)", raw[arg_pos:])
            return ", ".join(fname(p.strip()) for p in files[:3]), "patch"
    for tname, _ in tool_calls:
        if tname == "write_stdin":
            return "", "stdin"
    mcp_calls = []
    for tname, arg_pos in tool_calls:
        if tname.startswith("mcp__") and tname.count("__") >= 2:
            _, srv, mtool = tname.split("__", 2)
            mcp_calls.append((srv, mtool))
    if mcp_calls:
        return "%s.%s" % mcp_calls[0], "mcp"
    if has_all_tools:
        qm = _JS_ALL_TOOLS_QUERY_RE.search(raw)
        kw = (qm.group(1) or qm.group(2) or "").strip() if qm else ""
        return kw, "tool_search"
    first = next((ln.strip() for ln in raw.splitlines() if ln.strip() and not ln.strip().startswith("//")), raw)
    return first, "exec"


def codex_row(tool, a, out=""):
    """(icon, act, detail) for Codex CLI built-in tools; None when `tool` is not one."""
    base = tool.split(".", 1)[1] if tool.startswith(("collaboration.", "clock.")) else tool
    if base in ("exec", "exec_command", "shell_command", "shell", "container_exec"):
        extracted, kind = extract_codex_exec(a)
        if kind == "patch":
            return "edit", A("edit"), extracted
        if kind == "stdin":
            return "terminal", A("send", "input"), ""
        if kind == "mcp":
            raw = str(a.get("input") or a.get("code") or a.get("script") or "")
            calls = _extract_codex_exec_mcp(raw)
            if calls:
                chosen = calls[0]
                icon, act, detail = mcp_row(chosen[0], chosen[1], chosen[2], out)
                if len(calls) > 1:
                    suffix = "+%d" % (len(calls) - 1)
                    detail = J(detail, suffix)
                return icon, act, detail
        if kind == "tool_search":
            return "extension", A("search", "tools"), q(extracted) if extracted else ""
        return "terminal", A("run", "a command"), cmd(extracted)
    if base in ("write_stdin", "wait"):
        chars = a.get("chars")
        if base == "wait":
            return "hourglass_empty", A("wait", "for command"), q(a.get("session_id") or a.get("id") or "")
        return ("terminal", A("send", "input"), q(chars, 40)) if chars else ("terminal", A("check", "command output"), "")
    if base == "sleep":
        secs = a.get("seconds") or a.get("duration") or a.get("ms")
        return "timer", A("wait"), ("%ss" % secs) if secs else ""
    if base == "apply_patch":
        patch = str(a.get("patch") or a.get("input") or "")
        files = re.findall(r"^\*\*\* (?:Update|Add|Delete) File: (.+)$", patch, re.M)
        detail = ", ".join(fname(p.strip()) for p in files[:3])
        return "edit", A("edit"), detail
    if base == "update_plan":
        steps = [x for x in (a.get("plan") or []) if isinstance(x, dict)] if isinstance(a.get("plan"), list) else []
        done = sum(1 for x in steps if x.get("status") == "completed")
        now_ = next((str(x.get("step") or "") for x in steps if x.get("status") == "in_progress"), "")
        detail = J("%d of %d done" % (done, len(steps)) if steps else "", q(now_, 60) if now_ else "")
        return "checklist", A("update", "steps"), detail
    if base in ("request_user_input", "request_user_input_async"):
        qs = a.get("questions") if isinstance(a.get("questions"), list) else []
        first = qs[0].get("question") if qs and isinstance(qs[0], dict) else a.get("question")
        return "help", A("ask"), q(first, 60)
    if base == "send_message_to_user_async":
        return "chat_bubble", A("update", "status"), q(a.get("message"), 80)
    if base in ("web_search", "web_search_call"):
        return "travel_explore", A("search", "the web"), q(a.get("query") or a.get("q"))
    if base == "view_image":
        return "image", A("view", "an image"), fname(a.get("path"))
    if base in ("spawn_agent", "spawnAgent", "agent"):
        task = str(a.get("task_name") or "").strip().rsplit("/", 1)[-1]
        msg = str(a.get("message") or a.get("prompt") or "").strip()
        if msg.startswith("gAAAAA"):
            msg = ""
        label = task or a.get("role") or a.get("description") or msg
        return "robot_2", A("run", "subagent"), q(label)
    if base in ("wait_agent", "list_agents"):
        return "robot_2", A("check", "subagents") if base == "list_agents" else A("wait", "for subagent"), ""
    if base in ("close_agent", "interrupt_agent"):
        return "robot_2", A("stop", "subagent"), ""
    if base in ("send_input", "send_message", "followup_task"):
        msg = str(a.get("message") or a.get("prompt") or "").strip()
        if msg.startswith("gAAAAA"):
            msg = str(a.get("task_name") or a.get("target") or "").strip().rsplit("/", 1)[-1]
        return "send", A("message", "subagent"), q(msg, 60)
    if base in ("tool_search", "search_tool_bm25"):
        return "extension", A("search", "tools"), q(a.get("query"))
    return None


# ---- entry point ------------------------------------------------------------

def board_detail(posts):
    """read_board's detail: who wrote the newest post and its title, or how it starts when it has none
    ("@exp23: 10042 is at …")."""
    if not posts:
        return ""
    p = posts[-1]
    more = " and %d more" % (len(posts) - 1) if len(posts) > 1 else ""
    line = " ".join(str(p.get("title") or p.get("text") or "").split())
    who = member(p.get("agent"))
    return clip("%s%s: %s" % (who, more, line), DETAIL_MAX)


def row(name, verb="", summary="", args=None, post="", out=""):
    a = args if isinstance(args, dict) else {}
    tool = str(name or "").split("/")[-1]
    got = None if tool == "call_mcp_tool" else (builtin_row(tool, verb, summary, a, post, out) or claude_row(tool, a) or codex_row(tool, a, out))
    if tool == "call_mcp_tool":
        icon, act, detail = mcp_row(a.get("ServerName"), str(a.get("ToolName") or summary or "tool"), a.get("Arguments"), out)
        if act[0] == "Call tool":
            act = A("call", "a tool")
    elif got:
        icon, act, detail = got
    elif tool.startswith("mcp__") and tool.count("__") >= 2:  # Claude Code: mcp__<server>__<tool>
        _, server, name = tool.split("__", 2)
        icon, act, detail = mcp_row(server, name, a, out)
    elif tool.startswith("mcp_"):
        icon, act, detail = mcp_row("", tool[4:], a, out)
    elif tool in MCP:
        icon, act, detail = mcp_row("", tool, a, out)
    else:
        t = " ".join(str(summary or "").split())
        if t and is_verb(t.split(" ")[0]):
            icon, (act, detail) = "build", _summary_act(t)
        else:
            icon, act, detail = "build", A("use"), tool
    act = [clip(act[0], ACT_MAX), clip(act[1], ACT_MAX)]
    return {"icon": icon, "act": act, "detail": clip(detail or "", DETAIL_MAX)}


def sentence(r, running=False):
    """The row as one line ("Read chat Team chat, last 40 messages"), for older app builds."""
    act = r["act"][0]
    return (act + " " + r["detail"]).strip() if r["detail"] else act
