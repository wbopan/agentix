# Reconcile a frozen Hub with an offline restore

Run this check before starting the destination, while the source is frozen. Use a private,
isolated directory with no concurrent writers. The check starts no server, sends no
requests, and reads SQLite files in immutable mode. Use complete, checkpointed copies
without journal, WAL or shared memory sidecars. Never remove sidecars to make a check pass.

Keep an independent copy of the verified Worker import as the reference board. Build the
inventory from the frozen source machines and a raw bucket enumeration. Download each
original to measure its byte length and SHA-256. Neither a listing of the destination nor
an upload header establishes what the source contained. The artifact API merges the
`artifacts/` and `durable/` prefixes and writes only to `artifacts/`. Preserve both raw keys
and their bytes separately when migrating an older bucket.

From the repository root, run with Python 3.10 or later:

```sh
python3 -I hub/scripts/reconcile.py --source frozen/hub.db \
  --inventory frozen/files.jsonl --core restore/core --cold restore/cold \
  --report differences.jsonl
```

## Source inventory

Use one JSON object per candidate. Include every attached file in `user_messages`,
every original object (including archives without a message), and every upload.
Record a mapping only from verified provenance. Never infer the original machine
from the current agent or match a file by its basename.

```json
{"source_machine":"previous","message_id":"m1","ref":"~/artifacts/demo/a.txt","object_key":"artifacts/demo/a.txt","target_rel":null,"size":3,"sha256":"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"}
```

- Keep the original message ID and reference verbatim. For unlinked data set both to
  `null`. Give unlinked objects a known source identifier such as the frozen bucket ID.
  Leave an unknown source as `null`. If provided, `status` must be `ok` for a match.
- Use an exact object key or a path relative to the restored home, or both to check
  two copies. Use `null` for an absent field. Object keys and message references are
  opaque strings. Only `target_rel` can identify a file. Core holds
  `.local/share/agentix/uploads/`, cold holds `artifacts/` and `durable/`.
- List each prefix separately even for identical content. The bucket reads
  `artifacts/` first. Different bytes at the fallback key are a conflict.

Machine archives under `<machine>/conv/`, `<machine>/files/` and `<machine>/org` also
require a `metadata` field on every inventory row. Capture the complete original
metadata object independently, including the version and the original encoded
`meta` string. For example:

```json
{"customMetadata":{"version":"42","meta":"{}"},"httpMetadata":{"contentType":"application/gzip"}}
```

A lost version could let an older upload replace a newer archive. The check compares
metadata as JSON objects and validates a positive, safe integer version string. For
other objects the metadata field is optional and compared when supplied. The command
rejects unreadable metadata and flags keys containing NUL because Node 22 can truncate
them during listing. Keep each original key intact for investigation. Store attachment
lists and object metadata as SQLite TEXT. Duplicate JSON keys in these fields or in
the input manifests make the restore unverifiable.

## Restore directories

Each directory has a `home/` tree and a version 1 `manifest.json` with `group`
(`core` or `cold`), `source` in Unix seconds and `files` mapping home-relative
names to `[byte_count, lowercase_sha256]`. Omit `--cold` only when no mapping needs it.

Core includes the [Hub snapshot](runtime.md) at `home/.agentix/hub/{hub.db,manifest.json}`
and an independent SQLite backup at `home/.agentix/hub/state/objects.db`. Its outer
manifest sets `hub` to true, records `bucket_source` in Unix seconds, and includes
`databases[".agentix/hub/state/objects.db"]` with `objects`, `bytes` and `max_uploaded_ms`
(null for an empty bucket). The two snapshots have independent read times.

## Interpret the report

The command creates a private JSONL report and prints counts by status. Exit 0 means
the supplied inventories reconcile. Exit 1 indicates differences. Any other exit,
interruption, or missing final generation row invalidates the report. Use a new report
path on each run. Keep reports private because they identify machines and files.

Review unresolved active and retired session mappings, changes to retirement order
or attachment ownership, pending mirror uploads, changed transcript items, missing or
extra objects, unknown file origins and conflicting copies before switching.
A stamped upload receipt allows a safe retry. An empty stamp or
remaining staged items indicate unfinished work. Verifying stored history does not
establish whether an engine can resume a session. This check cannot detect originals
absent from both the frozen inputs and the restore.
It does not verify arbitrary links in message text, reconstruct missing
source files or replace the backup system's full restore checks.
