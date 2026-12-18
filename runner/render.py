"""The role skills (agentix, orchestrate, worker, monitor) are written once, here, for any deployment, and rendered
for one: `{{name}}` is the person the board works for ("the user", or a name), `{{Name}}` the same at the start of a
sentence, `{{id}}` their board id, `{{he}}` `{{him}}` `{{his}}` `{{himself}}` (and `{{He}}`) their pronouns,
`{{language}}` the language replies are written in, `{{prefix}}` what skill names start with where the skills are
installed (`agentix:` in a plugin, nothing where they are installed on their own), and
`{{other_tools}}` examples of tools outside the board. `{{singular|plural}}` picks a verb form for the pronoun
("{{drops|drop}}").

plugins/build.py renders them into plugins/agentix/ with the values in its plugin.yaml (`render:`). On a machine of
the public Core, runner/home.py renders them, with the guide, the principles, MEMORY-RULES.md and the Wiki's seed
files (apps/swarm/home), for the person `agentix up` was given. Standard library only.
"""

import re

DEFAULTS = {
    "name": "the user", "Name": "The user", "id": "user", "pronoun": "they", "language": "the user's language",
    "prefix": "", "other_tools": "web search, mail, calendar, ...",
}
PRONOUNS = {
    "he": ("he", "him", "his", "himself"),
    "she": ("she", "her", "her", "herself"),
    "they": ("they", "them", "their", "themselves"),
}
_CHOICE = re.compile(r"\{\{([^{}|\n]+)\|([^{}|\n]+)\}\}")
_FIELD = re.compile(r"\{\{(\w+)\}\}")


def render(text, values=None):
    v = {**DEFAULTS, **(values or {})}
    he, him, his, himself = PRONOUNS[v["pronoun"]]
    v.update(he=he, He=he.capitalize(), him=him, his=his, himself=himself)
    text = _CHOICE.sub(lambda m: m.group(2) if v["pronoun"] == "they" else m.group(1), text)
    return _FIELD.sub(lambda m: v[m.group(1)], text)  # an unknown field is an error, not left in the text
