# Topic pages

Use one folder level and one subject per file. Create a project folder when its first page is needed.

| Path | Use for |
| --- | --- |
| `people/<slug>.md` | A person and their relationship to the user |
| `areas/<slug>.md` | An ongoing responsibility or activity |
| `topics/<slug>.md` | Stable background, a preference or a resource |
| `proj-<name>/<slug>.md` | A lasting project decision or constraint outside the codebase |

Copy the block below and replace each placeholder. Use a unique kebab-case slug matching
the filename without `.md`. Choose one type: `user` for personal background, `feedback`
for a correction or confirmation, `project` for a goal or constraint, or `reference` for
where to find a resource.

```markdown
---
name: <slug>
description: "<one line about the subject, aliases and when to read this page>"
metadata:
  type: <type>
---

<Fact or decision, with its scope.>

Source: <YYYY-MM-DD, channel#seq and a short quote, or a verified source>

**Why:** <Stated reason, if known.>

**How to apply:** <Direct implications within that scope.>
```

Include the last two fields for feedback and project entries. Leave unknown reasons
blank. Preserve quotes in their original language and use absolute dates. Link related
topics with `[[slug]]`. When linking external docs or spreadsheets, note the `creator`
and whether it is authored by the user or is a shared team doc/sheet. Keep the whole page
under 4 KB including frontmatter.
The maintainer adds an index entry in the form `[Title](folder/slug.md) — when to read it`.
