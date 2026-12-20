#!/usr/bin/env python3
"""The Agentix runner: runs agents on this machine for swarmd (the hub)
and is the app's backend here.

It drives `agy acp` processes (Antigravity CLI over the Agent Client Protocol, one per folder,
each kept by agyhost.py so they outlive a runner restart), keeps every
conversation it has opened, follows the swarm boards Antigravity writes to disk, and serves
all of it on 127.0.0.1:41120 for a port proxy to carry to the app:

    GET  /v1/health
    GET  /v1/meta                           models and folders for a new conversation
    GET  /v1/sessions                       conversations on this machine
    POST /v1/sessions   {text, cwd?, model?, attachments?, engine?, agent?}   new conversation (agent: the board
                                            agent swarmd started it for, from the link)
    GET  /v1/board/whose?conversation_id=|tool_use_id=   which conversation here made a call to the agentix plugin
    GET  /v1/sessions/<id>                  one conversation: transcript (?slim=1&limit=80&before=<id>)
    GET  /v1/sessions/<id>/artifacts        artifact index for a conversation
    GET  /v1/sessions/<id>/artifacts/<rel>  artifact metadata + text content
    POST /v1/sessions/<id>/artifacts/<rel>/feedback  {action: "proceed"|"comment", text?}
    GET  /v1/sessions/<id>/items/<item>     one transcript item with its whole output
    GET  /v1/sessions/<id>/media/<step>/<idx>  image/media from a conversation step (?thumb=1)
    GET  /v1/sessions/<id>/brain/<path:rel> controlled read of a file under brain/<id>/ (?thumb=1)
    GET  /v1/sessions/<id>/uploads/<file>   uploaded attachment for a pending message
    GET  /v1/sessions/<id>/turn?step=N       one turn's latency (pending, preparing, first token, working) and
                                             every model call in it (tokens, time to first token, prefill and
                                             decode speed), from agy's own records
    GET  /v1/sessions/<id>/info             times, counts, tokens, what fills the context window and where the time went
    GET  /v1/sessions/<id>/calls            every model call of a conversation (when, model, tokens, cost), any engine
    POST /v1/sessions/<id>/messages {text, attachments?, invert?}   send a message
    POST /v1/sessions/<id>/read {device_id?} mark conversation read across devices and clear notifications
    POST /v1/sessions/<id>/notifications/dismiss {device_id?} dismiss notifications across devices without marking read
    GET  /v1/notifications/state            authoritative cleared/active-alert session IDs for foreground reconciliation
    POST /v1/sessions/<id>/cancel           stop the running turn
    POST /v1/sessions/<id>/model {model}    switch the model
    POST /v1/sessions/<id>/organize {title?, shape?, color?}
                                            shape/color: the agent's badge (a glyph name from the
                                            app's table) and its ink hex color; the app picks each
                                            itself when absent
    POST /v1/requests/<id> {answers} or {decline} or {option}   answer a question the agent asked
                                            (answers: question key -> option id, ids, or text)
    POST /v1/presence {device_id, active_session, active}   short-lived active-viewer lease for push suppression
    GET  /v1/asr/direct?session_id=         what the app needs to stream to Volcengine itself: url, resource_id,
                                            api_key, start (first request with hotwords/context), recording_dir
    POST /v1/asr/recordings/<name>          save a recording (raw 16 kHz Int16 PCM) as uploads/voice/<name>.wav
    GET  /v1/events?since=<seq>             server-sent events: items, state, list, progress, live_summary, artifacts, reset
    GET  /v1/usage                          remaining model quota per group (5-hour and weekly)
    GET  /v1/usage/agents?days=7            each conversation's metered cost and plugin calls (1 = since midnight)
    GET  /v1/processes                      this machine's memory, load, disk and processes grouped by kind
    GET  /v1/settings                       agy version and the settings.json keys the app can change
    POST /v1/settings {key: value, ...}     write those keys to agy's settings.json
    POST /v1/prefs {key: value}             the app's shared settings (also in GET /v1/sessions as prefs)
    GET  /v1/control, POST {key, value}     every setting the app offers, in one list (the board's settings tool)
    POST /v1/plugins/<name> {enabled}       enable or disable an agy plugin, returns {plugin: its overview row}
    GET  /v1/plugins/overview               every installed plugin: contents, last real-call check, 7-day calls
    GET  /v1/plugins/<name>?days=7          one plugin: its tools with call stats, the last day of checks
    GET  /v1/plugins/<name>/icon            the plugin's icon.png
    POST /v1/plugins/<name>/check           run its check now
    GET  /v1/memory/timeline?days=          per day: library size, new and changed entries; the day each entry was written
    GET  /v1/memory/files                   every memory file
    GET  /v1/memory/status                  Git Wiki status (head, dirty)
    POST /v1/memory/write {path, content|null, if_version}   write or delete a memory file (409 on a stale version)
    GET  /v1/instructions[?target=...]      instructions (`list` of ground-truth rules, or one target)
    GET  /v1/file?path=<abs or ~/...>       a text file on this Mac, for file:// links in answers
    GET  /v1/fs/<abs path>                  any file on this Mac as is, for static pages opened in the app
    POST /v1/instructions[?target=...]      write instructions ({text, target?}; empty text removes the file)
    POST /v1/telemetry {device, build, events}   the app's timings and failures
    GET  /v1/telemetry?kind=&src=&session=&since=&until=&limit=   stored events, newest first
    GET  /v1/telemetry/summary?hours=24     count, p50, p95 and max per source and kind

Transcripts are read from Antigravity's CLI conversation files, Claude Code JSONL transcripts, and Codex
rollouts. Text streams in over ACP while a turn runs and is replaced by the file's copy once written.

Standard library only, Python 3.9+ (it runs on the system python3).
"""

import atexit
import base64
import binascii
import calendar
import collections
import datetime
import email.utils
import errno
import contextlib
import fcntl
import glob
import hashlib
import json
import math
import mimetypes
import os
import queue
import resource
import re
import shlex
import shutil
import unicodedata
import signal
import struct
import wave
import socket
import sqlite3
import subprocess
import sys
import tarfile
import tempfile
import threading
import time
import traceback
import urllib.error
import urllib.request
import uuid
import zipfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, quote, unquote, urlparse
from zoneinfo import ZoneInfo

import apns
import link
import messaging
import shared
import agentuse
import pluginstats
import processes
import wiki
import tools
import moving
import state as r2state
import accounts
import agyaccount
import codex_engine
import sandbox
try:
    import personal  # the owner's own plugins, checks and defaults (personal.py); a public copy leaves it out
except ImportError:
    personal = None

_RUNTIME_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "runtime")
if _RUNTIME_DIR not in sys.path:
    sys.path.append(_RUNTIME_DIR)
try:
    import worktrees as _worktrees
except ImportError:
    _worktrees = None

PORT = int(os.environ.get("RUNNER_PORT") or 41120)
HOME = accounts.real_home()
DEFAULT_WORKSPACE = os.path.join(HOME, "workspace")
DIRS = {"cli": os.path.join(HOME, ".gemini", "antigravity-cli")}
STATE = os.path.join(HOME, ".local", "share", "agentix")
ARTIFACTS = os.path.join(HOME, "artifacts")
MODELS_CACHE = os.path.join(STATE, "models.json")
APP_PREFS_FILE = os.path.join(STATE, "app-prefs.json")
COMMANDS_CACHE = os.path.join(STATE, "commands.json")
ORGANIZE = os.path.join(STATE, "organize.json")
UPLOADS = os.path.join(STATE, "uploads")
AGY = [os.path.join(HOME, ".local", "bin", "agy"), "acp", "--dangerously-skip-permissions"]
AGY_LOG_DIR = os.path.join(DIRS["cli"], "log")
# Antigravity accounts (agyaccount.py): the plain login is engine `antigravity`, every extra one
# `antigravity-2`, ... Each gets its own agy processes, signed in with its own Google account, while
# the conversation databases, plugins, skills and rules stay shared, so a conversation can move
# between accounts in place the way the Claude Code accounts do.
AGY_DEFAULT = agyaccount.DEFAULT["id"]
AGY_SESSIONS = os.path.join(STATE, "agy.json")
# agy fetches the account's feature flags once when it starts. When that request fails (the network
# drops for a few seconds) the process runs for good without swarm, plan, compact and teamwork, and
# every conversation loaded into it loses those tools. Its log says so in the first seconds.
AGY_OFFLINE_RE = re.compile(r'Failed to poll ListExperiments: (?!.*not logged)|v1internal:loadCodeAssist": ')
AGY_OFFLINE_RETRIES = 3
# Scrub inherited parent-session engine vars (CLAUDE_*, CLAUDECODE, ANTIGRAVITY_*) so restarting the
# runner from inside an agent shell never leaks one engine/account's variables into another host.
ENV = dict(accounts.scrub_engine_env(os.environ),
           PATH="/opt/homebrew/bin:%s/.local/bin:%s/.gemini/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin" % (HOME, HOME))
EVENT_KEEP = 4000
LIVE_FLUSH_INTERVAL = 0.2
LIVE_STREAM_ORD = 2000000000
BODY_READ_TIMEOUT = 30.0
# How long packing a conversation waits for a turn that is still winding down before it refuses (swarmd's carry).
EXPORT_WAIT = 45.0
UPLOADS_MAX_AGE = 7 * 86400
PUMP_FAST_INTERVAL = 0.125
PUMP_IDLE_INTERVAL = 0.5
PUMP_POLL_INTERVAL = 0.5
PUMP_SCAN_INTERVAL = 2.5
TURN_DEBOUNCE_FAST = 0.5
TURN_DEBOUNCE_SLOW = 2.0
MAX_NOTIFY_AGE = 300.0
PRESENCE_TTL = 60.0
ACTIVE_REPLY_DELAY = 90.0
NOTIFY_BODY_MAX = 240
MAX_BODY_BYTES = 25 * 1024 * 1024
BRAIN_MAX_BYTES = 16 * 1024 * 1024
THUMB_MIN_BYTES = 64 * 1024
THUMB_CACHE_MAX = 64
ARTIFACTS_MAX_FILES = 300  # files listed from one conversation's artifacts folder
BRAIN_ALLOWED_EXT = {
    ".md": "text/markdown; charset=utf-8",
    ".txt": "text/plain; charset=utf-8",
    ".csv": "text/csv; charset=utf-8",
    ".html": "text/html; charset=utf-8",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
    ".svg": "image/svg+xml",
    ".pdf": "application/pdf",
    ".json": "application/json; charset=utf-8",
}
BRAIN_TEXT_EXT = {".md", ".txt", ".csv", ".html", ".json", ".svg"}
BRAIN_RASTER_EXT = {".png", ".jpg", ".jpeg", ".webp", ".gif"}
_THUMB_CACHE = collections.OrderedDict()
_THUMB_LOCK = threading.Lock()


def artifacts_state_path():
    return os.path.join(STATE, "artifacts.json")


def notify_state_path():
    return os.path.join(STATE, "notify_state.json")


# Voice: the app streams to Volcengine (Seed ASR 2.0) itself; the runner only hands it the key and the first
# request (hotwords and dialog context from this conversation) at GET /v1/asr/direct.
VOLC_CONFIG = os.path.join(STATE, "volcengine.json")
VOLC_WSS_URL = "wss://openspeech.bytedance.com/api/v3/sauc/bigmodel_async"
VOLC_RESOURCE_ID = "volc.seedasr.sauc.duration"
ASR_MAX_HOTWORDS = 100
ASR_MAX_CONTEXT_ITEMS = 8
ASR_MAX_CONTEXT_CHARS = 1500  # Volcengine keeps 800 tokens of dialog context, newest first
# Volcengine's two-pass mode: the definite text of an utterance comes after this much silence.
ASR_END_WINDOW_MS = 3000
VOICE_RECORDING_MAX_BYTES = 16000 * 2 * 600  # 10 minutes of 16 kHz Int16 mono
# Words the recognizer is told to expect; the owner's own deployment brings its own list (personal.ASR_HOTWORDS).
ASR_BASE_HOTWORDS = list(getattr(personal, "ASR_HOTWORDS", None) or [
    "Agentix", "Swarm", "Claude", "Codex", "Gemini", "Opus", "Sonnet", "MCP", "API", "PR", "commit", "worktree",
    "Antigravity", "Cloudflare", "Worker", "SSE", "WebSocket", "HTTP", "JSON", "SQLite", "Python", "TypeScript",
    "GitHub", "SSH", "CLI", "harness", "agent", "benchmark", "Board", "Coordinator",
])
_ASR_TITLE_TOKEN_RE = re.compile(r"[A-Za-z][A-Za-z0-9_.-]{1,31}|[\u4e00-\u9fff]{2,10}")
_ASR_STOP_WORDS = {
    "the", "and", "for", "with", "from", "that", "this", "into", "onto",
    "fix", "add", "update", "new", "use", "run", "test", "bug", "app",
    "新对话", "对话", "问题", "测试", "一下", "一个",
}
_ASR_GENERIC_DIRS = {"Users", "home", "Projects", "src", "Repos", "tmp", "var", "opt", "Volumes"}


def _extract_title_keywords(text, limit=16):
    if not text or not isinstance(text, str):
        return []
    out = []
    for tok in _ASR_TITLE_TOKEN_RE.findall(text):
        w = tok.strip("._-")
        if len(w) < 2 or w.lower() in _ASR_STOP_WORDS:
            continue
        out.append(w)
        if len(out) >= limit:
            break
    return out


# Terms the user says that the recognizer does not know on its own. Written into the dialog context
# as one "常用词" line: measured on accented test dictations, a term on this line was recognized
# far more often (3.3% -> 2.0% CER), while the same words as hotwords made no difference.
ASR_VOCAB_BASE = list(getattr(personal, "ASR_VOCAB", None) or [
    "skill", "sub agent", "hand off", "prompt", "token", "context window", "latency", "endpoint", "Claude Code",
])
ASR_VOCAB_CHARS = 600
ASR_VOCAB_TTL = 600.0
_ASR_TERM_RE = re.compile(r"(?<![\w/.-])[A-Za-z][A-Za-z0-9+#@.-]*[A-Za-z0-9+#](?![\w/])")
_ASR_CODE_RE = re.compile(r"```.*?```|`[^`\n]*`|https?://\S+|\S*/\S*", re.S)
_ASR_COMMON_EN = set("""
a an the and or but if then else of to in on at by for with from into onto over under as is are was were be been
being do does did done have has had it its this that these those there here we you he she they i me my our your
not no yes ok so very just also only all any some more most less can could will would should may might must
what which who whom whose when where why how than too up down out off about after before again new old get got
make made use used using run ran see let one two three first last next time way thing things step steps file files
line lines code test tests fix fixed bug bugs app apps now still same other each both such
""".split())
_ASR_VOCAB_CACHE = {"at": 0.0, "words": []}


def build_asr_vocab():
    """The user's own terms: the English words that recur in their recent conversations (their messages
    count more than replies), then the fixed list. Rebuilt at most every ASR_VOCAB_TTL seconds."""
    t = time.monotonic()
    if _ASR_VOCAB_CACHE["words"] and t - _ASR_VOCAB_CACHE["at"] < ASR_VOCAB_TTL:
        return list(_ASR_VOCAB_CACHE["words"])
    with STORE.lock:
        recent = sorted(STORE.sessions.values(), key=lambda x: x.updated, reverse=True)[:40]
        texts = [(it.get("kind"), str(it.get("text"))) for x in recent for it in (x.db_items or [])[-60:]
                 if it.get("kind") in ("user", "agent") and it.get("text")]
    score, form = collections.Counter(), {}
    for kind, text in texts:
        seen = set()
        for w in _ASR_TERM_RE.findall(_ASR_CODE_RE.sub(" ", text)):
            key = w.lower()
            if key in seen or key in _ASR_COMMON_EN or len(w) > 24 or sum(c.isdigit() for c in w) > 2:
                continue
            seen.add(key)
            score[key] += 3 if kind == "user" else 1
            form.setdefault(key, collections.Counter())[w] += 1
    words = [form[k].most_common(1)[0][0] for k, n in score.most_common() if n >= 3]
    out, seen, total = [], set(), 0
    for w in words[:60] + ASR_VOCAB_BASE + ASR_BASE_HOTWORDS:
        if w.lower() in seen or total + len(w) + 1 > ASR_VOCAB_CHARS:
            continue
        seen.add(w.lower())
        out.append(w)
        total += len(w) + 1
    _ASR_VOCAB_CACHE.update(at=t, words=out)
    return out


def build_asr_context(session_id=None):
    """The conversation as the recognizer's dialog context, newest first: the last few messages
    and replies (a reply's end, where its question usually is) and the title. It mostly fixes
    words that depend on the topic: names, terms, 她/他."""
    if not session_id or not isinstance(session_id, str):
        return []
    with STORE.lock:
        s = STORE.sessions.get(session_id)
        if s is None:
            return []
        items = [it for it in (s.db_items or []) if it.get("kind") in ("user", "agent") and it.get("text")]
        title = s.title or ""
    vocab = "常用词：" + "、".join(build_asr_vocab())
    out, budget = [], ASR_MAX_CONTEXT_CHARS - len(vocab)
    for it in reversed(items[-6:]):
        text = " ".join(str(it["text"]).split())
        text = (text[-300:] if it["kind"] == "agent" else text[:300])[:max(0, budget)]
        if text:
            out.append(text)
            budget -= len(text)
    if title and budget > 0:
        out.append(("对话标题：" + title)[:budget])
    out.append(vocab)
    return out


def build_asr_hotwords(session_id=None, max_words=ASR_MAX_HOTWORDS):
    """Build session-aware hotwords (dynamic context + base technical vocab, deduped <=100)."""
    dynamic = []

    def add_word(val):
        if not val or not isinstance(val, str):
            return
        w = " ".join(val.split()).strip()
        if len(w) >= 2 and len(w) <= 64 and w.lower() not in _ASR_STOP_WORDS:
            dynamic.append(w)

    if session_id and isinstance(session_id, str):
        with STORE.lock:
            s = STORE.sessions.get(session_id)
            if s is not None:
                # 1. Directory / repo names from effective_cwd
                cwd = s.effective_cwd
                if cwd and isinstance(cwd, str):
                    segs = [seg for seg in cwd.rstrip("/\\").replace("\\", "/").split("/") if seg]
                    for seg in reversed(segs[-3:]):
                        if seg not in _ASR_GENERIC_DIRS and not seg.startswith("."):
                            add_word(seg)

                # 2. Current model id & display name
                model_id = s.effective_model
                if model_id:
                    add_word(model_id)
                    model_list = s.models or STORE.models or []
                    for m in model_list:
                        if isinstance(m, dict) and m.get("id") == model_id:
                            mname = m.get("name")
                            if mname:
                                add_word(mname)
                                for kw in _extract_title_keywords(mname, limit=6):
                                    add_word(kw)
                            break

                # 3. Board agent id (if registered on the board)
                agent_name = STORE.board.get(session_id)
                if agent_name:
                    add_word(agent_name)
                    for part in re.split(r"[-_]+", str(agent_name)):
                        if len(part) >= 3 and not part.isdigit():
                            add_word(part)

                # 4. Session title keywords
                for kw in _extract_title_keywords(s.title, limit=16):
                    add_word(kw)

    # Reserve room for all base technical words while keeping dynamic session words first
    max_dynamic = max(0, int(max_words) - len(ASR_BASE_HOTWORDS))
    dedup_dynamic = _sanitize_hotwords(dynamic, limit=max_dynamic)
    return _sanitize_hotwords(dedup_dynamic + list(ASR_BASE_HOTWORDS), limit=int(max_words))


def _sanitize_hotwords(hotwords, limit=ASR_MAX_HOTWORDS):
    out, seen = [], set()
    for raw in hotwords or []:
        if not isinstance(raw, str):
            continue
        w = " ".join(raw.split()).strip()
        if not w or len(w) > 64 or w.lower() in seen:
            continue
        seen.add(w.lower())
        out.append(w)
        if len(out) >= limit:
            break
    return out


def _sanitize_asr_context(context):
    """Dialog context for the recognizer: short strings, newest first, within ASR_MAX_CONTEXT_CHARS."""
    out, total = [], 0
    for raw in context or []:
        if not isinstance(raw, str):
            continue
        t = " ".join(raw.split()).strip()[:max(0, ASR_MAX_CONTEXT_CHARS - total)]
        if not t:
            continue
        out.append(t)
        total += len(t)
        if len(out) >= ASR_MAX_CONTEXT_ITEMS or total >= ASR_MAX_CONTEXT_CHARS:
            break
    return out


def asr_start_payload(hotwords=None, context=None, uid="app"):
    """The first request of a Volcengine SAUC v3 stream (16 kHz Int16 mono PCM)."""
    req = {
        "model_name": "bigmodel",
        "enable_itn": True,
        "enable_punc": True,
        "enable_ddc": True,
        "enable_nonstream": True,
        "end_window_size": ASR_END_WINDOW_MS,
        "show_utterances": True,
        "result_type": "full",
    }
    ctx = {}
    clean_hw = _sanitize_hotwords(hotwords)
    if clean_hw:
        ctx["hotwords"] = [{"word": w} for w in clean_hw]
    clean_ctx = _sanitize_asr_context(context)
    if clean_ctx:
        ctx["context_type"] = "dialog_ctx"
        ctx["context_data"] = [{"text": t} for t in clean_ctx]
    if ctx:
        req["corpus"] = {"context": json.dumps(ctx, ensure_ascii=False, separators=(",", ":"))}
    return {
        "user": {"uid": str(uid)},
        "audio": {"format": "pcm", "codec": "raw", "rate": 16000, "bits": 16, "channel": 1},
        "request": req,
    }


def asr_direct_config(session_id=None):
    """GET /v1/asr/direct: what the app needs to stream this conversation's recording to Volcengine.
    None when volcengine.json has no key."""
    try:
        with open(VOLC_CONFIG, encoding="utf-8") as f:
            raw = json.load(f)
    except (OSError, ValueError):
        return None
    key = raw.get("api_key") or raw.get("apiKey") or raw.get("credential") if isinstance(raw, dict) else None
    if not isinstance(key, str) or not key.strip():
        return None
    return {
        "url": VOLC_WSS_URL,
        "resource_id": VOLC_RESOURCE_ID,
        "api_key": key.strip(),
        "start": asr_start_payload(build_asr_hotwords(session_id), build_asr_context(session_id)),
        "recording_dir": os.path.join(UPLOADS, "voice"),
    }


def save_voice_recording(name, pcm):
    """Send Audio as Attachment: the recording as uploads/voice/<name>.wav for the agent to read."""
    path = os.path.join(UPLOADS, "voice", clean_filename(name, "voice") + ".wav")
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with wave.open(path, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(16000)
        w.writeframes(pcm)
    return path


_AGENT_EMBED_RE = re.compile(r"<agent-embed\b[^>]*>.*?</agent-embed>|<agent-embed\b[^>]*/\s*>", re.I | re.S)
_FENCED_CODE_RE = re.compile(r"```[^\n]*\n.*?```|~~~[^\n]*\n.*?~~~", re.S)
_MD_IMAGE_RE = re.compile(r"!\[([^\]]*)\]\([^)]*\)")
_MD_LINK_RE = re.compile(r"\[([^\]]+)\]\([^)]*\)")
_TABLE_SEP_RE = re.compile(r"^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$", re.M)
_HEADING_RE = re.compile(r"^\s*#{1,6}\s+", re.M)
_BLOCKQUOTE_RE = re.compile(r"^\s*>\s?", re.M)
_LIST_PREFIX_RE = re.compile(r"^\s*[-*+]\s+", re.M)
_INLINE_CODE_RE = re.compile(r"`([^`\n]+)`")
_BOLD_ITALIC_RE = re.compile(r"\*\*\*(.+?)\*\*\*")
_BOLD_STAR_RE = re.compile(r"\*\*(.+?)\*\*")
_BOLD_UNDER_RE = re.compile(r"(?<!\w)__(.+?)__(?!\w)")
_ITALIC_STAR_RE = re.compile(r"(?<!\*)\*(?!\s)(.+?)(?<!\s)\*(?!\*)")
_ITALIC_UNDER_RE = re.compile(r"(?<!\w)_(?!\s)(.+?)(?<!\s)_(?!\w)")
_STRIKE_RE = re.compile(r"~~(.+?)~~")
_FORBIDDEN_SEP_RE = re.compile(r"\s*[\u00b7|\uff5c]\s*")


def folder_label(cwd):
    if not cwd or not isinstance(cwd, str):
        return None
    base = os.path.basename(cwd.rstrip("/\\"))
    return base or None


def clean_notification_text(text, max_len=NOTIFY_BODY_MAX):
    """Strip Markdown and embeds for concise push notification body text (no middle dot or pipe)."""
    if not text or not isinstance(text, str):
        return ""
    out = _AGENT_EMBED_RE.sub(" [Chart] ", text)
    out = re.sub(r"`(@[A-Za-z][\w-]*[A-Za-z0-9])`", r"\1", out)  # agents write `@id`: the same as @id
    out = board_links(out)  # an agent's @id reads as its name, as in the app
    out = _FENCED_CODE_RE.sub(" [Code] ", out)
    out = _MD_IMAGE_RE.sub(lambda m: (m.group(1).strip() or "[Image]"), out)
    out = _MD_LINK_RE.sub(r"\1", out)
    out = _TABLE_SEP_RE.sub("", out)
    # Strip outer table pipes before replacing inner pipes with commas
    cleaned_lines = []
    for line in out.splitlines():
        s = line.strip()
        if s.startswith("|") and s.endswith("|") and len(s) >= 2:
            s = s[1:-1].strip()
        cleaned_lines.append(s)
    out = "\n".join(cleaned_lines)
    out = _HEADING_RE.sub("", out)
    out = _BLOCKQUOTE_RE.sub("", out)
    out = _LIST_PREFIX_RE.sub("", out)
    out = _INLINE_CODE_RE.sub(r"\1", out)
    out = _BOLD_ITALIC_RE.sub(r"\1", out)
    out = _BOLD_STAR_RE.sub(r"\1", out)
    out = _BOLD_UNDER_RE.sub(r"\1", out)
    out = _ITALIC_STAR_RE.sub(r"\1", out)
    out = _ITALIC_UNDER_RE.sub(r"\1", out)
    out = _STRIKE_RE.sub(r"\1", out)
    out = out.replace("`", "")
    out = _FORBIDDEN_SEP_RE.sub(", ", out)
    out = re.sub(r"(?:,\s*){2,}", ", ", out)
    out = " ".join(out.split()).strip(" ,")
    if len(out) > max_len:
        out = out[: max_len - 1].rstrip(" ,") + "…"
    return out


def _iso_utc(ts):
    try:
        return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(float(ts)))
    except (TypeError, ValueError, OSError):
        return ""


def _artifact_kind(name):
    ext = os.path.splitext(str(name or ""))[1].lower()
    if ext == ".md":
        return "markdown"
    if ext == ".html":
        return "html"
    if ext in (".png", ".jpg", ".jpeg", ".webp", ".gif", ".svg"):
        return "image"
    return "file"


def _parse_artifact_metadata(raw):
    """Normalize ArtifactMetadata (dict or JSON string, PascalCase or camelCase)."""
    if isinstance(raw, str):
        try:
            raw = json.loads(raw)
        except ValueError:
            return None
    if not isinstance(raw, dict):
        return None
    out = {}
    if "UserFacing" in raw or "userFacing" in raw:
        out["userFacing"] = bool(raw.get("UserFacing") if "UserFacing" in raw else raw.get("userFacing"))
    if "RequestFeedback" in raw or "requestFeedback" in raw:
        out["requestFeedback"] = bool(raw.get("RequestFeedback") if "RequestFeedback" in raw else raw.get("requestFeedback"))
    summary = raw.get("Summary") if "Summary" in raw else raw.get("summary")
    if isinstance(summary, str):
        out["summary"] = summary.strip()
    updated = raw.get("UpdatedAt") if "UpdatedAt" in raw else raw.get("updatedAt")
    if isinstance(updated, str) and updated.strip():
        out["updatedAt"] = updated.strip()
    return out


def _extract_brain_rel(path_str, sid=None):
    """Extract a safe relative path inside brain/<sid>/ from an absolute file path."""
    if not isinstance(path_str, str) or not path_str.strip():
        return None
    norm = path_str.strip().replace("\\", "/")
    if "\x00" in norm:
        return None
    rel = None
    if sid and valid_sid(sid):
        marker = "/brain/%s/" % sid
        idx = norm.find(marker)
        if idx >= 0:
            rel = norm[idx + len(marker):]
    if rel is None:
        m = re.search(r"/brain/([^/]+)/(.+)$", norm)
        if m and (not sid or m.group(1) == sid):
            rel = m.group(2)
    if not rel:
        return None
    segs = [s for s in rel.split("/") if s != ""]
    if not segs or any(s in (".", "..") for s in segs):
        return None
    if segs[0] in (".system_generated", ".user_uploaded", "scratch"):
        return None
    return "/".join(segs)


def _file_etag(st, thumb=False):
    mtime_ns = getattr(st, "st_mtime_ns", int(st.st_mtime * 1e9))
    return '"%x-%x%s"' % (mtime_ns, st.st_size, "-t" if thumb else "")


def _etag_matches(header_val, etag):
    if not header_val or not etag:
        return False
    norm_target = etag.strip()
    if norm_target.startswith("W/"):
        norm_target = norm_target[2:].strip()
    for part in str(header_val).split(","):
        token = part.strip()
        if token == "*":
            return True
        if token.startswith("W/"):
            token = token[2:].strip()
        if token == norm_target:
            return True
    return False


def _make_thumbnail(real_path, st, raw_bytes, mime):
    """Downscale large raster images with macOS sips; fall back cleanly to raw bytes."""
    ext = os.path.splitext(real_path)[1].lower()
    if ext not in BRAIN_RASTER_EXT or len(raw_bytes) <= THUMB_MIN_BYTES:
        return raw_bytes, mime
    key = (real_path, getattr(st, "st_mtime_ns", int(st.st_mtime * 1e9)), st.st_size)
    with _THUMB_LOCK:
        cached = _THUMB_CACHE.get(key)
        if cached is not None:
            _THUMB_CACHE.move_to_end(key)
            return cached
    tmp_path = None
    try:
        fd, tmp_path = tempfile.mkstemp(prefix="runner-thumb-", suffix=".jpg")
        os.close(fd)
        r = subprocess.run(
            ["/usr/bin/sips", "-Z", "480", "-s", "format", "jpeg", "-s", "formatOptions", "78",
             real_path, "--out", tmp_path],
            capture_output=True, timeout=8,
        )
        if r.returncode == 0 and os.path.isfile(tmp_path):
            with open(tmp_path, "rb") as f:
                tdata = f.read()
            if tdata and len(tdata) < len(raw_bytes):
                res = (tdata, "image/jpeg")
                with _THUMB_LOCK:
                    _THUMB_CACHE[key] = res
                    if len(_THUMB_CACHE) > THUMB_CACHE_MAX:
                        _THUMB_CACHE.popitem(last=False)
                return res
    except (OSError, subprocess.SubprocessError):
        pass
    finally:
        if tmp_path:
            try:
                os.unlink(tmp_path)
            except OSError:
                pass
    return raw_bytes, mime


def _expand_home(p):
    if not p:
        return HOME
    if p == "~":
        return HOME
    if p.startswith("~/"):
        return os.path.join(HOME, p[2:])
    return os.path.expanduser(p)


def _parse_worktree_cwd(cwd):
    if not cwd or _worktrees is None:
        return None
    return _worktrees.parse_worktree_path(cwd, home=Path(HOME))


def _is_worktree_cwd(cwd):
    return _parse_worktree_cwd(cwd) is not None


def ensure_session_worktree(cwd, agent=None, repo=None):
    """If cwd targets ~/worktrees/<agent>/<repo> (or repo is given for an agent), ensure a valid
    git worktree exists there via the internal worktrees module. Falls back to DEFAULT_WORKSPACE
    only when the base repo itself is missing on disk."""
    if _worktrees is None:
        return _expand_home(cwd) if cwd else DEFAULT_WORKSPACE
    parsed = _parse_worktree_cwd(cwd)
    wt_agent = (parsed[0] if parsed else None) or (str(agent).strip() if agent else None)
    wt_repo = (str(repo).strip() if repo else None) or (parsed[1] if parsed else None)
    if not (wt_agent and wt_repo and (parsed is not None or repo)):
        return _expand_home(cwd) if cwd else DEFAULT_WORKSPACE
    try:
        wt_path, _ = _worktrees.ensure_worktree(wt_agent, wt_repo, home=Path(HOME))
        return str(wt_path)
    except _worktrees.WorktreeError as e:
        log("ensure_worktree failed for", wt_agent, wt_repo, ":", e)
        if "base repo not found" in str(e):
            os.makedirs(DEFAULT_WORKSPACE, exist_ok=True)
            return DEFAULT_WORKSPACE
        raise


def now():
    return time.time()


# The runner's flight recorder: its log lines, every HTTP request and every telemetry event of the
# last few minutes, in memory only. A bug report (`save_report`) takes the seconds around it.
RECENT = collections.deque(maxlen=4000)
STARTED = time.time()


def log(*args):
    RECENT.append((time.time(), "log", {"text": " ".join(str(a) for a in args)[:2000]}))
    # The log can be on the same full disk as the write we are reporting.
    with contextlib.suppress(OSError):
        print(time.strftime("%H:%M:%S"), *args, flush=True)


# --- Events ---------------------------------------------------------------------------------

# Set the moment the runner starts exiting (SIGUSR1 in-place restart, SIGTERM stop). From then on this process says
# nothing to anyone: no events to the app, no pushes, no answers over HTTP, nothing to swarmd (link.halt). The engines
# keep running under agyhost and the next runner reports them; what this one still saw while letting go (its own
# sockets closing) is not news. On 2026-12-07 the old runner spent 8 s after detaching telling the app and swarmd
# that every running turn had failed with "agy restarted" (app-bugs#280).
SHUTTING_DOWN = threading.Event()


class Events:
    """A numbered log of changes that clients follow over SSE."""

    def __init__(self):
        self.cond = threading.Condition()
        self.items = []  # (seq, dict)
        self.seq = 0
        self.boot = uuid.uuid4().hex[:8]  # a new boot means the client must reload

    def emit(self, kind, **data):
        if SHUTTING_DOWN.is_set():
            return False
        with self.cond:
            self.seq += 1
            data["type"] = kind
            data["seq"] = self.seq
            self.items.append((self.seq, data))
            if len(self.items) > EVENT_KEEP:
                del self.items[: len(self.items) - EVENT_KEEP]
            self.cond.notify_all()
            return True

    def close(self):
        """Wake every SSE listener so it exits right away when the runner starts shutting down."""
        with self.cond:
            self.cond.notify_all()

    def since_v(self, seq, timeout):
        deadline = time.monotonic() + timeout
        with self.cond:
            while True:
                if SHUTTING_DOWN.is_set():
                    return [], self.seq
                if self.items and seq < self.items[0][0] - 1:
                    return None, self.seq  # fell off the log: reload
                matched = [d for s, d in self.items if s > seq]
                if matched:
                    return matched, self.seq
                rem = deadline - time.monotonic()
                if rem <= 0:
                    return [], self.seq
                self.cond.wait(rem)

    def since(self, seq, timeout):
        batch, _ = self.since_v(seq, timeout)
        return batch


EVENTS = Events()


# --- Telemetry ------------------------------------------------------------------------------


class Telemetry:
    """Timings and failures from the runner and agy, in one SQLite table kept 15 days. The app's own events go to
    swarmd since 2026-12-03 (swarmd/src/telemetry.ts); rows from the app here are older, or from a swarmd before that.

    Query it with sqlite3 ~/.local/share/agentix/telemetry.db "select ..." or, for every machine and the app at once,
    over HTTP through swarmd: GET /v1/telemetry?kind=&src=&session=&since=&limit= and GET /v1/telemetry/summary?hours=24.
    """

    KEEP_DAYS = 15
    FLUSH_BATCH = 50
    FLUSH_INTERVAL = 5.0
    MAX_BUFFER = 5000

    def __init__(self, path):
        self.path = path
        self.lock = threading.Lock()
        self.db = None
        self.last_prune = 0.0
        self.buffer = []
        self.last_flush = time.monotonic()

    def _open(self):
        if self.db is None:
            os.makedirs(os.path.dirname(self.path), exist_ok=True)
            self.db = sqlite3.connect(self.path, check_same_thread=False, isolation_level=None, timeout=5.0)
            self.db.execute("pragma busy_timeout=5000")
            av = self.db.execute("pragma auto_vacuum").fetchone()
            if not av or av[0] != 2:  # 2 == INCREMENTAL
                self.db.execute("pragma auto_vacuum=INCREMENTAL")
                av2 = self.db.execute("pragma auto_vacuum").fetchone()
                if not av2 or av2[0] != 2:
                    try:
                        self.db.execute("vacuum")
                    except sqlite3.Error as e:
                        log("telemetry vacuum failed", e)
            self.db.execute("pragma journal_mode=wal")
            self.db.execute("create table if not exists events (id integer primary key, t real not null,"
                            " src text not null, kind text not null, session text, ms real, data text)")
            self.db.execute("create index if not exists events_t on events(t)")
            self.db.execute("create index if not exists events_kind on events(kind, t)")
        return self.db

    def _flush_locked(self):
        if not self.buffer:
            self.last_flush = time.monotonic()
            return
        rows = self.buffer
        self.buffer = []
        db = None
        try:
            db = self._open()
            db.execute("begin")
            db.executemany("insert into events (t, src, kind, session, ms, data) values (?, ?, ?, ?, ?, ?)",
                           [(t, src, kind, session, ms, json.dumps(data, ensure_ascii=False) if data else None)
                            for t, src, kind, session, ms, data in rows])
            db.execute("commit")
            self.last_flush = time.monotonic()
            if now() - self.last_prune > 3600:
                self.last_prune = now()
                cur = db.execute("delete from events where t < ?", (now() - self.KEEP_DAYS * 86400,))
                if cur.rowcount:
                    db.execute("pragma incremental_vacuum(200)")
        except (sqlite3.Error, OSError) as e:
            if db is not None and db.in_transaction:
                try:
                    db.execute("rollback")
                except sqlite3.Error:
                    pass
            # Re-queue failed rows up to MAX_BUFFER so transient locks don't lose telemetry.
            keep = (rows + self.buffer)[-self.MAX_BUFFER:]
            self.buffer = keep
            log("telemetry write failed", e)

    def flush(self):
        with self.lock:
            self._flush_locked()

    def add(self, rows, flush=False):
        """rows: (t, src, kind, session, ms, data dict)."""
        if not rows:
            return
        with self.lock:
            self.buffer.extend(rows)
            if len(self.buffer) > self.MAX_BUFFER:
                del self.buffer[: len(self.buffer) - self.MAX_BUFFER]
            if flush or len(self.buffer) >= self.FLUSH_BATCH or (time.monotonic() - self.last_flush) >= self.FLUSH_INTERVAL:
                self._flush_locked()

    def record(self, kind, session=None, ms=None, src="runner", **data):
        RECENT.append((now(), kind, dict(data, src=src, session=session, ms=None if ms is None else round(ms, 1))))
        self.add([(now(), src, kind, session, None if ms is None else round(ms, 1), data)])

    def query(self, q):
        def one(name, default=None):
            return (q.get(name) or [default])[0]
        where, args = ["t >= ?"], [float(one("since") or now() - 86400)]
        if one("until"):
            where.append("t < ?")
            args.append(float(one("until")))
        for col in ("kind", "session"):
            if one(col):
                where.append("%s = ?" % col)
                args.append(one(col))
        if one("src"):
            where.append("src like ?")
            args.append(one("src") + "%")
        limit = min(int(one("limit") or 500), 5000)
        with self.lock:
            self._flush_locked()
            rows = self._open().execute("select t, src, kind, session, ms, data from events where %s order by t desc limit ?"
                                        % " and ".join(where), args + [limit]).fetchall()
        return [dict({"t": t, "src": src, "kind": kind, "session": session, "ms": ms}, **json.loads(data or "{}"))
                for t, src, kind, session, ms, data in rows]

    def summary(self, hours):
        """Per kind and source: count, and the median, p95 and max of ms where there is one."""
        with self.lock:
            self._flush_locked()
            rows = self._open().execute("select src, kind, ms from events where t >= ?",
                                        (now() - hours * 3600,)).fetchall()
        groups = {}
        for src, kind, ms in rows:
            g = groups.setdefault((src.split("/")[0] if "/" in src else src, kind), [0, []])
            g[0] += 1
            if ms is not None:
                g[1].append(ms)
        out = []
        for (src, kind), (n, values) in sorted(groups.items()):
            row = {"src": src, "kind": kind, "count": n}
            if values:
                values.sort()
                row.update(p50=values[len(values) // 2], p95=values[min(len(values) - 1, int(len(values) * 0.95))],
                           max=values[-1])
            out.append(row)
        return {"hours": hours, "kinds": out}


TELEMETRY = Telemetry(os.path.join(STATE, "telemetry.db"))
atexit.register(lambda: TELEMETRY.flush())




# --- ACP client -----------------------------------------------------------------------------


class AcpError(Exception):
    pass


class AcpDetached(AcpError):
    """This runner let go of the engine host (it is exiting, or a newer runner took the host over): the call is still
    running in the engine and the next runner follows it. Not a failure of the call; nothing is recorded for it."""


def agy_log_dir(account=None):
    """Where the agy processes of an account write their logs (each account has its own, see agyaccount.py)."""
    return os.path.join(agyaccount.home(account), ".gemini", "antigravity-cli", "log")


def agy_started_offline(pid, log_dir=None):
    """agy's log for that process shows its startup fetch of the account's flags failed."""
    log_dir = log_dir or AGY_LOG_DIR
    try:
        names = [n for n in os.listdir(log_dir) if n.startswith("acp-server-") and n.endswith("-%d.log" % pid)]
    except OSError:
        return False
    for name in names:
        try:
            with open(os.path.join(log_dir, name), errors="replace") as f:
                if any(AGY_OFFLINE_RE.search(line) for line in f):
                    return True
        except OSError:
            pass
    return False


class Acp:
    """One `agy acp` process started in one folder, restarted when it dies (until stopped).

    agy runs under agyhost.py, started detached in its own session, and the runner talks to it over
    a Unix socket: restarting the runner leaves agy and its running turns alone, and the new runner
    connects to the same host again, taking over its handshake and the conversations it loaded."""

    def __init__(self, on_notify, on_request, cwd=None, kind="agy", account=None, adopted=False,
                 socket_path=None, draining=False):
        self.cwd = cwd or HOME
        self.kind = kind  # "agy", "claude" (claude-agent-acp), or "codex" (codex-acp)
        # All three engine families have accounts: a Claude/Codex host is one per account, an agy host one per
        # (account, folder). `account` is the engine id (claude-code-2, antigravity-2, codex).
        if kind in ("claude", "codex"):
            self.account = account
        else:
            self.account = agyaccount.by_id(account)["id"]
        self.socket_path = socket_path
        self.draining = bool(draining)
        self.stopped = False
        self._detaching = False
        self._replaced = False
        self.used = now()
        self.on_notify = on_notify
        self.on_request = on_request
        self.lock = threading.Lock()
        self.pending = {}  # id -> [event, result]
        self.next_id = 0
        self.sock = None
        self.pid = None  # agy's
        self.host_pid = None
        self.host_proc = None  # when this runner started the host: reaps it once it exits
        self.adopted = {}  # conversation id -> load result, for ones agy had loaded before we connected
        self.steering_receipts = None
        self.prompt_receipts = None  # None for hosts without delivery support, {} before the first receipt
        self.active_prompts = {}  # conversation id -> prompt start ts for in-flight prompts inherited from a previous runner
        self.ready = threading.Event()
        self.generation = 0
        self.caps = {}
        self.binary = None  # (mtime, size) of the agy file the running process was started from
        self.account_dir = ""  # the Claude account slot the host signs in with (CLAUDE_SECURESTORAGE_CONFIG_DIR)
        self.account_home = ""  # the HOME an agy host signs in with (the account's login, see agyaccount.py)
        self.codex_home = ""  # the CODEX_HOME a Codex host signs in with
        self.codex_mcp_override = False  # DISABLE_MCP_CONFIG_FILTERING=true on the Codex host
        self.codex_auth_mtime = 0.0  # auth.json mtime when the Codex host started
        self.commands = None  # the fullest command list agy sent for this folder (what a new chat gets)
        self.session_commands = {}  # conversation id -> the list agy sent for it
        self.offline_starts = 0  # starts in a row whose flags fetch failed
        self.started_offline = False  # True when this generation exhausted offline retries without flags/models
        self.started = 0.0  # when the running agy started (its schedules live in it and die with it)
        self._adopted = bool(adopted)  # True when reconnecting to a host left running by a previous runner
        # Antigravity keeps loaded trajectories in RAM even after session/close; track which sessions this
        # host process has held or had invalidated by another host so we never overwrite newer SQLite steps.
        self.touched_sessions = set()
        self.stale_sessions = set()
        self._knows_touched = False

    def alive(self):
        return bool(self.pid) and pid_alive(self.pid)

    def active_prompt_since(self, sid):
        with self.lock:
            val = self.active_prompts.get(sid)
        return val if isinstance(val, (int, float)) else None

    def _host_alive(self):
        if self.host_proc is not None and self.host_proc.pid == self.host_pid:
            return self.host_proc.poll() is None
        return bool(self.host_pid) and pid_alive(self.host_pid)

    def start(self):
        threading.Thread(target=self._run, daemon=True).start()

    def handing_off(self):
        """The host is someone else's now, or about to be: never restart it, never report its calls as failed."""
        return self._detaching or self._replaced or SHUTTING_DOWN.is_set()

    def restart(self):
        """Stop agy; _run starts it again from the binary now on disk."""
        if self.handing_off():
            return  # the engine and its turns belong to the next runner
        if self.host_pid:
            with contextlib.suppress(OSError):
                os.kill(self.host_pid, signal.SIGTERM)

    def detach(self):
        """Disconnect cleanly during runner shutdown without terminating agyhost or its running turns."""
        self._detaching = True
        self.stopped = True
        self.ready.clear()
        with self.lock:
            sock, self.sock = self.sock, None
            for slot in self.pending.values():
                slot[1] = {"detached": True}
                slot[0].set()
            self.pending.clear()
        if sock:
            with contextlib.suppress(OSError):
                sock.shutdown(socket.SHUT_RDWR)
            with contextlib.suppress(OSError):
                sock.close()

    def stop(self):
        """Stop agy for good (an idle folder's process)."""
        self.stopped = True
        self.restart()

    def _run(self):
        while not self.stopped:
            started = now()
            connected = False
            connect_failed = False
            try:
                reader = self._connect()
                connected = True
                reader.join()
                if not self.handing_off():
                    log("agy acp exited", self.cwd)
                    TELEMETRY.record("agy_exit", uptime=round(now() - started), generation=self.generation)
            except Exception:
                connect_failed = True
                if not self.handing_off():
                    log("agy acp failed", traceback.format_exc())
                    TELEMETRY.record("agy_exit", error=traceback.format_exc()[-500:])
            self.ready.clear()
            handing_off = self.handing_off()
            with self.lock:
                sock, self.sock = self.sock, None
                if not handing_off:
                    self.active_prompts.clear()
                for slot in self.pending.values():
                    # Handing off, the engine goes on with every call: the calls waiting here end without an answer
                    # and without a failure (AcpDetached), and the conversation keeps showing as at work.
                    slot[1] = {"detached": True} if handing_off else {"error": {"message": "agy restarted"}}
                    slot[0].set()
                self.pending.clear()
            if sock:
                with contextlib.suppress(OSError):
                    sock.close()
            if handing_off:
                if self._replaced:
                    log("agy acp handed off to newer runner", self.cwd)
                # pid and host_pid stay: the engine is alive, and a conversation of it must not read as one whose
                # host died (`_host_dead_for_bg`) while this runner lets go. restart() leaves it alone from here.
                self.stopped = True
                return
            if connect_failed and self._host_alive():
                # Startup/handshake failed while the host is still alive: end it so a wedged host
                # is not left running next to the retry. Never kill a healthy live host on disconnect.
                self.restart()
                for _ in range(50):
                    if not self._host_alive():
                        break
                    time.sleep(0.2)
            elif connected and self._host_alive() and self.alive():
                # Socket dropped while agyhost and its engine process are still alive (e.g. an older
                # agyhost without replaced-event support handed off to a new runner): never kill it.
                log("agy acp socket closed while host still alive, leaving host running", self.cwd, "pid", self.pid)
                if not self.stopped:
                    time.sleep(3)
                continue
            self.pid = self.host_pid = self.host_proc = None
            self.started_offline = False
            self.adopted = {}
            STORE.on_acp_exit(self)
            if not self.stopped:
                time.sleep(3)

    def _connect(self):
        """Connect to this folder's host, starting it (and agy) when there is none, and get agy
        ready. Returns the thread reading the connection, which ends when agy does."""
        with ACP_SPAWN_LOCK:  # two processes opening agy's databases at once race each other
            if self.handing_off() or self.stopped:
                raise AcpDetached("detaching")
            t0 = now()
            if self.kind == "claude":
                path = claude_socket(self.account)
            elif self.kind == "codex":
                path = codex_engine.codex_socket(self.account)
            else:
                path = self.socket_path or acp_socket(self.cwd, self.account)
            sock = acp_connect(path)
            spawned = sock is None
            if spawned:
                os.makedirs(os.path.dirname(path), exist_ok=True)
                # agy makes the folder it starts in a workspace of every conversation it serves,
                # next to each conversation's own; starting it in that folder leaves exactly one.
                spawn_cwd = self.cwd if os.path.isdir(self.cwd) else HOME
                if self.kind == "claude":
                    extra_cmd = CLAUDE_ACP
                    env = sandboxed_env("claude", claude_env(self.account))
                elif self.kind == "codex":
                    extra_cmd = codex_engine.codex_acp_cmd()
                    env = sandboxed_env("codex", codex_engine.codex_env(self.account, base_env=ENV,
                                                                        dotenv=_load_dotenv()))
                    with contextlib.suppress(OSError):
                        self.codex_auth_mtime = os.path.getmtime(os.path.join(env["CODEX_HOME"], "auth.json"))
                else:
                    extra_cmd = []
                    env = sandboxed_env("agy", agyaccount.env(self.account, base={**ENV, **_load_dotenv()}))
                cmd = [sys.executable, AGYHOST, self.cwd, path] + extra_cmd
                self.host_proc = subprocess.Popen(
                    cmd, cwd=spawn_cwd, env=env, stdin=subprocess.DEVNULL,
                    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
                self.host_pid = self.host_proc.pid
                for _ in range(100):
                    if self.handing_off() or self.stopped:
                        raise AcpDetached("detaching")
                    time.sleep(0.1)
                    sock = acp_connect(path)
                    if sock is not None:
                        break
                else:
                    raise AcpError("agyhost did not start in " + self.cwd)
            f = sock.makefile("rb")
            hello = json.loads(f.readline() or b"{}").get("agyhost") or {}
            if not hello.get("pid"):
                sock.close()
                raise AcpError("agyhost sent no hello")
            with self.lock:
                if self.handing_off() or self.stopped:
                    sock.close()
                    raise AcpDetached("detaching")
                self.sock = sock
                receipts = hello.get("prompt_receipts")
                self.prompt_receipts = receipts if isinstance(receipts, dict) else None
                steering = hello.get("steering_receipts")
                self.steering_receipts = steering if isinstance(steering, dict) else None
                raw_active = hello.get("active_prompts")
                if isinstance(raw_active, dict):
                    self.active_prompts = {str(k): float(v or now()) for k, v in raw_active.items() if k}
                elif isinstance(raw_active, list):
                    self.active_prompts = {str(k): now() for k in raw_active if k}
                else:
                    self.active_prompts = {}
            self.pid, self.host_pid = hello["pid"], hello.get("host")
            self.binary = tuple(hello["binary"]) if hello.get("binary") else None
            # A host from before it said so started without an account slot of ours, as the one on 2026-12-03 that
            # kept signing in with a used-up account for hours after claude-accounts.json named another.
            self.account_dir = hello.get("account_dir") or ""
            self.account_home = hello.get("home") or ""
            self.host_sandbox = hello.get("sandbox") or "direct"  # hosts from before it reported none ran direct
            self.codex_home = hello.get("codex_home") or ""
            self.codex_mcp_override = bool(hello.get("codex_mcp_override"))
            self.started = now() if spawned else float(hello.get("started") or now())
            if self.kind == "codex":
                # Preserve exact auth.json mtime across adopted hot-restarts so CodexPool._reap()
                # still detects credential rotations (e.g. switching ChatGPT accounts). Legacy
                # agyhost processes that do not report codex_auth_mtime fall back to `started`,
                # which catches any auth.json update written after that host spawned without
                # triggering spurious restarts when auth.json is older (codex-engine#59).
                hello_mtime = float(hello.get("codex_auth_mtime") or 0.0)
                if hello_mtime > 0:
                    self.codex_auth_mtime = hello_mtime
                elif not spawned or not self.codex_auth_mtime:
                    self.codex_auth_mtime = self.started
            self.generation += 1
            reader = threading.Thread(target=self._read, args=(f,), daemon=True)
            reader.start()
            init = hello.get("init")
            if init is not None and not spawned:
                self.adopted = dict(hello.get("sessions") or {})
                with self.lock:
                    self.touched_sessions.update(self.adopted.keys())
                    if "touched" in hello:
                        self.touched_sessions.update(hello.get("touched") or ())
                        self._knows_touched = True
                log("agy acp taken over in", self.cwd, "pid", self.pid, "conversations", len(self.adopted),
                    "active", len(self.active_prompts))
                TELEMETRY.record("agy_adopt", generation=self.generation, sessions=len(self.adopted),
                                 active=len(self.active_prompts))
            else:
                with self.lock:
                    self.touched_sessions.clear()
                    self.stale_sessions.clear()
                    self._knows_touched = True
                init = self.call("initialize", {"protocolVersion": 1, "clientCapabilities": {
                    "fs": {"readTextFile": False, "writeTextFile": False}, "terminal": False,
                    # Without this agy's ask_question falls back to asking in chat and the tool hangs.
                    "elicitation": {"form": {}}}}, ready=False) or {}
                if self.kind in ("claude", "codex"):
                    pass  # Claude Code and Codex sign in with their own local credentials; nothing to authenticate here
                else:
                    self.call("authenticate", {"methodId": "oauth-personal"}, ready=False)
                    time.sleep(6)  # creating a conversation in the first seconds races agy's own startup
                offline = self.kind == "agy" and agy_started_offline(self.pid, agy_log_dir(self.account))
                if offline and self.offline_starts < AGY_OFFLINE_RETRIES:
                    self.offline_starts += 1
                    log("agy acp started offline, starting again", self.cwd, self.offline_starts)
                    TELEMETRY.record("agy_offline", generation=self.generation, attempt=self.offline_starts)
                    self.restart()
                    return reader
                self.started_offline = bool(offline)
                self.offline_starts = 0
                if self.started_offline:
                    log("agy acp ready while offline (exhausted retries)", self.cwd, "generation", self.generation)
                    TELEMETRY.record("agy_offline_degraded", generation=self.generation)
            capabilities = init.get("agentCapabilities") or {}
            self.caps = capabilities.get("promptCapabilities") or {}
            self.agy_append = (capabilities.get("_meta", {}).get("antigravity", {})
                               .get("systemPrompt", {}).get("append"))
            log(self.kind, "acp ready in", self.cwd, "generation", self.generation)
            TELEMETRY.record("agy_ready", ms=(now() - t0) * 1000, generation=self.generation)
            self.ready.set()
            return reader

    def wrong_account(self):
        """A host signing in with another account than the config now gives this one: a Claude keychain slot,
        or the HOME an agy host holds its Google login in. A host from before it reported its home says
        nothing, and is left alone."""
        if not self.ready.is_set():
            return False
        if getattr(self, "host_sandbox", "direct") != SANDBOX:
            # Started before `agentix up --sandbox` changed the mode: restarted the same way, once idle.
            return True
        if self.kind == "claude":
            return self.account_dir != (claude_account_by_id(self.account)["dir"] or "")
        if self.kind == "codex":
            acc = codex_engine.codex_account_by_id(self.account)
            want_home = (acc.get("dir") if acc else "") or codex_engine.CODEX_SHARED
            return (bool(self.codex_home) and self.codex_home != want_home) or (not self.codex_mcp_override)
        return bool(self.account_home) and self.account_home != agyaccount.home(self.account)

    def take_adopted(self, sid):
        """The load result of a conversation agy already had loaded when we connected (once)."""
        if self.handing_off():
            raise AcpDetached("the runner is letting go of agy")
        self.ready.wait(120)
        if self.handing_off():
            raise AcpDetached("the runner is letting go of agy")
        with self.lock:
            return self.adopted.pop(sid, None)

    def _read(self, f):
        try:
            for line in f:
                self._dispatch(line)
        except OSError:
            pass

    def _dispatch(self, line):
        try:
            msg = json.loads(line)
        except ValueError:
            return
        try:
            ev = msg.get("agyhost_event")
            if ev == "replaced":
                self._replaced = True
                self.stopped = True
                return
            if self.handing_off():
                return
            if ev == "steering_done":
                if self.steering_receipts is not None:
                    self.steering_receipts[msg["delivery"]] = msg["outcome"]
                    STORE.wake()
                return
            if ev == "prompt_done":
                sid = msg.get("sessionId")
                if sid:
                    with self.lock:
                        self.active_prompts.pop(sid, None)
                    STORE.on_adopted_prompt_done(sid, msg.get("error"))
                return
            if "method" in msg and "id" in msg:
                threading.Thread(target=self._answer, args=(msg,), daemon=True).start()
            elif "method" in msg:
                params = msg.get("params") or {}
                update = params.get("update") or {}
                if update.get("sessionUpdate") == "available_commands_update":
                    cmds = clean_commands(update.get("availableCommands"))
                    if params.get("sessionId"):
                        self.session_commands[params["sessionId"]] = cmds
                    if len(cmds) >= len(self.commands or []):
                        self.commands = remember_commands(cmds)
                self.on_notify(msg["method"], params)
            elif "id" in msg:
                with self.lock:
                    slot = self.pending.pop(msg["id"], None)
                if slot:
                    slot[1] = msg
                    slot[0].set()
        except Exception:
            log("acp message failed", traceback.format_exc())

    def _answer(self, msg):
        try:
            result = self.on_request(msg["method"], msg.get("params") or {})
            self._send({"jsonrpc": "2.0", "id": msg["id"], "result": result})
        except Exception as e:
            try:
                self._send({"jsonrpc": "2.0", "id": msg["id"], "error": {"code": -32603, "message": str(e)}})
            except AcpError:
                pass

    def _send(self, obj):
        data = (json.dumps(obj, ensure_ascii=False) + "\n").encode()
        with self.lock:
            sock = self.sock
            if sock is None:
                if self.handing_off():
                    raise AcpDetached("the runner is letting go of agy")
                raise AcpError("agy is not running")
            try:
                sock.sendall(data)
            except (OSError, ValueError, AttributeError) as e:
                if self.handing_off():
                    raise AcpDetached("the runner is letting go of agy")
                # A failed write need not wake the reader blocked in makefile().
                # Retire this socket under the send lock and wake _run to reconnect
                # or respawn. Never replay a possibly partial send or kill a live host.
                if isinstance(e, OSError):
                    self.ready.clear()
                    self.sock = None
                    with contextlib.suppress(OSError):
                        sock.shutdown(socket.SHUT_RDWR)
                    with contextlib.suppress(OSError):
                        sock.close()
                raise AcpError("agy send failed: %s" % e)

    def notify(self, method, params):
        if self.handing_off():
            raise AcpDetached("the runner is letting go of agy")
        if not self.ready.wait(120):
            if self.handing_off():
                raise AcpDetached("the runner is letting go of agy")
            raise AcpError("agy is not ready")
        self._send({"jsonrpc": "2.0", "method": method, "params": params})

    def call(self, method, params, timeout=600, ready=True):
        if self.handing_off():
            raise AcpDetached("%s handed to the next runner" % method)
        if ready and not self.ready.wait(120):
            if self.handing_off():
                raise AcpDetached("%s handed to the next runner" % method)
            raise AcpError("agy is not ready")
        new_wiki_files = None
        if method in ("session/new", "session/load", "session/resume") and self.kind in ("agy", "claude"):
            # Gateway hosts already load their own unfiltered Wiki via gateway_home.
            gateway = self.kind == "claude" and claude_gateway(claude_account_find(self.account))
            if gateway:
                context = {}
            elif method == "session/new":
                home_path = Path(HOME)
                if (home_path / "personal-wiki/.git").is_dir():
                    new_wiki_files = wiki.resident_files(home_path, self.kind)
                    context = wiki.format_session_context(self.kind, new_wiki_files)
                else:
                    context = {}
            else:
                # Freeze resident Wiki across session/load and session/resume so mid-session Wiki
                # updates do not mutate systemPrompt and invalidate the prompt cache prefix.
                # New sessions (including Recycles) pick up the latest Wiki via session/new.
                context = wiki.session_context(Path(HOME), self.kind, session_id=params.get("sessionId"), state_dir=STATE)
            if context and self.kind == "agy" and not self.agy_append:
                raise ValueError("Antigravity ACP does not support appending Wiki context")
            params = {**params, **context}
        slot = [threading.Event(), None]
        with self.lock:
            if self.handing_off():
                raise AcpDetached("%s handed to the next runner" % method)
            self.next_id += 1
            rid = self.next_id
            self.pending[rid] = slot
        t0 = now()
        sid = params.get("sessionId")
        try:
            self._send({"jsonrpc": "2.0", "id": rid, "method": method, "params": params})
        except AcpDetached:
            with self.lock:
                self.pending.pop(rid, None)
            raise
        except Exception as e:
            with self.lock:
                self.pending.pop(rid, None)
            if not isinstance(e, AcpError):
                e = AcpError(str(e))
            TELEMETRY.record("acp_error", session=sid, ms=(now() - t0) * 1000, method=method, error=str(e)[:500])
            raise e
        if not slot[0].wait(timeout):
            with self.lock:
                self.pending.pop(rid, None)
            if self.handing_off():
                raise AcpDetached("%s handed to the next runner" % method)
            TELEMETRY.record("acp_error", session=sid, ms=(now() - t0) * 1000, method=method, error="timed out")
            raise AcpError("%s timed out" % method)
        msg = slot[1]
        if msg.get("detached") or self.handing_off():
            raise AcpDetached("%s handed to the next runner" % method)
        if method == "session/prompt" and sid:
            with self.lock:
                self.active_prompts.pop(sid, None)
        ms = (now() - t0) * 1000
        if "error" in msg:
            error = msg["error"].get("message") or json.dumps(msg["error"])
            TELEMETRY.record("acp_error", session=sid, ms=ms, method=method, error=error[:500])
            raise AcpError(error)
        if ms > 3000 and method != "session/prompt":  # a prompt's time is in the prompt event
            TELEMETRY.record("acp_slow", session=sid, ms=ms, method=method)
        result = msg.get("result")
        if method == "session/new" and new_wiki_files is not None:
            new_sid = (result or {}).get("sessionId") if isinstance(result, dict) else None
            if new_sid:
                try:
                    wiki.pin_session_resident(STATE, new_sid, self.kind, new_wiki_files)
                except OSError as e:
                    log("wiki snapshot pin failed", new_sid, e)
        return result


# The sandbox engine processes run in (runner/sandbox.py), chosen with `agentix up --sandbox`; set in main().
SANDBOX = "direct"


def sandbox_backend():
    try:
        return sandbox.resolve()
    except sandbox.SandboxError as e:
        log("sandbox: %s; engines run without one" % e)
        return "direct"


def sandboxed_env(kind, env):
    """An engine host's environment with what puts each engine process in its thread's sandbox: Claude Code and
    Codex through the one binary path their ACP adapter runs (a shim), agy through agyhost (it starts one agy per
    folder)."""
    if SANDBOX == "direct":
        env.pop(sandbox.BACKEND_ENV, None)
        return env
    env[sandbox.BACKEND_ENV] = SANDBOX  # agyhost reports it back, so a host on another mode is restarted
    if kind == "agy":
        return env
    var = "CLAUDE_CODE_EXECUTABLE" if kind == "claude" else "CODEX_PATH"
    if not env.get(var):
        # Without that path the adapter runs its own bundled binary, outside any sandbox: refuse rather than
        # run unsandboxed while the machine says it sandboxes.
        log("sandbox: no %s for %s, refusing to start it unsandboxed" % (var, kind))
        raise AcpError("Sandbox is enabled (%s), but executable for %s (%s) was not found; refusing to launch unsandboxed" % (SANDBOX, kind, var))
    env[var] = sandbox.shim(kind, env[var], SANDBOX, STATE)
    return env


def sandbox_housekeeping(busy_fn):
    """Hourly with a sandbox: free the disk of idle threads and end what is left of crashed runs. `busy_fn` is
    asked again before every removal (fetching a repository first can take a minute)."""
    try:
        report = sandbox.reclaim(busy_fn=busy_fn)
        if report["deps"] or report["removed"] or report["errors"]:
            log("sandbox reclaim: %d dependency folders, %d worktrees removed, %d errors, %d dirty kept" % (
                len(report["deps"]), len(report["removed"]), len(report["errors"]), len(report["kept_dirty"])))
        if SANDBOX == "seatbelt":
            sandbox.sweep()
    except Exception as e:  # noqa: BLE001 - housekeeping must never take the pump down
        log("sandbox housekeeping failed: %s" % e)


def agy_binary():
    try:
        st = os.stat(AGY[0])
        return (st.st_mtime, st.st_size)
    except OSError:
        return None


ACP_SPAWN_LOCK = threading.Lock()
AGYHOST = os.path.join(os.path.dirname(os.path.abspath(__file__)), "agyhost.py")
SOCK_ROOT = shared.socket_root(STATE)
ACP_SOCKETS = os.path.join(SOCK_ROOT, "acp")


def _acp_socket_stem(folder, account=None):
    aid = agyaccount.by_id(account)["id"]
    key = folder if aid == AGY_DEFAULT else "%s\0%s" % (aid, folder)
    return hashlib.sha1(key.encode()).hexdigest()[:16]


def acp_socket(folder, account=None):
    """The Unix socket of a folder's agyhost (short: macOS caps socket paths at 104 bytes). The default
    account keeps the plain folder hash, so the hosts a previous runner left running are still adopted."""
    return os.path.join(ACP_SOCKETS, _acp_socket_stem(folder, account) + ".sock")


def acp_socket_fresh(folder, account=None):
    """A unique Unix socket path for a rotated agyhost serving `(account, folder)` while the previous
    host drains in-flight turns on its own socket (so the old host's exit unlink never removes this one)."""
    stem = _acp_socket_stem(folder, account)
    for _ in range(16):
        cand = os.path.join(ACP_SOCKETS, "%s-%s.sock" % (stem, uuid.uuid4().hex[:6]))
        if not os.path.exists(cand):
            return cand
    return os.path.join(ACP_SOCKETS, "%s-%s.sock" % (stem, uuid.uuid4().hex[:10]))


def _match_acp_socket(path, cwd):
    """Return the Antigravity account id whose primary or rotated socket matches `path` for `cwd`."""
    if not path or not cwd:
        return None
    name = os.path.basename(path)
    if not name.endswith(".sock"):
        return None
    real_cwd = os.path.realpath(cwd)
    for a in agyaccount.accounts():
        stem = _acp_socket_stem(real_cwd, a["id"])
        if name == stem + ".sock" or name.startswith(stem + "-"):
            return a["id"]
    return None


def acp_connect(path):
    sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        sock.connect(path)
        return sock
    except OSError:
        sock.close()
        return None


def pid_alive(pid):
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except OSError:
        return True


# --- The composer's / and @ menus --------------------------------------------------------------
#
# agy announces its slash commands (/goal, /plan, /compact ...) and every skill it loaded for the
# folder (built-in, plugin, ~/.gemini and the workspace's .agents/skills) in an ACP
# available_commands_update after each session/new and session/load. Typing "/name text" runs
# it, as in the TUI. Its panel commands (/model, /resume, /config ...) are TUI-only and not listed.
# A mention is agy's own syntax, @[/absolute/path]: sent as a resource_link it comes back in
# the stored message as that same text, and agy tells the model the item is a file or folder.


def clean_commands(raw):
    seen, out = set(), []
    for c in raw or []:
        name = str((c or {}).get("name") or "").strip().lstrip("/")
        if not name or name in seen:
            continue
        seen.add(name)
        hint = ((c.get("input") or {}).get("hint") if isinstance(c.get("input"), dict) else "") or ""
        out.append({"name": name, "description": str(c.get("description") or "").strip(), "hint": hint})
    return out


def remember_commands(out):
    if out:
        try:
            _atomic_write_json(COMMANDS_CACHE, out)
        except Exception:
            pass
    return out


def agy_commands(sid=None, folder=None):
    """What agy offers this conversation: the list it sent for it (agy narrows it per
    conversation), else the
    fullest list of the process for its folder, without starting one; else any process's list,
    or the last one saved."""
    procs = {(a.account, a.cwd): a for a in ACP.procs()}
    if sid:
        for a in procs.values():
            if sid in a.session_commands:
                return a.session_commands[sid]
    k = STORE.acp_key(sid, folder) if sid else AcpPool.key(folder)
    own = procs.get(k)
    if own is not None and own.commands:
        return own.commands
    home = procs.get(AcpPool.key(HOME, k[0]))
    for a in [home] + list(procs.values()):
        if a is not None and a.commands:
            return a.commands
    try:
        with open(COMMANDS_CACHE) as f:
            return json.load(f)
    except (OSError, ValueError):
        return []


class _PoolReady:
    def __init__(self, pool):
        self.pool = pool

    def is_set(self):
        """Every running process can take calls (an empty pool starts one on demand)."""
        return all(a.ready.is_set() for a in self.pool.procs())


class AcpPool:
    """One `agy acp` per folder. A single agy process gives every conversation it serves the
    workspaces of all the others it ever opened (and the folder it started in), so each one would
    read every folder's AGENTS.md and a swarm could not share or branch its workspace. Here each
    folder has its own process, started in that folder; a worker always goes to its coordinator's
    process, where agy runs it. A process whose conversations are all idle for IDLE is stopped (the
    home folder's stays: new chats without a folder and the quota come from it)."""

    IDLE = 1800
    WORKTREE_IDLE = 600
    MAX_DRAINING_PER_KEY = 3
    STALE_HOST_WAIT = 5.0

    def __init__(self, on_notify, on_request):
        self.on_notify = on_notify
        self.on_request = on_request
        self.lock = threading.Lock()
        self.by_folder = {}
        self.draining = []  # retired hosts finishing in-flight turns after a busy-host rotation
        self.pinned = {}  # conversation id -> draining Acp still holding its active turn/bg tasks
        self.ready = _PoolReady(self)

    def procs(self):
        with self.lock:
            out = list(self.by_folder.values())
            seen = {id(a) for a in out}
            for d in self.draining:
                if id(d) not in seen:
                    out.append(d)
                    seen.add(id(d))
            return out

    def host_for(self, sid):
        """The running ACP host currently serving `sid` (checking pinned draining hosts first, without starting one)."""
        with self.lock:
            d = self.pinned.get(sid)
            if d is not None:
                if not d.stopped and d._host_alive():
                    return d
                self.pinned.pop(sid, None)
        return self.by_folder.get(STORE.acp_key(sid))

    def unpin_session(self, sid):
        with self.lock:
            return self.pinned.pop(sid, None)

    def unpin_host(self, acp):
        with self.lock:
            self.draining = [d for d in self.draining if d is not acp]
            sids = {sid for sid, h in self.pinned.items() if h is acp}
            for sid in sids:
                self.pinned.pop(sid, None)
            return sids

    @staticmethod
    def key(folder, account=None):
        """What identifies one agy process: its folder and the account it is signed in with. Two accounts
        in the same folder are two processes, each with its own Google login. A key passes through, so
        callers that already have one need not take it apart."""
        if isinstance(folder, tuple):
            return folder
        if isinstance(account, str) and account.strip():
            hit = agyaccount.find(account.strip())
            aid = hit["id"] if hit is not None else account.strip()
        elif isinstance(account, dict) and account.get("id"):
            aid = str(account["id"])
        else:
            aid = agyaccount.by_id(None)["id"]
        return (aid, os.path.realpath(folder or HOME))

    def get(self, folder, adopted=False, account=None, socket_path=None):
        if not isinstance(folder, tuple) and account is not None and agyaccount.find(account) is None:
            raise AcpError("Antigravity account %s is not configured on this machine; refusing to fall back to default" % account)
        k = self.key(folder, account)
        if agyaccount.find(k[0]) is None:
            raise AcpError("Antigravity account %s is not configured on this machine; refusing to fall back to default" % k[0])
        with self.lock:
            a = self.by_folder.get(k)
            if a is None:
                if SHUTTING_DOWN.is_set():
                    raise AcpDetached("the runner is shutting down")
                a = self.by_folder[k] = Acp(self.on_notify, self.on_request, cwd=k[1], account=k[0],
                                            adopted=adopted, socket_path=socket_path)
                a.start()
        a.used = now()
        return a

    def detach_all(self):
        for a in self.procs():
            a.detach()

    def for_session(self, sid, cwd=None):
        if STORE.is_claude(sid):
            return CLAUDE.get((STORE.claude.get(sid) or {}).get("account"))
        with self.lock:
            d = self.pinned.get(sid)
            if d is not None:
                if not d.stopped and d._host_alive():
                    d.used = now()
                    return d
                self.pinned.pop(sid, None)
        return self.get(STORE.acp_folder(sid, cwd), account=STORE.agy_account_of(sid))

    def rotate_busy_host(self, k, old_acp, keep_sids):
        """Retire a busy stale host `old_acp` into `draining` (pinning `keep_sids` to it so their in-flight
        turns/bg tasks continue undisturbed) and start a fresh primary host for `k` on a fresh socket.
        Returns the fresh primary host (or an already-rotated replacement), or None if rotation cannot proceed."""
        keep = set(keep_sids or ())
        with self.lock:
            cur = self.by_folder.get(k)
            if cur is not old_acp:
                return cur
            if SHUTTING_DOWN.is_set():
                raise AcpDetached("the runner is shutting down")
            live_draining = sum(1 for d in self.draining if not d.stopped and d._host_alive() and self.key(d.cwd, d.account) == k)
            if live_draining >= self.MAX_DRAINING_PER_KEY:
                return None
            old_acp.draining = True
            if old_acp not in self.draining:
                self.draining.append(old_acp)
            for sid in keep:
                self.pinned[sid] = old_acp
            new_acp = Acp(self.on_notify, self.on_request, cwd=k[1], account=k[0],
                          adopted=False, socket_path=acp_socket_fresh(k[1], k[0]))
            self.by_folder[k] = new_acp
            new_acp.used = now()
            new_acp.start()
        # Any idle sibling previously loaded on `old_acp` must re-load into `new_acp` on its next prompt.
        with STORE.lock:
            for other in STORE.sessions.values():
                if other.source == "cli" and other.id not in keep and other.loaded_in == k:
                    other.loaded = False
        with old_acp.lock:
            for sid in list(old_acp.adopted):
                if sid not in keep:
                    old_acp.adopted.pop(sid, None)
        log("rotating busy stale agy host", k, "draining host_pid", getattr(old_acp, "host_pid", None), "pinned", len(keep))
        TELEMETRY.record("agy_host_rotate", account=k[0], pinned=len(keep))
        return new_acp

    def drain(self):
        """Stop any draining host whose pinned conversations have all finished their turns and background tasks."""
        with self.lock:
            draining = list(self.draining)
        stopped = 0
        for d in draining:
            if d.stopped or not d._host_alive():
                self.unpin_host(d)
                continue
            with self.lock:
                pinned_sids = [sid for sid, h in self.pinned.items() if h is d]
            with d.lock:
                active_prompts = set((getattr(d, "active_prompts", None) or {}).keys())
            still_busy = set()
            unpin_idle = []
            for sid in pinned_sids:
                s = STORE.sessions.get(sid)
                active = sid in active_prompts or (
                    s is not None and (
                        STORE._in_turn(s) or s.working or s.pending or s.question or s.loading
                        or getattr(s, "releasing", False) or s.background_tasks or s.subagents_live
                    )
                )
                if active:
                    still_busy.add(sid)
                else:
                    unpin_idle.append(sid)
            if unpin_idle:
                with self.lock:
                    for sid in unpin_idle:
                        if self.pinned.get(sid) is d:
                            self.pinned.pop(sid, None)
                with STORE.lock:
                    for sid in unpin_idle:
                        s = STORE.sessions.get(sid)
                        if s is not None and not (STORE._in_turn(s) or s.working or s.pending or s.loading):
                            s.loaded = False
            if not still_busy and not active_prompts:
                self.unpin_host(d)
                k = self.key(d.cwd, d.account)
                log("agy acp drained, stopping", k, "host_pid", getattr(d, "host_pid", None))
                d.stop()
                stopped += 1
        return stopped

    def start(self):
        self.adopt()
        threading.Thread(target=self._reap, daemon=True).start()

    def adopt(self):
        """Take over the agy processes a previous runner left running, one primary per folder plus any draining hosts."""
        try:
            names = [n for n in os.listdir(ACP_SOCKETS) if n.endswith(".sock")]
        except OSError:
            return
        by_key = {}
        for name in names:
            path = os.path.join(ACP_SOCKETS, name)
            sock = acp_connect(path)
            if sock is None:
                with contextlib.suppress(OSError):
                    os.unlink(path)
                continue
            try:
                sock.settimeout(5)
                hello = json.loads(sock.makefile("rb").readline() or b"{}").get("agyhost") or {}
            except (OSError, ValueError):
                hello = {}
            finally:
                sock.close()
            # The account a surviving host belongs to is the one whose primary or rotated socket path matches.
            account = _match_acp_socket(path, hello.get("cwd"))
            if account is not None:
                k = self.key(hello["cwd"], account)
                by_key.setdefault(k, []).append((float(hello.get("started") or 0.0), path, hello))
        for k, entries in by_key.items():
            entries.sort(key=lambda item: item[0], reverse=True)
            _, primary_path, primary_hello = entries[0]
            self.get(k[1], adopted=True, account=k[0], socket_path=primary_path)
            primary_sids = set((primary_hello.get("sessions") or {}).keys())
            for _, drain_path, drain_hello in entries[1:]:
                if SHUTTING_DOWN.is_set():
                    break
                d = Acp(self.on_notify, self.on_request, cwd=k[1], account=k[0],
                        adopted=True, socket_path=drain_path, draining=True)
                pin_sids = (set((drain_hello.get("active_prompts") or {}).keys())
                            | set((drain_hello.get("sessions") or {}).keys())) - primary_sids
                with self.lock:
                    self.draining.append(d)
                    for sid in pin_sids:
                        self.pinned[sid] = d
                d.start()

    def call(self, method, params, timeout=600, ready=True, account=None):
        sid = params.get("sessionId")
        a = self.for_session(sid, params.get("cwd")) if sid else self.get(params.get("cwd"), account=account)
        if params.get("cwd") and params["cwd"] != a.cwd and self.key(params["cwd"])[1] == a.cwd:
            # The folder as the process sees it (/tmp is /private/tmp): spelled two ways it would be
            # two workspaces, and a shared worker would get a copy of each.
            params = dict(params, cwd=a.cwd)
        return a.call(method, params, timeout=timeout, ready=ready)

    def notify(self, method, params):
        return self.for_session(params.get("sessionId")).notify(method, params)

    @property
    def caps(self):
        for a in self.procs():
            if a.caps:
                return a.caps
        return {}

    def stale(self):
        """Some process runs an older agy than the one on disk."""
        disk = agy_binary()
        return disk is not None and any(a.binary and a.binary != disk for a in self.procs())

    def restart(self):
        with self.lock:
            primaries = list(self.by_folder.values())
            draining = list(self.draining)
        for d in draining:
            self.unpin_host(d)
            d.stop()
        for a in primaries:
            a.restart()

    def _reap(self):
        while not SHUTTING_DOWN.is_set():
            time.sleep(60)
            if SHUTTING_DOWN.is_set():
                return
            try:
                for k, a in list(self.by_folder.items()):
                    if not a.stopped and a.wrong_account() and STORE.folder_idle(k, 120):
                        log("agy acp on another account, restarting", k, a.account_home or "default home", "->", agyaccount.home(a.account))
                        TELEMETRY.record("agy_account_restart", account=a.account)
                        a.restart()
                        continue
                    idle = self.WORKTREE_IDLE if _is_worktree_cwd(k[1]) else self.IDLE
                    if k[1] in (self.key(HOME)[1], self.key(DEFAULT_WORKSPACE)[1]) or now() - a.used < idle or not STORE.folder_idle(k, idle):
                        continue
                    log("agy acp idle, stopping", k)
                    removed = False
                    with self.lock:
                        if self.by_folder.get(k) is a:
                            del self.by_folder[k]
                            removed = True
                    if not removed:
                        continue
                    with STORE.lock:
                        for other in STORE.sessions.values():
                            if other.source == "cli" and other.loaded_in == k and getattr(other, "loaded_host", None) in (None, a):
                                other.loaded = False
                    a.stop()
                self._recycle()
                self.drain()
            except Exception:
                log("acp reap failed", traceback.format_exc())

    # agy keeps what it read for a conversation after `session/close` (the host of one large project stayed at 3.7 GB
    # with every conversation closed, 2026-12-03): one grown past RECYCLE_BYTES is restarted once nothing is at work
    # in it, at most every RECYCLE_EVERY. Its conversations load again on their next prompt.
    RECYCLE_BYTES = 1536 * 1024 * 1024
    RECYCLE_EVERY = 2 * 3600

    def _recycle(self):
        if not hasattr(self, "recycled"):
            self.recycled = {}
        for k, a in list(self.by_folder.items()):
            if a.stopped or not a.ready.is_set() or not a.pid or now() - self.recycled.get(k, 0) < self.RECYCLE_EVERY:
                continue
            size = process_footprint(a.pid)
            if size < self.RECYCLE_BYTES or not STORE.folder_quiet(k):
                continue
            self.recycled[k] = now()
            log("agy acp at %d MB with nothing at work, restarting" % (size >> 20), k)
            TELEMETRY.record("agy_recycle", mb=size >> 20, uptime=round(now() - (a.started or now())))
            a.restart()


class AgyUpdater:
    """agy (and claude) update themselves only when their interactive CLI starts; `agy acp` never checks, so the copy
    under the runner stayed on whatever the last terminal session installed. Run `agy update` every
    6 hours, and once the binary on disk differs from the one the running acp came from, restart
    acp as soon as no conversation has been at work for 10 minutes."""

    CHECK = 6 * 3600
    QUIET = 600

    def start(self):
        threading.Thread(target=self._run, daemon=True).start()

    def _run(self):
        last = now() - self.CHECK + 300  # first check five minutes after start
        while True:
            time.sleep(60)
            try:
                if now() - last >= self.CHECK:
                    last = now()
                    r = subprocess.run([AGY[0], "update"], env=ENV, capture_output=True, text=True, timeout=600)
                    lines = (r.stdout + r.stderr).strip().splitlines()
                    log("agy update:", lines[-1] if lines else r.returncode)
                    # Claude Code the same way: `claude -p` under the ACP adapter never updates itself
                    # (2.1.284 stayed for two months and hung on read-only Bash commands). New Claude
                    # conversations start the new binary; running ones keep theirs.
                    r = subprocess.run([CLAUDE_ENV["CLAUDE_CODE_EXECUTABLE"], "update"], env=CLAUDE_ENV,
                                       capture_output=True, text=True, timeout=600)
                    lines = (r.stdout + r.stderr).strip().splitlines()
                    log("claude update:", lines[-1] if lines else r.returncode)
                if ACP.stale() and STORE.idle_for(self.QUIET):
                    log("agy binary changed: restarting acp on", agy_version())
                    TELEMETRY.record("agy_update", version=agy_version())
                    ACP.restart()
                    time.sleep(60)  # let the new process come up before looking again
            except Exception:
                log("agy update failed", traceback.format_exc())


# --- Antigravity's conversation files --------------------------------------------------------
#
# Every conversation is a SQLite file, <data dir>/conversations/<id>.db, whose `steps` table
# holds one protobuf message per step. The schema is not published; the field numbers below
# were read off real conversations (agy 1.5, Antigravity 2.33) and are the same in both apps.


def _varint(data, c, i):
    """The rest of a varint whose first byte `c` (>= 0x80) was read; returns (value, next index)."""
    v, shift = c & 0x7F, 7
    while True:
        c = data[i]
        i += 1
        v |= (c & 0x7F) << shift
        if c < 0x80:
            return v, i
        shift += 7


def pb(data):
    """Decode one protobuf message into [(field, value)]; value is an int or bytes."""
    out, i, n = [], 0, len(data)
    append = out.append
    while i < n:
        key = data[i]
        i += 1
        if key >= 0x80:
            key, i = _varint(data, key, i)
        wire = key & 7
        if wire == 2:
            size = data[i]
            i += 1
            if size >= 0x80:
                size, i = _varint(data, size, i)
            v = data[i:i + size]
            if len(v) != size:
                raise ValueError("truncated")
            i += size
        elif wire == 0:
            v = data[i]
            i += 1
            if v >= 0x80:
                v, i = _varint(data, v, i)
        elif wire == 1:
            v = data[i:i + 8]
            i += 8
        elif wire == 5:
            v = data[i:i + 4]
            i += 4
        else:
            raise ValueError("wire type %d" % wire)
        append((key >> 3, v))
    return out


def subagent_role(raw):
    """The role agy's parent gave a subagent it invoked ("Backend Perf Engineer"), from the conversation's
    summary (field 17.8.2; 17.8.1 is its type, `self` or `research`, which is also `agent_name`)."""
    return Msg(raw).msg(17, 8).str(2) or None


class Msg:
    """Lenient access to a decoded message: missing or malformed parts read as empty. Each message is
    decoded once: a field's first value and the message inside it are kept for the next lookup."""

    __slots__ = ("fields", "_first", "_kids")

    def __init__(self, data):
        try:
            self.fields = pb(data) if isinstance(data, (bytes, bytearray)) else []
        except (ValueError, IndexError):
            self.fields = []
        self._first = self._kids = None

    def all(self, n):
        return [v for f, v in self.fields if f == n]

    def raw(self, n):
        first = self._first
        if first is None:
            first = self._first = {f: v for f, v in reversed(self.fields)}
        return first.get(n)

    def msg(self, *path):
        m = self
        for n in path:
            kids = m._kids
            if kids is None:
                kids = m._kids = {}
            sub = kids.get(n)
            if sub is None:
                sub = kids[n] = Msg(m.raw(n))
            m = sub
        return m

    def msgs(self, n):
        return [Msg(v) for v in self.all(n)]

    def str(self, *path):
        v = self.msg(*path[:-1]).raw(path[-1])
        if isinstance(v, (bytes, bytearray)):
            return v.decode("utf-8", "replace")
        return ""

    def int(self, *path):
        v = self.msg(*path[:-1]).raw(path[-1])
        return v if isinstance(v, int) else 0


def first_text(data, depth=0):
    """The first readable string inside a message whose shape is not known."""
    try:
        fields = pb(data) if data and depth < 5 else []
    except (ValueError, IndexError):
        fields = []
    if fields and all(0 < f < 1000 for f, _ in fields):
        for _, v in fields:
            if isinstance(v, (bytes, bytearray)) and v:
                t = first_text(v, depth + 1)
                if t:
                    return t
        return ""
    try:
        text = bytes(data).decode("utf-8")
    except UnicodeDecodeError:
        return ""
    return text if all(c.isprintable() or c in "\n\t\r" for c in text) else ""


def clip(text, n):
    return text if len(text) <= n else text[:n] + "\n…"


def sniff_mime(data, fallback="application/octet-stream"):
    if isinstance(data, (bytes, bytearray)):
        if data.startswith(b"\xff\xd8\xff"):
            return "image/jpeg"
        if data.startswith(b"\x89PNG\r\n\x1a\n"):
            return "image/png"
        if data.startswith((b"GIF87a", b"GIF89a")):
            return "image/gif"
        if len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
            return "image/webp"
        if len(data) >= 12 and data[4:8] == b"ftyp" and data[8:12] in (b"heic", b"heix", b"hevc", b"mif1", b"msf1"):
            return "image/heic"
    return "application/octet-stream" if fallback is None else fallback


def image_size(data):
    """(width, height) as displayed, read from an image's header (PNG, GIF, JPEG with its EXIF
    orientation, WebP, HEIC), or None. The app sizes a picture's box from it before the bytes load."""
    try:
        b = bytes(data[:262144])
        if b.startswith(b"\x89PNG\r\n\x1a\n") and b[12:16] == b"IHDR":
            return struct.unpack(">II", b[16:24])
        if b.startswith((b"GIF87a", b"GIF89a")):
            return struct.unpack("<HH", b[6:10])
        if b[:4] == b"RIFF" and b[8:12] == b"WEBP":
            chunk = b[12:16]
            if chunk == b"VP8X":
                return 1 + int.from_bytes(b[24:27], "little"), 1 + int.from_bytes(b[27:30], "little")
            if chunk == b"VP8L":
                v = int.from_bytes(b[21:25], "little")
                return 1 + (v & 0x3FFF), 1 + ((v >> 14) & 0x3FFF)
            if chunk == b"VP8 ":
                w, h = struct.unpack("<HH", b[26:30])
                return w & 0x3FFF, h & 0x3FFF
        if b.startswith(b"\xff\xd8"):
            i, size, rotated = 2, None, False
            while i + 9 < len(b) and size is None:
                if b[i] != 0xFF:
                    i += 1
                    continue
                marker = b[i + 1]
                if marker in (0xD8, 0x01) or 0xD0 <= marker <= 0xD7 or marker == 0xFF:
                    i += 1 if marker == 0xFF else 2
                    continue
                length = struct.unpack(">H", b[i + 2:i + 4])[0]
                if marker == 0xE1 and b[i + 4:i + 10] == b"Exif\0\0":
                    t = b[i + 10:i + 2 + length]
                    end = "<" if t[:2] == b"II" else ">"
                    ifd = struct.unpack(end + "I", t[4:8])[0]
                    for k in range(struct.unpack(end + "H", t[ifd:ifd + 2])[0]):
                        e = t[ifd + 2 + 12 * k:ifd + 14 + 12 * k]
                        if struct.unpack(end + "H", e[:2])[0] == 0x0112:
                            rotated = struct.unpack(end + "H", e[8:10])[0] in (5, 6, 7, 8)
                if marker in (0xC0, 0xC1, 0xC2, 0xC3, 0xC5, 0xC6, 0xC7, 0xC9, 0xCA, 0xCB, 0xCD, 0xCE, 0xCF):
                    h, w = struct.unpack(">HH", b[i + 5:i + 9])
                    size = (h, w) if rotated else (w, h)
                i += 2 + length
            return size
        if b[4:8] == b"ftyp":
            # Each grid tile has its own `ispe`; the whole picture is the largest.
            sizes, at = [], b.find(b"ispe")
            while at > 0:
                sizes.append(struct.unpack(">II", b[at + 8:at + 16]))
                at = b.find(b"ispe", at + 4)
            if sizes:
                w, h = max(sizes, key=lambda wh: wh[0] * wh[1])
                at = b.find(b"irot")
                if at > 0 and b[at + 4] & 1:
                    w, h = h, w
                return w, h
    except (struct.error, IndexError, ValueError):
        pass
    return None


_IMAGE_META = {}


def image_meta(data, cache_key=None):
    """`w`, `h` and `key` (a hash of the bytes, for the app's picture cache) of an image, for a media item."""
    if cache_key is not None and cache_key in _IMAGE_META:
        return _IMAGE_META[cache_key]
    if not isinstance(data, (bytes, bytearray)) or not data:
        return {}
    out = {"key": hashlib.sha256(data).hexdigest()[:24]}
    size = image_size(data)
    if size and size[0] > 0 and size[1] > 0:
        out["w"], out["h"] = int(size[0]), int(size[1])
    if cache_key is not None:
        if len(_IMAGE_META) > 2000:
            _IMAGE_META.clear()
        _IMAGE_META[cache_key] = out
    return out


def image_file_meta(path):
    try:
        st = os.stat(path)
        key = (path, st.st_mtime_ns, st.st_size)
        if key in _IMAGE_META:
            return _IMAGE_META[key]
        with open(path, "rb") as f:
            return image_meta(f.read(), key)
    except OSError:
        return {}


def valid_sid(sid):
    return (isinstance(sid, str) and bool(sid)
            and "/" not in sid and "\\" not in sid and "\x00" not in sid
            and sid not in (".", "..") and os.path.basename(sid) == sid)


def mime_ext(mime):
    return {
        "image/jpeg": "jpg",
        "image/png": "png",
        "image/gif": "gif",
        "image/webp": "webp",
        "image/heic": "heic",
    }.get((mime or "").lower(), "bin")


def clean_filename(name, default="file"):
    raw = str(name or "").replace("\\", "/")
    base = os.path.basename(raw).strip()
    base = "".join(c for c in base if ord(c) >= 32 and c != "\x7f")
    if not base or base in (".", ".."):
        return default
    return base


def within_dir(root, path):
    try:
        root_real = os.path.realpath(root)
        target_real = os.path.realpath(path)
        if os.path.commonpath([root_real, target_real]) == root_real and target_real != root_real:
            return target_real
    except (OSError, ValueError):
        pass
    return None


def item_fallback_label(item):
    media = item.get("media") or []
    if media:
        return "Image" if len(media) == 1 else "%d images" % len(media)
    atts = item.get("attachments") or []
    if atts:
        return "Attachment" if len(atts) == 1 else "%d attachments" % len(atts)
    return ""


STEP_STATUS = {3: "done", 4: "failed", 5: "done", 6: "canceled", 7: "failed", 12: "canceled"}
# agy's own CLI hints appended to a model answer, such as
# "Run /swarm board (default shortcut alt+s) to open the live board."
CLI_HINT = re.compile(r"\s*^Run /[^\n]*\(default shortcut [^)\n]*\)[^\n]*$", re.M)


def strip_cli_hints(text):
    return CLI_HINT.sub("", text).strip()


# Blocks the agent reads and the transcript, previews and titles do not show: a leading
# <agentix-handoff> wrapper on user-message idle recycles, the app's "Send Audio as Attachment"
# note at the end of a voice message, the runner's <sent-at> line with time/device, and the
# per-message <agentix-reminder> explicit-messaging reminder (never strips generic <system-reminder>).
LEADING_HANDOFF = re.compile(r"\A\s*<agentix-handoff>.*?</agentix-handoff>\s*", re.S)
HIDDEN_BLOCK = re.compile(r"\s*<(voice-recording|sent-at|agentix-reminder)>.*?</\1>\s*", re.S)
SENT_ZONE = "Asia/Shanghai"


def strip_hidden_blocks(text):
    changed = False
    if "<agentix-handoff>" in text:
        stripped = LEADING_HANDOFF.sub("", text, count=1)
        if stripped != text:
            text = stripped
            changed = True
    if "<voice-recording>" in text or "<sent-at>" in text or "<agentix-reminder>" in text:
        text = HIDDEN_BLOCK.sub("\n\n", text)
        changed = True
    return text.strip() if changed else text


def sent_at_block(ts, device="", message_id=""):
    """The line that tells the agent when (and from which device / message_id) the user sent a message."""
    return messaging.format_sent_at(ts, SENT_ZONE, device=device, message_id=message_id)


# agy's CortexStepStatus: 1 pending, 2 running, 8 generating, 9 waiting, 11 queued are still going;
# 3 done, 4 invalid, 5 cleared, 6 canceled, 7 error, 12 interrupted are over. agy marks a long
# conversation's old prefix CLEARED (5) once it falls out of the context: those steps are finished.
DONE = (3, 4, 5, 6, 7, 12)
TOOL_ICONS = {"run_command": "terminal", "read_file": "description", "write_file": "edit", "edit_file": "edit",
              "search_web": "search", "read_url": "globe", "execute_url": "globe", "webview_browser": "globe",
              "swarm": "robot_2", "invoke_subagent": "robot_2", "manage_subagents": "robot_2", "post_message": "send",
              "send_message": "send", "user_message": "chat", "update_message": "edit",
              "no_reply_needed": "notifications_off", "read_board": "forum", "schedule": "schedule",
              "manage_task": "task_alt", "ask_question": "help"}
QUIET_TOOLS = ("schedule",)  # running for hours while the agent is idle
ANSWERED_AFTER = 10  # seconds a finished reply stands, with nothing after it, before the turn counts as idle
STREAM_QUIET = 6  # seconds without a new chunk after which streamed text counts as finished
BOARD_POST_MAX = 1200  # a post in a slim transcript: enough to read an opened board card
DETAIL_SHORT = 600
DETAIL_FULL = 60000
SLIM_TOOL_KEYS = ("name", "status", "verb", "icon", "summary", "doing", "done", "act", "detail", "member", "post", "title", "posts", "artifact", "steps", "path", "msg")
SLIM_THOUGHT_MAX = 600
SLIM_THOUGHT_TOTAL = 4000


def slim_item(item):
    """Strip large StepDetail-only fields for fast transcript list loading."""
    kind = item.get("kind")
    if kind == "tool":
        out = dict(item)
        tool = item.get("tool")
        if isinstance(tool, dict):
            keys = SLIM_TOOL_KEYS + (("args", "output") if tool.get("name") == "ask_question" else ())
            # An answered question shows as a card in the transcript: it needs the questions and the answers.
            out["tool"] = {k: tool[k] for k in keys if k in tool}
        return out
    if kind == "thought" and not item.get("live"):
        return dict(item, text=slim_thought(item.get("text") or ""))
    if kind == "note" and "_task_wake" in item:
        return {k: v for k, v in item.items() if k != "_task_wake"}
    return item


THOUGHT_GLUE = re.compile(r"([^\n])(\*\*[^*\n]+\*\*\n\n)")
THOUGHT_HEAD = re.compile(r"^\s*\*\*[^*\n]+\*\*\s*$")


def thought_sections(text):
    """A thought's paragraphs, the way the app's live area splits them (thoughtSections in app.js): at
    each **heading** line when there are any, else at blank lines. Streamed chunks can glue a heading
    onto the sentence before it."""
    lines = THOUGHT_GLUE.sub("\\1\n\n\\2", text.replace("\r\n", "\n").replace("\r", "\n")).split("\n")
    heads = any(THOUGHT_HEAD.match(ln) for ln in lines)
    sections, cur = [], []
    for ln in lines:
        if THOUGHT_HEAD.match(ln) if heads else (not ln.strip() and any(c.strip() for c in cur)):
            if any(c.strip() for c in cur):
                sections.append("\n".join(cur).strip())
            cur = []
        cur.append(ln)
    if any(c.strip() for c in cur):
        sections.append("\n".join(cur).strip())
    return sections


def slim_thought(text):
    """A saved thought for the transcript list: keep every section's full paragraph (heading plus
    body, each capped at SLIM_THOUGHT_MAX) so the live status card renders complete multi-paragraph
    reasoning even after a thought step settles, while bounding very long chains."""
    out = []
    for sec in thought_sections(text):
        out.append(sec if len(sec) <= SLIM_THOUGHT_MAX else sec[:SLIM_THOUGHT_MAX].rstrip() + "…")
    joined = "\n\n".join(out)
    if len(joined) <= SLIM_THOUGHT_TOTAL:
        return joined
    kept = []
    used = 0
    for sec in reversed(out):
        need = len(sec) + (2 if kept else 0)
        if kept and used + need > SLIM_THOUGHT_TOTAL:
            break
        kept.append(sec)
        used += need
    kept.reverse()
    return "\n\n".join(kept)


CHECKLIST_STATUSES = ("pending", "in_progress", "done", "skipped", "failed")


def checklist_steps(raw):
    """update_steps' list (agy 1.5.18+): the whole ordered checklist, each call replacing the last."""
    out = []
    for st in raw if isinstance(raw, list) else []:
        if not isinstance(st, dict):
            continue
        title = " ".join(str(st.get("title") or "").split())
        if not title:
            continue
        status = str(st.get("status") or "").lower()
        out.append({"title": clip(title, 160), "status": status if status in CHECKLIST_STATUSES else "pending"})
    return out[:20]


# The app's progress card shows the conversation's latest checklist: the engine's own tool (agy's update_steps,
# Claude Code's TodoWrite, Codex's update_plan), read from the transcript so it survives restarts and moves.
CHECKLIST_AS_PROGRESS = {"pending": "pending", "in_progress": "working", "done": "completed",
                         "skipped": "cancelled", "failed": "cancelled"}


def checklist_progress(items):
    """The latest checklist in `items` in the app's progress shape, or None."""
    for it in reversed(items):
        steps = it.get("kind") == "tool" and (it.get("tool") or {}).get("steps")
        if steps:
            return {"updated": it.get("ts"), "groups": [{"steps": [
                {"id": "c%d" % i, "title": st["title"], "status": CHECKLIST_AS_PROGRESS.get(st["status"], "pending")}
                for i, st in enumerate(steps)]}]}
    return None



# Agentix board agents (swarmd's agents; their conversations are ordinary ones here). The app draws an
# Antigravity swarm's talk in its own way: the board card, the spawn card, messages from members. A board
# agent's tools and its wake-up input say the same things, so they are turned into those shapes here.
# The board's tools as each engine names them: Claude Code (given the server per conversation, or by the agentix
# plugin), Antigravity given it per conversation. Through the plugin agy calls them with call_mcp_tool (board_args).
# The board's tools as each engine names them: Claude Code's mcp__agentix__post, as a plugin's server
# (mcp__plugin_<marketplace>-agentix_agentix__post) or as the claude.ai connector (mcp__claude_ai_agentix__post), and agy's
# mcp_agentix_80ae67c1_post.
AGENTIX_TOOL = re.compile(
    r"(?:mcp__(?:plugin_[\w-]*_|claude_ai_)?agentix__|mcp_(?:[\w-]+[-_])?agentix_(?:agentix_?|[0-9a-f]{6,}_)?_?)(\w+)\Z"
)
TOOL_USE_ERROR = re.compile(r"<tool_use_error>\s*(?:Error:\s*)?(.*?)\s*(?:</tool_use_error>|\Z)", re.S)
# Standing instructions injected by a hook: every MCP server's (mcp-instructions), and before 2026-12-01 the
# board's own (agentix-instructions). The app never shows them.
INSTRUCTIONS_TAGS = ("<mcp-instructions>", "<agentix-instructions>")
AGENTIX_INSTRUCTIONS = re.compile(r"\s*<(mcp|agentix)-instructions>.*?</\1-instructions>\s*", re.S)
# How swarmd begins the input a board agent is woken with.
AGENTIX_WAKE = ("New posts for you on the board",)
# Whatever reaches a conversation as input is a user turn to its engine, whoever sent it. Only the user's own messages
# are his: the runner writes down every prompt it delivers for someone else (a board wake, its own notices), by
# conversation, and the transcript shows those as what they are. The user's messages come from the app, which sends
# no `by`, or are typed in agy itself.
AUTHORED = os.path.join(STATE, "authored.json")
AUTHORED_KEEP = 400
_authored, _authored_lock = None, threading.Lock()


def prompt_key(text):
    return hashlib.sha1(" ".join((text or "").split()).encode("utf-8", "replace")).hexdigest()[:20]


def _authored_map():
    global _authored
    if _authored is None:
        try:
            with open(AUTHORED) as f:
                _authored = {k: dict(v) for k, v in json.load(f).items() if isinstance(v, dict)}
        except (OSError, ValueError, TypeError):
            _authored = {}
    return _authored


def remember_author(sid, text, by):
    """`by` sent `text` to conversation `sid`: "board" (swarmd waking a board agent) or "runner" (its own notices)."""
    if not (sid and by and text):
        return
    with _authored_lock:
        m = _authored_map()
        mine = m.setdefault(sid, {})
        mine.pop(prompt_key(text), None)
        mine[prompt_key(text)] = by
        while len(mine) > AUTHORED_KEEP:
            mine.pop(next(iter(mine)))
        try:
            _atomic_write_json(AUTHORED, m)
        except OSError as e:
            log("authored: write failed", e)


def author_of(sid, text):
    if not sid:
        return None
    with _authored_lock:
        return _authored_map().get(sid, {}).get(prompt_key(text))


# The runner's own notices to an agent (the move onto the board) begin with this; older ones were sent before
# the ledger above existed.
RUNNER_NOTE = "[agentix] "
# The characters before an @id that make it something else (a word, a path, an address) are ASCII only:
# Chinese runs straight into a mention (回帖@parser) and `\w` would take the character before it for a word.
BOARD_LINK = re.compile(r"\(conversation://([a-z0-9][a-z0-9-]*)\)|(?<![A-Za-z0-9_/`\[@])@([a-z0-9](?:[a-z0-9-]*[a-z0-9])?)")
# Code (fenced blocks and inline code) stays literal: an agent quotes an id there on purpose.
CODE_SPAN = re.compile(r"```[\s\S]*?(?:```|$)|`[^`\n]*`")


def board_links(text):
    """`text` with every @id of a board agent as a link to its conversation, outside code."""
    out, last = [], 0
    for m in CODE_SPAN.finditer(text):
        out.append(BOARD_LINK.sub(board_link, text[last:m.start()]))
        out.append(m.group(0))
        last = m.end()
    out.append(BOARD_LINK.sub(board_link, text[last:]))
    return "".join(out)


POST_HEAD = re.compile(r"## (?:([\w.-]+))?#(\d+)(?: (.*))?\Z")
POST_FROM = re.compile(r"From (\S+?)(?: to (.+?))?, \d{4}-\d\d-\d\d \d\d:\d\d\Z")
POST_CITE_OPEN = re.compile(r'^<cited\s+from="([^"]+)"(?:\s+ref="([^"]*)")?\s+lines="(\d+)">\Z')


def md_posts(text):
    """The posts in swarmd's Markdown (a `read` result, or the input a board agent is woken with), oldest first: each
    is a `## #12 title` (or `## channel#12 title`) heading, a `From a to b, time` line, an optional server-emitted
    `<cited from="<person>" [ref="..."] lines="N">` block, a blank line and the text."""
    lines = re.sub(r"\n\nMore posts (?:follow|came)\b[^\n]*\Z", "", text or "").split("\n")
    posts, cur = [], None
    i, total = 0, len(lines)
    while i < total:
        line = lines[i]
        head = POST_HEAD.match(line)
        source = head and i + 1 < total and POST_FROM.match(lines[i + 1])
        if source:
            cur = {"seq": int(head.group(2)), "from": source.group(1), "body": []}
            if source.group(2):
                cur["to"] = [t.strip() for t in source.group(2).split(",") if t.strip()]
            if head.group(1):
                cur["channel"] = head.group(1)
            if head.group(3):
                cur["title"] = head.group(3).strip()
            posts.append(cur)
            i += 2
            cited_blocks = []
            while i < total:
                cm = POST_CITE_OPEN.match(lines[i])
                if not cm:
                    break
                n_lines = int(cm.group(3))
                cite_end = i + 1 + n_lines
                if cite_end >= total or lines[cite_end] != "</cited>":
                    break
                cite_text = "\n".join(lines[i + 1:cite_end]).strip("\n")
                if cite_text:
                    cited_blocks.append({
                        "from": cm.group(1),
                        "ref": cm.group(2) or "",
                        "text": cite_text,
                    })
                i = cite_end + 1
            if cited_blocks:
                cur["cited"] = cited_blocks
                user_cites = [c for c in cited_blocks if c["from"] != cur["from"]]
                peer_cites = [c for c in cited_blocks if c["from"] == cur["from"]]
                primary = user_cites or cited_blocks
                cur["cite"] = "\n\n".join(c["text"] for c in primary)
                refs = [c["ref"] for c in primary if c["ref"]]
                if refs:
                    cur["cite_ref"] = ", ".join(refs)
                if user_cites and peer_cites:
                    quoted_peer = "\n\n".join(
                        "\n".join("> " + ln if ln else ">" for ln in c["text"].split("\n"))
                        for c in peer_cites
                    )
                    cur["body"].append(quoted_peer)
                    cur["body"].append("")
            continue
        if cur is not None:
            cur["body"].append(line)
        i += 1
    for p in posts:
        p["text"] = "\n".join(p.pop("body")).strip("\n")
    return [p for p in posts if p["text"] or p.get("cite")]


def agentix_posts(text):
    """The posts in a `read` result or a wake-up input."""
    return md_posts(text)


def board_args(name, args):
    """A board tool call as (agentix tool, the arguments the agent gave it); None for any other tool."""
    if name == "call_mcp_tool" and "agentix" in str(args.get("ServerName") or ""):
        tool, args = str(args.get("ToolName") or ""), args.get("Arguments")
        if isinstance(args, str):
            try:
                args = json.loads(args)
            except ValueError:
                args = {}
    else:
        m = AGENTIX_TOOL.match(name or "")
        if not m:
            return None
        tool = m.group(1)
    return tool, {k: v for k, v in args.items() if k != "toolSummary"} if isinstance(args, dict) else {}


def board_call(name, args):
    """A board tool call as (tool, the Antigravity swarm tool the app draws it as, that tool's arguments);
    None for any other tool."""
    called = board_args(name, args)
    if not called:
        return None
    tool, args = called
    if tool == "post":
        raw_to = args.get("to")
        to_list = [str(x).lstrip("@").strip() for x in raw_to if str(x).strip()] if isinstance(raw_to, list) else []
        post_text = str(args.get("text") or "")
        if not post_text and args.get("context_message_ids"):
            raw_ids = args.get("context_message_ids")
            post_text = ", ".join(str(x) for x in raw_ids if x) if isinstance(raw_ids, list) else str(raw_ids)
        elif not post_text and args.get("cite"):
            raw_cite = args.get("cite")
            post_text = "\n\n".join(str(x) for x in raw_cite if x) if isinstance(raw_cite, list) else str(raw_cite)
        return tool, "post_message", {
            "text": post_text,
            "title": str(args.get("title") or ""),
            "to": to_list,
            "at": str(args.get("at") or ""),
        }
    if tool == "read":
        return tool, "read_board", {}
    if tool == "spawn":
        return tool, "swarm", {"action": "add", "name": str(args.get("id") or args.get("name") or ""), "brief": str(args.get("brief") or ""),
                               "title": str(args.get("brief_title") or "")}
    if tool == "agents":
        return tool, "swarm", {"action": "status"}
    if tool == "update" and args.get("stop") in (True, "true"):
        return tool, "swarm", {"action": "kill", "name": str(args.get("agent") or "")}
    if tool == "update" and args.get("model"):
        return tool, "swarm", {"action": "model", "name": str(args.get("agent") or ""), "model": str(args["model"])}
    if tool == "update":
        title = args.get("brief_title") or args.get("title")
        return tool, "swarm", {"action": "title", "title": str(title)} if title else {"action": "update"}
    if tool == "read_conversation":
        return tool, "read_conversation", {"agent": str(args.get("agent") or "")}
    if tool == "send_message":
        return tool, "user_message", dict(args)
    if tool == "update_message":
        return tool, "update_message", dict(args)
    if tool == "no_reply_needed":
        return tool, "no_reply_needed", dict(args)
    return None


def _resolve_board_agent(ref):
    clean = str(ref or "").strip().lstrip("@").strip()
    if not clean:
        return None
    if clean in STORE.board_names:
        return clean
    low = clean.lower()
    for name in STORE.board_names:
        if name.lower() == low:
            return name
    for name, label in STORE.board_labels.items():
        if isinstance(label, str) and label.strip().lower() == low:
            return name
    return clean


def board_result(tool, shown, args, output, limit=BOARD_POST_MAX):
    """What a board tool's result adds to its row: the posts a read returned, the id a spawned agent got, and the
    one-line title of a post or of a spawned agent's brief."""
    if tool == "send_message":
        shown["msg"] = messaging.build_user_message_payload(args, output, resolve_agent=_resolve_board_agent)
        return
    if tool == "update_message":
        shown["msg"] = messaging.build_update_message_payload(args)
        return
    if tool == "no_reply_needed":
        shown["msg"] = messaging.build_no_reply_payload(args)
        return
    if args.get("title") and tool in ("post", "spawn"):
        shown["title"] = clip(" ".join(str(args["title"]).split()), 160)
    if tool == "read":
        posts = [dict({"seq": p["seq"], "agent": p.get("from") or "", "text": clip(p["text"], limit), "done": False},
                      **({"title": p["title"]} if p.get("title") else {}))
                 for p in agentix_posts(output)]
        if posts:
            shown["posts"] = posts
    elif tool == "spawn":
        named = re.search(r"\bStarted (\S+) on ", output or "")
        if named:  # the board may have numbered the id the caller asked for
            shown["member"] = args["name"] = named.group(1)


def board_link(m):
    if m.group(1):
        return "(conversation://%s)" % STORE.board_names.get(m.group(1), m.group(1))
    name = m.group(2)
    sid = STORE.board_names.get(name)
    return "[%s](conversation://%s)" % (STORE.board_labels.get(name) or name, sid) if sid else m.group(0)


def board_input(item, sid=None):
    """A conversation's input as the transcript shows it. Only what the user wrote stays a user message (their bubble):
    the posts a board agent was woken with are messages from their senders, the runner's own notices are notes,
    and the standing instructions are not shown."""
    by = item.get("by")
    if "by" in item:
        item = {k: v for k, v in item.items() if k != "by"}
    text = item.get("text") or ""
    if any(tag in text for tag in INSTRUCTIONS_TAGS):
        text = AGENTIX_INSTRUCTIONS.sub("\n\n", text).strip()
    by = by or author_of(sid, text)
    if by == "runner" or text.startswith(RUNNER_NOTE) or text.startswith("[System check]"):
        # The runner's own notice (agy restarted, set your schedules again) is a prompt: it wakes the agent and opens
        # a turn, so it comes as a System message like swarmd's. As a note it joined the turn before it, and the
        # NO_REPLY that ends its own turn hid the reply that turn had given the user (app-bugs#45, 2026-12-03).
        note = text[len(RUNNER_NOTE):] if text.startswith(RUNNER_NOTE) else text
        return [dict({k: v for k, v in item.items() if k not in ("media", "attachments", "message_id")}, kind="inbox", text=note,
                     sender="agentix")]
    if by != "board" and not text.startswith(AGENTIX_WAKE):
        return [dict(item, text=text)] if text != item.get("text") else [item]
    out = []
    for i, p in enumerate(agentix_posts(text)):
        out.append(dict({k: item[k] for k in ("ts", "ord") if k in item}, id=item["id"] if not i else "%sp%d" % (item["id"], i),
                        kind="inbox", text=p["text"], sender=p.get("from") or "", seq=p["seq"],
                        **{k: p[k] for k in ("title", "channel", "cite", "cite_ref") if p.get(k)}, **post_source(p)))
    # A board input whose posts cannot be read (a format this runner does not know yet) is still the board's.
    return out or [dict({k: item[k] for k in ("id", "ts", "ord") if k in item}, kind="inbox", text=text, sender="")]


def post_source(p):
    """What a post that woke an agent was, for the line the app shows above the turn: a wake-up the agent set itself
    (a post written for later and addressed only to itself). Any other post is just its sender's (swarmd's own
    notices come from `agentix`, which the app shows as System)."""
    sender = p.get("from") or ""
    return {"source": "wake"} if sender and p.get("to") == [sender] else {}


def step_items(idx, kind, status, payload, full=False, sid=None):
    """Transcript items for one step (`payload` is its bytes or their Msg). `full` keeps long tool output."""
    m = payload if isinstance(payload, Msg) else Msg(payload)
    ts = m.int(5, 1, 1)
    base = {"ts": ts, "ord": idx * 4}
    limit = DETAIL_FULL if full else DETAIL_SHORT
    if kind == 14:  # the user's message
        u = m.msg(19)
        raw_text = u.str(2).strip()
        message_id = messaging.extract_sent_at_message_id(raw_text)
        text = strip_hidden_blocks(raw_text)
        media = []
        for i, mm in enumerate(u.msgs(9)):
            disk_path = mm.str(5).strip()
            raw_name = mm.str(4) or os.path.basename(disk_path)
            raw_inline = mm.raw(2)
            raw_thumb = mm.raw(6)
            raw_bytes = raw_inline if isinstance(raw_inline, (bytes, bytearray)) and raw_inline else (
                raw_thumb if isinstance(raw_thumb, (bytes, bytearray)) else b"")
            mime = (mm.str(1).strip()
                    or sniff_mime(raw_bytes, "")
                    or mimetypes.guess_type(raw_name)[0]
                    or "application/octet-stream")
            name = clean_filename(raw_name, "")
            if not name:
                name = "image-%d.%s" % (i + 1, mime_ext(mime))
            base_url = "/v1/sessions/%s/media/s%d/%d" % (quote(sid, safe=""), idx, i) if sid else ""
            meta = {}
            if mime.startswith("image/"):
                if disk_path and os.path.isfile(disk_path):
                    meta = image_file_meta(disk_path)
                if not meta.get("key") and raw_inline:
                    meta = image_meta(bytes(raw_inline), ("inline", sid, idx, i, len(raw_inline)))
                if not meta.get("key") and raw_bytes:
                    meta = image_meta(bytes(raw_bytes), ("thumb", sid, idx, i, len(raw_bytes)))
            media.append({
                "id": "s%d-%d" % (idx, i),
                "name": name,
                "mime": mime,
                "url": base_url,
                "thumbUrl": (base_url + "?thumb=1") if base_url else "",
                **meta,
            })
        if not text and not media:
            return []
        if not media and _is_compact_command(text):
            return []
        item = dict(base, id="s%d" % idx, kind="user", text=text)
        if message_id:
            item["message_id"] = message_id
        if media:
            item["media"] = media
            item["attachments"] = [x["name"] for x in media]
        return board_input(item, sid)
    if kind == 15:  # the model's turn: thinking, answer, tool calls (each call has its own step)
        out = []
        thought, answer = m.str(20, 3).strip(), strip_no_reply_lines(strip_cli_hints(m.str(20, 1)))
        if thought:
            out.append(dict(base, id="s%dt" % idx, kind="thought", text=thought))
        if answer:
            item = dict(base, id="s%da" % idx, ord=idx * 4 + 1, kind="agent", text=answer)
            if m.msg(20).raw(7):
                item["phase"] = "commentary"
            out.append(item)
        return out
    if kind == 132:  # a tool call and its result
        call = m.msg(5, 4)
        name = call.str(2)
        if name == "mcp" or not name:
            name = m.str(133, 2, 6) or name or "tool"
        if name == "ask_question":
            limit = DETAIL_FULL  # the transcript card parses the whole question list and every answer
        args = {}
        try:
            args = json.loads(call.str(3) or "{}")
        except ValueError:
            pass
        board = board_call(name, args)
        given = args
        if board:
            given = board_args(name, args)[1]
            name, args = board[1], board[2]
        result = m.msg(140, 2)
        render = result.msg(3)
        summary = first_text(render.raw(9) or b"")
        if summary.startswith("file://"):
            summary = os.path.basename(summary.split("\n")[0])
        if not summary:
            summary = str(args.get("toolSummary") or args.get("Role") or args.get("Description")
                          or args.get("CommandLine") or args.get("Path") or args.get("Query")
                          or args.get("ToolName") or args.get("action") or "")
            if summary.startswith("/"):
                summary = os.path.basename(summary)
        tool = {"name": name, "status": STEP_STATUS.get(status, "running"),
                "verb": render.str(5), "icon": render.str(6) or TOOL_ICONS.get(name.split("/")[-1], "build"),
                "summary": " ".join(summary.split())[:200]}
        desc = " ".join(str(args.get("toolSummary") or args.get("Role") or args.get("Description")
                            or args.get("description") or "").split())
        if desc:
            tool["desc"] = desc[:100]
        cmd = render.msg(10, 3)
        if cmd.fields:
            tool["command"] = clip(cmd.str(1), limit)
            tool["cwd"] = cmd.str(2)
            tool["output"] = clip(cmd.str(4).replace("\r\n", "\n"), limit)
            if tool["status"] == "done":
                tool["exit"] = cmd.int(3)
        else:
            detail = render.str(10, 1)
            # agy's display text for an MCP tool it calls directly (the agentix board's) repeats the arguments
            # ("**Arguments**" and a json fence, "**Result**" and a fence) and cuts long results; the result
            # itself is the step's plain result.
            if not detail or detail.startswith("**Arguments**"):
                detail = re.sub(r"\A(Created At: .*\n)?(Completed At: .*\n)?", "", result.str(1))
            tool["output"] = clip(detail, limit)
            shown = {k: v for k, v in given.items() if k not in ("toolSummary", "WaitMsBeforeAsync")}
            if shown:
                tool["args"] = clip(json.dumps(shown, ensure_ascii=False, indent=1), limit)
        if name == "update_steps":
            steps = checklist_steps(args.get("steps"))
            if steps:
                tool["steps"] = steps
        if name == "post_message":
            tool["post"] = clip(str(args.get("text") or ""), max(limit, BOARD_POST_MAX))
            if args.get("to"):
                tool["to"] = list(args["to"])
            if args.get("at"):
                tool["at"] = str(args["at"])
        if name == "swarm" and args.get("action") == "add":
            tool["member"] = str(args.get("name") or "")
            # The brief is public (posted to the board as the coordinator) and is everything the
            # new member starts with, so the card shows it.
            tool["post"] = clip(str(args.get("brief") or ""), max(limit, BOARD_POST_MAX))
        if board:
            board_result(board[0], tool, args, tool.get("output") or "", max(limit, BOARD_POST_MAX))
        if name.split("/")[-1] in ("write_file", "edit_file", "Write", "Edit"):
            fpath = args.get("Path") or args.get("path") or args.get("file_path") or args.get("TargetFile")
            if isinstance(fpath, str) and fpath.strip():
                tool["path"] = fpath.strip()
        if name.split("/")[-1] in ("write_file", "edit_file") and "ArtifactMetadata" in args:
            am = _parse_artifact_metadata(args.get("ArtifactMetadata"))
            rel = _extract_brain_rel(args.get("Path") or args.get("path"), sid=sid)
            if am is not None and rel:
                tool["artifact"] = {
                    "name": os.path.basename(rel),
                    "relPath": rel,
                    "kind": _artifact_kind(rel),
                    "summary": am.get("summary") or "",
                    "userFacing": bool(am.get("userFacing", True)),
                    "requestFeedback": bool(am.get("requestFeedback", False)),
                    "url": ("/v1/sessions/%s/brain/%s" % (quote(sid, safe=""), quote(rel, safe="/"))) if sid else "",
                }
        # Field 5 holds the step's times: 6 when it started, 8 when it finished.
        start, end = m.msg(5, 6), m.msg(5, 8)
        if tool["status"] != "running" and start.int(1) and end.int(1):
            secs = (end.int(1) - start.int(1)) + (end.int(2) - start.int(2)) / 1e9
            if secs >= 0:
                tool["secs"] = round(secs, 2)
        try:
            r = tools.row(name, tool["verb"], tool["summary"], args, str(args.get("text") or ""), tool.get("output") or "")
            tool["icon"], tool["act"], tool["detail"] = r["icon"], r["act"], r["detail"]
            if tool.get("posts"):
                r["detail"] = tools.board_detail(tool["posts"])
                tool["detail"] = r["detail"]
            tool["doing"], tool["done"] = tools.sentence(r, True), tools.sentence(r)
        except Exception:
            pass  # the app falls back to agy's verb and summary
        error = m.str(31, 2)
        if error:
            tool["output"] = clip(error, limit)
            tool["status"] = "failed"
        return [dict(base, id="s%d" % idx, kind="tool", text="", tool=tool)]
    if kind == 101:  # something delivered to the agent: another agent's message, a timer, a notice
        note = m.msg(114)
        title, body = note.str(2, 1), note.str(2, 10, 1) or note.str(4, 4)
        if any(tag in body for tag in INSTRUCTIONS_TAGS):  # standing instructions from a SessionStart hook
            return []
        if note.str(4, 3) == "system" or title == "System Message":
            # agy's own notice to the agent, such as "[Notice] All your subagents ... stopped due to
            # server restart. ...": show its first sentence, not the bare "System Message" title.
            text = re.sub(r"\A\[\w+\]\s*", "", body.strip())
            text = re.split(r"(?<=[.。])\s", text, maxsplit=1)[0]
            if not text:
                return []
            item = dict(base, id="s%d" % idx, kind="note", text=text)
            if title == "Outstanding background tasks":
                # Idle reminder with background tasks/subagents still running wakes a new turn.
                item["_task_wake"] = True
            return [item]
        if note.str(3) == "agent_message" or title.startswith("Message from"):
            sender = title[len("Message from"):].strip() or note.str(4, 3)
            # A subagent signs as "<role> (<type>)"; the role is the member's name (`swarm_detail`), while
            # the type (`self`, `research`) is shared by every subagent of that kind.
            named = re.fullmatch(r"(.+) \([\w.-]+\)", sender)
            if named:
                sender = named.group(1)
            item = dict(base, id="s%d" % idx, kind="inbox", text=body, sender=sender)
            if named:
                item["subagent"] = True  # its report back: the app draws it as this agent's hollow clone
            return [item]
        # Background task notifications (finished, Notification timeout reached, was canceled, etc.)
        # stay hidden notes mid-turn; after a finished agent reply they are promoted to task wakes in load_db.
        is_task = (
            body.startswith(('Task id "', "Background command "))
            or (
                note.str(3) == "task_notification"
                and "Timer has expired" not in title
                and not title.startswith("cron")
                and "Cron trigger" not in title
            )
        )
        if not is_task and title and ("Cron" in title or title.startswith("cron") or "Timer has expired" in title):
            # one of the agent's own `schedule` timers or crons fired: the turn it starts says so, nothing more
            return [dict(base, id="s%d" % idx, kind="wake", text="", source="timer")]
        if title:
            return [dict(base, id="s%d" % idx, kind="note", text=title, _task_wake=True)]
        return []
    if kind == 17:  # the run stopped on an error
        err = m.msg(24, 3)
        return [dict(base, id="s%d" % idx, kind="error", text=err.str(2) or err.str(1) or "Error")]
    if kind == STEP_TYPE_CHECKPOINT:  # context compaction checkpoint written by /compact
        if status in (STEP_STATUS_DONE, STEP_STATUS_CLEARED):
            return [dict(base, id="s%d" % idx, kind="event", event="compacted", text="Context compacted")]
        return []
    return []


DB_BUSY_TIMEOUT = 2.0


def _is_db_busy(err):
    msg = str(err).lower()
    return "locked" in msg or "busy" in msg


def process_footprint(pid):
    """Bytes a process holds, counting what was compressed or swapped out (0 when unknown)."""
    try:
        if sys.platform == "darwin":
            out = subprocess.run(["footprint", "-p", str(pid)], capture_output=True, text=True, timeout=20).stdout
            m = re.search(r"phys_footprint:\s*([\d.]+)\s*([KMG]B)", out)
            return int(float(m.group(1)) * {"KB": 1 << 10, "MB": 1 << 20, "GB": 1 << 30}[m.group(2)]) if m else 0
        with open("/proc/%d/status" % pid) as f:
            kb = {k: int(v.split()[0]) for k, v in (line.split(":", 1) for line in f) if k in ("VmRSS", "VmSwap")}
        return sum(kb.values()) << 10
    except (OSError, ValueError, subprocess.SubprocessError):
        return 0


def _with_db(path, fn):
    """Run fn(connection) on a conversation file, read only. Returns (result, used_immutable).

    Lock/busy errors are never retried with immutable=1 (which would skip -wal and hide recent writes).
    Only non-busy errors (e.g. an unrecovered -wal after a crash on a readonly file) fall back to
    immutable=1 so old conversations remain readable."""
    try:
        con = sqlite3.connect("file:%s?mode=ro" % path, uri=True, timeout=DB_BUSY_TIMEOUT)
        try:
            con.execute("pragma busy_timeout=%d" % int(DB_BUSY_TIMEOUT * 1000))
            return fn(con), False
        finally:
            con.close()
    except sqlite3.Error as e:
        if _is_db_busy(e):
            raise
        first = e
    try:
        con = sqlite3.connect("file:%s?mode=ro&immutable=1" % path, uri=True, timeout=DB_BUSY_TIMEOUT)
        try:
            return fn(con), True
        finally:
            con.close()
    except sqlite3.Error:
        raise first


PLUGINS_DIR = os.path.join(HOME, ".gemini", "config", "plugins")

def _find_repo_agentix_mcp():
    cur = os.path.dirname(os.path.abspath(__file__))
    for _ in range(6):
        cand = os.path.join(cur, "plugins", "agentix", ".mcp.json")
        if os.path.isfile(cand):
            return cand
        parent = os.path.dirname(cur)
        if parent == cur:
            break
        cur = parent
    return os.path.join(
        os.path.dirname(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))),
        "plugins", "agentix", ".mcp.json",
    )


REPO_AGENTIX_MCP = _find_repo_agentix_mcp()


def claude_mcp_servers():
    """Direct HTTP MCP server for the Agentix board, passed per session to Claude Code.
    Claude Code suppresses plugin MCP servers when a claude.ai connector shares the same URL,
    routing calls through Anthropic's proxy (keyed by that account's connector id, which 404s
    after switching accounts). A session-level server overrides the connector so board calls
    always go straight to the hub regardless of which claude.ai account is signed in."""
    url = shared.board_mcp_url((os.path.join(PLUGINS_DIR, shared.MARKETPLACE + "-agentix", "mcp_config.json"), REPO_AGENTIX_MCP))
    return [{"type": "http", "name": "agentix", "url": url, "headers": []}] if url else []


def agy_mcp_servers():
    """Direct HTTP MCP server for the Agentix board, passed per session to Antigravity when no agentix
    plugin already provides it (or when AGENTIX_MCP_URL explicitly selects a local/test board)."""
    plugin_cfg = os.path.join(PLUGINS_DIR, shared.MARKETPLACE + "-agentix", "mcp_config.json")
    if not os.environ.get("AGENTIX_MCP_URL") and os.path.isfile(plugin_cfg):
        return []
    url = shared.board_mcp_url((plugin_cfg,))
    return [{"type": "http", "name": "agentix", "url": url, "headers": []}] if url else []


def with_db(path, fn):
    """Run fn(connection) on a conversation file, read only."""
    res, _ = _with_db(path, fn)
    return res


def _file_stamp(path):
    try:
        st = os.stat(path)
        return (st.st_mtime, st.st_size)
    except OSError:
        return None


def _atomic_write_json(path, obj, trailing_newline=False, **dump_kwargs):
    folder = os.path.dirname(path) or "."
    os.makedirs(folder, exist_ok=True)
    tmp = "%s.%d.%s.tmp" % (path, os.getpid(), uuid.uuid4().hex[:8])
    try:
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(obj, f, **dump_kwargs)
            if trailing_newline:
                f.write("\n")
        os.replace(tmp, path)
    except Exception:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def cleanup_uploads(root=None, max_age=UPLOADS_MAX_AGE):
    """Remove uploaded attachment files older than max_age seconds and prune empty session dirs."""
    base = UPLOADS if root is None else root
    cutoff = now() - max_age
    removed = 0
    try:
        entries = list(os.scandir(base))
    except OSError:
        return 0
    for entry in entries:
        try:
            if entry.is_dir(follow_symlinks=False):
                empty = True
                for sub in os.scandir(entry.path):
                    try:
                        if sub.is_file(follow_symlinks=False) and sub.stat(follow_symlinks=False).st_mtime < cutoff:
                            os.unlink(sub.path)
                            removed += 1
                        else:
                            empty = False
                    except OSError:
                        empty = False
                if empty:
                    try:
                        os.rmdir(entry.path)
                    except OSError:
                        pass
            elif entry.is_file(follow_symlinks=False) and entry.stat(follow_symlinks=False).st_mtime < cutoff:
                os.unlink(entry.path)
                removed += 1
        except OSError:
            pass
    return removed


def read_annotation(path):
    try:
        with open(path, encoding="utf-8") as f:
            text = f.read()
    except OSError:
        return {}
    out = {}
    m = re.search(r'(?<![a-z_])title:\s*"((?:[^"\\]|\\.)*)"', text)
    if m:
        try:
            out["title"] = json.loads('"%s"' % m.group(1))
        except ValueError:
            out["title"] = m.group(1)
    return out


# --- Conversations --------------------------------------------------------------------------


def short(value, n=160):
    text = value if isinstance(value, str) else json.dumps(value, ensure_ascii=False)
    text = " ".join(text.split())
    return text if len(text) <= n else text[: n - 1] + "…"


def text_of(content):
    if isinstance(content, dict):
        return content.get("text") or ""
    if isinstance(content, list):
        return "".join(text_of(c) for c in content)
    return ""


RECOMMENDED = re.compile(r"^\s*\(recommended\)\s*", re.I)


def choices_of(schema):
    out = []
    for o in schema.get("oneOf") or schema.get("anyOf") or []:
        if isinstance(o, dict) and "const" in o:
            out.append((str(o["const"]), str(o.get("title") or o["const"])))
    if not out:
        out = [(str(v), str(v)) for v in schema.get("enum") or []]
    return [dict({"id": cid, "name": RECOMMENDED.sub("", name)}, **({"recommended": True} if RECOMMENDED.match(name) else {}))
            for cid, name in out]


def form_questions(schema):
    """An elicitation's JSON schema as the app's questions, in order.

    agy's ask_question sends q<n> (oneOf: one answer, array of anyOf: several) and q<n>_other
    (optional free text); Claude Code's AskUserQuestion (through claude-agent-acp) the same shape as
    question_<n> and question_<n>_custom, with the short header as title and the question as
    description; other schemas get one question per field."""
    props = schema.get("properties") or {}
    out = []
    for key, prop in props.items():
        if not isinstance(prop, dict):
            continue
        if (key.endswith("_other") and key[:-6] in props) or (key.endswith("_custom") and key[:-7] in props):
            continue
        multi = prop.get("type") == "array"
        options = choices_of(prop.get("items") or {} if multi else prop)
        other = next((key + x for x in ("_other", "_custom") if key + x in props), None)
        title = (prop.get("description") or prop.get("title") if key.startswith("question_")
                 else prop.get("title") or prop.get("description"))
        out.append({"key": key, "title": title or key, "multi": multi, "options": options, "other": other})
    return out


def _is_refusal_fallback_question(question):
    """Whether a pending question is Claude Code's refusal-fallback consent form."""
    qs = (question or {}).get("questions") or []
    if len(qs) != 1 or qs[0].get("key") != "choice" or qs[0].get("other"):
        return False
    ids = {o.get("id") for o in (qs[0].get("options") or [])}
    return "retry_fallback" in ids and "cancelled" in ids


def _question_text_answer(question, text):
    """Return an `answers` dict if a typed chat message can answer this form, or None to decline and send normally."""
    qs = (question or {}).get("questions") or []
    if not qs:
        return None
    first = qs[0]
    if first.get("other"):
        return {first["other"]: text}
    options = first.get("options") or []
    if not options:
        return {first["key"]: text}
    needle = text.strip().lower()
    if needle:
        for opt in options:
            oid = str(opt.get("id") or "")
            name = str(opt.get("name") or "")
            if needle in (oid.strip().lower(), name.strip().lower()):
                return {first["key"]: [oid] if first.get("multi") else oid}
    return None


def resolve_model_id(raw, models=None):
    """Normalize a model id or display name to a canonical model id when known."""
    if not isinstance(raw, str):
        return None
    val = raw.strip()
    if not val:
        return None
    pool = models or STORE.models or []
    low = val.lower()
    for m in pool:
        mid = (m.get("id") or "").strip()
        if mid and mid.lower() == low:
            return mid
    for m in pool:
        mid = (m.get("id") or "").strip()
        name = (m.get("name") or "").strip()
        if mid and name and name.lower() == low:
            return mid
    return val


_NO_REPLY_LINE_RE = re.compile(r"^[ \t]*[*_`]*NO_REPLY(?:[*_`]*[ \t.。!！]*$|(?=[A-Z]))")
_NO_REPLY_TAIL_PREFIX_RE = re.compile(r"^[ \t]*[*_`]*([A-Z_]+)$")
_FENCE_RE = re.compile(r"^[ \t]*(`{3,}|~{3,})")


def is_no_reply(text):
    """Turn ending that starts with NO_REPLY (allowing leading whitespace, backticks or emphasis)."""
    return isinstance(text, str) and text.lstrip(" \t\r\n`*_").startswith("NO_REPLY")


def strip_no_reply_lines(text, live=False):
    """Strip stray standalone NO_REPLY lines from assistant text (outside fenced code blocks).
    Pure/prefix NO_REPLY messages are preserved so silent-turn detection suppresses push/unread/sort
    and the client folds the turn cleanly."""
    if not isinstance(text, str) or not text:
        return ""
    if is_no_reply(text):
        return text.strip()
    if "NO_REPLY" not in text and not live:
        return text.strip()
    lines = text.splitlines()
    out = []
    fence = None
    removed = False
    for i, line in enumerate(lines):
        fm = _FENCE_RE.match(line)
        if fm:
            mark = fm.group(1)
            if fence is None:
                fence = mark[0] * len(mark)
            elif line.lstrip().startswith(fence) and line.lstrip()[len(fence):].strip() == "":
                fence = None
            out.append(line)
            continue
        if fence is None:
            if _NO_REPLY_LINE_RE.match(line):
                removed = True
                continue
            if live and i == len(lines) - 1:
                pm = _NO_REPLY_TAIL_PREFIX_RE.match(line)
                if pm and "NO_REPLY".startswith(pm.group(1)):
                    removed = True
                    continue
        out.append(line)
    if not removed:
        return text.strip()
    return re.sub(r"\n{3,}", "\n\n", "\n".join(out)).strip()


PAGE_RAW_MIN = 800
PAGE_RAW_MAX = 1600


def is_visible_page_item(item):
    """Whether an item renders as a visible block in the chat transcript (matches app.js buildBlocks)."""
    kind = item.get("kind")
    if kind == "user":
        return True
    if kind == "agent":
        text = item.get("text")
        return isinstance(text, str) and bool(text.strip()) and not is_no_reply(text)
    if kind == "inbox":
        return bool(isinstance(item.get("cite"), str) and item["cite"].strip())
    if kind in ("error", "question", "event"):
        return True
    if kind == "tool":
        tool = item.get("tool")
        if not isinstance(tool, dict):
            return False
        if tool.get("name") == "ask_question" and tool.get("status") == "done":
            return True
        if tool.get("name") == "user_message" and tool.get("status") == "done":
            return True
        art = tool.get("artifact")
        if (isinstance(art, dict) and art.get("userFacing") is not False
                and (art.get("relPath") or art.get("name"))
                and tool.get("status") not in ("failed", "canceled")):
            return True
    return False


def _is_page_turn_opener(item):
    return item.get("kind") in ("user", "inbox", "wake", "turn-break")


def _is_internal_inbox(item):
    return (item.get("kind") == "inbox"
            and not (isinstance(item.get("cite"), str) and item["cite"].strip()))


def select_page_items(window, limit):
    """Select the tail page of `window` by visible transcript units rather than raw folded steps.

    - `limit is None`: return the entire `window` with `has_older = False`.
    - `limit <= 0`: return `([], False)`.
    - `limit == 1`: lightweight 1-item tail probe (used for machine/question checks).
    - `limit > 1`: walk backwards until `limit` visible items are accumulated (or `raw_cap` raw items
      are hit), then align the cut backward to the owning turn opener within `raw_cap` without
      crossing earlier visible items so a turn's folded steps and opener stay intact.
    """
    if limit is None:
        return window, False
    if limit <= 0 or not window:
        return [], False
    if limit == 1:
        return window[-1:], len(window) > 1

    raw_cap = max(limit, min(max(limit * 10, PAGE_RAW_MIN), PAGE_RAW_MAX))
    n = len(window)
    visible = 0
    start = n

    for i in range(n - 1, -1, -1):
        start = i
        if is_visible_page_item(window[i]):
            visible += 1
        if visible >= limit or (n - start) >= raw_cap:
            break

    if start > 0 and (n - start) < raw_cap:
        if _is_internal_inbox(window[start]):
            while start > 0 and (n - start) < raw_cap and _is_internal_inbox(window[start - 1]):
                start -= 1
        elif not _is_page_turn_opener(window[start]):
            j = start - 1
            while j >= 0 and (n - j) <= raw_cap:
                it = window[j]
                if _is_page_turn_opener(it):
                    start = j
                    if _is_internal_inbox(it):
                        while start > 0 and (n - start) < raw_cap and _is_internal_inbox(window[start - 1]):
                            start -= 1
                    break
                if is_visible_page_item(it):
                    break
                start = j
                j -= 1

    return window[start:], start > 0


_NET_NOTICE_RE = re.compile(r"^\s*(?:⚠️?\s*)?There was a network issue connecting to the server")


def _is_net_notice(text):
    return isinstance(text, str) and bool(_NET_NOTICE_RE.match(text))


def _is_reply_gate_bounce(item):
    if item.get("kind") != "inbox":
        return False
    text = item.get("text")
    return isinstance(text, str) and text.lstrip().startswith("[System check]")


def _explicit_cutoff_index(items, session_explicit=False, explicit_origin=False):
    """Return the index where explicit messaging starts in `items`, or None for a legacy session.

    - If `explicit_origin=True` (the session was created while explicit messaging was enabled),
      return `0` unconditionally so Turn 1 plain-text scratchpad can never resurface later even
      if Turn 1 omitted explicit tools before Reply Gate or a later turn invoked `send_message`.
    - Otherwise, scan `items`: a Reply Gate `[System check]` inbox item proves explicit messaging
      was already active on the immediately preceding turn (`prev_turn_start`), and the first
      explicit messaging tool (`user_message`, `no_reply_needed`, `update_message`, including
      failed/running calls) marks its own turn opener (`turn_start`) as the cutover boundary so
      pre-cutover legacy replies in a mid-session switch remain visible (backend-review#60/#62).
    - If neither appears yet, return `0` when `session_explicit=True` else `None`.
    """
    if explicit_origin:
        return 0
    prev_turn_start = 0
    turn_start = 0
    seen_opener = False
    for idx, it in enumerate(items):
        kind = it["kind"]
        if _is_page_turn_opener(it) or kind == "note":
            if seen_opener:
                prev_turn_start = turn_start
            turn_start = idx
            seen_opener = True
            if _is_reply_gate_bounce(it):
                return prev_turn_start
            continue
        if messaging.is_explicit_messaging_item(it, include_failed=True):
            return turn_start
    return 0 if session_explicit else None


def commentary_ids(items, active=False, in_flight=False, explicit=False, explicit_origin=False):
    """Classify the full transcript before paging. Keep all blocks of a multi-part
    answer. For legacy records require a tool followed by another answer:
    an idle worker can post or park after its final answer. A note can be
    a hidden wake (#332). From the first explicit-messaging turn onward (or from
    index 0 when `explicit_origin=True`, or when `explicit=True` with no explicit
    tools yet), every plain-text `agent` item (except canned network-failure notices)
    is private scratchpad and folded, while pre-cutover legacy turns keep their visible replies."""
    folded = set()
    cutoff = _explicit_cutoff_index(items, session_explicit=explicit, explicit_origin=explicit_origin)
    if cutoff is not None:
        legacy_items = items[:cutoff]
        for it in items[cutoff:]:
            if it["kind"] == "agent" and not _is_net_notice(it.get("text")):
                folded.add(it["id"])
        legacy_active = False
        legacy_in_flight = False
    else:
        legacy_items = items
        legacy_active = active
        legacy_in_flight = in_flight
    before_tool = later_answer = False
    for it in reversed(legacy_items):
        kind = it["kind"]
        if kind == "agent":
            phase = it.get("phase")
            if phase != "final_answer" and not is_no_reply(it.get("text")) and (
                    phase == "commentary" or before_tool or legacy_active):
                folded.add(it["id"])
            later_answer = True
        elif kind == "tool":
            # Starting a stream must not retract an earlier settled answer
            # across a tool boundary. Only a running prompt or a later
            # committed response can tie that tool to the same generation.
            before_tool = later_answer or legacy_in_flight
            legacy_active = False
        elif _is_page_turn_opener(it) or kind == "note":
            legacy_active = before_tool = later_answer = legacy_in_flight = False
    return folded


def _drop_mid_turn_no_reply(items):
    """Drop standalone NO_REPLY agent items that appear before a later agent item in the same turn,
    keeping only a turn's final NO_REPLY so silent-turn suppression and client folding still work."""
    if not any(it.get("kind") == "agent" and is_no_reply(it.get("text")) for it in items):
        return items
    out = []
    turn = []

    def flush():
        if not turn:
            return
        last_agent_idx = -1
        for i in range(len(turn) - 1, -1, -1):
            if turn[i].get("kind") == "agent":
                last_agent_idx = i
                break
        for i, it in enumerate(turn):
            if i != last_agent_idx and it.get("kind") == "agent" and is_no_reply(it.get("text")):
                continue
            out.append(it)
        turn.clear()

    for it in items:
        if it.get("kind") in ("user", "inbox", "wake"):
            flush()
        turn.append(it)
    flush()
    return out


_BG_SHELL_WRAPPERS = frozenset(("nohup", "time"))
_BG_SKIP_SEGS = frozenset(("cd", "export", "unset", "set", "source", ".", "mkdir", "true", ":"))
_BG_CONTROL_KW = frozenset(("until", "while", "for", "if", "case", "{", "(", "[[", "["))
_BG_SSH_VAL_FLAGS = frozenset(("-b", "-c", "-D", "-E", "-e", "-F", "-I", "-i", "-J", "-L", "-l",
                               "-m", "-O", "-o", "-p", "-Q", "-R", "-S", "-W", "-w"))
_BG_TIMEOUT_VAL_FLAGS = frozenset(("-k", "--kill-after", "-s", "--signal"))
_BG_INTERPRETERS = frozenset(("python", "python3", "node", "ruby", "perl"))
_BG_SHELLS = frozenset(("bash", "sh", "zsh", "dash"))
_BG_MULTI_WORD_CMDS = frozenset(("iosdev", "uv", "npm", "pnpm", "yarn", "npx", "bun", "cargo",
                                 "go", "git", "gh", "docker", "wrangler", "xcodebuild", "pytest",
                                 "vitest", "swift", "make", "redeploy"))


def _shlex_tokens(text):
    """Tokenize a shell snippet preserving operators (&&, ;, |, >), or None on unbalanced quotes."""
    try:
        lex = shlex.shlex(text, posix=True, punctuation_chars=True)
        lex.whitespace_split = True
        return list(lex)
    except ValueError:
        return None


def _short_host(target):
    h = str(target or "").strip().rsplit("@", 1)[-1]
    if not h:
        return ""
    if h.count(".") >= 2 and len(h) > 24:
        return h.split(".", 1)[0]
    return h


def _first_meaningful_segment(tokens):
    """Split on top-level ';' / '&&' and pick the first non-boilerplate command segment."""
    segs = []
    cur = []
    for tok in tokens:
        if tok in (";", "&&"):
            if cur:
                segs.append(cur)
                cur = []
        else:
            cur.append(tok)
    if cur:
        segs.append(cur)
    if not segs:
        return []
    for i, seg in enumerate(segs):
        j = 0
        while j < len(seg) and re.match(r"^[A-Za-z_][A-Za-z0-9_]*=", seg[j]):
            j += 1
        head = seg[j] if j < len(seg) else ""
        if head in _BG_SKIP_SEGS:
            continue
        if head == "sleep" and i + 1 < len(segs):
            continue
        return seg[j:]
    return segs[-1]


def _trim_pipeline_and_redirs(tokens):
    """Keep the primary command before pipes, redirections, or backgrounding."""
    out = []
    for i, tok in enumerate(tokens):
        if tok in ("|", "||", "&", ">", ">>", "<", "<<", "&>", ">&"):
            break
        if tok.isdigit() and i + 1 < len(tokens) and tokens[i + 1] in (">", ">>", "<", ">&"):
            break
        if re.match(r"^\d*[<>]", tok):
            break
        out.append(tok)
    return out


def _command_bg_title(command):
    """Readable short label for a background shell command when the tool call omitted description."""
    raw = " ".join(str(command or "").split()).strip()
    if not raw:
        return "background task"
    host = ""
    cur = raw
    for _ in range(6):
        tokens = _shlex_tokens(cur)
        if not tokens:
            break
        seg = _trim_pipeline_and_redirs(_first_meaningful_segment(tokens))
        if not seg:
            break
        i = 0
        unwrapped = False
        while i < len(seg):
            tok = seg[i]
            if re.match(r"^[A-Za-z_][A-Za-z0-9_]*=", tok):
                i += 1
                continue
            base = os.path.basename(tok)
            if base in _BG_SHELL_WRAPPERS:
                i += 1
                continue
            if base == "env":
                i += 1
                while i < len(seg):
                    if seg[i] in ("-u", "-C", "-S") and i + 1 < len(seg):
                        i += 2
                    elif seg[i].startswith("-") or re.match(r"^[A-Za-z_][A-Za-z0-9_]*=", seg[i]):
                        i += 1
                    else:
                        break
                continue
            if base in ("timeout", "gtimeout"):
                i += 1
                while i < len(seg) and seg[i].startswith("-"):
                    flag = seg[i]
                    i += 2 if flag in _BG_TIMEOUT_VAL_FLAGS and i + 1 < len(seg) else 1
                if i < len(seg) and re.match(r"^\d+(?:\.\d+)?[smhd]?$", seg[i]):
                    i += 1
                continue
            if base in ("nice", "caffeinate", "sudo", "stdbuf", "arch"):
                i += 1
                while i < len(seg) and seg[i].startswith("-"):
                    i += 2 if seg[i] in ("-n", "-t", "-u", "-o", "-e", "-i") and i + 1 < len(seg) else 1
                continue
            if base == "ssh":
                i += 1
                while i < len(seg) and seg[i].startswith("-"):
                    flag = seg[i]
                    if flag in _BG_SSH_VAL_FLAGS and i + 1 < len(seg):
                        i += 2
                    else:
                        i += 1
                if i < len(seg):
                    host = host or _short_host(seg[i])
                    i += 1
                if i < len(seg):
                    cur = " ".join(seg[i:]) if len(seg[i:]) > 1 else seg[i]
                    unwrapped = True
                else:
                    return clip("ssh " + host, 60) if host else "ssh"
                break
            if base in _BG_SHELLS and i + 2 < len(seg) and re.fullmatch(r"-[a-zA-Z]*c[a-zA-Z]*", seg[i + 1]):
                cur = seg[i + 2]
                unwrapped = True
                break
            break
        if unwrapped:
            continue
        seg = seg[i:]
        if not seg:
            break
        head = seg[0]
        if head in _BG_CONTROL_KW:
            return clip("command on " + host, 60) if host else "background command"
        base = os.path.basename(head)
        rest = seg[1:]
        label = ""
        if base == "remote-sim.sh":
            for j, a in enumerate(rest):
                if a == "--uitest-file" and j + 1 < len(rest):
                    stem = os.path.splitext(os.path.basename(rest[j + 1]))[0]
                    if stem:
                        label = stem
                        break
            if not label:
                label = base
        elif base in _BG_INTERPRETERS or re.fullmatch(r"python3(?:\.\d+)?", base):
            prog = "python3" if base.startswith("python3") else base
            if "-c" in rest or "-e" in rest:
                label = prog + " script"
            else:
                mod = ""
                for j, a in enumerate(rest):
                    if a == "-m" and j + 1 < len(rest):
                        mod = rest[j + 1]
                        target = next((os.path.basename(x).split(".", 1)[0] for x in rest[j + 2:] if not x.startswith("-")), "")
                        label = (mod + (" " + target if target else "")) if mod in ("unittest", "pytest") else ("%s -m %s" % (prog, mod))
                        break
                if not label:
                    script = next((x for x in rest if not x.startswith("-")), "")
                    label = ("%s %s" % (prog, os.path.basename(script))) if script else prog
        elif base in _BG_SHELLS:
            script = next((x for x in rest if not x.startswith("-")), "")
            label = os.path.basename(script) if script else base
        elif base in _BG_MULTI_WORD_CMDS:
            picked = [base]
            skip_next = False
            for a in rest:
                if skip_next:
                    skip_next = False
                    continue
                if a.startswith("-"):
                    if a in ("-C", "-f", "-o", "--ref", "--device", "--scheme", "--destination", "-p"):
                        skip_next = True
                    continue
                if "$" in a or len(a) > 36:
                    continue
                picked.append(os.path.basename(a) if "/" in a else a)
                if len(picked) >= 3:
                    break
            label = " ".join(picked)
        else:
            arg = next((x for x in rest if not x.startswith("-") and "$" not in x and len(x) <= 32), "")
            if arg and "/" in arg:
                arg = os.path.basename(arg)
            label = ("%s %s" % (base, arg)).strip() if arg else base
        if host and host not in label:
            label = "%s on %s" % (label, host)
        return clip(label, 60)
    return clip("command on " + host, 60) if host else (tools.cmd(raw, 60) or "background command")


def _tool_bg_title(tool):
    """Short human-readable label for a background task, preferring its tool description."""
    if not isinstance(tool, dict):
        return "background task"
    desc = " ".join(str(tool.get("desc") or "").split()).strip()
    if desc:
        return clip(desc, 60)
    if tool.get("command"):
        return _command_bg_title(tool.get("command"))
    for key in ("summary", "done", "doing"):
        val = " ".join(str(tool.get(key) or "").split()).strip()
        if val:
            return clip(val, 60)
    return "background task"


def _is_midstream_heal_items(items):
    """True when a step's items represent the runner's own mid-stream 400 recovery prompt."""
    return any(
        isinstance(it, dict)
        and (it.get("sender") == "agentix" or str(it.get("text") or "").startswith(RUNNER_NOTE))
        and any(m in str(it.get("text") or "") for m in (MIDSTREAM_400_HEAL_MARKER, TRANSIENT_404_HEAL_MARKER))
        for it in (items or ())
    )


def retried_errors(steps):
    """Error steps (kind=17) the run got past. agy writes one for every failed model call and then retries,
    several times in a row when the upstream keeps failing ("API error (attempt 1): ... EOF", attempt 2, ...).
    Only an error the run stopped on is worth showing: any model response (kind=15, a silent NO_REPLY one
    too) later in the same turn means it did not. A turn starts with new input: the user's message (14) or
    something delivered to the agent (101), such as a timer whose turn failed on its own. An automatic
    mid-stream 400 recovery prompt sent by the runner continues the same turn so a successful retry hides
    the transient 400 step that triggered it."""
    retried, pending = set(), []
    for idx in sorted(steps):
        (kind, _status, _size), items = steps[idx]
        if kind == 17:
            pending.append(idx)
        elif kind == 15:
            retried.update(pending)
            pending.clear()
        elif kind == 14:
            if not _is_midstream_heal_items(items):
                pending.clear()
        elif kind == 101:
            pending.clear()
    return retried


# --- Mid-stream HTTP 400 / InvalidArgument classification & bounded self-heal ----------------

# Upstream 400 / InvalidArgument error signatures across Antigravity (Cloud Code) and Claude Code.
_HTTP_400_RE = re.compile(
    r"\b(?:INVALID_ARGUMENT|InvalidArgument|invalid_request_error)\b"
    r"|\bHTTP\s*400\b|\bcode\s*400\b|\bAPI\s+Error:\s*400\b|\bstatus(?:\s*code)?\s*[:=]?\s*400\b",
    re.I,
)

# Input-side / structural / persistent 400 reasons that must NEVER trigger generation-side auto-heal,
# even if a prior step in the turn produced output.
_NON_RECOVERABLE_400_RE = re.compile(
    r"context[_\s-]*length|maximum\s+context|prompt\s+is\s+too\s+long"
    r"|too\s+many\s+tokens|token\s+(?:count|limit)\s+exceed|exceeds?\s+the\s+maximum\s+(?:number\s+of\s+)?tokens?"
    r"|input\s+token|max_tokens|thinking[_\s-]*budget|payload\s+too\s+large|request\s+payload\s+size"
    r"|image|mime[\s_-]*type|media[\s_-]*type|base64|attachment|\bpdf\b|\baudio\b|\bvideo\b"
    r"|function_declarations|missing\s+field|invalid\s+schema|json\s+schema"
    r"|tool_use_id|tool_result|without\s+tool_result|unexpected\s+tool_use"
    r"|messages\.\d+|contents\[\d+\]|thinking\s+block|invalid\s+signature|redacted_thinking"
    r"|cannot\s+be\s+empty|must\s+be\s+followed\s+by"
    r"|api[_\s-]*key|unauthoriz|authentication|permission|forbidden|billing|credit\s+balance"
    r"|invalid\s+model|model\s+not\s+found|unsupported\s+model"
    r"|safety|content\s+filter|usage\s+policy|refusal|quota|resource_exhausted|\b429\b",
    re.I,
)

_ERROR_ECHO_PREFIX_RE = re.compile(
    r"^(?:(?:internal|api|transport|agent\s+executor)\s+)?error\b|^request\s+failed\b",
    re.I,
)

MIDSTREAM_400_RETRY_DELAY = 0.5  # brief settle pause before sending the bounded auto-heal prompt
MIDSTREAM_400_HEAL_MARKER = "The previous streamed response was interrupted mid-turn by HTTP 400"
MIDSTREAM_400_HEAL_TEXT = (
    RUNNER_NOTE
    + MIDSTREAM_400_HEAL_MARKER
    + " (InvalidArgument). This usually happens when too many concurrent tool calls are issued in one turn, or a single tool argument payload is too large"
    " (such as embedding long prose or deeply nested JSON).\n\n"
    "Please adjust this step and continue the original task (do not repeat steps that already succeeded):\n"
    "1. Split concurrent tool calls into smaller sequential steps (one or a few lightweight calls at a time);\n"
    "2. If an argument carries long text or complex data, write it to a file first and reference it concisely;\n"
    "3. Keep the original goal and continue."
)


# Cloud Code (Antigravity) now and then fails one model call with "NOT_FOUND (code 404): Requested entity
# was not found." The conversation is intact and the next call succeeds, so the turn is retried once.
_TRANSIENT_404_RE = re.compile(r"Requested entity was not found", re.I)
TRANSIENT_404_HEAL_MARKER = "The previous model request returned a transient HTTP 404"
TRANSIENT_404_HEAL_TEXT = (
    RUNNER_NOTE
    + TRANSIENT_404_HEAL_MARKER
    + " (NOT_FOUND). This is a temporary upstream model error and the session is intact. "
    "Please continue the original task without repeating steps that already succeeded."
)


CODEX_401_HEAL_TEXT = (
    RUNNER_NOTE
    + "The previous request hit HTTP 401 due to an expired ChatGPT session or plan change; the runner refreshed credentials and restarted the Codex host. "
    "Please respond to and complete the previous user message."
)


def _new_stream_state(t0):
    return {
        "start": t0,
        "first": None,
        "text": None,
        "last": None,
        "gap": 0.0,
        "updates": 0,
        # Per-model-call wave progress: resets whenever a tool call finishes so an input-side 400
        # caused by a tool's output is never mistaken for mid-stream generation progress.
        "wave_start": t0,
        "wave_thought_chars": 0,
        "wave_text_chars": 0,
        "wave_text_count": 0,
        "wave_text_head": "",
        "wave_tool_started": 0,
    }


def _reset_stream_wave(st, t):
    st["wave_start"] = t
    st["wave_thought_chars"] = 0
    st["wave_text_chars"] = 0
    st["wave_text_count"] = 0
    st["wave_text_head"] = ""
    st["wave_tool_started"] = 0


def _record_stream_update(st, kind, update, t, text=""):
    if kind == "agent_thought_chunk":
        s = (text or "").strip()
        if s:
            st["wave_thought_chars"] = int(st.get("wave_thought_chars") or 0) + len(s)
    elif kind == "agent_message_chunk":
        s = (text or "").strip()
        if s:
            st["wave_text_chars"] = int(st.get("wave_text_chars") or 0) + len(s)
            st["wave_text_count"] = int(st.get("wave_text_count") or 0) + 1
            head = str(st.get("wave_text_head") or "")
            if len(head) < 512:
                st["wave_text_head"] = (head + (" " if head else "") + s)[:512]
    elif kind in ("tool_call", "tool_call_update"):
        status = str((update or {}).get("status") or "").lower()
        if status in ("completed", "failed", "cancelled"):
            _reset_stream_wave(st, t)
        elif kind == "tool_call":
            st["wave_tool_started"] = int(st.get("wave_tool_started") or 0) + 1


def _is_error_echo_text(sample_text, error_text):
    """True when streamed assistant text is just the engine echoing the API error itself."""
    s = " ".join((sample_text or "").split()).strip()
    e = " ".join((error_text or "").split()).strip()
    if not s:
        return True
    if _HTTP_400_RE.search(s) or _ERROR_ECHO_PREFIX_RE.search(s):
        return True
    if e and (s in e or e in s):
        return True
    return False


def _extract_turn_db_error(steps, retried_steps, after_idx):
    """If the turn ended on a new unretried DB error step (kind=17) after `after_idx`, return
    `(err_idx, err_text, db_prev_progress, db_prev_non_model)`, else None.

    `agy acp` often catches model-call errors internally, writes step kind=17 (after a failed
    kind=15 planner step), and returns stopReason='end_turn' without raising an ACP error."""
    if not steps:
        return None
    ordered = [idx for idx in sorted(steps) if idx > after_idx]
    if not ordered:
        return None
    err_pos = None
    for pos, idx in enumerate(ordered):
        kind = steps[idx][0][0]
        if kind == 17 and idx not in retried_steps:
            err_pos = pos
        elif kind in (14, 15, 101):
            err_pos = None
    if err_pos is None:
        return None
    err_idx = ordered[err_pos]
    items = steps[err_idx][1] or []
    err_text = next((str(it.get("text") or "").strip() for it in items if it.get("kind") == "error"), "")
    db_prev_progress = False
    db_prev_non_model = False
    if err_pos > 0:
        prev_idx = ordered[err_pos - 1]
        (prev_kind, _prev_status, _), prev_items = steps[prev_idx]
        if prev_kind == 15:
            db_prev_progress = any(
                it.get("kind") in ("thought", "agent") and bool(str(it.get("text") or "").strip())
                for it in (prev_items or ())
            )
        elif prev_kind in (14, 132, 101):
            db_prev_non_model = True
    return err_idx, err_text, db_prev_progress, db_prev_non_model


def classify_midstream_400(
    error_text,
    stream_state,
    *,
    db_prev_progress=False,
    db_prev_non_model=False,
    stop=None,
    cancelled=False,
    detached=False,
    already_retried=False,
):
    """Classify whether a failed prompt hit a generation-side mid-stream HTTP 400 / InvalidArgument
    that is safe to auto-heal once, vs an input-side / persistent 400 or non-400 failure.

    Returns `(should_heal: bool, reason: str)`.
    """
    if detached:
        return False, "detached"
    if cancelled or stop == "cancelled":
        return False, "cancelled"
    if already_retried:
        return False, "already_retried"
    err = (error_text or "").strip()
    if not err:
        return False, "no_error"
    if _TRANSIENT_404_RE.search(err):
        return True, "transient_404"
    if not _HTTP_400_RE.search(err):
        return False, "not_400"
    if _NON_RECOVERABLE_400_RE.search(err):
        return False, "non_recoverable_400"
    st = stream_state or {}
    thought_chars = int(st.get("wave_thought_chars") or 0)
    tool_started = 0 if db_prev_non_model else int(st.get("wave_tool_started") or 0)
    text_chars = int(st.get("wave_text_chars") or 0)
    has_non_error_text = text_chars > 0 and not _is_error_echo_text(st.get("wave_text_head"), err)
    if not (thought_chars > 0 or has_non_error_text or tool_started > 0 or db_prev_progress):
        return False, "no_generation_progress"
    return True, "midstream_400"


def _is_compact_command(text):
    """True when `text` is a `/compact` slash command (auto or manual)."""
    words = (text or "").strip().split()
    return bool(words and words[0].lower() == "/compact")


def _is_compact_turn(turn):
    """True ONLY when the turn was opened by a `/compact` command (never mid-turn auto-compaction)."""
    first = turn[0] if turn else None
    if not first or first[1] != 14:
        return False
    _, _, _, first_items = first
    if first_items:
        return any(
            it.get("kind") in ("user", "inbox") and _is_compact_command(it.get("text"))
            for it in first_items
        )
    # `step_items` suppresses `/compact` user steps to `[]`; confirm this turn actually ran a
    # compaction checkpoint so empty non-compact user steps never get misclassified.
    return any(
        kind == STEP_TYPE_CHECKPOINT
        or any(it.get("kind") == "event" and it.get("event") == "compacted" for it in items)
        for _, kind, _, items in turn
    )


def task_wake_steps(steps):
    """Step indices of agy background-task / idle-task SYSTEM_MESSAGE notifications that follow
    a finished PLANNER_RESPONSE (with an agent reply), waking a new turn. Promoted to
    kind='wake', source='task' in load_db and treated as turn boundaries in silent_turn_steps."""
    wakes = set()
    prev_step = None
    for idx in sorted(steps):
        (kind, status, _), items = steps[idx]
        if (
            kind == 101
            and len(items) == 1
            and items[0].get("kind") == "note"
            and items[0].get("_task_wake")
            and prev_step is not None
            and prev_step[1] in DONE
            and (
                (prev_step[0] == 15 and any(it.get("kind") == "agent" for it in prev_step[2]))
                or (prev_step[0] == 132 and any(messaging.is_terminal_messaging_item(it) for it in prev_step[2]))
            )
        ):
            wakes.add(idx)
        if items or kind in (14, 15, 17, 132):
            prev_step = (kind, status, items)
    return wakes


def silent_turn_steps(steps):
    """Step indices belonging to turns whose final finished agent reply is NO_REPLY, or silent
    `/compact` turns. Such turns stay visible in the transcript for now, but send no push, mark
    nothing unread, and do not bump sidebar ordering; unretried errors (kind=17) still notify."""
    silent = set()
    turn = []
    task_wakes = task_wake_steps(steps)

    def flush():
        if not turn:
            return
        if _is_compact_turn(turn):
            silent.update(idx for idx, _, _, _ in turn)
            turn.clear()
            return
        # Explicit messaging turns: any done `user_message` with notify=True makes the turn audible;
        # otherwise a done `no_reply_needed` or notify=False `user_message` marks the turn silent.
        has_audible_msg = False
        has_silent_explicit = False
        for _, kind, status, items in turn:
            if kind == 132 and status in DONE:
                for it in items:
                    if messaging.is_user_message_item(it):
                        if messaging.user_message_notify(it):
                            has_audible_msg = True
                        else:
                            has_silent_explicit = True
                    elif messaging.is_no_reply_item(it) or messaging.is_update_message_item(it):
                        has_silent_explicit = True
        if has_audible_msg:
            turn.clear()
            return
        if has_silent_explicit:
            silent.update(idx for idx, _, _, _ in turn)
            turn.clear()
            return
        last_agent = None
        for _, kind, status, items in reversed(turn):
            if kind == 15 and status in DONE:
                it = next(
                    (i for i in reversed(items) if i.get("kind") == "agent" and (i.get("text") or "").strip()),
                    None,
                )
                if it is not None:
                    last_agent = it
                    break
        if last_agent is not None and is_no_reply(last_agent.get("text")):
            silent.update(idx for idx, _, _, _ in turn)
        turn.clear()

    for idx in sorted(steps):
        (kind, status, _), items = steps[idx]
        if kind == 14 or idx in task_wakes or (kind == 101 and any(it.get("kind") in ("wake", "inbox") for it in items)):
            flush()
        turn.append((idx, kind, status, items))
    flush()
    return silent


class Session:
    def __init__(self, sid, source):
        self.id = sid
        self.source = source  # "cli": the runner can drive it; "app": Antigravity's own, read only
        self.meta = {}  # title, archived, pinned, cwd, parent, agent, steps
        self.cwd = None
        self.steps = {}  # idx -> ((type, status, size), [items])
        self.step_times = {}  # idx -> max(created_ts, completed_ts)
        self.retried_steps = set()
        self.db_items = []
        self._steps_ver = 0
        self._steps_cache = None
        self._artifact_transcript_cache = None
        self._folded_transcript = None
        self._explicit_items_cache = None
        self.db_stamp = None
        self.updated = 0.0
        self._planner_finished_at = None  # agy terminal step, independent of older command writes
        self.planner_done = -1  # index of the newest finished model response
        self.open_planner = set()
        self.db_slim_snap = {}
        self.tail_group = 0
        self.user_steps = 0
        # agy's own time to first token of the first model call after each of your messages, by the
        # message's step: put on the message's item, for the live card's header.
        self.ttft = {}  # message step -> {"ttft", "pendingSecs", "prepSecs"}
        self.ttft_asked = set()
        self.last_send = 0.0  # when the runner last took a message from you for this conversation
        self.stopped_at = 0.0  # when Stop was last pressed for this conversation
        self.last_start = None  # {"at", "secs", "kind"}: the last wait for agy to start or load this conversation
        self._seen_user_step = 0
        self._prev_turn = False
        self._turn_dropped_at = 0.0
        self.last_step = None  # (type, status, tool name)
        self.running = False  # a recent step is unfinished
        self._bg_cleared_at = 0.0  # background tasks started at or before this died with their host/reload
        self.tail = []  # text streaming in over ACP that the file does not hold yet
        self.tail_open = False
        self._wave_step_base = -1  # highest step idx before the current prompt/tool wave
        self.pending = []  # messages sent from here that the file does not hold yet
        self.sent = {}  # item id -> what was sent
        self.pending_deliveries = {}  # item id -> delivery awaiting reconciliation with a surviving host
        self.loaded_in = None  # (account, folder) of the agy process that has it loaded (see `loaded`)
        self.loaded_host = None  # specific pooled Acp instance holding it (invalidates on host stop/replace)
        self.loaded_gen = 0  # generation of `loaded_host` when loaded (invalidates on in-place restart)
        self.loading = False
        self.pending_model = None
        self.compacting = False
        self.compact_steps = set()
        self._compact_scheduled = False
        self._compact_last_at = 0.0
        self._compact_cooldown_until = 0.0
        self._compact_last_user_steps = -1
        self._compact_last_planner_done = -1
        self.loaded_at = 0.0  # monotonic timestamp when session/load completed
        self.replay_until = 0.0  # monotonic deadline to suppress async session/load history replay
        self.replay_confirmed = False  # True once a post-load user_message_chunk confirms history replay
        self.turn = False  # a prompt we sent is running
        self.inflight = 0  # our session/prompt calls agy has not answered yet
        self.stream = None  # timing of the running prompt, for telemetry
        self.queue = []
        self.models = None
        self._model = None  # see `model`
        self.question = None
        self.snapshot = {}  # slim item id -> serialized, as last sent to clients
        self.snapshot_ready = False  # an empty transcript can also be a published baseline
        self.last_live_flush = 0.0
        self.state_sent = None
        self.models_sent = None
        self._models_obj_sent = None
        self._last_working = False
        self._last_pose = "idle"
        self._last_bg_key = ()
        self.progress_sent = None
        self.dirty = True

    @property
    def mine(self):
        return STORE.org["sessions"].get(self.id) or {}

    @property
    def model(self):
        """The model the engine reported or was told. Kept in organize.json too: the engine only reports it when the
        conversation is loaded, so after a runner restart an untouched conversation would otherwise have none."""
        return self._model

    @model.setter
    def model(self, value):
        self._model = value
        if value and self.mine.get("model") != value:
            with STORE.lock:
                STORE.org["sessions"].setdefault(self.id, {})["model"] = value
                with contextlib.suppress(OSError):
                    STORE.save_org()

    @property
    def db_path(self):
        return os.path.join(DIRS[self.source], "conversations", self.id + ".db")

    # reading the file ----------------------------------------------------------------------

    def read_db(self):
        """Re-read the steps that changed. Returns True when anything did. The caller holds STORE.lock."""
        return self.apply_db(self.load_db())

    def load_db(self):
        """The slow half of read_db, run without STORE.lock: stat the file, fetch the steps that changed
        and parse them into what the session will hold. Returns a plan for apply_db, or None when there is
        nothing to take. Parsing every conversation under the lock at startup held up every request for
        about 12 seconds after each runner restart."""
        path = self.db_path
        base_stamp, base_steps = self.db_stamp, self.steps
        stamp, changed = [], 0.0
        for p in (path, path + "-wal"):
            try:
                st = os.stat(p)
                stamp.append((st.st_mtime, st.st_size))
                if st.st_size:  # readers leave an empty -wal behind, with their own time on it
                    changed = max(changed, st.st_mtime)
            except OSError:
                stamp.append(None)
        if stamp == base_stamp:
            return None
        plan = {"base": (base_stamp, base_steps), "stamp": stamp}
        if stamp[0] is None:
            plan["gone"] = bool(base_stamp is not None and base_stamp[0] is not None and (self.db_items or base_steps))
            return plan

        def read(con):
            heads = con.execute("select idx, step_type, status, length(step_payload) from steps order by idx").fetchall()
            want = [h[0] for h in heads if (base_steps.get(h[0]) or (None,))[0] != tuple(h[1:])]
            rows = {}
            for i in range(0, len(want), 200):
                part = want[i:i + 200]
                q = "select idx, step_payload from steps where idx in (%s)" % ",".join("?" * len(part))
                rows.update(con.execute(q, part).fetchall())
            return heads, rows

        try:
            (heads, rows), used_immutable = _with_db(path, read)
        except sqlite3.Error:
            return None  # mid-write or not a conversation yet: try again on the next pass
        had_steps = bool(base_steps)
        if used_immutable and had_steps:
            head_ids = {h[0] for h in heads}
            if set(base_steps) - head_ids:
                return None  # never let immutable=1 (which skips -wal) erase already-read steps
            for idx, kind, status, size in heads:
                prev = base_steps.get(idx)
                if prev and ((prev[0][1] in DONE and status not in DONE) or size < prev[0][2]):
                    return None
        first_read = base_stamp is None
        steps, step_times = dict(base_steps), dict(self.step_times)
        planner_finished_at = None
        if heads and heads[-1][1] == 15 and heads[-1][2] in DONE:
            last = heads[-1][0]
            if last not in rows and last == self.planner_done:
                planner_finished_at = self._planner_finished_at
        for idx, kind, status, size in heads:
            if idx not in rows:
                continue
            payload = rows[idx] or b""
            if kind == 17 and idx not in base_steps and not first_read:
                TELEMETRY.record("run_error", session=self.id, step=idx,
                                 interrupted=b"stream was interrupted" in payload,
                                 text=b" ".join(re.findall(rb"[\x20-\x7e]{12,}", payload)[:3]).decode("ascii", "replace")[:300])
            m = Msg(payload)
            step_times[idx] = max(m.int(5, 1, 1), m.int(5, 8, 1))
            if idx == heads[-1][0] and kind == 15 and status in DONE:
                # The reply may have finished well before the latest database
                # write, even on a cold read. Never time it from its start.
                end = m.msg(5, 8)
                planner_finished_at = end.int(1) + end.int(2) / 1e9 if end.int(1) else changed
            try:
                items = step_items(idx, kind, status, m, sid=self.id)
            except Exception:
                items = []
            steps[idx] = ((kind, status, size), items)
        if not used_immutable:
            for idx in set(steps) - {h[0] for h in heads}:
                del steps[idx]
                step_times.pop(idx, None)
        order = sorted(steps)
        retried = retried_errors(steps)
        # An agy background-task or idle-task notification arriving after the agent ended its turn
        # (previous step was a finished agent reply) woke the new turn: promote it to a task wake
        # (terminal icon), not a hidden note, so the new turn splits cleanly from the prior reply.
        task_wakes = task_wake_steps(steps)
        db_items = [
            (dict({k: it[k] for k in ("id", "ts", "ord") if k in it}, kind="wake", text="", source="task")
             if idx in task_wakes
             else ({k: v for k, v in it.items() if k != "_task_wake"} if "_task_wake" in it else it))
            for idx in order if idx not in retried for it in steps[idx][1]
        ]
        fresh = {it["id"] for idx in rows if idx in steps for it in steps[idx][1]}
        fresh.update(it["id"] for idx in task_wakes for it in steps[idx][1])
        for it in db_items:  # a sender given by conversation id reads better by name
            other = STORE.sessions.get(it.get("sender") or "")
            if other:
                it["sender"] = other.title
                fresh.add(it["id"])
        # Only the steps just read changed: serializing all of a long conversation's items again on
        # every write (thousands of them, several times a second while it runs) held up everything else.
        old_snap = self.db_slim_snap
        slim_snap = {it["id"]: (old_snap.get(it["id"]) if it["id"] not in fresh else None)
                     or json.dumps(slim_item(it), ensure_ascii=False, sort_keys=True) for it in db_items}

        def tool_name(idx):
            its = steps[idx][1]
            return its[0]["tool"]["name"] if its and its[0]["kind"] == "tool" else None

        plan.update(
            heads=heads, rows=rows, steps=steps, step_times=step_times, retried=retried, db_items=db_items,
            planner_finished_at=planner_finished_at,
            slim_snap=slim_snap, keep_stamp=bool(used_immutable and had_steps and stamp[1] and stamp[1][1]),
            updated=max(self.updated, changed) if used_immutable else changed,
            # The newest finished model response, by step index: a count would go down when agy clears old
            # steps, leaving a streamed tail that waits for it to grow on screen for good.
            planner_done=max((h[0] for h in heads if h[1] == 15 and h[2] in DONE), default=-1),
            open_planner={"s%d" % h[0] for h in heads if h[1] == 15 and h[2] not in DONE},
            user_steps=sum(1 for h in heads if h[1] == 14),
            last_step=(heads[-1][1], heads[-1][2], tool_name(heads[-1][0])) if heads else None,
            # A command can still be running behind a finished model turn, so look a few steps back.
            running=any(h[2] not in DONE and tool_name(h[0]) not in QUIET_TOOLS for h in heads[-12:]),
        )
        return plan

    def apply_db(self, plan):
        """Take what load_db read, under STORE.lock. Returns True when anything changed. A plan made
        before another read was taken is dropped: that read is as new or newer."""
        if plan is None or self.db_stamp != plan["base"][0] or self.steps is not plan["base"][1]:
            return False
        if "gone" in plan:
            self.db_stamp = plan["stamp"]
            if not plan["gone"]:
                return False
            self.steps = {}
            self.step_times = {}
            self.retried_steps = set()
            self._wave_step_base = -1
            self.db_items = []
            self._steps_ver += 1
            self.db_slim_snap = {}
            self.last_step = None
            self._planner_finished_at = None
            self.running = False
            self.dirty = True
            return True
        if not plan["keep_stamp"]:
            self.db_stamp = plan["stamp"]
        # A checkpoint or metadata write can touch the database long after the
        # last step. Restarting the quiet timer would turn a reply back into
        # commentary while the engine keeps its prompt open.
        if plan["rows"] or len(plan["steps"]) != len(self.steps) or not self.steps:
            self.updated = plan["updated"]
        self.steps, self.step_times = plan["steps"], plan["step_times"]
        self._planner_finished_at = plan["planner_finished_at"]
        self.retried_steps = plan["retried"]
        self.db_items = plan["db_items"]
        self._steps_ver += 1
        self.db_slim_snap = plan["slim_snap"]
        for idx, out in self.ttft.items():  # agy's first-token times, which may have come in while this was read
            for it in (self.steps.get(idx) or (None, []))[1]:
                if any(it.get(k) != v for k, v in out.items()):
                    it.update(out)
                    self.db_slim_snap[it["id"]] = json.dumps(slim_item(it), ensure_ascii=False, sort_keys=True)
        for k in ("planner_done", "open_planner", "user_steps", "last_step", "running"):
            setattr(self, k, plan[k])
        self._want_ttft(plan["heads"])
        self.dirty = True
        return True

    def _want_ttft(self, heads):
        """Once the first model call after your newest message has finished, ask agy how long it
        took to its first token (it only reports a call once the call is over)."""
        user = next((h[0] for h in reversed(heads) if h[1] == 14), None)
        if user is None or user in self.ttft or user in self.ttft_asked:
            return
        # Only a message just sent, to a conversation agy has loaded: the live card is gone for older
        # ones, and reading every conversation at startup would ask agy about all of them.
        if not self.loaded or now() - (self.step_times.get(user) or 0) > 600:
            return
        reply = next((h for h in heads if h[0] > user and h[1] == 15), None)
        if not reply or reply[2] not in DONE:
            return
        self.ttft_asked.add(user)
        threading.Thread(target=self._fetch_ttft, args=(user, reply[0]), daemon=True).start()

    def _fetch_ttft(self, user, reply):
        """Where the wait before the first token went, from agy's own SQLite records: pending (the runner took
        the message until agy recorded it), preparing (until agy made the model call: loading, hooks,
        system messages) and the call's time to first token."""
        try:
            calls = _agy_generator_metadata(self)
            steps = _agy_trajectory_steps(self)
        except Exception as e:
            log("ttft failed", self.id, e)
            return
        call = next((c for c in calls if reply in [int(i) for i in c.get("stepIndices") or []]), None)
        ttft = (call or {}).get("chatModel", {}).get("timeToFirstToken")
        if not ttft:
            return

        def created(i):
            return stamp_of(((steps[i] if i < len(steps) else {}).get("metadata") or {}).get("createdAt"))

        out = {"ttft": round(seconds(ttft), 3)}
        took, asked = created(user), created(reply)
        if took and 0 < took - self.last_send < 3600:
            out["pendingSecs"] = round(took - self.last_send, 3)
        if took and asked and asked >= took:
            out["prepSecs"] = round(asked - took, 3)
        st = self.last_start
        if st and st["at"] >= self.last_send - 1 and (not took or st["at"] <= took):
            out["startSecs"], out["startKind"] = st["secs"], st["kind"]
        TELEMETRY.record("ttft", session=self.id, step=reply, ms=out["ttft"] * 1000,
                         pending=out.get("pendingSecs"), prep=out.get("prepSecs"))
        with STORE.lock:
            self.ttft[user] = out
            for it in (self.steps.get(user) or (None, []))[1]:
                it.update(out)
                self.db_slim_snap[it["id"]] = json.dumps(slim_item(it), ensure_ascii=False, sort_keys=True)
            self.dirty = True
        STORE.wake()

    def full_item(self, item_id):
        m = re.match(r"s(\d+)", item_id)
        if not m:
            return None
        try:
            row = with_db(self.db_path, lambda con: con.execute(
                "select idx, step_type, status, step_payload from steps where idx=?", (int(m.group(1)),)).fetchone())
        except sqlite3.Error:
            return None
        if not row:
            return None
        it = next((it for it in step_items(row[0], row[1], row[2], row[3] or b"", full=True, sid=self.id) if it["id"] == item_id), None)
        return {k: v for k, v in it.items() if k != "_task_wake"} if it and "_task_wake" in it else it

    def media_bytes(self, step_idx, media_idx, thumb=False):
        """Return (bytes, mime) for one media entry inside a kind=14 user step."""
        try:
            row = with_db(self.db_path, lambda con: con.execute(
                "select step_payload from steps where idx=? and step_type=14", (step_idx,)).fetchone())
        except sqlite3.Error:
            row = None
        if not row:
            raise KeyError("step")
        medias = Msg(row[0] or b"").msg(19).msgs(9)
        if media_idx < 0 or media_idx >= len(medias):
            raise KeyError("media")
        mm = medias[media_idx]
        declared_mime = mm.str(1).strip()
        raw_thumb = mm.raw(6)
        thumb_bytes = bytes(raw_thumb) if isinstance(raw_thumb, (bytes, bytearray)) else b""
        raw_inline = mm.raw(2)
        inline_bytes = bytes(raw_inline) if isinstance(raw_inline, (bytes, bytearray)) else b""
        disk_path = mm.str(5).strip()
        if thumb and thumb_bytes:
            return thumb_bytes, sniff_mime(thumb_bytes, declared_mime or "application/octet-stream")
        if disk_path:
            allowed_root = os.path.join(DIRS[self.source], "brain", self.id, ".user_uploaded")
            safe_path = within_dir(allowed_root, disk_path)
            if safe_path and os.path.isfile(safe_path):
                try:
                    with open(safe_path, "rb") as f:
                        data = f.read()
                    return data, declared_mime or sniff_mime(data)
                except OSError:
                    pass
        if inline_bytes:
            return inline_bytes, declared_mime or sniff_mime(inline_bytes)
        if thumb_bytes:
            return thumb_bytes, sniff_mime(thumb_bytes, declared_mime or "application/octet-stream")
        raise KeyError("media")

    # the transcript ------------------------------------------------------------------------

    def _non_planner_max(self):
        return max(
            (idx for idx, ((stype, _, _), _) in self.steps.items()
             if stype != 15 and idx not in self.retried_steps),
            default=-1,
        )

    def _wave_floor(self):
        return max(self._wave_step_base, self._non_planner_max())

    def _committed_by_kind_after(self, floor):
        by_kind = {}
        for idx, ((stype, status, _), its) in self.steps.items():
            if idx <= floor or stype != 15 or status not in DONE or idx in self.retried_steps:
                continue
            if ("s%d" % idx) in self.open_planner:
                continue
            for it in its:
                kind = it.get("kind")
                if kind in ("agent", "thought"):
                    txt = (it.get("text") or "").strip()
                    if txt:
                        by_kind.setdefault(kind, []).append(txt)
        return by_kind

    @staticmethod
    def _tail_norm_text(t, final=False):
        txt = t.get("text") or ""
        if t.get("kind") == "agent":
            txt = strip_no_reply_lines(strip_cli_hints(txt), live=not final)
        return txt.strip()

    @classmethod
    def _tail_covered(cls, t, committed_by_kind, final=False):
        committed = committed_by_kind.get(t.get("kind"))
        if not committed:
            return False
        norm = cls._tail_norm_text(t, final=final)
        if not norm:
            return final
        if any(norm in c or (len(c) >= 40 and c in norm) for c in committed):
            return True
        if len(committed) > 1 or "\n" in norm:
            norm_compact = "".join(norm.split())
            joined_compact = "".join("".join(committed).split())
            if norm_compact == joined_compact or (len(norm_compact) >= 16 and norm_compact in joined_compact):
                return True
        return False

    def items(self):
        if self.tail:
            non_planner = self._non_planner_max()
            cur_floor = max(self._wave_step_base, non_planner)
            last_user = max(
                (idx for idx, ((stype, _, _), _) in self.steps.items()
                 if stype == 14 and idx not in self.retried_steps),
                default=-1,
            )
            last_tool = max(
                (idx for idx, ((stype, _, _), _) in self.steps.items()
                 if stype == 132 and idx not in self.retried_steps),
                default=-1,
            )
            committed_cache = {}

            def _committed_after(floor):
                if floor not in committed_cache:
                    committed_cache[floor] = self._committed_by_kind_after(floor)
                return committed_cache[floor]

            def _is_closed(t):
                return (not self.turn) or (not self.tail_open) or (t.get("group") != self.tail_group)

            def _is_covered(t, final=False):
                t_floor = t.get("wave_floor")
                if t_floor is None:
                    t_floor = cur_floor
                if self._tail_covered(t, _committed_after(t_floor), final=final):
                    return True
                # If a trailing chunk arrived after the following tool step already hit disk
                # (pushing t_floor past t["base"]), also check its own base step in the current
                # user turn once the text wave is closed.
                if final and not self.tail_open and t["base"] > last_user and last_tool > t["base"]:
                    if self._tail_covered(t, _committed_after(max(last_user, t["base"] - 1)), final=True):
                        return True
                return False

            self.tail = [
                t for t in self.tail
                if self.planner_done <= t["base"]
                and (self.turn or now() - t["ts"] < 8)
                and not (_is_closed(t) and _is_covered(t, final=True))
            ]
        else:
            _is_closed = lambda t: True
            _is_covered = lambda t, final=False: False
        in_q = {id(q) for q in self.queue}
        # A message sent before a runner restart lost its `turn` with the old process: it stays while the agent is
        # still at work, since agy takes a steer in only at its next step.
        def _keep_pending(p):
            if p.get("queued") or id(p) in in_q:
                return True
            if p.get("kind") == "error":
                if self.user_steps > p["base"]:
                    return False
                pb = p.get("planner_base")
                if pb is not None and self.planner_done > pb:
                    return False
                return True
            return not self._pending_committed(p) and (
                self.turn or now() - p["ts"] < 30 or (p.get("restored") and self.working)
            )

        self.pending = [p for p in self.pending if _keep_pending(p)]
        out = self.db_items
        if self.tail and self.open_planner:
            # The file already holds the unfinished turn the tail is streaming: show the tail only.
            out = [it for it in out if it["kind"] not in ("thought", "agent") or it["id"][:-1] not in self.open_planner]
        else:
            out = list(out)
        strip = ("base", "planner_base", "wave_floor", "group", "steer", "restored")
        # A board agent's wake, sent from here, is the posts it brings as messages from their senders straight away,
        # as its saved copy will be, never a moment as a message from the user.
        for p in self.pending:
            out += board_input({k: v for k, v in p.items() if k not in strip}, self.id)
        for t in self.tail:
            if _is_covered(t, final=_is_closed(t)):
                continue
            item = {k: v for k, v in t.items() if k not in strip}
            if t["kind"] == "agent":
                item["text"] = strip_no_reply_lines(strip_cli_hints(t["text"]), live=True)
            out.append(item)
        out = _drop_mid_turn_no_reply(out)
        # The text keeps the @id an agent wrote: the app resolves it when it draws (`SwarmMarkdown.mention`,
        # `AppModel.agentRuns`), so a mention always shows the agent's current mark, name and conversation.
        # Writing the conversation of the moment into the text instead froze a dead id into every older
        # message, and the agent's next engine left those as gray discs pointing at a retired conversation
        # (app-bugs#114, 2026-12-04).
        return out

    def _adopted_prompt_since(self, acp=None, _has_acp=False):
        """Start timestamp of an in-flight session/prompt still running in a surviving agyhost, or None."""
        if self.source not in ("cli", "claude", "codex"):
            return None
        if not _has_acp:
            acp = self._host_acp()
        if not (acp and acp.alive()):
            return None
        active = getattr(acp, "active_prompts", None)
        if not isinstance(active, dict):
            return None
        val = active.get(self.id)
        return val if isinstance(val, (int, float)) else None

    def _last_step_is_terminal_messaging(self):
        """True when the trailing contiguous tool batch is all DONE and contains a completed
        turn-ending explicit messaging tool (`send_message(last_message=True)` or `no_reply_needed`).
        Handles parallel batches such as `[no_reply_needed, post]` where `post` lands last."""
        if not self.last_step or self.last_step[0] != 132 or self.last_step[1] not in DONE:
            return False
        if not self.steps:
            return False
        found_terminal = False
        for idx in sorted(self.steps, reverse=True):
            (kind, status, _), items = self.steps[idx]
            if kind != 132:
                break
            if status not in DONE:
                return False
            if any(messaging.is_terminal_messaging_item(it) for it in items):
                found_terminal = True
        return found_terminal

    @property
    def working(self):
        if self.turn:
            return True
        acp = self._host_acp() if self.source in ("cli", "claude", "codex") else None
        if self._adopted_prompt_since(acp=acp, _has_acp=True) is not None:
            return True
        if self.source in ("cli", "claude", "codex"):
            # Any RUNNING step or recent tool result recorded before the current host started (or after it exited)
            # died with the previous host and must not read as working for 2 hours.
            if self._host_dead_for_bg(acp=acp, _has_acp=True):
                return False
            cutoff = self._bg_cutoff(acp=acp, _has_acp=True)
            if cutoff and self.updated <= cutoff:
                return False
        if self.running and now() - self.updated < 2 * 3600:  # older than that, agy died under it
            return True
        if self.last_step and self.last_step[0] in (14, 101, 132) and self.last_step[1] == 3 \
                and self.last_step[2] not in QUIET_TOOLS and not self._last_step_is_terminal_messaging() \
                and now() - self.updated < 90:
            # A message, a delivery or a tool result the model has not answered yet. Not once Stop was
            # pressed after the last message: a turn stopped before its first token ends on your message
            # (and the context agy adds after it, kind 101), and read as working for another 90 s
            # although agy had already stopped.
            return not self.stopped_at > self.last_send
        return False

    def _saved_message_ids(self):
        cached = getattr(self, "_saved_mids_cache", None)
        if cached is not None and cached[0] is self.db_items:
            return cached[1]
        mids = {it["message_id"] for it in self.db_items if it.get("message_id")}
        self._saved_mids_cache = (self.db_items, mids)
        return mids

    def _pending_committed(self, p):
        if self.user_steps > p.get("base", -1):
            return True
        mid = p.get("message_id")
        return bool(mid and mid in self._saved_message_ids())

    def _has_unqueued_user(self):
        in_q = {id(q) for q in self.queue}
        return any(p.get("kind") == "user" and not p.get("queued") and id(p) not in in_q and not self._pending_committed(p)
                   for p in self.pending)

    @property
    def waiting(self):
        """Inside its turn but parked on a schedule: agy keeps the turn
        open for hours, yet nothing runs until a message comes. The app shows that as a finished turn."""
        ps = self._adopted_prompt_since()
        if ps is not None and ps > (self.updated or 0):
            return False
        return bool(self.last_step and self.last_step[2] in QUIET_TOOLS and not self.streaming
                    and not self._has_unqueued_user())

    @property
    def _quiet_planner(self):
        # Only Claude Code honors `_meta: {"claude/endTurn": true}` and ends the turn on step 132
        # without a follow-up model call. Antigravity (`cli`) always invokes the model for a closing
        # step 15 after `no_reply_needed` / `send_message(last_message=true)`, which routinely takes
        # > ANSWERED_AFTER seconds on high-effort Gemini; flipping `answered=True` early on `cli`
        # caused `link.py:turn()` to exit before step 15 landed and `watch()` to spawn phantom turns.
        if self._last_step_is_terminal_messaging() and self.source == "claude":
            return now() - (self._planner_finished_at or self.updated) >= ANSWERED_AFTER
        return bool(self.last_step and self.last_step[0] == 15 and self.last_step[1] in DONE
                    and now() - (self._planner_finished_at or self.updated) >= ANSWERED_AFTER)

    @property
    def answered(self):
        """Nothing left to do: the last step is a finished reply and nothing has followed it for a while.
        A coordinator's turn stays open after its answer (for hours, until the next message), with no
        swarm_wait step to show for it. A command still running behind the reply is a background task
        (a foreground one would hold the reply back): the agent has answered all the same."""
        ps = self._adopted_prompt_since()
        if ps is not None and ps > (self.updated or 0):
            return False
        return self._quiet_planner and not self.streaming and not self._has_unqueued_user()

    @property
    def streaming(self):
        """Text is streaming in right now. A reply that ends a coordinator's turn is followed by no tool
        call and, while its swarm runs, no end of the prompt either, so an open tail alone would keep it
        speaking (and the turn unanswered) until the next model call."""
        return bool(self.tail_open and self.tail and now() - self.tail[-1]["ts"] < STREAM_QUIET)

    @property
    def busy(self):
        """Working on something now: what the app, the sidebar and the member list call working."""
        return not getattr(self, "compacting", False) and self.working and not self.waiting and not self.answered

    @property
    def next_wake(self):
        """Earliest upcoming scheduled wake-up (unix seconds), from board post(at) or agy schedule."""
        t = now()
        cands = []
        bw = STORE.board_wakes.get(self.id)
        if isinstance(bw, (int, float)) and bw > t:
            cands.append(float(bw))
        return min(cands) if cands else None

    @property
    def next_wake_title(self):
        """Human-readable intent of the earliest upcoming board post(at) wake, if any."""
        t = now()
        bw = STORE.board_wakes.get(self.id)
        if not isinstance(bw, (int, float)) or bw <= t:
            return None
        title = STORE.board_wake_titles.get(self.id)
        return str(title).strip() if title else None

    _AGY_BG_TOOLS = frozenset(("run_command", "run_workflow", "invoke_subagent"))

    def _host_acp(self):
        """The running ACP host that serves this conversation, if one exists (without starting one)."""
        if self.source == "claude":
            return CLAUDE.by_account.get(getattr(self, "account", None) or "claude-code")
        if self.source == "codex":
            return CODEX.by_account.get(getattr(self, "account", None) or "codex")
        if self.source == "cli":
            return ACP.host_for(self.id)
        return None

    def _bg_cutoff(self, acp=None, _has_acp=False):
        """Timestamp at or before which background tasks died (host exit/restart or session reload)."""
        cutoff = self._bg_cleared_at
        if not _has_acp:
            acp = self._host_acp()
        if acp and acp.alive() and acp.started:
            cutoff = max(cutoff, acp.started - 5.0)
        return cutoff

    def _host_dead_for_bg(self, acp=None, _has_acp=False):
        """True when this session's host process is known not to be running (so no background task can live)."""
        if not _has_acp:
            acp = self._host_acp()
        if acp is not None and not acp.alive():
            return True
        if (self.id in STORE.claude or self.id in STORE.board) and not (acp and acp.alive()):
            return True
        return False

    def _steps_meta(self):
        """Cached step-derived metadata: (silent_set, desc_idx, max_user_step, open_bg_idx).
        Recomputed only when `self.steps` or `self.db_items` actually changes instead of
        rescanning every session's full history on each 125-500ms pump tick."""
        cached = self._steps_cache
        n = len(self.steps)
        if (cached is not None and cached[0] is self.db_items and cached[1] is self.steps
                and cached[2] == n and cached[3] == self._steps_ver):
            return cached[4]
        silent = silent_turn_steps(self.steps)
        desc_idx = tuple(sorted(self.steps, reverse=True))
        max_user = 0
        for idx in desc_idx:
            (kind, _, _), items = self.steps[idx]
            if kind == 14 and any(it.get("kind") == "user" for it in items):
                max_user = idx
                break
        open_bg = []
        for idx in reversed(desc_idx):
            (kind, status, _), items = self.steps[idx]
            if kind == 132 and status not in DONE and items and items[0].get("kind") == "tool":
                name = (items[0].get("tool") or {}).get("name") or ""
                if name in self._AGY_BG_TOOLS:
                    open_bg.append(idx)
        val = (silent, desc_idx, max_user, tuple(open_bg))
        self._steps_cache = (self.db_items, self.steps, n, self._steps_ver, val)
        return val

    @property
    def background_tasks(self):
        """Tasks this conversation is waiting on in the background (subagents, background commands,
        workflows), each carrying a short human-readable title from its tool description."""
        acp = self._host_acp()
        if self._host_dead_for_bg(acp=acp, _has_acp=True):
            return []
        cutoff = self._bg_cutoff(acp=acp, _has_acp=True)
        out = []
        has_child_subagent = False
        for child in STORE.children.get(self.id, []):
            cs = STORE.sessions.get(child)
            if cs and (cs.busy or cs.question):
                has_child_subagent = True
                label = str(cs.meta.get("role") or cs.title or "Subagent").strip()[:60]
                out.append({"id": child, "kind": "subagent", "title": label,
                            "since": cs.updated, "conversation": child})
        if self.steps and now() - self.updated < 2 * 3600:
            open_bg = self._steps_meta()[3]
            for idx in open_bg:
                (kind, status, _), items = self.steps[idx]
                if kind != 132 or status in DONE or not items or items[0].get("kind") != "tool":
                    continue
                tool = items[0].get("tool") or {}
                name = tool.get("name") or ""
                if name == "invoke_subagent" and has_child_subagent:
                    continue
                step_ts = self.step_times.get(idx) or items[0].get("ts") or 0
                if cutoff and step_ts <= cutoff:
                    continue
                out.append({
                    "id": items[0]["id"],
                    "kind": "subagent" if name == "invoke_subagent" else "task",
                    "title": _tool_bg_title(tool),
                    "since": step_ts,
                    "step_id": items[0]["id"],
                })
        return out

    @property
    def recycle_held(self):
        """True when this session must not be recycled because a question, live subagent, or live background
        task is still active in the running host (without the 2-hour UI pill truncation)."""
        if self.question:
            return True
        acp = self._host_acp()
        if self._host_dead_for_bg(acp=acp, _has_acp=True):
            return False
        for child in STORE.children.get(self.id, []):
            cs = STORE.sessions.get(child)
            if cs and (cs.busy or cs.question):
                return True
        if self.steps:
            cutoff = self._bg_cutoff(acp=acp, _has_acp=True)
            for idx in self._steps_meta()[3]:
                (kind, status, _), items = self.steps[idx]
                if kind != 132 or status in DONE or not items or items[0].get("kind") != "tool":
                    continue
                step_ts = self.step_times.get(idx) or items[0].get("ts") or 0
                if cutoff and step_ts <= cutoff:
                    continue
                return True
        return False

    @property
    def pose(self):
        """What the avatar shows: speaking (reply text streaming in), working (active turn), or idle.
        Idle sessions with running background tasks or subagents stay idle."""
        if self.busy:
            return "speaking" if self.streaming and self.tail[-1]["kind"] == "agent" else "working"
        return "idle"

    @property
    def subagents_live(self):
        """How many subagents it started are at work now (agy's invoke_subagent children, Claude Code's Agent
        calls and background agents). The app loads a chat's overview when this is above 0: such a chat leads
        no board, so `members` stays 0 and a background subagent showed nowhere (2026-12-01)."""
        n = 0
        for child in STORE.children.get(self.id, []):
            cs = STORE.sessions.get(child)
            if cs and (cs.busy or cs.question):
                n += 1
        if isinstance(self, (ClaudeSession, CodexSession)) and self.has_subagents:
            n += len(self.live_subagents())
        return n

    @property
    def title(self):
        t = self.mine.get("title") or self.meta.get("title") or self.meta.get("role") or self.meta.get("agent")
        if not t:
            first = next((i for i in self.db_items if i["kind"] in ("user", "inbox")), None) or \
                next(iter(self.pending), None)
            t = short(first.get("text") or item_fallback_label(first), 40) if first else ""
            t = t or "New conversation"
        return t

    @property
    def loaded(self):
        """Loaded into the process that serves the conversation now. Joining a swarm moves a conversation
        to its coordinator's folder, whose agy process has never loaded it: prompting it there without a
        session/load fails with "Session not found"."""
        if self.loaded_in is None:
            return False
        if self.source == "claude":
            if self.loaded_in != getattr(self, "account", "claude-code"):
                return False
        elif self.source == "codex":
            if self.loaded_in != getattr(self, "account", "codex"):
                return False
        elif self.loaded_in != STORE.acp_key(self.id):
            return False
        host = getattr(self, "loaded_host", None)
        if host is not None:
            if getattr(host, "stopped", False) or self._host_acp() is not host:
                return False
            gen = getattr(self, "loaded_gen", 0)
            if gen and getattr(host, "generation", 0) != gen:
                return False
        return True

    @loaded.setter
    def loaded(self, value):
        if not value:
            self.loaded_in = None
            self.loaded_host = None
            self.loaded_gen = 0
        elif self.source == "claude":
            self.loaded_in = getattr(self, "account", "claude-code")
        elif self.source == "codex":
            self.loaded_in = getattr(self, "account", "codex")
        else:
            self.loaded_in = STORE.acp_key(self.id)

    def bind_loaded_host(self, acp):
        """Bind loaded state to the pooled `acp` instance/generation so stopping, replacing, or
        restarting that host invalidates `self.loaded` immediately without an async race window."""
        if acp is not None and self._host_acp() is acp:
            self.loaded_host = acp
            self.loaded_gen = getattr(acp, "generation", 0)
        else:
            self.loaded_host = None
            self.loaded_gen = 0

    @property
    def subagent_of(self):
        """The conversation that started this one inside a tool call (agy's invoke_subagent), when it is
        not also a board member: the app opens it read-only, never pins or lists it (2026-11-30)."""
        return self.meta.get("parent") or None

    @property
    def effective_cwd(self):
        cwd = self.cwd or self.meta.get("cwd")
        if cwd:
            return cwd
        parent_id = self.meta.get("parent")
        if parent_id and parent_id != self.id:
            parent = STORE.sessions.get(parent_id)
            if parent:
                return parent.cwd or parent.meta.get("cwd")
        return None

    def _session_account(self):
        if self.source == "claude":
            return getattr(self, "account", "claude-code")
        if self.source == "codex":
            return getattr(self, "account", "codex")
        if self.source == "cli":
            return STORE.agy_account_of(self.id)
        return None

    def _resolved_models(self):
        if self.models:
            return self.models
        if self.source == "cli":
            return getattr(STORE, "models", None)
        if self.source == "claude":
            acc = claude_account_by_id(getattr(self, "account", None))
            return gateway_models(acc) if claude_gateway(acc) else getattr(STORE, "claude_models", None)
        if self.source == "codex":
            return getattr(STORE, "codex_models", None)
        return None

    @property
    def effective_model(self):
        if self.source == "claude":
            acc = claude_account_by_id(getattr(self, "account", None))
            default = gateway_model(None) if claude_gateway(acc) else getattr(STORE, "claude_default", None)
        else:
            default = (getattr(STORE, "codex_default", None) if self.source == "codex"
                       else getattr(STORE, "default_model", None) if self.source == "cli" else None)
        return resolve_model_id(self.model or self.mine.get("model") or default, self._resolved_models())

    def summary(self):
        silent, desc_idx, _, _ = self._steps_meta()
        folded = self._commentary()
        last = None
        for idx in desc_idx:
            if idx in silent:
                continue
            _, items = self.steps[idx]
            it = next(
                (i for i in reversed(items)
                 if i["kind"] == "user"
                 or (i["kind"] == "inbox" and isinstance(i.get("cite"), str) and i["cite"].strip())
                 or messaging.is_user_message_item(i)
                 or (i["kind"] == "agent" and i["id"] not in folded and not is_no_reply(i.get("text")))),
                None,
            )
            if it is not None:
                last = it
                break
        if last is None:
            last = next(
                (i for i in reversed(self.db_items)
                 if i["kind"] == "user"
                 or (i["kind"] == "inbox" and isinstance(i.get("cite"), str) and i["cite"].strip())
                 or messaging.is_user_message_item(i)
                 or (i["kind"] == "agent" and i["id"] not in folded and not is_no_reply(i.get("text")))),
                None,
            ) or next((i for i in reversed(self.pending) if i["kind"] == "user"), None)
        sort_at, unread_at, read_at = STORE.session_notify_fields(self.id, self.updated)
        preview_src = (
            messaging.user_message_text(last) if last and messaging.is_user_message_item(last)
            else (last.get("cite") if last and last.get("kind") == "inbox" and last.get("cite")
                  else (last.get("text") if last else None))
        )
        return {
            "id": self.id,
            "title": self.title,
            "cwd": self.effective_cwd,
            "source": self.source,
            "swarm": self.subagent_of,
            "subagent": bool(self.subagent_of),
            "working": self.busy,
            "background": bool(self.background_tasks) and not self.busy,  # a command left running after the answer
            "pose": self.pose,
            "subagents": self.subagents_live,
            "waiting_on_you": bool(self.question),
            "updated": self.updated,
            "sort_at": sort_at,
            "unread_at": unread_at,
            "read_at": read_at,
            "preview": short(preview_src or item_fallback_label(last), 140) if last else "",
            "model": self.effective_model,
            "engine": "claude" if self.source == "claude" else "codex" if self.source == "codex" else "agy",
            **({"account": acct} if (acct := self._session_account()) else {}),
            "shape": self.mine.get("shape"),
            "color": self.mine.get("color"),
        }

    def state(self, summary=None):
        out = dict(summary) if summary is not None else self.summary()
        out["models"] = self._resolved_models()
        out["question"] = self.question
        out["can_send"] = self.source in ("cli", "claude", "codex") and not self.subagent_of
        out["next_wake"] = self.next_wake
        out["next_wake_title"] = self.next_wake_title
        out["background_tasks"] = self.background_tasks
        acct = self._session_account()
        if acct:
            out["account"] = acct
        return out

    def _awaiting_reply(self):
        # A new live chunk can precede the next saved input or task wake.
        # It makes us busy, but cannot turn the previous reply into commentary.
        if self._planner_finished_at is not None and self._quiet_planner:
            return False
        # Only real, recorded input opens a new turn. A queued message must not
        # release an unfinished answer. ACP deltas carry no reliable phase.
        # A recently completed tool alone can keep busy true at startup.
        if not self.turn:
            adopted = self._adopted_prompt_since()
            if adopted is None and not self.running:
                return False
            # The host is busy, but the file still ends in the previous turn.
            if adopted is not None and adopted > self.updated:
                return False
        return self.busy and not any(
            p.get("kind") == "user" and not p.get("behind") and not p.get("queued")
            and not self._pending_committed(p) for p in self.pending
        )

    def _explicit_db_cutoff(self):
        cached = getattr(self, "_explicit_items_cache", None)
        session_flag = self.id in getattr(STORE, "board_explicit", ())
        origin_flag = self.id in getattr(STORE, "board_explicit_origin", ())
        key = (session_flag, origin_flag)
        if cached is not None and cached[0] is self.db_items and cached[1] == key:
            return cached[2]
        cutoff = _explicit_cutoff_index(self.db_items, session_explicit=session_flag, explicit_origin=origin_flag)
        self._explicit_items_cache = (self.db_items, key, cutoff)
        return cutoff

    def _is_explicit_messaging(self, items=None):
        """True when this session runs under explicit messaging (per-session board flag or observed explicit tool).
        Never flips pre-cutover retired sessions that have neither the flag nor explicit messaging calls."""
        if items is None or items is self.db_items:
            return self._explicit_db_cutoff() is not None
        return _explicit_cutoff_index(
            items,
            session_explicit=(self.id in getattr(STORE, "board_explicit", ())),
            explicit_origin=(self.id in getattr(STORE, "board_explicit_origin", ())),
        ) is not None

    def _commentary(self):
        # Each engine replaces db_items when a record changes. Don't rescan
        # long histories on every streamed delta and notification poll.
        active = self._awaiting_reply()
        session_flag = self.id in getattr(STORE, "board_explicit", ())
        origin_flag = self.id in getattr(STORE, "board_explicit_origin", ())
        state = (active, active and bool(self.inflight), session_flag, origin_flag)
        cached = self._folded_transcript
        if cached is None or cached[0] is not self.db_items or cached[1] != state:
            self._folded_transcript = (
                self.db_items,
                state,
                commentary_ids(
                    self.db_items,
                    active,
                    active and bool(self.inflight),
                    explicit=session_flag,
                    explicit_origin=origin_flag,
                ),
            )
        return self._folded_transcript[2]

    def chat_items(self):
        """Project chat without mutating the transcript used by the inspector.
        From the first explicit-messaging turn onward (or from index 0 on a brand-new explicit session),
        plain-text `agent` outputs are private scratchpad and omitted from chat items (except canned
        network error notices), while pre-cutover legacy turns in a mid-session switch stay visible."""
        items = self.items()
        session_flag = self.id in getattr(STORE, "board_explicit", ())
        origin_flag = self.id in getattr(STORE, "board_explicit_origin", ())
        cutoff = _explicit_cutoff_index(items, session_explicit=session_flag, explicit_origin=origin_flag)
        folded = self._commentary()
        out = []
        for idx, it in enumerate(items):
            if it["kind"] == "agent":
                if cutoff is not None and idx >= cutoff and not _is_net_notice(it.get("text")):
                    continue
                if it["id"] in folded or it.get("live"):
                    out.append(dict(it, kind="commentary"))
                    continue
            out.append(it)
        return out

    def page(self, limit=None, before=None):
        """Return (detail_dict, has_older, oldest_id) with slimmed items and tail pagination."""
        out = self.state()
        all_items = sorted(self.chat_items(), key=lambda x: x["ord"])
        if before:
            pos = next((i for i, it in enumerate(all_items) if it["id"] == before), None)
            if pos is not None:
                window = all_items[:pos]
            else:
                try:
                    cutoff = float(before)
                    window = [it for it in all_items if it["ord"] < cutoff]
                except ValueError:
                    window = []
        else:
            window = all_items
        selected, has_older = select_page_items(window, limit)
        oldest_id = selected[0]["id"] if selected else None
        out["items"] = [slim_item(it) for it in selected]
        out["artifacts"] = STORE.session_artifacts(self.id, refresh=True)
        out["progress"] = checklist_progress(all_items)
        out["live_summary"] = STORE.notice_snapshot(self.id)
        return out, has_older, oldest_id

    def detail(self, limit=None, before=None):
        out, _, _ = self.page(limit=limit, before=before)
        return out

    def flush(self, quiet=False):
        """Send clients what changed since the last flush. `quiet` only notes where things stand."""
        self._flush_items(quiet)
        self.send_state(quiet, items_flushed=True)

    def _flush_items(self, quiet):
        items = self.chat_items()
        v2_snap = {}
        for it in items:
            iid = it["id"]
            if not it.get("live") and iid in self.db_slim_snap:
                # An unphased answer becomes visible at rest even if the
                # underlying record and its cached slim JSON did not change.
                v2_snap[iid] = (("commentary", self.db_slim_snap[iid]) if it["kind"] == "commentary"
                                else self.db_slim_snap[iid])
            else:
                v2_snap[iid] = json.dumps(slim_item(it), ensure_ascii=False, sort_keys=True)
        changed = [it for it in items if self.snapshot.get(it["id"]) != v2_snap[it["id"]]]
        remove = [i for i in self.snapshot if i not in v2_snap]
        if remove or not self.snapshot or any(it["kind"] == "tool" for it in changed):
            progress = checklist_progress(items)
            if progress != self.progress_sent:
                self.progress_sent = progress
                if not quiet:
                    EVENTS.emit("progress", session=self.id, progress=progress)

        defer_live = False
        if changed and not remove and not quiet and self.turn:
            live_only = all(
                it.get("live") and it.get("kind") in ("agent", "thought", "commentary") and it["id"] in self.snapshot
                for it in changed
            )
            if live_only and (time.monotonic() - self.last_live_flush) < LIVE_FLUSH_INTERVAL:
                defer_live = True

        if not defer_live:
            if (changed or remove) and not quiet:
                slim_upsert = [slim_item(it) for it in changed]
                if any(it.get("live") and it.get("kind") in ("agent", "thought", "commentary") for it in changed):
                    self.last_live_flush = time.monotonic()
                EVENTS.emit("items", session=self.id, upsert=slim_upsert, remove=remove)
            self.snapshot = v2_snap
            self.snapshot_ready = True

        self.dirty = defer_live

    def send_state(self, quiet=False, summary=None, *, items_flushed=False):
        """Send clients this conversation's state if it changed since it was last sent."""
        state = self.state(summary=summary)
        cur_working = bool(state.get("working"))
        # A list or subagent update can observe the end before the next scan.
        # Publish the settled reply first: idle tells the chat to fold commentary.
        if not items_flushed and self._last_working and not cur_working:
            self._flush_items(quiet)
        cur_bg_key = tuple((t.get("id"), t.get("title")) for t in (state.get("background_tasks") or ()))
        self._last_working = cur_working
        self._last_pose = state.get("pose") or "idle"
        self._last_bg_key = cur_bg_key
        models_val = state.get("models")
        if self.models_sent is not None and models_val is self._models_obj_sent:
            models_key = self.models_sent
        else:
            models_key = json.dumps(models_val, ensure_ascii=False, sort_keys=True)
        body = {k: v for k, v in state.items() if k != "models"}
        key = (models_key, json.dumps(body, ensure_ascii=False, sort_keys=True))
        if key != self.state_sent:
            prev_models = self.models_sent
            self.state_sent = key
            self.models_sent = models_key
            self._models_obj_sent = models_val
            if not quiet:
                base_models = (getattr(STORE, "models", None) if self.source == "cli" else
                               getattr(STORE, "claude_models", None) if self.source == "claude" else
                               getattr(STORE, "codex_models", None) if self.source == "codex" else None)
                models_changed = (
                    (prev_models is not None and models_key != prev_models)
                    or (prev_models is None and models_val is not None and models_val != base_models)
                )
                payload = state if (models_val is None or models_changed) else body
                EVENTS.emit("state", session=self.id, state=payload)

    # text streaming in over ACP ------------------------------------------------------------

    def chunk(self, kind, text):
        if any(p.get("kind") == "error" for p in self.pending):
            self.pending = [p for p in self.pending if p.get("kind") != "error"]
        wake = not self.tail_open or not self.tail
        if wake:
            self.read_db()
            STORE.live_seq += 1
            self.tail_group = STORE.live_seq
            self.tail_open = True
        last = self.tail[-1] if self.tail else None
        if last and last["kind"] == kind and last["group"] == self.tail_group:
            last["text"] += text
            last["ts"] = now()
        else:
            STORE.live_seq += 1
            self.tail.append({"id": "live%d" % STORE.live_seq, "ord": LIVE_STREAM_ORD + STORE.live_seq, "kind": kind,
                              "text": text, "ts": now(), "live": True, "group": self.tail_group,
                              "base": self.planner_done, "wave_floor": self._wave_floor()})
            if len(self.tail) > 4:
                self.tail = self.tail[-4:]
            wake = True
        self.dirty = True
        if wake:
            STORE.wake()



# --- Claude Code conversations ------------------------------------------------------------------
#
# A conversation started from the app's Claude mode runs in Claude Code through claude-agent-acp
# (the Agent SDK's ACP adapter, which spawns the claude binary signed in with the user's own account).
# Its transcript is Claude Code's own file, ~/.claude/projects/<folder>/<id>.jsonl, read the way an
# agy conversation's database is: each line becomes steps of the same kinds (14 a message of
# yours, 15 the model's text or thinking, 132 a tool call, 17 an error), so everything downstream
# (working, unread, push, the transcript) treats both alike. Only conversations started here are
# listed (their ids are kept in claude.json), not every Claude Code session on the Mac.

CLAUDE_PROJECTS = os.path.join(HOME, ".claude", "projects")
NODE = next((p for p in ("/opt/homebrew/bin/node", "/usr/bin/node", "/usr/local/bin/node") if os.path.exists(p)), "node")
CLAUDE_ACP = [NODE, os.path.join(STATE, "claude-acp", "node_modules", "@agentclientprotocol", "claude-agent-acp", "dist", "index.js")]
CLAUDE_SOCKET = os.path.join(SOCK_ROOT, "claude-acp.sock")
_DEFAULT_CLAUDE_ACCOUNTS_FILE = os.path.join(STATE, "claude-accounts.json")
CLAUDE_ACCOUNTS_FILE = _DEFAULT_CLAUDE_ACCOUNTS_FILE
DEFAULT_CLAUDE_ACCOUNT = {"id": "claude-code", "account_id": "claude:default", "engine": "claude-code",
                          "name": "Claude Code", "usage_name": "Claude", "dir": None, "email": ""}


def claude_executable(env=None):
    """Claude Code's binary: the native installer's ~/.local/bin/claude, else `claude` on PATH (npm, Homebrew),
    else the native path, so claude-agent-acp's error names where it looked."""
    native = os.path.join(HOME, ".local", "bin", "claude")
    if os.path.exists(native):
        return native
    search = os.pathsep.join(p for p in ((env or ENV).get("PATH"), os.environ.get("PATH")) if p)
    return shutil.which("claude", path=search) or native


CLAUDE_ENV = dict(ENV, CLAUDE_CODE_EXECUTABLE=claude_executable(),
                  CLAUDE_CODE_THINKING_DISPLAY="summarized",
                  CLAUDE_CODE_DISABLE_AUTO_MEMORY="1",
                  # The checklist is TodoWrite, the whole list each call (the Task* tools change it one task at a time).
                  CLAUDE_CODE_ENABLE_TODO_TOOLS="1",
                  CLAUDE_CODE_ENABLE_TASKS="0",
                  # CronCreate timers live in the process and die with it: timed wakes are the board's post(at).
                  CLAUDE_CODE_DISABLE_CRON="1",
                  ENABLE_CLAUDEAI_MCP_SERVERS="false")


def claude_accounts():
    """Configured Claude Code accounts for this machine. Reads the unified accounts registry
    (`accounts.json` with legacy fallback) unless `CLAUDE_ACCOUNTS_FILE` was overridden (tests)."""
    if CLAUDE_ACCOUNTS_FILE == _DEFAULT_CLAUDE_ACCOUNTS_FILE:
        items = accounts.accounts_for("claude-code", home=HOME)
        return [accounts.to_legacy_claude(a) for a in items] or [dict(DEFAULT_CLAUDE_ACCOUNT)]
    try:
        with open(CLAUDE_ACCOUNTS_FILE, encoding="utf-8") as f:
            raw = json.load(f)
    except (OSError, ValueError):
        raw = None
    out = []
    if isinstance(raw, list):
        used = set()
        for i, entry in enumerate(raw):
            norm = accounts.normalize_entry(entry, default_engine="claude-code", home=HOME,
                                            used_ids=used, is_first_for_engine=(i == 0))
            if norm:
                out.append(accounts.to_legacy_claude(norm))
    return out or [dict(DEFAULT_CLAUDE_ACCOUNT)]


def claude_account_find(engine_id=None):
    """Strict Claude account lookup by slot id or canonical account_id; None if unknown."""
    if isinstance(engine_id, dict):
        return engine_id
    accts = claude_accounts()
    if not engine_id or engine_id in ("claude", "claude-code"):
        return accts[0]
    low = str(engine_id).strip().lower()
    for acc in accts:
        if acc["id"] == engine_id or (acc.get("account_id") and acc["account_id"].lower() == low):
            return acc
    return None


def claude_account_by_id(engine_id=None):
    hit = claude_account_find(engine_id)
    return hit if hit is not None else claude_accounts()[0]


def claude_socket(account_id=None):
    aid = claude_account_by_id(account_id)["id"]
    return CLAUDE_SOCKET if aid == "claude-code" else os.path.join(SOCK_ROOT, "claude-acp-%s.sock" % aid)


def _load_dotenv():
    """Read ~/.env (written by bootstrap.py from 1Password) so newly added secrets apply to
    freshly spawned engine hosts without waiting for a runner restart."""
    import shlex
    out = {}
    env_path = os.path.join(HOME, ".env")
    try:
        with open(env_path, encoding="utf-8") as f:
            for raw in f:
                line = raw.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                k, v = line.split("=", 1)
                k = k.strip()
                if k.startswith("export "):
                    k = k[7:].strip()
                if not k:
                    continue
                v = v.strip()
                if v:
                    try:
                        parts = shlex.split(v)
                        v = parts[0] if parts else ""
                    except ValueError:
                        v = v.strip("'\"")
                out[k] = v
    except OSError:
        pass
    return out


# Claude Code on another provider's model (Kimi, GLM through the LLM gateway's Anthropic Messages endpoint):
# such an account has `gateway` (base_url, key_env, model, context) and no Claude login. Its processes get the gateway
# key as ANTHROPIC_AUTH_TOKEN, which outranks every Claude login; without it Claude Code would send the saved claude.ai
# login to the gateway, so a missing key refuses to start the host. They run in their own config dir (gateway_home).
GATEWAY_HOME = os.path.join(HOME, ".claude-gateway")
GATEWAY_CAPABILITIES = "effort,xhigh_effort,max_effort,thinking,interleaved_thinking"
# Variables that route Claude Code somewhere else: set only for gateway accounts, removed for every other one.
CLAUDE_ROUTE_VARS = ("ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_MODEL",
                     "ANTHROPIC_CUSTOM_HEADERS", "CLAUDE_CONFIG_DIR") + tuple(
    "ANTHROPIC_DEFAULT_%s_MODEL%s" % (family, suffix) for family in ("OPUS", "SONNET", "HAIKU", "FABLE")
    for suffix in ("", "_NAME", "_DESCRIPTION", "_SUPPORTED_CAPABILITIES"))


def claude_gateway(acc):
    gw = (acc or {}).get("gateway")
    return gw if isinstance(gw, dict) and gw.get("base_url") and gw.get("model") else None


def claude_family(acc):
    """The engine family the board sees: a gateway account is its own family, so moving a conversation between it and
    a Claude account starts a new conversation (Kimi's and GLM's thinking blocks carry no Anthropic signature)."""
    return acc["id"] if claude_gateway(acc) else "claude-code"


def gateway_home():
    """The config dir of gateway accounts: ~/.claude with the resident Wiki unfiltered and the skills of the plugins
    only they get added (2026-12-14: these accounts may work on work projects and read any AI content).
    `projects` is ~/.claude/projects itself, so the runner finds their transcripts where it finds every other one.
    Rebuilt on every host start; links only, so it costs nothing to redo."""
    base = os.path.join(HOME, ".claude")
    os.makedirs(GATEWAY_HOME, mode=0o700, exist_ok=True)
    own = {"rules", "skills", ".credentials.json"}

    def link(path, target):
        if os.path.islink(path):
            if os.readlink(path) == target:
                return
            os.unlink(path)
        elif os.path.exists(path):
            return  # something real that Claude Code wrote here: leave it
        os.symlink(target, path)

    # On a machine where Claude Code never ran, ~/.claude/projects does not exist yet: Claude Code then made its own
    # `projects` here and the runner, looking in ~/.claude/projects, could not tell whose board calls they were.
    os.makedirs(os.path.join(base, "projects"), exist_ok=True)
    for name in os.listdir(base):
        if name not in own:
            link(os.path.join(GATEWAY_HOME, name), os.path.join(base, name))
    link(os.path.join(GATEWAY_HOME, ".claude.json"), os.path.join(HOME, ".claude.json"))
    wiki_files = {"wiki-%d-%s" % (i, name): name for i, name in enumerate(wiki.RESIDENT)}
    for sub in ("rules", "skills"):
        folder = os.path.join(GATEWAY_HOME, sub)
        os.makedirs(folder, exist_ok=True)
        wanted = {}
        src = os.path.join(base, sub)
        for name in os.listdir(src) if os.path.isdir(src) else []:
            wanted[name] = os.path.join(src, name)
        if sub == "rules":
            # Native Claude mounts disappear when its filtered Wiki moves to ACP.
            for name, source in wiki_files.items():
                root = Path(HOME) / "personal-wiki"
                if not root.is_dir():
                    wanted.pop(name, None)
                    continue
                path = wiki.checked_path(root, source)
                if root.is_symlink() or not path.is_file():
                    raise AcpError("Invalid gateway Wiki source")
                wanted[name] = str(path)
        else:
            for plugin in GATEWAY_PLUGINS:
                root = claude_plugin_root(plugin)
                skills = os.path.join(root, "skills") if root else ""
                for name in os.listdir(skills) if os.path.isdir(skills) else []:
                    wanted.setdefault(name, os.path.join(skills, name))
        for name, target in wanted.items():
            link(os.path.join(folder, name), target)
        for name in os.listdir(folder):
            path = os.path.join(folder, name)
            if name not in wanted and os.path.islink(path):
                os.unlink(path)
    return GATEWAY_HOME


# Plugins Claude accounts never get but gateway accounts do (personal.py names them): their skills are linked into
# gateway_home, their MCP servers passed per session.
GATEWAY_PLUGINS = getattr(personal, "GATEWAY_PLUGINS", ())


def claude_plugin_root(name):
    """Where Claude Code installed one of the owner's plugins (the newest entry of installed_plugins.json)."""
    try:
        with open(os.path.join(HOME, ".claude", "plugins", "installed_plugins.json"), encoding="utf-8") as f:
            entries = (json.load(f).get("plugins") or {}).get("%s@%s" % (name, shared.MARKETPLACE)) or []
    except (OSError, ValueError, AttributeError):
        return ""
    paths = [e.get("installPath") for e in entries if isinstance(e, dict) and e.get("installPath")]
    return paths[-1] if paths and os.path.isdir(paths[-1]) else ""


def gateway_mcp_servers():
    """The HTTP MCP servers of GATEWAY_PLUGINS, as ACP session servers."""
    out = []
    for plugin in GATEWAY_PLUGINS:
        root = claude_plugin_root(plugin)
        try:
            with open(os.path.join(root, ".mcp.json"), encoding="utf-8") as f:
                servers = json.load(f).get("mcpServers") or {}
        except (OSError, ValueError, AttributeError):
            continue
        for name, cfg in servers.items():
            if isinstance(cfg, dict) and cfg.get("url") and cfg.get("type", "http") == "http":
                headers = [{"name": k, "value": v} for k, v in (cfg.get("headers") or {}).items()]
                out.append({"type": "http", "name": name, "url": cfg["url"], "headers": headers})
    return out


def account_mcp_servers(account=None):
    acc = claude_account_by_id(account)
    return claude_mcp_servers() + (gateway_mcp_servers() if claude_gateway(acc) else [])


def gateway_env(acc, env):
    """Point Claude Code at the account's gateway: every model alias resolves to its model."""
    gw = claude_gateway(acc)
    key = env.get(gw.get("key_env") or "") if gw.get("key_env") else ""
    if not key:
        raise AcpError("%s is missing gateway key (%s in ~/.env); refusing to launch so Claude Code does not send subscription credentials to the gateway"
                       % (acc.get("id"), gw.get("key_env") or "key_env"))
    out = {
        "CLAUDE_CONFIG_DIR": gateway_home(),
        "ANTHROPIC_BASE_URL": gw["base_url"],
        "ANTHROPIC_AUTH_TOKEN": key,
        "ANTHROPIC_API_KEY": "",
        "CLAUDE_CODE_SUBAGENT_MODEL": gw["model"],
        "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1",
    }
    for family in ("OPUS", "SONNET", "HAIKU", "FABLE"):
        out["ANTHROPIC_DEFAULT_%s_MODEL" % family] = gw["model"]
        out["ANTHROPIC_DEFAULT_%s_MODEL_NAME" % family] = acc.get("name") or gw["model"]
        out["ANTHROPIC_DEFAULT_%s_MODEL_SUPPORTED_CAPABILITIES" % family] = GATEWAY_CAPABILITIES
    if gw.get("context"):
        out["CLAUDE_CODE_MAX_CONTEXT_TOKENS"] = str(gw["context"])
    return out


def claude_env(account_id=None):
    """`account_id`: an engine id, or the account itself."""
    acc = account_id if isinstance(account_id, dict) else claude_account_by_id(account_id)
    env = accounts.scrub_engine_env(CLAUDE_ENV)
    env.update(_load_dotenv())
    for name in CLAUDE_ROUTE_VARS:
        env.pop(name, None)
    # Re-assert runner-owned Claude Code settings on top of ~/.env.
    env["CLAUDE_CODE_EXECUTABLE"] = CLAUDE_ENV["CLAUDE_CODE_EXECUTABLE"]
    env["CLAUDE_CODE_THINKING_DISPLAY"] = CLAUDE_ENV["CLAUDE_CODE_THINKING_DISPLAY"]
    env["CLAUDE_CODE_DISABLE_AUTO_MEMORY"] = CLAUDE_ENV["CLAUDE_CODE_DISABLE_AUTO_MEMORY"]
    env["CLAUDE_CODE_ENABLE_TODO_TOOLS"] = CLAUDE_ENV["CLAUDE_CODE_ENABLE_TODO_TOOLS"]
    env["CLAUDE_CODE_ENABLE_TASKS"] = CLAUDE_ENV["CLAUDE_CODE_ENABLE_TASKS"]
    env["CLAUDE_CODE_DISABLE_CRON"] = CLAUDE_ENV["CLAUDE_CODE_DISABLE_CRON"]
    env["ENABLE_CLAUDEAI_MCP_SERVERS"] = CLAUDE_ENV["ENABLE_CLAUDEAI_MCP_SERVERS"]
    # Scrub again for slot/token vars in case ~/.env defined any.
    env.pop("CLAUDE_SECURESTORAGE_CONFIG_DIR", None)
    env.pop("CLAUDE_CODE_OAUTH_TOKEN", None)
    if claude_gateway(acc):
        env.update(gateway_env(acc, env))
        return env
    if acc.get("dir"):
        env["CLAUDE_SECURESTORAGE_CONFIG_DIR"] = acc["dir"]
    token = claude_token(acc)
    if token:
        env["CLAUDE_CODE_OAUTH_TOKEN"] = token
    return env


def claude_token(acc):
    """The setup-token of an account that has a `token_file`, read again each time so a new token applies."""
    if not acc.get("token_file"):
        return None
    try:
        with open(acc["token_file"], encoding="utf-8") as f:
            return f.read().strip() or None
    except OSError:
        return None


def claude_keychain_service(secure_dir=None):
    """macOS Keychain service name Claude Code uses for a given CLAUDE_SECURESTORAGE_CONFIG_DIR."""
    if not secure_dir:
        return "Claude Code-credentials"
    norm = unicodedata.normalize("NFC", os.path.expanduser(secure_dir))
    return "Claude Code-credentials-" + hashlib.sha256(norm.encode("utf-8")).hexdigest()[:8]


def gateway_model(model):
    """A model id for a gateway account: always the `opus` alias (its one model), keeping the effort."""
    effort = claude_split_model(model)[1] if model else None
    return claude_model_id("opus", effort if effort in CLAUDE_EFFORTS else "high")


def gateway_models(acc):
    """A gateway account's model choices: its one model (behind the `opus` alias) at each effort."""
    return [{"id": claude_model_id("opus", e), "name": "%s (%s)" % (acc.get("name") or "opus", e.capitalize())}
            for e in CLAUDE_EFFORTS]


def claude_engines_meta():
    models = STORE.claude_models or []
    default = STORE.claude_default
    out = []
    for a in claude_accounts():
        gateway = claude_gateway(a)
        out.append({"id": a["id"], "family": claude_family(a), "account_id": a.get("account_id") or "",
                    "name": a["name"], "email": a.get("email") or "",
                    "models": gateway_models(a) if gateway else models,
                    "model": claude_model_id("opus", "high") if gateway else default})
    return out


def agy_engines_meta():
    """One entry per Antigravity account. Every account offers the same models (the list agy reported);
    only the Google login behind it differs."""
    models = STORE.models or []
    default = STORE.default_model
    return [{"id": a["id"], "family": "antigravity", "account_id": a.get("account_id") or "",
             "name": a["name"], "email": a.get("email") or "", "models": models, "model": default}
            for a in agyaccount.accounts()]


def codex_engines_meta():
    models = STORE.codex_models or codex_engine.codex_curated_model_list()
    default = STORE.codex_default or codex_engine.CODEX_DEFAULT_MODEL
    return [{"id": a["id"], "family": "codex", "account_id": a.get("account_id") or "",
             "name": a["name"], "email": a.get("email") or "", "models": models, "model": default}
            for a in codex_engine.codex_accounts()]


def all_engines_meta():
    """Unified engine-account list across all configured engine families."""
    return agy_engines_meta() + claude_engines_meta() + codex_engines_meta()
# Every Claude Code conversation starts and resumes in bypassPermissions. claude-agent-acp otherwise takes the
# mode from settings, but in a conversation whose folder is ~ it reads ~/.claude/settings.json as project
# settings too and drops their bypassPermissions (an untrusted repo may not escalate), falling back to auto;
# a resume keeps the mode its transcript last had.
CLAUDE_MODE = [{"configId": "mode", "value": "bypassPermissions"}]
CLAUDE_AUTOCOMPACT_MIN = 100000  # Claude CLI refuses --autocompact values below 100k tokens
DEFAULT_COMPACT_AT = 500000  # fixed active auto-compact threshold (500k) for Claude Code and Antigravity
AUTO_COMPACT_SETTLE = 6.0  # seconds after turn end before Antigravity idle auto-compact runs
AUTO_COMPACT_COOLDOWN = 1800.0  # minimum seconds between Antigravity auto-compacts for one session
AUTO_COMPACT_FAIL_COOLDOWN = 3600.0  # backoff when /compact fails or produces no compaction
AUTO_COMPACT_TIMEOUT = 120  # seconds to wait for ACP session/prompt("/compact")
STEP_TYPE_CHECKPOINT = 23  # agy CORTEX_STEP_TYPE_CHECKPOINT (written by /compact with <summary>)
STEP_STATUS_DONE = 3
STEP_STATUS_CLEARED = 5


def _claude_model_window(model):
    """Actual context window for Claude models smaller than 1M (0 = 1M / unknown, no cap)."""
    base = claude_split_model(model)[0].lower() if model else ""
    if "haiku" in base:
        return 200_000
    return 0


def _cap_compact_threshold(threshold, window=0):
    """Cap threshold to int(window * 0.8) when the model's actual context window is smaller than threshold."""
    if window and window > 0 and window < threshold:
        return int(window * 0.8)
    return threshold


def claude_session_meta(model=None, window=None):
    """Build `_meta` for claude-agent-acp (`session/new` and `session/resume`).
    Always passes native `--autocompact <tokens>` via `extraArgs` (fixed 500k, safely capped
    to int(window * 0.8) for smaller-window models such as Haiku 200k)."""
    win = _claude_model_window(model) if window is None else window
    tokens = _cap_compact_threshold(DEFAULT_COMPACT_AT, win)
    if win and win > 0:
        tokens = max(CLAUDE_AUTOCOMPACT_MIN, tokens)
    opts = {
        "env": {"CLAUDE_CODE_USER_DIALOG_TIMEOUT_MS": "1800000"},
        "extraArgs": {"autocompact": str(tokens)},
    }
    return {"claudeCode": {"options": opts}}
CLAUDE_SESSIONS = os.path.join(STATE, "claude.json")
BOARD_SESSIONS = os.path.join(STATE, "board.json")
CLAUDE_MODELS_CACHE = os.path.join(STATE, "claude-models.json")
CLAUDE_EFFORTS = ("low", "medium", "high", "xhigh")  # the efforts the app's picker knows
# Models without an effort choice: haiku, and Opus 5 (`claude-opus-5@high` is refused: "Unknown config option: effort").
CLAUDE_NO_EFFORT = re.compile(r"haiku|^claude-opus-5$", re.I)
# Pinned versions offered next to the aliases although claude-agent-acp does not list them: Opus 5, the model Claude
# Code falls back to when Opus 5.5 or Sonnet 5.5 refuses (2026-12-03), which the user wants to pick by hand.
CLAUDE_PINNED = (("claude-opus-5", "Opus 5"),)
CLAUDE_HIDDEN_USER = re.compile(r"\A\s*<(command-name|command-message|local-command-stdout|local-command-caveat|"
                                r"system-reminder|bash-input|bash-stdout|task-notification)>")
CLAUDE_ATTACHMENT_TEXT = re.compile(r"\AAttachment .+ saved to /\S+")
CLAUDE_SENT_AT_END = re.compile(r"<sent-at>[^<]*</sent-at>(?:\s*<agentix-reminder>.*?</agentix-reminder>)?\s*\Z", re.S)
CLAUDE_SENT_AT_BOUNDARY = re.compile(r"<sent-at>[^<]*</sent-at>(?:\s*<agentix-reminder>.*?</agentix-reminder>)?", re.S)


def _has_runner_sent_at(text):
    if not text or "<sent-at>" not in text:
        return False
    body = LEADING_HANDOFF.sub("", text, count=1) if "<agentix-handoff>" in text else text
    return bool(CLAUDE_SENT_AT_END.search(body))


def _split_claude_user_groups(visible_blocks, merged=False):
    """Split a Claude JSONL user/attachment record's content blocks into per-message `(texts, media)`
    groups when Claude Code merged multiple queued/steered sends into one transcript record
    (`mergedSendUuids` or multiple `<sent-at>`-terminated text blocks)."""
    sent_at_blocks = sum(1 for blk in visible_blocks if blk[0] == "text" and _has_runner_sent_at(blk[1]))
    if not (merged or sent_at_blocks >= 2):
        texts = [blk[1] for blk in visible_blocks if blk[0] == "text"]
        media = [blk[1:] for blk in visible_blocks if blk[0] == "image"]
        return [(texts, media)] if (texts or media) else []

    groups = []
    cur_texts, cur_media = [], []
    for blk in visible_blocks:
        if blk[0] == "text":
            t = blk[1]
            is_attachment = (not _has_runner_sent_at(t)) and bool(CLAUDE_ATTACHMENT_TEXT.match(t))
            starts_new = (not is_attachment) if merged else _has_runner_sent_at(t)
            if starts_new and (cur_texts or cur_media):
                groups.append((cur_texts, cur_media))
                cur_texts, cur_media = [], []
            cur_texts.append(t)
        else:
            cur_media.append(blk[1:])
    if cur_texts or cur_media:
        groups.append((cur_texts, cur_media))

    # Fallback if Claude Code ever concatenated multiple merged text prompts into a single text block.
    if merged and len(groups) == 1 and len(groups[0][0]) == 1 and not groups[0][1]:
        txt = groups[0][0][0]
        if "<sent-at>" in txt:
            prefix_end = 0
            if "<agentix-handoff>" in txt:
                hm = LEADING_HANDOFF.match(txt)
                if hm:
                    prefix_end = hm.end()
            matches = list(CLAUDE_SENT_AT_BOUNDARY.finditer(txt, prefix_end))
            if len(matches) >= 2:
                parts, pos = [], 0
                for mo in matches:
                    chunk = txt[pos:mo.end()].strip()
                    if chunk:
                        parts.append(chunk)
                    pos = mo.end()
                tail = txt[pos:].strip()
                if tail:
                    parts.append(tail)
                if len(parts) >= 2:
                    return [([p], []) for p in parts]
    return groups
# Claude Code's own tools whose card in the app is agy's: the question card and the checklist.
CLAUDE_AS_AGY = {"AskUserQuestion": "ask_question", "TodoWrite": "update_steps"}
CLAUDE_TODO_STATUS = {"pending": "pending", "in_progress": "in_progress", "completed": "done"}


def claude_project_dir(cwd):
    """Claude Code's folder for a working directory: the real path with every other character a dash."""
    return os.path.join(CLAUDE_PROJECTS, re.sub(r"[^A-Za-z0-9]", "-", os.path.realpath(cwd or HOME)))


def iso_seconds(text):
    try:
        return calendar.timegm(time.strptime(str(text)[:19], "%Y-%m-%dT%H:%M:%S"))
    except (TypeError, ValueError):
        return 0


def claude_model_id(model, effort=None):
    return "%s@%s" % (model, effort) if effort else model


def claude_split_model(mid):
    model, _, effort = str(mid or "").partition("@")
    return model, effort or None


def claude_config_options(model=None):
    """Initial configOptions for session/new and session/resume: bypassPermissions, plus model and effort.
    claude-agent-acp otherwise applies ~/.claude/settings.json's `model` ahead of the transcript's model on resume."""
    opts = list(CLAUDE_MODE)
    name, effort = claude_split_model(model)
    if name and name != "default":
        opts.append({"configId": "model", "value": name})
        if effort and not CLAUDE_NO_EFFORT.search(name):
            opts.append({"configId": "effort", "value": effort})
    return opts


def claude_model_after(current, config_options):
    """The app's model id once Claude Code reports these config options (some or all of them), from `current`."""
    opts = {o.get("id"): o for o in config_options or [] if isinstance(o, dict)}
    value = (opts.get("model") or {}).get("currentValue")
    if not value or value == "default":
        return current
    if CLAUDE_NO_EFFORT.search(value):
        return value
    effort = (opts.get("effort") or {}).get("currentValue")
    if effort not in CLAUDE_EFFORTS:
        effort = claude_split_model(current)[1] or "high"
    return claude_model_id(value, effort)


def claude_models(config_options):
    """The model and effort choices of a session's configOptions as the app's model list: one entry
    per model and effort, named "Opus 5.5 (High)" so the picker shows effort as its own choice."""
    opts = {o.get("id"): o for o in config_options or [] if isinstance(o, dict)}
    model, effort = opts.get("model") or {}, opts.get("effort") or {}
    efforts = [e.get("value") for e in effort.get("options") or [] if e.get("value") in CLAUDE_EFFORTS] or list(CLAUDE_EFFORTS)
    out = []
    for m in model.get("options") or []:
        value, name = m.get("value"), m.get("name") or m.get("value")
        if not value or value == "default" or value.startswith("claude-"):
            continue  # the aliases (opus, sonnet, ...) track the latest; pinned versions only clutter the picker
        if CLAUDE_NO_EFFORT.search(value):
            out.append({"id": value, "name": name})
        else:
            out.extend({"id": claude_model_id(value, e), "name": "%s (%s)" % (name, e.capitalize())} for e in efforts)
    if out:
        out.extend({"id": value, "name": name} for value, name in CLAUDE_PINNED if all(m["id"] != value for m in out))
    current = model.get("currentValue")
    cur_effort = effort.get("currentValue") if effort.get("currentValue") in CLAUDE_EFFORTS else "high"
    current = (current if CLAUDE_NO_EFFORT.search(current or "") else claude_model_id(current, cur_effort)) if current else None
    return out, current


def claude_result_text(content):
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "\n".join(c.get("text") or "" for c in content if isinstance(c, dict) and c.get("type") == "text")
    return ""


def claude_tool(name, args, status, result=None, use_result=None, full=False):
    """A Claude Code tool call as the app's tool item (see step_items for agy's)."""
    limit = DETAIL_FULL if full or name == "AskUserQuestion" else DETAIL_SHORT
    args = args if isinstance(args, dict) else {}
    board = board_call(name, args)
    given = args
    if board:
        given = board_args(name, args)[1]
        name, args = board[1], board[2]
    codex_msg = tools.extract_codex_messaging(args) if name == "exec" and not board else None
    if codex_msg is not None:  # Codex JS code mode calls mcp__agentix__(send_message|update_message|no_reply_needed) inside `exec`
        board = board_call("mcp__agentix__%s" % codex_msg[0], codex_msg[1])
        if board:
            given = codex_msg[1]
            name, args = board[1], board[2]
    plan = tools.extract_codex_plan(args) if name == "exec" else None
    if plan is not None:  # Codex code mode calls update_plan from inside a JS `exec` snippet
        name, args = "update_plan", plan
    shown = CLAUDE_AS_AGY.get(name, name)
    tool = {"name": shown, "status": STEP_STATUS.get(status, "running"), "verb": "", "summary": ""}
    if name in ("Write", "Edit", "write_file", "edit_file") or shown in ("write_file", "edit_file"):
        fpath = args.get("file_path") or args.get("Path") or args.get("path")
        if isinstance(fpath, str) and fpath.strip():
            tool["path"] = fpath.strip()
    out = claude_result_text(result) if result is not None else ""
    if board:
        if name == "post_message":
            tool["post"] = clip(args["text"], max(limit, BOARD_POST_MAX))
            if args.get("to"):
                tool["to"] = list(args["to"])
            if args.get("at"):
                tool["at"] = str(args["at"])
        if args.get("action") == "add":
            tool["member"], tool["post"] = args["name"], clip(args["brief"], max(limit, BOARD_POST_MAX))
        board_result(board[0], tool, args, out, max(limit, BOARD_POST_MAX))
    if name in ("Bash", "exec", "exec_command", "shell_command", "shell", "container_exec"):
        if name == "exec":
            c, exec_kind = tools.extract_codex_exec(args)
            if exec_kind in ("mcp", "tool_search") or not c:
                c = str(args.get("input") or args.get("code") or args.get("script") or c or "")
        else:
            c = args.get("cmd") or args.get("command") or ""
            if isinstance(c, list):
                c = " ".join(str(x) for x in c)
        tool["command"] = clip(str(c), limit)
        tool["cwd"] = str(args.get("workdir") or "")
        tool["output"] = clip(out, limit)
    else:
        tool["output"] = clip(out, limit)
        if given:
            tool["args"] = clip(json.dumps(given, ensure_ascii=False, indent=1), limit)
    if name == "AskUserQuestion":
        answers = (use_result or {}).get("answers") if isinstance(use_result, dict) else None
        if isinstance(answers, dict):
            qs = args.get("questions") if isinstance(args.get("questions"), list) else []
            tool["output"] = "\n".join("A%d: %s" % (i + 1, answers.get(q.get("question"), ""))
                                       for i, q in enumerate(qs) if isinstance(q, dict))
    if name == "TodoWrite":
        steps = [{"title": " ".join(str(t.get("content") or t.get("activeForm") or "").split()),
                  "status": CLAUDE_TODO_STATUS.get(t.get("status"), "pending")}
                 for t in args.get("todos") or [] if isinstance(t, dict)]
        steps = [x for x in steps if x["title"]]
        if steps:
            tool["steps"] = steps
            args = {"steps": steps}
    if name == "update_plan":
        steps = [{"title": " ".join(str(t.get("step") or "").split()),
                  "status": CLAUDE_TODO_STATUS.get(t.get("status"), "pending")}
                 for t in args.get("plan") or [] if isinstance(t, dict)]
        steps = [x for x in steps if x["title"]]
        if steps:
            tool["steps"] = steps
            args = {"steps": steps}
    try:
        r = tools.row(shown if name in CLAUDE_AS_AGY else name, "", "", args, "", out)
        if tool.get("posts"):
            r["detail"] = tools.board_detail(tool["posts"])
        refused = TOOL_USE_ERROR.match(out) if tool["status"] == "failed" else None
        if refused:  # Claude Code refused the call itself (a tool name that does not exist, bad arguments): say why
            why = refused.group(1)
            r["detail"] = "no such tool" if why.startswith("No such tool") else clip(" ".join(why.split()), 80)
        tool["icon"], tool["act"], tool["detail"] = r["icon"], r["act"], r["detail"]
        tool["doing"], tool["done"] = tools.sentence(r, True), tools.sentence(r)
        tool["summary"] = r["detail"]
    except Exception:
        tool["icon"] = "build"
    return tool


AGENTIX_LOAD = re.compile(r"mcp__(?:plugin_[\w-]*_|claude_ai_)?agentix__")
SUB_TOOL_USE = re.compile(rb'"type": ?"tool_use"')


class ClaudeSession(Session):
    """A Claude Code conversation (see above). Steps are numbered in file order; the file only grows,
    so each pass reads the lines added since the last one."""

    sidechain = False  # a subagent's own transcript is all sidechain lines (ClaudeSubagent)

    def __init__(self, sid, cwd=None, account=None, model=None):
        super().__init__(sid, "claude")
        self.cwd = cwd
        self.account = account or "claude-code"
        if model and claude_split_model(model)[0] != "default":
            self.model = model
        self.pending_model = None
        self._path = None
        self._offset = 0
        self._idx = 0
        self._tools = {}  # tool_use id -> step idx
        self._lines = {}  # step idx -> byte offset of its line (images of a message are read from there)
        self._media_indices = {}  # step idx -> image block indices within its JSONL line
        self._title = None
        self._sub_stamp = None  # subagent files as last read (see _subagents)
        self._agent_files_cache = None
        self._agents = {}  # subagent id -> {name, tool, since, bg, live}: its Agent call and whether it still works
        self._bg_tasks = {}  # background Bash/Monitor task id -> {id, kind, title, since, step_id}
        self._bg_changed = False

    @property
    def db_path(self):
        if self._path and os.path.exists(self._path):
            return self._path
        path = os.path.join(claude_project_dir(self.cwd), self.id + ".jsonl")
        if not os.path.exists(path):
            hits = [p for p in (os.path.join(CLAUDE_PROJECTS, d, self.id + ".jsonl") for d in self._dirs()) if os.path.exists(p)]
            path = hits[0] if hits else path
        self._path = path
        return path

    @staticmethod
    def _dirs():
        try:
            return os.listdir(CLAUDE_PROJECTS)
        except OSError:
            return []

    def _reset(self):
        self.steps.clear()
        self.step_times.clear()
        self._wave_step_base = -1
        self._offset = self._idx = 0
        self._tools.clear()
        self._lines.clear()
        self._media_indices.clear()
        self._agents.clear()
        self._bg_tasks.clear()
        self._bg_changed = False
        self._bg_cleared_at = 0.0
        self._agent_files_cache = None
        self.db_items = []
        self._steps_ver += 1
        self.db_slim_snap = {}

    def _step(self, kind, status, items, ts, line_at=None):
        self._idx += 1
        idx = self._idx
        for it in items:
            it.setdefault("ts", ts)
            it.setdefault("ord", idx * 4)
        self.steps[idx] = ((kind, status, len(items)), items)
        self._steps_ver += 1
        self.step_times[idx] = ts
        if line_at is not None:
            self._lines[idx] = line_at
        return idx

    def _close_tools(self, status=6):
        """A tool call with no result once something else follows was stopped (the turn was cancelled
        or Claude Code exited under it)."""
        for tid, idx in list(self._tools.items()):
            (kind, st, n), items = self.steps[idx]
            if st not in DONE:
                items[0]["tool"]["status"] = STEP_STATUS[status]
                self.steps[idx] = ((kind, status, n), items)
                self._steps_ver += 1
            self._tools.pop(tid, None)

    @staticmethod
    def _user_blocks(m):
        if m.get("type") == "attachment":
            # The consumed native steer is a human queued_command. Queue operations
            # can fall on either side of it, and task notifications share its type.
            a = m.get("attachment")
            if not (isinstance(a, dict) and a.get("type") == "queued_command" and a.get("humanTurn") is True
                    and a.get("commandMode") == "prompt" and isinstance(a.get("origin"), dict)
                    and a["origin"].get("kind") == "human"):
                return []
            content = a.get("prompt")
        else:
            content = (m.get("message") or {}).get("content")
        if isinstance(content, str):
            return [{"type": "text", "text": content}]
        return content if isinstance(content, list) else []

    def _user_line(self, m, ts, at, changed):
        blocks = self._user_blocks(m)
        if not blocks:
            return
        steer = m.get("type") == "attachment"
        merged = bool(m.get("mergedSendUuids"))
        texts, visible_blocks = [], []
        img_idx = 0
        for b in blocks:
            if not isinstance(b, dict):
                continue
            if b.get("type") == "tool_result":
                idx = self._tools.pop(b.get("tool_use_id"), None)
                if idx is None:
                    continue
                (kind, _, n), items = self.steps[idx]
                status = 7 if b.get("is_error") else 3
                use = items[0].pop("_use")
                if use["name"] in ("Agent", "Task"):
                    self._agent_result(b.get("tool_use_id"), use, b.get("content"), ts)
                else:
                    self._bg_result(use, b.get("content"), m.get("toolUseResult"), idx, ts, bool(b.get("is_error")))
                tool = claude_tool(use["name"], use["input"], status, b.get("content"), m.get("toolUseResult"))
                items[0]["tool"] = tool
                items[0]["_use"] = dict(use, result=b.get("content"), use_result=m.get("toolUseResult"))
                self.steps[idx] = ((kind, status, n + 1), items)
                self._steps_ver += 1
                changed.add(idx)
            elif b.get("type") == "text":
                t = b.get("text") or ""
                texts.append(t)
                if not CLAUDE_HIDDEN_USER.match(t):
                    visible_blocks.append(("text", t))
            elif b.get("type") == "image":
                src = b.get("source") or {}
                try:
                    meta = image_meta(base64.b64decode(src.get("data") or ""))
                except (binascii.Error, ValueError):
                    meta = {}
                visible_blocks.append(("image", img_idx, src.get("media_type") or "image/png", meta))
                img_idx += 1
        if m.get("isMeta") or m.get("isCompactSummary") or m.get("isVisibleInTranscriptOnly"):
            return
        reports = [t for t in texts if t.lstrip().startswith("<task-notification>")]
        subagents = [self._agent_report(t, ts, changed) for t in reports]
        for t, is_sub in zip(reports, subagents):
            if not is_sub and self._bg_report(t):
                self._bg_changed = True
        if reports and not any(subagents) and (m.get("origin") or {}).get("kind") == "task-notification":
            # A background command or monitor of its own reported while the agent was idle: that started this turn.
            self._close_tools()
            changed.add(self._step(14, 3, [{"id": "s%d" % (self._idx + 1), "kind": "wake", "text": "", "source": "task"}], ts, at))
        emitted = 0
        for g_texts, g_media in _split_claude_user_groups(visible_blocks, merged=merged):
            raw_text = "\n".join(g_texts).strip()
            message_id = messaging.extract_sent_at_message_id(raw_text)
            text = strip_hidden_blocks(raw_text)
            if text.startswith("[Request interrupted by user"):
                continue
            if not text and not g_media:
                continue
            if not g_media and _is_compact_command(text):
                continue
            if not steer and emitted == 0:
                self._close_tools()
            idx = self._idx + 1
            item = {"id": "s%d" % idx, "kind": "user", "text": text}
            if message_id:
                item["message_id"] = message_id
            if steer or emitted > 0:
                # A steer (or additional send merged into the same turn) does not open a new turn.
                item["turn_start"] = False
            if g_media:
                base = "/v1/sessions/%s/media/s%d" % (quote(self.id, safe=""), idx)
                item["media"] = [{"id": "s%d-%d" % (idx, i), "name": "image-%d.%s" % (i + 1, mime_ext(mt)), "mime": mt,
                                  "url": "%s/%d" % (base, i), "thumbUrl": "%s/%d" % (base, i), **meta}
                                 for i, (_, mt, meta) in enumerate(g_media)]
                item["attachments"] = [x["name"] for x in item["media"]]
                self._media_indices[idx] = [img_i for img_i, _, _ in g_media]
            changed.add(self._step(14, 3, board_input(item, self.id), ts, at))
            emitted += 1

    def _assistant_line(self, m, ts, changed):
        msg = m.get("message") or {}
        content = msg.get("content") if isinstance(msg.get("content"), list) else []
        if m.get("isApiErrorMessage"):
            text = claude_result_text(content) or "Error"
            idx = self._idx + 1
            changed.add(self._step(17, 3, [{"id": "s%d" % idx, "kind": "error", "text": text}], ts))
            return
        for b in content:
            if not isinstance(b, dict):
                continue
            idx = self._idx + 1
            if b.get("type") == "thinking" and (b.get("thinking") or "").strip():
                changed.add(self._step(15, 3, [{"id": "s%dt" % idx, "kind": "thought", "text": b["thinking"].strip()}], ts))
            elif b.get("type") == "text" and (b.get("text") or "").strip():
                text = strip_no_reply_lines(strip_cli_hints(b["text"]))
                if text:
                    item = {"id": "s%da" % idx, "ord": idx * 4 + 1, "kind": "agent", "text": text}
                    reason = msg.get("stop_reason")
                    if reason in ("tool_use", "end_turn"):
                        item["phase"] = "commentary" if reason == "tool_use" else "final_answer"
                    changed.add(self._step(15, 3, [item], ts))
            elif b.get("type") == "tool_use":
                use = {"name": b.get("name") or "tool", "input": b.get("input") or {}}
                if use["name"] == "ToolSearch" and AGENTIX_LOAD.search(str(use["input"].get("query") or "")):
                    continue  # Claude Code fetching the board tools' schemas: not something the agent did
                item = {"id": "s%d" % idx, "kind": "tool", "text": "", "tool": claude_tool(use["name"], use["input"], None),
                        "_use": use}
                self._tools[b.get("id")] = self._step(132, 1, [item], ts)
                changed.add(self._tools[b.get("id")])

    def load_db(self):
        # Stat outside STORE.lock so unchanged idle Claude sessions skip acquiring STORE.lock.
        path = self.db_path
        try:
            st = os.stat(path)
        except OSError:
            return None
        if (st.st_mtime, st.st_size) != self.db_stamp:
            return True
        if self._tools or self._agents:
            return True
        return None

    def apply_db(self, plan):
        return self.read_db()

    def read_db(self):
        path = self.db_path
        try:
            st = os.stat(path)
        except OSError:
            return False
        stamp = (st.st_mtime, st.st_size)
        sub_stamp = self._sub_files_stamp()
        if stamp == self.db_stamp:
            if sub_stamp == self._sub_stamp:
                return False
            # Only a subagent wrote: what its running call shows changes, the transcript does not.
            changed = self._subagents(sub_stamp)
            if changed:
                self._publish(changed, st)
            return bool(changed)
        if st.st_size < self._offset:
            self._reset()
        changed = set()
        try:
            with open(path, "rb") as f:
                f.seek(self._offset)
                data = f.read()
        except OSError:
            return False
        end = data.rfind(b"\n") + 1  # a line still being written waits for the next pass
        pos = 0
        for raw in data[:end].split(b"\n"):
            at = self._offset + pos
            pos += len(raw) + 1
            if not raw.strip():
                continue
            try:
                m = json.loads(raw)
            except ValueError:
                continue
            t = m.get("type")
            if t in ("ai-title", "custom-title"):
                self._title = m.get("customTitle") or m.get("aiTitle") or self._title
                continue
            if m.get("isSidechain") and not self.sidechain:
                continue
            ts = iso_seconds(m.get("timestamp"))
            if t in ("user", "attachment"):
                self._user_line(m, ts, at, changed)
            elif t == "assistant":
                self._assistant_line(m, ts, changed)
            elif t == "system" and m.get("subtype") == "compact_boundary":
                idx = self._idx + 1
                cm = m.get("compactMetadata") if isinstance(m.get("compactMetadata"), dict) else {}
                meta = {}
                if cm.get("trigger") in ("auto", "manual"):
                    meta["trigger"] = cm["trigger"]
                if isinstance(cm.get("preTokens"), int) and cm["preTokens"] > 0:
                    meta["pre_tokens"] = cm["preTokens"]
                ev_item = {"id": "s%dc" % idx, "kind": "event", "event": "compacted", "text": "Context compacted"}
                if meta:
                    ev_item["meta"] = meta
                changed.add(self._step(STEP_TYPE_CHECKPOINT, 3, [ev_item], ts))
            if ts:
                self.updated = max(self.updated, ts)
        self._offset += end
        self.db_stamp = stamp
        changed |= self._subagents(self._sub_files_stamp())  # what this pass read may have started one
        bg_changed = self._bg_changed
        self._bg_changed = False
        if not changed and not bg_changed and self.db_items:
            return False
        self._publish(changed, st)
        if bg_changed:
            self.dirty = True
        return True

    def _publish(self, changed, st):
        if self._title:
            self.meta["title"] = self._title
        self.updated = max(self.updated, st.st_mtime) if changed else self.updated
        heads = [(idx,) + self.steps[idx][0] for idx in sorted(self.steps)]
        retried = retried_errors(self.steps)
        self.retried_steps = retried
        self.db_items = [it for idx, _, _, _ in heads if idx not in retried for it in self.steps[idx][1]]
        old_snap = self.db_slim_snap
        fresh = {it["id"] for idx in changed for it in self.steps[idx][1]}
        self.db_slim_snap = {it["id"]: (old_snap.get(it["id"]) if it["id"] not in fresh else None)
                             or json.dumps(slim_item(self._public(it)), ensure_ascii=False, sort_keys=True)
                             for it in self.db_items}
        self.db_items = [self._public(it) for it in self.db_items]
        # The newest finished model response, by step index: a count would go down when agy clears old
        # steps, leaving a streamed tail that waits for it to grow on screen for good.
        self.planner_done = max((h[0] for h in heads if h[1] == 15 and h[2] in DONE), default=-1)
        self.open_planner = set()
        self.user_steps = sum(1 for h in heads if h[1] == 14)

        def tool_name(idx):
            its = self.steps[idx][1]
            return its[0]["tool"]["name"] if its and its[0]["kind"] == "tool" else None

        self.last_step = (heads[-1][1], heads[-1][2], tool_name(heads[-1][0])) if heads else None
        self.running = any(h[2] not in DONE for h in heads[-12:] if h[1] == 132)

    # Subagents. Claude Code writes a subagent's transcript to <conversation>/subagents/agent-<id>.jsonl (with a
    # .meta.json naming the Agent call it serves and its parent subagent), not into the conversation's own file,
    # which stays silent until the call returns. A running Agent call shows the newest step of the deepest
    # subagent working under it, and how many steps they took: without it a long subagent looked stuck for half
    # an hour (2026-11-30).

    def _sub_dir(self):
        return os.path.join(os.path.dirname(self.db_path), self.id, "subagents")

    def _running_agents(self):
        return {tid: idx for tid, idx in self._tools.items()
                if (self.steps[idx][1][0].get("_use") or {}).get("name") in ("Agent", "Task")}

    def _sub_files_stamp(self):
        if not self._running_agents() and not self._watched_background():
            return None
        try:
            return tuple(sorted((e.name, e.stat().st_mtime, e.stat().st_size) for e in os.scandir(self._sub_dir())))
        except OSError:
            return None

    def _subagents(self, stamp):
        self._sub_stamp = stamp
        running = self._running_agents()
        if not running or not stamp:
            return set()
        folder = self._sub_dir()
        metas = {}
        for name, _, _ in stamp:
            if name.endswith(".meta.json"):
                with contextlib.suppress(OSError, ValueError):
                    with open(os.path.join(folder, name)) as f:
                        metas[name[len("agent-"):-len(".meta.json")]] = json.load(f)
        mtimes = {name[len("agent-"):-len(".jsonl")]: mtime for name, mtime, _ in stamp if name.endswith(".jsonl")}
        changed = set()
        for tid, idx in running.items():
            top = next((a for a, m in metas.items() if m.get("toolUseId") == tid), None)
            if not top:
                continue
            under = {top}
            grew = True
            while grew:
                more = {a for a, m in metas.items() if m.get("parentAgentId") in under} - under
                under |= more
                grew = bool(more)
            files = [a for a in under if a in mtimes]
            if not files:
                continue
            newest = max(files, key=lambda a: mtimes[a])
            count, latest = 0, None
            for a in files:
                n, last = self._sub_tail(os.path.join(folder, "agent-%s.jsonl" % a), want=a == newest)
                count += n
                if a == newest:
                    latest = last
            item = self.steps[idx][1][0]
            tool = item["tool"]
            sub = {"steps": count, "doing": latest or "", "at": mtimes[newest]}
            if tool.get("sub") == sub:
                continue
            tool["sub"] = sub
            if latest:
                tool["detail"] = tool["summary"] = latest
            tool["act"] = ["Run subagent", "Run subagent"]
            tool["doing"] = "Subagent: %s" % latest if latest else tool.get("doing")
            changed.add(idx)
        return changed

    # A background Agent call returns at once ("Async agent launched successfully ... agentId: <id>") and the
    # subagent reports later in a <task-notification> naming that id: it works between the two. Most of Claude
    # Code's subagents run this way, so a running Agent call alone missed them (2026-11-30).
    SUB_IDLE = 15 * 60  # a background subagent whose file stayed silent this long died with its Claude Code

    def _agent_result(self, tid, use, content, ts):
        text = claude_result_text(content) if isinstance(content, list) else str(content or "")
        m = re.search(r"agentId: ?([\w-]+)", text)
        if not m:
            return
        args = use.get("input") or {}
        name = str(args.get("description") or args.get("subagent_type") or "Subagent").strip()[:60]
        bg = "Async agent launched" in text
        old = self._agents.get(m.group(1)) or {}
        self._agents[m.group(1)] = {"name": old.get("name") or name, "tool": tid, "since": old.get("since") or ts,
                                    "bg": bg, "live": bg, "reported": 0}

    def _agent_report(self, text, ts, changed):
        aid = (re.search(r"<task-id>([^<]+)</task-id>", text) or [None, ""])[1].strip()
        a = self._agents.get(aid)
        if not a:
            return False  # a background shell's notice, not a subagent's
        a["reported"] = ts or now()
        status = (re.search(r"<status>([^<]+)</status>", text) or [None, ""])[1].strip()
        body = (re.search(r"<result>(.*?)(?:</result>|\Z)", text, re.S) or [None, ""])[1].strip()
        if not body:
            body = (re.search(r"<summary>(.*?)</summary>", text, re.S) or [None, status])[1].strip()
        idx = self._idx + 1
        changed.add(self._step(101, 3, [{"id": "s%d" % idx, "kind": "inbox", "text": body, "sender": a["name"],
                                        "subagent": True, "conversation": "%s~%s" % (self.id, aid)}], ts))
        return True

    _BG_TERMINAL = frozenset(("completed", "failed", "killed", "stopped", "canceled", "cancelled", "error"))
    _BG_BASH_RE = re.compile(
        r"\ACommand (?:running in background with ID:|did not complete within its [^\n]*moved to the background \(ID:)\s*([A-Za-z0-9_-]+)"
    )
    _BG_MON_RE = re.compile(r"\AMonitor[^\n]*?\b(?:ID|task[_ ]?id):\s*([A-Za-z0-9_-]+)", re.I)

    def _bg_result(self, use, content, use_result, idx, ts, is_error):
        name = use.get("name") or ""
        args = use.get("input") or {}
        if name in ("TaskStop", "KillShell", "KillBash"):
            tid = str(args.get("task_id") or args.get("shell_id") or args.get("id") or "").strip()
            if tid and self._bg_tasks.pop(tid, None) is not None:
                self._bg_changed = True
            return
        if is_error or name not in ("Bash", "Monitor"):
            return
        tid = None
        if isinstance(use_result, dict):
            tid = use_result.get("backgroundTaskId") or (use_result.get("taskId") if name == "Monitor" else None)
        if not tid:
            # Anchored fallback for Claude Code's own background acknowledgement line only; never scan
            # arbitrary command stdout (e.g. `cat` output containing "background" and "ID:").
            text = (claude_result_text(content) if isinstance(content, list) else str(content or "")).lstrip()
            m = (self._BG_MON_RE if name == "Monitor" else self._BG_BASH_RE).match(text)
            if m:
                tid = m.group(1)
        if not tid:
            return
        desc = " ".join(str(args.get("description") or "").split()).strip()
        title = clip(desc, 60) if desc else _command_bg_title(args.get("command"))
        self._bg_tasks[str(tid)] = {
            "id": str(tid), "kind": "task", "title": title, "since": ts or now(), "step_id": "s%d" % idx,
        }
        self._bg_changed = True

    def _bg_report(self, text):
        tid = (re.search(r"<task-id>([^<]+)</task-id>", text) or [None, ""])[1].strip()
        if not tid or tid not in self._bg_tasks:
            return False
        status = (re.search(r"<status>([^<]+)</status>", text) or [None, ""])[1].strip().lower()
        if not status or status in self._BG_TERMINAL:
            self._bg_tasks.pop(tid, None)
            return True
        return False

    @property
    def background_tasks(self):
        if self._host_dead_for_bg():
            return []
        cutoff = self._bg_cutoff()
        out = []
        if not self.sidechain:
            for sub in self.live_subagents():
                if cutoff and (sub.get("since") or 0) <= cutoff:
                    continue
                out.append({
                    "id": sub["id"],
                    "kind": "subagent",
                    "title": sub["name"],
                    "since": sub.get("since"),
                    "conversation": sub.get("conversation"),
                })
        t = now()
        for tid, task in list(self._bg_tasks.items()):
            since = task.get("since") or 0
            if (cutoff and since <= cutoff) or t - since > 24 * 3600:
                self._bg_tasks.pop(tid, None)
                continue
            if t - since > 2 * 3600:
                # Hide stale >2h pills from the UI while keeping live tasks tracked for `recycle_held`.
                continue
            out.append(dict(task))
        return out

    @property
    def recycle_held(self):
        """True while a question, running/unreported subagent, or live background task exists in the live Claude host
        (not truncated by the 2-hour UI display window)."""
        if self.question:
            return True
        if self._host_dead_for_bg():
            return False
        cutoff = self._bg_cutoff()
        if not self.sidechain:
            if self._running_agents():
                return True
            for a in self._agents.values():
                if a.get("live") and not a.get("reported") and not (cutoff and (a.get("since") or 0) <= cutoff):
                    return True
        t = now()
        for tid, task in list(self._bg_tasks.items()):
            since = task.get("since") or 0
            if (cutoff and since <= cutoff) or t - since > 24 * 3600:
                self._bg_tasks.pop(tid, None)
                continue
            return True
        return False

    @property
    def has_subagents(self):
        """Started a subagent at some point: its overview lists them (`swarm_detail`)."""
        return not self.sidechain and bool(self._agents or self._running_agents())

    def _watched_background(self):
        """Background subagents whose files are worth a look: not reported yet, or reported lately (one that waits
        on its own background job reports, then carries on)."""
        t = now()
        return {aid: a for aid, a in self._agents.items()
                if a["live"] and (not a["reported"] or t - a["reported"] < self.SUB_IDLE)}

    def _live_background(self, mtimes=None):
        """Background subagents at work: unreported, or writing again after their report. One whose file stayed
        silent for SUB_IDLE died with its Claude Code (or finished long ago): it is not looked at again."""
        watched = self._watched_background()
        if not watched:
            return {}
        if mtimes is None:
            mtimes = self._agent_files()[1]
        t, out = now(), {}
        for aid, a in watched.items():
            mtime = mtimes.get(aid, 0)
            if t - max(mtime, a["since"] or 0) > self.SUB_IDLE:
                a["live"] = False
            elif not a["reported"] or mtime > a["reported"] + 1:
                out[aid] = a
        return out

    def _agent_files(self):
        """Each subagent's .meta.json (with its Agent call's id and its parent subagent) and its file's mtime."""
        stamp = self._sub_stamp
        cached = self._agent_files_cache
        if cached is not None and cached[0] == stamp:
            return cached[1]
        folder, metas, mtimes = self._sub_dir(), {}, {}
        for name, mtime, _ in stamp or ():
            if name.endswith(".meta.json"):
                with contextlib.suppress(OSError, ValueError):
                    with open(os.path.join(folder, name)) as f:
                        metas[name[len("agent-"):-len(".meta.json")]] = json.load(f)
            elif name.endswith(".jsonl"):
                mtimes[name[len("agent-"):-len(".jsonl")]] = mtime
        res = (metas, mtimes)
        self._agent_files_cache = (stamp, res)
        return res

    def live_subagents(self):
        """The subagents working under this conversation now: one per running Agent call and one per background
        subagent that has not reported. Its description as the name, its own conversation (`ClaudeSubagent`),
        its newest step, its step count and when it started (`swarm_detail`)."""
        if not self.has_subagents:
            return []
        out = []
        running = self._running_agents()
        watched = self._watched_background()
        if not running and not watched:
            return []
        metas, mtimes = self._agent_files()
        by_tool = {m.get("toolUseId"): aid for aid, m in metas.items()}
        for tid, idx in running.items():
            item = self.steps[idx][1][0]
            args = (item.get("_use") or {}).get("input") or {}
            sub = item["tool"].get("sub") or {}
            name = str(args.get("description") or args.get("subagent_type") or "Subagent").strip()[:60]
            aid = by_tool.get(tid)
            out.append({"id": tid, "name": name, "conversation": "%s~%s" % (self.id, aid) if aid else None,
                        "doing": sub.get("doing") or "", "steps": sub.get("steps") or 0,
                        "since": self.step_times.get(idx) or item.get("ts")})
        for aid, a in self._live_background(mtimes=mtimes).items():
            n, last = self._sub_tail(os.path.join(self._sub_dir(), "agent-%s.jsonl" % aid), want=True)
            out.append({"id": aid, "name": a["name"], "conversation": "%s~%s" % (self.id, aid),
                        "doing": last or "", "steps": n, "since": a["since"]})
        return out


    _sub_counts = {}  # path -> (size, steps, last_or_None): cached until the subagent file grows

    def _sub_tail(self, path, want):
        """How many tool calls a subagent made, and (want) its newest step as a short line."""
        try:
            size = os.path.getsize(path)
            seen = self._sub_counts.get(path)
            if seen and seen[0] == size and (not want or (len(seen) >= 3 and seen[2] is not None)):
                return seen[1], ((seen[2] or None) if want else None)
            with open(path, "rb") as f:
                if seen and seen[0] <= size:
                    f.seek(seen[0])
                    count = seen[1] + len(SUB_TOOL_USE.findall(f.read()))
                else:
                    count = len(SUB_TOOL_USE.findall(f.read()))
                if not want:
                    self._sub_counts[path] = (size, count, seen[2] if (seen and seen[0] == size and len(seen) >= 3) else None)
                    return count, None
                f.seek(max(0, size - 65536))
                tail = f.read().split(b"\n")
        except OSError:
            return 0, None
        last_line = ""
        for raw in reversed(tail):
            try:
                m = json.loads(raw)
            except ValueError:
                continue
            if m.get("type") != "assistant":
                continue
            for b in reversed((m.get("message") or {}).get("content") or []):
                if not isinstance(b, dict):
                    continue
                if b.get("type") == "tool_use":
                    t = claude_tool(b.get("name") or "tool", b.get("input") or {}, None)
                    last_line = clip(t.get("doing") or t.get("summary") or t["name"], 160)
                    self._sub_counts[path] = (size, count, last_line)
                    return count, last_line
                if b.get("type") in ("thinking", "text"):
                    text = " ".join(((b.get("thinking") or b.get("text") or "").strip().split("\n") or [""])[0].split())
                    if text:
                        last_line = clip(text, 160)
                        self._sub_counts[path] = (size, count, last_line)
                        return count, last_line
        self._sub_counts[path] = (size, count, last_line)
        return count, last_line or None
        return count, None

    @staticmethod
    def _public(it):
        return {k: v for k, v in it.items() if k != "_use"} if "_use" in it else it

    def _want_ttft(self, heads):
        pass

    def full_item(self, item_id):
        m = re.match(r"s(\d+)", item_id or "")
        if not m:
            return None
        step = self.steps.get(int(m.group(1)))
        if not step:
            return None
        it = step[1][0]
        use = it.get("_use")
        if not use:
            return self._public(it)
        status = step[0][1]
        return dict(self._public(it), tool=claude_tool(use["name"], use["input"], status, use.get("result"),
                                                       use.get("use_result"), full=True))

    def media_bytes(self, step_idx, media_idx, thumb=False):
        at = self._lines.get(step_idx)
        if at is None:
            raise KeyError("step")
        with open(self.db_path, "rb") as f:
            f.seek(at)
            m = json.loads(f.readline())
        images = [b for b in self._user_blocks(m) if isinstance(b, dict) and b.get("type") == "image"]
        indices = self._media_indices.get(step_idx)
        if indices is not None:
            if media_idx < 0 or media_idx >= len(indices):
                raise KeyError("media")
            actual = indices[media_idx]
        else:
            actual = media_idx
        if actual < 0 or actual >= len(images):
            raise KeyError("media")
        src = images[actual].get("source") or {}
        data = base64.b64decode(src.get("data") or "")
        return data, src.get("media_type") or sniff_mime(data)


class ClaudeSubagent(ClaudeSession):
    """One Claude Code subagent's transcript, `<conversation>/subagents/agent-<id>.jsonl`, as a read-only
    conversation with the id `<conversation>~<id>` (the app opens a subagent row onto it). Its first message is
    the task its parent gave it, shown as received from the parent."""

    sidechain = True

    def __init__(self, sid, parent):
        self.parent = parent
        super().__init__(sid, parent.cwd)
        self.agent_id = sid.split("~", 1)[1]
        self.meta = {"parent": parent.id, "title": self._name()}

    def _name(self):
        a = self.parent._agents.get(self.agent_id)
        if a:
            return a["name"]
        with contextlib.suppress(OSError, ValueError):
            with open(os.path.join(self.parent._sub_dir(), "agent-%s.meta.json" % self.agent_id)) as f:
                m = json.load(f)
            return str(m.get("description") or m.get("agentType") or "Subagent")[:60]
        return "Subagent"

    @property
    def db_path(self):
        return os.path.join(self.parent._sub_dir(), "agent-%s.jsonl" % self.agent_id)

    def _sub_dir(self):
        return os.path.dirname(self.db_path)  # its own subagents sit beside it

    def _user_line(self, m, ts, at, changed):
        first = not self.steps
        super()._user_line(m, ts, at, changed)
        if first and self.steps:
            for it in self.steps[min(self.steps)][1]:
                if it.get("kind") == "user":
                    it.update(kind="inbox", sender=STORE.board.get(self.parent.id) or self.parent.title or "Claude")
                    it.pop("media", None)
                    it.pop("attachments", None)

    def _publish(self, changed, st):
        super()._publish(changed, st)
        self.meta["title"] = self._name()


def call_swarmd(path, body, timeout=5):
    return shared.swarmd(path, body, timeout=timeout)


CODEX_HIDDEN_USER = re.compile(
    r"\A\s*(?:<INSTRUCTIONS>|<environment_context>|<permissions instructions>|<collaboration_mode>|"
    r"<turn_aborted>|# AGENTS\.md instructions\b)"
)


def _codex_parse_args(raw):
    if isinstance(raw, dict):
        return raw
    if isinstance(raw, str):
        try:
            parsed = json.loads(raw)
            if isinstance(parsed, dict):
                return parsed
        except ValueError:
            pass
        return {"input": raw} if raw.strip() else {}
    return {}


def _codex_extract_output(raw):
    if raw is None:
        return ""
    if isinstance(raw, str):
        try:
            obj = json.loads(raw)
            if isinstance(obj, dict) and "output" in obj:
                return str(obj.get("output") or "")
        except ValueError:
            pass
        return raw
    if isinstance(raw, list):
        parts = []
        for b in raw:
            if isinstance(b, dict):
                parts.append(str(b.get("text") or b.get("output") or ""))
            elif isinstance(b, str):
                parts.append(b)
        return "\n".join(p for p in parts if p)
    if isinstance(raw, dict):
        return str(raw.get("output") or raw.get("text") or json.dumps(raw, ensure_ascii=False))
    return str(raw)


class CodexSession(Session):
    """A Codex CLI (ChatGPT subscription) conversation backed by its rollout JSONL file."""

    def __init__(self, sid, cwd=None, account=None, model=None):
        super().__init__(sid, "codex")
        self.cwd = cwd
        self.account = account or "codex"
        if model:
            self.model = model
        self.pending_model = None
        self._path = None
        self._offset = 0
        self._idx = 0
        self._tools = {}  # call_id -> step idx
        self._title = None
        self._has_user_event = False
        self._next_turn_start = None  # Unknown for rollouts without task_started.
        self._agents = {}  # child thread_id -> {name, tool, step, since, live, path, steps, doing, mtime}
        self._sub_stamps = {}  # child thread_id -> (mtime, size)
        self._sub_counts = {}  # path -> (size, steps)

    @property
    def answered(self):
        # A quiet planner step can be commentary or reasoning before the next
        # tool. Honor task_started until task_complete/turn_aborted while the
        # prompt is running. A stale rollout alone must never hold it open.
        if self._next_turn_start is not None and (self.turn or self._adopted_prompt_since() is not None):
            return False
        return super().answered

    def _codex_home(self):
        acc = codex_engine.codex_account_by_id(self.account)
        return (acc.get("dir") if acc else None) or codex_engine.CODEX_SHARED

    @property
    def db_path(self):
        if self._path and os.path.exists(self._path):
            return self._path
        found = codex_engine.find_codex_rollout(self.id, codex_home=self._codex_home())
        if found:
            self._path = found
            return found
        return self._path or ""

    def _reset(self):
        self.steps.clear()
        self.step_times.clear()
        self._wave_step_base = -1
        self._offset = self._idx = 0
        self._tools.clear()
        self._agents.clear()
        self._sub_stamps.clear()
        self._has_user_event = False
        self._next_turn_start = None  # Unknown for rollouts without task_started.
        self.db_items = []
        self._steps_ver += 1
        self.db_slim_snap = {}

    @staticmethod
    def _public(it):
        return {k: v for k, v in it.items() if not k.startswith("_")} if any(k.startswith("_") for k in it) else it

    def _step(self, kind, status, items, ts):
        self._idx += 1
        idx = self._idx
        # Both Codex input formats land here after hidden prompts are filtered
        # and a board wake is split into its posts. Only the first visible
        # input of a task starts a turn. Later user messages are steers.
        if kind == 14 and self._next_turn_start is not None:
            for it in items:
                it["turn_start"] = self._next_turn_start
                self._next_turn_start = False
        for it in items:
            it.setdefault("ts", ts)
            it.setdefault("ord", idx * 4)
        self.steps[idx] = ((kind, status, len(items)), items)
        self._steps_ver += 1
        self.step_times[idx] = ts
        return idx

    def _close_tools(self, status=6):
        for tid, idx in list(self._tools.items()):
            (kind, st, n), items = self.steps[idx]
            if st not in DONE:
                items[0]["tool"]["status"] = STEP_STATUS[status]
                self.steps[idx] = ((kind, status, n), items)
                self._steps_ver += 1
            self._tools.pop(tid, None)

    def _apply_record(self, rec, ts, changed):
        typ = rec.get("type")
        payload = rec.get("payload") if isinstance(rec.get("payload"), dict) else {}
        if typ == "session_meta":
            if payload.get("cwd") and not self.cwd:
                self.cwd = payload["cwd"]
            return
        if typ == "turn_context":
            if payload.get("cwd"):
                self.cwd = payload["cwd"]
            return
        if typ == "event_msg":
            ev = payload.get("type")
            if ev == "task_started":
                self._next_turn_start = True
            elif ev == "user_message":
                self._has_user_event = True
                raw_msg = str(payload.get("message") or "")
                message_id = messaging.extract_sent_at_message_id(raw_msg)
                text = strip_hidden_blocks(raw_msg).strip()
                if text and not CODEX_HIDDEN_USER.match(text) and not _is_compact_command(text):
                    self._close_tools()
                    idx = self._idx + 1
                    item = {"id": "s%d" % idx, "kind": "user", "text": text}
                    if message_id:
                        item["message_id"] = message_id
                    changed.add(self._step(14, 3, board_input(item, self.id), ts))
            elif ev == "agent_reasoning":
                text = str(payload.get("text") or "").strip()
                if text:
                    idx = self._idx + 1
                    changed.add(self._step(15, 3, [{"id": "s%dt" % idx, "kind": "thought", "text": text}], ts))
            elif ev == "context_compacted":
                idx = self._idx + 1
                changed.add(self._step(STEP_TYPE_CHECKPOINT, 3, [{
                    "id": "s%dc" % idx,
                    "kind": "event",
                    "event": "compacted",
                    "text": "Context compacted",
                    "meta": {"trigger": "auto"},
                }], ts))
            elif ev == "turn_aborted":
                self._next_turn_start = None
                self._close_tools(status=6)
            elif ev == "task_complete":
                self._next_turn_start = None
                err_obj = payload.get("error")
                if err_obj:
                    self._close_tools(status=5)
                    err_msg = (str(err_obj.get("message") or "").strip()
                               if isinstance(err_obj, dict) else str(err_obj).strip())
                    if err_msg:
                        idx = self._idx + 1
                        changed.add(self._step(17, 5, [{"id": "s%de" % idx, "kind": "error", "text": err_msg}], ts))
            return
        if typ != "response_item":
            return
        rtype = payload.get("type")
        if rtype == "message":
            role = payload.get("role")
            content = payload.get("content") if isinstance(payload.get("content"), list) else []
            texts = []
            for c in content:
                if isinstance(c, dict) and c.get("type") in ("input_text", "output_text", "text") and c.get("text"):
                    texts.append(str(c["text"]))
            joined = "\n".join(texts).strip()
            if role == "assistant":
                text = strip_no_reply_lines(strip_cli_hints(joined))
                if text:
                    idx = self._idx + 1
                    item = {"id": "s%da" % idx, "ord": idx * 4 + 1, "kind": "agent", "text": text}
                    if payload.get("phase") in ("commentary", "final_answer"):
                        item["phase"] = payload["phase"]
                    changed.add(self._step(15, 3, [item], ts))
            elif role == "user" and not self._has_user_event:
                message_id = messaging.extract_sent_at_message_id(joined)
                clean = strip_hidden_blocks(joined).strip()
                if clean and not CODEX_HIDDEN_USER.match(clean) and not _is_compact_command(clean):
                    self._close_tools()
                    idx = self._idx + 1
                    item = {"id": "s%d" % idx, "kind": "user", "text": clean}
                    if message_id:
                        item["message_id"] = message_id
                    changed.add(self._step(14, 3, board_input(item, self.id), ts))
        elif rtype == "reasoning":
            summaries = []
            for s in payload.get("summary") or []:
                if isinstance(s, dict) and s.get("text"):
                    summaries.append(str(s["text"]).strip())
            text = "\n".join(x for x in summaries if x)
            if text:
                idx = self._idx + 1
                changed.add(self._step(15, 3, [{"id": "s%dt" % idx, "kind": "thought", "text": text}], ts))
        elif rtype in ("function_call", "custom_tool_call"):
            name = str(payload.get("name") or "tool")
            raw_args = payload.get("arguments") if rtype == "function_call" else payload.get("input")
            args = _codex_parse_args(raw_args)
            cid = payload.get("call_id") or ("c%d" % (self._idx + 1))
            use = {"name": name, "input": args}
            idx = self._idx + 1
            item = {"id": "s%d" % idx, "kind": "tool", "text": "", "tool": claude_tool(name, args, None), "_use": use}
            step_idx = self._step(132, 1, [item], ts)
            self._tools[cid] = step_idx
            changed.add(step_idx)
        elif rtype in ("function_call_output", "custom_tool_call_output"):
            cid = payload.get("call_id")
            idx = self._tools.pop(cid, None)
            if idx is None or idx not in self.steps:
                return
            (kind, _, n), items = self.steps[idx]
            raw_out = payload.get("output")
            out_text = _codex_extract_output(raw_out)
            is_err = bool(payload.get("is_error") or payload.get("isError"))
            if isinstance(raw_out, dict):
                ec = (raw_out.get("metadata") or {}).get("exit_code")
                if (raw_out.get("isError") is True or raw_out.get("is_error") is True
                        or raw_out.get("success") is False
                        or (isinstance(ec, int) and ec != 0)
                        or bool(raw_out.get("error"))):
                    is_err = True
            elif isinstance(raw_out, str):
                with contextlib.suppress(ValueError):
                    meta_out = json.loads(raw_out)
                    if isinstance(meta_out, dict):
                        ec = (meta_out.get("metadata") or {}).get("exit_code")
                        if (meta_out.get("isError") is True or meta_out.get("is_error") is True
                                or meta_out.get("success") is False
                                or (isinstance(ec, int) and ec != 0)
                                or bool(meta_out.get("error"))):
                            is_err = True
            if not is_err and "<tool_use_error>" in out_text:
                is_err = True
            status = 7 if is_err else 3
            use = items[0].pop("_use")
            tool = claude_tool(use["name"], use["input"], status, out_text)
            items[0]["tool"] = tool
            items[0]["_use"] = dict(use, result=out_text)
            self.steps[idx] = ((kind, status, n + 1), items)
            changed.add(idx)
            self._note_subagent_tool_result(cid, idx, use["name"], use["input"], out_text, ts)
        elif rtype == "web_search_call":
            action = payload.get("action") if isinstance(payload.get("action"), dict) else {}
            q = str(action.get("query") or "")
            args = {"query": q} if q else {}
            status = 3 if payload.get("status") == "completed" else 1
            idx = self._idx + 1
            item = {"id": "s%d" % idx, "kind": "tool", "text": "", "tool": claude_tool("web_search", args, status),
                    "_use": {"name": "web_search", "input": args}}
            changed.add(self._step(132, status, [item], ts))

    _SUB_TERMINAL = frozenset(("completed", "failed", "errored", "interrupted", "cancelled", "canceled", "shutdown", "not_found"))
    _SUB_IDLE = 15 * 60

    def _register_subagent(self, tid, name=None, tool_cid=None, step_idx=None, since=None, live=True):
        tid = str(tid or "").strip()
        if not tid or tid == self.id:
            return
        old = self._agents.get(tid) or {}
        self._agents[tid] = {
            "name": (str(name).strip()[:60] if name else None) or old.get("name") or "Subagent",
            "tool": tool_cid or old.get("tool"),
            "step": step_idx if step_idx is not None else old.get("step"),
            "since": old.get("since") or since or now(),
            "live": bool(live),
            "path": old.get("path"),
            "steps": old.get("steps", 0),
            "doing": old.get("doing", ""),
            "mtime": old.get("mtime", 0.0),
        }

    def _note_subagent_tool_result(self, cid, step_idx, name, args, out_text, ts):
        base = name.split(".", 1)[1] if name.startswith("collaboration.") else name
        parsed = None
        if isinstance(out_text, str) and out_text.lstrip().startswith("{"):
            with contextlib.suppress(ValueError):
                parsed = json.loads(out_text)
        if base in ("spawn_agent", "spawnAgent"):
            task_path = str((args or {}).get("task_name") or "").strip()
            msg = str((args or {}).get("message") or (args or {}).get("prompt") or "").strip()
            if msg.startswith("gAAAAA"):
                msg = ""
            label = task_path.rsplit("/", 1)[-1] or (args or {}).get("role") or (args or {}).get("description") or msg
            tids = []
            if isinstance(parsed, dict):
                for k in ("agent_id", "thread_id", "session_id", "id"):
                    if isinstance(parsed.get(k), str) and parsed[k].strip():
                        tids.append(parsed[k].strip())
                if isinstance(parsed.get("receiver_thread_ids"), list):
                    tids.extend(str(x).strip() for x in parsed["receiver_thread_ids"] if x)
                if not tids and isinstance(parsed.get("task_name"), str) and parsed["task_name"].strip():
                    want_path = parsed["task_name"].strip()
                    for sub in codex_engine.find_codex_subagents(self.id, codex_home=self._codex_home()):
                        if sub["agent_path"] == want_path or sub["name"] == want_path.rsplit("/", 1)[-1]:
                            tids.append(sub["id"])
                            self._register_subagent(sub["id"], name=sub["name"] or label, tool_cid=cid, step_idx=step_idx, since=ts or sub["created_at"], live=True)
                            if sub["rollout_path"]:
                                self._agents[sub["id"]]["path"] = sub["rollout_path"]
                            return
            for tid in tids:
                self._register_subagent(tid, name=label, tool_cid=cid, step_idx=step_idx, since=ts, live=True)
        elif base in ("close_agent", "interrupt_agent"):
            tid = str((args or {}).get("id") or (args or {}).get("agent_id") or (args or {}).get("thread_id") or "").strip()
            if tid and tid in self._agents:
                self._agents[tid]["live"] = False
        elif base == "wait_agent" and isinstance(parsed, dict):
            statuses = parsed.get("status") if isinstance(parsed.get("status"), dict) else {}
            for tid, st_val in statuses.items():
                if tid not in self._agents:
                    continue
                st_str = (st_val.get("status") if isinstance(st_val, dict) else str(st_val or "")).strip().lower()
                if not st_str or st_str in self._SUB_TERMINAL or isinstance(st_val, dict) and any(k in st_val for k in ("completed", "errored", "shutdown")):
                    self._agents[tid]["live"] = False

    def note_subagent_update(self, update):
        """Capture live Codex subagent spawn/activity/status events emitted by codex-acp."""
        raw = update.get("rawInput") if isinstance(update.get("rawInput"), dict) else None
        inp = raw or (update.get("input") if isinstance(update.get("input"), dict) else None)
        if not inp:
            return False
        changed = False
        if isinstance(inp.get("agentThreadId"), str):
            tid = inp["agentThreadId"].strip()
            apath = str(inp.get("agentPath") or "")
            label = apath.rsplit("/", 1)[-1] if apath else "Subagent"
            kind = str(inp.get("activityKind") or "").strip().lower()
            live = kind not in ("completed", "interrupted")
            self._register_subagent(tid, name=label, since=now(), live=live)
            changed = True
        rids = inp.get("receiverThreadIds") if isinstance(inp.get("receiverThreadIds"), list) else []
        states = inp.get("agentsStates") if isinstance(inp.get("agentsStates"), dict) else {}
        prompt = inp.get("prompt") or ""
        for tid in set(str(x) for x in rids if x) | set(str(x) for x in states.keys() if x):
            st_obj = states.get(tid) if isinstance(states.get(tid), dict) else {}
            st_str = str(st_obj.get("status") or "").strip().lower()
            live = st_str not in self._SUB_TERMINAL if st_str else True
            self._register_subagent(tid, name=prompt[:60] if prompt else None, since=now(), live=live)
            changed = True
        return changed

    @property
    def has_subagents(self):
        return bool(self._agents)

    def _codex_sub_tail(self, path):
        """Count tool calls in a Codex subagent rollout, extract its newest step summary,
        and detect whether its latest turn already ended (`task_complete` / `turn_aborted`)."""
        try:
            size = os.path.getsize(path)
            with open(path, "rb") as f:
                seen = self._sub_counts.get(path)
                if seen and seen[0] <= size:
                    f.seek(seen[0])
                    chunk = f.read()
                    count = seen[1] + chunk.count(b'"function_call"') + chunk.count(b'"custom_tool_call"')
                else:
                    chunk = f.read()
                    count = chunk.count(b'"function_call"') + chunk.count(b'"custom_tool_call"')
                self._sub_counts[path] = (size, count)
                f.seek(max(0, size - 65536))
                tail = f.read().split(b"\n")
        except OSError:
            return 0, None, False
        latest = None
        done = None
        for raw in reversed(tail):
            if not raw.strip():
                continue
            try:
                rec = json.loads(raw)
            except ValueError:
                continue
            typ = rec.get("type")
            payload = rec.get("payload") if isinstance(rec.get("payload"), dict) else {}
            if done is None and typ == "event_msg":
                ev = payload.get("type")
                if ev in ("task_complete", "turn_aborted"):
                    done = True
                elif ev == "task_started":
                    done = False
            if latest is None:
                if typ == "response_item":
                    rt = payload.get("type")
                    if rt in ("function_call", "custom_tool_call"):
                        nm = str(payload.get("name") or "tool")
                        ra = payload.get("arguments") if rt == "function_call" else payload.get("input")
                        t = claude_tool(nm, _codex_parse_args(ra), None)
                        latest = clip(t.get("doing") or t.get("summary") or t["name"], 160)
                    elif rt == "message" and payload.get("role") == "assistant":
                        for c in reversed(payload.get("content") or []):
                            if isinstance(c, dict) and c.get("text"):
                                line = " ".join(str(c["text"]).strip().splitlines()[0].split())
                                if line:
                                    latest = clip(line, 160)
                                    break
                    elif rt == "reasoning":
                        for s_item in reversed(payload.get("summary") or []):
                            if isinstance(s_item, dict) and s_item.get("text"):
                                line = " ".join(str(s_item["text"]).strip().splitlines()[0].split())
                                if line:
                                    latest = clip(line, 160)
                                    break
                elif typ == "event_msg" and payload.get("type") == "agent_reasoning":
                    txt = str(payload.get("text") or "").strip()
                    if txt:
                        latest = clip(" ".join(txt.splitlines()[0].split()), 160)
            if latest is not None and done is not None:
                break
        return count, latest, bool(done)

    def _poll_subagents(self):
        changed = set()
        if not getattr(self, "sidechain", False):
            for sub in codex_engine.find_codex_subagents(self.id, codex_home=self._codex_home()):
                tid = sub["id"]
                if tid not in self._agents:
                    self._register_subagent(tid, name=sub["name"], since=sub["created_at"], live=True)
                    if sub["rollout_path"]:
                        self._agents[tid]["path"] = sub["rollout_path"]
        if not self._agents:
            return changed
        cutoff = self._bg_cutoff()
        t_now = now()
        for tid, info in list(self._agents.items()):
            if not info.get("live"):
                continue
            if cutoff and (info.get("since") or 0) <= cutoff:
                info["live"] = False
                continue
            rp = info.get("path")
            if not rp or not os.path.isfile(rp):
                rp = codex_engine.find_codex_rollout(tid, codex_home=self._codex_home())
                if rp:
                    info["path"] = rp
            if not rp:
                continue
            try:
                st = os.stat(rp)
            except OSError:
                continue
            if not self.turn and t_now - st.st_mtime > self._SUB_IDLE:
                info["live"] = False
                continue
            stamp = (st.st_mtime, st.st_size)
            if self._sub_stamps.get(tid) == stamp:
                continue
            self._sub_stamps[tid] = stamp
            count, latest, done = self._codex_sub_tail(rp)
            info["steps"] = count
            info["doing"] = latest or ""
            info["mtime"] = st.st_mtime
            if done:
                info["live"] = False
            idx = info.get("step")
            if idx is not None and idx in self.steps:
                item = self.steps[idx][1][0]
                tool = item.get("tool")
                if isinstance(tool, dict):
                    sub = {"steps": count, "doing": latest or "", "at": st.st_mtime}
                    if tool.get("sub") != sub:
                        tool["sub"] = sub
                        if latest:
                            tool["detail"] = tool["summary"] = latest
                            tool["doing"] = "Subagent: %s" % latest
                        changed.add(idx)
        return changed

    def live_subagents(self):
        if self._host_dead_for_bg():
            return []
        cutoff = self._bg_cutoff()
        t_now = now()
        out = []
        for tid, info in self._agents.items():
            if not info.get("live"):
                continue
            if cutoff and (info.get("since") or 0) <= cutoff:
                continue
            mtime = info.get("mtime") or info.get("since") or 0
            if not self.turn and mtime and t_now - mtime > self._SUB_IDLE:
                continue
            out.append({
                "id": tid,
                "name": info.get("name") or "Subagent",
                "conversation": tid,
                "doing": info.get("doing") or "",
                "steps": info.get("steps") or 0,
                "since": info.get("since"),
            })
        return out

    @property
    def background_tasks(self):
        if self._host_dead_for_bg():
            return []
        out = []
        for sub in self.live_subagents():
            out.append({
                "id": sub["id"],
                "kind": "subagent",
                "title": sub["name"],
                "since": sub.get("since"),
                "conversation": sub.get("conversation"),
                "doing": sub.get("doing") or None,
                "steps": sub.get("steps") or 0,
            })
        return out

    @property
    def recycle_held(self):
        """True while a question or live subagent exists in the live Codex host (ignoring UI idle fade)."""
        if self.question:
            return True
        if self._host_dead_for_bg():
            return False
        cutoff = self._bg_cutoff()
        for info in self._agents.values():
            if info.get("live") and not (cutoff and (info.get("since") or 0) <= cutoff):
                return True
        return False

    def load_db(self):
        # Resolve path and stat outside STORE.lock so unchanged idle Codex sessions skip acquiring STORE.lock.
        path = self.db_path
        if not path:
            return None
        try:
            st = os.stat(path)
        except OSError:
            return None
        if (st.st_mtime, st.st_size) != self.db_stamp:
            return True
        if self._agents:
            return True
        return None

    def apply_db(self, plan):
        return self.read_db()

    def read_db(self):
        path = self.db_path
        if not path:
            return False
        try:
            st = os.stat(path)
        except OSError:
            return False
        stamp = (st.st_mtime, st.st_size)
        if stamp == self.db_stamp:
            sub_changed = self._poll_subagents()
            if not sub_changed:
                return False
            changed = sub_changed
        else:
            changed = set()
            if path.endswith(".zst"):
                self._reset()
                data = codex_engine.read_rollout_bytes(path)
                end = len(data)
                self._offset = end
            else:
                if st.st_size < self._offset:
                    self._reset()
                try:
                    with open(path, "rb") as f:
                        f.seek(self._offset)
                        data = f.read()
                except OSError:
                    return False
                end = data.rfind(b"\n") + 1
                self._offset += end
            for raw in data[:end].split(b"\n"):
                if not raw.strip():
                    continue
                try:
                    rec = json.loads(raw)
                except ValueError:
                    continue
                ts = iso_seconds(rec.get("timestamp"))
                self._apply_record(rec, ts, changed)
                if ts:
                    self.updated = max(self.updated, ts)
            self.db_stamp = stamp
            changed |= self._poll_subagents()
            if not changed and self.db_items:
                return False
        if self._title:
            self.meta["title"] = self._title
        self.updated = max(self.updated, st.st_mtime) if changed else self.updated
        heads = [(idx,) + self.steps[idx][0] for idx in sorted(self.steps)]
        retried = retried_errors(self.steps)
        self.retried_steps = retried
        raw_items = [it for idx, _, _, _ in heads if idx not in retried for it in self.steps[idx][1]]
        old_snap = self.db_slim_snap
        fresh = {it["id"] for idx in changed for it in self.steps[idx][1]}
        self.db_slim_snap = {
            it["id"]: (old_snap.get(it["id"]) if it["id"] not in fresh else None)
            or json.dumps(slim_item(self._public(it)), ensure_ascii=False, sort_keys=True)
            for it in raw_items
        }
        self.db_items = [self._public(it) for it in raw_items]
        self.planner_done = max((h[0] for h in heads if h[1] == 15 and h[2] in DONE), default=-1)
        self.open_planner = set()
        self.user_steps = sum(1 for h in heads if h[1] == 14)

        def tool_name(idx):
            its = self.steps[idx][1]
            return its[0]["tool"]["name"] if its and its[0]["kind"] == "tool" else None

        self.last_step = (heads[-1][1], heads[-1][2], tool_name(heads[-1][0])) if heads else None
        self.running = any(h[2] not in DONE for h in heads[-12:] if h[1] == 132)
        return True

    def full_item(self, item_id):
        m = re.match(r"s(\d+)", item_id or "")
        if not m:
            return None
        step = self.steps.get(int(m.group(1)))
        if not step:
            return None
        it = step[1][0]
        use = it.get("_use")
        if not use:
            return self._public(it)
        status = step[0][1]
        return dict(self._public(it), tool=claude_tool(use["name"], use["input"], status, use.get("result"), full=True))


class CodexSubagent(CodexSession):
    """A Codex CLI subagent thread opened read-only by its own thread id from Overview / Agents."""

    sidechain = True

    def __init__(self, sid, parent_id, cwd=None, account=None, name=None, rollout_path=None):
        super().__init__(sid, cwd=cwd, account=account)
        if rollout_path:
            self._path = rollout_path
        self.meta = {"parent": parent_id, "title": name or "Subagent"}


def ask_swarmd(body):
    """One call to swarmd about a conversation of this machine; None when the machine has no key or name, or swarmd
    does not answer."""
    try:
        return call_swarmd("agent", body)
    except (OSError, ValueError) as e:
        if not isinstance(e, FileNotFoundError):
            log("swarmd did not answer", e)
        return None


def board_cwd(cwd):
    """A folder as swarmd keeps an agent's: under the home folder as ~/..."""
    cwd = cwd or HOME
    return "~" + cwd[len(HOME):] if cwd == HOME or cwd.startswith(HOME + "/") else cwd


def claude_session_of(tool_use_id):
    """The Claude Code conversation that made a tool call: its transcript has the call before the call is made. Only
    transcripts written in the last 15 minutes are looked at, newest first, each from its last 1 MB."""
    needle, cutoff = tool_use_id.encode(), time.time() - 900
    files = []
    for path in glob.glob(os.path.join(CLAUDE_PROJECTS, "*", "*.jsonl")):
        with contextlib.suppress(OSError):
            mtime = os.path.getmtime(path)
            if mtime >= cutoff:
                files.append((mtime, path))
    for _, path in sorted(files, reverse=True):
        with contextlib.suppress(OSError), open(path, "rb") as f:
            f.seek(0, os.SEEK_END)
            f.seek(max(0, f.tell() - (1 << 20)))
            if needle in f.read():
                return os.path.basename(path)[:-len(".jsonl")]
    return None


_CODEX_RETRY_CATEGORIES = frozenset(("rate_limited", "provider_error", "transport_lost", "server_overloaded"))


def _codex_retry_notice(update, attempt=1):
    """Extract a transient single-line Chinese status when codex-acp reports a retrying backend error
    (e.g. OpenAI `server_overloaded` 5-6 min backoff) via `session_info_update` `_meta`."""
    meta = update.get("_meta") if isinstance(update, dict) else None
    if not isinstance(meta, dict):
        return None
    codex_meta = meta.get("codex") if isinstance(meta.get("codex"), dict) else {}
    jb_meta = meta.get("jetbrains") if isinstance(meta.get("jetbrains"), dict) else {}
    air_meta = jb_meta.get("air") if isinstance(jb_meta.get("air"), dict) else {}
    err = codex_meta.get("error") if isinstance(codex_meta.get("error"), dict) else None
    failure = None
    for cand in (
        air_meta.get("sessionFailure"),
        meta.get("sessionFailure"),
        meta.get("failure"),
        codex_meta.get("sessionFailure"),
    ):
        if isinstance(cand, dict):
            failure = cand
            break

    is_retry = False
    kind = ""
    msg = ""
    if err and err.get("willRetry"):
        is_retry = True
        info = err.get("codexErrorInfo")
        kind = info if isinstance(info, str) else (json.dumps(info, ensure_ascii=False) if info else "")
        msg = str(err.get("message") or "")
    elif failure:
        cat = str(failure.get("category") or failure.get("kind") or "").strip().lower()
        # Exclude non-retry generic session notices (`severity: "warning"`, `category: "unknown"`).
        if failure.get("willRetry") or (failure.get("severity") == "warning" and cat in _CODEX_RETRY_CATEGORIES):
            is_retry = True
            kind = cat
            msg = str(failure.get("title") or failure.get("message") or failure.get("details") or "")

    if not is_retry:
        return None
    blob = (kind + " " + msg).lower()
    n = max(1, int(attempt or 1))
    if "overloaded" in blob:
        return "OpenAI backend overloaded, retrying automatically" if n <= 1 else ("OpenAI overloaded, retry %d" % n)
    if "rate_limit" in blob or "rate limit" in blob or "429" in blob or "too many requests" in blob:
        return "OpenAI rate limited, retrying automatically" if n <= 1 else ("OpenAI rate limited, retry %d" % n)
    return "OpenAI request error, retrying automatically" if n <= 1 else ("OpenAI request error, retry %d" % n)


class Store:
    def __init__(self):
        self.lock = threading.RLock()
        self._wake = threading.Event()
        self.sessions = {}
        self.children = {}  # parent conversation id -> [child ids], from Antigravity's summaries
        self.requests = {}  # request id -> {"event", "answer", "session"}
        self.models = None
        self.default_model = None
        self.live_seq = 0
        self._pending_saved = None  # what pending.json holds, see save_pending
        self.list_sent = None
        self._subagent_snaps_sent = {}  # parent sid -> live subagents snap (to push parent state on change)
        self.artifacts_by_session = {}  # sid -> [ArtifactSummary, ...]
        self.artifacts_sent = {}  # sid -> json snap
        self._artifacts_obj_sent = {}  # sid -> last serialized list object (skip unchanged json.dumps)
        self._artifact_scan_stamps = {}  # sid -> (db_items_id, own_dir_stamp, brain_dir_stamp, approvals_key)
        self.artifact_approvals = {}  # sid -> {rel: {"approvedAt": float, "mtime": float}}
        self._summary_cache = {}  # summaries db path -> (stamp_pair, rows)
        self._ann_cache = {}  # annotation path -> (stamp, note_dict)
        self.org = {"sessions": {}}  # visual/title metadata (pin tree lives authoritatively in swarmd)
        self.notify_state = {"sessions": {}}
        self.presence = {}  # device_id -> {"session": sid, "expires": float}
        self._pending_notify = {}  # sid -> {"idx": int, "kind": int, "due": float, "delay": float}
        self._notified_rids = collections.deque(maxlen=500)
        self._notified_rid_set = set()
        try:
            with open(MODELS_CACHE) as f:
                cache = json.load(f)
            self.models, self.default_model = cache.get("models"), cache.get("model")
        except (OSError, ValueError):
            pass
        try:
            with open(ORGANIZE) as f:
                loaded_org = json.load(f)
            if isinstance(loaded_org, dict) and isinstance(loaded_org.get("sessions"), dict):
                self.org["sessions"] = loaded_org["sessions"]
        except (OSError, ValueError):
            pass
        # Conversations of Agentix board agents: id -> the agent's name on the board.
        self.board = {}
        self.board_names = {}  # board agent name -> its conversation (any machine), for @name and conversation://<name> links
        self.board_labels = {}  # board agent name -> the name the app shows for it, the text of those links
        self.board_wakes = {}  # conversation id -> unix seconds of earliest scheduled board wake
        self.board_wake_titles = {}  # conversation id -> title of earliest scheduled board wake
        self.board_notify = {}  # conversation id -> bool (pinned & unfolded push eligibility from swarmd)
        self.board_explicit = set()  # conversation ids with session-level explicit messaging enabled
        self.board_explicit_origin = set()  # conversation ids created under explicit messaging (cutoff fixed at 0)
        self.board_explicit_default = False  # rollout flag from swarmd for newly created sessions
        self._board_save_pending = False
        self._look_save_pending = False
        with contextlib.suppress(OSError, ValueError), open(BOARD_SESSIONS) as f:
            saved = json.load(f)
            self.board = {k: v for k, v in (saved.get("agents") or {}).items() if isinstance(v, str) and "://" not in v}
            self.board_names = saved.get("names") or {}
            self.board_labels = saved.get("labels") or {}
            self.board_wakes = saved.get("wakes") or {}
            self.board_wake_titles = saved.get("wake_titles") or {}
            self.board_notify = {
                k: bool(v) for k, v in (saved.get("notify") or {}).items()
                if isinstance(k, str)
            }
            self.board_explicit = {
                str(sid) for sid in (saved.get("explicit") or [])
                if isinstance(sid, str) and sid
            }
            self.board_explicit_origin = {
                str(sid) for sid in (saved.get("explicit_origin") or [])
                if isinstance(sid, str) and sid
            }
            self.board_explicit_default = bool(saved.get("explicit_default"))
        # A short line beside the working avatar that the engine itself reported (Codex's retry backoff):
        # sid -> {"seq", "ts", "text"}. Sent as the `live_summary` event the app already reads.
        self.notices = {}
        # Antigravity conversations that do not run on the default account: id -> {"account"}. The
        # conversations themselves live in agy's shared databases, so only the account has to be kept.
        self.agy = {}
        with contextlib.suppress(OSError, ValueError), open(AGY_SESSIONS) as f:
            loaded = json.load(f)
            if isinstance(loaded, dict):
                for _sid, _entry in loaded.items():
                    if isinstance(_entry, dict):
                        _lh = _entry.get("last_host")
                        _sh = _entry.get("stale_hosts")
                        if _lh and isinstance(_sh, list) and _lh in _sh:
                            _cleaned = [p for p in _sh if p != _lh]
                            if _cleaned:
                                _entry["stale_hosts"] = _cleaned
                            else:
                                _entry.pop("stale_hosts", None)
                self.agy = loaded
        self.claude = {}  # Claude Code conversations started here: id -> {"cwd", "created"}
        self.claude_models, self.claude_default = None, None
        try:
            with open(CLAUDE_SESSIONS) as f:
                self.claude = json.load(f)
        except (OSError, ValueError):
            pass
        try:
            with open(CLAUDE_MODELS_CACHE) as f:
                cache = json.load(f)
            self.claude_models, self.claude_default = cache.get("models"), cache.get("model")
        except (OSError, ValueError):
            pass
        self.codex = {}  # Codex conversations started here: id -> {"cwd", "created", "account"?, "model"?}
        self.codex_models = codex_engine.codex_curated_model_list()
        self.codex_default = codex_engine.CODEX_DEFAULT_MODEL
        self.codex_nonces = {}  # nonce -> session_id (zero-race agentix MCP caller resolution)
        try:
            with open(codex_engine.CODEX_SESSIONS) as f:
                self.codex = json.load(f)
            for _sid, _entry in self.codex.items():
                if isinstance(_entry, dict) and _entry.get("nonce"):
                    self.codex_nonces[str(_entry["nonce"])] = _sid
        except (OSError, ValueError):
            pass
        try:
            with open(codex_engine.CODEX_MODELS_CACHE) as f:
                cache = json.load(f)
            if cache.get("models"):
                self.codex_models = cache.get("models")
            if cache.get("model"):
                self.codex_default = cache.get("model")
        except (OSError, ValueError):
            pass
        self._load_artifact_approvals()
        self._load_notify_state()
        self.scanned = threading.Event()
        self._pump_started = False
        self.booting = True

    def wake(self):
        self._wake.set()

    # notifications, sidebar ordering, unread state & presence ------------------------------

    def _load_notify_state(self):
        state = {"sessions": {}}
        try:
            with open(notify_state_path(), encoding="utf-8") as f:
                raw = json.load(f)
            if isinstance(raw, dict):
                if isinstance(raw.get("sessions"), dict):
                    cleaned = {}
                    for sid, entry in raw["sessions"].items():
                        if isinstance(entry, dict):
                            cleaned[sid] = {
                                "notified_step": int(entry.get("notified_step") or 0),
                                "deferred_until": float(entry.get("deferred_until") or 0.0),
                                "sort_at": float(entry.get("sort_at") or 0.0),
                                "unread_at": float(entry.get("unread_at") or 0.0),
                                "read_at": float(entry.get("read_at") or 0.0),
                                "alert_at": float(entry.get("alert_at") or 0.0),
                                "dismissed_at": float(entry.get("dismissed_at") or 0.0),
                                "cleared_at": float(entry.get("cleared_at") or 0.0),
                            }
                    state["sessions"] = cleaned
        except (OSError, ValueError, TypeError):
            pass
        self.notify_state = state

    def _save_notify_state(self):
        try:
            _atomic_write_json(notify_state_path(), self.notify_state, ensure_ascii=False, indent=1)
        except OSError as e:
            log("save notify_state failed", e)

    def _session_state_locked(self, sid, default_sort=0.0):
        sessions = self.notify_state["sessions"]
        st = sessions.get(sid)
        if st is None:
            s_val = float(default_sort or 0.0)
            st = {
                "notified_step": 0,
                "sort_at": s_val,
                "unread_at": 0.0,
                "read_at": s_val,
                "alert_at": 0.0,
                "dismissed_at": 0.0,
                "cleared_at": 0.0,
            }
            sessions[sid] = st
        return st

    def idle_for(self, seconds):
        """No conversation is at work, has queued messages, or changed in the last `seconds`."""
        sessions = list(self.sessions.values())
        return not any(s.working or s.pending or now() - (s.updated or 0) < seconds for s in sessions)

    def session_notify_fields(self, sid, fallback_updated=0.0):
        with self.lock:
            st = self.notify_state["sessions"].get(sid)
            if not st:
                return float(fallback_updated or 0.0), 0.0, 0.0
            sort_at = float(st.get("sort_at") or 0.0) or float(fallback_updated or 0.0)
            return sort_at, float(st.get("unread_at") or 0.0), float(st.get("read_at") or 0.0)

    def _is_visible_top_level_locked(self, s):
        if s is None or s.subagent_of:
            return False
        return bool(s.db_items or s.pending or s.turn)

    def _pushes_turns_locked(self, s):
        """Whether a finished turn, error, or question pushes APNs and counts toward app badge:
        strictly driven by swarmd's `board_notify[sid]` (true iff pinned and unfolded)."""
        if s is None or s.subagent_of:
            return False
        return bool(self.board_notify.get(s.id, False))

    def _unread_count_locked(self):
        count = 0
        sessions_meta = self.notify_state["sessions"]
        for s in self.sessions.values():
            if not self._pushes_turns_locked(s):
                continue
            st = sessions_meta.get(s.id)
            if st and float(st.get("unread_at") or 0.0) > float(st.get("read_at") or 0.0):
                count += 1
        return count

    def _prune_presence_locked(self, now_t=None):
        t = now() if now_t is None else float(now_t)
        expired = [did for did, p in self.presence.items() if float(p.get("expires") or 0.0) <= t]
        for did in expired:
            self.presence.pop(did, None)

    def _has_active_viewer_locked(self, sid, now_t=None):
        self._prune_presence_locked(now_t)
        return any(p.get("session") == sid for p in self.presence.values())

    def _set_notice_locked(self, sid, text):
        """Show `text` beside the working avatar until the next reply text, tool call or the turn's end."""
        t = now()
        self.notices[sid] = {"seq": int(t * 1000), "ts": t, "text": text}
        return self.notice_snapshot(sid)

    def notice_snapshot(self, sid):
        """The notice in the shape of the app's `live_summary` (one entry, any turn)."""
        with self.lock:
            n = self.notices.get(sid)
        return {"turn_id": "", "entries": [dict(n)]} if n else None

    def update_presence(self, device_id, active_session, active):
        if not isinstance(device_id, str) or not device_id.strip():
            raise ValueError("device_id is required")
        did = device_id.strip()[:128]
        sess = active_session.strip() if isinstance(active_session, str) else ""
        t = now()
        with self.lock:
            self._prune_presence_locked(t)
            if active:  # The app can be active on the sidebar with no selected conversation.
                self.presence[did] = {"session": sess, "expires": t + PRESENCE_TTL}
            else:
                self.presence.pop(did, None)
        return {"ok": True, "ttl": PRESENCE_TTL}

    def _emit_list_locked(self, quiet=False):
        """Tell clients the chat list changed. A row whose own fields changed (title, time, preview,
        unread, pin) goes out as that conversation's `state`. `list` is only for rows that came or went."""
        rows = self.listed()
        for row in rows:
            self.sessions[row["id"]].send_state(quiet, summary=row)
        key = json.dumps(sorted(row["id"] for row in rows), ensure_ascii=False)
        if key != self.list_sent:
            self.list_sent = key
            EVENTS.emit("list")  # at boot too: a list asked for while the files were read was partial

    def _dispatch_apns(self, jobs):
        if SHUTTING_DOWN.is_set() or not jobs or not PUSH_VIA_SWARMD:
            return
        for job in jobs:
            try:
                PUSHES.put_nowait(job)
            except queue.Full:
                log("push queue full, dropping", job.get("kind"))

    def _recent_cleared_ids_locked(self, exclude_ids, now_t, window=86400.0, limit=16):
        """Return recently cleared session IDs with no newer active alert, to piggyback on clears."""
        excluded = set(exclude_ids or ())
        recent = []
        for sid, st in self.notify_state["sessions"].items():
            if sid in excluded or not isinstance(st, dict):
                continue
            cleared_at = float(st.get("cleared_at") or 0.0)
            if cleared_at <= 0.0 or (now_t - cleared_at) > window:
                continue
            alert_at = float(st.get("alert_at") or 0.0)
            if alert_at > cleared_at:
                continue
            recent.append((cleared_at, sid))
        recent.sort(reverse=True)
        return [sid for _, sid in recent[:limit]]

    def mark_read(self, s, device_id=None, send_clear=True):
        exclude_did = device_id.strip() if isinstance(device_id, str) and device_id.strip() else None
        dispatches = []
        with self.lock:
            target = s
            clear_ids = [s.id]
            st = self._session_state_locked(target.id, default_sort=target.updated)
            t = now()
            prev_read_at = float(st.get("read_at") or 0.0)
            unread_at = float(st.get("unread_at") or 0.0)
            alert_at = float(st.get("alert_at") or 0.0)
            cleared_at = float(st.get("cleared_at") or 0.0)
            was_unread = unread_at > prev_read_at
            had_pending_alert = alert_at > cleared_at

            new_read_at = max(
                prev_read_at,
                unread_at,
                float(st.get("sort_at") or 0.0),
                t,
            )
            st["read_at"] = new_read_at
            deferred = st.pop("deferred_until", None)
            should_clear = send_clear and (had_pending_alert or (was_unread and not deferred and self._pushes_turns_locked(target)))
            if should_clear:
                st["cleared_at"] = max(cleared_at, alert_at, t)
            self._save_notify_state()
            target.dirty = True
            target.flush(quiet=False)
            self._emit_list_locked()
            badge = self._unread_count_locked()
            if should_clear:
                extra = self._recent_cleared_ids_locked(clear_ids, t)
                dispatches.append({
                    "kind": "clear",
                    "session_id": target.id,
                    "badge": badge,
                    "extra_session_ids": extra or None,
                })
            read_at = st["read_at"]
            target_id = target.id
        self._dispatch_apns(dispatches)
        return {
            "ok": True,
            "session_id": target_id,
            "read_at": read_at,
            "unread_count": badge,
            "cleared": bool(dispatches),
        }

    def dismiss_notifications(self, s, device_id=None):
        """Dismiss delivered notifications across devices without marking the session read."""
        exclude_did = device_id.strip() if isinstance(device_id, str) and device_id.strip() else None
        dispatches = []
        with self.lock:
            target = s
            clear_ids = [s.id]
            st = self._session_state_locked(target.id, default_sort=target.updated)
            t = now()
            prev_read_at = float(st.get("read_at") or 0.0)
            prev_dismissed_at = float(st.get("dismissed_at") or 0.0)
            unread_at = float(st.get("unread_at") or 0.0)
            alert_at = float(st.get("alert_at") or 0.0)
            cleared_at = float(st.get("cleared_at") or 0.0)

            had_pending_alert = alert_at > cleared_at
            was_undismissed_unread = (alert_at == 0.0) and (unread_at > max(prev_read_at, prev_dismissed_at))
            deferred = st.pop("deferred_until", None)
            should_clear = had_pending_alert or (was_undismissed_unread and not deferred)

            st["dismissed_at"] = max(prev_dismissed_at, alert_at, unread_at, t)
            if should_clear:
                st["cleared_at"] = max(cleared_at, alert_at, t)
            self._save_notify_state()
            badge = self._unread_count_locked()
            if should_clear:
                extra = self._recent_cleared_ids_locked(clear_ids, t)
                dispatches.append({
                    "kind": "clear",
                    "session_id": target.id,
                    "badge": badge,
                    "extra_session_ids": extra or None,
                })
            dismissed_at = st["dismissed_at"]
            target_id = target.id
        self._dispatch_apns(dispatches)
        return {
            "ok": True,
            "session_id": target_id,
            "dismissed_at": dismissed_at,
            "unread_count": badge,
            "cleared": bool(dispatches),
        }

    def notification_sync_state(self):
        """Return server-authoritative cleared and active-alert session IDs for foreground cleanup."""
        with self.lock:
            active_alerts = []
            cleared = set()
            for sid, st in self.notify_state["sessions"].items():
                if not isinstance(st, dict):
                    continue
                alert_at = float(st.get("alert_at") or 0.0)
                read_at = float(st.get("read_at") or 0.0)
                dismissed_at = float(st.get("dismissed_at") or 0.0)
                cleared_at = float(st.get("cleared_at") or 0.0)
                unread_at = float(st.get("unread_at") or 0.0)
                handled_at = max(read_at, dismissed_at, cleared_at)
                if not self._pushes_turns_locked(self.sessions.get(sid)):
                    if alert_at > 0.0 or handled_at > 0.0 or unread_at > 0.0:
                        cleared.add(sid)
                    continue
                if alert_at > 0.0:
                    if alert_at > handled_at:
                        active_alerts.append(sid)
                    else:
                        cleared.add(sid)
                elif handled_at > 0.0 and handled_at >= unread_at:
                    cleared.add(sid)
            badge = self._unread_count_locked()
        return {
            "active_alerts": sorted(active_alerts),
            "cleared": sorted(cleared),
            "unread_count": badge,
        }

    def _step_event_ts(self, s, idx, item):
        ts = s.step_times.get(idx) or (item.get("ts") if isinstance(item, dict) else 0) or 0
        if ts > 0:
            return float(ts)
        return float(s.updated or 0.0)

    def _latest_notifiable_step(self, s):
        silent_base, desc_idx, _, _ = s._steps_meta()
        compact = getattr(s, "compact_steps", None)
        silent = silent_base | compact if compact else silent_base
        folded = s._commentary()
        for idx in desc_idx:
            (kind, status, _), items = s.steps[idx]
            if kind == 132 and status in DONE and idx not in silent:
                um_item = next(
                    (it for it in reversed(items)
                     if messaging.is_user_message_item(it) and messaging.user_message_notify(it)),
                    None,
                )
                if um_item is not None:
                    return idx, 132, um_item, self._step_event_ts(s, idx, um_item)
            elif kind == 15 and status in DONE and idx not in silent:
                agent_item = next(
                    (it for it in reversed(items) if it.get("kind") == "agent" and it["id"] not in folded
                     and (it.get("text") or "").strip()),
                    None,
                )
                if agent_item is not None:
                    return idx, 15, agent_item, self._step_event_ts(s, idx, agent_item)
            elif kind == 17 and status in DONE and idx not in s.retried_steps:
                err_item = next((it for it in reversed(items) if it.get("kind") == "error"), None)
                if err_item is not None:
                    return idx, 17, err_item, self._step_event_ts(s, idx, err_item)
        return None

    def _backfill_sort_at(self, s):
        silent_base, desc_idx, _, _ = s._steps_meta()
        compact = getattr(s, "compact_steps", None)
        silent = silent_base | compact if compact else silent_base
        folded = s._commentary()
        for idx in desc_idx:
            (kind, status, _), items = s.steps[idx]
            if kind == 14:
                it = next((i for i in items if i.get("kind") == "user"), None)
                if it is not None:
                    ts = self._step_event_ts(s, idx, it)
                    if ts > 0:
                        return ts
            elif kind == 15 and status in DONE and idx not in silent:
                it = next((i for i in reversed(items) if i.get("kind") == "agent" and i["id"] not in folded
                           and (i.get("text") or "").strip()), None)
                if it is not None:
                    ts = self._step_event_ts(s, idx, it)
                    if ts > 0:
                        return ts
            elif kind == 132:
                it = next((i for i in items
                           if (i.get("kind") == "tool" and (i.get("tool") or {}).get("name") == "ask_question")
                           or (status in DONE and idx not in silent
                               and messaging.is_user_message_item(i) and messaging.user_message_notify(i))), None)
                if it is not None:
                    ts = self._step_event_ts(s, idx, it)
                    if ts > 0:
                        return ts
            elif kind == 17 and status in DONE and idx not in s.retried_steps:
                it = next((i for i in items if i.get("kind") == "error"), None)
                if it is not None:
                    ts = self._step_event_ts(s, idx, it)
                    if ts > 0:
                        return ts
        return float(s.updated or 0.0)

    def _mark_user_activity_locked(self, s, ts=None):
        t = now() if ts is None else float(ts)
        st = self._session_state_locked(s.id, default_sort=t)
        st["sort_at"] = max(float(st.get("sort_at") or 0.0), t)
        st["read_at"] = max(float(st.get("read_at") or 0.0), float(st.get("unread_at") or 0.0), st["sort_at"])
        self._pending_notify.pop(s.id, None)
        st.pop("deferred_until", None)
        s.dirty = True
        self._save_notify_state()

    def _sender_locked(self, s):
        """Who a pushed message is from, for the app to show as the sender (its mark and name):
        the same fields the app picks a mark from. A board agent is keyed by its name, which its
        mark is drawn from; any other conversation by its id."""
        mine = s.mine
        agent = next((n for n, sid in self.board_names.items() if sid == s.id), None)
        out = {"id": s.id, "name": s.title, "key": agent or s.id, "member": bool(agent)}
        for k in ("shape", "color"):
            if mine.get(k):
                out[k] = mine[k]
        return out

    def _prepare_question_notify_locked(self, s, question, rid):
        if rid in self._notified_rid_set:
            return None
        self._notified_rid_set.add(rid)
        if len(self._notified_rids) == self._notified_rids.maxlen:
            old = self._notified_rids.popleft()
            self._notified_rid_set.discard(old)
        self._notified_rids.append(rid)

        # Flat notification gate: only pinned & unfolded agents push question alerts (direct to own session).
        if not self._pushes_turns_locked(s):
            return None
        target_id = s.id
        target_session = s

        t = now()
        st = self._session_state_locked(target_id, default_sort=target_session.updated)
        st["sort_at"] = max(float(st.get("sort_at") or 0.0), t)
        target_session.dirty = True
        st.pop("deferred_until", None)  # The question supersedes any waiting turn alert.

        if self._has_active_viewer_locked(s.id, t):
            st["read_at"] = max(float(st.get("read_at") or 0.0), float(st.get("unread_at") or 0.0), st["sort_at"])
            self._save_notify_state()
            TELEMETRY.record("notify_suppressed", session=target_id, reason="presence", request_id=rid)
            return None

        st["unread_at"] = max(float(st.get("unread_at") or 0.0), st["sort_at"])
        st["alert_at"] = max(float(st.get("alert_at") or 0.0), t)
        self._save_notify_state()

        badge = self._unread_count_locked()
        title = target_session.title
        subtitle = "Needs your answer"
        qs = question.get("questions") or []
        raw_q = ""
        if qs and isinstance(qs[0], dict):
            raw_q = str(qs[0].get("title") or "").strip()
            if len(qs) > 1 and raw_q:
                raw_q = "%s (+%d more)" % (raw_q, len(qs) - 1)
        if not raw_q:
            raw_q = str(question.get("title") or "").strip()
        if not raw_q or raw_q in ("需要你的回答", "Response needed"):
            body = "Waiting for your response"
        else:
            body = clean_notification_text(raw_q) or "Waiting for your response"

        user_info = {"kind": "question", "session_id": target_id, "request_id": rid, "sender": self._sender_locked(s)}

        return {
            "kind": "alert",
            "title": title,
            "subtitle": subtitle,
            "body": body,
            "thread_id": target_id,
            "category": "SWARM_QUESTION",
            "interruption_level": "time-sensitive",
            "collapse_id": "q-%s" % target_id,
            "badge": badge,
            "user_info": user_info,
            "session_id": target_id,
        }

    def _turn_alert_locked(self, s, step_kind, item):
        if step_kind == 17:
            raw_err = (item.get("text") or "").strip()
            if not raw_err or raw_err in ("出错", "Error"):
                body = "The run stopped with an error."
            else:
                body = clean_notification_text(raw_err) or "The run stopped with an error."
            subtitle = "Run failed"
            notif_kind = "error"
        elif step_kind == 132:
            body = clean_notification_text(messaging.user_message_text(item)) or "Finished"
            subtitle = folder_label(s.effective_cwd)
            notif_kind = "turn"
        else:
            body = clean_notification_text(item.get("text") or "") or "Finished"
            subtitle = folder_label(s.effective_cwd)
            notif_kind = "turn"

        return {
            "kind": "alert",
            "title": s.title,
            "subtitle": subtitle,
            "body": body,
            "thread_id": s.id,
            "category": "SWARM_REPLY",
            "interruption_level": "active",
            "collapse_id": "turn-%s" % s.id,
            "badge": None,  # filled below after all sessions update unread_at
            "user_info": {"kind": notif_kind, "session_id": s.id, "step_id": item["id"],
                          "sender": self._sender_locked(s)},
            "session_id": s.id,
        }

    def next_notify_wait(self):
        with self.lock:
            if not self._pending_notify:
                return None
            now_mono = time.monotonic()
            return max(0.0, min(p["due"] - now_mono for p in self._pending_notify.values()))

    def process_notifications(self, boot=False, now_mono=None):
        """Evaluate turn completion, user activity, boot watermarks, and debounce timers.

        Must be called under self.lock or acquires self.lock safely.
        Returns (dispatches, list_changed).
        """
        mono = time.monotonic() if now_mono is None else float(now_mono)
        wall = now()
        dispatches = []
        state_dirty = False
        list_changed = False

        with self.lock:
            sessions_meta = self.notify_state["sessions"]
            for s in list(self.sessions.values()):
                if s._prev_turn and not s.turn:
                    s._turn_dropped_at = mono
                s._prev_turn = bool(s.turn)

                max_user_step = s._steps_meta()[2]
                notifiable = self._pushes_turns_locked(s)
                latest = self._latest_notifiable_step(s)

                if s.id not in sessions_meta:
                    if not (boot or s.steps or s.updated > 0 or s.pending):
                        continue
                    backfill = self._backfill_sort_at(s)
                    if boot:
                        sessions_meta[s.id] = {
                            "notified_step": latest[0] if latest else 0,
                            "sort_at": float(backfill),
                            "unread_at": 0.0,
                            "read_at": float(backfill),
                            "alert_at": 0.0,
                            "dismissed_at": 0.0,
                            "cleared_at": 0.0,
                        }
                        s._seen_user_step = max_user_step
                        state_dirty = True
                        continue
                    init_ts = float(backfill or wall)
                    sessions_meta[s.id] = {
                        "notified_step": 0,
                        "sort_at": init_ts,
                        "unread_at": 0.0,
                        "read_at": init_ts,
                        "alert_at": 0.0,
                        "dismissed_at": 0.0,
                        "cleared_at": 0.0,
                    }
                    s._seen_user_step = max_user_step
                    state_dirty = True
                    s.dirty = True
                    list_changed = True

                st = sessions_meta[s.id]

                # Event 1: new user message (kind=14) landed in DB
                if max_user_step > s._seen_user_step:
                    s._seen_user_step = max_user_step
                    if not boot:
                        st["sort_at"] = max(float(st.get("sort_at") or 0.0), wall)
                        st["read_at"] = max(
                            float(st.get("read_at") or 0.0),
                            float(st.get("unread_at") or 0.0),
                            st["sort_at"],
                        )
                        self._pending_notify.pop(s.id, None)
                        st.pop("deferred_until", None)
                        state_dirty = True
                        s.dirty = True
                        list_changed = True

                # Event 2: pinned & unfolded conversation's turn completion or fatal unretried error
                if s.source not in ("cli", "claude", "codex") or not notifiable:
                    self._pending_notify.pop(s.id, None)
                    if st.pop("deferred_until", None):
                        state_dirty = True
                    continue

                # The reply is already unread. Only its alert waits, independently of the
                # completion debounce. The pump checks presence (including lease expiry)
                # every 0.5s, even when no more events arrive.
                deadline = st.get("deferred_until")
                if deadline:
                    viewing = self._has_active_viewer_locked(s.id, wall)
                    if viewing:
                        st.pop("deferred_until")
                        st["read_at"] = max(st["read_at"], st["unread_at"], wall)
                        state_dirty = list_changed = s.dirty = True
                    elif (not self.presence or wall >= deadline) and latest and latest[0] == st["notified_step"]:
                        st.pop("deferred_until")
                        state_dirty = True
                        _, kind, item, event_ts = latest
                        if (kind in (15, 132) and st["unread_at"] > max(st["read_at"], st["dismissed_at"])
                                and (not event_ts or wall - event_ts <= MAX_NOTIFY_AGE)):
                            st["alert_at"] = wall
                            dispatches.append(self._turn_alert_locked(s, kind, item))

                # `busy`, not `working`: agy keeps a turn open after its final answer until the next message, so a check on the open turn never let
                # a finished reply mark the chat unread.
                if s.busy:
                    self._pending_notify.pop(s.id, None)
                    continue

                notified_step = int(st.get("notified_step") or 0)
                if not latest or latest[0] <= notified_step:
                    self._pending_notify.pop(s.id, None)
                    continue

                idx, step_kind, item, event_ts = latest

                # Stale guard: never send overdue push for turns older than MAX_NOTIFY_AGE
                if event_ts > 0 and (wall - event_ts) > MAX_NOTIFY_AGE:
                    st["notified_step"] = idx
                    st.pop("deferred_until", None)
                    if event_ts > float(st.get("sort_at") or 0.0):
                        st["sort_at"] = float(event_ts)
                    self._pending_notify.pop(s.id, None)
                    state_dirty = True
                    s.dirty = True
                    list_changed = True
                    continue

                turn_just_dropped = bool(s._turn_dropped_at and (mono - s._turn_dropped_at) < 10.0)
                delay = TURN_DEBOUNCE_FAST if turn_just_dropped else TURN_DEBOUNCE_SLOW

                pend = self._pending_notify.get(s.id)
                if pend is None or pend["idx"] != idx:
                    self._pending_notify[s.id] = {"idx": idx, "kind": step_kind, "due": mono + delay, "delay": delay}
                    continue
                if delay < pend["delay"]:
                    pend["delay"] = delay
                    pend["due"] = min(pend["due"], mono + delay)
                if mono < pend["due"]:
                    continue

                # Commit unread state immediately, even when the alert will wait.
                self._pending_notify.pop(s.id, None)
                s._turn_dropped_at = 0.0
                st["notified_step"] = idx
                st["sort_at"] = max(float(st.get("sort_at") or 0.0), wall)
                state_dirty = True
                s.dirty = True
                list_changed = True

                if self._has_active_viewer_locked(s.id, wall):
                    st.pop("deferred_until", None)
                    st["read_at"] = max(
                        float(st.get("read_at") or 0.0),
                        float(st.get("unread_at") or 0.0),
                        st["sort_at"],
                    )
                    TELEMETRY.record("notify_suppressed", session=s.id, reason="presence", step=idx)
                    continue

                st["unread_at"] = max(float(st.get("unread_at") or 0.0), st["sort_at"])
                if step_kind in (15, 132) and self.presence:
                    # Coalesce consecutive replies without restarting the first reply's clock.
                    st["deferred_until"] = st.get("deferred_until") or wall + ACTIVE_REPLY_DELAY
                    continue
                st.pop("deferred_until", None)
                st["alert_at"] = max(float(st.get("alert_at") or 0.0), wall)
                dispatches.append(self._turn_alert_locked(s, step_kind, item))

            if state_dirty:
                self._save_notify_state()
            if dispatches:
                badge = self._unread_count_locked()
                for job in dispatches:
                    job["badge"] = badge

        return dispatches, list_changed

    # the catalog ---------------------------------------------------------------------------

    def get(self, sid, source=None):
        if not valid_sid(sid):
            raise KeyError(sid)
        with self.lock:
            s = self.sessions.get(sid)
            if s is None and sid in self.claude:
                info = self.claude[sid]
                s = self.sessions[sid] = ClaudeSession(sid, info.get("cwd"), info.get("account"), model=info.get("model"))
            if s is None and sid in self.codex:
                info = self.codex[sid]
                s = self.sessions[sid] = CodexSession(sid, info.get("cwd"), info.get("account"), model=info.get("model"))
            if s is None and "~" in sid and sid.split("~", 1)[0] in self.claude:
                parent = self.sessions.get(sid.split("~", 1)[0]) or self.get(sid.split("~", 1)[0])
                s = self.sessions[sid] = ClaudeSubagent(sid, parent)
            if s is None and source in (None, "codex"):
                sub_meta = codex_engine.find_codex_subagent_parent(sid)
                if sub_meta:
                    pid = sub_meta["parent_id"]
                    p_info = self.codex.get(pid) or {}
                    p_sess = self.sessions.get(pid)
                    s = self.sessions[sid] = CodexSubagent(
                        sid,
                        pid,
                        cwd=(p_sess.cwd if p_sess else p_info.get("cwd")),
                        account=(getattr(p_sess, "account", None) if p_sess else p_info.get("account")),
                        name=sub_meta.get("name"),
                        rollout_path=sub_meta.get("rollout_path") or None,
                    )
            if s is None:
                if source is None:
                    def _has_db(root):
                        conv_dir = os.path.join(root, "conversations")
                        safe = within_dir(conv_dir, os.path.join(conv_dir, sid + ".db"))
                        return bool(safe and os.path.isfile(safe))
                    source = next((k for k, d in DIRS.items() if _has_db(d)), None)
                if source is None:
                    raise KeyError(sid)
                s = self.sessions[sid] = Session(sid, source)
            return s

    def catalog(self):
        """Find conversations on disk and what Antigravity knows about them."""
        found = {}
        for source, root in DIRS.items():
            try:
                names = os.listdir(os.path.join(root, "conversations"))
            except OSError:
                continue
            for name in names:
                if name.endswith(".db"):
                    found.setdefault(name[:-3], source)
        info = {}
        for source, root in DIRS.items():
            sum_path = os.path.join(root, "conversation_summaries.db")
            stamp = (_file_stamp(sum_path), _file_stamp(sum_path + "-wal"))
            if stamp[0] is None:
                self._summary_cache.pop(sum_path, None)
                continue
            cached = self._summary_cache.get(sum_path)
            if cached and cached[0] == stamp:
                rows = cached[1]
            else:
                try:
                    rows = with_db(sum_path, lambda con: [
                        row[:-1] + (subagent_role(row[-1]),) for row in con.execute(
                            "select conversation_id, title, workspace_uris, agent_name, parent_conversation_id,"
                            " step_count, app_data_dir, raw_summary from conversation_summaries")])
                except sqlite3.Error as e:
                    log("summaries unreadable in %s: %s" % (source, e))
                    continue
                self._summary_cache[sum_path] = (stamp, rows)
            for sid, title, uris, agent, parent, steps, app_dir, role in rows:
                if sid in info and source != found.get(sid):
                    continue
                cwd = None
                try:
                    uri = (json.loads(uris or "[]") or [None])[0]
                    cwd = uri[len("file://"):] if uri and uri.startswith("file://") else None
                except ValueError:
                    pass
                info[sid] = {"title": title, "cwd": cwd, "agent": agent, "role": role, "parent": parent, "steps": steps}
        notes = {}
        live_ann = set()
        for sid, source in found.items():
            ann_path = os.path.join(DIRS[source], "annotations", sid + ".pbtxt")
            live_ann.add(ann_path)
            astamp = _file_stamp(ann_path)
            if astamp is None:
                self._ann_cache.pop(ann_path, None)
                continue
            cached = self._ann_cache.get(ann_path)
            if cached and cached[0] == astamp:
                note = cached[1]
            else:
                note = read_annotation(ann_path)
                self._ann_cache[ann_path] = (astamp, note)
            if note:
                notes[sid] = note
        for stale_p in set(self._ann_cache) - live_ann:
            self._ann_cache.pop(stale_p, None)
        children = {}
        with self.lock:
            for sid in self.claude:
                s = self.get(sid)
                meta = {k: v for k, v in (("title", s._title), ("cwd", s.cwd)) if v}
                if meta != s.meta:
                    s.meta = meta
                    s.dirty = True
                found[sid] = "claude"
            for sid in self.codex:
                s = self.get(sid)
                meta = {k: v for k, v in (("title", s._title), ("cwd", s.cwd)) if v}
                if meta != s.meta:
                    s.meta = meta
                    s.dirty = True
                found[sid] = "codex"
            for sid, source in found.items():
                if source in ("claude", "codex"):
                    continue
                s = self.get(sid, source)
                meta = dict(info.get(sid) or {})
                note = notes.get(sid)
                if note:
                    meta.update({k: v for k, v in note.items() if v})
                if meta != s.meta:
                    s.meta = meta
                    s.dirty = True
                if meta.get("parent"):
                    children.setdefault(meta["parent"], []).append(sid)
            for sid, s in list(self.sessions.items()):
                if sid not in found and s.db_stamp is not None and not s.turn and not s.pending and s.source not in ("claude", "codex"):
                    self.sessions.pop(sid, None)
                    self._pending_notify.pop(sid, None)
            self.children = children

    def listed(self):
        out = []
        for s in self.sessions.values():
            if not self._is_visible_top_level_locked(s):
                continue
            out.append(s.summary())
        out.sort(key=lambda x: (-(x.get("sort_at") or x["updated"] or 0), x["id"]))
        return out

    def list(self):
        with self.lock:
            return self.listed()

    def read_files(self, boot=False):
        """Re-read the conversations whose files changed, one at a time: each is parsed without the lock and
        taken under it, so requests are served in between. At startup the newest go first, so what you open
        first is ready first; a conversation you open before its turn is read then."""
        def newest(s):
            with contextlib.suppress(OSError):
                return os.stat(s.db_path).st_mtime
            return 0.0

        with self.lock:
            sessions = list(self.sessions.values())
            if boot:
                sessions.sort(key=lambda s: -newest(s))
        for s in sessions:
            try:
                plan = s.load_db()
            except Exception:
                log("read failed", s.id, traceback.format_exc())
                continue
            if plan is not None:
                with self.lock:
                    if s.apply_db(plan):
                        s.dirty = True

    def pump(self):
        """Follow the files: re-read what changed and tell clients."""
        self._pump_started = True
        last_poll = 0.0
        last_scan = 0.0
        last_cleanup = 0.0
        last_telemetry = 0.0
        while not SHUTTING_DOWN.is_set():
            boot = self.booting
            has_active_tail = False
            pending_dispatches = []
            t = time.monotonic()
            try:
                do_scan = boot or (t - last_scan >= PUMP_SCAN_INTERVAL)
                do_poll = boot or do_scan or (t - last_poll >= PUMP_POLL_INTERVAL)
                if do_scan:
                    self.catalog()
                    self.scan()
                    if boot:
                        self.scanned.set()
                    last_scan = t
                if do_poll:
                    self.read_files(boot)
                if SHUTTING_DOWN.is_set():
                    return
                if boot:
                    self.restore_pending()
                self.save_pending()
                self.drain_idle_queues()
                if do_poll:
                    with self.lock:
                        busy = [sid for sid, s in self.sessions.items() if s.busy or s.dirty or s.tail]
                    for sid in busy:  # files an agent puts in its artifacts folder show while it works
                        self.scan_session_artifacts(sid)
                if SHUTTING_DOWN.is_set():
                    return
                with self.lock:
                    pending_dispatches, notify_list_changed = self.process_notifications(boot=boot, now_mono=t)
                    for s in list(self.sessions.values()):
                        need_periodic = False
                        if do_scan and bool(s.snapshot):
                            bg_key = tuple((t.get("id"), t.get("title")) for t in s.background_tasks)
                            need_periodic = (
                                s.busy != s._last_working
                                or s.pose != s._last_pose
                                or bg_key != s._last_bg_key
                            )
                        if s.dirty or s.tail or s.pending or need_periodic:
                            s.flush(quiet=boot and not s.snapshot_ready)
                        if s.tail or s.dirty:
                            has_active_tail = True
                    if do_poll or notify_list_changed:
                        self._emit_list_locked(quiet=boot)
                    if do_poll:
                        self.emit_subagents(quiet=boot)
                        self.emit_artifacts(quiet=boot)
                        last_poll = t
                    if boot:
                        # The hub can attach and reset clients before even the first file is
                        # read. Invalidate pre-scan caches (including unopened conversations)
                        # once, without broadcasting every historical item. All later changes
                        # are normal deltas, even if post-scan housekeeping fails.
                        self.booting = False
                        EVENTS.emit("reset", boot=EVENTS.boot)
                if pending_dispatches:
                    self._dispatch_apns(pending_dispatches)
                if boot or (t - last_cleanup >= 3600):
                    cleanup_uploads()
                    if SANDBOX != "direct":
                        threading.Thread(target=sandbox_housekeeping, args=(self.sandbox_busy_dirs,),
                                         daemon=True).start()
                    last_cleanup = t
                if t - last_telemetry >= TELEMETRY.FLUSH_INTERVAL:
                    TELEMETRY.flush()
                    last_telemetry = t
            except Exception:
                log("pump failed", traceback.format_exc())
            next_due = self.next_notify_wait()
            if has_active_tail:
                time.sleep(PUMP_FAST_INTERVAL)
            elif next_due is not None:
                self._wake.wait(max(0.02, min(PUMP_IDLE_INTERVAL, next_due)))
                self._wake.clear()
            else:
                self._wake.wait(PUMP_IDLE_INTERVAL)
                self._wake.clear()

    def save_pending(self):
        """Write down the messages sent from here that the engine's file does not hold yet. The runner restarts on
        every deploy while agy and Claude Code keep running: a steer agy had not taken in yet vanished from the app
        until agy wrote it, and a message queued behind a turn was never sent (2026-12-03)."""
        with self.lock:
            out = {}
            for s in self.sessions.values():
                in_q = {id(q) for q in s.queue}
                keep = []
                for p in s.pending:
                    if p.get("kind") != "user":
                        continue
                    d = {k: v for k, v in p.items() if k != "restored"}
                    if id(p) in in_q:
                        d["_queue"] = s.sent.get(p["id"])
                        if p["id"] in s.pending_deliveries:
                            d["_delivery"] = s.pending_deliveries[p["id"]]
                    keep.append(d)
                if keep:
                    out[s.id] = keep
        blob = json.dumps(out, ensure_ascii=False, sort_keys=True)
        if blob == self._pending_saved:
            return
        try:
            _atomic_write_json(os.path.join(STATE, "pending.json"), out, ensure_ascii=False)
            self._pending_saved = blob
        except OSError as e:
            log("pending save failed", e)

    def restore_pending(self):
        """Bring back what `save_pending` wrote before the restart: shown until the engine's file holds it, and a
        queued message goes out once the turn ahead of it ends."""
        try:
            with open(os.path.join(STATE, "pending.json")) as f:
                data = json.load(f)
        except (OSError, ValueError):
            return
        with self.lock:
            for sid, items in data.items():
                s = self.sessions.get(sid)
                if s is None:
                    continue
                for d in items:
                    prompt = d.pop("_queue", None) if "_queue" in d else False
                    delivery = d.pop("_delivery", None)
                    mid = d.get("message_id")
                    if mid and (mid in s._saved_message_ids() or any(p.get("message_id") == mid for p in s.pending)):
                        continue
                    if prompt is False and s._pending_committed(d):
                        continue  # the file holds it now
                    if any(p.get("id") == d.get("id") for p in s.pending):
                        continue
                    if prompt is None:
                        continue  # queued, but what to send is gone
                    d["restored"] = True
                    if prompt is not False:
                        d.pop("starting", None)
                        if delivery is not None:
                            s.pending_deliveries[d["id"]] = delivery
                        s.sent[d["id"]] = prompt
                        s.queue.append(d)
                    s.pending.append(d)
                    with contextlib.suppress(ValueError):
                        self.live_seq = max(self.live_seq, int(str(d.get("id", ""))[4:]))
                    s.dirty = True

    def agy_account_of(self, sid):
        """The Antigravity account a conversation runs on: a board conversation (including any
        spawned worker) uses its own account; built-in subagents without their own board identity
        (and without an explicit account entry) follow their parent conversation's account.
        Never silently downgrades a stored non-default account when accounts config is missing."""
        with self.lock:
            if not sid:
                return AGY_DEFAULT
            entry = self.agy.get(sid) or {}
            if sid in self.board or "account" in entry:
                aid = entry.get("account")
                return aid or AGY_DEFAULT
            s = self.sessions.get(sid)
            seen = set()
            while s is not None and s.id not in seen:
                seen.add(s.id)
                parent_id = s.meta.get("parent")
                parent = self.sessions.get(parent_id) if parent_id and parent_id != s.id else None
                if parent is None:
                    break
                s = parent
                if s.id in self.board or "account" in (self.agy.get(s.id) or {}):
                    break
            top = s.id if s is not None else sid
            aid = (self.agy.get(top) or {}).get("account")
        return aid or AGY_DEFAULT

    def acp_key(self, sid, cwd=None):
        """Which agy process serves a conversation: its folder and its account."""
        return AcpPool.key(self.acp_folder(sid, cwd), self.agy_account_of(sid))

    def set_agy_account(self, sid, account):
        """Remember the account an Antigravity conversation runs on (preserving host staleness metadata)."""
        hit = agyaccount.find(account)
        if hit is None:
            if account:
                raise AcpError("Antigravity account %s is not configured on this machine" % account)
            aid = AGY_DEFAULT
        else:
            aid = hit["id"]
        with self.lock:
            entry = dict(self.agy.get(sid) or {})
            s = self.sessions.get(sid)
            is_non_board_child = (
                sid not in self.board
                and bool(s is not None and s.meta.get("parent"))
            )
            if aid == AGY_DEFAULT and not is_non_board_child:
                if "account" not in entry:
                    return aid
                entry.pop("account", None)
                if entry:
                    self.agy[sid] = entry
                else:
                    self.agy.pop(sid, None)
            else:
                if entry.get("account") == aid:
                    return aid
                entry["account"] = aid
                self.agy[sid] = entry
            _atomic_write_json(AGY_SESSIONS, self.agy)
        return aid

    def mark_agy_host_stale(self, sid, host_pid):
        """Record that `host_pid` previously held `sid` in RAM and must be restarted before loading `sid` again."""
        if not sid or not host_pid:
            return
        with self.lock:
            entry = dict(self.agy.get(sid) or {})
            changed = False
            if entry.get("last_host") == host_pid:
                entry.pop("last_host", None)
                changed = True
            stale = list(entry.get("stale_hosts") or [])
            if host_pid not in stale:
                stale.append(host_pid)
                entry["stale_hosts"] = stale[-16:]
                changed = True
            if changed:
                self.agy[sid] = entry
                _atomic_write_json(AGY_SESSIONS, self.agy)
        for a in ACP.procs():
            if getattr(a, "host_pid", None) == host_pid:
                with a.lock:
                    stale_set = getattr(a, "stale_sessions", None)
                    if stale_set is not None:
                        stale_set.add(sid)

    def record_agy_host(self, sid, acp):
        """Record which agyhost process now owns `sid`, invalidating any different previous host."""
        host_pid = getattr(acp, "host_pid", None)
        if not sid or not host_pid:
            return
        prev_pid = None
        with self.lock:
            entry = dict(self.agy.get(sid) or {})
            prev_pid = entry.get("last_host")
            changed = prev_pid != host_pid
            stale = list(entry.get("stale_hosts") or [])
            if prev_pid and prev_pid != host_pid and prev_pid not in stale:
                stale.append(prev_pid)
                stale = stale[-16:]
                changed = True
            if host_pid in stale:
                stale = [p for p in stale if p != host_pid]
                changed = True
            if changed:
                entry["last_host"] = host_pid
                if stale:
                    entry["stale_hosts"] = stale
                else:
                    entry.pop("stale_hosts", None)
                self.agy[sid] = entry
                _atomic_write_json(AGY_SESSIONS, self.agy)
        with acp.lock:
            touched = getattr(acp, "touched_sessions", None)
            if touched is not None:
                touched.add(sid)
            stale_set = getattr(acp, "stale_sessions", None)
            if stale_set is not None:
                stale_set.discard(sid)
        if prev_pid and prev_pid != host_pid:
            for a in ACP.procs():
                if getattr(a, "host_pid", None) == prev_pid:
                    with a.lock:
                        stale_set = getattr(a, "stale_sessions", None)
                        if stale_set is not None:
                            stale_set.add(sid)

    def agy_host_is_stale(self, sid, acp):
        """True if `acp` may hold an older in-memory trajectory for `sid` than what another host wrote to SQLite."""
        if not sid or acp is None:
            return False
        host_pid = getattr(acp, "host_pid", None)
        with acp.lock:
            stale_set = getattr(acp, "stale_sessions", None) or ()
            if sid in stale_set:
                return True
            touched = sid in (getattr(acp, "touched_sessions", None) or ()) or sid in (getattr(acp, "adopted", None) or {})
        with self.lock:
            entry = dict(self.agy.get(sid) or {})
        last_host = entry.get("last_host")
        stale_hosts = entry.get("stale_hosts") or ()
        # Self-consistency guard: if `host_pid` is still recorded as the latest writer (`last_host`),
        # ignore any legacy self-poisoned `stale_hosts` entry (no other host or import wrote since).
        if host_pid and host_pid in stale_hosts and last_host != host_pid:
            return True
        if last_host and host_pid and last_host != host_pid:
            if touched:
                return True
            db_path = os.path.join(DIRS["cli"], "conversations", sid + ".db")
            started = getattr(acp, "started", 0.0) or 0.0
            # Legacy agyhost without `touched` reporting: conservatively check DB mtime on adopt.
            if (getattr(acp, "_adopted", False) and not getattr(acp, "_knows_touched", False)
                    and started and os.path.isfile(db_path)):
                with contextlib.suppress(OSError):
                    if os.path.getmtime(db_path) > started:
                        return True
        return False

    def _acp_busy_others(self, sid, acp):
        """Other Antigravity conversations currently active on `acp` (in turn, queued, asking, loading, or with live bg tasks)."""
        k = AcpPool.key(acp.cwd, acp.account)
        pooled = acp in ACP.procs()
        busy = set()
        with self.lock:
            others = [s for s in self.sessions.values() if s.id != sid and s.source == "cli"]
            for s in others:
                if pooled:
                    if s._host_acp() is not acp:
                        continue
                elif self.acp_key(s.id) != k:
                    continue
                if (self._in_turn(s) or s.working or s.pending or s.question or s.loading
                        or s.background_tasks or s.subagents_live):
                    busy.add(s.id)
        with acp.lock:
            for other_sid in (getattr(acp, "active_prompts", None) or ()):
                if other_sid and other_sid != sid:
                    busy.add(other_sid)
        return busy

    def _acp_other_in_turn(self, sid, acp):
        k = AcpPool.key(acp.cwd, acp.account)
        pooled = acp in ACP.procs()
        with self.lock:
            others = [s for s in self.sessions.values() if s.id != sid and s.source == "cli"]
            busy = [s for s in others if self._in_turn(s)]
        if pooled:
            if any(s._host_acp() is acp for s in busy):
                return True
        elif any(self.acp_key(s.id) == k for s in busy):
            return True
        with acp.lock:
            return any(other_sid and other_sid != sid for other_sid in (getattr(acp, "active_prompts", None) or ()))

    def _ensure_fresh_agy_host(self, s, acp):
        """Before loading an Antigravity conversation into `acp`, ensure the host cannot hold a stale RAM
        cache of `s.id` from before another account/folder host wrote to SQLite. If `acp` is idle, restart
        it in place; if a sibling conversation in the same folder (e.g. ~/workspace) is running a long turn,
        retire `acp` into draining so that turn continues undisturbed and start a fresh primary host."""
        ready_ev = getattr(acp, "ready", None)
        if ready_ev is not None:
            ready_ev.wait(timeout=30)
        if getattr(acp, "draining", False):
            ACP.unpin_session(s.id)
            acp = ACP.get(acp.cwd, account=acp.account)
            ready_ev = getattr(acp, "ready", None)
            if ready_ev is not None:
                ready_ev.wait(timeout=30)
        if not self.agy_host_is_stale(s.id, acp):
            return acp
        deadline = time.monotonic() + ACP.STALE_HOST_WAIT
        while self._acp_other_in_turn(s.id, acp) and time.monotonic() < deadline:
            time.sleep(0.5)
        if self._acp_other_in_turn(s.id, acp):
            k = AcpPool.key(acp.cwd, acp.account)
            keep_sids = self._acp_busy_others(s.id, acp)
            new_acp = ACP.rotate_busy_host(k, acp, keep_sids)
            if new_acp is None:
                # Draining cap reached or unpooled host: fail closed instead of overwriting SQLite.
                raise Busy("Target account process is busy; cannot safely reload this conversation right now")
            wait_until = time.monotonic() + 45
            while time.monotonic() < wait_until:
                if (not getattr(new_acp, "stopped", False)
                        and getattr(new_acp, "ready", None) is not None and new_acp.ready.is_set()):
                    with new_acp.lock:
                        new_acp.adopted.pop(s.id, None)
                    return new_acp
                time.sleep(0.25)
            raise AcpError("Timed out starting new account process; refusing to resume from stale cache")
        old_gen = getattr(acp, "generation", 0)
        old_pid = getattr(acp, "host_pid", None)
        log("restarting stale agy host before loading", s.id, acp.account, acp.cwd, "old_pid", old_pid)
        acp.restart()
        wait_until = time.monotonic() + 45
        while time.monotonic() < wait_until:
            if (getattr(acp, "ready", None) is not None and acp.ready.is_set()
                    and getattr(acp, "generation", 0) > old_gen
                    and (not old_pid or getattr(acp, "host_pid", None) != old_pid)):
                with acp.lock:
                    acp.adopted.pop(s.id, None)
                return acp
            time.sleep(0.25)
        raise AcpError("Timed out restarting target account process; refusing to resume from stale cache")

    def acp_folder(self, sid, cwd=None):
        """The folder whose agy process serves a conversation: a board conversation (including a
        spawned worker with its own worktree cwd) uses its own folder; built-in subagents without
        their own board identity follow their parent conversation's folder."""
        with self.lock:
            s = self.sessions.get(sid) if sid else None
            if s is None:
                return cwd or HOME
            own_cwd = s.cwd or s.meta.get("cwd")
            if own_cwd and sid in self.board:
                folder = own_cwd
            else:
                seen = set()
                while s.id not in seen:
                    seen.add(s.id)
                    parent_id = s.meta.get("parent")
                    parent = self.sessions.get(parent_id) if parent_id and parent_id != s.id else None
                    if parent is None:
                        break
                    s = parent
                    if (s.cwd or s.meta.get("cwd")) and s.id in self.board:
                        break
                folder = s.cwd or s.meta.get("cwd") or cwd or HOME
        return folder if os.path.isdir(_expand_home(folder)) else DEFAULT_WORKSPACE

    def is_claude(self, sid):
        return bool(sid) and sid in self.claude

    def _save_board_sessions(self):
        # swarmd owns this directory. Keep serving its latest values and retry on
        # the next sync, even when the incoming snapshot hasn't changed.
        try:
            _atomic_write_json(BOARD_SESSIONS, {"agents": self.board, "names": self.board_names,
                                                "labels": self.board_labels, "wakes": self.board_wakes,
                                                "wake_titles": self.board_wake_titles,
                                                "notify": self.board_notify,
                                                "explicit": sorted(getattr(self, "board_explicit", ())),
                                                "explicit_origin": sorted(getattr(self, "board_explicit_origin", ())),
                                                "explicit_default": bool(getattr(self, "board_explicit_default", False))})
            self._board_save_pending = False
        except OSError as e:
            if e.errno != errno.ENOSPC:
                raise
            self._board_save_pending = True
            log("board cache save failed", e)

    def mark_board(self, sid, name):
        """A conversation that is a board agent's, `name` on the board."""
        if name and self.board.get(sid) != name:
            with self.lock:
                self.board[sid] = name
                self._save_board_sessions()

    def mark_explicit(self, sid, *, origin=True):
        """Record a newly created session as explicit-messaging immediately (before swarmd `names` arrives).
        When `origin=True`, also records it in `board_explicit_origin` so Turn 1 scratchpad stays hidden
        even if explicit tools only first appear on a later turn."""
        if not sid:
            return
        with self.lock:
            explicit = getattr(self, "board_explicit", None)
            if explicit is None:
                explicit = self.board_explicit = set()
            explicit_origin = getattr(self, "board_explicit_origin", None)
            if explicit_origin is None:
                explicit_origin = self.board_explicit_origin = set()
            changed = False
            if sid not in explicit:
                explicit.add(sid)
                changed = True
            if origin and sid not in explicit_origin:
                explicit_origin.add(sid)
                changed = True
            if changed:
                self._save_board_sessions()

    def board_state(self):
        """Board conversations currently working, plus their titles and models, for link.py (`GET /v1/board`).
        Right after a runner-only restart, wait briefly for the initial scan and adopted hosts so `hello`
        reports turns that are still alive (via `active_prompts` in RAM, never blocking on multi-MB SQLite loads)."""
        if self._pump_started and not self.scanned.is_set():
            self.scanned.wait(2.0)
        hosts = list(ACP.procs()) + list(CLAUDE.by_account.values())
        for a in hosts:
            if getattr(a, "_adopted", False) and not a.stopped and not a.ready.is_set():
                a.ready.wait(2.0)
        board = [(sid, self.sessions.get(sid)) for sid in list(self.board)]
        adopted_active = set()
        for a in hosts:
            if a.alive():
                ap = getattr(a, "active_prompts", None)
                if isinstance(ap, dict):
                    adopted_active.update(ap.keys())
        with self.lock:
            asking = [sid for sid, s in self.sessions.items() if s.question]
            held = [sid for sid, s in board if s and s.recycle_held]
            poses = {}
            for sid, s in self.sessions.items():
                p = s.pose
                if p:
                    poses[sid] = p
            subagents = {}
            for s in self.sessions.values():
                parent_sid = s.subagent_of
                if parent_sid and parent_sid != s.id and (s.busy or s.question):
                    tool = next((i for i in reversed(s.db_items) if i["kind"] == "tool"), None)
                    t = tool["tool"] if tool else {}
                    doing = t.get("doing") or ("%s %s" % (t.get("verb") or t.get("name") or "", t.get("summary") or "")).strip()
                    since = next((i.get("ts") for i in s.db_items if i.get("ts")), None)
                    steps = sum(1 for i in s.db_items if i["kind"] == "tool")
                    subagents.setdefault(parent_sid, []).append({
                        "id": s.id,
                        "title": s.title or "Subagent",
                        "working": bool(s.busy),
                        "pose": s.pose or ("working" if s.busy else "idle"),
                        "updated": float(s.updated or 0.0),
                        "since": since,
                        "steps": steps,
                        "activity": doing or None,
                        "parent_conversation": parent_sid,
                    })
                if isinstance(s, (ClaudeSession, CodexSession)) and s.has_subagents:
                    for live in s.live_subagents():
                        sub_id = live.get("conversation") or live.get("name") or ""
                        if not sub_id:
                            continue
                        subagents.setdefault(s.id, []).append({
                            "id": sub_id,
                            "title": live.get("name") or "Subagent",
                            "working": True,
                            "pose": "working",
                            "updated": float(live.get("since") or s.updated or 0.0),
                            "since": live.get("since"),
                            "steps": live.get("steps"),
                            "activity": live.get("doing") or None,
                            "parent_conversation": s.id,
                        })
        return {
            "working": [sid for sid, s in board if (getattr(s, "busy", False) and not getattr(s, "compacting", False)) or (s is None and sid in adopted_active)],
            "titles": {sid: s.mine.get("title") or s.meta.get("title") for sid, s in board
                       if s and (s.mine.get("title") or s.meta.get("title"))},
            # The model each conversation is on, which link.py keeps swarmd's in step with.
            "models": {sid: s.model for sid, s in board
                       if s and s.source in ("claude", "cli", "codex") and s.model and not s.loading},
            "asking": asking,
            "held": held,
            "poses": poses,
            "subagents": subagents,
        }

    def check_recycle_source(self, old_sid):
        """Atomically verify under STORE.lock whether `old_sid` is idle and free of live background tasks before
        creating a recycled replacement session. Returns None if safe, or `{working, held}` if busy/held."""
        if not old_sid:
            return None
        hosts = list(ACP.procs()) + list(CLAUDE.by_account.values())
        adopted_active = set()
        for a in hosts:
            if a.alive():
                ap = getattr(a, "active_prompts", None)
                if isinstance(ap, dict):
                    adopted_active.update(ap.keys())
        with self.lock:
            s = self.sessions.get(old_sid)
            working = bool(
                (s is not None and (getattr(s, "busy", False) or getattr(s, "working", False)
                                    or getattr(s, "pending", False) or self._in_turn(s)))
                or old_sid in adopted_active
            )
            held = bool(s is not None and s.recycle_held)
            if working or held:
                return {"working": working, "held": held}
        return None

    def whose(self, conversation_id=None, tool_use_id=None, nonce=None):
        """swarmd asks whose call reached the agentix plugin's MCP server: a conversation here, by its id (Antigravity
        or Codex X-Agentix-Session), by nonce (Codex X-Agentix-Nonce on session/new), or by tool_use_id (Claude Code)."""
        codex_nonces = getattr(self, "codex_nonces", None) or {}
        codex_map = getattr(self, "codex", None) or {}
        sid = None
        if nonce:
            sid = codex_nonces.get(str(nonce))
        if not sid and valid_sid(conversation_id):
            sid = conversation_id
        if not sid and tool_use_id:
            sid = claude_session_of(tool_use_id)
        s = self.sessions.get(sid) if sid else None
        agent = self.board.get(sid) or None
        if agent and ("://" in agent or self.board_names.get(agent, sid) != sid):
            # The agent moved on to another conversation (app-bugs#155), or a stale URL entry exists.
            agent = None
        if not s and sid and (tool_use_id or nonce or sid in codex_map):
            if sid in codex_map:
                aid = (codex_map.get(sid) or {}).get("account") or "codex"
                return {"session_id": sid, "engine": aid, "agent": agent}
            aid = (self.claude.get(sid) or {}).get("account") or "claude-code"
            return {"session_id": sid, "engine": aid, "agent": agent}
        if not s:
            return {}
        if s.source == "claude":
            eng = getattr(s, "account", "claude-code")
        elif s.source == "codex":
            eng = getattr(s, "account", "codex")
        else:
            eng = self.agy_account_of(sid)
        return {"session_id": sid, "cwd": board_cwd(s.effective_cwd or s.cwd), "engine": eng,
                "model": s.model or "", "agent": agent}

    def uses_explicit_messaging(self, sid=None):
        """Session-level explicit messaging gate: defaults False until frontend ships and rollout is enabled."""
        if os.environ.get("AGENTIX_EXPLICIT_MESSAGING") == "1":
            return True
        if app_prefs().get("explicit_messaging") is True:
            return True
        if sid is not None:
            if sid in self.board_explicit:
                return True
            if sid in self.board_names.values():
                return False
            return bool(self.board_explicit_default)
        return bool(self.board_explicit_default)

    def board_directory(self, body):
        """Every board agent's conversation, display name, and earliest scheduled wake, from swarmd
        (on hello and when any changes): an @name an agent writes links to that agent wherever it is,
        and an upcoming wake shows beside the resting avatar."""
        agents = body.get("agents") or {}
        names = {n: a["session"] for n, a in agents.items() if isinstance(a, dict) and a.get("session")}
        labels = {n: a["label"] for n, a in agents.items() if isinstance(a, dict) and a.get("label")}
        wakes = {a["session"]: float(a["wake"]) for a in agents.values()
                 if isinstance(a, dict) and a.get("session") and isinstance(a.get("wake"), (int, float))}
        wake_titles = {a["session"]: str(a["wake_title"]).strip() for a in agents.values()
                       if isinstance(a, dict) and a.get("session") and isinstance(a.get("wake_title"), str) and a["wake_title"].strip()}
        notify = {}
        explicit_sids = set()
        explicit_default = bool(body.get("explicit_messaging_default")) if "explicit_messaging_default" in body else self.board_explicit_default
        for name, a in agents.items():
            if isinstance(a, dict):
                if a.get("session"):
                    sid = a["session"]
                    if "notify" in a:
                        notify[sid] = bool(a["notify"])
                    if a.get("explicit_messaging"):
                        explicit_sids.add(sid)
        # Preserve explicit flag on retired sessions (no longer in active `names.values()`) so stitched
        # post-cutover history never leaks plain-text scratchpad while active legacy sessions stay False.
        active_sids = set(names.values())
        merged_explicit = (self.board_explicit - active_sids) | explicit_sids
        merged_explicit_origin = self.board_explicit_origin - (active_sids - explicit_sids)
        if (not self._board_save_pending and not self._look_save_pending
                and names == self.board_names and labels == self.board_labels
                and wakes == self.board_wakes and wake_titles == self.board_wake_titles
                and notify == self.board_notify
                and merged_explicit == self.board_explicit
                and merged_explicit_origin == self.board_explicit_origin
                and explicit_default == self.board_explicit_default):
            return
        changed_wakes = {sid for sid in set(self.board_wakes) | set(wakes) | set(self.board_wake_titles) | set(wake_titles)
                         if self.board_wakes.get(sid) != wakes.get(sid) or self.board_wake_titles.get(sid) != wake_titles.get(sid)}
        changed_explicit = (merged_explicit ^ self.board_explicit) | (merged_explicit_origin ^ self.board_explicit_origin)
        with self.lock:
            self._carry_looks_locked(names)
            self.board_names, self.board_labels, self.board_wakes = names, labels, wakes
            self.board_wake_titles = wake_titles
            self.board_notify = notify
            self.board_explicit = merged_explicit
            self.board_explicit_origin = merged_explicit_origin
            self.board_explicit_default = explicit_default
            self._save_board_sessions()
            list_dirty = False
            for sid in changed_wakes | changed_explicit:
                s = self.sessions.get(sid)
                if s:
                    s.dirty = True
                    list_dirty = True
            if list_dirty:
                self._emit_list_locked()
        if changed_wakes or changed_explicit:
            self.wake()

    def _carry_looks_locked(self, names):
        """An agent's mark belongs to the agent, not to one conversation: when a board agent moves to a new
        conversation (a restart, another engine), the glyph and color picked by hand go with it.
        The automatic parts need nothing, the app draws them from the agent's name."""
        orgs, changed = self.org["sessions"], False
        for name, new in names.items():
            old = self.board_names.get(name)
            if not old or old == new:
                continue
            picks = {k: v for k, v in (orgs.get(old) or {}).items() if k in ("shape", "color") and v}
            mine = orgs.setdefault(new, {})
            for k, v in picks.items():
                if not mine.get(k):
                    mine[k] = v
                    changed = True
                    if self.sessions.get(new):
                        self.sessions[new].dirty = True
        if changed or self._look_save_pending:
            # Only the automatic copy is optional. Explicit edits still require a save.
            try:
                self.save_org()
                self._look_save_pending = False
            except OSError as e:
                if e.errno != errno.ENOSPC:
                    raise
                self._look_save_pending = True
                log("carried look save failed", e)
        if changed:
            self._emit_list_locked()

    def acp_of(self, s):
        """The ACP process that drives a conversation."""
        if s.source == "claude":
            return CLAUDE.get(getattr(s, "account", None))
        if s.source == "codex":
            return CODEX.get(getattr(s, "account", None))
        return ACP.for_session(s.id)

    def rpc(self, s):
        """Where a conversation's calls go: its Claude/Codex account process, or the agy pool (which routes by id)."""
        if s.source == "claude":
            return CLAUDE.get(getattr(s, "account", None))
        if s.source == "codex":
            return CODEX.get(getattr(s, "account", None))
        return ACP

    # A conversation a host has loaded stays in that process: agy keeps every one it ever loaded in memory (the
    # Antigravity host serving one large project held 28 and 3.4 GB after three days) and claude-agent-acp keeps a
    # `claude` process for each (45 of them, 4.8 GB, 2026-12-03). The whole-process reap only stops a host when
    # every conversation in it is idle, which with a dozen agents at work is never. So each conversation idle for
    # RELEASE_IDLE is closed on its own (`session/close`) and picked up again on its next prompt (`session/resume`
    # for Claude, `session/load` for agy), unless something lives in the process meanwhile: a turn, queued
    # messages, a question, background tasks or subagents, an agy schedule or a Claude Code cron.
    RELEASE_IDLE = 15 * 60

    def releasable(self, s, t):
        if s.source not in ("cli", "claude", "codex") or getattr(s, "releasing", False) or s.loading:
            return False
        if self._in_turn(s) or s.working or s.pending or s.question:
            return False
        if t - (s.updated or 0) < self.RELEASE_IDLE or t - (getattr(s, "used", 0) or 0) < self.RELEASE_IDLE:
            return False
        if s.background_tasks or s.subagents_live:
            return False
        return True

    def release_idle(self):
        """Close every conversation idle for RELEASE_IDLE in the host that holds it. Returns how many."""
        t = now()
        closed = 0
        for s in list(self.sessions.values()):
            acp = s._host_acp() if s.source in ("cli", "claude", "codex") else None
            if acp is None or acp.stopped or not acp.ready.is_set():
                continue
            with acp.lock:
                adopted = s.id in acp.adopted
            with self.lock:
                if not (s.loaded or adopted) or not self.releasable(s, t):
                    continue
                s.releasing = True
            try:
                acp.call("session/close", {"sessionId": s.id}, timeout=20)
                with acp.lock:
                    acp.adopted.pop(s.id, None)
                with self.lock:
                    s.loaded = False
                closed += 1
            except (AcpError, OSError) as e:
                log("session/close failed", s.id, e)
            finally:
                s.releasing = False
        if closed:
            log("released", closed, "idle conversations")
            TELEMETRY.record("acp_release", conversations=closed)
        return closed

    def _release_loop(self):
        while not SHUTTING_DOWN.is_set():
            time.sleep(60)
            if SHUTTING_DOWN.is_set():
                return
            try:
                self.release_idle()
            except Exception:
                log("release failed", traceback.format_exc())

    def claude_idle(self, seconds, account=None):
        for s in list(self.sessions.values()):
            if s.source != "claude":
                continue
            if account and getattr(s, "account", "claude-code") != account:
                continue
            if s.working or s.pending or s.question or s.background_tasks or s.subagents_live or now() - (s.updated or 0) < seconds:
                return False
        return True

    def codex_idle(self, seconds, account=None):
        for s in list(self.sessions.values()):
            if s.source != "codex":
                continue
            if account and getattr(s, "account", "codex") != account:
                continue
            if s.working or s.pending or s.question or s.background_tasks or s.subagents_live or now() - (s.updated or 0) < seconds:
                return False
        return True

    def sandbox_busy_dirs(self):
        """The folders of every conversation that is at work, queued, asking, waiting on background tasks or
        subagents, or changed recently: the sandbox's disk reclaim leaves them alone (runner/sandbox.py)."""
        t = now()
        out = []
        with self.lock:
            for s in list(self.sessions.values()):
                try:
                    cwd = s.effective_cwd
                    active = (s.busy or s.working or s.pending or s.question or s.queue or s.background_tasks
                              or s.subagents_live or self._in_turn(s) or t - (s.updated or 0) < sandbox.DEPS_IDLE)
                except Exception:  # noqa: BLE001 - one odd conversation must not hide the others
                    cwd, active = getattr(s, "cwd", None), True
                if cwd and active:
                    out.append(cwd)
        return out

    def folder_idle(self, folder, seconds):
        """No conversation of that agy process (one folder, one account) is at work, has queued messages,
        a question, or live background tasks/subagents, or changed in the last `seconds`."""
        k = AcpPool.key(folder)
        for s in list(self.sessions.values()):
            if s.source != "cli" or self.acp_key(s.id) != k:
                continue
            if s.working or s.pending or s.question or s.background_tasks or s.subagents_live or now() - (s.updated or 0) < seconds:
                return False
        return True

    def _folder_sessions(self, folder):
        k = AcpPool.key(folder)
        return [s for s in list(self.sessions.values())
                if s.source == "cli" and self.acp_key(s.id) == k]

    def folder_quiet(self, folder):
        """Nothing lives in that folder's agy process: no conversation of it at work, queued, asking, waiting on
        background tasks or subagents, being loaded or closed, or prompted in the last minute."""
        t = now()
        for s in self._folder_sessions(folder):
            if self._in_turn(s) or s.working or s.pending or s.question or s.loading or getattr(s, "releasing", False):
                return False
            if t - (getattr(s, "used", 0) or 0) < 60 or s.background_tasks or s.subagents_live:
                return False
        return True

    def on_adopted_prompt_done(self, sid, error=None):
        """An in-flight session/prompt inherited from a previous runner finished in agyhost."""
        with self.lock:
            s = self.sessions.get(sid)
            if s is not None:
                if error and not (s.stopped_at > s.last_send):
                    msg = error.get("message") if isinstance(error, dict) else str(error)
                    if msg and str(msg).strip().lower() != "cancelled":
                        self.live_seq += 1
                        s.pending.append({"id": "live%d" % self.live_seq, "ord": 2100000000 + self.live_seq,
                                          "kind": "error", "text": str(msg), "ts": now(), "live": True,
                                          "base": s.user_steps, "planner_base": s.planner_done})
                s.dirty = True
        self.wake()
        if sid in ACP.pinned:
            ACP.drain()

    def on_acp_exit(self, acp):
        """A folder's agy process went away: its conversations must be loaded again before use."""
        k = AcpPool.key(acp.cwd, acp.account)
        with self.lock:
            if acp.kind == "claude":
                aid = acp.account or "claude-code"
                cur = CLAUDE.by_account.get(aid)
                if cur is not None and cur is not acp:
                    # A newer Claude host already replaced `acp`: only reset sessions still bound to `acp`.
                    mine = {sid for sid, s in self.sessions.items()
                            if s.source == "claude"
                            and getattr(s, "loaded_host", None) is acp}
                else:
                    mine = {sid for sid in self.sessions
                            if self.sessions[sid].source == "claude"
                            and getattr(self.sessions[sid], "account", "claude-code") == aid}
            elif acp.kind == "codex":
                aid = acp.account or "codex"
                cur = CODEX.by_account.get(aid)
                if cur is not None and cur is not acp:
                    mine = {sid for sid, s in self.sessions.items()
                            if s.source == "codex"
                            and getattr(s, "loaded_host", None) is acp}
                else:
                    mine = {sid for sid in self.sessions
                            if self.sessions[sid].source == "codex"
                            and getattr(self.sessions[sid], "account", "codex") == aid}
            elif getattr(acp, "draining", False) is True:
                mine = ACP.unpin_host(acp) | {
                    sid for sid, s in self.sessions.items()
                    if s.source == "cli" and getattr(s, "loaded_host", None) is acp
                }
            else:
                cur = ACP.by_folder.get(k)
                if cur is not None and cur is not acp:
                    # A newer primary host already took `k`: never clobber sessions on `cur`; only
                    # reset sessions still pinned to or explicitly bound to the exited `acp`.
                    mine = ACP.unpin_host(acp) | {
                        sid for sid, s in self.sessions.items()
                        if s.source == "cli" and getattr(s, "loaded_host", None) is acp
                    }
                else:
                    # `acp` is either still the primary (`cur is acp`) or was just removed from
                    # `by_folder` (`cur is None`, e.g. idle reap / stop_if_idle): reset every unpinned
                    # conversation in `k` so none retains a stale `loaded_in` after the host stops.
                    mine = {sid for sid in self.sessions
                            if self.sessions[sid].source == "cli"
                            and self.acp_key(sid) == k
                            and ACP.pinned.get(sid) is None}
        with self.lock:
            for rid, slot in list(self.requests.items()):
                if slot.get("session") in mine:
                    slot["answer"] = None
                    slot["event"].set()
                    self.requests.pop(rid, None)
            for sid in mine:
                s = self.sessions.get(sid)
                if not s:
                    continue
                s.loaded = False
                s.loaded_at = 0.0
                s.replay_until = 0.0
                s.replay_confirmed = False
                s.turn = False
                s.running = False
                s.question = None
                s._bg_cleared_at = max(s._bg_cleared_at, now())
                if isinstance(s, ClaudeSession):
                    s._bg_tasks.clear()
                    for a in s._agents.values():
                        a["live"] = False
                s.dirty = True
            models = self.models
        EVENTS.emit("reset", boot=EVENTS.boot, **({"models": models} if models else {}))

    # agy -----------------------------------------------------------------------------------

    def _wanted_claude_model(self, s):
        """The model a Claude conversation should run on when loaded or resumed."""
        for raw in (getattr(s, "pending_model", None),
                    s.model,
                    (self.claude.get(s.id) or {}).get("model"),
                    s.mine.get("model")):
            if raw and claude_split_model(raw)[0] != "default":
                return raw
        return None

    def _remember_claude_model_locked(self, s, model):
        if s.source != "claude" or not model or claude_split_model(model)[0] == "default":
            return
        entry = self.claude.get(s.id)
        if not isinstance(entry, dict) or entry.get("model") == model:
            return
        self.claude[s.id] = dict(entry, model=model)
        _atomic_write_json(CLAUDE_SESSIONS, self.claude)

    def _remember_claude_model(self, s, model):
        with self.lock:
            self._remember_claude_model_locked(s, model)

    def _wanted_codex_model(self, s):
        for raw in (getattr(s, "pending_model", None),
                    s.model,
                    (self.codex.get(s.id) or {}).get("model"),
                    s.mine.get("model"),
                    self.codex_default):
            if raw:
                return raw
        return codex_engine.CODEX_DEFAULT_MODEL

    def _remember_codex_model_locked(self, s, model):
        if s.source != "codex" or not model:
            return
        entry = self.codex.get(s.id)
        if not isinstance(entry, dict) or entry.get("model") == model:
            return
        self.codex[s.id] = dict(entry, model=model)
        _atomic_write_json(codex_engine.CODEX_SESSIONS, self.codex)

    def _remember_codex_model(self, s, model):
        with self.lock:
            self._remember_codex_model_locked(s, model)

    def ensure_loaded(self, s):
        """Attach the running engine process to a conversation so it can be prompted."""
        if s.source not in ("cli", "claude", "codex"):
            raise ReadOnly()
        if SHUTTING_DOWN.is_set():
            raise AcpDetached("the runner is letting go of agy")
        s.used = now()
        for _ in range(250):  # a session/close in flight: load it again after it
            if not getattr(s, "releasing", False):
                break
            time.sleep(0.1)
        with self.lock:
            if s.loaded:
                return
            mine = not s.loading
            s.loading = True
        if mine:
            loaded_ok = adopted = False
            # Heal a missing ~/worktrees/<agent>/<repo> BEFORE choosing/starting the ACP host so
            # Antigravity, Claude Code and Codex transparently find the exact original worktree path.
            healed_cwd = None
            raw_load_cwd = s.effective_cwd or DEFAULT_WORKSPACE
            if _is_worktree_cwd(raw_load_cwd):
                try:
                    healed_cwd = ensure_session_worktree(raw_load_cwd, agent=self.board.get(s.id))
                except Exception as e:
                    log("worktree heal on load failed", s.id, e)
            acp = self.acp_of(s)
            try:
                if s.source == "cli":
                    acp = self._ensure_fresh_agy_host(s, acp)
                if s.source == "claude":
                    want = self._wanted_claude_model(s)
                elif s.source == "codex":
                    want = self._wanted_codex_model(s)
                else:
                    want = None
                # Loaded by agy before this runner started (it outlives the runner): loading again
                # would replay its history into a conversation that may be at work.
                result = acp.take_adopted(s.id)
                adopted = result is not None
                if not adopted:
                    if s.source == "claude":
                        mcp = account_mcp_servers(getattr(s, "account", None))
                    elif s.source == "codex":
                        mcp = codex_engine.codex_mcp_servers(session_id=s.id)
                    else:
                        mcp = agy_mcp_servers()
                    load_cwd = healed_cwd or raw_load_cwd
                    if not os.path.isdir(load_cwd):
                        os.makedirs(DEFAULT_WORKSPACE, exist_ok=True)
                        load_cwd = DEFAULT_WORKSPACE
                    params = {"sessionId": s.id, "cwd": load_cwd, "mcpServers": mcp}
                    # Claude & Codex: resume picks the conversation up without replaying it (the file has it all).
                    method = "session/resume" if s.source in ("claude", "codex") else "session/load"
                    if s.source == "claude":
                        params["configOptions"] = claude_config_options(want)
                        params["_meta"] = claude_session_meta(model=want or s.effective_model)
                    elif s.source == "codex":
                        params["configOptions"] = codex_engine.codex_config_options(want)
                        codex_wiki = wiki.load_session_resident(Path(codex_engine.HOME), "codex", s.id, state_dir=STATE)
                        sp = codex_engine.codex_system_prompt(resident=codex_wiki)
                        if sp:
                            params["systemPrompt"] = sp
                    else:
                        with self.lock:
                            prev_host = (self.agy.get(s.id) or {}).get("last_host")
                        if prev_host and getattr(acp, "host_pid", None) and prev_host != acp.host_pid:
                            self.mark_agy_host_stale(s.id, prev_host)
                    result = self.rpc(s).call(method, params, timeout=180) or {}
                    if s.source == "codex" and result.get("skippedMcpServers"):
                        log("codex session/resume skippedMcpServers", s.id, result.get("skippedMcpServers"))
                current = self._models(s, result, update_model=(s.source not in ("claude", "codex") or not want))
                if s.source == "cli" and (result.get("models") or {}).get("availableModels"):
                    if getattr(acp, "started_offline", False):
                        acp.started_offline = False
                if s.source == "claude":
                    s.pending_model = None
                    if want:
                        if current != want:
                            self._apply_claude_model(s, want)
                        s.model = want
                        self._remember_claude_model(s, want)
                    elif s.model:
                        self._remember_claude_model(s, s.model)
                elif s.source == "codex":
                    s.pending_model = None
                    if want:
                        if current != want:
                            self._apply_codex_model(s, want)
                        s.model = want
                        self._remember_codex_model(s, want)
                    elif s.model:
                        self._remember_codex_model(s, s.model)
                else:
                    want = s.pending_model or (None if s.model else (s.mine.get("model") or self.default_model))
                    if want and want != s.model:
                        try:
                            self.rpc(s).call("session/set_model", {"sessionId": s.id, "modelId": want}, timeout=60)
                            s.model = want
                            if s.pending_model == want:
                                s.pending_model = None
                            if getattr(acp, "started_offline", False):
                                acp.started_offline = False
                        except AcpDetached:
                            raise
                        except AcpError as e:
                            s.pending_model = want
                            log("set_model failed", s.id, e)
                    elif s.pending_model and s.pending_model == s.model:
                        s.pending_model = None
                loaded_ok = True
                if s.source == "cli":
                    self.record_agy_host(s.id, acp)
            finally:
                with self.lock:
                    if loaded_ok:
                        if s.source == "claude":
                            s.loaded_in = getattr(s, "account", "claude-code")
                        elif s.source == "codex":
                            s.loaded_in = getattr(s, "account", "codex")
                        else:
                            s.loaded_in = AcpPool.key(acp.cwd, acp.account)
                        s.bind_loaded_host(acp)
                        if not adopted:
                            s._bg_cleared_at = max(s._bg_cleared_at, now())
                            if isinstance(s, ClaudeSession):
                                s._bg_tasks.clear()
                                for a in s._agents.values():
                                    a["live"] = False
                        if not adopted and s.source == "cli" and (s.db_items or (s.db_path and os.path.exists(s.db_path))):
                            t_mono = time.monotonic()
                            s.loaded_at = t_mono
                            s.replay_until = max(s.replay_until, t_mono + 0.35)
                            s.replay_confirmed = False
                            s.tail.clear()
                            s.tail_open = False
                    s.loading = False
                    s.dirty = True
        else:
            for _ in range(1800):
                if s.loaded or not s.loading:
                    break
                time.sleep(0.1)
            if not s.loaded:
                if SHUTTING_DOWN.is_set():
                    raise AcpDetached("the runner is letting go of agy")
                raise AcpError("Conversation is not loaded")

    def _models(self, s, result, update_model=True):
        if s.source == "claude" and claude_gateway(claude_account_by_id(getattr(s, "account", None))):
            # Its configOptions name Claude Code's aliases, all resolving to the one gateway model: keep them out of
            # the Claude model list every other conversation shows.
            s.models = gateway_models(claude_account_by_id(s.account))
            listed, current = claude_models(result.get("configOptions"))
            if current and update_model:
                s.model = gateway_model(current)
            s.dirty = True
            return
        if s.source == "claude":
            listed, current = claude_models(result.get("configOptions"))
            if listed:
                s.models = listed
                if listed != self.claude_models or (current and not self.claude_default):
                    self.claude_models = listed
                    self.claude_default = self.claude_default or current
                    try:
                        _atomic_write_json(CLAUDE_MODELS_CACHE, {"models": listed, "model": self.claude_default})
                    except OSError:
                        pass
            if current and update_model:
                s.model = current
            s.dirty = True
            return current
        if s.source == "codex":
            listed, current = codex_engine.codex_models(result.get("configOptions"))
            if listed:
                s.models = listed
                if listed != self.codex_models:
                    self.codex_models = listed
                    try:
                        _atomic_write_json(codex_engine.CODEX_MODELS_CACHE, {"models": listed, "model": self.codex_default})
                    except OSError:
                        pass
            if current and update_model:
                s.model = current
            s.dirty = True
            return current
        models = result.get("models") or {}
        if models.get("availableModels"):
            acp = getattr(s, "loaded_host", None)
            if acp is not None and getattr(acp, "started_offline", False):
                acp.started_offline = False
            s.models = [{"id": m.get("modelId"), "name": m.get("name")} for m in models["availableModels"]]
            if s.models != self.models:
                self.models = s.models
                self.default_model = self.default_model or models.get("currentModelId")
                try:
                    with SETTINGS_LOCK:
                        _atomic_write_json(MODELS_CACHE, {"models": self.models, "model": self.default_model})
                except OSError:
                    pass
            s.dirty = True
        if models.get("currentModelId"):
            s.model = models["currentModelId"]
            s.dirty = True

    def on_notify(self, method, params):
        if method != "session/update":
            return
        update = params.get("update") or {}
        kind = update.get("sessionUpdate")
        emit_sid = None
        emit_snap = None
        with self.lock:
            s = self.sessions.get(params.get("sessionId"))
            if s is None or s.loading or getattr(s, "compacting", False):
                return  # a replay of what the file already holds, or a silent auto-compact
            retry_handled = False
            if s.source == "codex" and kind == "session_info_update":
                next_attempt = getattr(s, "_retry_count", 0) + 1
                msg = _codex_retry_notice(update, attempt=next_attempt)
                if msg:
                    s._retry_count = next_attempt
                    emit_snap = self._set_notice_locked(s.id, msg)
                    emit_sid = s.id
                    s.dirty = True
                    retry_handled = True
            t_mono = time.monotonic()
            # agy starts an async history-replay goroutine right before returning session/load,
            # emitting user_message_chunk / available_commands_update / session_info_update and
            # thousands of historical agent/thought/tool chunks after s.loading is already False.
            # Scope replay suppression strictly to sessions recently loaded via session/load so
            # session/new or mid-turn session_info_update (e.g. auto-title) never drops live tokens.
            if not retry_handled and s.loaded_at and t_mono < s.loaded_at + 10.0:
                if kind == "user_message_chunk":
                    s.replay_confirmed = True
                    s.replay_until = min(s.loaded_at + 10.0, max(s.replay_until, t_mono + 0.35))
                    if s.tail:
                        s.tail.clear()
                        s.tail_open = False
                        s.dirty = True
                    return
                if kind in ("available_commands_update", "session_info_update"):
                    if t_mono < s.loaded_at + 5.0 and (not s.tail or t_mono < s.replay_until):
                        s.replay_until = min(s.loaded_at + 5.0, max(s.replay_until, t_mono + 0.35))
                        if s.tail:
                            s.tail.clear()
                            s.tail_open = False
                            s.dirty = True
                    return
                if s.replay_until and t_mono < s.replay_until:
                    if kind in ("agent_message_chunk", "agent_thought_chunk", "tool_call", "tool_call_update"):
                        # Only slide the deadline forward once a replay marker confirmed an active storm;
                        # an unconfirmed initial grace window must expire promptly so a fast reply is never swallowed.
                        if s.replay_confirmed:
                            s.replay_until = min(s.loaded_at + 5.0, max(s.replay_until, t_mono + 0.2))
                        return
            elif kind in ("user_message_chunk", "available_commands_update", "session_info_update"):
                if not retry_handled:
                    return
            if not retry_handled:
                st = s.stream
                text = text_of(update.get("content")) if kind in ("agent_message_chunk", "agent_thought_chunk") else ""
                if st is not None:
                    t = now()
                    st["updates"] += 1
                    if st["first"] is None:
                        st["first"] = t
                    if kind == "agent_message_chunk" and st["text"] is None:
                        st["text"] = t
                    st["gap"] = max(st["gap"], t - (st["last"] or st["start"]))
                    st["last"] = t
                    _record_stream_update(st, kind, update, t, text=text)
                if kind in ("agent_message_chunk", "agent_thought_chunk"):
                    if text:
                        s._retry_count = 0
                        if self.notices.pop(s.id, None):
                            emit_sid, emit_snap = s.id, {"turn_id": "", "entries": []}
                        s.chunk("agent" if kind == "agent_message_chunk" else "thought", text)
                elif kind in ("tool_call", "tool_call_update"):
                    s._retry_count = 0
                    if self.notices.pop(s.id, None):
                        emit_sid, emit_snap = s.id, {"turn_id": "", "entries": []}
                    if s.tail_open or s.tail:
                        s.dirty = True  # the avatar stops speaking and covered tail from the closed wave can clear
                    s.tail_open = False  # the next text belongs to a new model turn
                    s._wave_step_base = max(s._wave_step_base, max(s.steps, default=-1))
                    if isinstance(s, CodexSession) and s.note_subagent_update(update):
                        s.dirty = True
                elif kind == "current_model_update" and update.get("modelId"):
                    s.model = update["modelId"]
                    s.dirty = True
                elif kind == "config_option_update" and s.source == "claude":
                    # Claude Code switched the model itself (a refused turn retried on the fallback model): the
                    # conversation is on it now, and link.py tells swarmd so a board post does not switch it back.
                    model = claude_model_after(s.model, update.get("configOptions"))
                    if model and model != s.model:
                        s.model = model
                        s.dirty = True
                        self._remember_claude_model_locked(s, model)
                elif kind == "config_option_update" and s.source == "codex":
                    model = codex_engine.codex_model_after(s.model, update.get("configOptions"))
                    if model and model != s.model:
                        s.model = model
                        s.dirty = True
                        self._remember_codex_model_locked(s, model)
        if emit_sid:
            EVENTS.emit("live_summary", session=emit_sid, live_summary=emit_snap)

    def on_request(self, method, params):
        if method == "elicitation/create":
            return self.elicit(params)
        if method != "session/request_permission":
            raise Exception("unsupported: " + method)
        options = params.get("options") or []
        allow = [o for o in options if (o.get("kind") or "").startswith("allow")]
        if allow:
            pick = next((o for o in allow if o.get("kind") == "allow_always"), allow[0])
            return {"outcome": {"outcome": "selected", "optionId": pick["optionId"]}}
        call = params.get("toolCall") or {}
        title = call.get("title") or text_of(call.get("content") or []) or "Response needed"
        options = [{"id": o.get("optionId"), "name": o.get("name")} for o in options]
        answer = self.ask(params.get("sessionId"), {"title": title, "options": options})
        if not answer or not answer.get("option"):
            return {"outcome": {"outcome": "cancelled"}}
        return {"outcome": {"outcome": "selected", "optionId": answer["option"]}}

    def elicit(self, params):
        """agy's ask_question (and MCP elicitations): a form the user fills in the app."""
        questions = form_questions(params.get("requestedSchema") or {})
        title = params.get("message") or ""
        if len(questions) == 1 and title and (questions[0]["key"].startswith("question_") or questions[0]["title"] == questions[0]["key"]):
            # Claude: a single question travels in the message (AskUserQuestion, and the offer to retry a refused
            # turn on another model, whose one field is a bare `choice`)
            questions[0]["title"] = title
        elif len(questions) == 1 and questions[0]["title"]:
            title = questions[0]["title"]
        answer = self.ask(params.get("sessionId"), {"title": title or "Response needed", "options": [],
                                                    "questions": questions, "tool_call": params.get("toolCallId")})
        if answer is None:
            return {"action": "cancel"}
        if answer.get("decline"):
            return {"action": "decline"}
        keys = {q["key"] for q in questions} | {q["other"] for q in questions if q.get("other")}
        content = {k: v for k, v in (answer.get("answers") or {}).items() if k in keys and v not in ("", [], None)}
        return {"action": "accept", "content": content}

    def ask(self, sid, question):
        """Show a question on the conversation and block until the app answers it.

        Returns the answer body, or None when the turn was stopped or agy restarted."""
        rid = uuid.uuid4().hex[:12]
        question["id"] = rid
        slot = {"event": threading.Event(), "answer": None, "session": sid}
        dispatch = None
        with self.lock:
            self.requests[rid] = slot
            s = self.get(sid, "cli")
            s.question = question
            s.dirty = True
            dispatch = self._prepare_question_notify_locked(s, question, rid)
        if dispatch:
            self._dispatch_apns([dispatch])
        TELEMETRY.record("question", session=sid, questions=len(question.get("questions") or []) or 1)
        self.wake()
        slot["event"].wait()
        with self.lock:
            self.requests.pop(rid, None)
            if s.question is question:
                s.question = None
            s.dirty = True
        self.wake()
        return slot["answer"]

    def answer(self, rid, body):
        with self.lock:
            slot = self.requests.get(rid)
        if not slot:
            raise KeyError(rid)
        device_id = body.get("device_id") if isinstance(body, dict) else None
        if isinstance(body, dict) and "option" in body and "answers" not in body and not body.get("decline"):
            body = {"option": body.get("option")}
        slot["answer"] = body if isinstance(body, dict) else {"decline": True}
        slot["event"].set()
        sid = slot.get("session")
        if sid:
            with self.lock:
                target = self.sessions.get(sid)
            if target is not None:
                self.mark_read(target, device_id=device_id, send_clear=True)

    def drop_question(self, s, answer=None):
        """Settle the question a conversation is waiting on: answer it, or (None) cancel it."""
        with self.lock:
            q = s.question
            slot = self.requests.pop(q["id"], None) if q else None
            if not slot:
                return False
            if s.question is q:
                s.question = None
            s.dirty = True
            slot["answer"] = answer
        slot["event"].set()
        self.wake()
        return True

    # sending -------------------------------------------------------------------------------

    def on_board(self, s, engine):
        """A conversation started in the app is a peer agent on the board, so it can start and reach other agents.
        swarmd is told as soon as it exists, before its first message, so the agentix plugin's hook finds the agent."""
        made = ask_swarmd({"session_id": s.id, "cwd": board_cwd(s.effective_cwd or s.cwd), "engine": engine, "model": s.model or ""})
        if made and made.get("name"):
            self.mark_board(s.id, made["name"])

    def _record_initial_title_locked(self, sid, title):
        clean_title = title.strip() if isinstance(title, str) and title.strip() else None
        if clean_title:
            mine = self.org["sessions"].setdefault(sid, {})
            if not mine.get("title"):
                mine["title"] = clean_title
                self.save_org()

    def new_claude_session(self, text, cwd, model=None, attachments=None, agent=None, by=None, engine=None,
                           title=None, device=None, message_id=None):
        """A new Claude Code conversation on the chosen account (defaults to claude-code)."""
        cwd = os.path.realpath(cwd or HOME)
        hit = claude_account_find(engine)
        if hit is None:
            raise AcpError("Claude Code account %s is not configured on this machine" % engine)
        aid = hit["id"]
        want = model or (self.claude_default if self.claude_default and claude_split_model(self.claude_default)[0] != "default" else None)
        if claude_gateway(hit):
            want = gateway_model(want)
        acp = CLAUDE.get(aid)
        result = acp.call("session/new", {"cwd": cwd, "mcpServers": account_mcp_servers(aid),
                                          "configOptions": claude_config_options(want),
                                          "_meta": claude_session_meta(model=want)},
                          timeout=120) or {}
        sid = result["sessionId"]
        self.mark_board(sid, agent)
        if getattr(self, "board_explicit_default", False):
            self.mark_explicit(sid)
        t = now()
        with self.lock:
            entry = {"cwd": cwd, "created": t}
            if aid != "claude-code":
                entry["account"] = aid
            if want and claude_split_model(want)[0] != "default":
                entry["model"] = want
            self.claude[sid] = entry
            _atomic_write_json(CLAUDE_SESSIONS, self.claude)
            s = self.sessions[sid] = ClaudeSession(sid, cwd, account=aid, model=want)
            s.loaded = True
            s.bind_loaded_host(acp)
            s.updated = t
            self._record_initial_title_locked(sid, title)
            self._mark_user_activity_locked(s, ts=t)
        current = self._models(s, result, update_model=not want)
        if want and current != want:
            try:
                self.set_model(s, want)
            except AcpError as e:
                log("claude set_model failed", e)
        elif s.model:
            self._remember_claude_model(s, s.model)
        if not agent:
            self.on_board(s, aid)
        if text or attachments:
            kw = {"by": by}
            if device:
                kw["device"] = device
            if message_id:
                kw["message_id"] = message_id
            self.send(s, text, attachments, **kw)
        return s

    def new_codex_session(self, text, cwd, model=None, attachments=None, agent=None, by=None, engine=None,
                          title=None, device=None, message_id=None):
        """A new Codex (ChatGPT subscription) conversation on the chosen account."""
        cwd = os.path.realpath(cwd or HOME)
        hit = codex_engine.codex_account_find(engine)
        if hit is None:
            raise AcpError("Codex account %s is not configured on this machine" % engine)
        aid = hit["id"]
        want = model or self.codex_default or codex_engine.CODEX_DEFAULT_MODEL
        nonce = uuid.uuid4().hex
        acp = CODEX.get(aid)
        params = {
            "cwd": cwd,
            "mcpServers": codex_engine.codex_mcp_servers(nonce=nonce),
            "configOptions": codex_engine.codex_config_options(want),
        }
        codex_home = Path(codex_engine.HOME)
        codex_wiki = wiki.resident_files(codex_home, "codex") if (codex_home / "personal-wiki/.git").is_dir() else None
        sp = codex_engine.codex_system_prompt(resident=codex_wiki if codex_wiki is not None else {})
        if sp:
            params["systemPrompt"] = sp
        result = acp.call("session/new", params, timeout=120) or {}
        if result.get("skippedMcpServers"):
            log("codex session/new skippedMcpServers", result.get("sessionId"), result.get("skippedMcpServers"))
        sid = result["sessionId"]
        if codex_wiki is not None:
            try:
                wiki.pin_session_resident(STATE, sid, "codex", codex_wiki)
            except OSError as e:
                log("wiki snapshot pin failed", sid, e)
        with self.lock:
            self.codex_nonces[nonce] = sid
        self.mark_board(sid, agent)
        if getattr(self, "board_explicit_default", False):
            self.mark_explicit(sid)
        t = now()
        with self.lock:
            entry = {"cwd": cwd, "created": t, "nonce": nonce}
            if aid != "codex":
                entry["account"] = aid
            if want:
                entry["model"] = want
            self.codex[sid] = entry
            _atomic_write_json(codex_engine.CODEX_SESSIONS, self.codex)
            s = self.sessions[sid] = CodexSession(sid, cwd, account=aid, model=want)
            s.loaded = True
            s.bind_loaded_host(acp)
            s.updated = t
            self._record_initial_title_locked(sid, title)
            self._mark_user_activity_locked(s, ts=t)
        current = self._models(s, result, update_model=not want)
        if want and current != want:
            try:
                self._apply_codex_model(s, want)
                s.model = want
                self._remember_codex_model(s, want)
            except AcpError as e:
                log("codex set_model failed", e)
        elif s.model:
            self._remember_codex_model(s, s.model)
        if not agent:
            self.on_board(s, aid)
        if text or attachments:
            kw = {"by": by}
            if device:
                kw["device"] = device
            if message_id:
                kw["message_id"] = message_id
            self.send(s, text, attachments, **kw)
        return s

    def new_session(self, text, cwd, model=None, attachments=None, engine=None, agent=None, by=None,
                    title=None, repo=None, device=None, message_id=None):
        """`agent` names the board agent swarmd started this conversation for; without it the conversation becomes a
        peer agent of its own."""
        cwd = _expand_home(cwd or HOME)  # the app names a folder on another machine as ~/path
        if repo or _is_worktree_cwd(cwd):
            cwd = ensure_session_worktree(cwd, agent=agent, repo=repo)
        if os.path.normpath(cwd) == os.path.normpath(DEFAULT_WORKSPACE):
            os.makedirs(cwd, exist_ok=True)
        # A folder that is not there: agy cannot start in it, and its pool tried again every 3 seconds
        # until the runner restarted (2026-12-02, a test chat in /nonexistent).
        if not os.path.isdir(cwd):
            raise ValueError("Directory does not exist: %s" % cwd)
        if engine and (engine == "claude" or engine.startswith("claude-")):
            return self.new_claude_session(text, cwd, model, attachments, agent, by, engine=engine,
                                           title=title, device=device, message_id=message_id)
        if engine and (engine == "codex" or engine.startswith("codex-")):
            return self.new_codex_session(text, cwd, model, attachments, agent, by, engine=engine,
                                          title=title, device=device, message_id=message_id)
        hit = agyaccount.find(engine)
        if hit is None:
            raise AcpError("Antigravity account %s is not configured on this machine" % engine)
        aid = hit["id"]
        last = None
        for attempt in range(5):
            try:
                result = ACP.call("session/new", {"cwd": cwd, "mcpServers": agy_mcp_servers()}, timeout=120, account=aid) or {}
                break
            except AcpError as e:
                last = e
                time.sleep(3)
        else:
            raise last
        sid = result["sessionId"]
        # Before the Session exists: `loaded` and every pool lookup ask which account serves it.
        self.set_agy_account(sid, aid)
        acp = ACP.get(cwd, account=aid)
        self.record_agy_host(sid, acp)
        self.mark_board(sid, agent)
        if getattr(self, "board_explicit_default", False):
            self.mark_explicit(sid)
        t = now()
        with self.lock:
            s = self.sessions[sid] = Session(sid, "cli")
            s.cwd = cwd
            s.loaded = True
            s.bind_loaded_host(acp)
            s.updated = t
            self._record_initial_title_locked(sid, title)
            self._mark_user_activity_locked(s, ts=t)
        self._models(s, result)
        available = bool((result.get("models") or {}).get("availableModels"))
        host_offline = bool(getattr(acp, "started_offline", False))
        # agy starts every conversation on its own last-used model; the runner's Default Model wins.
        explicit_model = model
        model = model or self.default_model
        set_model_err = None
        if model and model != s.model:
            try:
                self.set_model(s, model)
            except AcpError as e:
                set_model_err = e
                log("set_model failed", s.id, e)
                known_ids = {m.get("id") for m in (s.models or []) if isinstance(m, dict)}
                if (not available) or host_offline or (not s.model) or (model in known_ids):
                    s.pending_model = model
                elif explicit_model:
                    # Online host with populated availableModels rejected an explicit unknown or cross-engine
                    # model (e.g. a Codex/Claude model accidentally routed to Antigravity): clean up and fail
                    # fast instead of silently running the wrong model (app-bugs#378).
                    with self.lock:
                        self.sessions.pop(sid, None)
                        if sid in self.board or sid in getattr(self, "board_explicit", ()):
                            self.board.pop(sid, None)
                            if hasattr(self, "board_explicit"):
                                self.board_explicit.discard(sid)
                            if hasattr(self, "board_explicit_origin"):
                                self.board_explicit_origin.discard(sid)
                            self._save_board_sessions()
                        if sid in self.agy:
                            self.agy.pop(sid, None)
                            _atomic_write_json(AGY_SESSIONS, self.agy)
                        self.org.get("sessions", {}).pop(sid, None)
                    if acp is not None and callable(getattr(acp, "call", None)):
                        with contextlib.suppress(Exception):
                            acp.call("session/close", {"sessionId": sid}, timeout=10)
                    raise ValueError("Antigravity does not support model %s (%s)" % (explicit_model, e)) from e
        no_usable_model = (not s.model) and (
            set_model_err is not None or (host_offline and not available)
        )
        if no_usable_model:
            if acp is not None and hasattr(acp, "started_offline"):
                acp.started_offline = True
            with self.lock:
                self.sessions.pop(sid, None)
                if sid in self.board or sid in getattr(self, "board_explicit", ()):
                    self.board.pop(sid, None)
                    if hasattr(self, "board_explicit"):
                        self.board_explicit.discard(sid)
                    if hasattr(self, "board_explicit_origin"):
                        self.board_explicit_origin.discard(sid)
                    self._save_board_sessions()
                if sid in self.agy:
                    self.agy.pop(sid, None)
                    _atomic_write_json(AGY_SESSIONS, self.agy)
                self.org.get("sessions", {}).pop(sid, None)
                other_using_acp = any(
                    other.loaded_host is acp
                    for other in self.sessions.values()
                    if getattr(other, "source", None) == "cli"
                )
            if acp is not None and not other_using_acp and not getattr(acp, "active_prompts", None):
                restart_fn = getattr(acp, "restart", None)
                if callable(restart_fn):
                    log("restarting offline agy host after model-less session/new", cwd)
                    restart_fn()
            elif acp is not None:
                call_fn = getattr(acp, "call", None)
                if callable(call_fn):
                    with contextlib.suppress(Exception):
                        call_fn("session/close", {"sessionId": sid}, timeout=10)
            detail = str(set_model_err) if set_model_err else "availableModels empty"
            TELEMETRY.record("agy_new_session_offline", session=sid, error=detail[:200])
            raise Busy("Antigravity host is offline and cannot fetch available models (%s); try again later" % detail)
        if not agent:
            self.on_board(s, aid)
        if text or attachments:
            kw = {"by": by}
            if device:
                kw["device"] = device
            if message_id:
                kw["message_id"] = message_id
            self.send(s, text, attachments, **kw)
        return s

    def send(self, s, text, attachments=None, invert=False, shown=None, by=None, device=None, message_id=None):
        """`by` names who sent it when that is not the user: "board" or "runner" (see remember_author)."""
        if s.source not in ("cli", "claude", "codex"):
            raise ReadOnly()
        if getattr(s, "compacting", False) and by in ("board", "runner"):
            raise Busy("Conversation is auto-compacting context in the background; try again shortly")
        remember_author(s.id, text, by)
        q = s.question
        if q and text and not attachments:
            # A message while the agent waits on a question answers it in words when the form
            # accepts free text (or the text matches a fixed choice). A pure-enum form like
            # Claude Code's refusal-fallback prompt must not swallow unrelated chat text: decline
            # it and let the message proceed into the next turn.
            answers = _question_text_answer(q, text)
            if answers is not None:
                if self.drop_question(s, {"answers": answers}):
                    TELEMETRY.record("send", session=s.id, answered=True, chars=len(text))
                    with self.lock:
                        self._mark_user_activity_locked(s)
                    return None
            else:
                self.drop_question(s, {"decline": True})
        elif q:
            self.drop_question(s, {"decline": True})
        if attachments is not None and not isinstance(attachments, list):
            raise ValueError("attachments must be a list")
        decoded = []
        for i, a in enumerate(attachments or []):
            if not isinstance(a, dict):
                raise ValueError("invalid attachment")
            name = clean_filename(a.get("name") or "file", "file")
            raw_b64 = a.get("data")
            if raw_b64 is None:
                raw_b64 = ""
            if not isinstance(raw_b64, str):
                raise ValueError("attachment data must be a base64 string")
            b64_clean = "".join(raw_b64.split())
            try:
                data = base64.b64decode(b64_clean, validate=True)
            except (binascii.Error, ValueError):
                raise ValueError("invalid base64 attachment data")
            mime = (a.get("mime") or "").strip() or sniff_mime(data)
            decoded.append((i, name, b64_clean, data, mime))
        blocks, names, saved_images, written_paths = [], [], [], []
        try:
            for i, name, b64_clean, data, mime in decoded:
                folder = os.path.join(UPLOADS, s.id)
                os.makedirs(folder, exist_ok=True)
                stored = "%d-%d-%s-%s" % (int(now()), i, uuid.uuid4().hex[:6], name)
                path = os.path.join(folder, stored)
                with open(path, "wb") as f:
                    f.write(data)
                written_paths.append(path)
                names.append(name)
                is_image = mime.lower().startswith("image/")
                if is_image:
                    url = "/v1/sessions/%s/uploads/%s" % (quote(s.id, safe=""), quote(stored, safe=""))
                    saved_images.append({"name": name, "mime": mime, "url": url, "thumbUrl": url, **image_meta(data)})
                if is_image and (s.source in ("claude", "codex") or ACP.caps.get("image")):
                    blocks.append({"type": "image", "mimeType": mime, "data": b64_clean})
                else:
                    blocks.append({"type": "text", "text": "Attachment %s saved to %s" % (name, path)})
        except Exception:
            for p in written_paths:
                try:
                    os.unlink(p)
                except OSError:
                    pass
            raise
        # The user's own messages carry the time/device they sent them; board posts carry theirs already,
        # and a slash command must stay whole so the engine still reads it as one. The <agentix-reminder>
        # block is appended only when explicit messaging is active for this session (never injected into
        # pre-cutover sessions or before frontend rollout).
        stamped = text
        if by is None and not text.lstrip().startswith("/"):
            stamp = sent_at_block(now(), device=device or "", message_id=message_id or "")
            if self.uses_explicit_messaging(s.id):
                tail_meta = "%s\n%s" % (stamp, messaging.USER_MESSAGE_REMINDER)
            else:
                tail_meta = stamp
            stamped = "%s\n\n%s" % (text, tail_meta) if text else tail_meta
        prompt = ([{"type": "text", "text": stamped}] if stamped else []) + blocks
        # invert (⌘⏎ in the app): queue when the setting steers, steer when it queues.
        steer = steering() != bool(invert)
        # agy steers by itself when a prompt arrives during a turn and its own setting says
        # send-immediately: the turn goes on with the new message and nothing is stopped.
        # Claude Code and Codex steer natively via `_session/steering`, injecting mid-turn without
        # cancelling running tools or subagents (Claude Code moves a running foreground command to
        # the background). Only a one-off steer against agy's queue setting still cancels first.
        native_steer = steer and s.source in ("claude", "codex")
        native = (steer and s.source == "cli" and agy_steers()) or native_steer
        with self.lock:
            was_busy = s.busy
            was_answered = s.answered
            was_waiting_schedule = bool(s.turn and s.waiting and now() - s.updated >= ANSWERED_AFTER)
            ours, loaded = s.turn, s.loaded
            # An agy turn with a schedule or background task keeps session/prompt open after the agent
            # has finished answering (s.answered) or parked on a quiet schedule. Treat it as idle and
            # send straight away instead of queueing behind a prompt that will not return on its own.
            idle_open = (s.source == "cli" and ours and not s.queue
                         and (was_answered or was_waiting_schedule))
            # Claude Code keeps session/prompt open after its reply while background subagents, background
            # commands or a Stop hook run, and a cancel there kills every background task (2026-12-03: three
            # subagents killed twice, once by the user's next message and once by a board post). Once its last step
            # is a finished reply it takes a new prompt as it is (claude-agent-acp queues prompts and runs this
            # one at once), so only a reply still streaming or a tool call in flight is steered with a cancel.
            claude_answered = (s.source in ("claude", "codex") and ours and not s.queue and not s.streaming
                               and bool(s.last_step) and ((s.last_step[0] == 15 and s.last_step[1] in DONE)
                                                          or s._last_step_is_terminal_messaging()))
            idle_open = idle_open or claude_answered
            active_turn = ours and not idle_open
            busy = was_busy if s.source == "cli" else ((s.working or s.turn) and not claude_answered)
            should_queue = active_turn and not native
            show_queued = should_queue and not steer
            self.live_seq += 1
            live_id = "live%d" % self.live_seq
            # Below the streaming tail (2000000000+): the message stays the newest bubble until agy
            # takes it in, which is also where its saved copy lands.
            live_mid = messaging.normalize_post_ref(message_id) if by is None else ""
            item = {"id": live_id, "ord": 2050000000 + self.live_seq, "kind": "user",
                    "text": strip_hidden_blocks(text) if shown is None else shown,
                    "ts": now(), "live": True, "base": s.user_steps, "steer": steer,
                    **({"by": by} if by else {}),
                    **({"message_id": live_mid} if live_mid else {})}
            # agy takes a message sent into its running turn only at its next step, which can be
            # minutes away while the model writes a long tool call: the app shows it waiting behind
            # that step instead of as stuck on its way (app-bugs#198).
            if native and active_turn and busy:
                item["behind"] = True
                item["turn_start"] = False
                if s.source == "claude":
                    # Each injected prompt becomes its own user step (either its own
                    # record or split from a merged `mergedSendUuids` record). One
                    # arriving must not retire the next one's placeholder too.
                    for p in s.pending:
                        if p["kind"] == "user" and p not in s.queue:
                            item["base"] = max(item["base"], p["base"] + 1)
            if names:
                item["attachments"] = names
            if saved_images:
                item["media"] = [dict(m, id="%s-%d" % (live_id, idx)) for idx, m in enumerate(saved_images)]
            s.sent[item["id"]] = prompt
            if not show_queued:
                s.last_send = item["ts"]
                s.pending = [p for p in s.pending if p.get("kind") != "error"]
            s.pending.append(item)
            t = now()
            if not show_queued:
                s.updated = t
            self._mark_user_activity_locked(s, ts=t)
            s.dirty = True
            public = {k: v for k, v in item.items() if k not in ("base", "steer")}
            if should_queue:
                # Only mark as `queued` (shown in the Queued tray) when the user actually asked to
                # queue (!steer). A steered send on Claude Code (or one-off steer against a queue
                # setting) cancels the running turn right away and holds in s.queue only for the
                # cancel round-trip: keep it as a blue bubble throughout.
                if show_queued:
                    item["queued"] = True
                    public["queued"] = True
                s.queue.append(item)
            else:
                s.turn = True
        self.wake()
        TELEMETRY.record("send", session=s.id, busy=busy, steer=steer, native=native,
                         queued=bool(show_queued),
                         chars=len(text if shown is None else shown), attachments=len(attachments or []))
        cancel_later = False
        if steer and busy and not native:
            # Steer: stop what the agent is doing so it reads this now. Only notify inline when
            # agy is already ready and loaded so HTTP 202 never blocks on ACP startup/load.
            TELEMETRY.record("cancel", session=s.id, reason="steer")
            ready_now = (CLAUDE.ready_for(getattr(s, "account", None)) if s.source == "claude"
                         else CODEX.ready_for(getattr(s, "account", None)) if s.source == "codex"
                         else ACP.ready.is_set())
            if loaded and ready_now:
                try:
                    self.rpc(s).notify("session/cancel", {"sessionId": s.id})
                except AcpError as e:
                    log("cancel failed", s.id, e)
            elif not active_turn:
                cancel_later = True
        if not should_queue:
            if native_steer and active_turn and busy:
                threading.Thread(
                    target=self._native_steer,
                    args=(s, item),
                    daemon=True,
                ).start()
            else:
                threading.Thread(
                    target=self._prompt,
                    args=(s, [item], 1.0 if steer and busy and not native else 0, cancel_later),
                    daemon=True,
                ).start()
        return public

    def _native_steer(self, s, item):
        """Inject a mid-turn message into a running Claude Code or Codex turn via the adapter's native
        `_session/steering`, falling back cleanly to normal `_prompt` or queue if the turn already ended or
        refused steering."""
        with self.lock:
            prompt = s.sent.get(item["id"])
            loaded = s.loaded
        if not prompt:
            return
        pool = CLAUDE if s.source == "claude" else CODEX
        if loaded and pool.ready_for(getattr(s, "account", None)):
            try:
                res = self.rpc(s).call(
                    "_session/steering",
                    {
                        "sessionId": s.id,
                        "prompt": prompt,
                        "_meta": {"steering": {"idleBehavior": "promptRequired"}},
                    },
                    timeout=30,
                ) or {}
                if res.get("outcome") == "injected":
                    with self.lock:
                        s.sent.pop(item["id"], None)
                        item.pop("behind", None)
                        # Injected is not taken: the engine reads it only after the model call in flight,
                        # which can run for minutes. The app keeps showing it waiting behind that step
                        # until its transcript record replaces it (app-bugs#495).
                        item["held"] = True
                        if s.source == "claude":
                            # The next ACP chunk can outrun the JSONL writer.
                            # Interleave accepted input with chunks by live sequence.
                            item["ord"] = LIVE_STREAM_ORD + int(item["id"][4:])
                        s.dirty = True
                    TELEMETRY.record("steer", session=s.id, source=s.source, outcome="injected")
                    self.wake()
                    return
                log(s.source, "_session/steering returned", res.get("outcome"), res.get("reason"), "for", s.id)
                TELEMETRY.record("steer", session=s.id, source=s.source, outcome=str(res.get("outcome") or "fallback"))
            except AcpDetached:
                return
            except Exception as e:
                log(s.source, "_session/steering failed, falling back:", s.id, e)
                TELEMETRY.record("steer", session=s.id, source=s.source, outcome="error")
        # Fallback: if the original turn is still in flight, queue behind it so nothing is cancelled or lost;
        # otherwise the turn ended in the race window, so start a fresh `_prompt` right away.
        start_now = False
        with self.lock:
            item.pop("behind", None)
            item["turn_start"] = True
            if s.inflight > 0:
                item["held"] = True
                s.queue.append(item)
            else:
                s.turn = True
                start_now = True
            s.dirty = True
        self.wake()
        if start_now:
            self._prompt(s, [item])

    def _prompt(self, s, items, delay=0, cancel_first=False):
        if delay and not cancel_first:
            time.sleep(delay)
        detached = False  # the runner let go of the engine mid-call: the turn runs on, and this runner says nothing
        last_error, last_stop = None, None
        healed_400 = False
        healed_codex_401 = False
        try:
            while items:
                while getattr(s, "compacting", False):
                    time.sleep(0.25)
                if not s.loaded:
                    # The app shows this wait as its own line: starting agy for the folder (no process
                    # ready yet) or loading the conversation into the running one.
                    kind = "load" if self.acp_of(s).ready.is_set() else "agy"
                    t_start = now()
                    with self.lock:
                        for it in items:
                            it["starting"] = kind
                        s.dirty = True
                    self.wake()
                    try:
                        self.ensure_loaded(s)
                        with self.lock:
                            secs = round(now() - t_start, 3)
                            s.last_start = {"at": t_start, "secs": secs, "kind": kind}
                            for it in items:
                                it.pop("starting", None)
                                it["startSecs"], it["startKind"] = secs, kind
                            s.dirty = True
                        TELEMETRY.record("load", session=s.id, start=kind, ms=round((now() - t_start) * 1000))
                    except AcpDetached:
                        detached = True
                        return
                    except Exception as e:
                        error = str(e) or "Failed to load conversation"
                        with self.lock:
                            all_items = list(items) + list(s.queue)
                            s.queue.clear()
                            s.pending_deliveries.clear()
                            for it in all_items:
                                it.pop("queued", None)
                                s.sent.pop(it["id"], None)
                            self.live_seq += 1
                            s.pending.append({"id": "live%d" % self.live_seq, "ord": 2100000000 + self.live_seq,
                                              "kind": "error", "text": error, "ts": now(), "live": True,
                                              "base": s.user_steps, "planner_base": s.planner_done})  # nothing was sent: gone with the next message
                            if not s.inflight:
                                if s.turn:
                                    s._turn_dropped_at = time.monotonic()
                                s.turn = False
                                s.tail_open = False
                            s.dirty = True
                            s.flush()
                        items = []
                        return
                if cancel_first:
                    cancel_first = False
                    TELEMETRY.record("cancel", session=s.id, reason="steer")
                    try:
                        self.rpc(s).notify("session/cancel", {"sessionId": s.id})
                    except AcpDetached:
                        detached = True
                        return
                    except Exception as e:
                        log("cancel failed", s.id, e)
                    if delay:
                        time.sleep(delay)
                with self.lock:
                    # Stop pressed while agy was still starting or loading the conversation: the cancel
                    # reached agy before the prompt did, so the message must not go out after it.
                    stopped = [it for it in items if it.get("ts", 0) <= s.stopped_at]
                    for it in stopped:
                        s.sent.pop(it["id"], None)
                        s.pending = [p for p in s.pending if p is not it]
                    items = [it for it in items if it not in stopped]
                    prompt = []
                    if items:
                        s.pending = [p for p in s.pending if p.get("kind") != "error"]
                    # This prompt's message lands in the file as user step base + 1: an error of it shows
                    # until the conversation moves past that, not past the next one.
                    base = s.user_steps
                    pre_step_max = max(s.steps, default=-1)
                    s._wave_step_base = pre_step_max
                    for item in items:
                        item.pop("queued", None)
                        item["base"] = s.user_steps
                        item["ts"] = now()
                        s.last_send = item["ts"]
                        prompt += s.sent.pop(item["id"], [])
                    s.tail_open = False
                    s.dirty = True
                items = []
                error = None
                stop = None
                st = {}
                t0 = now()
                is_compact_cmd = any(
                    isinstance(b, dict) and b.get("type") == "text"
                    and str(b.get("text") or "").lstrip().startswith("/compact")
                    for b in prompt
                )
                if prompt:
                    with self.lock:
                        s.inflight += 1
                        if s.stream is None or s.inflight == 1:
                            s.stream = _new_stream_state(t0)
                    overlapping = 0
                    try:
                        # No deadline: a coordinator's turn stays open for as long as its swarm runs (hours,
                        # past any limit), and a steer is answered only when the whole turn ends. agy
                        # answers a cancel, and its exit fails every call still waiting.
                        try:
                            self._ensure_agy_model_before_prompt(s)
                            result = self.rpc(s).call("session/prompt", {"sessionId": s.id, "prompt": prompt}, timeout=None) or {}
                        except AcpError as e:
                            # The process does not hold the conversation although we took it as loaded
                            # (Claude Code returns "Resource not found", Antigravity returns "Session not found"):
                            # only self-heal before any turn output has streamed; reload via ensure_loaded
                            # (including stale-host checks) and send once more. If the DB is truly missing,
                            # session/load itself fails and surfaces the real error.
                            msg = str(e)
                            with self.lock:
                                had_updates = bool((s.stream or {}).get("updates"))
                            if had_updates or not msg.startswith(("Resource not found", "Session not found")):
                                raise
                            acp = self.acp_of(s)
                            log("conversation not held by its process, loading it again", s.source, s.id,
                                "error", msg[:120], "host_pid", getattr(acp, "host_pid", None))
                            TELEMETRY.record("acp_session_reload", session=s.id, source=s.source, error=msg[:200])
                            with self.lock:
                                s.loaded = False
                            with acp.lock:
                                acp.adopted.pop(s.id, None)
                            self.ensure_loaded(s)
                            self._ensure_agy_model_before_prompt(s)
                            result = self.rpc(s).call("session/prompt", {"sessionId": s.id, "prompt": prompt}, timeout=None) or {}
                        stop = result.get("stopReason")
                        if stop not in (None, "end_turn", "cancelled"):
                            error = stop
                    except AcpDetached:
                        detached = True
                    except AcpError as e:
                        if str(e) == "agy restarted" and s.stopped_at >= t0 - 1.0:
                            stop = "cancelled"
                        else:
                            error = str(e)
                    except Exception as e:
                        log("prompt unexpected error", s.id, traceback.format_exc())
                        error = str(e) or "Failed to send message"
                    finally:
                        with self.lock:
                            s.inflight = max(0, s.inflight - 1)
                            st = s.stream or {}
                            overlapping = s.inflight
                            if not s.inflight:
                                s.stream = None
                    if detached:
                        return
                    end = now()
                    last_error, last_stop = error, stop
                    first, text = st.get("first"), st.get("text")
                    TELEMETRY.record("prompt", session=s.id, ms=(end - t0) * 1000, stop=stop, error=error,
                                     first_update_ms=round((first - t0) * 1000) if first and first >= t0 else None,
                                     first_text_ms=round((text - t0) * 1000) if text and text >= t0 else None,
                                     max_gap_ms=round(max(st.get("gap", 0), end - (st.get("last") or st.get("start") or end)) * 1000),
                                     updates=st.get("updates"), overlapping=overlapping)
                plan = None
                if error or (prompt and stop in (None, "end_turn") and (s.source in ("cli", "codex") or st.get("updates"))):
                    try:
                        plan = s.load_db()
                    except Exception:
                        plan = None
                do_heal = False
                do_codex_401_heal = False
                codex_401_reuse_prompt = False
                heal_meta = None
                heal_text = MIDSTREAM_400_HEAL_TEXT
                with self.lock:
                    if plan is not None:
                        try:
                            s.apply_db(plan)
                        except Exception:
                            pass
                    db_err = _extract_turn_db_error(s.steps, s.retried_steps, pre_step_max) if prompt else None
                    effective_error = error
                    error_source = "rpc" if error else None
                    db_prev_progress = bool(db_err[2]) if db_err else False
                    db_prev_non_model = bool(db_err[3]) if db_err else False
                    if not effective_error and stop in (None, "end_turn") and db_err is not None:
                        effective_error = db_err[1]
                        error_source = "db"
                    cancelled = (stop == "cancelled") or (s.stopped_at >= t0 - 1.0)
                    can_heal = (
                        bool(prompt)
                        and not SHUTTING_DOWN.is_set()
                        and not is_compact_cmd
                        and not getattr(s, "compacting", False)
                        and not s.inflight
                        and not s.queue
                    )
                    if can_heal and effective_error:
                        if (
                            s.source == "codex"
                            and not healed_codex_401
                            and not cancelled
                            and codex_engine.is_codex_auth_error(effective_error)
                            and not db_prev_progress
                            and not int(st.get("wave_thought_chars") or 0)
                            and not int(st.get("wave_text_chars") or 0)
                            and not int(st.get("wave_tool_started") or 0)
                        ):
                            do_codex_401_heal = True
                            codex_401_reuse_prompt = s.user_steps <= base
                        else:
                            should_heal, heal_reason = classify_midstream_400(
                                effective_error,
                                st,
                                db_prev_progress=db_prev_progress,
                                db_prev_non_model=db_prev_non_model,
                                stop=stop,
                                cancelled=cancelled,
                                detached=detached,
                                already_retried=healed_400,
                            )
                            if should_heal:
                                healed_400 = True
                                do_heal = True
                                heal_text = TRANSIENT_404_HEAL_TEXT if heal_reason == "transient_404" else MIDSTREAM_400_HEAL_TEXT
                                heal_meta = {
                                    "reason": heal_reason,
                                    "source": s.source,
                                    "error_source": error_source,
                                    "thought_chars": int(st.get("wave_thought_chars") or 0),
                                    "text_chars": int(st.get("wave_text_chars") or 0),
                                    "tool_started": int(st.get("wave_tool_started") or 0),
                                    "db_prev_progress": db_prev_progress,
                                    "error": str(effective_error)[:200],
                                }
                                s.tail_open = False
                                s.dirty = True
                if do_codex_401_heal:
                    healed_codex_401 = True
                    aid = getattr(s, "account", "codex")
                    acc = codex_engine.codex_account_by_id(aid)
                    recovered = codex_engine.recover_gateway_auth_on_401(acc)
                    acp = self.acp_of(s)
                    auth_p = os.path.join((acc or {}).get("dir") or codex_engine.CODEX_SHARED, "auth.json")
                    try:
                        cur_m = os.path.getmtime(auth_p)
                    except OSError:
                        cur_m = 0.0
                    host_stale = bool(cur_m and getattr(acp, "codex_auth_mtime", 0.0) and cur_m > acp.codex_auth_mtime)
                    restarted = False
                    if (recovered or host_stale) and acp is not None and not acp.stopped:
                        with self.lock:
                            other_busy = any(
                                other is not s
                                and other.source == "codex"
                                and getattr(other, "account", "codex") == aid
                                and (other.inflight > 0 or other.turn)
                                for other in self.sessions.values()
                            )
                            if not other_busy:
                                for other in self.sessions.values():
                                    if other.source == "codex" and getattr(other, "account", "codex") == aid:
                                        other.loaded = False
                        if not other_busy:
                            log("codex 401 auth recovered, restarting host and retrying turn once", aid, s.id)
                            TELEMETRY.record("codex_401_heal", session=s.id, account=aid, recovered=bool(recovered))
                            acp.ready.clear()
                            acp.restart()
                            restarted = acp.ready.wait(timeout=30)
                        else:
                            log("codex 401 auth refreshed on disk; deferring host restart until other turns finish", aid, s.id)
                    if restarted and not SHUTTING_DOWN.is_set():
                        with self.lock:
                            if s.stopped_at < t0 - 1.0 and not s.queue and not s.inflight:
                                if db_err is not None:
                                    s.retried_steps.add(db_err[0])
                                self.live_seq += 1
                                heal_id = "live%d" % self.live_seq
                                if codex_401_reuse_prompt:
                                    retry_text = "\n".join(str(b.get("text") or "") for b in prompt if isinstance(b, dict) and b.get("type") == "text")
                                    s.sent[heal_id] = list(prompt)
                                else:
                                    retry_text = CODEX_401_HEAL_TEXT
                                    remember_author(s.id, CODEX_401_HEAL_TEXT, "runner")
                                    s.sent[heal_id] = [{"type": "text", "text": CODEX_401_HEAL_TEXT}]
                                items = [{
                                    "id": heal_id,
                                    "ord": 2050000000 + self.live_seq,
                                    "kind": "user",
                                    "text": retry_text,
                                    "ts": now(),
                                    "live": True,
                                    "base": s.user_steps,
                                    "by": "runner",
                                    "auto_heal": True,
                                }]
                                last_error = None
                                s.tail_open = False
                                s.dirty = True
                                continue
                    # Recovery did not restart the host (e.g. refresh failed or another turn is active):
                    # fall through and surface the error immediately without hanging.
                    do_codex_401_heal = False
                with self.lock:
                    if not do_heal:
                        if effective_error:
                            last_error = effective_error
                            if healed_400:
                                TELEMETRY.record("midstream_400_heal_failed", session=s.id,
                                                 source=s.source, error_source=error_source,
                                                 error=str(effective_error)[:200])
                                log("midstream 400 auto-heal retry still failed", s.id, str(effective_error)[:200])
                        if error and not (db_err and db_err[1] == error):
                            self.live_seq += 1
                            s.pending.append({"id": "live%d" % self.live_seq, "ord": 2100000000 + self.live_seq, "kind": "error",
                                              "text": error, "ts": now(), "live": True,
                                              "base": max(base + 1, s.user_steps), "planner_base": s.planner_done})
                        elif prompt and not effective_error:
                            s.pending = [p for p in s.pending if p.get("kind") != "error" or (p.get("ts") or 0) > t0]
                        # Steering sends everything typed meanwhile as one message; queueing takes them in turn.
                        if not s.inflight:
                            items = self._pop_queue_locked(s)
                            if items:
                                healed_400 = False
                                healed_codex_401 = False
                            else:
                                if s.turn:
                                    s._turn_dropped_at = time.monotonic()
                                s.turn = False
                                s.tail_open = False
                        s.dirty = True
                if do_heal:
                    TELEMETRY.record("midstream_400_heal", session=s.id, **(heal_meta or {}))
                    log("midstream error detected, auto-retrying once", s.id, heal_meta)
                    remember_author(s.id, heal_text, "runner")
                    if MIDSTREAM_400_RETRY_DELAY > 0:
                        time.sleep(MIDSTREAM_400_RETRY_DELAY)
                    if SHUTTING_DOWN.is_set():
                        detached = True
                        return
                    with self.lock:
                        if s.stopped_at >= t0 - 1.0:
                            last_stop = "cancelled"
                            if not s.inflight:
                                if s.turn:
                                    s._turn_dropped_at = time.monotonic()
                                s.turn = False
                                s.tail_open = False
                            s.dirty = True
                        elif s.queue and not s.inflight:
                            items = self._pop_queue_locked(s)
                            healed_400 = False
                            s.dirty = True
                        elif not s.inflight:
                            self.live_seq += 1
                            heal_id = "live%d" % self.live_seq
                            heal_item = {
                                "id": heal_id,
                                "ord": 2050000000 + self.live_seq,
                                "kind": "user",
                                "text": heal_text,
                                "ts": now(),
                                "live": True,
                                "base": s.user_steps,
                                "by": "runner",
                                "auto_heal": True,
                            }
                            s.sent[heal_id] = [{"type": "text", "text": heal_text}]
                            items = [heal_item]
                            s.dirty = True
        finally:
            if not detached:
                self._prompt_done(s, items, last_error=last_error, last_stop=last_stop)

    def _prompt_done(self, s, items, last_error=None, last_stop=None):
        """The prompt loop ended: drop what was not sent, and start what queued behind it or end the turn."""
        turn_finished_idle = False
        with self.lock:
            for it in items:
                it.pop("queued", None)
                s.sent.pop(it["id"], None)
            if not s.inflight:
                next_items = self._pop_queue_locked(s)
                if next_items:
                    t = now()
                    s.updated = t
                    s.last_send = t
                    for it in next_items:
                        it.pop("queued", None)
                        it["base"] = s.user_steps
                        it["ts"] = t
                    threading.Thread(target=self._prompt, args=(s, next_items), daemon=True).start()
                else:
                    if s.turn:
                        s._turn_dropped_at = time.monotonic()
                    s.turn = False
                    turn_finished_idle = not s.queue
                s.dirty = True
            s._retry_count = 0
            cleared = self.notices.pop(s.id, None) is not None
        if cleared:
            EVENTS.emit("live_summary", session=s.id, live_summary={"turn_id": "", "entries": []})
        self.wake()
        if turn_finished_idle and s.source == "cli" and s.id in ACP.pinned:
            ACP.drain()
        if turn_finished_idle and s.source == "cli" and not last_error and last_stop != "cancelled":
            self._maybe_schedule_auto_compact(s)

    def _maybe_schedule_auto_compact(self, s):
        """Schedule a single idle-time auto-compact check for an Antigravity conversation (fixed 500k)."""
        if s is None or s.source != "cli":
            return False
        with self.lock:
            if s.compacting or s._compact_scheduled:
                return False
            if time.monotonic() < s._compact_cooldown_until:
                return False
            if s.user_steps <= s._compact_last_user_steps and s.planner_done <= s._compact_last_planner_done:
                return False
            s._compact_scheduled = True
        threading.Thread(target=self._run_auto_compact, args=(s, DEFAULT_COMPACT_AT), daemon=True).start()
        return True

    def _context_usage_for_compact(self, s):
        return _agy_context_usage(s)

    def _run_auto_compact(self, s, threshold=DEFAULT_COMPACT_AT):
        """After an Antigravity turn rests, check context.used against the fixed 500k threshold
        (capped to 80% of smaller model windows) and silently issue one ACP `/compact` if exceeded.
        Guards against re-entry, concurrent work, loops when `/compact` fails, and false alerts."""
        scheduled_cleared = False
        compacting_set = False
        try:
            if AUTO_COMPACT_SETTLE > 0:
                time.sleep(AUTO_COMPACT_SETTLE)
            # Phase 1: check eligibility WITHOUT setting s.compacting = True so board messages
            # arriving during the context-usage RPC are never falsely rejected with Busy.
            with self.lock:
                s._compact_scheduled = False
                scheduled_cleared = True
                now_mono = time.monotonic()
                if (s.source != "cli" or s.compacting or s.loading
                        or self._in_turn(s) or s.working or s.busy or s.question
                        or not s.loaded):
                    return False
                if now_mono < s._compact_cooldown_until:
                    return False
                if s.user_steps <= s._compact_last_user_steps and s.planner_done <= s._compact_last_planner_done:
                    return False

            # Phase 2: fetch usage unlocked (with runtime cap for models whose context window < threshold).
            used, window = self._context_usage_for_compact(s)
            effective_threshold = _cap_compact_threshold(threshold, window)
            if used < effective_threshold:
                return False

            # Phase 3: re-check idle state under the lock before marking compacting and sending /compact.
            with self.lock:
                now_mono = time.monotonic()
                if (s.source != "cli" or s.compacting or s.loading
                        or self._in_turn(s) or s.working or s.busy or s.question
                        or not s.loaded):
                    return False
                if now_mono < s._compact_cooldown_until:
                    return False
                if s.user_steps <= s._compact_last_user_steps and s.planner_done <= s._compact_last_planner_done:
                    return False
                s.compacting = True
                compacting_set = True
                pre_max_step = max(s.steps.keys(), default=0)
                pre_cleared = sum(1 for (meta, _) in s.steps.values() if meta and meta[1] == STEP_STATUS_CLEARED)

            log("auto-compact triggered for", s.id,
                "used=%d threshold=%d" % (used, effective_threshold)
                + (" (capped from %d for window=%d)" % (threshold, window) if effective_threshold != threshold else ""))
            failed = False
            try:
                self.rpc(s).call("session/prompt", {
                    "sessionId": s.id,
                    "prompt": [{"type": "text", "text": "/compact"}],
                }, timeout=AUTO_COMPACT_TIMEOUT)
            except AcpDetached:
                return False
            except Exception as e:
                failed = True
                log("auto-compact failed for", s.id, e)

            def _read_db_compact_state():
                new_steps_local = {idx for idx in s.steps if idx > pre_max_step}
                checkpoints_local = [
                    idx for idx in new_steps_local
                    if s.steps[idx][0]
                    and s.steps[idx][0][0] == STEP_TYPE_CHECKPOINT
                    and s.steps[idx][0][1] in (STEP_STATUS_DONE, STEP_STATUS_CLEARED)
                ]
                post_cleared_local = sum(
                    1 for (meta, _) in s.steps.values() if meta and meta[1] == STEP_STATUS_CLEARED
                )
                return new_steps_local, checkpoints_local, max(0, post_cleared_local - pre_cleared)

            plan = None
            try:
                plan = s.load_db()
            except Exception:
                plan = None
            with self.lock:
                if plan is not None:
                    with contextlib.suppress(Exception):
                        s.apply_db(plan)
                new_steps, checkpoint_steps, cleared_delta = _read_db_compact_state()
            if not failed and not checkpoint_steps and cleared_delta == 0 and plan is None:
                if AUTO_COMPACT_SETTLE > 0:
                    time.sleep(0.2)
                try:
                    plan = s.load_db()
                except Exception:
                    plan = None
                if plan is not None:
                    with self.lock:
                        with contextlib.suppress(Exception):
                            s.apply_db(plan)
                        new_steps, checkpoint_steps, cleared_delta = _read_db_compact_state()

            # Right after /compact, GetCascadeTrajectoryGeneratorMetadata's calls[-1].chatModel still
            # holds the pre-compact model call's billed usage, so before == after is expected. Treat a
            # newly written CHECKPOINT step (step_type 23, status DONE/CLEARED) or newly CLEARED steps
            # in SQLite as authoritative proof that /compact succeeded; only fall back to post_used
            # shrinkage when the DB shows neither.
            db_compacted = bool(checkpoint_steps) or cleared_delta > 0
            post_used = 0
            if not failed and not db_compacted:
                post_used, _ = self._context_usage_for_compact(s)
            ineffective = (not failed) and (not db_compacted) and not (0 < post_used < int(used * 0.9))
            cooldown = AUTO_COMPACT_FAIL_COOLDOWN if (failed or ineffective) else AUTO_COMPACT_COOLDOWN
            with self.lock:
                if new_steps:
                    s.compact_steps.update(new_steps)
                    st = self.notify_state["sessions"].setdefault(s.id, {})
                    st["notified_step"] = max(int(st.get("notified_step") or 0), max(new_steps))
                    self._save_notify_state()
                done_mono = time.monotonic()
                s._compact_last_at = done_mono
                s._compact_cooldown_until = done_mono + cooldown
                s._compact_last_user_steps = s.user_steps
                s._compact_last_planner_done = s.planner_done
                s.tail.clear()
                s.tail_open = False
                s.dirty = True
            if ineffective:
                log("auto-compact did not produce checkpoint or shrink context for", s.id,
                    "before=%d after=%d; backing off %ds" % (used, post_used, int(cooldown)))
            elif not failed:
                if db_compacted:
                    log("auto-compact completed for", s.id,
                        "before=%d threshold=%d checkpoint=%s cleared=+%d cooldown=%ds" % (
                            used, effective_threshold, checkpoint_steps, cleared_delta, int(cooldown)))
                else:
                    log("auto-compact completed for", s.id,
                        "before=%d after=%d threshold=%d cooldown=%ds" % (
                            used, post_used, effective_threshold, int(cooldown)))
            return not failed
        finally:
            with self.lock:
                if not scheduled_cleared:
                    s._compact_scheduled = False
                if compacting_set:
                    s.compacting = False
                has_queued = bool(s.queue)
            if compacting_set and has_queued:
                self.wake()

    @staticmethod
    def _pop_queue_locked(s):
        if not s.queue:
            return []
        if s.pending_deliveries:
            # Do not wait under the store lock. The pump retries and keeps both fields on
            # disk until hello distinguishes a missing request from a lost receipt.
            host = s._host_acp()
            if host and not host.stopped and not host.ready.is_set():
                return []
            ready = host and host.ready.is_set()
            receipts = host.prompt_receipts if ready else None
            steering = host.steering_receipts if ready else None
            if steering and any(isinstance(d, dict) and d.get("steer") and steering.get(d.get("id")) == "pending"
                                for d in s.pending_deliveries.values()):
                return []
            for item in list(s.queue):
                delivery = s.pending_deliveries.pop(item["id"], None)
                if delivery is None:
                    continue
                # Replay only on positive evidence from the same receipt-capable host.
                if (ready and isinstance(delivery, dict) and delivery.get("id")
                        and host.host_pid == delivery.get("host") and item.get("message_id") not in s._saved_message_ids()):
                    if delivery.get("steer"):
                        item.pop("behind", None)
                        if steering is not None and steering.get(delivery["id"]) in (None, "promptRequired"):
                            item["turn_start"] = True
                            continue
                    elif receipts is not None and receipts.get(s.id) != delivery["id"]:
                        continue
                s.queue.remove(item)
                s.sent.pop(item["id"], None)
                item.pop("queued", None)
                s.dirty = True
            if not s.queue:
                return []
        # Steered messages waiting on cancel merge into one turn; queued messages go one at a time.
        if s.queue[0].get("steer"):
            n = 0
            while n < len(s.queue) and s.queue[n].get("steer"):
                n += 1
            items = s.queue[:n]
            del s.queue[:n]
        else:
            items = [s.queue.pop(0)]
        # Its own turn starts now: no longer waiting behind another one.
        for it in items:
            it.pop("held", None)
        return items

    def drain_idle_queues(self):
        """Dispatch queued messages once a turn finishes even when agy keeps session/prompt open
        (because of an armed schedule or a background task)."""
        to_start = []
        with self.lock:
            for s in list(self.sessions.values()):
                if not s.queue or s.question:
                    continue
                host = s._host_acp()
                if getattr(host, "_adopted", False) and not host.stopped and not host.ready.is_set():
                    continue  # hello also tells us which earlier prompts are still active
                if s.source in ("claude", "codex"):
                    # Claude Code and Codex return from session/prompt at turn end; only recover if nothing is in flight.
                    # After a runner restart the turn runs on without a call of ours: wait until it is done.
                    if s.inflight or (not s.turn and s.busy):
                        continue
                    cancel_first = False
                else:
                    if s.busy:
                        continue
                    # Wait ANSWERED_AFTER after a schedule step so we do not fire while the model is still
                    # writing its reply right after arming the schedule.
                    if s.waiting and s.last_step and s.last_step[2] == "schedule" and now() - s.updated < ANSWERED_AFTER:
                        continue
                    cancel_first = False
                next_items = self._pop_queue_locked(s)
                if not next_items:
                    continue
                t = now()
                s.updated = t
                s.last_send = t
                s.turn = True
                for it in next_items:
                    it.pop("queued", None)
                    it["base"] = s.user_steps
                    it["ts"] = t
                s.dirty = True
                to_start.append((s, next_items, 1.0 if cancel_first else 0, cancel_first))
        for s, next_items, delay, cancel_first in to_start:
            threading.Thread(target=self._prompt, args=(s, next_items, delay, cancel_first), daemon=True).start()

    def record_error(self, s, text):
        """Record a visible system/swarmd error item on a conversation (cleared on its next user turn)."""
        text = str(text or "").strip()
        if not text:
            return
        with self.lock:
            self.live_seq += 1
            s.pending.append({"id": "live%d" % self.live_seq, "ord": 2100000000 + self.live_seq, "kind": "error",
                              "text": text, "ts": now(), "live": True,
                              "base": s.user_steps, "planner_base": s.planner_done})
            s.dirty = True
        self.wake()

    def cancel(self, s):
        if s.source not in ("cli", "claude", "codex"):
            raise ReadOnly()
        with self.lock:
            s.stopped_at = now()
            for q in s.queue:
                s.pending = [p for p in s.pending if p is not q]
                s.sent.pop(q["id"], None)
            s.queue = []
            s.pending_deliveries.clear()
            s.dirty = True
            sent = s.inflight > 0
        TELEMETRY.record("cancel", session=s.id, reason="stop")
        self.drop_question(s)
        # Never cold-start an ACP host or block waiting for startup just to cancel an idle session.
        acp = s._host_acp()
        if acp is not None and not acp.stopped and acp.ready.is_set():
            try:
                acp.notify("session/cancel", {"sessionId": s.id})
            except Exception:
                if sent:
                    raise
        elif sent:
            self.rpc(s).notify("session/cancel", {"sessionId": s.id})
        self.wake()

    def _apply_claude_model(self, s, model):
        name, effort = claude_split_model(model)
        a = CLAUDE.get(getattr(s, "account", None))
        a.call("session/set_config_option", {"sessionId": s.id, "configId": "model", "value": name}, timeout=60)
        if effort and not CLAUDE_NO_EFFORT.search(name):
            a.call("session/set_config_option", {"sessionId": s.id, "configId": "effort", "value": effort}, timeout=60)

    def _apply_codex_model(self, s, model):
        name, effort = codex_engine.codex_split_model(model)
        a = CODEX.get(getattr(s, "account", None))
        if name:
            a.call("session/set_config_option", {"sessionId": s.id, "configId": "model", "value": name}, timeout=60)
        if effort in codex_engine.CODEX_EFFORTS:
            a.call("session/set_config_option", {"sessionId": s.id, "configId": "reasoning_effort", "value": effort}, timeout=60)

    def switch_codex_account(self, s, engine):
        if s.source != "codex" or not engine:
            return False
        hit = codex_engine.codex_account_find(engine)
        if hit is None:
            raise AcpError("Codex account %s is not configured on this machine" % engine)
        aid = hit["id"]
        with self.lock:
            old_aid = getattr(s, "account", "codex")
            if aid == old_aid:
                return False
            if self._in_turn(s):
                raise Busy("Conversation is busy (including background tasks); switch accounts later")
            was_loaded = s.loaded_in == old_aid
            s.account = aid
            s.loaded = False
            entry = dict(self.codex.get(s.id) or {"cwd": s.effective_cwd or HOME, "created": now()})
            if aid != "codex":
                entry["account"] = aid
            else:
                entry.pop("account", None)
            self.codex[s.id] = entry
            _atomic_write_json(codex_engine.CODEX_SESSIONS, self.codex)
            s.dirty = True
        old_acp = CODEX.by_account.get(old_aid)
        if old_acp and not old_acp.stopped and old_acp.ready.is_set():
            with old_acp.lock:
                was_adopted = old_acp.adopted.pop(s.id, None) is not None
            if was_loaded or was_adopted:
                try:
                    old_acp.call("session/close", {"sessionId": s.id}, timeout=10)
                except (AcpError, OSError) as e:
                    log("codex session/close failed", s.id, old_aid, e)
        return True

    def switch_claude_account(self, s, engine):
        """Move a Claude Code conversation to another configured account in place (same sessionId).
        Both accounts share ~/.claude/projects, so the next turn resumes the exact transcript on the
        new account's claude-agent-acp host. Best-effort closes the session on the old host so no
        stale subprocess lingers if it switches back later."""
        if s.source != "claude" or not engine:
            return False
        hit = claude_account_find(engine)
        if hit is None:
            raise AcpError("Claude Code account %s is not configured on this machine" % engine)
        aid = hit["id"]
        with self.lock:
            old_aid = getattr(s, "account", "claude-code")
            if aid == old_aid:
                return False
            if claude_family(hit) != claude_family(claude_account_by_id(old_aid)):
                # Another provider's thinking blocks carry no Anthropic signature: such a move is a new conversation.
                raise ValueError("%s cannot switch in place to %s: changing providers requires a new conversation" % (s.id, engine))
            if self._in_turn(s):
                raise Busy("Conversation is busy (including background tasks); switch accounts later")
            was_loaded = s.loaded_in == old_aid
            s.account = aid
            s.loaded = False
            entry = dict(self.claude.get(s.id) or {"cwd": s.effective_cwd or HOME, "created": now()})
            if aid != "claude-code":
                entry["account"] = aid
            else:
                entry.pop("account", None)
            self.claude[s.id] = entry
            _atomic_write_json(CLAUDE_SESSIONS, self.claude)
            s.dirty = True
        old_acp = CLAUDE.by_account.get(old_aid)
        if old_acp and not old_acp.stopped and old_acp.ready.is_set():
            with old_acp.lock:
                was_adopted = old_acp.adopted.pop(s.id, None) is not None
            if was_loaded or was_adopted:
                try:
                    old_acp.call("session/close", {"sessionId": s.id}, timeout=10)
                except (AcpError, OSError) as e:
                    log("claude session/close failed", s.id, old_aid, e)
        return True

    def switch_agy_account(self, s, engine):
        """Move an Antigravity conversation to another configured account in place (same conversation id).
        The accounts share agy's conversation databases, so the next turn loads the same conversation into
        the new account's agy process. The old host is closed and marked stale for this conversation so a
        future switch back restarts the old host instead of letting its stale RAM cache overwrite SQLite."""
        if s.source != "cli" or not engine:
            return False
        hit = agyaccount.find(engine)
        if hit is None:
            raise AcpError("Antigravity account %s is not configured on this machine" % engine)
        aid = hit["id"]
        old_aid = self.agy_account_of(s.id)
        if aid == old_aid:
            # Also reconcile any stale account entry on `s.id` itself (e.g. left from an earlier bug)
            # without disturbing the running host.
            if (self.agy.get(s.id) or {}).get("account") not in (None, aid):
                self.set_agy_account(s.id, aid)
            return False
        with self.lock:
            if self._in_turn(s):
                raise Busy("Conversation is busy (including background tasks); switch accounts later")
        old_acp = ACP.unpin_session(s.id) or ACP.by_folder.get(AcpPool.key(self.acp_folder(s.id), old_aid))
        was_loaded = s.loaded
        with self.lock:
            s.loaded = False
            s.dirty = True
        self.set_agy_account(s.id, aid)
        # Do not eagerly mark `old_acp` stale before the new account's host actually loads/writes SQLite:
        # toggling A -> B -> A without running a turn on B leaves A as the sole writer (`last_host`).
        # As soon as B loads `s.id`, `ensure_loaded` and `record_agy_host` invalidate the previous host.
        if old_acp is not None and not old_acp.stopped and old_acp.ready.is_set():
            with old_acp.lock:
                was_adopted = old_acp.adopted.pop(s.id, None) is not None
            if was_loaded or was_adopted:
                try:
                    old_acp.call("session/close", {"sessionId": s.id}, timeout=10)
                except (AcpError, OSError) as e:
                    log("agy session/close failed", s.id, old_aid, e)
        log("antigravity conversation switched account", s.id, old_aid, "->", aid)
        return True

    # Moving a Claude Code conversation to another machine or folder (moving.py) ------------------------------------

    @staticmethod
    def _agy_db_step_count(db_path):
        """Best-effort count of steps in an Antigravity SQLite DB (0 if missing/unreadable)."""
        if not db_path or not os.path.isfile(db_path):
            return 0
        try:
            con = sqlite3.connect("file:%s?mode=ro" % db_path, uri=True, timeout=1.0)
            try:
                row = con.execute("SELECT count(*) FROM steps").fetchone()
                return int(row[0]) if row else 0
            finally:
                con.close()
        except sqlite3.Error:
            return 0

    def export_conversation(self, s):
        """The archive of a resting conversation (Claude Code, Antigravity or Codex), for swarmd to carry to the
        machine it moves to, or for R2 to keep (state.py)."""
        if isinstance(s, (ClaudeSubagent, CodexSubagent)) or s.source not in ("claude", "cli", "codex"):
            raise ValueError("only a Claude Code, Antigravity or Codex conversation can be packed")
        # A turn that is winding down still shows as at work for a while: wait for it instead of refusing, or the
        # carry loses the whole conversation and the agent starts a new one on the other machine (2026-12-04,
        # @assistant and @agentix-lead). The error a failed turn leaves in `pending` (a quota limit, say) stays there
        # for the app to show and does not mean the conversation is at work: counting it made every agent whose last
        # turn failed impossible to carry.
        busy = lambda: self._in_turn(s) or s.working or any(  # noqa: E731
            not isinstance(p, dict) or p.get("kind") != "error" for p in (s.pending or []))
        deadline = time.monotonic() + EXPORT_WAIT
        while busy() and time.monotonic() < deadline:
            time.sleep(1)
        if busy():
            raise AcpError("the conversation is at work")
        cwd = s.effective_cwd or s.cwd or HOME
        with self.lock:
            entry = dict((self.codex.get(s.id) if s.source == "codex" else self.claude.get(s.id)) or {})
            agent = self.board.get(s.id)
            agy_entry = dict(self.agy.get(s.id) or {})
            agy_aid = agy_entry.get("account") or AGY_DEFAULT
            agy_last_host = agy_entry.get("last_host")
            acct = (agy_aid if s.source == "cli"
                    else (entry.get("account") or "codex") if s.source == "codex"
                    else (entry.get("account") or "claude-code"))
            meta = {"session_id": s.id, "cwd": os.path.realpath(cwd), "created": entry.get("created") or now(),
                    "account": acct,
                    "model": s.model or entry.get("model") or None,
                    "agent": agent or None,
                    "org": dict(self.org["sessions"].get(s.id) or {}),
                    "notify": dict(self.notify_state["sessions"].get(s.id) or {})}
        if s.source == "cli":
            db_path = os.path.join(DIRS["cli"], "conversations", s.id + ".db")
            if not os.path.isfile(db_path):
                raise KeyError(s.id)
            if agy_last_host:
                meta["host_pid"] = agy_last_host
                host_acp = next((a for a in ACP.procs() if getattr(a, "host_pid", None) == agy_last_host), None)
                if host_acp is not None and getattr(host_acp, "started", 0.0):
                    meta["host_started"] = round(float(host_acp.started), 3)
            meta["db_steps"] = self._agy_db_step_count(db_path)
            return moving.pack_agy(DIRS["cli"], s.id, meta)
        if s.source == "codex":
            path = s.db_path
            if not path or not os.path.exists(path):
                raise KeyError(s.id)
            raw_bytes = codex_engine.read_rollout_bytes(path)
            sessions_dir = os.path.join(s._codex_home(), "sessions")
            try:
                rel = os.path.relpath(path, sessions_dir).replace(os.sep, "/")
                if rel.startswith(".."):
                    rel = os.path.basename(path)
            except ValueError:
                rel = os.path.basename(path)
            return moving.pack_codex(raw_bytes, dict(meta, engine="codex"), rollout_rel=rel)
        path = s.db_path
        if not os.path.exists(path):
            raise KeyError(s.id)
        return moving.pack(path, path[:-len(".jsonl")], dict(meta, engine="claude-code"))

    def import_conversation(self, sid, blob, cwd=None, engine=None, agent=None, restore=False):
        """A conversation moved (or restored from R2) here, listed as one of ours, looking and sitting where it did.
        `restore`: the same conversation coming back to another instance of this machine.
        Returns its meta (with the git state it left behind)."""
        if not valid_sid(sid):
            raise ValueError("bad conversation id")
        meta = moving.read_meta(blob)
        cwd = os.path.realpath(os.path.expanduser(cwd or meta.get("cwd") or HOME))
        with self.lock:
            s = self.sessions.get(sid)
            if s is not None and (self._in_turn(s) or s.working or s.pending):
                raise AcpError("the conversation is at work here")
        if meta.get("engine") == "antigravity":
            # The workspace path is inside agy's database: only the same path works across machines;
            # on same-machine restore, allow legacy paths that have since been removed (runner falls back to HOME).
            if not restore and (cwd != meta.get("cwd") or not os.path.isdir(cwd)):
                raise AcpError("an Antigravity conversation can only go to the same folder (%s), which is not here" % meta.get("cwd"))
            db_path = os.path.join(DIRS["cli"], "conversations", sid + ".db")
            with self.lock:
                prev_last_host = (self.agy.get(sid) or {}).get("last_host")
            # During an in-place runner restart (SIGUSR1), an R2 PUT may finish on Cloudflare just as the old
            # runner exits before writing local r2-versions.json. When the new runner catches up, do NOT unpack
            # this live host's own snapshot over its open SQLite DB or poison stale_hosts for it.
            if restore and os.path.isfile(db_path) and meta.get("host_pid") and meta.get("host_started") is not None:
                m_pid = meta.get("host_pid")
                m_started = float(meta.get("host_started") or 0.0)
                live_owner = next(
                    (a for a in ACP.procs()
                     if getattr(a, "host_pid", None) == m_pid and a.alive()
                     and abs(float(getattr(a, "started", 0.0) or 0.0) - m_started) < 2.0),
                    None,
                )
                if (live_owner is not None and prev_last_host == m_pid
                        and self._agy_db_step_count(db_path) >= int(meta.get("db_steps") or 0)):
                    log("skipping redundant R2 restore of own live agy host", sid, "host_pid", m_pid)
                    want_acc = engine or meta.get("account")
                    self.set_agy_account(sid, want_acc if agyaccount.find(want_acc) is not None else AGY_DEFAULT)
                    self._adopt_imported(sid, meta, agent, restore)
                    return meta
            ACP.unpin_session(sid)
            if s is not None and (s.loaded or getattr(s, "loading", False)):
                acp = s._host_acp()
                if acp is not None and not acp.stopped and acp.ready.is_set():
                    with contextlib.suppress(AcpError, OSError):
                        acp.call("session/close", {"sessionId": sid}, timeout=20)
                    with acp.lock:
                        acp.adopted.pop(sid, None)
            moving.unpack_agy(blob, DIRS["cli"], sid)
            # The unpacked SQLite DB came from an external archive, not any local host: clear `last_host`
            # and invalidate only running agy hosts that could hold an in-memory cache of `sid`.
            with self.lock:
                entry = dict(self.agy.get(sid) or {})
                if "last_host" in entry:
                    entry.pop("last_host", None)
                    if entry:
                        self.agy[sid] = entry
                    else:
                        self.agy.pop(sid, None)
                    _atomic_write_json(AGY_SESSIONS, self.agy)
            target_folder = os.path.realpath(self.acp_folder(sid, cwd))
            for a in ACP.procs():
                with a.lock:
                    was_adopted = a.adopted.pop(sid, None) is not None
                    was_touched = sid in (getattr(a, "touched_sessions", None) or ())
                a_pid = getattr(a, "host_pid", None)
                could_hold = (
                    was_touched or was_adopted
                    or (a_pid is not None and a_pid == prev_last_host)
                    or (getattr(a, "_adopted", False) and not getattr(a, "_knows_touched", False)
                        and getattr(a, "cwd", None) in (cwd, target_folder))
                )
                if not could_hold:
                    continue
                if a_pid:
                    self.mark_agy_host_stale(sid, a_pid)
                with a.lock:
                    stale_set = getattr(a, "stale_sessions", None)
                    if stale_set is not None:
                        stale_set.add(sid)
            # The account it ran on, when this machine has it too; otherwise the default one.
            want_acc = engine or meta.get("account")
            self.set_agy_account(sid, want_acc if agyaccount.find(want_acc) is not None else AGY_DEFAULT)
            with self.lock:
                self.sessions.pop(sid, None)
            self._adopt_imported(sid, meta, agent, restore)
            return meta
        if meta.get("engine") == "codex":
            worktree_restore = bool(restore and _is_worktree_cwd(cwd))
            if restore and not os.path.isdir(cwd) and not worktree_restore:
                cwd = HOME
            if not worktree_restore:
                os.makedirs(cwd, exist_ok=True)
            acc = codex_engine.codex_account_by_id(engine or meta.get("account"))
            aid = acc["id"] if acc else "codex"
            codex_home = (acc.get("dir") if acc else None) or codex_engine.CODEX_SHARED
            moving.unpack_codex(blob, os.path.join(codex_home, "sessions"), sid, cwd)
            with self.lock:
                entry = {"cwd": cwd, "created": meta.get("created") or now()}
                if aid != "codex":
                    entry["account"] = aid
                if meta.get("model"):
                    entry["model"] = meta["model"]
                self.codex[sid] = entry
                _atomic_write_json(codex_engine.CODEX_SESSIONS, self.codex)
                old = self.sessions.pop(sid, None)
                fresh = self.sessions[sid] = CodexSession(sid, cwd, account=aid, model=entry.get("model"))
                fresh.updated = (old.updated if old else 0) or now()
            self._adopt_imported(sid, meta, agent, restore)
            return meta
        worktree_restore = bool(restore and _is_worktree_cwd(cwd))
        if restore and not os.path.isdir(cwd) and not worktree_restore:
            # Never recreate removed legacy folders (e.g. ~/Projects/...) on fresh/stand-in R2 restore.
            # Worktree sessions keep their ~/worktrees/<agent>/<repo> path and are lazily recreated on first load.
            cwd = HOME
        if not worktree_restore:
            os.makedirs(cwd, exist_ok=True)
        aid = claude_account_by_id(engine or meta.get("account"))["id"]
        moving.unpack(blob, claude_project_dir(cwd), sid, cwd)
        with self.lock:
            entry = {"cwd": cwd, "created": meta.get("created") or now()}
            if aid != "claude-code":
                entry["account"] = aid
            model = meta.get("model")
            if model and claude_split_model(model)[0] != "default":
                entry["model"] = model
            self.claude[sid] = entry
            _atomic_write_json(CLAUDE_SESSIONS, self.claude)
            old = self.sessions.pop(sid, None)
            fresh = self.sessions[sid] = ClaudeSession(sid, cwd, account=aid, model=entry.get("model"))
            fresh.updated = (old.updated if old else 0) or now()
        self._adopt_imported(sid, meta, agent, restore)
        return meta

    def _adopt_imported(self, sid, meta, agent, restore):
        agent = agent or meta.get("agent")
        with self.lock:
            org = dict(meta.get("org") or {})
            if org or not restore:
                mine = dict(self.org["sessions"].get(sid) or {}, **org)
                self.org["sessions"][sid] = mine
                self.save_org()
            notify = meta.get("notify")
            if isinstance(notify, dict) and notify:
                self.notify_state["sessions"][sid] = notify
                self._save_notify_state()
            s = self.sessions.get(sid)
            if s is not None:
                s.dirty = True
        self.mark_board(sid, agent)
        self.wake()

    def _ensure_agy_model_before_prompt(self, s):
        """Apply a pending or missing Antigravity model before session/prompt so a session created
        or loaded while agy was offline self-heals once availableModels can be fetched."""
        if s.source != "cli":
            return
        acp = getattr(s, "loaded_host", None)
        want = s.pending_model
        missing_model = not s.model
        if not want and missing_model and acp is not None:
            want = s.mine.get("model") or self.default_model
        if not want or (not s.pending_model and want == s.model):
            return
        try:
            self.rpc(s).call("session/set_model", {"sessionId": s.id, "modelId": want}, timeout=60)
        except AcpDetached:
            raise
        except AcpError as e:
            s.pending_model = want
            log("pre-prompt set_model failed", s.id, want, e)
            if missing_model:
                raise
            return
        with self.lock:
            s.model = want
            if s.pending_model == want:
                s.pending_model = None
            s.dirty = True
        if acp is not None and getattr(acp, "started_offline", False):
            acp.started_offline = False

    def set_model(self, s, model, engine=None, lazy=False):
        if engine:
            eng_family = ("claude" if (engine == "claude" or engine.startswith("claude-"))
                          else "codex" if (engine == "codex" or engine.startswith("codex-"))
                          else "cli")
            if eng_family != s.source:
                # An engine of another family belongs to a new conversation, never to this one (app-bugs#155).
                raise ValueError("%s cannot switch to %s: changing engines requires a new conversation" % (s.id, engine))
        if s.source == "claude" and engine:
            self.switch_claude_account(s, engine)
        if s.source == "codex" and engine:
            self.switch_codex_account(s, engine)
        if s.source == "cli" and engine:
            self.switch_agy_account(s, engine)
        if s.source == "claude" and lazy and not s.loaded:
            if model:
                s.pending_model = model
                s.model = model
                self._remember_claude_model(s, model)
            s.dirty = True
            return
        if s.source == "codex" and lazy and not s.loaded:
            if model:
                s.pending_model = model
                s.model = model
                self._remember_codex_model(s, model)
            s.dirty = True
            return
        if s.source == "cli" and lazy and not s.loaded:
            if model:
                s.pending_model = model
                s.model = model
            s.dirty = True
            return
        was_loaded = s.loaded
        if s.source in ("claude", "codex"):
            s.pending_model = model if (not was_loaded and model) else None
        self.ensure_loaded(s)
        if not model:
            return
        if s.source == "claude":
            if was_loaded or s.model != model:
                self._apply_claude_model(s, model)
            self._remember_claude_model(s, model)
        elif s.source == "codex":
            if was_loaded or s.model != model:
                self._apply_codex_model(s, model)
            self._remember_codex_model(s, model)
        else:
            ACP.call("session/set_model", {"sessionId": s.id, "modelId": model}, timeout=60)
            acp = getattr(s, "loaded_host", None)
            if acp is not None and getattr(acp, "started_offline", False):
                acp.started_offline = False
        s.model = model
        if s.pending_model == model:
            s.pending_model = None
        s.dirty = True
        if _is_refusal_fallback_question(s.question):
            # Switching models manually while Claude Code's refusal-fallback prompt is open settles
            # the stale prompt immediately so the refused turn ends and cannot swallow the next send.
            self.drop_question(s, {"decline": True})

    @staticmethod
    def _in_turn(s):
        return bool(s.turn or s.inflight or s.queue or s.running or getattr(s, "compacting", False))

    def organize(self, s, body):
        """Update visual/title metadata (`title`, `shape`, `color`) for a conversation.
        Pin tree, ordering and fold state live authoritatively in swarmd."""
        with self.lock:
            mine = self.org["sessions"].setdefault(s.id, {})
            for key in ("title", "shape", "color"):
                if key in body:
                    value = body[key]
                    if isinstance(value, str):
                        value = value.strip()
                    if value in (None, ""):
                        mine.pop(key, None)
                    else:
                        mine[key] = value
            self.save_org()
            s.dirty = True
            self._emit_list_locked()
        return False

    def save_org(self):
        self.org["sessions"] = {k: v for k, v in self.org["sessions"].items() if v}
        _atomic_write_json(ORGANIZE, self.org, ensure_ascii=False, indent=1)
        r2state.save_org(self.org_blob())

    def org_blob(self):
        with self.lock:
            return json.dumps(self.org, ensure_ascii=False, sort_keys=True).encode()

    def restore_org(self, org):
        """R2's organization, kept apart from the conversations, replaces what their archives brought back."""
        if not isinstance(org, dict) or not isinstance(org.get("sessions"), dict):
            return
        with self.lock:
            self.org = {"sessions": dict(org.get("sessions") or {})}
            _atomic_write_json(ORGANIZE, self.org, ensure_ascii=False, indent=1)
            for s in self.sessions.values():
                s.dirty = True
            self.list_sent = None
            self._emit_list_locked()

    # built-in subagent state notifications -------------------------------------------------

    def emit_subagents(self, quiet=False):
        """Notify any parent conversation whose running built-in subagents changed so its `pose`,
        `subagents` count, and `background_tasks` stay fresh over SSE."""
        cur = {}
        for parent, kids in self.children.items():
            active = tuple(sorted(
                (cid, bool(cs.busy), bool(cs.question), cs.pose)
                for cid in kids
                for cs in (self.sessions.get(cid),)
                if cs and (cs.busy or cs.question)
            ))
            if active:
                cur[parent] = active
        for sid, s in self.sessions.items():
            if isinstance(s, (ClaudeSession, CodexSession)) and s.has_subagents:
                live = s.live_subagents()
                if live:
                    snap = tuple(sorted(
                        (x.get("conversation") or x.get("name") or "", x.get("doing") or "", x.get("steps") or 0)
                        for x in live
                    ))
                    cur[sid] = cur.get(sid, ()) + snap
        for sid in set(self._subagent_snaps_sent) | set(cur):
            if self._subagent_snaps_sent.get(sid) != cur.get(sid):
                if sid in cur:
                    self._subagent_snaps_sent[sid] = cur[sid]
                else:
                    self._subagent_snaps_sent.pop(sid, None)
                s = self.sessions.get(sid)
                if s is not None:
                    s.send_state(quiet)

    # artifacts & controlled brain files ----------------------------------------------------

    def _load_artifact_approvals(self):
        try:
            with open(artifacts_state_path(), encoding="utf-8") as f:
                data = json.load(f)
            if isinstance(data, dict) and isinstance(data.get("approvals"), dict):
                self.artifact_approvals = data["approvals"]
        except (OSError, ValueError):
            self.artifact_approvals = {}

    def _save_artifact_approvals(self):
        clean = {sid: m for sid, m in self.artifact_approvals.items() if isinstance(m, dict) and m}
        self.artifact_approvals = clean
        _atomic_write_json(artifacts_state_path(), {"approvals": clean}, ensure_ascii=False, indent=1)

    def _brain_dir_for(self, sid):
        if not valid_sid(sid):
            raise KeyError(sid)
        with self.lock:
            s = self.sessions.get(sid)
            if s is not None:
                return s.source, os.path.join(DIRS[s.source], "brain", sid)
        try:
            s = self.get(sid)
            return s.source, os.path.join(DIRS[s.source], "brain", sid)
        except KeyError:
            pass
        for source, root in DIRS.items():
            bdir = os.path.join(root, "brain", sid)
            if os.path.isdir(bdir):
                return source, bdir
        raise KeyError(sid)

    def _validate_rel_parts(self, rel_parts):
        if not rel_parts:
            raise ForbiddenError("empty path")
        cleaned = []
        for raw_seg in rel_parts:
            seg = unquote(raw_seg)
            if not seg or seg in (".", "..") or "/" in seg or "\\" in seg or "\x00" in seg:
                raise ForbiddenError("invalid path segment")
            cleaned.append(seg)
        return cleaned

    def artifact_key_for(self, sid):
        if not valid_sid(sid):
            raise KeyError(sid)
        with self.lock:
            name = next((n for n, v in self.board_names.items() if v == sid), None)
        return name if name and valid_sid(name) else sid

    def artifacts_dir_for(self, sid):
        """sid's own artifacts folder: ~/artifacts/<board id>, else ~/artifacts/<conversation id>."""
        return os.path.join(ARTIFACTS, self.artifact_key_for(sid))

    def _artifact_file(self, sid, segs):
        """A file of sid's artifacts folder: no hidden segment anywhere, allowed extension."""
        if any(seg.startswith(".") for seg in segs):
            return None
        root = self.artifacts_dir_for(sid)
        safe = within_dir(root, os.path.join(root, *segs))
        if safe and os.path.isfile(safe) and os.path.splitext(safe)[1].lower() in BRAIN_ALLOWED_EXT:
            return safe
        return None

    def resolve_brain_file(self, sid, rel_parts):
        """Resolve a controlled file of sid's artifacts folder, else under brain/<sid>/, with strict
        realpath & extension checks."""
        segs = self._validate_rel_parts(rel_parts)
        rel_str = "/".join(segs)
        own = self._artifact_file(sid, segs)
        if own:
            st = os.stat(own)
            if st.st_size > BRAIN_MAX_BYTES:
                raise BodyTooLarge("file exceeds 16 MB limit")
            with self.lock:
                s = self.sessions.get(sid)
            return (s.source if s is not None else None), own, st, BRAIN_ALLOWED_EXT[os.path.splitext(own)[1].lower()], rel_str
        source, brain_dir = self._brain_dir_for(sid)
        target = os.path.join(brain_dir, *segs)
        safe = within_dir(brain_dir, target)
        if not safe:
            raise ForbiddenError("path escapes brain directory")
        if segs[0] == ".system_generated":
            raise ForbiddenError("access to .system_generated is forbidden")
        elif segs[0].startswith("."):
            raise ForbiddenError("hidden path is forbidden")
        ext = os.path.splitext(safe)[1].lower()
        content_type = BRAIN_ALLOWED_EXT.get(ext)
        if not content_type:
            raise ForbiddenError("unsupported file extension")
        if not os.path.isfile(safe):
            raise KeyError(rel_str)
        try:
            st = os.stat(safe)
        except OSError:
            raise KeyError(rel_str)
        if st.st_size > BRAIN_MAX_BYTES:
            raise BodyTooLarge("file exceeds 16 MB limit")
        return source, safe, st, content_type, rel_str

    _TRANSCRIPT_LINK_RE = re.compile(
        r"\[[^\]]*\]\(file://([^)\s]+)\)"
        r"|(?<![A-Za-z0-9_./-])(~/artifacts/[A-Za-z0-9._/\-]+)"
        r"|(?<![A-Za-z0-9_./-])(/(?:home|Users)/[^/\s\"'`<>)]+/artifacts/[A-Za-z0-9._/\-]+)"
    )

    def _transcript_artifact_candidates(self, s, brain_dir):
        """Extract and cache raw `(tool_meta, [(raw_path, ts), ...])` from `s.db_items`.
        Recomputed only when `s.db_items` or `brain_dir` changes so periodic scans never
        re-run regex over tens of megabytes of historical transcripts."""
        db_items = s.db_items
        cached = getattr(s, "_artifact_transcript_cache", None)
        if cached is not None and cached[0] is db_items and cached[1] == brain_dir:
            return cached[2], cached[3]
        tool_meta = {}
        raw_cands = []
        link_re = self._TRANSCRIPT_LINK_RE
        for it in db_items:
            if not isinstance(it, dict):
                continue
            ts = float(it.get("ts") or 0.0)
            kind = it.get("kind")
            if kind == "tool":
                tool = it.get("tool") or {}
                art = tool.get("artifact")
                if isinstance(art, dict) and art.get("relPath"):
                    tool_meta[art["relPath"]] = art
                    if brain_dir:
                        raw_cands.append((os.path.join(brain_dir, *str(art["relPath"]).split("/")), ts))
                tname = str(tool.get("name") or "").split("/")[-1]
                if tname in ("write_file", "edit_file", "Write", "Edit", "replace_file_content", "multi_replace_file_content"):
                    if isinstance(tool.get("path"), str):
                        raw_cands.append((tool["path"], ts))
                    raw_args = tool.get("args")
                    if isinstance(raw_args, dict):
                        for k in ("Path", "path", "file_path", "TargetFile"):
                            if isinstance(raw_args.get(k), str):
                                raw_cands.append((raw_args[k], ts))
                    elif isinstance(raw_args, str) and raw_args.strip().startswith("{"):
                        with contextlib.suppress(ValueError):
                            parsed = json.loads(raw_args)
                            if isinstance(parsed, dict):
                                for k in ("Path", "path", "file_path", "TargetFile"):
                                    if isinstance(parsed.get(k), str):
                                        raw_cands.append((parsed[k], ts))
            elif kind == "agent":
                text = it.get("text") or ""
                if text:
                    for m in link_re.finditer(text):
                        raw = m.group(1) or m.group(2) or m.group(3)
                        if raw:
                            raw_cands.append((raw, ts))
        s._artifact_transcript_cache = (db_items, brain_dir, tool_meta, raw_cands)
        return tool_meta, raw_cands

    def _tool_artifacts_for(self, sid, source):
        """Collect latest ArtifactMetadata per relPath from DB items."""
        with self.lock:
            s = self.sessions.get(sid)
            if s is None:
                return {}
            brain_dir = os.path.join(DIRS[source], "brain", sid) if source in DIRS else None
            tool_meta, _ = self._transcript_artifact_candidates(s, brain_dir)
            return tool_meta

    def _own_artifacts(self, sid):
        """rel -> realpath of the files in sid's artifacts folder, subfolders included."""
        root = self.artifacts_dir_for(sid)
        out = {}
        for dirpath, dirnames, filenames in os.walk(root):
            dirnames[:] = sorted(d for d in dirnames if not d.startswith("."))
            for name in sorted(filenames):
                if (name.startswith(".") or name.endswith(".metadata.json")
                        or os.path.splitext(name)[1].lower() not in BRAIN_ALLOWED_EXT):
                    continue
                safe = within_dir(root, os.path.join(dirpath, name))
                if safe and os.path.isfile(safe):
                    out[os.path.relpath(os.path.join(dirpath, name), root).replace(os.sep, "/")] = safe
                if len(out) >= ARTIFACTS_MAX_FILES:
                    return out
        return out

    def _extract_transcript_artifacts(self, sid, source=None):
        """Extract candidate artifact paths from the session's transcript using simple heuristics:
        1) `write_file` / `edit_file` / `Write` / `Edit` / `tool.artifact` paths
        2) `[...](file:///...)` and `~/artifacts/...` paths in `agent` replies.
        Returns list of `(resolved_path, seen_ts)` verified to exist on disk with allowed extension."""
        with self.lock:
            s = self.sessions.get(sid)
            if s is None:
                return []
            need_load = not s.db_items and s.db_stamp is None
        if need_load:
            with contextlib.suppress(Exception):
                plan = s.load_db()
                if plan is not None:
                    with self.lock:
                        s.apply_db(plan)
        brain_dir = None
        if source is None:
            try:
                _, brain_dir = self._brain_dir_for(sid)
            except KeyError:
                pass
        elif source in DIRS:
            brain_dir = os.path.join(DIRS[source], "brain", sid)
        with self.lock:
            _, raw_cands = self._transcript_artifact_candidates(s, brain_dir)
            base_cwd = s.effective_cwd or s.cwd or HOME
        if not raw_cands:
            return []
        excluded_segs = {".git", "node_modules", "scratch", ".system_generated"}
        found = {}  # realpath -> seen_ts

        def _consider(raw_path, ts):
            if not isinstance(raw_path, str):
                return
            p = raw_path.strip()
            if not p:
                return
            if p.lower().startswith("file://"):
                p = unquote(urlsplit(p).path)
            p = p.split("#", 1)[0].split("?", 1)[0].strip()
            if not p:
                return
            p = _expand_home(p)
            if not os.path.isabs(p):
                p = os.path.join(_expand_home(base_cwd), p)
            if not os.path.isfile(p):
                mapped = _legacy_durable_to_artifacts(p)
                if mapped and os.path.isfile(mapped):
                    p = mapped
                else:
                    return
            try:
                real = os.path.realpath(p)
            except OSError:
                return
            name = os.path.basename(real)
            if not name or name.startswith(".") or name.endswith(".metadata.json"):
                return
            ext = os.path.splitext(name)[1].lower()
            if ext not in BRAIN_ALLOWED_EXT:
                return
            parts = real.replace("\\", "/").split("/")
            # Reject excluded directories anywhere along the path (allow ~/.gemini/... only for legacy brain/<sid> files).
            for seg in parts:
                if seg in excluded_segs:
                    return
            # Reject hidden directory segments except inside ~/.gemini/antigravity-cli/brain/<sid>
            in_brain = bool(brain_dir and within_dir(brain_dir, real) is not None)
            if in_brain:
                rel_brain = os.path.relpath(real, os.path.realpath(brain_dir)).replace(os.sep, "/")
                if any(seg.startswith(".") or seg in excluded_segs for seg in rel_brain.split("/")):
                    return
            else:
                rel_from_home = os.path.relpath(real, os.path.realpath(HOME)).replace(os.sep, "/") if within_dir(HOME, real) else real
                if any(seg.startswith(".") for seg in rel_from_home.split("/") if seg):
                    return
            prev_ts = found.get(real, 0.0)
            if ts >= prev_ts:
                found[real] = float(ts or 0.0)

        for raw_path, ts in raw_cands:
            _consider(raw_path, ts)
        return list(found.items())

    def scan_session_artifacts(self, sid, source=None):
        """Build session artifacts from transcript heuristics (`write_file`/`edit_file`/`tool.artifact` +
        `agent` `file://` and `~/artifacts/...` links) plus the session's `~/artifacts/<key>/` folder,
        verifying file existence on disk, deduplicating by realpath, and capping at 50 newest items."""
        if not valid_sid(sid):
            return []
        own_dir = self.artifacts_dir_for(sid)
        own = self._own_artifacts(sid)
        brain_dir = None
        if source is None:
            try:
                source, brain_dir = self._brain_dir_for(sid)
            except KeyError:
                pass
        elif source in DIRS:
            brain_dir = os.path.join(DIRS[source], "brain", sid)
        with self.lock:
            s = self.sessions.get(sid)
            base_cwd = (s.effective_cwd or s.cwd or HOME) if s is not None else HOME
        tool_meta = self._tool_artifacts_for(sid, source) if brain_dir else {}
        transcript_refs = self._extract_transcript_artifacts(sid, source=source)

        # realpath -> {"rel": str, "url": str, "seen_ts": float, "brain_rel": str | None}
        entries = {}

        def _rel_and_url(safe):
            if within_dir(own_dir, safe) is not None:
                rel = os.path.relpath(safe, os.path.realpath(own_dir)).replace(os.sep, "/")
                return rel, "/v1/sessions/%s/brain/%s" % (quote(sid, safe=""), quote(rel, safe="/")), rel
            if brain_dir and within_dir(brain_dir, safe) is not None:
                rel = os.path.relpath(safe, os.path.realpath(brain_dir)).replace(os.sep, "/")
                return rel, "/v1/sessions/%s/brain/%s" % (quote(sid, safe=""), quote(rel, safe="/")), rel
            if base_cwd and within_dir(base_cwd, safe) is not None:
                rel = os.path.relpath(safe, os.path.realpath(base_cwd)).replace(os.sep, "/")
            elif within_dir(HOME, safe) is not None:
                rel = "~/" + os.path.relpath(safe, os.path.realpath(HOME)).replace(os.sep, "/")
            else:
                rel = safe
            return rel, "/v1/fs%s" % quote(safe, safe="/"), None

        for rel, safe in own.items():
            real = os.path.realpath(safe)
            entries[real] = {
                "rel": rel,
                "url": "/v1/sessions/%s/brain/%s" % (quote(sid, safe=""), quote(rel, safe="/")),
                "seen_ts": 0.0,
                "brain_rel": rel,
            }
        for real, seen_ts in transcript_refs:
            if real in entries:
                entries[real]["seen_ts"] = max(entries[real]["seen_ts"], seen_ts)
            else:
                rel, url, brel = _rel_and_url(real)
                entries[real] = {"rel": rel, "url": url, "seen_ts": seen_ts, "brain_rel": brel}

        if not entries:
            with self.lock:
                if self.artifacts_by_session.get(sid):
                    self.artifacts_by_session[sid] = []
            return []

        approvals_changed = False
        out = []
        with self.lock:
            sess_approvals = dict(self.artifact_approvals.get(sid) or {})
        for safe, info in entries.items():
            try:
                st = os.stat(safe)
            except OSError:
                continue
            if st.st_size > BRAIN_MAX_BYTES:
                continue
            rel = info["rel"]
            file_meta = {}
            meta_path = safe + ".metadata.json"
            if os.path.isfile(meta_path):
                try:
                    with open(meta_path, "r", encoding="utf-8") as mf:
                        raw_meta = json.load(mf)
                    parsed = _parse_artifact_metadata(raw_meta)
                    if parsed:
                        file_meta = parsed
                except (OSError, ValueError):
                    pass
            tmeta = tool_meta.get(info["brain_rel"] or rel) or {}
            summary = file_meta.get("summary") or tmeta.get("summary") or ""
            updated_at = file_meta.get("updatedAt") or _iso_utc(st.st_mtime)
            if "userFacing" in file_meta:
                user_facing = bool(file_meta["userFacing"])
            elif "userFacing" in tmeta:
                user_facing = bool(tmeta["userFacing"])
            else:
                user_facing = True
            request_feedback = bool(tmeta.get("requestFeedback") or file_meta.get("requestFeedback"))
            rec = sess_approvals.get(rel)
            approved = False
            approved_at = None
            if isinstance(rec, dict) and rec.get("approvedAt") is not None:
                rec_mtime = float(rec.get("mtime") or 0.0)
                if abs(rec_mtime - st.st_mtime) < 1e-4:
                    approved = True
                    approved_at = rec.get("approvedAt")
                else:
                    sess_approvals.pop(rel, None)
                    approvals_changed = True
            sort_ts = max(float(info["seen_ts"] or 0.0), float(st.st_mtime or 0.0))
            out.append((sort_ts, {
                "id": rel,
                "name": os.path.basename(safe),
                "relPath": rel,
                "path": safe,
                "kind": _artifact_kind(safe),
                "summary": summary,
                "updatedAt": updated_at,
                "mtime": st.st_mtime,
                "size": st.st_size,
                "userFacing": user_facing,
                "requestFeedback": request_feedback,
                "approved": approved,
                "approvedAt": approved_at,
                "url": info["url"],
            }))
        out.sort(key=lambda pair: (-pair[0], pair[1]["relPath"]))
        final = [item for _, item in out[:50]]
        with self.lock:
            prev_list = self.artifacts_by_session.get(sid)
            if prev_list != final:
                self.artifacts_by_session[sid] = final
            else:
                final = prev_list
            if approvals_changed:
                if sess_approvals:
                    self.artifact_approvals[sid] = sess_approvals
                else:
                    self.artifact_approvals.pop(sid, None)
                try:
                    self._save_artifact_approvals()
                except OSError:
                    pass
        return final

    def session_artifacts(self, sid, refresh=True):
        if refresh:
            return self.scan_session_artifacts(sid)
        with self.lock:
            return list(self.artifacts_by_session.get(sid) or [])

    def emit_artifacts(self, quiet=False):
        with self.lock:
            sids = list(self.artifacts_by_session.keys())
        for sid in sids:
            arts = self.artifacts_by_session.get(sid) or []
            if arts is self._artifacts_obj_sent.get(sid):
                continue
            snap = json.dumps(arts, ensure_ascii=False, sort_keys=True)
            prev = self.artifacts_sent.get(sid)
            self._artifacts_obj_sent[sid] = arts
            if snap == prev:
                continue
            self.artifacts_sent[sid] = snap
            if quiet or (prev is None and not arts):
                continue
            EVENTS.emit("artifacts", session=sid, artifacts=arts)
            try:
                r2state.sync_artifacts(self.artifact_key_for(sid))
            except Exception:
                pass

    def artifact_detail(self, sid, rel_parts):
        source, safe, st, content_type, rel_str = self.resolve_brain_file(sid, rel_parts)
        arts = self.scan_session_artifacts(sid, source=source)
        summary = next((a for a in arts if a["relPath"] == rel_str), None)
        if summary is None:
            summary = {
                "id": rel_str,
                "name": os.path.basename(rel_str),
                "relPath": rel_str,
                "kind": _artifact_kind(rel_str),
                "summary": "",
                "updatedAt": _iso_utc(st.st_mtime),
                "mtime": st.st_mtime,
                "size": st.st_size,
                "userFacing": True,
                "requestFeedback": False,
                "approved": False,
                "approvedAt": None,
                "url": "/v1/sessions/%s/brain/%s" % (quote(sid, safe=""), quote(rel_str, safe="/")),
            }
        ext = os.path.splitext(safe)[1].lower()
        content = None
        if ext in BRAIN_TEXT_EXT:
            with open(safe, "r", encoding="utf-8", errors="replace") as f:
                content = f.read()
        return {"artifact": summary, "content": content, "mime": content_type}

    def artifact_feedback(self, sid, rel_parts, action, text=""):
        action = str(action or "").strip().lower()
        text = str(text or "").strip()
        if action not in ("proceed", "comment"):
            raise ValueError("action must be 'proceed' or 'comment'")
        if action == "comment" and not text:
            raise ValueError("comment text is required")
        source, safe, st, _, rel_str = self.resolve_brain_file(sid, rel_parts)
        s = self.get(sid)
        if s.source != "cli":
            raise ReadOnly()

        mode = "message"
        sent_item = None
        answered_acp = False
        with self.lock:
            q = s.question
            has_slot = bool(q and q.get("id") in self.requests)
        if has_slot and q:
            options = q.get("options") or []
            questions = q.get("questions") or []
            if action == "proceed":
                if options:
                    pick = next(
                        (o for o in options if re.search(r"proceed|approve|allow|accept|yes", str(o.get("name") or o.get("id") or ""), re.I)),
                        options[0],
                    )
                    if pick and pick.get("id"):
                        answered_acp = self.drop_question(s, {"option": pick["id"]})
                elif questions:
                    first = questions[0]
                    val = text or "Proceed"
                    ans = {"answers": {first["other"]: val} if first.get("other") else {first["key"]: val}}
                    answered_acp = self.drop_question(s, ans)
            elif action == "comment" and questions:
                first = questions[0]
                ans = {"answers": {first["other"]: text} if first.get("other") else {first["key"]: text}}
                answered_acp = self.drop_question(s, ans)

        if answered_acp:
            mode = "acp"
        else:
            if action == "proceed":
                msg = "Proceed" if not text else ("Proceed\n\n%s" % text)
            else:
                msg = "Feedback on %s:\n%s" % (rel_str, text)
            sent_item = self.send(s, msg)

        if action == "proceed":
            with self.lock:
                self.artifact_approvals.setdefault(sid, {})[rel_str] = {
                    "approvedAt": now(),
                    "mtime": st.st_mtime,
                }
                self._save_artifact_approvals()

        arts = self.scan_session_artifacts(sid, source=source)
        self.emit_artifacts(quiet=False)
        updated = next((a for a in arts if a["relPath"] == rel_str), None)
        out = {"ok": True, "mode": mode, "artifact": updated}
        if sent_item is not None:
            out["item"] = sent_item
        return out

    def scan(self):
        """Refresh session artifacts Antigravity keeps in brain/, skipping unchanged idle sessions."""
        for source, root in DIRS.items():
            brain = os.path.join(root, "brain")
            try:
                convs = os.listdir(brain)
            except OSError:
                continue
            for conv in convs:
                if not valid_sid(conv):
                    continue
                with self.lock:
                    s = self.sessions.get(conv)
                    db_id = id(s.db_items) if s is not None else 0
                    db_len = len(s.db_items) if s is not None else 0
                    app_rec = self.artifact_approvals.get(conv)
                    app_id = id(app_rec) if app_rec is not None else 0
                own_dir = self.artifacts_dir_for(conv)
                brain_dir = os.path.join(brain, conv)
                stamp = (db_id, db_len, _file_stamp(own_dir), _file_stamp(brain_dir), app_id)
                if self._artifact_scan_stamps.get(conv) == stamp:
                    continue
                self.scan_session_artifacts(conv, source=source)
                self._artifact_scan_stamps[conv] = stamp


# swarmd sends the notifications (swarmd/src/push.ts) with the one key and the devices it keeps, and makes the badge
# from every machine's unread count; a runner linked to it hands over each push it decides on, built as APNs wants it.
# Set when the link starts. When swarmd cannot be reached the runner sends it itself, if this machine has a key.
PUSH_VIA_SWARMD = False
PUSHES = queue.Queue(maxsize=1000)


def swarmd_push(job):
    """The body of POST /sync/push for one of Store's dispatch jobs."""
    if job.get("kind") == "alert":
        payload = apns.build_alert_payload(
            title=job["title"], body=job["body"], subtitle=job.get("subtitle"), thread_id=job.get("thread_id"),
            category=job.get("category"), interruption_level=job.get("interruption_level", "active"),
            badge=job.get("badge"), user_info=job.get("user_info"))
        return {"push_type": "alert", "priority": "10", "collapse_id": job.get("collapse_id"), "payload": payload,
                "session": job.get("session_id"), "badge": job.get("badge")}
    sid = job["session_id"]
    primary = str(sid[0] if isinstance(sid, (list, tuple)) and sid else sid)
    payload = apns.build_background_clear_payload(session_id=sid, badge=job.get("badge"), extra_session_ids=job.get("extra_session_ids"))
    return {"push_type": "background", "priority": "5", "collapse_id": "clear-%s" % primary, "payload": payload,
            "session": primary, "badge": job.get("badge")}


def push_loop():
    while not SHUTTING_DOWN.is_set():
        job = PUSHES.get()
        if SHUTTING_DOWN.is_set():
            return
        body = swarmd_push(job)
        try:
            answer = shared.swarmd("push", body, timeout=30, retries=1)
            log("push via swarmd", body["push_type"], body.get("collapse_id") or "", "sent %s of %s" % (answer.get("sent"), answer.get("devices")))
            TELEMETRY.record("push_swarmd", session=body.get("session"), push_type=body["push_type"], sent=answer.get("sent"))
        except Exception as e:
            log("push via swarmd failed:", repr(e)[:200])
            TELEMETRY.record("push_swarmd_error", session=body.get("session"), reason=repr(e)[:200])


class ReadOnly(Exception):
    pass


class ForbiddenError(Exception):
    pass


class BodyTooLarge(Exception):
    pass


class BodyTimeout(Exception):
    pass


SETTINGS_LOCK = threading.Lock()


STORE = Store()
ACP = AcpPool(STORE.on_notify, STORE.on_request)


class ClaudePool:
    """One claude-agent-acp process per configured Claude Code account (kept by agyhost.py so it
    outlives a runner restart). Started on first use; stopped independently when its sessions are idle."""

    IDLE = 1800
    WORKTREE_IDLE = 600
    QUIET = 120  # how long its conversations must have been still before a host on the wrong account is restarted

    def __init__(self):
        self.lock = threading.Lock()
        self.by_account = {}
        self.ready = _ClaudeReady(self)

    def get(self, account=None, adopted=False):
        hit = claude_account_find(account)
        if hit is None:
            raise AcpError("Claude Code account %s is not configured on this machine; refusing to fall back to default" % account)
        aid = hit["id"]
        with self.lock:
            a = self.by_account.get(aid)
            if a is not None and a.handing_off():
                return a
            if a is None or a.stopped:
                if SHUTTING_DOWN.is_set():
                    raise AcpDetached("the runner is shutting down")
                a = self.by_account[aid] = Acp(STORE.on_notify, STORE.on_request, cwd=HOME, kind="claude",
                                               account=aid, adopted=adopted)
                a.start()
            a.used = now()
            return a

    def detach_all(self):
        with self.lock:
            items = list(self.by_account.values())
        for a in items:
            a.detach()

    def ready_for(self, account=None):
        aid = claude_account_by_id(account)["id"]
        a = self.by_account.get(aid)
        return a is None or a.ready.is_set()

    def start(self):
        for acc in claude_accounts():
            sock = acp_connect(claude_socket(acc["id"]))
            if sock is not None:  # left running by the previous runner: take it over
                sock.close()
                self.get(acc["id"], adopted=True)
        threading.Thread(target=self._reap, daemon=True).start()

    def _reap(self):
        while not SHUTTING_DOWN.is_set():
            time.sleep(60)
            if SHUTTING_DOWN.is_set():
                return
            try:
                with self.lock:
                    items = list(self.by_account.items())
                for aid, a in items:
                    if a is not None and not a.stopped and a.wrong_account() and STORE.claude_idle(self.QUIET, account=aid):
                        # A runner restart takes over the host it finds; one started before the account list changed
                        # stays on the old account until it is started again, which only happens here.
                        log("claude acp on another account, restarting", aid, a.account_dir or "default slot")
                        TELEMETRY.record("claude_account_restart", account=aid)
                        a.restart()
                        continue
                    if a is None or a.stopped or now() - a.used < self.IDLE or not STORE.claude_idle(self.IDLE, account=aid):
                        continue
                    log("claude acp idle, stopping", aid)
                    removed = False
                    with self.lock:
                        if self.by_account.get(aid) is a:
                            del self.by_account[aid]
                            removed = True
                    if not removed:
                        continue
                    with STORE.lock:
                        for other in STORE.sessions.values():
                            if other.source == "claude" and other.loaded_in == aid and getattr(other, "loaded_host", None) in (None, a):
                                other.loaded = False
                    a.stop()
            except Exception:
                log("claude reap failed", traceback.format_exc())


class _ClaudeReady:
    def __init__(self, pool):
        self.pool = pool

    def is_set(self):
        return all(a is None or a.ready.is_set() for a in list(self.pool.by_account.values()))


class CodexPool:
    """One codex-acp process per configured Codex account (kept by agyhost.py across runner restarts)."""

    IDLE = 1800
    QUIET = 120

    def __init__(self):
        self.lock = threading.Lock()
        self.by_account = {}

    def get(self, account=None, adopted=False):
        hit = codex_engine.codex_account_find(account)
        if hit is None:
            raise AcpError("Codex account %s is not configured on this machine; refusing to fall back to default" % account)
        aid = hit["id"]
        with self.lock:
            a = self.by_account.get(aid)
            if a is not None and a.handing_off():
                return a
            if a is None or a.stopped:
                if SHUTTING_DOWN.is_set():
                    raise AcpDetached("the runner is shutting down")
                a = self.by_account[aid] = Acp(STORE.on_notify, STORE.on_request, cwd=HOME, kind="codex",
                                               account=aid, adopted=adopted)
                a.start()
            a.used = now()
            return a

    def detach_all(self):
        with self.lock:
            items = list(self.by_account.values())
        for a in items:
            a.detach()

    def ready_for(self, account=None):
        acc = codex_engine.codex_account_by_id(account)
        aid = acc["id"] if acc else (account or "codex")
        a = self.by_account.get(aid)
        return a is None or a.ready.is_set()

    def start(self):
        for acc in codex_engine.codex_accounts():
            sock = acp_connect(codex_engine.codex_socket(acc["id"]))
            if sock is not None:
                sock.close()
                self.get(acc["id"], adopted=True)
        threading.Thread(target=self._reap, daemon=True).start()

    def _reap(self):
        while not SHUTTING_DOWN.is_set():
            time.sleep(60)
            if SHUTTING_DOWN.is_set():
                return
            try:
                with self.lock:
                    items = list(self.by_account.items())
                for aid, a in items:
                    if a is not None and not a.stopped and a.wrong_account() and STORE.codex_idle(self.QUIET, account=aid):
                        log("codex acp on another account, restarting", aid, a.codex_home or "default")
                        a.restart()
                        continue
                    if a is not None and not a.stopped and a.codex_auth_mtime and STORE.codex_idle(10, account=aid):
                        acc_cur = codex_engine.codex_account_by_id(aid)
                        auth_p = os.path.join((acc_cur or {}).get("dir") or codex_engine.CODEX_SHARED, "auth.json")
                        try:
                            cur_m = os.path.getmtime(auth_p)
                        except OSError:
                            cur_m = 0.0
                        if cur_m and cur_m > a.codex_auth_mtime:
                            log("codex auth.json refreshed, restarting idle host", aid)
                            a.codex_auth_mtime = cur_m
                            a.restart()
                            continue
                    if a is None or a.stopped or now() - a.used < self.IDLE or not STORE.codex_idle(self.IDLE, account=aid):
                        continue
                    log("codex acp idle, stopping", aid)
                    removed = False
                    with self.lock:
                        if self.by_account.get(aid) is a:
                            del self.by_account[aid]
                            removed = True
                    if not removed:
                        continue
                    with STORE.lock:
                        for other in STORE.sessions.values():
                            if other.source == "codex" and other.loaded_in == aid and getattr(other, "loaded_host", None) in (None, a):
                                other.loaded = False
                    a.stop()
            except Exception:
                log("codex reap failed", traceback.format_exc())


CLAUDE = ClaudePool()
CODEX = CodexPool()
AGY_UPDATER = AgyUpdater()


# --- HTTP -----------------------------------------------------------------------------------


# agy's own settings.json: the keys worth changing from a phone, with the defaults agy documents
# (https://antigravity.google/docs/cli/reference.md). Other keys in the file are left alone.
SETTINGS_FILE = os.path.join(DIRS["cli"], "settings.json")
SETTINGS = [
    {"key": "agentMode", "label": "Agent Mode", "default": "auto", "options": [
        {"value": "", "label": "Default"}, {"value": "accept-edits", "label": "Accept Edits"},
        {"value": "auto", "label": "Auto"}, {"value": "plan", "label": "Plan"}]},
    {"key": "toolPermission", "label": "Tool Permission", "default": "request-review", "options": [
        {"value": "request-review", "label": "Request Review"},
        {"value": "proceed-in-sandbox", "label": "Proceed in Sandbox"},
        {"value": "always-proceed", "label": "Always Proceed"}]},
    {"key": "artifactReviewPolicy", "label": "Plan Review", "default": "asks-for-review", "options": [
        {"value": "asks-for-review", "label": "Ask for Review"}, {"value": "agent-decides", "label": "Agent Decides"},
        {"value": "always-proceed", "label": "Always Proceed"}]},
    {"key": "queuedMessages", "label": "Message While Working", "default": "send-immediately", "options": [
        {"value": "send-immediately", "label": "Steer"}, {"value": "queue", "label": "Queue"}]},
    {"key": "useG1Credits", "label": "Use AI Credits After Quota", "default": False},
    {"key": "allowNonWorkspaceAccess", "label": "Access Outside Workspace", "default": False},
    {"key": "enableTerminalSandbox", "label": "Terminal Sandbox", "default": False},
]


def read_settings_file():
    try:
        with open(SETTINGS_FILE) as f:
            data = json.load(f)
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def steering():
    """A message sent while the agent works interrupts it (the default here) instead of waiting its turn."""
    return read_settings_file().get("queuedMessages", "send-immediately") != "queue"


def agy_steers():
    """agy's own setting: send-immediately makes a prompt that arrives mid-turn steer that turn."""
    return read_settings_file().get("queuedMessages") == "send-immediately"


def settle_queued_messages():
    """agy defaults to queue while the runner defaults to steer: write the runner's default down so agy agrees."""
    data = read_settings_file()
    if os.path.exists(SETTINGS_FILE) and "queuedMessages" not in data:
        write_settings({"queuedMessages": "send-immediately"})


AGY_CONFIG = os.path.join(HOME, ".gemini", "config", "config.json")


def plugins():
    """Installed agy plugins, read from their folders and agy's config.json (a plugin without an entry is enabled).
    `agy plugin list` gives the same answer but takes 1.3 s, which made the Tools page lag (2026-12-03)."""
    conf = (pluginstats._read_json(AGY_CONFIG, {}) or {}).get("plugins") or {}
    out = []
    for p in sorted(glob.glob(os.path.join(PLUGINS_DIR, "*", "plugin.json"))):
        root = os.path.dirname(p)
        name = os.path.basename(root)
        meta = pluginstats._read_json(p, {}) or {}
        mcp = (pluginstats._read_json(os.path.join(root, "mcp_config.json"), {}) or {}).get("mcpServers") or {}
        out.append({"name": name, "version": meta.get("version") or "",
                    "enabled": (conf.get(name) or {}).get("enabled", True) is not False,
                    "skills": len(glob.glob(os.path.join(root, "skills", "*", "SKILL.md"))), "mcp": len(mcp)})
    return out


def plugins_enabled():
    """{plugin: enabled}."""
    return {p["name"]: p["enabled"] for p in plugins()}


PLUGIN_STATS = pluginstats.PluginStats(os.path.join(STATE, "plugins.db"), list(DIRS.values()), with_db, Msg,
                                       plugins_enabled)
AGENT_USE = agentuse.AgentUse(os.path.join(STATE, "usage.db"), list(DIRS.values()), with_db, Msg,
                              lambda *a, **k: _call_unit_cost(*a, **k))


def agent_usage(days):
    """Runtime > Usage: each conversation's metered cost and plugin calls over the window (agentuse.py)."""
    with STORE.lock:
        titles = {sid: s.title for sid, s in STORE.sessions.items()}
    return {"days": days, "agents": AGENT_USE.agents(days, PLUGIN_STATS.by_conversation(agentuse.day_start(days)), titles)}


def memory_api(path, body=None, query=""):
    """The App's Wiki page, served from the shared Git Wiki checkout."""
    root = Path(HOME) / "personal-wiki"
    if not (root / ".git").is_dir():
        raise ValueError("No Git Wiki at ~/personal-wiki on this machine")
    try:
        return wiki.api(root, path, body, query)
    except wiki.Conflict as exc:
        raise ConflictError(str(exc)) from exc


class ConflictError(Exception):
    pass


class Busy(AcpError):
    """Refused for now: the conversation is still at work (a turn, queued input, or a background task holding the
    prompt open). Answered with 503 so the board backs off and tries again instead of failing the turn."""


def set_plugin(name, enabled):
    if not os.path.isfile(os.path.join(PLUGINS_DIR, os.path.basename(name), "plugin.json")):
        raise KeyError(name)
    r = subprocess.run([AGY[0], "plugin", "enable" if enabled else "disable", name], env=ENV, capture_output=True,
                       text=True, timeout=30)
    if r.returncode:
        raise ValueError((r.stderr or r.stdout).strip()[:200])
    log("plugin", name, "enabled" if enabled else "disabled")


REPORTS = os.path.join(STATE, "reports")


def save_report(body):
    """A bug report from the app (BugReport.swift): the screenshot, the app's and its pages' last seconds, what swarmd
    saw (`hub`, added on the way) and the runner's own, all saved in ~/.local/share/agentix/reports/<id>/ with one
    merged timeline (timeline.txt) to read first."""
    try:
        t = float(body.get("t") or now())
    except (TypeError, ValueError):
        t = now()
    device = re.sub(r"[^a-z0-9-]", "", str(body.get("device") or "app").lower())[:20] or "app"
    rid = str(body.get("id") or "") or "%s-%s" % (time.strftime("%Y%m%d-%H%M%S", time.localtime(t)), device)
    rid = re.sub(r"[^A-Za-z0-9_-]", "", rid)[:60]
    folder = os.path.join(REPORTS, rid)
    os.makedirs(folder, exist_ok=True)
    shot = body.pop("screenshot", None)
    if shot:
        try:
            with open(os.path.join(folder, "screenshot.jpg"), "wb") as f:
                f.write(base64.b64decode(shot))
        except (binascii.Error, ValueError):
            pass
    since, until = t - 20, t + 3
    body["runner"] = {
        "pid": os.getpid(), "started": STARTED, "uptime_s": round(now() - STARTED),
        "acp_ready": ACP.ready.is_set(), "boot": EVENTS.boot, "seq": EVENTS.seq, "threads": threading.active_count(),
        "recent": [dict(d, t=round(ts, 3), kind=k) for ts, k, d in list(RECENT) if since <= ts <= until],
        "telemetry": TELEMETRY.query({"since": [str(since)], "until": [str(until)], "limit": ["3000"]}),
    }
    with open(os.path.join(folder, "report.json"), "w") as f:
        json.dump(body, f, ensure_ascii=False, indent=1, default=str)
    with open(os.path.join(folder, "timeline.txt"), "w") as f:
        f.write(report_timeline(body, t))
    log("bug report", rid, (body.get("note") or "")[:80])
    return {"id": rid, "path": folder}


def report_timeline(body, t):
    """Every source of a report on one clock, one event per line, newest last."""
    rows = []

    def add(src, events, keep=lambda e: True):
        for e in events or []:
            if not isinstance(e, dict) or not keep(e):
                continue
            try:
                ts = float(e.get("t"))
            except (TypeError, ValueError):
                continue
            rest = {k: v for k, v in e.items() if k not in ("t", "kind", "src") and v not in (None, "", [], {})}
            rows.append((ts, str(e.get("src") or src), str(e.get("kind")), rest))

    add("app", body.get("app"))
    for page in body.get("web") or []:
        if isinstance(page, dict) and isinstance(page.get("trace"), dict):
            add("web:%s" % page.get("name"), page["trace"].get("events"))
    add("hub", (body.get("hub") or {}).get("events"))
    runner = body.get("runner") or {}
    add("runner", runner.get("recent"))
    # From before this runner started (a restart inside the window), only the stored telemetry has the runner's side.
    started = runner.get("started") or 0
    add("runner", runner.get("telemetry"), lambda e: float(e.get("t") or 0) < started and not re.search(r"/(app|web)$", str(e.get("src"))))
    rows.append((t, "report", "REPORT", {}))
    rows.sort(key=lambda r: r[0])
    head = ["Bug report %s, %s build %s" % (time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(t)), body.get("device"),
                                           body.get("build")),
            "Note: %s" % (body.get("note") or "(none)"),
            "Context: %s" % json.dumps(body.get("context") or {}, ensure_ascii=False, default=str),
            "Runner: pid %s, up %ss" % (runner.get("pid"), runner.get("uptime_s")),
            "Files: screenshot.jpg; report.json has everything, each page's layout at the moment under web[].trace.now", ""]
    lines = []
    for ts, src, kind, rest in rows:
        stamp = time.strftime("%H:%M:%S", time.localtime(ts)) + ".%03d" % int((ts % 1) * 1000)
        lines.append("%s %+7.2fs %-14s %-16s %s" % (stamp, ts - t, src[:14], kind[:16],
                                                   json.dumps(rest, ensure_ascii=False, default=str)[:600]))
    return "\n".join(head + lines) + "\n"


def agy_version():
    try:
        return subprocess.run([AGY[0], "--version"], env=ENV, capture_output=True, text=True, timeout=10).stdout.strip()
    except (OSError, subprocess.SubprocessError):
        return ""


def settings():
    data = read_settings_file()
    rows = [dict(d, value=data.get(d["key"], d["default"])) for d in SETTINGS]
    if STORE.models:
        # the runner's own: the model a new conversation starts with.
        rows.insert(0, {"key": "defaultModel", "label": "Default Model", "value": STORE.default_model or "",
                        "options": [{"value": m["id"], "label": m.get("name") or m["id"]} for m in STORE.models]})
    return {"version": agy_version(), "trusted": data.get("trustedWorkspaces") or [], "settings": rows,
            "plugins": plugins()}


def write_settings(body):
    known = {d["key"]: d for d in SETTINGS}
    with SETTINGS_LOCK:
        data = read_settings_file()
        model = body.get("defaultModel")
        if model and model in [m["id"] for m in STORE.models or []]:
            STORE.default_model = model
            _atomic_write_json(MODELS_CACHE, {"models": STORE.models, "model": model})
        for key, value in body.items():
            d = known.get(key)
            if not d:
                continue
            if "options" in d:
                if value not in [o["value"] for o in d["options"]]:
                    raise ValueError("%s: unknown value %r" % (key, value))
            else:
                value = bool(value)
            data[key] = value
        _atomic_write_json(SETTINGS_FILE, data, trailing_newline=True, indent=2, ensure_ascii=False)
    log("settings written", sorted(k for k in body if k in known))


def app_prefs():
    """Cached copy of swarmd's shared app prefs (`app-prefs.json`); swarmd owns validation."""
    try:
        with open(APP_PREFS_FILE, encoding="utf-8") as f:
            data = json.load(f)
    except (OSError, ValueError):
        return {}
    return {k: v for k, v in data.items() if k != "appearance"} if isinstance(data, dict) else {}


def write_app_prefs(body):
    """Store shared app prefs pushed from swarmd (device-local `appearance` is never persisted)."""
    if not isinstance(body, dict):
        return app_prefs()
    with SETTINGS_LOCK:
        before = app_prefs()
        data = dict(before)
        for key, value in body.items():
            if key != "appearance":
                data[key] = value
        if data == before:
            return data
        _atomic_write_json(APP_PREFS_FILE, data)
    with STORE.lock:
        STORE.list_sent = None
        STORE._emit_list_locked()
    return data


# One view of everything the app lets the user set, for the board's `settings` tool (swarmd carries it here):
# GET /v1/control lists it, POST /v1/control {key, value} changes one.

def control():
    data = settings()
    rows = []
    for r in data["settings"]:
        row = {"key": r["key"], "group": "Agents", "label": r["label"], "value": r["value"]}
        if r.get("options"):
            row["options"] = [o["value"] for o in r["options"]]
        rows.append(row)
    for p in data["plugins"]:
        rows.append({"key": "plugin:%s" % p["name"], "group": "Plugins", "label": p["name"], "value": p["enabled"]})
    for target, label in INSTRUCTION_LABELS:
        rows.append({"key": "instructions:%s" % target, "group": "Instructions",
                     "label": "%s (%s)" % (label, _instruction_file(target)),
                     "value": instructions(target)["text"]})
    for r in rules()["rules"]:
        rows.append({"key": "rule:%s" % r["name"], "group": "Instructions", "label": "Antigravity rule (%s)" % r["trigger"],
                     "value": rule(r["name"])["body"]})
    for it in _scan_ground_truth_rules():
        if it["key"].startswith("claude-rule:"):
            rows.append({"key": it["key"], "group": "Instructions", "label": "Claude rule (%s)" % it["path"],
                         "value": it["text"]})
        elif it["key"].startswith("codex-rule:"):
            rows.append({"key": it["key"], "group": "Instructions", "label": "Codex rule (%s)" % it["path"],
                         "value": it["text"]})
    return {"settings": rows}


def write_control(key, value):
    """Changes one setting the way the app's own control for it does. Returns the row as it is now."""
    key = (key or "").strip()
    if key == "defaultModel":
        if value not in [m["id"] for m in STORE.models or []]:
            raise ValueError("defaultModel must be one of %s" % ", ".join(m["id"] for m in STORE.models or []))
        write_settings({key: value})
    elif key in {d["key"] for d in SETTINGS}:
        write_settings({key: value})
    elif key.startswith("plugin:"):
        set_plugin(key[len("plugin:"):], bool(value))
    elif key.startswith("instructions:"):
        target = key[len("instructions:"):]
        try:
            write_instructions({"text": value if isinstance(value, str) else ""}, target=target)
        except ValueError as e:
            if str(e).startswith("unknown instructions target"):
                raise KeyError(key)
            raise
        key = "instructions:%s" % target.strip().lower()
    elif key.startswith("rule:"):
        name = key[len("rule:"):]
        if not isinstance(value, str) or not value.strip():
            delete_rule(name)
            return {"key": key, "value": None}
        exists = os.path.isfile(_rule_path(name)[1])
        write_rule(name, {"body": value, "create": not exists})
        key = "rule:%s" % _rule_path(name)[0]
    elif key.startswith(("claude-rule:", "codex-rule:")):
        prefix, raw_rel = key.split(":", 1)
        norm_rel = (_claude_rule_path if prefix == "claude-rule" else _codex_rule_path)(raw_rel)[0]
        norm_key = "%s:%s" % (prefix, norm_rel)
        if not isinstance(value, str) or not value.strip():
            delete_instruction_rule(norm_key)
            return {"key": norm_key, "value": None}
        rec = write_instructions({"text": value}, target=norm_key)
        key = rec["key"]
    else:
        raise KeyError(key)
    return next((r for r in control()["settings"] if r["key"] == key), {"key": key, "value": None})


# Global instructions & rules:
# - agentix:    ~/AGENTS.md (shared by Antigravity, Claude Code via ~/CLAUDE.md, and Codex via ~/.codex/AGENTS.md)
# - principles: ~/PRINCIPLES.md (shared core working principles via plugin rule, ~/.claude/rules/principles.md, and Codex ACP systemPrompt)
# - gemini:     ~/.gemini/AGENTS.md (read only by Antigravity, re-read each turn)
# - claude:     ~/.claude/CLAUDE.md (read only by Claude Code)
# - codex:      ~/.codex/CODEX.md (read only by Codex via ACP systemPrompt, alongside ~/.codex/rules/**/*.md)
INSTRUCTIONS_FILE = os.path.join(HOME, ".gemini", "AGENTS.md")
AGENTIX_INSTRUCTIONS_FILE = os.path.join(HOME, "AGENTS.md")
PRINCIPLES_INSTRUCTIONS_FILE = os.path.join(HOME, "PRINCIPLES.md")
CLAUDE_INSTRUCTIONS_FILE = os.path.join(HOME, ".claude", "CLAUDE.md")
CLAUDE_RULES_DIR = os.path.join(HOME, ".claude", "rules")
CODEX_AGENTS_FILE = os.path.join(HOME, ".codex", "AGENTS.md")
CODEX_INSTRUCTIONS_FILE = os.path.join(HOME, ".codex", "CODEX.md")
CODEX_RULES_DIR = os.path.join(HOME, ".codex", "rules")
INSTRUCTIONS_MAX = 24000  # agy truncates a rule file past this many bytes
CLAUDE_INSTRUCTIONS_MAX = 200000  # safety cap for Claude-only / Codex-only rule files
INSTRUCTION_LABELS = (
    ("agentix", "Shared instructions for all Agentix agents"),
    ("principles", "Core working principles for all Agentix agents"),
    ("gemini", "Instructions every Gemini / Antigravity agent reads"),
    ("claude", "Instructions every Claude Code agent reads"),
    ("codex", "Instructions every Codex agent reads"),
)


LOCAL_FILE_MAX = 2 * 1024 * 1024
LOCAL_FILE_LIMIT_CAP = 4 * 1024 * 1024
LOCAL_DIR_MAX_ENTRIES = 500
ARCHIVE_MAX_ENTRIES = 500
for _ext, _type in (
    (".heic", "image/heic"), (".heif", "image/heif"), (".webp", "image/webp"), (".avif", "image/avif"),
    (".md", "text/markdown"), (".markdown", "text/markdown"), (".tsv", "text/tab-separated-values"),
    (".jsonl", "application/x-ndjson"), (".ndjson", "application/x-ndjson"),
    (".yaml", "text/yaml"), (".yml", "text/yaml"), (".toml", "application/toml"),
    (".m4a", "audio/mp4"), (".m4v", "video/x-m4v"), (".flac", "audio/flac"), (".aac", "audio/aac"),
    (".docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"),
    (".xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"),
    (".pptx", "application/vnd.openxmlformats-officedocument.presentationml.presentation"),
    (".epub", "application/epub+zip"),
):
    mimetypes.add_type(_type, _ext)  # absent from the stdlib table on some Pythons; /v1/fs serves them


def _is_archive_path(path):
    low = path.lower()
    return low.endswith((".zip", ".tar", ".tar.gz", ".tgz", ".tar.bz2", ".tbz2", ".tar.xz", ".txz"))


def _legacy_durable_to_artifacts(path):
    """Transparently maps historical ~/durable/... paths to ~/artifacts/... when the legacy path is absent."""
    m = re.match(r"^(/+(?:home|Users)/[^/]+)/durable(?:/(.*))?$", path)
    if not m:
        return None
    rest = m.group(2)
    return "%s/artifacts/%s" % (m.group(1), rest) if rest else "%s/artifacts" % m.group(1)


def _normalize_local_path(raw):
    path = (raw or "").strip()
    if path.lower().startswith("file://"):
        path = unquote(urlparse(path).path)
    if not path:
        raise ValueError("path is required")
    expanded = os.path.expanduser(path)
    resolved = os.path.realpath(expanded)
    if not os.path.exists(resolved):
        alt = _legacy_durable_to_artifacts(expanded)
        if alt and os.path.exists(alt):
            return os.path.realpath(alt)
    return resolved


def _dir_listing(path):
    """Directory entries for `file:///path/to/dir` browsing: folders first, then files by name."""
    entries = []
    truncated = False
    try:
        with os.scandir(path) as it:
            raw_items = []
            for de in it:
                if de.name == ".DS_Store":
                    continue
                try:
                    st = de.stat(follow_symlinks=True)
                    is_dir = os.path.isdir(de.path)
                except OSError:
                    st = None
                    is_dir = False
                raw_items.append((de.name, de.path, is_dir, st))
    except OSError as e:
        raise ValueError(str(e))
    raw_items.sort(key=lambda x: (0 if x[2] else 1, x[0].lower()))
    if len(raw_items) > LOCAL_DIR_MAX_ENTRIES:
        raw_items = raw_items[:LOCAL_DIR_MAX_ENTRIES]
        truncated = True
    for name, full, is_dir, st in raw_items:
        entries.append({
            "name": name,
            "path": full,
            "is_dir": is_dir,
            "size": 0 if is_dir or not st else st.st_size,
            "modified": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(st.st_mtime)) if st else "",
            "mime": "inode/directory" if is_dir else (mimetypes.guess_type(name)[0] or "application/octet-stream"),
        })
    st_dir = os.stat(path)
    return {
        "path": path,
        "name": os.path.basename(path) or "/",
        "size": 0,
        "modified": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(st_dir.st_mtime)),
        "mime": "inode/directory",
        "is_dir": True,
        "binary": False,
        "truncated": False,
        "text": "",
        "entries": entries,
        "entries_truncated": truncated,
    }


def _count_newlines_before(path, byte_offset):
    """Counts newlines before `byte_offset` so chunked views display accurate 1-based line numbers
    for files up to 64 MB; larger files fall back to None."""
    if byte_offset <= 0:
        return 1
    if byte_offset > 64 * 1024 * 1024:
        return None
    count = 1
    remaining = byte_offset
    with open(path, "rb") as f:
        while remaining > 0:
            chunk = f.read(min(1024 * 1024, remaining))
            if not chunk:
                break
            count += chunk.count(b"\n")
            remaining -= len(chunk)
    return count


def local_file(raw, offset=0, limit=None, tail=False):
    """A file or directory anywhere on this machine, read for a `file://` link: directory entries,
    text (with optional chunked offset/limit/tail), or metadata for binary/archive files."""
    path = _normalize_local_path(raw)
    if os.path.isdir(path):
        return _dir_listing(path)
    if not os.path.isfile(path):
        raise KeyError(path)
    size = os.path.getsize(path)
    lim = LOCAL_FILE_MAX if limit is None else max(4096, min(int(limit), LOCAL_FILE_LIMIT_CAP))
    off = max(0, int(offset or 0))
    if tail:
        off = max(0, size - lim)
    elif off > size:
        off = size

    meta = {
        "path": path,
        "name": os.path.basename(path),
        "size": size,
        "modified": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(os.path.getmtime(path))),
        "mime": mimetypes.guess_type(path)[0] or "application/octet-stream",
        "is_dir": False,
        "archive": _is_archive_path(path),
    }

    with open(path, "rb") as f:
        head = f.read(8192)
        if b"\0" in head:
            return {**meta, "binary": True, "truncated": False, "text": "", "offset": 0,
                    "next_offset": 0, "has_prev": False, "has_more": False}
        f.seek(off)
        data = f.read(lim + 1)

    has_more = (off + len(data)) < size or len(data) > lim
    if len(data) > lim:
        data = data[:lim]

    # When starting mid-file (tail or next chunk), advance past a split first line so lines stay whole.
    start_off = off
    if start_off > 0:
        nl = data.find(b"\n")
        if 0 <= nl < len(data) - 1:
            data = data[nl + 1:]
            start_off += nl + 1

    # When more bytes follow, trim a trailing incomplete line so chunk stitching never splits a line.
    if has_more:
        last_nl = data.rfind(b"\n")
        if last_nl > 0:
            data = data[:last_nl + 1]

    next_off = min(size, start_off + len(data))
    has_more = next_off < size
    has_prev = start_off > 0
    truncated = has_prev or has_more
    text = data.decode("utf-8", errors="replace")
    line_start = _count_newlines_before(path, start_off)
    return {
        **meta,
        "binary": False,
        "truncated": truncated,
        "text": text,
        "offset": start_off,
        "next_offset": next_off,
        "has_prev": has_prev,
        "has_more": has_more,
        "line_start": line_start,
    }


def _safe_archive_member(name):
    norm = (name or "").replace("\\", "/").lstrip("/")
    if not norm:
        return None
    parts = [p for p in norm.split("/") if p]
    if not parts or any(p in (".", "..") for p in parts):
        return None
    return "/".join(parts)


def archive_info(raw, member=None):
    """Read-only listing or single-member extraction for .zip / .tar(.gz/.bz2/.xz) archives."""
    path = _normalize_local_path(raw)
    if not os.path.isfile(path) or not _is_archive_path(path):
        raise KeyError(path)
    low = path.lower()
    is_zip = low.endswith(".zip")

    if member:
        target = _safe_archive_member(member)
        if not target:
            raise ValueError("invalid archive member")
        if is_zip:
            with zipfile.ZipFile(path, "r") as zf:
                info = next((i for i in zf.infolist() if _safe_archive_member(i.filename) == target and not i.is_dir()), None)
                if not info:
                    raise KeyError(target)
                with zf.open(info, "r") as f:
                    data = f.read(LOCAL_FILE_MAX + 1)
                size = info.file_size
        else:
            with tarfile.open(path, "r:*") as tf:
                info = next((m for m in tf.getmembers() if _safe_archive_member(m.name) == target and m.isfile()), None)
                if not info:
                    raise KeyError(target)
                f = tf.extractfile(info)
                if f is None:
                    raise KeyError(target)
                data = f.read(LOCAL_FILE_MAX + 1)
                size = info.size
        truncated = len(data) > LOCAL_FILE_MAX
        data = data[:LOCAL_FILE_MAX]
        mime = mimetypes.guess_type(target)[0] or "application/octet-stream"
        binary = b"\0" in data[:8192]
        text = "" if binary else data.decode("utf-8", errors="replace")
        if truncated and not binary:
            text = text[:text.rfind("\n") + 1] or text
        return {
            "path": "%s!/%s" % (path, target),
            "archive_path": path,
            "member": target,
            "name": os.path.basename(target),
            "size": size,
            "mime": mime,
            "binary": binary,
            "truncated": truncated,
            "text": text,
        }

    entries = []
    truncated = False
    if is_zip:
        with zipfile.ZipFile(path, "r") as zf:
            for info in zf.infolist():
                clean = _safe_archive_member(info.filename)
                if not clean or clean.startswith("__MACOSX/") or os.path.basename(clean) == ".DS_Store":
                    continue
                entries.append({
                    "name": os.path.basename(clean),
                    "path": clean,
                    "is_dir": info.is_dir(),
                    "size": info.file_size,
                    "compressed_size": info.compress_size,
                    "mime": "inode/directory" if info.is_dir() else (mimetypes.guess_type(clean)[0] or "application/octet-stream"),
                })
    else:
        with tarfile.open(path, "r:*") as tf:
            for m in tf.getmembers():
                clean = _safe_archive_member(m.name)
                if not clean or os.path.basename(clean) == ".DS_Store":
                    continue
                if not (m.isfile() or m.isdir()):
                    continue
                entries.append({
                    "name": os.path.basename(clean),
                    "path": clean,
                    "is_dir": m.isdir(),
                    "size": 0 if m.isdir() else m.size,
                    "mime": "inode/directory" if m.isdir() else (mimetypes.guess_type(clean)[0] or "application/octet-stream"),
                })
    entries.sort(key=lambda e: (0 if e["is_dir"] else 1, e["path"].lower()))
    if len(entries) > ARCHIVE_MAX_ENTRIES:
        entries = entries[:ARCHIVE_MAX_ENTRIES]
        truncated = True
    return {
        "path": path,
        "name": os.path.basename(path),
        "size": os.path.getsize(path),
        "archive": True,
        "entries": entries,
        "entries_truncated": truncated,
    }


def _tilde_path(p):
    if not p:
        return ""
    home_bases = (
        os.path.normpath(HOME),
        os.path.realpath(HOME),
        os.path.normpath(os.path.dirname(AGENTIX_INSTRUCTIONS_FILE)),
        os.path.realpath(os.path.dirname(AGENTIX_INSTRUCTIONS_FILE)),
    )
    p_norm = os.path.normpath(p)
    for base in home_bases:
        if p_norm == base:
            return "~"
        if p_norm.startswith(base + os.sep):
            return "~/" + p_norm[len(base) + 1:].replace(os.sep, "/")
    return p_norm


def _is_under_dir(path, root):
    r_path = os.path.realpath(path)
    r_root = os.path.realpath(root)
    return r_path == r_root or r_path.startswith(r_root + os.sep)


def _claude_rule_path(rel):
    rel = (rel or "").strip().replace("\\", "/").lstrip("/")
    if not rel.lower().endswith(".md"):
        rel += ".md"
    parts = [p for p in rel.split("/") if p]
    if not parts or any(p in (".", "..") or p.startswith(".") or "\0" in p for p in parts) or len(rel) > 160 or parts[-1] == ".md":
        raise ValueError("invalid claude rule name")
    norm = "/".join(parts)
    full = os.path.join(CLAUDE_RULES_DIR, *parts)
    return norm, full


def _codex_rule_path(rel):
    rel = (rel or "").strip().replace("\\", "/").lstrip("/")
    if not rel.lower().endswith(".md"):
        rel += ".md"
    parts = [p for p in rel.split("/") if p]
    if not parts or any(p in (".", "..") or p.startswith(".") or "\0" in p for p in parts) or len(rel) > 160 or parts[-1] == ".md":
        raise ValueError("invalid codex rule name")
    norm = "/".join(parts)
    full = os.path.join(CODEX_RULES_DIR, *parts)
    return norm, full


def _instruction_file(target=None):
    name = (target or "gemini").strip()
    low = name.lower()
    if low == "gemini":
        return INSTRUCTIONS_FILE
    if low == "agentix":
        return AGENTIX_INSTRUCTIONS_FILE
    if low == "principles":
        return PRINCIPLES_INSTRUCTIONS_FILE
    if low == "claude":
        return CLAUDE_INSTRUCTIONS_FILE
    if low == "codex":
        return CODEX_INSTRUCTIONS_FILE
    if name.startswith("rule:"):
        return _rule_path(name[len("rule:"):])[1]
    if name.startswith("claude-rule:"):
        return _claude_rule_path(name[len("claude-rule:"):])[1]
    if name.startswith("codex-rule:"):
        return _codex_rule_path(name[len("codex-rule:"):])[1]
    if name.startswith("file:") or name.startswith("plugin-rule:"):
        for it in _scan_ground_truth_rules():
            if it["key"] == name:
                return it["_abs"]
    raise ValueError("unknown instructions target: %s" % name)


def _derive_rule_meta(real_path, engines):
    home_real = os.path.realpath(HOME)
    canon = {
        os.path.realpath(AGENTIX_INSTRUCTIONS_FILE): ("agentix", "AGENTS.md", True, False),
        os.path.realpath(PRINCIPLES_INSTRUCTIONS_FILE): ("principles", "PRINCIPLES.md", True, False),
        os.path.realpath(INSTRUCTIONS_FILE): ("gemini", ".gemini/AGENTS.md", True, False),
        os.path.realpath(CLAUDE_INSTRUCTIONS_FILE): ("claude", "CLAUDE.md", True, False),
        os.path.realpath(CODEX_INSTRUCTIONS_FILE): ("codex", "CODEX.md", True, False),
    }
    if real_path in canon:
        key, title, editable, deletable = canon[real_path]
    elif _is_under_dir(real_path, RULES_DIR):
        rel = os.path.relpath(real_path, os.path.realpath(RULES_DIR)).replace(os.sep, "/")
        key, title, editable, deletable = "rule:" + rel, os.path.basename(rel), True, True
    elif _is_under_dir(real_path, CLAUDE_RULES_DIR):
        rel = os.path.relpath(real_path, os.path.realpath(CLAUDE_RULES_DIR)).replace(os.sep, "/")
        key, title, editable, deletable = "claude-rule:" + rel, os.path.basename(rel), True, True
    elif _is_under_dir(real_path, CODEX_RULES_DIR):
        rel = os.path.relpath(real_path, os.path.realpath(CODEX_RULES_DIR)).replace(os.sep, "/")
        key, title, editable, deletable = "codex-rule:" + rel, os.path.basename(rel), True, True
    elif _is_under_dir(real_path, PLUGINS_DIR):
        rel = os.path.relpath(real_path, os.path.realpath(PLUGINS_DIR)).replace(os.sep, "/")
        key, title, editable, deletable = "plugin-rule:" + rel, os.path.basename(real_path), False, False
    elif _is_under_dir(real_path, home_real):
        rel = os.path.relpath(real_path, home_real).replace(os.sep, "/")
        key, title, editable, deletable = "file:" + rel, os.path.basename(rel), True, False
    else:
        key = "ext:" + hashlib.sha256(real_path.encode("utf-8")).hexdigest()[:12]
        title, editable, deletable = os.path.basename(real_path), False, False
    has_gemini = ("gemini" in engines) or key in ("agentix", "principles", "gemini") or key.startswith("rule:")
    limit = INSTRUCTIONS_MAX if has_gemini else None
    return key, title, editable, deletable, limit


def _disambiguate_rule_titles(items):
    """Use the real basename when unique; when multiple rules share a filename, add the concise path prefix."""
    counts = {}
    for it in items:
        low = it["title"].lower()
        counts[low] = counts.get(low, 0) + 1
    for it in items:
        if counts.get(it["title"].lower(), 0) <= 1:
            continue
        p = it["path"]
        short_rel = p[2:] if p.startswith("~/") else p
        if "/" in short_rel:
            it["title"] = short_rel
    return items


def _scan_ground_truth_rules():
    """Scan all global instructions and rule files loaded by Antigravity (gemini) and Claude Code (claude),
    deduplicated by os.path.realpath so symlinks collapse into a single ground-truth entry."""
    by_real = {}

    def ensure_entry(real_path):
        rec = by_real.get(real_path)
        if rec is None:
            try:
                with open(real_path, encoding="utf-8", errors="replace") as f:
                    text = f.read()
            except OSError:
                text = ""
            _, trigger, _ = split_rule(text)
            rec = {
                "_abs": real_path,
                "text": text,
                "trigger": trigger,
                "engines": set(),
                "mounts": [],
                "exists": os.path.isfile(real_path),
            }
            by_real[real_path] = rec
        return rec

    def add_mount(mount_path, engine):
        if not os.path.isfile(mount_path):
            return
        real = os.path.realpath(mount_path)
        # Resident memory belongs in the Wiki browser only. Do not offer the rule editor
        # as a second write path into the Git tree or Claude's filtered copies.
        if _is_under_dir(real, os.path.join(HOME, "personal-wiki")) or _is_under_dir(real, os.path.join(STATE, "wiki-claude")):
            return
        rec = ensure_entry(real)
        if engine:
            rec["engines"].add(engine)
        t_mount = _tilde_path(mount_path)
        if t_mount and t_mount not in rec["mounts"]:
            rec["mounts"].append(t_mount)

    # 1. Core global instruction files (ensure agentix/gemini/claude always appear even when empty on a fresh box).
    if os.path.isfile(AGENTIX_INSTRUCTIONS_FILE):
        add_mount(AGENTIX_INSTRUCTIONS_FILE, None)
    else:
        rec = ensure_entry(os.path.realpath(AGENTIX_INSTRUCTIONS_FILE))
        rec["engines"].update(("claude", "gemini"))
        rec["mounts"].append(_tilde_path(AGENTIX_INSTRUCTIONS_FILE))

    home_claude = os.path.join(os.path.dirname(AGENTIX_INSTRUCTIONS_FILE), "CLAUDE.md")
    if os.path.isfile(home_claude):
        add_mount(home_claude, "claude")

    has_codex_setup = (
        os.path.isfile(CODEX_AGENTS_FILE)
        or os.path.isfile(CODEX_INSTRUCTIONS_FILE)
        or os.path.isdir(CODEX_RULES_DIR)
    )
    if os.path.isfile(PRINCIPLES_INSTRUCTIONS_FILE):
        add_mount(PRINCIPLES_INSTRUCTIONS_FILE, "codex" if has_codex_setup else None)

    if os.path.isfile(CODEX_AGENTS_FILE):
        add_mount(CODEX_AGENTS_FILE, "codex")

    if os.path.isfile(CODEX_INSTRUCTIONS_FILE):
        add_mount(CODEX_INSTRUCTIONS_FILE, "codex")
    else:
        rec = ensure_entry(os.path.realpath(CODEX_INSTRUCTIONS_FILE))
        rec["engines"].add("codex")
        rec["mounts"].append(_tilde_path(CODEX_INSTRUCTIONS_FILE))

    if os.path.isfile(INSTRUCTIONS_FILE):
        add_mount(INSTRUCTIONS_FILE, "gemini")
    else:
        rec = ensure_entry(os.path.realpath(INSTRUCTIONS_FILE))
        rec["engines"].add("gemini")
        rec["mounts"].append(_tilde_path(INSTRUCTIONS_FILE))

    if os.path.isfile(CLAUDE_INSTRUCTIONS_FILE):
        add_mount(CLAUDE_INSTRUCTIONS_FILE, "claude")
    else:
        rec = ensure_entry(os.path.realpath(CLAUDE_INSTRUCTIONS_FILE))
        rec["engines"].add("claude")
        rec["mounts"].append(_tilde_path(CLAUDE_INSTRUCTIONS_FILE))

    # 2. Antigravity global rules (~/.gemini/config/rules/*.md).
    try:
        for name in sorted(os.listdir(RULES_DIR), key=str.lower):
            if name.startswith(".") or not name.lower().endswith(".md"):
                continue
            add_mount(os.path.join(RULES_DIR, name), "gemini")
    except OSError:
        pass

    # 3. Enabled Antigravity plugin rules (~/.gemini/config/plugins/<enabled>/rules/**/*.md).
    enabled_plugins = [p["name"] for p in plugins() if p.get("enabled")]
    for pname in sorted(enabled_plugins, key=str.lower):
        p_rules = os.path.join(PLUGINS_DIR, pname, "rules")
        if not os.path.isdir(p_rules):
            continue
        for dirpath, dirnames, filenames in os.walk(p_rules):
            dirnames[:] = sorted(d for d in dirnames if not d.startswith("."))
            for fname in sorted(filenames, key=str.lower):
                if fname.startswith(".") or not fname.lower().endswith(".md"):
                    continue
                add_mount(os.path.join(dirpath, fname), "gemini")

    # 4. Claude Code user rules (~/.claude/rules/**/*.md).
    if os.path.isdir(CLAUDE_RULES_DIR):
        for dirpath, dirnames, filenames in os.walk(CLAUDE_RULES_DIR):
            dirnames[:] = sorted(d for d in dirnames if not d.startswith("."))
            for fname in sorted(filenames, key=str.lower):
                if fname.startswith(".") or not fname.lower().endswith(".md"):
                    continue
                add_mount(os.path.join(dirpath, fname), "claude")

    # 5. Codex user rules (~/.codex/rules/**/*.md, appended via ACP systemPrompt).
    if os.path.isdir(CODEX_RULES_DIR):
        for dirpath, dirnames, filenames in os.walk(CODEX_RULES_DIR):
            dirnames[:] = sorted(d for d in dirnames if not d.startswith("."))
            for fname in sorted(filenames, key=str.lower):
                if fname.startswith(".") or not fname.lower().endswith(".md"):
                    continue
                add_mount(os.path.join(dirpath, fname), "codex")

    # If ~/AGENTS.md exists without symlinks yet (e.g. standalone machine or unit test), default its engine display.
    ag_real = os.path.realpath(AGENTIX_INSTRUCTIONS_FILE)
    if ag_real in by_real and not by_real[ag_real]["engines"]:
        by_real[ag_real]["engines"].update(("claude", "gemini"))

    out = []
    for real_path, rec in by_real.items():
        engines = sorted(rec["engines"])
        key, title, editable, deletable, limit = _derive_rule_meta(real_path, engines)
        text = rec["text"]
        mounts = sorted(set(rec["mounts"]))
        out.append({
            "_abs": real_path,
            "target": key,
            "key": key,
            "title": title,
            "path": _tilde_path(real_path),
            "engines": engines,
            "mounts": mounts,
            "max": limit,
            "editable": editable,
            "deletable": deletable,
            "bytes": len(text.encode("utf-8")),
            "trigger": rec["trigger"],
            "text": text,
        })

    def sort_key(it):
        k = it["key"]
        eng = it["engines"]
        if k == "agentix":
            return (0, "", k)
        if k == "principles":
            return (1, "", k)
        if len(eng) >= 2:
            return (2, it["title"].lower(), k)
        if k == "gemini":
            return (3, "", k)
        if eng == ["gemini"]:
            return (4, it["title"].lower(), k)
        if k == "claude":
            return (5, "", k)
        if eng == ["claude"]:
            return (6, it["title"].lower(), k)
        if k == "codex":
            return (7, "", k)
        if eng == ["codex"]:
            return (8, it["title"].lower(), k)
        return (9, it["title"].lower(), k)

    _disambiguate_rule_titles(out)
    out.sort(key=sort_key)
    return out


def _public_rule_record(it):
    return {k: v for k, v in it.items() if not k.startswith("_")}


def _instruction_record(target="gemini"):
    name = (target or "gemini").strip()
    low = name.lower()
    lookup = low if low in ("agentix", "principles", "gemini", "claude", "codex") else name
    for it in _scan_ground_truth_rules():
        if it["key"] == lookup:
            rec = _public_rule_record(it)
            # Keep backward-compatible raw `path` + `max` for legacy 3-target callers? `path` is tilde path, `max` is 24000 or None.
            return rec
    # Target is valid but does not exist on disk yet (e.g. principles or a new rule:<name> / claude-rule:<name>).
    path = _instruction_file(lookup)
    try:
        with open(path, encoding="utf-8") as f:
            text = f.read()
    except OSError:
        text = ""
    if lookup == "claude" or lookup.startswith("claude-rule:"):
        engines = ["claude"]
    elif lookup == "codex" or lookup.startswith("codex-rule:"):
        engines = ["codex"]
    elif lookup == "gemini" or lookup.startswith("rule:"):
        engines = ["gemini"]
    else:
        engines = ["claude", "codex", "gemini"]
    key, title, editable, deletable, limit = _derive_rule_meta(os.path.realpath(path), engines)
    _, trigger, _ = split_rule(text)
    return {
        "target": key,
        "key": key,
        "title": title,
        "path": _tilde_path(path),
        "engines": engines,
        "mounts": [_tilde_path(path)],
        "max": limit,
        "editable": editable,
        "deletable": deletable,
        "bytes": len(text.encode("utf-8")),
        "trigger": trigger,
        "text": text,
    }


def instructions(target=None):
    if target:
        return _instruction_record(target)
    scanned = [_public_rule_record(it) for it in _scan_ground_truth_rules()]
    return {"list": scanned}


def _create_instruction_rule(body):
    raw_name = body.get("name")
    if not isinstance(raw_name, str) or not raw_name.strip():
        raise ValueError("rule name is required")
    name, gemini_path = _rule_path(raw_name)
    raw_engines = body.get("engines")
    if raw_engines is None:
        engines = ["claude", "codex", "gemini"]
    elif isinstance(raw_engines, list):
        engines = sorted({str(e).strip().lower() for e in raw_engines if str(e).strip()})
    else:
        raise ValueError("engines must be a list")
    if not engines or any(e not in ("claude", "codex", "gemini") for e in engines):
        raise ValueError("engines must contain claude, codex and/or gemini")

    raw_text = body.get("text")
    if raw_text is not None and not isinstance(raw_text, str):
        raise ValueError("text must be a string")
    stem = name[:-3] if name.lower().endswith(".md") else name
    pretty = " ".join(w.capitalize() for w in re.split(r"[-_]+", stem) if w) or stem

    if "gemini" in engines:
        if os.path.lexists(gemini_path):
            raise ValueError("%s already exists" % name)
        claude_link = os.path.join(CLAUDE_RULES_DIR, name)
        if "claude" in engines and os.path.lexists(claude_link):
            raise ValueError("%s already exists in Claude rules" % name)
        codex_link = os.path.join(CODEX_RULES_DIR, name)
        if "codex" in engines and os.path.lexists(codex_link):
            raise ValueError("%s already exists in Codex rules" % name)
        if raw_text is None:
            text = "---\ntrigger: always_on\n---\n\n# %s\n\n" % pretty
        else:
            text = raw_text.replace("\r\n", "\n")
            if not _FRONTMATTER.match(text):
                text = "---\ntrigger: always_on\n---\n\n" + text
        if len(text.encode("utf-8")) > INSTRUCTIONS_MAX:
            raise ValueError("instructions are longer than %d bytes" % INSTRUCTIONS_MAX)
        os.makedirs(os.path.dirname(gemini_path), exist_ok=True)
        _write_text(gemini_path, text)
        os.chmod(gemini_path, 0o644)
        if "claude" in engines:
            os.makedirs(CLAUDE_RULES_DIR, exist_ok=True)
            os.symlink(os.path.realpath(gemini_path), claude_link)
        if "codex" in engines:
            os.makedirs(CODEX_RULES_DIR, exist_ok=True)
            os.symlink(os.path.realpath(gemini_path), codex_link)
        key = "rule:" + name
    elif "claude" in engines:
        _, claude_path = _claude_rule_path(name)
        if os.path.lexists(claude_path):
            raise ValueError("%s already exists" % name)
        codex_link = os.path.join(CODEX_RULES_DIR, name)
        if "codex" in engines and os.path.lexists(codex_link):
            raise ValueError("%s already exists in Codex rules" % name)
        text = ("# %s\n\n" % pretty) if raw_text is None else raw_text.replace("\r\n", "\n")
        if len(text.encode("utf-8")) > CLAUDE_INSTRUCTIONS_MAX:
            raise ValueError("instructions are longer than %d bytes" % CLAUDE_INSTRUCTIONS_MAX)
        os.makedirs(os.path.dirname(claude_path), exist_ok=True)
        _write_text(claude_path, text)
        os.chmod(claude_path, 0o644)
        if "codex" in engines:
            os.makedirs(CODEX_RULES_DIR, exist_ok=True)
            os.symlink(os.path.realpath(claude_path), codex_link)
        key = "claude-rule:" + name
    else:
        _, codex_path = _codex_rule_path(name)
        if os.path.lexists(codex_path):
            raise ValueError("%s already exists" % name)
        text = ("# %s\n\n" % pretty) if raw_text is None else raw_text.replace("\r\n", "\n")
        if len(text.encode("utf-8")) > CLAUDE_INSTRUCTIONS_MAX:
            raise ValueError("instructions are longer than %d bytes" % CLAUDE_INSTRUCTIONS_MAX)
        os.makedirs(os.path.dirname(codex_path), exist_ok=True)
        _write_text(codex_path, text)
        os.chmod(codex_path, 0o644)
        key = "codex-rule:" + name

    shared.NUDGE.set()
    log("instruction rule created", key, engines)
    snap = instructions()
    item = next((it for it in snap["list"] if it["key"] == key), _instruction_record(key))
    return {"item": item, "list": snap["list"]}


def delete_instruction_rule(target):
    key = (target or "").strip()
    scanned = _scan_ground_truth_rules()
    hit = next((it for it in scanned if it["key"] == key), None)
    if not hit:
        raise KeyError(key)
    if not hit["deletable"]:
        raise ValueError("cannot delete built-in or read-only rule: %s" % key)
    real = hit["_abs"]
    # Remove any symlinks in ~/.claude/rules/, ~/.codex/rules/ or ~/.gemini/config/rules/ pointing to this real file.
    for root in (CLAUDE_RULES_DIR, CODEX_RULES_DIR, RULES_DIR):
        if not os.path.isdir(root):
            continue
        for dirpath, dirnames, filenames in os.walk(root):
            dirnames[:] = [d for d in dirnames if not d.startswith(".")]
            for fname in filenames:
                p = os.path.join(dirpath, fname)
                if os.path.islink(p) and os.path.realpath(p) == real:
                    try:
                        os.unlink(p)
                    except OSError:
                        pass
    if os.path.isfile(real):
        trash = os.path.join(STATE, "deleted-rules")
        os.makedirs(trash, exist_ok=True)
        os.replace(real, os.path.join(trash, "%s-%s" % (time.strftime("%Y%m%d-%H%M%S"), os.path.basename(real))))
    shared.NUDGE.set()
    log("instruction rule deleted", key)
    snap = instructions()
    return {"deleted": key, "list": snap["list"]}


def write_instructions(body, target=None):
    if not isinstance(body, dict):
        raise ValueError("body must be a JSON object")
    action = str(body.get("action") or "").strip().lower()
    if action == "create" or body.get("create"):
        return _create_instruction_rule(body)
    if action == "delete":
        raw_t = target if target is not None else body.get("target")
        return delete_instruction_rule(raw_t)
    raw_target = target if target is not None else body.get("target")
    if raw_target is not None and not isinstance(raw_target, str):
        raise ValueError("target must be a string")
    raw_name = (raw_target or "gemini").strip()
    name = raw_name.lower() if raw_name.lower() in ("agentix", "principles", "gemini", "claude", "codex") else raw_name
    # Check editability if it's an existing discovered rule.
    existing = next((it for it in _scan_ground_truth_rules() if it["key"] == name), None)
    if existing and not existing["editable"]:
        raise ValueError("this rule is read-only: %s" % name)
    path = existing["_abs"] if existing else _instruction_file(name)
    text = body.get("text")
    if not isinstance(text, str):
        raise ValueError("text must be a string")
    text = text.replace("\r\n", "\n")
    has_gemini = (existing and "gemini" in existing["engines"]) or name in ("agentix", "principles", "gemini") or name.startswith("rule:")
    limit = INSTRUCTIONS_MAX if has_gemini else CLAUDE_INSTRUCTIONS_MAX
    if len(text.encode("utf-8")) > limit:
        raise ValueError("instructions are longer than %d bytes" % limit)
    if not text.strip():
        try:
            os.unlink(path)
        except FileNotFoundError:
            pass
    else:
        os.makedirs(os.path.dirname(path), exist_ok=True)
        tmp = "%s.%d.%s.tmp" % (path, os.getpid(), uuid.uuid4().hex[:8])
        with open(tmp, "w", encoding="utf-8") as f:
            f.write(text)
        os.chmod(tmp, 0o644)
        os.replace(tmp, path)
    shared.NUDGE.set()
    log("instructions written", name, len(text))
    return _instruction_record(name)


# Rule files: agy also reads ~/.gemini/config/rules/*.md, but only those whose frontmatter says
# `trigger: always_on` (the other triggers the Antigravity app knows, and files without
# frontmatter, are not loaded by the CLI). They are the user's own files: The runner lists them and
# changes one only when the app asks for that file, never on its own.
RULES_DIR = os.path.join(HOME, ".gemini", "config", "rules")
_FRONTMATTER = re.compile(r"\A---[ \t]*\n(.*?)\n?---[ \t]*(?:\n|\Z)", re.S)


def split_rule(text):
    """(frontmatter lines, trigger, body) of a rule file's text."""
    m = _FRONTMATTER.match(text)
    if not m:
        return [], "", text
    lines = m.group(1).split("\n") if m.group(1).strip() else []
    trigger = ""
    for line in lines:
        key, sep, value = line.partition(":")
        if sep and key.strip() == "trigger":
            trigger = value.strip().strip("'\"")
    return lines, trigger, text[m.end():].lstrip("\n")


def join_rule(lines, trigger, body):
    """The file's text with `trigger` set (or removed when empty), its other keys kept."""
    kept = [l for l in lines if l.partition(":")[0].strip() != "trigger" or not l.partition(":")[1]]
    if trigger:
        kept.insert(0, "trigger: %s" % trigger)
    if not any(l.strip() for l in kept):
        return body
    return "---\n%s\n---\n\n%s" % ("\n".join(kept), body)


def _rule_path(name):
    name = (name or "").strip()
    if not name.lower().endswith(".md"):
        name += ".md"
    if name.startswith(".") or "/" in name or "\\" in name or "\0" in name or len(name) > 120 or name == ".md":
        raise ValueError("invalid rule name")
    return name, os.path.join(RULES_DIR, name)


def _rule_info(name, path, text=None):
    st = os.stat(path)
    if text is None:
        with open(path, encoding="utf-8", errors="replace") as f:
            text = f.read()
    _, trigger, body = split_rule(text)
    info = {"name": name, "trigger": trigger, "size": st.st_size,
            "modified": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(st.st_mtime))}
    return info, body


def rules():
    out = []
    try:
        names = sorted(os.listdir(RULES_DIR), key=str.lower)
    except OSError:
        names = []
    for name in names:
        path = os.path.join(RULES_DIR, name)
        if name.startswith(".") or not name.lower().endswith(".md") or not os.path.isfile(path):
            continue
        try:
            out.append(_rule_info(name, path)[0])
        except OSError:
            continue
    return {"dir": RULES_DIR, "max": INSTRUCTIONS_MAX, "rules": out}


def rule(name):
    name, path = _rule_path(name)
    if not os.path.isfile(path):
        raise KeyError(name)
    info, body = _rule_info(name, path)
    info["body"] = body
    return info


def _write_text(path, text):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = "%s.%d.%s.tmp" % (path, os.getpid(), uuid.uuid4().hex[:8])
    with open(tmp, "w", encoding="utf-8") as f:
        f.write(text)
    os.replace(tmp, path)


def write_rule(name, body):
    """Create (`create: true`, refused if the file exists) or update one rule file. `body` and
    `trigger` are each optional on update; what is left out stays as it is."""
    name, path = _rule_path(name)
    exists = os.path.isfile(path)
    if body.get("create") and exists:
        raise ValueError("%s already exists" % name)
    if not body.get("create") and not exists:
        raise KeyError(name)
    lines, trigger, text = [], "always_on", ""
    if exists:
        with open(path, encoding="utf-8") as f:
            lines, trigger, text = split_rule(f.read())
    if "body" in body:
        if not isinstance(body["body"], str):
            raise ValueError("body must be a string")
        text = body["body"].replace("\r\n", "\n")
    if "trigger" in body:
        trigger = str(body["trigger"] or "").strip()
        if not re.fullmatch(r"[A-Za-z_]*", trigger):
            raise ValueError("invalid trigger")
    out = join_rule(lines, trigger, text)
    if len(out.encode("utf-8")) > INSTRUCTIONS_MAX:
        raise ValueError("rule is longer than %d bytes" % INSTRUCTIONS_MAX)
    _write_text(path, out)
    log("rule written", name, len(out))
    return rule(name)


def delete_rule(name):
    """Moves the file into the runner's own folder rather than unlinking it, so a slip can be undone."""
    name, path = _rule_path(name)
    if not os.path.isfile(path):
        raise KeyError(name)
    trash = os.path.join(STATE, "deleted-rules")
    os.makedirs(trash, exist_ok=True)
    os.replace(path, os.path.join(trash, "%s-%s" % (time.strftime("%Y%m%d-%H%M%S"), name)))
    log("rule deleted", name)
    return rules()


def _agy_cli_env(account=None):
    return agyaccount.env(account, base={**ENV, **_load_dotenv()})


def _agy_usage_parse(raw_text):
    """Parse `agy usage --json` stdout into `{groups, note}`."""
    try:
        doc = json.loads(raw_text)
    except ValueError as e:
        raise AcpError("invalid agy usage output: %s" % e)
    if not isinstance(doc, dict) or doc.get("status") != "SUCCESS":
        raise AcpError(str((doc.get("error") if isinstance(doc, dict) else None) or "agy usage failed"))
    data = ((doc.get("command") or {}).get("data")) or {}
    groups = []
    for g in data.get("groups") or []:
        buckets = []
        for b in g.get("buckets") or []:
            ts = iso_time(b.get("reset_time") or b.get("resetTime"))
            reset = int(ts) if ts is not None and ts == int(ts) else ts
            rem = b.get("remaining_fraction")
            if rem is None:
                rem = b.get("remainingFraction", 0)
            bucket = {"id": b.get("id") or b.get("bucketId"), "window": b.get("window"),
                      "remaining": rem, "reset": reset}
            if b.get("disabled"):
                bucket["disabled"] = True
            buckets.append(bucket)
        models = (g.get("description") or "").split(":", 1)[-1].strip()
        groups.append({"name": g.get("name") or g.get("displayName") or "", "models": models, "buckets": buckets})
    return {"groups": groups, "note": data.get("description") or ""}


def agy_usage(account=None):
    """Quota as `agy usage --json` reports it, for one Antigravity account."""
    try:
        r = subprocess.run([AGY[0], "usage", "--json"], env=_agy_cli_env(account), cwd=HOME,
                           stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=20)
    except (OSError, subprocess.SubprocessError) as e:
        raise AcpError("agy usage failed: %s" % e)
    if r.returncode != 0:
        detail = (r.stderr or r.stdout or "exit %d" % r.returncode).strip().splitlines()
        raise AcpError(detail[-1][:200] if detail else "exit %d" % r.returncode)
    return _agy_usage_parse(r.stdout)


WINDOW_TITLES = {"weekly": "Week", "5h": "5 Hours"}


def agy_status(account=None):
    """Read the signed-in email via `agy login --status` (for single-login machines without email in config)."""
    try:
        r = subprocess.run([AGY[0], "login", "--status"], env=_agy_cli_env(account), cwd=HOME,
                           stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=10)
    except (OSError, subprocess.SubprocessError):
        return None, ""
    if r.returncode != 0:
        return None, ""
    m = re.search(r"Signed in as\s+([^\s()]+@[^\s()]+)", r.stdout or "")
    return None, (m.group(1).strip() if m else "")


AGY_USAGE = {}
AGY_USAGE_CACHE = os.path.join(STATE, "agy-usage.json")
AGY_USAGE_TTL = 180
AGY_USAGE_RETRY = 60
AGY_USAGE_WAIT = 5.5  # swarmd gives a runner 8 s for /v1/usage; `agy usage --json` takes ~4.5 s per account
AGY_USAGE_LOCK = threading.Lock()
AGY_USAGE_INFLIGHT = {}
_AGY_USAGE_LOADED_PATH = None


def _load_agy_usage_locked():
    global _AGY_USAGE_LOADED_PATH
    if _AGY_USAGE_LOADED_PATH == AGY_USAGE_CACHE:
        return
    _AGY_USAGE_LOADED_PATH = AGY_USAGE_CACHE
    try:
        with open(AGY_USAGE_CACHE, encoding="utf-8") as f:
            raw = json.load(f)
        if isinstance(raw, dict):
            for k, v in raw.items():
                if isinstance(v, dict) and k not in AGY_USAGE:
                    AGY_USAGE[k] = v
    except (OSError, ValueError):
        pass


def _save_agy_usage_locked():
    try:
        parent = os.path.dirname(AGY_USAGE_CACHE)
        if parent:
            os.makedirs(parent, exist_ok=True)
        fd, tmp = tempfile.mkstemp(dir=parent or ".")
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(AGY_USAGE, f)
        os.chmod(tmp, 0o600)
        os.replace(tmp, AGY_USAGE_CACHE)
    except OSError:
        pass


def _agy_start_refresh(acc):
    """Ensure a background `agy usage --json` refresh is running for `acc` if its cache is stale.
    Returns the in-flight Thread when one is active, else None."""
    aid = acc["id"]
    email = acc.get("email") or ""
    with AGY_USAGE_LOCK:
        _load_agy_usage_locked()
        now_t = time.time()
        cached = AGY_USAGE.get(aid)
        if isinstance(cached, dict) and cached.get("groups") and (not email or cached.get("email") in ("", email)):
            if now_t - float(cached.get("at") or 0) < AGY_USAGE_TTL:
                return None
        if isinstance(cached, dict) and now_t < float(cached.get("retry_at") or 0):
            return None
        th = AGY_USAGE_INFLIGHT.get(aid)
        if th and th.is_alive():
            return th

        def run():
            try:
                agy = agy_usage(aid)
                plan, signed_in = agy_status(aid) if not email else (None, "")
                ts = time.time()
                with AGY_USAGE_LOCK:
                    prev = AGY_USAGE.get(aid) if isinstance(AGY_USAGE.get(aid), dict) else {}
                    AGY_USAGE[aid] = {
                        "at": ts,
                        "groups": agy["groups"],
                        "email": email or signed_in or prev.get("email") or "",
                        "plan": plan or prev.get("plan"),
                        "retry_at": 0,
                        "error": None,
                    }
                    _save_agy_usage_locked()
            except (AcpError, KeyError, OSError, ValueError) as e:
                ts = time.time()
                with AGY_USAGE_LOCK:
                    prev = AGY_USAGE.get(aid) if isinstance(AGY_USAGE.get(aid), dict) else {}
                    AGY_USAGE[aid] = {
                        "at": float(prev.get("at") or 0),
                        "groups": prev.get("groups"),
                        "email": email or prev.get("email") or "",
                        "plan": prev.get("plan"),
                        "retry_at": ts + AGY_USAGE_RETRY,
                        "error": str(e),
                    }
                    _save_agy_usage_locked()
            finally:
                with AGY_USAGE_LOCK:
                    if AGY_USAGE_INFLIGHT.get(aid) is th:
                        AGY_USAGE_INFLIGHT.pop(aid, None)

        th = threading.Thread(target=run, daemon=True, name="agy-usage-%s" % aid)
        AGY_USAGE_INFLIGHT[aid] = th
        th.start()
        return th


def _agy_account_row(acc):
    aid = acc["id"]
    name, email = acc["usage_name"], acc["email"]
    account_id, slot = acc.get("account_id") or "", aid or ""
    with AGY_USAGE_LOCK:
        _load_agy_usage_locked()
        cached = dict(AGY_USAGE.get(aid) or {})
        inflight = bool(AGY_USAGE_INFLIGHT.get(aid) and AGY_USAGE_INFLIGHT[aid].is_alive())
    groups = cached.get("groups")
    at = float(cached.get("at") or 0)
    err = cached.get("error")
    if groups:
        stale = bool(err or inflight or (time.time() - at >= AGY_USAGE_TTL))
        row = antigravity_account(groups, plan=cached.get("plan"), name=name,
                                  email=email or cached.get("email") or "",
                                  account_id=account_id, slot=slot)
        if at:
            row["updated"] = at
        if stale:
            row["stale"] = True
        return row
    row = {"name": name, "kind": "antigravity", "email": email, "plan": None,
           "limits": [], "note": email,
           "error": "Antigravity quota unavailable: %s" % (err or "fetching quota")}
    if account_id:
        row["account_id"] = account_id
    if slot:
        row["slot"] = slot
    return row


def _agy_warm_usage():
    for acc in agyaccount.accounts():
        _agy_start_refresh(acc)


def antigravity_account(groups, plan=None, name="Antigravity", email="", account_id=None, slot=None):
    """agy's groups as one account. Only the Gemini weekly limit ever runs out (2026-12-02):
    it is the key limit; the 5-hour windows and the Claude and GPT group are folded."""
    limits, note = [], ""
    for g in groups:
        gemini = "gemini" in g["name"].lower()
        group = "Gemini" if gemini else g["name"].replace(" models", "").replace(" Models", "")
        for b in g["buckets"]:
            key = gemini and b.get("window") == "weekly"
            lim = {"id": b.get("id") or "", "title": "%s, %s" % (group, WINDOW_TITLES.get(b.get("window"), b.get("window") or "")),
                   "remaining": b.get("remaining") or 0, "reset": b.get("reset"), "key": key}
            if b.get("disabled"):
                lim["disabled"] = True
            limits.append(lim)
            if key:
                note = ", ".join(m.strip() for m in g["models"].split(",") if not m.strip().startswith("Orchestrator"))
    limits.sort(key=lambda l: not l["key"])
    # The footnote names the account first, as the Claude sections do, then the models the key limit covers.
    out = {"name": name, "kind": "antigravity", "email": email, "plan": plan, "limits": limits,
           "note": " · ".join(p for p in (email, note) if p)}
    if account_id:
        out["account_id"] = account_id
    if slot:
        out["slot"] = slot
    return out


CLAUDE_USAGE = {}
CLAUDE_USAGE_CACHE = os.path.join(STATE, "claude-usage.json")
CLAUDE_USAGE_TTL = 300
CLAUDE_USAGE_429_MIN = 300
CLAUDE_USAGE_429_MAX = 3600
CLAUDE_USAGE_LOCK = threading.Lock()
_CLAUDE_USAGE_LOADED_PATH = None
CLAUDE_PLANS = {"default_claude_max_20x": "Max 20x", "default_claude_max_5x": "Max 5x"}


def _retry_after_seconds(headers):
    if not headers:
        return None
    raw = headers.get("Retry-After")
    if not raw:
        return None
    raw = str(raw).strip()
    try:
        return max(0.0, float(raw))
    except ValueError:
        pass
    try:
        dt = email.utils.parsedate_to_datetime(raw)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=datetime.timezone.utc)
        return max(0.0, dt.timestamp() - time.time())
    except (TypeError, ValueError):
        return None


def _load_claude_usage_locked():
    global _CLAUDE_USAGE_LOADED_PATH
    if _CLAUDE_USAGE_LOADED_PATH == CLAUDE_USAGE_CACHE:
        return
    _CLAUDE_USAGE_LOADED_PATH = CLAUDE_USAGE_CACHE
    try:
        with open(CLAUDE_USAGE_CACHE, encoding="utf-8") as f:
            raw = json.load(f)
        if isinstance(raw, dict):
            for k, v in raw.items():
                if isinstance(v, dict) and k not in CLAUDE_USAGE:
                    CLAUDE_USAGE[k] = v
    except (OSError, ValueError):
        pass


def _save_claude_usage_locked():
    try:
        parent = os.path.dirname(CLAUDE_USAGE_CACHE)
        if parent:
            os.makedirs(parent, exist_ok=True)
        fd, tmp = tempfile.mkstemp(dir=parent or ".")
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(CLAUDE_USAGE, f)
        os.chmod(tmp, 0o600)
        os.replace(tmp, CLAUDE_USAGE_CACHE)
    except OSError:
        pass


def claude_credentials(secure_dir=None):
    """Claude Code's own OAuth login: the macOS keychain item, or ~/.claude/.credentials.json on Linux.
    When `secure_dir` is set (CLAUDE_SECURESTORAGE_CONFIG_DIR), reads that isolated slot instead.
    Claude Code refreshes it whenever it runs, so it is read again on every fetch."""
    raw = None
    if sys.platform == "darwin":
        try:
            svc = claude_keychain_service(secure_dir)
            raw = subprocess.run(["security", "find-generic-password", "-s", svc, "-w"],
                                 capture_output=True, text=True, timeout=10).stdout.strip()
        except (OSError, subprocess.SubprocessError):
            raw = None
    if not raw:
        cred_path = (os.path.join(os.path.expanduser(secure_dir), ".credentials.json")
                     if secure_dir else os.path.expanduser("~/.claude/.credentials.json"))
        try:
            with open(cred_path) as f:
                raw = f.read()
        except OSError:
            return {}
    try:
        return json.loads(raw).get("claudeAiOauth") or {}
    except ValueError:
        return {}


def claude_limits(data):
    """The Claude account's limits from /api/oauth/usage, in percent left. The weekly limit and the
    weekly Fable limit are the ones that run out (2026-12-02); the rest is folded."""
    limits = []
    for l in data.get("limits") or []:
        kind = l.get("kind") or ""
        used = l.get("percent_precise", l.get("percent"))
        if used is None:
            continue
        model = ((l.get("scope") or {}).get("model") or {}).get("display_name")
        window = "5 Hours" if l.get("group") in ("five_hour", "session") or kind.startswith("five_hour") or kind == "session" else "Week"
        title = "%s, %s" % (model, window) if model else window
        key = kind == "weekly_all" or (kind == "weekly_scoped" and (model or "").lower() == "fable")
        limits.append({"id": kind + (":" + model if model else ""), "title": title,
                       "remaining": max(0.0, 1 - used / 100.0), "reset": iso_time(l.get("resets_at")), "key": key})
    if not any(l["title"] == "5 Hours" for l in limits):
        five = data.get("five_hour")
        if five and five.get("utilization") is not None:
            limits.append({"id": "five_hour", "title": "5 Hours", "remaining": max(0.0, 1 - five["utilization"] / 100.0),
                           "reset": iso_time(five.get("resets_at")), "key": False})
        elif "five_hour" in data:  # null: no 5-hour window is open, all of it is left
            limits.append({"id": "five_hour", "title": "5 Hours", "remaining": 1.0, "reset": None, "key": False})
    limits.sort(key=lambda l: not l["key"])
    return limits


def iso_time(text):
    if not text:
        return None
    try:
        return datetime.datetime.fromisoformat(text.replace("Z", "+00:00")).timestamp()
    except ValueError:
        return None


CLAUDE_RENEW_COOLDOWN = 600  # one renewal attempt per account per 10 min, whatever its outcome
CLAUDE_RENEW_WAIT = 5  # swarmd gives a runner 8 s for /v1/usage; a renewal takes ~11 s on the work Mac
CLAUDE_RENEW = {}
CLAUDE_RENEW_LOCK = threading.Lock()
CLAUDE_RENEWING = "Claude usage unavailable while Claude Code renews its login"
CLAUDE_RENEW_FAILED = "Claude Code login expired and could not be renewed: sign in again (claude auth login)"


def claude_login_expired(creds):
    """The stored access token is past its expiresAt (ms). Claude Code renews it only when it runs, so an
    account nobody used for 8 hours answers /api/oauth/usage with 401 (usage-401, 2026-12-04)."""
    exp = creds.get("expiresAt")
    try:
        return bool(exp) and float(exp) / 1000.0 <= time.time()
    except (TypeError, ValueError):
        return False


def claude_renew_login(acc, stale_access):
    """Has Claude Code itself renew an account's OAuth login. Anthropic rotates the refresh token on every
    renewal, so the runner never posts it: a renewal whose new tokens were not written back would sign the
    account out. `claude -p /usage` is a local command (no model call, no tokens spent) that renews first,
    under Claude Code's own credential-store lock, and writes access token, refresh token and expiry back to
    the keychain slot or .credentials.json. True when the stored access token changed."""
    cmd = [CLAUDE_ENV["CLAUDE_CODE_EXECUTABLE"], "-p", "/usage", "--no-session-persistence",
           "--strict-mcp-config", "--output-format", "json"]
    env = dict(claude_env(acc), ENABLE_CLAUDEAI_MCP_SERVERS="false")
    try:
        r = subprocess.run(cmd, env=env, cwd=HOME, stdin=subprocess.DEVNULL, capture_output=True,
                           text=True, timeout=90)
        detail = "exit %d" % r.returncode
    except (OSError, subprocess.SubprocessError) as e:
        detail = str(e)
    fresh = claude_credentials(acc.get("dir")).get("accessToken") or ""
    ok = bool(fresh) and fresh != stale_access
    log("claude login renewal", acc["id"], "renewed" if ok else "unchanged", detail)
    if ok and r2state.ENABLED and acc.get("dir"):
        threading.Thread(target=r2state.save_folder, args=(acc["dir"],), daemon=True).start()
    return ok


def _save_claude_oauth_dirs():
    """Persist any isolated Claude OAuth credential directories to R2 so rotated refresh tokens survive rebuilds."""
    if not r2state.ENABLED:
        return
    for acc in claude_accounts():
        if not claude_gateway(acc) and not acc.get("token_file") and acc.get("dir") and os.path.isdir(acc["dir"]):
            try:
                r2state.save_folder(acc["dir"])
            except Exception as e:
                log("claude oauth save failed", acc["id"], e)


def _save_codex_oauth_dirs():
    """Persist standalone Codex OAuth auth.json (never live SQLite/WAL files or gateway-token slots) to R2."""
    if not r2state.ENABLED:
        return
    for acc in codex_engine.codex_accounts():
        if acc.get("auth_kind") == "codex-oauth-dir" and acc.get("dir") and os.path.isdir(acc["dir"]):
            try:
                r2state.save_folder(acc["dir"], only={"auth.json"})
            except Exception as e:
                log("codex oauth save failed", acc["id"], e)


def _claude_oauth_keepalive():
    """Periodically renew expired interactive OAuth Claude slots, sync Codex gateway tokens, and save to R2."""
    time.sleep(60)
    while True:
        try:
            for acc in claude_accounts():
                if acc.get("token_file") or claude_gateway(acc):
                    continue
                creds = claude_credentials(acc.get("dir"))
                access = creds.get("accessToken") or ""
                if access and creds.get("refreshToken") and claude_login_expired(creds):
                    claude_renew(acc, access)
            _save_claude_oauth_dirs()
            for acc in codex_engine.codex_accounts():
                if acc.get("auth_kind") == "codex-gateway-token":
                    codex_engine.sync_gateway_token(acc)
            _save_codex_oauth_dirs()
        except Exception as e:
            log("oauth keepalive failed", e)
        time.sleep(6 * 3600)


def claude_renew(acc, stale_access):
    """Starts a renewal of `acc`'s login unless one is running or one was tried in the last
    CLAUDE_RENEW_COOLDOWN seconds, and waits up to CLAUDE_RENEW_WAIT seconds for it.
    True: renewed. False: failed, or tried recently. None: still running."""
    with CLAUDE_RENEW_LOCK:
        st = CLAUDE_RENEW.get(acc["id"])
        if st and st["thread"].is_alive():
            pass
        elif st and time.time() - st["at"] < CLAUDE_RENEW_COOLDOWN:
            return st["ok"]
        else:
            st = {"at": time.time(), "ok": None}
            def run(st=st):
                st["ok"] = claude_renew_login(acc, stale_access)
            st["thread"] = threading.Thread(target=run, daemon=True, name="claude-renew-%s" % acc["id"])
            CLAUDE_RENEW[acc["id"]] = st
            st["thread"].start()
    st["thread"].join(CLAUDE_RENEW_WAIT)
    return st["ok"]


def claude_account(account=None):
    """One Claude Code account's plan limits, as its own /usage panel reads them.
    An expired login (or a 401) is renewed through Claude Code itself (claude_renew) and fetched again."""
    acc = account or claude_accounts()[0]
    token = claude_token(acc)
    if token:  # a setup-token: nothing to renew
        return claude_usage_fetch(acc, {"accessToken": token})
    creds = claude_credentials(acc.get("dir"))
    access = creds.get("accessToken") or ""
    renewable = bool(access and creds.get("refreshToken"))
    if renewable and claude_login_expired(creds):
        renewed = claude_renew(acc, access)
        creds = claude_credentials(acc.get("dir"))
        if claude_login_expired(creds):
            return claude_usage_fetch(acc, creds, error=CLAUDE_RENEWING if renewed is None else CLAUDE_RENEW_FAILED)
        access = creds.get("accessToken") or ""
    out = claude_usage_fetch(acc, creds)
    if out.get("error") == "Claude usage answered 401" and renewable:
        renewed = claude_renew(acc, access)
        fresh = claude_credentials(acc.get("dir"))
        if (fresh.get("accessToken") or "") not in ("", access):
            return claude_usage_fetch(acc, fresh)
        return claude_usage_fetch(acc, fresh, error=CLAUDE_RENEWING if renewed is None else CLAUDE_RENEW_FAILED)
    return out


def claude_usage_fetch(acc, creds, error=None):
    """/api/oauth/usage for one account's credentials (or `error` without asking Anthropic).
    Cached 5 min and persisted across restarts; respects Retry-After on 429 and falls back to the
    last valid snapshot for the same token when Anthropic rate-limits or errors transiently."""
    aid = acc["id"]
    access = creds.get("accessToken") or ""
    plan = (CLAUDE_PLANS.get(creds.get("rateLimitTier") or "") or
            (creds.get("subscriptionType") or "").title() or None)
    base = {"name": acc.get("usage_name") or acc.get("name") or "Claude", "kind": "claude",
            "email": acc.get("email") or "",
            "plan": plan, "limits": [], "note": acc.get("email") or ""}
    if acc.get("account_id"):
        base["account_id"] = acc["account_id"]
    if acc.get("id"):
        base["slot"] = acc["id"]
    if not access:
        return dict(base, error="Claude Code is not signed in")
    if error:
        return dict(base, error=error)
    fp = hashlib.sha256(access.encode("utf-8")).hexdigest()[:12]

    def snapshot(data, updated, stale=False):
        out = dict(data)
        out["name"] = base["name"]
        out["plan"] = base["plan"] or data.get("plan")
        out["note"] = base["note"] or data.get("note") or ""
        if base.get("account_id"):
            out["account_id"] = base["account_id"]
        if base.get("slot"):
            out["slot"] = base["slot"]
        out.pop("error", None)
        out["updated"] = updated
        if stale:
            out["stale"] = True
        else:
            out.pop("stale", None)
        return out

    with CLAUDE_USAGE_LOCK:
        _load_claude_usage_locked()
        now = time.time()
        cached = CLAUDE_USAGE.get(aid)
        if not isinstance(cached, dict) or cached.get("token_fp") != fp:
            cached = None
        last_good = cached.get("data") if cached and isinstance(cached.get("data"), dict) and cached["data"].get("limits") else None
        last_at = float(cached.get("at") or 0) if last_good else 0.0
        if last_good and now - last_at < CLAUDE_USAGE_TTL:
            return snapshot(last_good, last_at)
        if cached and now < float(cached.get("retry_at") or 0):
            if last_good and cached.get("transient"):
                return snapshot(last_good, last_at, stale=True)
            return dict(base, error=cached.get("error") or "Claude usage unavailable")

        req = urllib.request.Request("https://api.anthropic.com/api/oauth/usage", headers={
            "Authorization": "Bearer " + access, "anthropic-beta": "oauth-2025-04-20",
            "User-Agent": "claude-code/agentix-runner"})
        try:
            with urllib.request.urlopen(req, timeout=15) as r:
                limits = claude_limits(json.loads(r.read()))
        except urllib.error.HTTPError as e:
            now = time.time()
            err = "Claude usage answered %d" % e.code
            if e.code == 429:
                ra = _retry_after_seconds(e.headers)
                wait = max(CLAUDE_USAGE_429_MIN, min(ra if ra is not None else CLAUDE_USAGE_429_MIN, CLAUDE_USAGE_429_MAX))
                transient = True
            elif e.code == 403:
                wait, transient = CLAUDE_USAGE_429_MAX, False
            elif e.code == 401:
                wait, transient = 60, False
            elif e.code >= 500:
                wait, transient = 120, True
            else:
                wait, transient = 300, False
            CLAUDE_USAGE[aid] = {"token_fp": fp, "at": last_at, "data": last_good,
                                 "retry_at": now + wait, "error": err, "transient": transient}
            _save_claude_usage_locked()
            if transient and last_good:
                return snapshot(last_good, last_at, stale=True)
            return dict(base, error=err)
        except (OSError, ValueError) as e:
            now = time.time()
            err = "Claude usage unreachable: %s" % e
            CLAUDE_USAGE[aid] = {"token_fp": fp, "at": last_at, "data": last_good,
                                 "retry_at": now + 120, "error": err, "transient": True}
            _save_claude_usage_locked()
            if last_good:
                return snapshot(last_good, last_at, stale=True)
            return dict(base, error=err)

        now = time.time()
        data = dict(base, limits=limits)
        CLAUDE_USAGE[aid] = {"token_fp": fp, "at": now, "data": data, "retry_at": 0, "error": None, "transient": False}
        _save_claude_usage_locked()
        return snapshot(data, now)


def usage():
    """Every plan's limits, one account each (each Claude Code account, then each Antigravity account).
    An Antigravity account's quota comes from `agy usage --json` in its own HOME shim, fetched in parallel
    and cached so `/v1/usage` stays well within swarmd's 8 s timeout."""
    agy_accs = agyaccount.accounts()
    deadline = time.monotonic() + AGY_USAGE_WAIT
    threads = [t for acc in agy_accs for t in (_agy_start_refresh(acc),) if t]
    out = [claude_account(a) for a in claude_accounts() if not claude_gateway(a)]
    for th in threads:
        rem = deadline - time.monotonic()
        if rem > 0:
            th.join(rem)
    for acc in agy_accs:
        out.append(_agy_account_row(acc))
    for acc in codex_engine.codex_accounts():
        out.append(codex_engine.codex_account_usage(acc))
    return {"accounts": out}


def seconds(text):
    try:
        return float((text or "0s").rstrip("s"))
    except ValueError:
        return 0.0


# What a million tokens costs at the vendors' public list prices, in USD, per model family:
# (input, 5-minute cache write, 1-hour cache write, cache read, output). Both engines run on
# subscriptions (Claude Max, Google AI Ultra), so nothing here is a bill: it is what the same tokens
# would have cost on the metered API. Checked 2026-12-04 against
# https://platform.claude.com/docs/en/about-claude/pricing and https://aistudio.google.com/docs/pricing.
# Gemini 4 caches implicitly and is not charged for the write, so its write prices are its input price.
PRICES = {
    "claude-opus-5-5": (4.0, 5.0, 8.0, 0.20, 20.0),
    "claude-opus-5": (5.0, 6.25, 10.0, 0.50, 25.0),
    "claude-sonnet-5-5": (2.0, 2.50, 4.0, 0.10, 10.0),
    "claude-haiku-5-5": (0.10, 0.125, 0.20, 0.01, 0.50),
    "claude-fable-5-2": (8.0, 10.0, 16.0, 0.20, 40.0),
    "gemini-4-neon": (3.0, 3.0, 3.0, 0.15, 15.0),
    "gemini-4-carbon": (4.0, 4.0, 4.0, 0.20, 20.0),
    "gemini-4-hydrogen": (1.5, 1.5, 1.5, 0.075, 7.5),
    "gemini-4-argon": (4.0, 4.0, 4.0, 0.20, 20.0),
    **codex_engine.CODEX_PRICES,
}
# Claude Haiku 5.5 is priced by prompt length: a call whose whole prompt (new input, cache writes and
# cache reads together) passes 100K tokens pays five times as much, for that call only.
HAIKU_LONG = (0.50, 0.625, 1.0, 0.05, 2.50)
HAIKU_LONG_FROM = 100_000
# Fast mode (Claude Code's /fast) is twice the standard price on every model that offers it; the cache
# multipliers ride on top, which is what doubling the whole row does.
FAST_FACTOR = 2.0
# What a model calls itself, to the family that is priced: Claude Code's short names, and the Gemini
# Pro models Antigravity orchestrates with (unversioned "gemini-pro-orchestrator" is the current Pro,
# which is Carbon). Effort suffixes (-high, @low) and the [1m] context marker are stripped first.
PRICE_ALIASES = {
    "sonnet": "claude-sonnet-5-5", "opus": "claude-opus-5-5", "haiku": "claude-haiku-5-5",
    "fable": "claude-fable-5-2", "claude-sonnet": "claude-sonnet-5-5", "claude-opus": "claude-opus-5-5",
    "claude-haiku": "claude-haiku-5-5", "claude-fable": "claude-fable-5-2",
    "gemini-pro-orchestrator": "gemini-4-carbon",
    "gemini-pro-orchestrator-neon": "gemini-4-neon",
    "gemini-pro-orchestrator-argon": "gemini-4-argon",
}
PRICE_NAMES = {
    "claude-opus-5-5": "Claude Opus 5.5", "claude-opus-5": "Claude Opus 5",
    "claude-sonnet-5-5": "Claude Sonnet 5.5", "claude-haiku-5-5": "Claude Haiku 5.5",
    "claude-fable-5-2": "Claude Fable 5.2", "gemini-4-neon": "Gemini 4 Neon",
    "gemini-4-carbon": "Gemini 4 Carbon", "gemini-4-hydrogen": "Gemini 4 Hydrogen",
    "gemini-4-argon": "Gemini 4 Argon",
    **codex_engine.CODEX_PRICE_NAMES,
}
COST_NAMES = {"input": "New Input", "cache_write": "Cache Write", "cache_read": "Cache Read", "output": "Output"}


def price_key(model):
    """The priced family a model id or display name belongs to: lowercased and hyphenated, without the
    engine prefix ("antigravity/"), the effort suffix ("-high", "@low") or the [1m] context marker, so
    "Gemini 4 Neon (High)", "gemini-4-neon-high" and "antigravity/gemini-4-neon-xhigh" are one key."""
    s = str(model or "").lower().replace("[1m]", "")
    s = s.split("/")[-1].split("@")[0]
    s = re.sub(r"[^a-z0-9.]+", "-", s).replace(".", "-")
    s = re.sub(r"-+", "-", s).strip("-")
    s = re.sub(r"-(low|medium|high|xhigh|max)$", "", s)
    s = PRICE_ALIASES.get(s, s)
    return s


class Cost:
    """What a conversation's tokens would cost on the metered API, added up call by call. A session
    that changed model midway is priced per call, so each family pays its own rates. A model that is
    not in the table is priced at `fallback` (its engine's default model) and the whole figure is
    marked estimated, so an unknown id reads as about right rather than silently costing nothing."""

    def __init__(self, fallback):
        self.fallback = fallback
        self.by_model = {}
        self.by_kind = dict.fromkeys(COST_NAMES, 0.0)
        self.estimated = False
        self.calls = 0

    def add(self, model, *, input=0, cache_write=0, cache_write_1h=0, cache_read=0, output=0, fast=False):
        """One model call. `cache_write` is the 5-minute cache, `cache_write_1h` the 1-hour one."""
        key = price_key(model)
        known = key in PRICES
        # An unknown id keeps its own row, under the name the engine gave it, so it is visible.
        name = PRICE_NAMES.get(key, key) if known else (str(model).strip() or "Unknown model")
        if not known:
            self.estimated = True
            key = self.fallback
        rates = PRICES[key]
        if key == "claude-haiku-5-5" and input + cache_write + cache_write_1h + cache_read > HAIKU_LONG_FROM:
            rates = HAIKU_LONG
        if fast:
            rates = tuple(r * FAST_FACTOR for r in rates)
        rate_in, rate_5m, rate_1h, rate_read, rate_out = rates
        parts = {
            "input": input * rate_in,
            "cache_write": cache_write * rate_5m + cache_write_1h * rate_1h,
            "cache_read": cache_read * rate_read,
            "output": output * rate_out,
        }
        spent = sum(parts.values()) / 1_000_000
        if spent <= 0:
            return
        self.calls += 1
        row = self.by_model.setdefault(name, {"name": name, "amount": 0.0, "estimated": not known})
        row["amount"] += spent
        for k, v in parts.items():
            self.by_kind[k] += v / 1_000_000

    def result(self):
        """None when nothing was priced, so the app shows a dash instead of a confident $0.00."""
        if not self.calls:
            return None
        models = sorted(self.by_model.values(), key=lambda m: -m["amount"])
        return {"total": round(sum(m["amount"] for m in models), 6),
                "estimated": self.estimated,
                "models": [{"name": m["name"], "amount": round(m["amount"], 6), "estimated": m["estimated"]}
                           for m in models if m["amount"] > 0],
                "groups": [{"key": k, "name": COST_NAMES[k], "amount": round(self.by_kind[k], 6)}
                           for k in COST_NAMES if self.by_kind[k] > 0]}


def _pct(arr, q):
    if not arr:
        return None
    return arr[min(len(arr) - 1, int(len(arr) * q))]


def _dedup_event_timestamps(timestamps, start_ts, end_ts, min_gap=60.0):
    """Filter event Unix timestamps into `[start_ts, end_ts]`, sort ascending, and collapse duplicates within `min_gap`s."""
    valid = sorted(float(t) for t in (timestamps or ()) if isinstance(t, (int, float)) and start_ts <= float(t) <= end_ts)
    out = []
    for t in valid:
        if not out or t - out[-1] >= min_gap:
            out.append(round(t, 1))
    return out


def _coalesce_intervals_48h(intervals, start_ts, end_ts):
    """Clip `[s, e]` intervals into `[start_ts, end_ts]`, coalesce gaps <= 90s, and return `(merged, workingSeconds)`."""
    raw = []
    for pair in intervals or ():
        if not pair or len(pair) < 2:
            continue
        s, e = float(pair[0]), float(pair[1])
        if e < start_ts or s > end_ts:
            continue
        raw.append((max(start_ts, s), min(end_ts, e)))
    raw.sort(key=lambda r: r[0])
    merged = []
    for s, e in raw:
        if merged and s - merged[-1][1] <= 90.0:
            if e > merged[-1][1]:
                merged[-1][1] = e
        else:
            merged.append([s, e])
    work_sec = sum(max(1.0, e - s) for s, e in merged)
    return [[round(s, 1), round(e, 1)] for s, e in merged], round(work_sec, 1)


def cost_48h(call_records, start_ts, end_ts, default_fallback="gemini-4-neon"):
    """Metered API-equivalent cost, token totals, cache hit rate, and 24 x 2h buckets across `[start_ts, end_ts]`."""
    start_ts = float(start_ts)
    end_ts = float(end_ts)
    span = max(1.0, end_ts - start_ts)
    bucket_sec = span / 24.0
    buckets = [0.0] * 24
    tokens = {"input": 0, "cached": 0, "output": 0, "thinking": 0}
    cost = Cost(default_fallback)
    for rec in call_records or ():
        at = rec.get("at")
        if not isinstance(at, (int, float)) or at < start_ts or at > end_ts:
            continue
        fb = rec.get("_fallback") or default_fallback
        prev_fb = cost.fallback
        cost.fallback = fb
        raw_in = int(rec.get("_raw_in") if rec.get("_raw_in") is not None else (rec.get("input") or 0))
        cw5 = int(rec.get("_cw5") or 0)
        cw1h = int(rec.get("_cw1h") or 0)
        c_read = int(rec.get("cached") if rec.get("cached") is not None else (rec.get("cache_read") or 0))
        c_out = int(rec.get("output") or 0)
        c_think = int(rec.get("thinking") or 0)
        is_fast = bool(rec.get("_fast"))
        before_total = sum(m["amount"] for m in cost.by_model.values())
        cost.add(rec.get("model"), input=raw_in, cache_write=cw5, cache_write_1h=cw1h,
                 cache_read=c_read, output=c_out, fast=is_fast)
        cost.fallback = prev_fb
        delta = sum(m["amount"] for m in cost.by_model.values()) - before_total
        if delta > 0:
            idx = min(23, max(0, int((float(at) - start_ts) / bucket_sec)))
            buckets[idx] += delta
        tokens["input"] += int(rec.get("input") or 0)
        tokens["cached"] += c_read
        tokens["output"] += c_out
        tokens["thinking"] += c_think
    res = cost.result() or {"total": 0.0, "estimated": False, "models": [], "groups": []}
    denom = tokens["input"] + tokens["cached"]
    return {
        "start": round(start_ts, 1),
        "end": round(end_ts, 1),
        "total": res["total"],
        "estimated": res["estimated"],
        "calls": cost.calls,
        "cacheHit": round(tokens["cached"] / denom, 4) if denom > 0 else None,
        "tokens": tokens,
        "models": res["models"],
        "groups": res["groups"],
        "buckets": [round(b, 6) for b in buckets],
    }


_WAKE_PRIORITY = {"user": 4, "timer": 3, "peer": 2, "system": 1}


def _wake_kind_of(item, agent_id=None):
    """Classify a turn-starting transcript item into 'user', 'timer', 'peer', or 'system'."""
    k = item.get("kind")
    if k == "user":
        return "user"
    if k == "wake":
        return "timer" if item.get("source") == "timer" else "system"
    if k == "inbox":
        cite = item.get("cite")
        if isinstance(cite, str) and cite.strip():
            return "user"
        sender = str(item.get("sender") or "").strip()
        if item.get("source") == "wake" or (agent_id and sender == agent_id):
            return "timer"
        if sender in ("", "agentix", "system", "swarmd"):
            return "system"
        return "peer"
    return None


def _coalesce_wakes_48h(wakes, start_ts, end_ts, gap=90.0, limit=240):
    """Clip wake events into `[start_ts, end_ts]` and merge bursts within `gap` seconds keeping highest priority."""
    raw = []
    for w in wakes or ():
        if isinstance(w, dict):
            ts, kind = w.get("ts"), w.get("kind")
        elif isinstance(w, (list, tuple)) and len(w) >= 2:
            ts, kind = w[0], w[1]
        else:
            continue
        if not isinstance(ts, (int, float)) or kind not in _WAKE_PRIORITY:
            continue
        ft = float(ts)
        if start_ts <= ft <= end_ts:
            raw.append((ft, kind))
    raw.sort(key=lambda r: r[0])
    merged = []
    for ft, kind in raw:
        if merged and ft - merged[-1][0] <= gap:
            if _WAKE_PRIORITY[kind] > _WAKE_PRIORITY[merged[-1][1]]:
                merged[-1][1] = kind
        else:
            merged.append([ft, kind])
    if len(merged) > limit:
        merged = merged[-limit:]
    return [{"ts": round(t, 1), "kind": k} for t, k in merged]


def _context_series_48h(call_records, start_ts, end_ts, max_points=120):
    """Downsampled `[[ts, tokens], ...]` real-time context curve over `[start_ts, end_ts]`, preserving cliff drops."""
    start_ts = float(start_ts)
    end_ts = float(end_ts)
    pts = []
    for rec in call_records or ():
        at = rec.get("at")
        if not isinstance(at, (int, float)) or at < start_ts or at > end_ts:
            continue
        if rec.get("_ctx") is not None:
            ctx = int(rec.get("_ctx") or 0)
        else:
            ctx = int(rec.get("input") or 0) + int(rec.get("cached") if rec.get("cached") is not None else (rec.get("cache_read") or 0))
        if ctx > 0:
            pts.append((float(at), ctx))
    if not pts:
        return []
    pts.sort(key=lambda r: r[0])
    if len(pts) <= max_points:
        return [[round(t, 1), c] for t, c in pts]
    span = max(1.0, end_ts - start_ts)
    min_dt = span / float(max_points)
    peak_ctx = max(c for _, c in pts)
    min_dc = max(20_000, int(peak_ctx * 0.04))
    out = [pts[0]]
    for i in range(1, len(pts) - 1):
        t, c = pts[i]
        pt, pc = out[-1]
        nt, nc = pts[i + 1]
        # Always preserve sharp cliffs (compaction / recycle): both pre-drop peak and post-drop trough
        drop_before = (pc - c) >= max(30_000, int(pc * 0.15))
        drop_after = (c - nc) >= max(30_000, int(c * 0.15))
        if drop_before or drop_after or (t - pt) >= min_dt or abs(c - pc) >= min_dc:
            out.append((t, c))
    out.append(pts[-1])
    return [[round(t, 1), c] for t, c in out]


def _timeline_72h_start(end_ts):
    """Align the 72-bucket hourly grid to whole clock hours so bucket 71 is the current clock hour."""
    return math.floor(float(end_ts) / 3600.0) * 3600.0 - 71.0 * 3600.0


def _classify_call_dot(item):
    """Classify a transcript item into a timeline dot category."""
    k = item.get("kind")
    if k in ("user", "inbox", "wake"):
        cite = (item.get("cite") or "").strip() if isinstance(item.get("cite"), str) else ""
        return "user" if (k == "user" or bool(cite)) else "wake"
    if k in ("agent", "commentary"):
        return "message"
    if k == "thought":
        return "thought"
    if k == "error":
        return "error"
    if k == "tool":
        t = item.get("tool") or {}
        if t.get("status") == "failed":
            return "error"
        nm = (t.get("name") or "").lower()
        ic = (t.get("icon") or "").lower()
        if "send_message" in nm or nm == "user_message":
            return "message"
        if any(tok in nm for tok in ("post", "read_board", "agentix", "spawn", "agents", "conversation", "no_reply", "subscribe")):
            return "board"
        if ic in ("terminal", "command") or any(tok in nm for tok in ("command", "exec", "bash", "shell", "terminal")):
            return "shell"
        if ic in ("description", "edit", "search", "folder", "code") or any(
            tok in nm for tok in ("read_file", "edit_file", "write_file", "grep", "find", "list_dir", "replace", "view_file", "apply_patch")
        ):
            return "file"
        return "file"
    return None


def _build_call_dots(items, start_ts, end_ts, bin_sec=60.0, limit=720):
    """Aggregate timestamped transcript items into per-minute categorized call dots over `[start_ts, end_ts]`."""
    if not items:
        return []
    bins = {}
    for it in items:
        ts = it.get("ts")
        if not isinstance(ts, (int, float)) or ts < start_ts or ts > end_ts:
            continue
        cat = _classify_call_dot(it)
        if not cat:
            continue
        slot = int(float(ts) // bin_sec)
        key = (slot, cat)
        prev = bins.get(key)
        if prev is None:
            bins[key] = [float(ts), cat, 1]
        else:
            prev[2] += 1
    rows = sorted(bins.values(), key=lambda r: r[0])
    if len(rows) > limit:
        # Keep all non-thought dots first (up to limit), then fill remaining budget with newest thoughts.
        priority = [r for r in rows if r[1] != "thought"]
        thoughts = [r for r in rows if r[1] == "thought"]
        if len(priority) >= limit:
            rows = priority[-limit:]
        else:
            keep_t = thoughts[-(limit - len(priority)):]
            rows = sorted(priority + keep_t, key=lambda r: r[0])
    return [{"ts": round(r[0], 1), "cat": r[1], "n": r[2]} for r in rows]


def timeline_72h(call_records, act72, now_ts=None, default_fallback="gemini-4-neon", items=None):
    """Synchronized 72-hour scrollable telemetry: clock-hour + 15-minute + 5-minute API-equivalent USD
    buckets, categorized call dots, 24h/72h spend & working time summaries, context curve, activity
    intervals, wakes, and compactions."""
    end_ts = float(now_ts if now_ts is not None else act72.get("end") or time.time())
    bucket_start = _timeline_72h_start(end_ts)
    fine_start = math.floor(end_ts / 900.0) * 900.0 - 287.0 * 900.0
    spend5m_start = math.floor(end_ts / 300.0) * 300.0 - 71.0 * 300.0
    last24_start = end_ts - 24.0 * 3600.0
    hourly_spend = [0.0] * 72
    hourly_calls = [0] * 72
    spend15m = [0.0] * 288
    calls15m = [0] * 288
    spend5m = [0.0] * 72
    calls5m = [0] * 72
    cost72 = Cost(default_fallback)
    cost24 = Cost(default_fallback)
    in24 = cached24 = 0
    for rec in call_records or ():
        at = rec.get("at")
        if not isinstance(at, (int, float)) or at < min(bucket_start, fine_start) or at > end_ts:
            continue
        fb = rec.get("_fallback") or default_fallback
        raw_in = int(rec.get("_raw_in") if rec.get("_raw_in") is not None else (rec.get("input") or 0))
        cw5 = int(rec.get("_cw5") or 0)
        cw1h = int(rec.get("_cw1h") or 0)
        c_read = int(rec.get("cached") if rec.get("cached") is not None else (rec.get("cache_read") or 0))
        c_out = int(rec.get("output") or 0)
        is_fast = bool(rec.get("_fast"))

        delta = 0.0
        if at >= bucket_start:
            prev_fb = cost72.fallback
            cost72.fallback = fb
            before72 = sum(m["amount"] for m in cost72.by_model.values())
            cost72.add(rec.get("model"), input=raw_in, cache_write=cw5, cache_write_1h=cw1h,
                       cache_read=c_read, output=c_out, fast=is_fast)
            cost72.fallback = prev_fb
            delta = sum(m["amount"] for m in cost72.by_model.values()) - before72

            idx = min(71, max(0, int((float(at) - bucket_start) / 3600.0)))
            if delta > 0:
                hourly_spend[idx] += delta
            hourly_calls[idx] += 1
        else:
            unit = Cost(fb)
            unit.add(rec.get("model"), input=raw_in, cache_write=cw5, cache_write_1h=cw1h,
                     cache_read=c_read, output=c_out, fast=is_fast)
            delta = sum(m["amount"] for m in unit.by_model.values())

        if at >= fine_start:
            idx15 = min(287, max(0, int((float(at) - fine_start) / 900.0)))
            if delta > 0:
                spend15m[idx15] += delta
            calls15m[idx15] += 1

        if at >= spend5m_start:
            idx5 = min(71, max(0, int((float(at) - spend5m_start) / 300.0)))
            if delta > 0:
                spend5m[idx5] += delta
            calls5m[idx5] += 1

        if at >= last24_start:
            prev_fb24 = cost24.fallback
            cost24.fallback = fb
            cost24.add(rec.get("model"), input=raw_in, cache_write=cw5, cache_write_1h=cw1h,
                       cache_read=c_read, output=c_out, fast=is_fast)
            cost24.fallback = prev_fb24
            in24 += int(rec.get("input") or 0)
            cached24 += c_read

    res72 = cost72.result() or {"total": 0.0, "estimated": False}
    res24 = cost24.result() or {"total": 0.0, "estimated": False}
    denom24 = in24 + cached24
    intervals72, work72 = _coalesce_intervals_48h(act72.get("intervals") or [], bucket_start, end_ts)
    _, work24 = _coalesce_intervals_48h(intervals72, last24_start, end_ts)
    dots = _build_call_dots(items, min(bucket_start, fine_start), end_ts) if items is not None else (act72.get("callDots") or [])
    return {
        "start": round(bucket_start, 1),
        "end": round(end_ts, 1),
        "bucketSeconds": 3600,
        "hourlySpend": [round(b, 6) for b in hourly_spend],
        "hourlyCalls": hourly_calls,
        "fineStart": round(fine_start, 1),
        "fineBucketSeconds": 900,
        "spend15m": [round(b, 6) for b in spend15m],
        "calls15m": calls15m,
        "spend5mStart": round(spend5m_start, 1),
        "spend5m": [round(b, 6) for b in spend5m],
        "calls5m": calls5m,
        "callDots": dots,
        "spend24h": res24["total"],
        "spend72h": res72["total"],
        "estimated": bool(res72["estimated"] or res24["estimated"]),
        "cacheHit24h": round(cached24 / denom24, 4) if denom24 > 0 else None,
        "workingSeconds24h": work24,
        "workingSeconds72h": work72,
        "intervals": intervals72,
        "compactions": _dedup_event_timestamps(act72.get("compactions") or [], bucket_start, end_ts),
        "wakes": _coalesce_wakes_48h(act72.get("wakes") or [], bucket_start, end_ts, limit=360),
        "contextSeries": _context_series_48h(call_records, bucket_start, end_ts, max_points=240),
    }


def activity_48h(items, now_ts=None, compactions=None, agent_id=None, start_ts=None):
    """Binary working vs idle intervals and wake events over the last 48 hours (or `[start_ts, now_ts]`), from timestamped transcript items."""
    end_ts = float(now_ts if now_ts is not None else time.time())
    start_ts = float(start_ts) if start_ts is not None else (end_ts - 48 * 3600)
    raw = []
    raw_wakes = []
    cur_start, cur_end, cur_extra = None, None, 0.0

    def flush():
        nonlocal cur_start, cur_end, cur_extra
        if cur_start is None:
            return
        t0, t1 = cur_start, cur_end if cur_end is not None else cur_start
        est_end = max(t1, t0 + max(8.0, min(cur_extra, 180.0)))
        if est_end - t0 > 600:
            est_end = t0 + 180.0
        if est_end >= start_ts and t0 <= end_ts:
            raw.append((max(start_ts, t0), min(end_ts, est_end)))
        cur_start, cur_end, cur_extra = None, None, 0.0

    for it in items:
        k = it.get("kind")
        ts = it.get("ts")
        if k in ("user", "inbox", "wake"):
            flush()
            if ts:
                ft = float(ts)
                cur_start = cur_end = ft
                wk = _wake_kind_of(it, agent_id=agent_id)
                if wk:
                    raw_wakes.append((ft, wk))
            continue
        if ts:
            ft = float(ts)
            if cur_start is None:
                cur_start = cur_end = ft
            else:
                if ft < cur_start:
                    cur_start = ft
                if ft > cur_end:
                    cur_end = ft
        if k == "tool":
            secs = (it.get("tool") or {}).get("secs")
            if isinstance(secs, (int, float)) and secs > 0:
                cur_extra += float(secs)
    flush()

    raw.sort(key=lambda r: r[0])
    merged = []
    for s, e in raw:
        if merged and s - merged[-1][1] <= 90.0:
            if e > merged[-1][1]:
                merged[-1][1] = e
        else:
            merged.append([s, e])
    work_sec = sum(max(1.0, e - s) for s, e in merged)
    return {
        "start": round(start_ts, 1),
        "end": round(end_ts, 1),
        "workingSeconds": round(work_sec, 1),
        "intervals": [[round(s, 1), round(e, 1)] for s, e in merged],
        "compactions": _dedup_event_timestamps(compactions, start_ts, end_ts),
        "wakes": _coalesce_wakes_48h(raw_wakes, start_ts, end_ts),
    }


def perf_summary(call_records):
    """Latency and throughput summary across a list of normalized per-call dicts."""
    if not call_records:
        return None
    ttfts = sorted(c["ttft"] for c in call_records if c.get("ttft") and c["ttft"] > 0)
    decs = [c for c in call_records if c.get("streaming") and c["streaming"] >= 1.0 and c.get("output")]
    dec_rates = sorted(round(c["output"] / c["streaming"]) for c in decs)
    pfs = [c for c in call_records if c.get("ttft") and c["ttft"] > 0 and c.get("input")]
    n = len(call_records)
    return {
        "sampleCalls": n,
        "ttftP50": round(_pct(ttfts, 0.5), 2) if ttfts else None,
        "ttftAvg": round(sum(ttfts) / len(ttfts), 2) if ttfts else None,
        "ttftP95": round(_pct(ttfts, 0.95), 2) if ttfts else None,
        "decode": round(sum(c["output"] for c in decs) / sum(c["streaming"] for c in decs)) if decs else None,
        "decodeP50": _pct(dec_rates, 0.5) if dec_rates else None,
        "prefill": round(sum(c["input"] for c in pfs) / sum(c["ttft"] for c in pfs)) if pfs else None,
        "avgInput": round(sum(c["input"] + c["cached"] for c in call_records) / n),
        "avgNew": round(sum(c["input"] for c in call_records) / n),
        "avgOutput": round(sum(c["output"] for c in call_records) / n),
    }


def _call_unit_cost(model, fallback, *, inp=0, cache_write=0, cache_write_1h=0, cache_read=0, out=0, fast=False):
    c = Cost(fallback)
    c.add(model, input=inp, cache_write=cache_write, cache_write_1h=cache_write_1h,
          cache_read=cache_read, output=out, fast=fast)
    res = c.result()
    return round(res["total"], 5) if res else 0.0


def _agy_call_context_used(chat_model):
    """Authoritative context window tokens for one agy chatModel call: real API billed prompt tokens
    (input + cache read + cache write), falling back to agy's local estimate only when usage is 0/absent."""
    if not isinstance(chat_model, dict):
        return 0
    u = chat_model.get("usage") or {}
    real = (int(u.get("inputTokens") or 0)
            + int(u.get("cacheReadTokens") or 0)
            + int(u.get("cacheWriteTokens") or u.get("cacheCreationTokens") or 0))
    if real > 0:
        return real
    window = (chat_model.get("chatStartMetadata") or {}).get("contextWindowMetadata") or {}
    return int(window.get("estimatedTokensUsed") or 0)


TOKEN_GROUP_TYPES = {
    0: "TOKEN_TYPE_UNSPECIFIED",
    1: "TOKEN_TYPE_SYSTEM_PROMPT",
    2: "TOKEN_TYPE_TOOLS",
    3: "TOKEN_TYPE_RULES",
    4: "TOKEN_TYPE_MCP_TOOLS",
    5: "TOKEN_TYPE_SKILLS",
    6: "TOKEN_TYPE_SUBAGENTS",
    7: "TOKEN_TYPE_CHAT_MESSAGES",
}
STEP_TYPE_NAMES = {
    14: "CORTEX_STEP_TYPE_USER_INPUT",
    15: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
    17: "CORTEX_STEP_TYPE_ERROR_MESSAGE",
}
STEP_SOURCE_MODEL = 2


def _pb_duration_str(m):
    """google.protobuf.Duration (seconds=1, nanos=2) as '1.234s', or None when empty."""
    secs, nanos = m.int(1), m.int(2)
    if not secs and not nanos:
        return None
    return "%.9fs" % (secs + nanos / 1e9)


def _pb_timestamp_str(m):
    """google.protobuf.Timestamp (seconds=1, nanos=2) as RFC 3339 UTC string, or None when empty."""
    secs, nanos = m.int(1), m.int(2)
    if not secs:
        return None
    base = time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(secs))
    return "%s.%09dZ" % (base, nanos) if nanos else base + "Z"


def _pb_packed_ints(values):
    """Decode a repeated integer field whether wire-encoded as packed bytes or unpacked ints."""
    out = []
    for raw in values:
        if isinstance(raw, int):
            out.append(raw)
        elif isinstance(raw, (bytes, bytearray)):
            n = shift = 0
            for b in raw:
                n |= (b & 0x7F) << shift
                if b & 0x80:
                    shift += 7
                    continue
                out.append(n)
                n = shift = 0
    return out


def _decode_gen_metadata(data):
    """Decode one `gen_metadata.data` protobuf row from agy's conversation SQLite DB."""
    m = Msg(data)
    cm = m.msg(1)
    u = cm.msg(17, 2)
    if not u.fields:
        u = cm.msg(4)
    usage = {}
    for fno, key in ((2, "inputTokens"), (3, "outputTokens"), (5, "cacheReadTokens"),
                     (9, "thinkingOutputTokens"), (10, "responseOutputTokens")):
        val = u.int(fno)
        if val:
            usage[key] = val
    chat_model = {"usage": usage}
    disp = cm.str(21)
    if disp:
        chat_model["modelDisplayName"] = disp
    resp = cm.str(19)
    if resp:
        chat_model["responseModel"] = resp
    ttft = _pb_duration_str(cm.msg(11))
    if ttft:
        chat_model["timeToFirstToken"] = ttft
    stream = _pb_duration_str(cm.msg(12))
    if stream:
        chat_model["streamingDuration"] = stream
    cw = cm.msg(9, 10)
    if cw.fields:
        cw_dict = {
            "estimatedTokensUsed": cw.int(1),
            "maxContextTokens": cw.int(4),
        }
        tb = cw.msg(3)
        if tb.fields:
            groups = []
            for g in tb.msgs(1):
                gd = {"name": g.str(1), "type": TOKEN_GROUP_TYPES.get(g.int(2), ""), "numTokens": g.int(4)}
                kids = g.msgs(5)
                if kids:
                    gd["children"] = [{"name": ch.str(1), "numTokens": ch.int(3)} for ch in kids]
                groups.append(gd)
            cw_dict["tokenBreakdown"] = {"groups": groups}
        chat_model["chatStartMetadata"] = {"contextWindowMetadata": cw_dict}
    return {"stepIndices": _pb_packed_ints(m.all(2)), "chatModel": chat_model}


def _agy_generator_metadata(s, last_only=False):
    """Read an Antigravity conversation's generator metadata directly from its SQLite DB."""
    try:
        path = s.db_path
    except (KeyError, AttributeError):
        return []
    if not path or not os.path.exists(path):
        return []
    query = ("SELECT data FROM gen_metadata ORDER BY idx DESC LIMIT 1" if last_only
             else "SELECT data FROM gen_metadata ORDER BY idx")
    try:
        rows = with_db(path, lambda con: con.execute(query).fetchall())
    except (sqlite3.Error, OSError):
        return []
    return [_decode_gen_metadata(data) for (data,) in rows if data]


def _agy_trajectory_steps(s):
    """Read an Antigravity conversation's steps (type, timing metadata, thinkingDuration) from SQLite."""
    try:
        path = s.db_path
    except (KeyError, AttributeError):
        return []
    if not path or not os.path.exists(path):
        return []
    try:
        rows = with_db(path, lambda con: con.execute(
            "SELECT idx, step_type, metadata, CASE WHEN step_type=15 THEN step_payload ELSE NULL END "
            "FROM steps ORDER BY idx").fetchall())
    except (sqlite3.Error, OSError):
        return []
    if not rows:
        return []
    out = [{} for _ in range(max(0, rows[-1][0] + 1))]
    for idx, step_type, meta, payload in rows:
        if idx < 0:
            continue
        md = Msg(meta) if meta else Msg(b"")
        md_dict = {}
        for fno, key in ((1, "createdAt"), (6, "viewableAt"), (7, "finishedGeneratingAt"),
                         (8, "completedAt"), (32, "startedAt")):
            ts = _pb_timestamp_str(md.msg(fno))
            if ts:
                md_dict[key] = ts
        exec_id = md.str(12)
        if exec_id:
            md_dict["executionId"] = exec_id
        if md.int(3) == STEP_SOURCE_MODEL:
            md_dict["source"] = "CORTEX_STEP_SOURCE_MODEL"
        tool_name = md.str(4, 2)
        if tool_name:
            md_dict["toolCall"] = {"name": tool_name}
        entry = {"type": STEP_TYPE_NAMES.get(step_type, ""), "metadata": md_dict}
        if step_type == 15 and payload:
            think = _pb_duration_str(Msg(payload).msg(20, 11))
            if think:
                entry["plannerResponse"] = {"thinkingDuration": think}
        out[idx] = entry
    return out


def _agy_context_usage(s):
    """Current context window (used, max_tokens) of an Antigravity conversation from its latest model call."""
    calls = _agy_generator_metadata(s, last_only=True)
    if not calls:
        return 0, 0
    last_model = calls[-1].get("chatModel") or {}
    window = (last_model.get("chatStartMetadata") or {}).get("contextWindowMetadata") or {}
    return _agy_call_context_used(last_model), int(window.get("maxContextTokens") or 0)


def _build_info_and_calls(s, now_ts=None, agent_id=None):
    """What /info reports, with every model call (for the per-call performance summary)."""
    with STORE.lock:
        s.read_db()
        items = list(s.db_items)
        resolved_agent_id = (getattr(STORE, "board", None) or {}).get(s.id) or agent_id
        step_compactions = []
        for idx, ((kind, _status, _), step_items) in s.steps.items():
            if kind == STEP_TYPE_CHECKPOINT:
                ts = s.step_times.get(idx) or (step_items[0].get("ts") if step_items else None)
                if ts:
                    step_compactions.append(float(ts))
        out = {"id": s.id, "title": s.title, "cwd": s.effective_cwd, "source": s.source,
               "model": s.effective_model, "updated": s.updated}
    times = [i["ts"] for i in items if i.get("ts")]
    out["created"] = min(times) if times else None
    out["messages"] = sum(1 for i in items if i["kind"] == "user")
    out["steps"] = sum(1 for i in items if i["kind"] == "tool")
    end_ts = float(now_ts if now_ts is not None else time.time())
    start_72 = _timeline_72h_start(end_ts)
    out["activity48h"] = activity_48h(items, now_ts=end_ts, compactions=step_compactions, agent_id=resolved_agent_id)
    act72 = activity_48h(items, now_ts=end_ts, compactions=step_compactions, agent_id=resolved_agent_id, start_ts=start_72)
    act = out["activity48h"]
    if s.source == "claude":
        cinfo, c_records = claude_info(s.db_path, s.effective_model, with_calls=True)
        c_compacts = cinfo.pop("_compactions", None)
        if c_compacts:
            act["compactions"] = _dedup_event_timestamps(step_compactions + c_compacts, act["start"], act["end"])
            act72["compactions"] = _dedup_event_timestamps(step_compactions + c_compacts, start_72, end_ts)
        act["contextSeries"] = _context_series_48h(c_records, act["start"], act["end"])
        out.update(cinfo)
        out["cost48h"] = cost_48h(c_records, act["start"], act["end"], default_fallback="claude-opus-5-5")
        out["timeline72h"] = timeline_72h(c_records, act72, now_ts=end_ts, default_fallback="claude-opus-5-5", items=items)
        return out, items, c_records, []
    if s.source == "codex":
        xinfo, x_records = codex_engine.codex_info(s.db_path, s.effective_model, with_calls=True)
        if xinfo:
            cost = Cost("gpt-6-3-astra")
            for rec in x_records:
                c_inp = rec.get("input", 0)
                c_read = rec.get("cached", rec.get("cache_read", 0))
                c_out = rec.get("output", 0)
                cost.add(rec.get("model"), input=c_inp, cache_read=c_read, output=c_out)
                rec["cost"] = _call_unit_cost(rec.get("model"), "gpt-6-3-astra",
                                              inp=c_inp, cache_read=c_read, out=c_out)
                rec["_fallback"] = "gpt-6-3-astra"
                rec["_raw_in"] = c_inp
            xinfo["cost"] = cost.result()
            xinfo["perf"] = perf_summary(x_records)
            out.update(xinfo)
        act["contextSeries"] = _context_series_48h(x_records or [], act["start"], act["end"])
        out["cost48h"] = cost_48h(x_records or [], act["start"], act["end"], default_fallback="gpt-6-3-astra")
        out["timeline72h"] = timeline_72h(x_records or [], act72, now_ts=end_ts, default_fallback="gpt-6-3-astra", items=items)
        return out, items, x_records or [], []
    calls = _agy_generator_metadata(s)
    if not calls:
        act["contextSeries"] = []
        out["cost48h"] = cost_48h([], act["start"], act["end"], default_fallback="gemini-4-neon")
        out["timeline72h"] = timeline_72h([], act72, now_ts=end_ts, default_fallback="gemini-4-neon", items=items)
        return out, items, [], []
    total = {"input": 0, "cached": 0, "output": 0, "thinking": 0}
    name = None
    # Gemini bills thinking as output and caches implicitly (no charge for the write), so inputTokens
    # is what was not read from the cache and outputTokens is everything written, thinking included.
    cost = Cost("gemini-4-neon")
    call_records = []
    for c in calls:
        m = c.get("chatModel") or {}
        u = m.get("usage") or {}
        inp = int(u.get("inputTokens") or 0)
        cached = int(u.get("cacheReadTokens") or 0)
        out_tokens = int(u.get("outputTokens") or 0)
        thinking = int(u.get("thinkingOutputTokens") or 0)
        # outputTokens counts thinking too; responseOutputTokens is the rest when given.
        reply = int(u["responseOutputTokens"]) if u.get("responseOutputTokens") else max(0, out_tokens - thinking)
        total["input"] += inp
        total["cached"] += cached
        total["output"] += reply
        total["thinking"] += thinking
        mname = m.get("modelDisplayName") or m.get("responseModel")
        name = m.get("modelDisplayName") or name
        billed_out = max(out_tokens, reply + thinking)
        cost.add(mname, input=inp, cache_read=cached, output=billed_out)
        ttft = seconds(m.get("timeToFirstToken")) or None
        stream = seconds(m.get("streamingDuration")) or None
        idxs = [int(i) for i in c.get("stepIndices") or []]
        call_records.append({
            "step": idxs[0] if idxs else None,
            "model": mname,
            "ttft": round(ttft, 2) if ttft else None,
            "streaming": round(stream, 2) if stream else None,
            "input": inp,
            "cached": cached,
            "output": billed_out,
            "thinking": thinking,
            "prefill": round(inp / ttft) if ttft and inp else None,
            "decode": round(billed_out / stream) if stream and stream >= 1 and billed_out else None,
            "cost": _call_unit_cost(mname, "gemini-4-neon", inp=inp, cache_read=cached, out=billed_out),
            "_fallback": "gemini-4-neon",
            "_raw_in": inp,
            "_ctx": _agy_call_context_used(m),
        })
    out.update(calls=len(calls), tokens=total, model_name=name, cost=cost.result(),
               context=context_parts(calls), perf=perf_summary(call_records))
    steps = _agy_trajectory_steps(s)
    if steps:
        out["time"] = time_parts(steps)
        traj_compacts = [
            stamp_of((st.get("metadata") or {}).get("createdAt"))
            for st in steps
            if st.get("type") == "CORTEX_STEP_TYPE_CHECKPOINT"
        ]
        traj_compacts = [t for t in traj_compacts if t]
        if traj_compacts:
            act["compactions"] = _dedup_event_timestamps(step_compactions + traj_compacts, act["start"], act["end"])
            act72["compactions"] = _dedup_event_timestamps(step_compactions + traj_compacts, start_72, end_ts)
        for rec in call_records:
            si = rec.get("step")
            if si is not None and 0 <= si < len(steps):
                rec["at"] = stamp_of((steps[si].get("metadata") or {}).get("createdAt"))
    else:
        for rec in call_records:
            si = rec.get("step")
            if si is not None and si in s.step_times:
                rec["at"] = s.step_times[si]
    act["contextSeries"] = _context_series_48h(call_records, act["start"], act["end"])
    out["cost48h"] = cost_48h(call_records, act["start"], act["end"], default_fallback="gemini-4-neon")
    out["timeline72h"] = timeline_72h(call_records, act72, now_ts=end_ts, default_fallback="gemini-4-neon", items=items)
    return out, items, call_records, steps


def session_calls(s):
    """Every model call of a conversation, whichever engine wrote it: when it began, its model, its tokens and what
    it would cost. The experiment harness (apps/swarm/eval) buckets these by turn; nothing else reads them."""
    info, _, records, _ = _build_info_and_calls(s)
    keep = ("at", "model", "input", "cached", "output", "thinking", "ttft", "streaming", "cost")
    return {"session": s.id, "source": s.source, "model": info.get("model_name") or info.get("model"),
            "calls": [{k: c.get(k) for k in keep if c.get(k) is not None} for c in records]}


def session_info(s, also_ids=None):
    """What a conversation has cost and holds: times, counts, 48h activity/cost (merged across any
    same-agent retired sessions passed via `also_ids`) and what fills the context window now."""
    now_ts = time.time()
    out, cur_items, all_calls, _ = _build_info_and_calls(s, now_ts=now_ts)
    if not also_ids:
        return out
    with STORE.lock:
        current_agent_id = (getattr(STORE, "board", None) or {}).get(s.id)
    seen = {s.id}
    act = out["activity48h"]
    t72 = out.get("timeline72h") or {}
    all_intervals = list(act.get("intervals") or [])
    all_compactions = list(act.get("compactions") or [])
    all_wakes = list(act.get("wakes") or [])
    all_intervals_72 = list(t72.get("intervals") or all_intervals)
    all_compactions_72 = list(t72.get("compactions") or all_compactions)
    all_wakes_72 = list(t72.get("wakes") or all_wakes)
    merged_calls = list(all_calls)
    merged_items = list(cur_items or [])
    merged_any = False
    for prev_id in also_ids[:12]:
        if not prev_id or prev_id in seen:
            continue
        seen.add(prev_id)
        with STORE.lock:
            prev_s = STORE.sessions.get(prev_id)
        if prev_s is None:
            continue
        try:
            prev_out, prev_items, prev_calls, _ = _build_info_and_calls(prev_s, now_ts=now_ts, agent_id=current_agent_id)
        except Exception:
            continue
        prev_act = prev_out.get("activity48h") or {}
        prev_t72 = prev_out.get("timeline72h") or {}
        all_intervals.extend(prev_act.get("intervals") or [])
        all_compactions.extend(prev_act.get("compactions") or [])
        all_wakes.extend(prev_act.get("wakes") or [])
        all_intervals_72.extend(prev_t72.get("intervals") or prev_act.get("intervals") or [])
        all_compactions_72.extend(prev_t72.get("compactions") or prev_act.get("compactions") or [])
        all_wakes_72.extend(prev_t72.get("wakes") or prev_act.get("wakes") or [])
        merged_calls.extend(prev_calls or [])
        merged_items.extend(prev_items or [])
        merged_any = True
    if merged_any:
        intervals, work_sec = _coalesce_intervals_48h(all_intervals, act["start"], act["end"])
        act["intervals"] = intervals
        act["workingSeconds"] = work_sec
        act["compactions"] = _dedup_event_timestamps(all_compactions, act["start"], act["end"])
        act["wakes"] = _coalesce_wakes_48h(all_wakes, act["start"], act["end"])
        act["contextSeries"] = _context_series_48h(merged_calls, act["start"], act["end"])
        default_fb = ("claude-opus-5-5" if s.source == "claude"
                      else "gpt-6-3-astra" if s.source == "codex"
                      else "gemini-4-neon")
        out["cost48h"] = cost_48h(merged_calls, act["start"], act["end"], default_fallback=default_fb)
        out["timeline72h"] = timeline_72h(
            merged_calls,
            {
                "end": now_ts,
                "intervals": all_intervals_72,
                "compactions": all_compactions_72,
                "wakes": all_wakes_72,
            },
            now_ts=now_ts,
            default_fallback=default_fb,
            items=merged_items,
        )
    return out


def claude_info(path, model=None, with_calls=False):
    """Tokens, context and where the time went for a Claude Code conversation, from its transcript.
    Claude Code writes one line per content block of a reply, all with the reply's id and usage, and
    stamps each line when it is written, not when the call began. A call starts at the line before its
    first block (your message or a tool's result), so the wait until the first block is written stands
    for the first token (it holds that block's streaming too); from there to its last block is writing.
    A tool runs from the reply that called it to its result; a wait on the board or a timer is not work.
    Gaps over 30 minutes are you, not work."""
    try:
        with open(path, encoding="utf-8") as f:
            lines = [json.loads(line) for line in f if line.strip()]
    except (OSError, ValueError):
        return ({}, []) if with_calls else {}
    calls, order, waits = {}, [], set()
    prev, prev_kind, runs = None, None, 0
    parts = {"first_token": 0.0, "output": 0.0, "tools": 0.0}
    compactions = []
    for e in lines:
        if not e.get("isSidechain") and (
            e.get("isCompactSummary") or (e.get("type") == "system" and e.get("subtype") == "compact_boundary")
        ):
            cts = stamp_of(e.get("timestamp"))
            if cts:
                compactions.append(cts)
        if e.get("isSidechain") or e.get("type") not in ("user", "assistant"):
            continue
        ts = stamp_of(e.get("timestamp"))
        msg = e.get("message") or {}
        if e["type"] == "assistant":
            mid = msg.get("id")
            if not mid or not msg.get("usage"):
                continue
            c = calls.get(mid)
            if c is None:
                c = calls[mid] = {"usage": msg["usage"], "model": msg.get("model"), "start": prev, "first": ts, "last": ts}
                order.append(mid)
            else:
                c["usage"], c["last"] = msg["usage"], ts or c["last"]
            for b in msg.get("content") or []:
                if isinstance(b, dict) and b.get("type") == "tool_use" and claude_waits(b.get("name")):
                    waits.add(b.get("id"))
            prev, prev_kind = ts or prev, "assistant"
        else:
            content = msg.get("content")
            results = [b for b in content if isinstance(b, dict) and b.get("type") == "tool_result"] \
                if isinstance(content, list) else []
            result = bool(results)
            waited = result and all(b.get("tool_use_id") in waits for b in results)
            if result and not waited and prev_kind == "assistant" and ts and prev and 0 <= ts - prev < 1800:
                parts["tools"] += ts - prev
            if not result:
                runs += 1
            prev, prev_kind = ts or prev, "user"
    if not calls:
        return ({}, []) if with_calls else {}
    total = {"input": 0, "cached": 0, "output": 0, "thinking": 0}
    # The cost splits the cache apart (a write costs 1.25x or 2x an input token, a read a tenth of
    # one or less); `tokens` keeps counting a write as new input, which is what Cache Hit reads.
    cost = Cost("claude-opus-5-5")
    call_records = []
    for mid in order:
        c = calls[mid]
        u = c["usage"]
        raw_inp = int(u.get("input_tokens") or 0)
        cc_inp = int(u.get("cache_creation_input_tokens") or 0)
        cr_inp = int(u.get("cache_read_input_tokens") or 0)
        out_tok = int(u.get("output_tokens") or 0)
        total["input"] += raw_inp + cc_inp
        total["cached"] += cr_inp
        total["output"] += out_tok
        wrote = u.get("cache_creation") or {}
        write_1h = int(wrote.get("ephemeral_1h_input_tokens") or 0)
        write_5m = int(wrote.get("ephemeral_5m_input_tokens") or 0)
        if not wrote:
            write_5m = cc_inp
        is_fast = u.get("speed") == "fast"
        cost.add(c.get("model"), input=raw_inp, cache_write=write_5m,
                 cache_write_1h=write_1h, cache_read=cr_inp,
                 output=out_tok, fast=is_fast)
        ttft = None
        if c["start"] and c["first"] and 0 <= c["first"] - c["start"] < 1800:
            ttft = c["first"] - c["start"]
            parts["first_token"] += ttft
        stream = None
        if c["first"] and c["last"]:
            s_dur = max(0.0, c["last"] - c["first"])
            parts["output"] += s_dur
            if s_dur > 0:
                stream = s_dur
        call_records.append({
            "at": c["start"] or c["first"],
            "model": c.get("model"),
            "ttft": round(ttft, 2) if ttft else None,
            "streaming": round(stream, 2) if stream else None,
            "input": raw_inp + cc_inp,
            "cached": cr_inp,
            "output": out_tok,
            "thinking": 0,
            "prefill": round((raw_inp + cc_inp) / ttft) if ttft and (raw_inp + cc_inp) else None,
            "decode": round(out_tok / stream) if stream and stream >= 1 and out_tok else None,
            "cost": _call_unit_cost(c.get("model"), "claude-opus-5-5", inp=raw_inp, cache_write=write_5m,
                                    cache_write_1h=write_1h, cache_read=cr_inp, out=out_tok, fast=is_fast),
            "_fallback": "claude-opus-5-5",
            "_raw_in": raw_inp,
            "_cw5": write_5m,
            "_cw1h": write_1h,
            "_fast": is_fast,
        })
    last = calls[order[-1]]["usage"]
    used = sum(int(last.get(k) or 0) for k in ("input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens"))
    window = 1_000_000 if "[1m]" in (model or "") or used > 200_000 else 200_000
    spent = sum(parts.values())
    result = {"calls": len(order), "tokens": total, "model_name": calls[order[-1]].get("model"),
              "cost": cost.result(),
              "perf": perf_summary(call_records),
              "context": {"used": used, "max": window, "groups": claude_context(lines, used)},
              "time": {"total": spent, "runs": runs,
                       "groups": [{"key": k, "name": TIME_NAMES[k], "seconds": round(v, 1)} for k, v in parts.items() if v >= 0.05]}}
    if compactions:
        result["_compactions"] = compactions
    return (result, call_records) if with_calls else result


def claude_waits(name):
    """A Claude Code tool that only waits: the board's wait, a scheduled wakeup."""
    name = str(name or "")
    return name.rsplit("__", 1)[-1] == "wait" or name == "ScheduleWakeup"


def claude_context(lines, used):
    """What fills a Claude Code conversation's context, by kind, estimated: the transcript has no
    breakdown. The first call after the last compaction holds the system prompt and tool definitions
    plus the few messages before it (counted at about three characters a token); the rest of the
    last call's input is split among the messages since by their length."""
    start = max((i for i, e in enumerate(lines) if e.get("isCompactSummary")), default=0)
    chars = {"summary": 0, "user": 0, "thinking": 0, "replies": 0, "results": 0}
    base = None

    def size(b):
        t = b.get("type")
        if t == "image":
            return 5000
        if t == "text":
            return len(b.get("text") or "")
        if t == "thinking":
            return len(b.get("thinking") or "")
        if t == "tool_use":
            return len(b.get("name") or "") + len(json.dumps(b.get("input"), ensure_ascii=False))
        if t == "tool_result":
            c = b.get("content")
            return len(c) if isinstance(c, str) else sum(size(x) for x in c or [] if isinstance(x, dict))
        return 0

    for e in lines[start:]:
        if e.get("isSidechain") or e.get("type") not in ("user", "assistant"):
            continue
        msg = e.get("message") or {}
        if e["type"] == "assistant" and base is None and msg.get("usage"):
            u = msg["usage"]
            first = sum(int(u.get(k) or 0) for k in ("input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens"))
            base = max(0, first - sum(chars.values()) // 3)
        content = msg.get("content")
        for b in content if isinstance(content, list) else [{"type": "text", "text": content or ""}]:
            if not isinstance(b, dict):
                continue
            if e["type"] == "user":
                key = "summary" if e.get("isCompactSummary") else "results" if b.get("type") == "tool_result" else "user"
            else:
                key = "thinking" if b.get("type") == "thinking" else "replies"
            chars[key] += size(b)
    if base is None or used <= 0:
        return []
    base = min(base, used)
    rest, total = used - base, sum(chars.values())
    groups = [{"key": "system", "name": "System and Tools", "tokens": base}]
    for k, n in chars.items():
        if n and total:
            groups.append({"key": k, "name": CONTEXT_NAMES[k], "tokens": round(rest * n / total)})
    return [g for g in groups if g["tokens"] > 0]


def turn_stats(s, step):
    """One turn, from agy's records: the turn is your message at or before step `step` up to your
    next one. Phases: pending (the runner took the message until agy recorded it; known only for the
    newest message since the runner started), preparing (until agy made the first model call), first
    token, working (from the first token to the turn's last step). Each model call: tokens, time to
    first token and streaming time, and the speeds they give: prefill = uncached input tokens over the
    time to first token (which also holds the network and the queue, so it is a lower bound), decode =
    output tokens (thinking included) over the streaming time."""
    calls = _agy_generator_metadata(s)
    steps = _agy_trajectory_steps(s)
    kinds = [st.get("type") or "" for st in steps]
    user = next((i for i in range(min(step, len(steps) - 1), -1, -1)
                 if kinds[i] == "CORTEX_STEP_TYPE_USER_INPUT"), None)
    if user is None:
        raise KeyError("turn")
    end = next((i for i in range(user + 1, len(steps)) if kinds[i] == "CORTEX_STEP_TYPE_USER_INPUT"), len(steps))

    def md(i, key):
        return stamp_of((steps[i].get("metadata") or {}).get(key))

    out_calls = []
    for c in calls:
        idx = [int(i) for i in c.get("stepIndices") or []]
        if not idx or not (user < idx[0] < end):
            continue
        m = c.get("chatModel") or {}
        u = m.get("usage") or {}
        ttft = seconds(m.get("timeToFirstToken")) or None
        stream = seconds(m.get("streamingDuration")) or None
        inp, cached = int(u.get("inputTokens") or 0), int(u.get("cacheReadTokens") or 0)
        out, thinking = int(u.get("outputTokens") or 0), int(u.get("thinkingOutputTokens") or 0)
        out_calls.append({
            "step": idx[0], "at": md(idx[0], "createdAt"), "model": m.get("modelDisplayName") or m.get("responseModel"),
            "ttft": ttft, "streaming": stream, "input": inp, "cached": cached, "output": out, "thinking": thinking,
            "prefill": round(inp / ttft) if ttft and inp else None,
            # A stream under a second arrives in a chunk or two: no speed to read from it.
            "decode": round(out / stream) if stream and stream >= 1 and out else None,
        })
    out_calls.sort(key=lambda c: c["step"])
    phases = {}
    took = md(user, "createdAt")
    cached_phase = s.ttft.get(user) or {}
    if cached_phase.get("pendingSecs") is not None:
        phases["pending"] = cached_phase["pendingSecs"]
    if out_calls and took and out_calls[0]["at"] and out_calls[0]["at"] >= took:
        phases["preparing"] = round(out_calls[0]["at"] - took, 3)
    if out_calls and out_calls[0]["ttft"]:
        phases["firstToken"] = out_calls[0]["ttft"]
        first = (out_calls[0]["at"] or 0) + out_calls[0]["ttft"]
        last = max((md(i, "completedAt") or md(i, "createdAt") or 0) for i in range(user, end))
        if out_calls[0]["at"] and last > first:
            phases["working"] = round(last - first, 3)
    return {"step": user, "phases": phases, "calls": out_calls}


CONTEXT_GROUPS = {"TOKEN_TYPE_SYSTEM_PROMPT": "system", "TOKEN_TYPE_TOOLS": "tools", "TOKEN_TYPE_MCP_TOOLS": "tools",
                  "TOKEN_TYPE_SKILLS": "skills", "TOKEN_TYPE_RULES": "rules"}
# In the order the app draws them: what agy sends every call, then the conversation itself.
CONTEXT_NAMES = {"system": "System Prompt", "tools": "Tool Definitions", "skills": "Skills", "rules": "Rules",
                 "summary": "Summary", "user": "Your Messages", "thinking": "Thinking", "replies": "Replies",
                 "results": "Tool Results", "notices": "Notices", "other": "Other"}
TIME_NAMES = {"first_token": "First Token", "thinking": "Thinking", "output": "Writing", "tools": "Tools",
              "retries": "Retries", "other": "Other"}
CONTEXT_MESSAGES = {"USER_INPUT": "user", "PLANNER_RESPONSE": "replies", "GENERIC": "results",
                    "CHECKPOINT": "summary", "SYSTEM_MESSAGE": "notices"}


def _calibrate_context_parts(parts, used):
    """Reconcile agy's local tokenBreakdown against authoritative billed `used` so group sums match `used`.
    When binary media (PDFs/images) in `results` or `user` grossly inflates the local estimate, absorb
    the excess into that dominant media-bearing group so text/system/thinking groups stay faithful;
    otherwise scale all groups proportionally with largest-remainder rounding."""
    if not parts or used <= 0:
        return parts
    raw_total = sum(parts.values())
    if raw_total <= 0 or raw_total == used:
        return parts
    if raw_total > used * 1.25:
        media_keys = [k for k in ("results", "user") if parts.get(k, 0) > 0]
        if media_keys:
            dom = max(media_keys, key=lambda k: parts[k])
            non_dom = raw_total - parts[dom]
            if parts[dom] > raw_total * 0.5 and non_dom < used * 0.9:
                out = dict(parts)
                out[dom] = used - non_dom
                return {k: v for k, v in out.items() if v > 0}
    exact = {k: v * used / raw_total for k, v in parts.items()}
    floored = {k: int(x) for k, x in exact.items()}
    rem = used - sum(floored.values())
    for k in sorted(parts, key=lambda k: (exact[k] - floored[k], parts[k]), reverse=True)[:rem]:
        floored[k] += 1
    return {k: v for k, v in floored.items() if v > 0}


def context_parts(calls):
    """What fills the context window as of the last model call, by kind. agy breaks it down into
    system prompt, tool definitions, skills, rules and subagents, plus one entry per message
    ("12: PLANNER_RESPONSE"; GENERIC is a tool result, CHECKPOINT the summary left by compacting,
    SYSTEM_MESSAGE what agy and the swarm slip in). A model reply holds its thinking, which the call
    that wrote it reports. Authoritative `used` comes from real API usage on the latest call
    (falling back to `estimatedTokensUsed` only when usage is 0/absent), and breakdown groups are
    calibrated so their sum equals `used`."""
    if not calls:
        return {"used": 0, "max": 0, "groups": []}
    last_model = calls[-1].get("chatModel") or {}
    window = (last_model.get("chatStartMetadata") or {}).get("contextWindowMetadata") or {}
    thought = {}
    for c in calls:
        u = (c.get("chatModel") or {}).get("usage") or {}
        if c.get("stepIndices"):
            thought[int(c["stepIndices"][0])] = int(u.get("thinkingOutputTokens") or 0)
    parts = {}

    def add(key, n):
        if n > 0:
            parts[key] = parts.get(key, 0) + n

    for g in (window.get("tokenBreakdown") or {}).get("groups") or []:
        n = int(g.get("numTokens") or 0)
        if g.get("type") != "TOKEN_TYPE_CHAT_MESSAGES":
            add(CONTEXT_GROUPS.get(g.get("type"), "other"), n)
            continue
        for m in g.get("children") or []:
            k = int(m.get("numTokens") or 0)
            index, _, kind = (m.get("name") or "").partition(": ")
            key = CONTEXT_MESSAGES.get(kind, "other")
            if key == "replies" and index.isdigit():
                t = min(k, thought.get(int(index), 0))
                add("thinking", t)
                k -= t
            add(key, k)
        add("other", n - sum(int(m.get("numTokens") or 0) for m in g.get("children") or []))
    used = _agy_call_context_used(last_model)
    parts = _calibrate_context_parts(parts, used)
    return {"used": used, "max": int(window.get("maxContextTokens") or 0),
            "groups": [{"key": k, "name": v, "tokens": parts[k]} for k, v in CONTEXT_NAMES.items() if k in parts]}


def stamp_of(text):
    """An RFC 3339 time from agy ("2026-11-22T02:46:21.564485Z") as epoch seconds."""
    if not text:
        return None
    head, _, frac = text.rstrip("Z").partition(".")
    try:
        return calendar.timegm(time.strptime(head, "%Y-%m-%dT%H:%M:%S")) + float("0." + (frac or "0"))
    except ValueError:
        return None


IDLE_GAP = 300  # a pause between steps longer than this is the agent idle (a retry backoff, a crash), not work


def time_parts(steps):
    """Where the agent's working time went: waiting for the first token, thinking, writing, running
    tools, retrying failed model calls (the pause before each of agy's error notices, its backoff
    included), and the rest (the short pauses between other steps of a run). Working time is the time some step
    of a run was busy, plus pauses under IDLE_GAP between them: the time between your messages, a
    wait on the board or a timer (QUIET_TOOLS) and longer silences inside a run are left out. Steps
    with no run (agy's "stream interrupted" notices) are no work at all."""
    runs = {}
    tools = []
    parts = {"first_token": 0.0, "thinking": 0.0, "output": 0.0, "tools": 0.0, "retries": 0.0, "other": 0.0}
    for st in steps:
        md = st.get("metadata") or {}
        created = stamp_of(md.get("createdAt"))
        run = md.get("executionId")
        if created is None or not run:
            continue
        done = stamp_of(md.get("completedAt")) or stamp_of(md.get("finishedGeneratingAt")) or created
        start = stamp_of(md.get("startedAt"))
        if (md.get("toolCall") or {}).get("name") in QUIET_TOOLS:
            done = min(done, start or created)
        kind = st.get("type") or ""
        runs.setdefault(run, []).append((created, max(created, done), kind == "CORTEX_STEP_TYPE_ERROR_MESSAGE"))
        if kind == "CORTEX_STEP_TYPE_PLANNER_RESPONSE":
            end = stamp_of(md.get("finishedGeneratingAt")) or done
            whole = max(0.0, end - created)
            visible = stamp_of(md.get("viewableAt"))
            first = min(whole, max(0.0, visible - created)) if visible else 0.0
            # thinkingDuration runs from the request, so it includes the wait for the first token.
            think = (st.get("plannerResponse") or {}).get("thinkingDuration")
            thinking = min(whole - first, max(0.0, seconds(think) - first)) if think else 0.0
            parts["first_token"] += first
            parts["thinking"] += thinking
            parts["output"] += whole - first - thinking
        elif md.get("source") == "CORTEX_STEP_SOURCE_MODEL" and start is not None and done > start:
            tools.append((start, done))
    # Tools can run side by side: count the time any tool was running once.
    reach = 0.0
    for start, end in sorted(tools):
        parts["tools"] += max(0.0, end - max(start, reach))
        reach = max(reach, end)
    worked = 0.0
    for spans in runs.values():
        spans.sort()
        reach = spans[0][0]
        for start, end, error in spans:
            gained = max(0.0, end - reach) if start - reach < IDLE_GAP else end - start
            worked += gained
            if error:
                parts["retries"] += gained
            reach = max(reach, end)
    parts["other"] = max(0.0, worked - sum(parts.values()))
    return {"total": max(worked, sum(parts.values())), "runs": len(runs),
            "groups": [{"key": k, "name": TIME_NAMES[k], "seconds": round(v, 1)} for k, v in parts.items() if v >= 0.05]}


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.0"
    server_version = "runner"

    def log_message(self, fmt, *args):
        pass

    def _json(self, code, obj):
        body = json.dumps(obj, ensure_ascii=False).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        # No gzip: the port proxy forwards Accept-Encoding but drops Content-Encoding,
        # so a compressed body reaches the app as unreadable bytes.
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _bytes(self, code, data, content_type, cache=None, etag=None):
        self.send_response(code)
        self.send_header("Content-Type", content_type)
        if cache:
            self.send_header("Cache-Control", cache)
        if etag:
            self.send_header("ETag", etag)
        # No gzip: the port proxy drops Content-Encoding.
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _send_file_security_headers(self, content_type, html_scripts=False, attach_html=True, attach_svg=True):
        self.send_header("X-Content-Type-Options", "nosniff")
        media = (content_type or "").split(";", 1)[0].strip().lower()
        if media in ("text/html", "application/xhtml+xml"):
            self.send_header("Content-Security-Policy", "sandbox allow-scripts allow-forms" if html_scripts else "sandbox")
            if attach_html:
                self.send_header("Content-Disposition", "attachment")
        elif media in ("image/svg+xml", "text/xml", "application/xml"):
            self.send_header("Content-Security-Policy", "sandbox")
            if attach_svg:
                self.send_header("Content-Disposition", "attachment")
        else:
            inline_safe = (
                media.startswith(("image/", "video/", "audio/", "font/"))
                or media in (
                    "application/pdf", "text/css", "text/javascript", "application/javascript",
                    "application/json", "text/plain", "text/markdown", "text/csv",
                    "text/tab-separated-values", "text/yaml", "application/toml", "application/x-ndjson",
                )
            )
            if not inline_safe:
                self.send_header("Content-Disposition", "attachment")

    def _serve_file(self, safe_path, st, content_type, thumb=False, cache="private, max-age=3600",
                    html_scripts=False, attach_html=True, attach_svg=True):
        etag = _file_etag(st, thumb=thumb)
        if _etag_matches(self.headers.get("If-None-Match"), etag):
            self.send_response(304)
            self.send_header("ETag", etag)
            if cache:
                self.send_header("Cache-Control", cache)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        total = st.st_size
        range_hdr = "" if thumb else (self.headers.get("Range") or "").strip()
        if range_hdr.startswith("bytes="):
            spec = range_hdr[6:].split(",", 1)[0].strip()
            start_s, _, end_s = spec.partition("-")
            try:
                if start_s == "" and end_s:
                    suffix = int(end_s)
                    start = max(0, total - suffix)
                    end = total - 1
                else:
                    start = int(start_s)
                    end = int(end_s) if end_s else total - 1
                if total == 0 or start < 0 or start >= total or end < start:
                    self.send_response(416)
                    self.send_header("Content-Range", "bytes */%d" % total)
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                end = min(end, total - 1)
                length = end - start + 1
                with open(safe_path, "rb") as f:
                    f.seek(start)
                    data = f.read(length)
                self.send_response(206)
                self.send_header("Content-Type", content_type)
                self._send_file_security_headers(content_type, html_scripts=html_scripts, attach_html=attach_html, attach_svg=attach_svg)
                self.send_header("Accept-Ranges", "bytes")
                self.send_header("Content-Range", "bytes %d-%d/%d" % (start, start + len(data) - 1, total))
                if cache:
                    self.send_header("Cache-Control", cache)
                if etag:
                    self.send_header("ETag", etag)
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)
                return
            except ValueError:
                pass
        with open(safe_path, "rb") as f:
            data = f.read()
        if thumb:
            data, content_type = _make_thumbnail(safe_path, st, data, content_type)
        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self._send_file_security_headers(content_type, html_scripts=html_scripts, attach_html=attach_html, attach_svg=attach_svg)
        self.send_header("Accept-Ranges", "bytes")
        if cache:
            self.send_header("Cache-Control", cache)
        if etag:
            self.send_header("ETag", etag)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _fs(self, raw):
        """GET /v1/fs/<absolute path>: a file on this Mac as it is, so a static page opened in the
        app (through a port proxy) loads its scripts, styles and images by relative path."""
        raw_path = unquote(raw[len("/v1/fs"):]) or "/"
        path = os.path.realpath(raw_path)
        if not os.path.exists(path):
            alt = _legacy_durable_to_artifacts(raw_path)
            if alt and os.path.exists(alt):
                path = os.path.realpath(alt)
        if os.path.isdir(path):
            if not raw.endswith("/"):
                self.send_response(301)
                self.send_header("Location", raw + "/")
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            path = os.path.join(path, "index.html")
        if not os.path.isfile(path):
            raise KeyError(path)
        content_type = mimetypes.guess_type(path)[0] or "application/octet-stream"
        if content_type.startswith("text/") or content_type in ("application/javascript", "application/json"):
            content_type += "; charset=utf-8"
        return self._serve_file(path, os.stat(path), content_type, cache="no-cache")

    def _raw_body(self, max_bytes=MAX_BODY_BYTES):
        raw_len = self.headers.get("Content-Length")
        if not raw_len:
            return b""
        try:
            n = int(raw_len)
        except ValueError:
            raise ValueError("invalid Content-Length")
        if n < 0:
            raise ValueError("invalid Content-Length")
        if n > max_bytes:
            raise BodyTooLarge("request body too large (max %d bytes)" % max_bytes)
        if not n:
            return b""
        prev_timeout = self.connection.gettimeout()
        self.connection.settimeout(BODY_READ_TIMEOUT)
        try:
            raw = self.rfile.read(n)
        except (socket.timeout, TimeoutError):
            raise BodyTimeout("request body read timed out")
        finally:
            try:
                self.connection.settimeout(prev_timeout)
            except OSError:
                pass
        if len(raw) < n:
            raise ValueError("incomplete request body")
        return raw

    def _body(self):
        raw = self._raw_body(MAX_BODY_BYTES)
        if not raw:
            return {}
        try:
            data = json.loads(raw)
        except ValueError:
            return {}
        return data if isinstance(data, dict) else {}

    def _timed(self, work):
        t0 = now()
        self.status = None
        try:
            if SHUTTING_DOWN.is_set():
                return self._json(503, {"error": "runner restarting"})
            return work()
        finally:
            ms = (now() - t0) * 1000
            path = urlparse(self.path).path
            if not path.endswith("/telemetry"):
                RECENT.append((t0, "http", {"method": self.command, "path": self.path[:160], "status": self.status,
                                            "ms": round(ms, 1)}))
            if not SHUTTING_DOWN.is_set() and not path.endswith("/events") and not path.endswith("/telemetry") and (ms > 1000 or (self.status or 0) >= 500):
                TELEMETRY.record("http_slow", ms=ms, method=self.command, path=re.sub(r"/[0-9a-f-]{36}", "/<id>", path),
                                 status=self.status)

    def send_response(self, code, message=None):
        self.status = code
        super().send_response(code, message)

    def do_GET(self):
        return self._timed(self._get)

    def do_POST(self):
        return self._timed(self._post)

    def do_DELETE(self):
        return self._timed(self._delete)

    def _get(self):
        url = urlparse(self.path)
        q = parse_qs(url.query)
        parts = [p for p in url.path.split("/") if p]
        try:
            if url.path.startswith("/v1/fs/"):
                return self._fs(url.path)
            if parts == ["v1", "health"]:
                return self._json(200, {"ok": ACP.ready.is_set(), "boot": EVENTS.boot, "seq": EVENTS.seq})
            if parts == ["v1", "notifications", "state"]:
                return self._json(200, STORE.notification_sync_state())
            if parts == ["v1", "board", "whose"]:
                q = parse_qs(url.query)
                return self._json(200, STORE.whose(
                    (q.get("conversation_id") or [None])[0],
                    (q.get("tool_use_id") or [None])[0],
                    nonce=(q.get("nonce") or [None])[0],
                ))
            if parts == ["v1", "board"]:
                # The board agents' conversations at work now (link.py tells swarmd of the turns it did not start), and
                # the titles their engines or the user gave them.
                return self._json(200, STORE.board_state())
            if parts == ["v1", "sessions"]:
                want_all = (q.get("all") or [""])[0].strip().lower() in ("1", "true", "yes")
                if want_all:
                    with STORE.lock:
                        rows = [s.summary() for s in STORE.sessions.values() if not s.subagent_of]
                    return self._json(200, {"boot": EVENTS.boot, "seq": EVENTS.seq, "sessions": rows, "appPrefs": app_prefs()})
                return self._json(200, {"boot": EVENTS.boot, "seq": EVENTS.seq, "sessions": STORE.list(),
                                        "appPrefs": app_prefs()})
            if len(parts) == 3 and parts[:2] == ["v1", "sessions"]:
                s = STORE.get(unquote(parts[2]))
                limit_raw = (q.get("limit") or [""])[0].strip()
                limit = None
                if limit_raw:
                    limit = int(limit_raw)
                    if limit <= 0:
                        raise ValueError("limit must be positive")
                before = (q.get("before") or [""])[0].strip() or None
                with STORE.lock:
                    s.read_db()
                    if STORE.booting and not s.snapshot_ready:
                        # Establish the first HTTP reader's baseline under the same lock as
                        # its page and sequence. A second GET must not consume its deltas.
                        s._flush_items(quiet=True)
                        s.dirty = True  # the pump still owes a state
                    detail, has_older, oldest_id = s.page(limit=limit, before=before)
                    return self._json(200, {
                        "boot": EVENTS.boot,
                        "seq": EVENTS.seq,
                        "has_older": has_older,
                        "oldest_id": oldest_id,
                        "session": detail,
                    })
            if parts == ["v1", "plugins", "overview"]:
                return self._json(200, {"plugins": PLUGIN_STATS.overview()})
            if len(parts) == 3 and parts[:2] == ["v1", "plugins"]:
                days = int((q.get("days") or ["7"])[0])
                return self._json(200, PLUGIN_STATS.detail(unquote(parts[2]), max(1, min(days, 90))))
            if len(parts) == 4 and parts[:2] == ["v1", "plugins"] and parts[3] == "icon":
                icon = pluginstats.icon_path(unquote(parts[2]))
                if not icon:
                    raise KeyError(parts[2])
                return self._serve_file(icon, os.stat(icon), "image/png", cache="private, max-age=86400")
            if parts == ["v1", "memory", "timeline"]:
                return self._json(200, memory_api("timeline", query=url.query))
            if parts == ["v1", "memory", "files"]:
                return self._json(200, memory_api("files"))
            if parts == ["v1", "memory", "status"]:
                return self._json(200, memory_api("status"))
            if parts == ["v1", "complete", "commands"]:
                sid = (q.get("session") or [""])[0].strip() or None
                folder = (q.get("folder") or [""])[0].strip() or None
                return self._json(200, {"commands": agy_commands(sid, folder)})
            if len(parts) == 4 and parts[:2] == ["v1", "sessions"] and parts[3] == "turn":
                return self._json(200, turn_stats(STORE.get(unquote(parts[2])), int((q.get("step") or ["0"])[0])))
            if len(parts) == 4 and parts[:2] == ["v1", "sessions"] and parts[3] == "info":
                also_raw = (q.get("also") or [""])[0]
                also_ids = [x.strip() for x in also_raw.split(",") if x.strip()][:8]
                return self._json(200, session_info(STORE.get(unquote(parts[2])), also_ids=also_ids))
            if len(parts) == 4 and parts[:2] == ["v1", "sessions"] and parts[3] == "calls":
                return self._json(200, session_calls(STORE.get(unquote(parts[2]))))
            if len(parts) == 4 and parts[:2] == ["v1", "sessions"] and parts[3] == "artifacts":
                sid = unquote(parts[2])
                if not valid_sid(sid):
                    raise KeyError(sid)
                arts = STORE.session_artifacts(sid, refresh=True)
                return self._json(200, {"boot": EVENTS.boot, "seq": EVENTS.seq, "session": sid, "artifacts": arts})
            if len(parts) >= 5 and parts[:2] == ["v1", "sessions"] and parts[3] == "artifacts":
                sid = unquote(parts[2])
                return self._json(200, STORE.artifact_detail(sid, parts[4:]))
            if len(parts) >= 5 and parts[:2] == ["v1", "sessions"] and parts[3] == "brain":
                sid = unquote(parts[2])
                thumb = (q.get("thumb") or [""])[0].lower() in ("1", "true", "yes")
                _, safe_path, st, content_type, _ = STORE.resolve_brain_file(sid, parts[4:])
                return self._serve_file(safe_path, st, content_type, thumb=thumb, cache="private, max-age=3600",
                                        html_scripts=True, attach_html=False, attach_svg=True)
            if len(parts) == 5 and parts[:2] == ["v1", "sessions"] and parts[3] == "items":
                item = STORE.get(unquote(parts[2])).full_item(unquote(parts[4]))
                return self._json(200 if item else 404, {"item": item})
            if len(parts) == 6 and parts[:2] == ["v1", "sessions"] and parts[3] == "media":
                s = STORE.get(unquote(parts[2]))
                step_m = re.fullmatch(r"s?(\d+)", unquote(parts[4]))
                idx_s = unquote(parts[5])
                if not step_m or not re.fullmatch(r"\d+", idx_s):
                    return self._json(400, {"error": "invalid media path"})
                thumb = (q.get("thumb") or [""])[0].lower() in ("1", "true", "yes")
                data, mime = s.media_bytes(int(step_m.group(1)), int(idx_s), thumb=thumb)
                return self._bytes(200, data, mime, cache="private, max-age=86400, immutable")
            if len(parts) == 5 and parts[:2] == ["v1", "sessions"] and parts[3] == "uploads":
                s = STORE.get(unquote(parts[2]))
                filename = unquote(parts[4])
                if (not filename or "/" in filename or "\\" in filename or "\x00" in filename
                        or filename in (".", "..") or os.path.basename(filename) != filename):
                    return self._json(400, {"error": "invalid filename"})
                folder = os.path.join(UPLOADS, s.id)
                safe_path = within_dir(folder, os.path.join(folder, filename))
                if not safe_path or not os.path.isfile(safe_path):
                    return self._json(404, {"error": "not found"})
                with open(safe_path, "rb") as f:
                    data = f.read()
                mime = sniff_mime(data, "") or mimetypes.guess_type(filename)[0] or "application/octet-stream"
                return self._bytes(200, data, mime, cache="private, max-age=86400, immutable")
            if parts == ["v1", "telemetry"]:
                return self._json(200, {"events": TELEMETRY.query(q)})
            if parts == ["v1", "telemetry", "summary"]:
                return self._json(200, TELEMETRY.summary(float((q.get("hours") or ["24"])[0])))
            if parts == ["v1", "meta"]:
                return self._json(200, {"models": STORE.models or [], "model": STORE.default_model,
                                        "claudeModels": STORE.claude_models or [], "claudeModel": STORE.claude_default,
                                        "codexModels": STORE.codex_models or [], "codexModel": STORE.codex_default,
                                        "claudeEngines": claude_engines_meta(),
                                        "agyEngines": agy_engines_meta(),
                                        "codexEngines": codex_engines_meta(),
                                        "engines": all_engines_meta(),
                                        "steering": steering()})
            if parts == ["v1", "control"]:
                return self._json(200, control())
            if parts == ["v1", "usage"]:
                return self._json(200, usage())
            if parts == ["v1", "usage", "agents"]:
                return self._json(200, agent_usage(max(1, min(int((q.get("days") or ["7"])[0]), 14))))
            if parts == ["v1", "processes"]:
                return self._json(200, processes.snapshot())
            if parts == ["v1", "settings"]:
                return self._json(200, settings())
            if parts == ["v1", "instructions"]:
                return self._json(200, instructions((q.get("target") or [""])[0].strip() or None))
            if parts == ["v1", "file"]:
                off = int((q.get("offset") or ["0"])[0] or 0)
                lim_raw = (q.get("limit") or [""])[0].strip()
                lim = int(lim_raw) if lim_raw else None
                tail = (q.get("tail") or ["0"])[0].strip().lower() in ("1", "true", "yes")
                return self._json(200, local_file((q.get("path") or [""])[0], offset=off, limit=lim, tail=tail))
            if parts == ["v1", "archive"]:
                member = (q.get("member") or [""])[0].strip() or None
                return self._json(200, archive_info((q.get("path") or [""])[0], member=member))
            if parts == ["v1", "events"]:
                return self._events(int((q.get("since") or ["0"])[0]), (q.get("boot") or [""])[0])
            if parts == ["v1", "asr", "direct"]:
                cfg = asr_direct_config((q.get("session_id") or [""])[0].strip() or None)
                if cfg is None:
                    return self._json(503, {"error": "Volcengine ASR is not configured (missing volcengine.json api_key)"})
                return self._json(200, cfg)
        except ForbiddenError as e:
            return self._json(403, {"error": str(e)})
        except BodyTooLarge as e:
            return self._json(413, {"error": str(e)})
        except KeyError:
            return self._json(404, {"error": "not found"})
        except ValueError as e:
            return self._json(400, {"error": str(e)})
        except AcpDetached as e:
            return self._json(503, {"error": str(e)})
        except AcpError as e:
            return self._json(502, {"error": str(e)})
        except Exception as e:
            log("GET failed", traceback.format_exc())
            return self._json(500, {"error": str(e)})
        self._json(404, {"error": "not found"})

    def _post(self):
        url = urlparse(self.path)
        q = parse_qs(url.query)
        parts = [p for p in url.path.split("/") if p]
        try:
            if len(parts) == 4 and parts[:3] == ["v1", "asr", "recordings"]:
                # A recording the app streamed to Volcengine itself, kept as a WAV for the agent (Send Audio as
                # Attachment, at the path /v1/asr/direct told it).
                pcm = self._raw_body(max_bytes=VOICE_RECORDING_MAX_BYTES)
                if not pcm:
                    raise ValueError("empty recording")
                return self._json(200, {"path": save_voice_recording(unquote(parts[3]), pcm)})
            body = self._body()
            if parts == ["v1", "sessions"]:
                recycle_from = (body.get("recycle_from") or "").strip() or None
                if recycle_from:
                    blocked = STORE.check_recycle_source(recycle_from)
                    if blocked:
                        return self._json(409, {"error": "recycle_busy", **blocked})
                device = (body.get("device") or self.headers.get("X-Agentix-Device") or "").strip() or None
                s = STORE.new_session((body.get("text") or "").strip(), body.get("cwd"), body.get("model"),
                                      body.get("attachments"), body.get("engine"), body.get("agent"),
                                      body.get("by"), title=body.get("title"),
                                      repo=body.get("repo"),
                                      device=device, message_id=body.get("message_id"))
                with STORE.lock:
                    sent_item = next((dict(p) for p in reversed(s.pending) if p.get("kind") == "user"), None)
                res = {"session": s.summary()}
                if sent_item is not None:
                    res["item"] = sent_item
                return self._json(200, res)
            if len(parts) >= 6 and parts[:2] == ["v1", "sessions"] and parts[3] == "artifacts" and parts[-1] == "feedback":
                sid = unquote(parts[2])
                res = STORE.artifact_feedback(sid, parts[4:-1], body.get("action"), body.get("text"))
                return self._json(200, res)
            if len(parts) == 5 and parts[:2] == ["v1", "sessions"] and parts[3:] == ["notifications", "dismiss"]:
                s = STORE.get(unquote(parts[2]))
                res = STORE.dismiss_notifications(s, device_id=body.get("device_id"))
                return self._json(200, res)
            if len(parts) == 4 and parts[:2] == ["v1", "sessions"]:
                s = STORE.get(unquote(parts[2]))
                if parts[3] == "messages":
                    STORE.mark_board(s.id, body.get("agent"))
                    if (not body.get("agent") and s.id not in STORE.board and s.source in ("cli", "claude", "codex")
                            and not s.subagent_of and not os.environ.get("RUNNER_NO_AGY")):
                        eng = (getattr(s, "account", "claude-code") if s.source == "claude"
                               else getattr(s, "account", "codex") if s.source == "codex"
                               else STORE.agy_account_of(s.id))
                        threading.Thread(target=STORE.on_board, args=(s, eng), daemon=True).start()
                    text = (body.get("text") or "").strip()
                    if not text and not body.get("attachments"):
                        return self._json(400, {"error": "text is empty"})
                    device = (body.get("device") or self.headers.get("X-Agentix-Device") or "").strip() or None
                    item = STORE.send(s, text, body.get("attachments"), bool(body.get("invert")),
                                      by=body.get("by"), device=device, message_id=body.get("message_id"))
                    return self._json(202, {"ok": True, "item": item})
                if parts[3] == "error":
                    text = (body.get("text") or "").strip()
                    if not text:
                        return self._json(400, {"error": "text is empty"})
                    STORE.record_error(s, text)
                    return self._json(200, {"ok": True})
                if parts[3] == "read":
                    res = STORE.mark_read(s, device_id=body.get("device_id"))
                    return self._json(200, res)
                if parts[3] == "organize":
                    STORE.organize(s, body)
                    return self._json(200, {"ok": True})
                if parts[3] == "cancel":
                    STORE.cancel(s)
                    return self._json(200, {"ok": True})
                if parts[3] == "model":
                    STORE.set_model(s, body.get("model"), engine=body.get("engine"), lazy=bool(body.get("lazy")))
                    return self._json(200, {"ok": True})
            if parts == ["v1", "board", "names"]:
                STORE.board_directory(body)
                return self._json(200, {"ok": True})
            if parts == ["v1", "presence"]:
                res = STORE.update_presence(
                    body.get("device_id"),
                    body.get("active_session"),
                    bool(body.get("active")),
                )
                return self._json(200, res)
            if parts == ["v1", "reports"]:
                return self._json(200, save_report(body))
            if parts == ["v1", "prefs"]:
                return self._json(200, write_app_prefs(body))
            if parts == ["v1", "control"]:
                return self._json(200, write_control(body.get("key"), body.get("value")))
            if parts == ["v1", "settings"]:
                write_settings(body)
                return self._json(200, settings())
            if parts == ["v1", "instructions"]:
                return self._json(200, write_instructions(body, target=(q.get("target") or [""])[0].strip() or None))
            if len(parts) == 4 and parts[:2] == ["v1", "plugins"] and parts[3] == "check":
                r = PLUGIN_STATS.check(unquote(parts[2]))
                return self._json(200, {"check": r or PLUGIN_STATS.last_check(unquote(parts[2]))})
            if len(parts) == 3 and parts[:2] == ["v1", "memory"] and parts[2] in ("write", "dream"):
                return self._json(200, memory_api(parts[2], body=body))
            if len(parts) == 3 and parts[:2] == ["v1", "plugins"]:
                set_plugin(unquote(parts[2]), bool(body.get("enabled")))
                return self._json(200, {"plugin": PLUGIN_STATS.row(unquote(parts[2]))})
            if len(parts) == 3 and parts[:2] == ["v1", "requests"]:
                STORE.answer(parts[2], body)
                return self._json(200, {"ok": True})
        except ForbiddenError as e:
            return self._json(403, {"error": str(e)})
        except BodyTimeout as e:
            self.close_connection = True
            return self._json(408, {"error": str(e)})
        except BodyTooLarge as e:
            return self._json(413, {"error": str(e)})
        except KeyError:
            return self._json(404, {"error": "not found"})
        except ValueError as e:
            return self._json(400, {"error": str(e)})
        except ReadOnly:
            return self._json(409, {"error": "This conversation is read-only"})
        except Busy as e:
            return self._json(503, {"error": str(e)})
        except ConflictError as e:
            return self._json(409, {"error": str(e)})
        except AcpDetached as e:
            return self._json(503, {"error": str(e)})
        except AcpError as e:
            return self._json(502, {"error": str(e)})
        except Exception as e:
            log("POST failed", traceback.format_exc())
            return self._json(500, {"error": str(e)})
        self._json(404, {"error": "not found"})

    def _delete(self):
        parts = [p for p in urlparse(self.path).path.split("/") if p]
        try:
            if parts == ["v1", "instructions"]:
                q = parse_qs(urlparse(self.path).query)
                return self._json(200, delete_instruction_rule((q.get("target") or [""])[0].strip()))
        except KeyError:
            return self._json(404, {"error": "not found"})
        except ValueError as e:
            return self._json(400, {"error": str(e)})
        except Exception as e:
            log("DELETE failed", traceback.format_exc())
            return self._json(500, {"error": str(e)})
        self._json(404, {"error": "not found"})

    def _events(self, since, boot):
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        # A client ahead of this log holds another boot's number, whatever boot it names: it reloads.
        if (boot and boot != EVENTS.boot) or since > EVENTS.seq:
            since = -1
        start = now()
        sent, ended = 0, "rotated"
        try:
            self.wfile.write(("retry: 2000\n: %s\n\n" % (" " * 2048)).encode())  # push past proxy buffers
            self.wfile.flush()
            while now() - start < 600:
                if SHUTTING_DOWN.is_set():
                    ended = "shutdown"
                    break
                if since < 0:
                    batch, head_seq = None, EVENTS.seq
                else:
                    batch, head_seq = EVENTS.since_v(since, 15)
                if SHUTTING_DOWN.is_set():
                    ended = "shutdown"
                    break
                if batch is None:
                    reset_ev = {"type": "reset", "boot": EVENTS.boot, "seq": EVENTS.seq}
                    if STORE.models:
                        reset_ev["models"] = STORE.models
                    self.wfile.write(("data: %s\n\n" % json.dumps(reset_ev, ensure_ascii=False)).encode())
                    since = head_seq
                elif not batch:
                    self.wfile.write(b": ping\n\n")
                    since = head_seq
                else:
                    for ev in batch:
                        self.wfile.write(("data: %s\n\n" % json.dumps(ev, ensure_ascii=False)).encode())
                    sent += len(batch)
                    since = head_seq
                self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError, socket.timeout, TimeoutError, OSError) as e:
            ended = type(e).__name__
        TELEMETRY.record("sse_end", ms=(now() - start) * 1000, ended=ended, events=sent)


def raise_open_files():
    """Lift the soft limit on open files to the hard one. launchd starts the runner on a Mac with 256, which every
    open stream, socket, ACP pipe and conversation file shares; on 2026-12-03 an app reconnecting in a loop used them
    up for 25 minutes, and with no file left the runner could not say whose a board call was, so new agents' first
    calls went to stray outside agents (posas). macOS refuses more than OPEN_MAX (10240) per process."""
    soft, hard = resource.getrlimit(resource.RLIMIT_NOFILE)
    want = min(hard if hard != resource.RLIM_INFINITY else 1 << 20, 10240 if sys.platform == "darwin" else 1 << 20)
    if soft < want:
        with contextlib.suppress(ValueError, OSError):
            resource.setrlimit(resource.RLIMIT_NOFILE, (want, hard))


_SHUTDOWN_LOCK = threading.Lock()
_SHUTDOWN_STARTED = False
_RUNNER_LOCK_FD = None
_HTTP_SERVER = None


def _acquire_runner_lock(timeout=3.0):
    """Hold an exclusive lock for this runner port before touching agyhost sockets, R2 state, or swarmd.
    Opened with Python's default O_CLOEXEC so child agyhost and service processes never inherit it."""
    if os.environ.get("RUNNER_NO_AGY"):
        return None
    os.makedirs(STATE, exist_ok=True)
    name = "runner.lock" if PORT == 41120 else "runner-%d.lock" % PORT
    lock_path = os.path.join(STATE, name)
    fd = open(lock_path, "a+")
    deadline = time.monotonic() + timeout
    while True:
        try:
            fcntl.flock(fd.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            fd.seek(0)
            fd.truncate()
            fd.write("%d\n" % os.getpid())
            fd.flush()
            return fd
        except OSError:
            if time.monotonic() >= deadline:
                fd.close()
                return False
            time.sleep(0.2)


def _bind_http_server(timeout=3.0):
    """Bind 127.0.0.1:PORT before touching engine hosts, retrying briefly if an exiting runner is finishing."""
    ThreadingHTTPServer.daemon_threads = True
    # The default listen queue is 5. On macOS a connect beyond a full queue is answered with a reset at once, so a
    # moment where the accept loop waits for the GIL while a dozen turns poll at once killed link turns with
    # ECONNRESET (2026-12-02). 128 is the system's cap (kern.ipc.somaxconn).
    ThreadingHTTPServer.request_queue_size = 128
    deadline = time.monotonic() + timeout
    while True:
        try:
            return ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
        except OSError:
            if time.monotonic() >= deadline:
                raise
            time.sleep(0.2)


def _begin_shutdown(reason, full):
    """Gracefully exit the runner while keeping agyhost and running engine turns alive.
    `full=False` (SIGUSR1, in-place restart via install.sh) leaves services running and ~/drive mounted;
    `full=True` (SIGTERM, container stop) stops services, unmounts ~/drive, and flushes all R2 state."""
    global _SHUTDOWN_STARTED
    with _SHUTDOWN_LOCK:
        if _SHUTDOWN_STARTED:
            return
        _SHUTDOWN_STARTED = True
    # Silence every outbound channel immediately (0 ms) before closing any engine socket: no SSE events,
    # no HTTP answers, no pushes, and Acp.handing_off() stays True for all Antigravity and Claude hosts.
    SHUTTING_DOWN.set()
    EVENTS.close()
    STORE.wake()

    def run():
        log(reason + ": detaching engine hosts" + (" and flushing state" if full else " (in-place restart)"))
        with contextlib.suppress(Exception):
            link.halt()
        srv = _HTTP_SERVER
        if srv is not None:
            with contextlib.suppress(Exception):
                srv.shutdown()
            with contextlib.suppress(Exception):
                srv.server_close()
        ACP.detach_all()
        CLAUDE.detach_all()
        CODEX.detach_all()
        with contextlib.suppress(Exception):
            STORE.save_pending()
        with contextlib.suppress(Exception):
            TELEMETRY.flush()
        if r2state.ENABLED:
            if full:
                r2state.run_before_exit()
                if not r2state.flush(90):
                    log("shutdown failed: state recovery or flush incomplete")
                    os._exit(1)
                    return
            else:
                # Same-machine SIGUSR1 in-place restart: local disk and agyhosts stay intact. Never burn
                # up to 8s waiting on R2 uploads while offline; hand any pending saves to the next runner.
                r2state.abort_waits()
                r2state.mark_in_place_restart()
        os._exit(0)

    threading.Thread(target=run, daemon=False).start()


def main():
    global _RUNNER_LOCK_FD, _HTTP_SERVER, SANDBOX
    log("runner starting on", PORT)
    raise_open_files()
    os.makedirs(STATE, exist_ok=True)
    # Acquire single-instance ownership and bind our HTTP port BEFORE touching agyhost sockets, R2 state,
    # or swarmd so an overlapping start can never displace a live runner or disturb running engine hosts.
    lock_fd = _acquire_runner_lock()
    if lock_fd is False:
        log("another runner holds the runner lock for port %d; exiting before touching engine hosts" % PORT)
        sys.exit(1)
    _RUNNER_LOCK_FD = lock_fd
    try:
        server = _bind_http_server()
    except OSError as e:
        log("could not bind 127.0.0.1:%d (%s); exiting before touching engine hosts" % (PORT, e))
        sys.exit(1)
    _HTTP_SERVER = server
    signal.signal(signal.SIGTERM, lambda *_: _begin_shutdown("SIGTERM", full=True))
    if hasattr(signal, "SIGUSR1"):
        signal.signal(signal.SIGUSR1, lambda *_: _begin_shutdown("SIGUSR1", full=False))
    if not os.environ.get("RUNNER_NO_AGY"):  # a second copy for reading only, when testing
        SANDBOX = sandbox_backend()
        log("sandbox:", SANDBOX)
        settle_queued_messages()
        ACP.start()
        if agy_binary():  # a machine without Antigravity would otherwise retry it every few seconds
            ACP.get(HOME)  # warm: new chats without a folder come from here
            threading.Thread(target=_agy_warm_usage, daemon=True, name="agy-usage-warm").start()
        CLAUDE.start()
        CODEX.start()
        threading.Thread(target=STORE._release_loop, daemon=True).start()
        AGY_UPDATER.start()
    threading.Thread(target=STORE.pump, daemon=True).start()
    PLUGIN_STATS.start()
    AGENT_USE.start()
    if not os.environ.get("RUNNER_NO_AGY"):
        r2state.BEFORE_EXIT.append(_save_claude_oauth_dirs)
        r2state.BEFORE_EXIT.append(_save_codex_oauth_dirs)
        r2state.start(STORE, register_signal=False)
        link.start()
        shared.start()
        threading.Thread(target=_claude_oauth_keepalive, daemon=True, name="claude-oauth-keepalive").start()
        if os.path.exists(os.path.join(HOME, ".config", "agentix", "runner.key")):
            global PUSH_VIA_SWARMD
            PUSH_VIA_SWARMD = True
            threading.Thread(target=push_loop, daemon=True).start()
    server.serve_forever(poll_interval=0.05)
    if SHUTTING_DOWN.is_set():
        # Stay alive until _begin_shutdown's thread finishes flushing R2 and calls os._exit(0).
        threading.Event().wait()


if __name__ == "__main__":
    main()
