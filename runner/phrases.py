"""Text helpers for tool rows (tools.py): telling whether a model-written summary opens with a verb
("check skills"), cutting text at a word, quoting, and reading timers and cron schedules as words.
Rows use the plain verb as written; nothing is inflected (2026-11-30).

Standard library only, Python 3.9 (the work Mac's system Python).
"""

import re

MAX = 80  # characters before a phrase is cut at a word boundary

# Verbs agy's models and Claude Code open a summary with ("check …", "run …"). A summary whose first
# word is one of these (or re-/auto-/un- one of these, or ends in "-<verb>") shows that word as the
# row's action; any other summary shows as "Run" + the summary.
VERBS = set("""
    add use adjust align analyze annotate append apply archive ask assemble assess audit backfill backup
    ban be begin benchmark bisect block bootstrap bring build bump buy calculate call cancel capture
    catch change chat check choose clean clear click clone close collect commit compare compile
    complete compute configure confirm connect convert copy correlate count crawl create curl cut
    debug decode delete deploy detect diagnose diff dig disable do download draw drop dump edit
    embed enable enlarge enumerate estimate evaluate examine execute expand export extract
    fast-forward feed fetch fill filter finalize find finish fix flush follow force format generate
    gather get give go grab grade grep handle hash hold identify import index initialize inline
    inspect install investigate join jot keep kill know label launch lay lead leave let list load
    locate log look make map mark measure merge migrate monitor mount move navigate note notify
    observe open overwrite parse patch pause peek pin ping plan plot poll pop post prepare
    prerender preview print probe profile prune pull push put query queue read rebase record recover
    redraw refine refresh regenerate register reload remove rename render reorder repair replace
    reply report reproduce request reset resize resolve restart restore resume retry return review
    revert rip run sample save scaffold scan schedule score scroll search see seek select send serve
    set ship show shut simplify simulate skim skip sleep smoke-test snapshot sort spin split spot
    squash stage start stash stat stop stream strip submit sum summarize swap switch sync tag tail
    take tell terminate test think touch trace track train transcribe transfer trigger trim
    truncate try tune type uncomment understand uninstall unlock unpack unzip update upgrade upload
    validate verify view visit wait wake walk watch wrap write zip
""".split())


def is_verb(word):
    low = word.lower().rstrip(",;:.")
    if low in VERBS:
        return True
    for pre in ("re-", "re", "auto-", "un", "full-", "pre-"):
        if low.startswith(pre) and low[len(pre):] in VERBS:
            return True
    head, _, tail = low.rpartition("-")
    return bool(head) and tail in VERBS


def base(word):
    """The plain verb behind a summary's first word ("Listing" -> "List", "Checked" -> "Check"),
    or None when it is not a verb. Summaries come written in any form; rows show the plain one."""
    w = word.rstrip(",;:.")
    low = w.lower()
    if is_verb(low):
        return w
    cands = []
    for suf, adds in (("ing", ("", "e")), ("ied", ("y",)), ("ies", ("y",)), ("ed", ("", "e")), ("es", ("",)), ("s", ("",))):
        if low.endswith(suf) and len(low) > len(suf) + 1:
            stem = low[: -len(suf)]
            cands += [stem + a for a in adds]
            if suf in ("ing", "ed") and len(stem) > 2 and stem[-1] == stem[-2]:
                cands.append(stem[:-1])  # running -> run, stopped -> stop
    for c in cands:
        if is_verb(c):
            return w[:1] + c[1:]
    return None


def clip(text, n=MAX):
    """Cut at a word boundary, closing an open quote."""
    text = " ".join(str(text).split())
    if len(text) <= n:
        return text
    cut = text[:n].rsplit(" ", 1)[0] if " " in text[:n] else text[:n]
    # Text without spaces (Chinese) cuts anywhere, not at a space far back.
    if len(cut) < n * 0.7:
        cut = text[:n]
    cut = cut.rstrip(",;:-/ ")
    if cut.count('"') % 2:
        return cut + '…"'
    return cut + "…"


def quote(text, n=50):
    """Free text in double quotes; text that already carries its own quotes stays as written."""
    text = str(text).strip()
    if '"' in text:
        return clip(text, n)
    return '"%s"' % clip(text, n)


def _num(v):
    try:
        return int(v)
    except (TypeError, ValueError):
        return None


def _span(seconds):
    s = _num(seconds) or 0
    if s >= 3600 and s % 3600 == 0:
        h = s // 3600
        return "%d hour%s" % (h, "" if h == 1 else "s")
    m = max(1, round(s / 60)) if s >= 60 else 0
    if m:
        return "%d minute%s" % (m, "" if m == 1 else "s")
    return "%d second%s" % (s, "" if s == 1 else "s")


def cron_words(expr):
    f = str(expr or "").split()
    if len(f) != 5:
        return 'on schedule "%s"' % expr
    mi, h, dom, mon, dow = f
    rest_all = dom == "*" and mon == "*" and dow == "*"
    m = re.fullmatch(r"\*/(\d+)", mi)
    if m and h == "*" and rest_all:
        n = int(m.group(1))
        return "every minute" if n == 1 else "every %d minutes" % n
    if mi == "*" and h == "*" and rest_all:
        return "every minute"
    m = re.fullmatch(r"\*/(\d+)", h)
    if mi.isdigit() and m and rest_all:
        n = int(m.group(1))
        return "every hour" if n == 1 else "every %d hours" % n
    if mi.isdigit() and h == "*" and rest_all:
        return "every hour"
    if mi.isdigit() and h.isdigit() and rest_all:
        return "daily at %02d:%02d" % (int(h), int(mi))
    return 'on schedule "%s"' % expr


def _tag(prompt):
    """The [label] a scheduled prompt opens with, if any."""
    m = re.match(r"\s*\[([^\]\n]{1,40})\]", str(prompt or ""))
    return m.group(1).strip() if m else ""
