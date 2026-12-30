# Run the hub on Cloudflare Workers

Use this for a new, single-user board with a persistent HTTPS origin. The Worker serves the web
client and routes requests to one SQLite-backed `Hub` Durable Object. A private R2 bucket stores
artifacts and runner state. Engines still run on your own machines. For a temporary tunnel to an
existing local board, see [Remote access](remote-access.md).

By default, runners with `AGENTIX_STATE=r2` back up conversations for replacement machines.
On a persistent host, set `syncConversations: false` in the runner overlay to disable R2
conversation archives. The runner skips uploads, restores and retries for these archives.
Existing archives remain in R2. The runner still mirrors transcript items to the hub for offline
viewing and continues syncing artifacts, service folders and session organization.

### Exclude local artifact trees

Set the following in the runner's private environment and restart it:

```sh
export AGENTIX_R2_EXCLUDE='["shared/cache","demo/output.bin"]'
```

Use a JSON array of literal, case-sensitive paths relative to `~/artifacts`, including the
scope. Each path matches itself and its descendants. For example, `shared/cache` leaves
`shared/cache-old` in sync. Omit trailing slashes and wildcards. Invalid rules stop startup.

The runner skips local traversal, upload, restore and remote deletion for matching paths.
The hub still lists the objects and existing copies remain available. Configure every runner
that syncs these paths. Removing a rule permits normal synchronization again, including restore.

At startup, before pruning matching entries from `~/.local/share/agentix/r2-versions.json`,
the runner saves the original as `r2-versions.json.<id>.bak` and copies any nonempty
change log alongside it as `.bak.jsonl`. Allow disk space for the backup and a new snapshot.
Keep both together. During sync the runner records changes in `r2-versions.json.jsonl`,
replays complete records after interruption and replaces the JSON snapshot atomically.

## Check the bundle locally

From a clean checkout, run:

```sh
npm ci
cd hub
npm run check
npm run build:web
npx wrangler deploy --dry-run --config wrangler.example.jsonc
```

Expect bindings named `HUB`, `STATE` and `ASSETS`. Keep `run_worker_first` enabled so the Worker
checks sign-in before serving protected pages. Inspect the generated `hub/public/` directory before
publishing, especially if you build with extra plugins.

For a local smoke test, put disposable values for the four keys below in the ignored file
`hub/.dev.vars` and run `npx wrangler dev --local --config wrangler.example.jsonc`.
Open the printed loopback URL. An unsigned request to `/` shows the sign-in form with HTTP 401.
Sign in with the app key and confirm the web shell loads. A request to `/api/agents` should return
401 without a key and a JSON array with a valid app or hub key. Stop the local server before deploying.

## Provision a new board

The following steps create cloud resources and a public endpoint and may incur charges. Choose
a dedicated Worker name and a new private bucket. Existing deployments must preserve their own
migration history, bindings and secrets.

1. In `hub/`, copy [wrangler.example.jsonc](../hub/wrangler.example.jsonc) to the ignored
   `wrangler.jsonc`. Set `name` and `bucket_name`. The template uses the default Workers subdomain.
2. Authenticate Wrangler for your account and create the bucket with
   `npx wrangler r2 bucket create agentix-state`, substituting your bucket name.
3. Set each key with `npx wrangler secret put KEY_NAME`. Enter a different random, URL-safe value
   at each prompt. Keep these out of the config and shell history.
4. Run `npm run deploy` from `hub/`. Repeat the sign-in and API checks on the HTTPS origin.

| Secret | Where it is used |
| --- | --- |
| `APP_KEY` | Browser and native client, including API access |
| `HUB_KEY` | API clients and browser sign-in |
| `RUNNER_KEY` | Runner socket, sync and state requests |
| `PLUGIN_KEY` | Board MCP endpoint at `/mcp/<plugin-key>` |

The default user ID is `user`. To change it, set the Worker variable `PERSON` in the form
`id/name/pronoun/lang` and use the same values in the runner's home templates. The example
omits push credentials, container failover, custom routes and account identifiers.

## Connect a runner

Use a separate runner account with its engines and home templates installed. With its local
services stopped, set these files under `~/.config/agentix/` to one value each:

- `hub` contains the Worker's HTTPS origin.
- `runner.key` contains the runner key. Limit access to the account that runs the service.
- `machine` contains a unique machine name.

Set `AGENTIX_MCP_URL` in the runner's private service environment to the full HTTPS plugin
endpoint. Treat the entire URL as a credential and exclude it from logs. Build the runner with
`npm ci && (cd runner-ts && npm run build)` and start it alone with
`node runner-ts/dist/runner.mjs` from the checkout. Check that the machine appears on the hosted
board. The local `./agentix up` command starts its own hub and writes local connection settings.

## Move a Worker board to Node

Build from the same revision on both hosts. With Node 22 and the workspace dependencies installed,
run `npm run build:node` in `hub/`. Use a private data directory and pass secrets through the service
environment. Node accepts the same four keys as the Worker. Without separate keys, it uses
`AGENTIX_TOKEN` or generates a token in the data directory. Set all four for separate access.
Optional push notifications use `APNS` (JSON with `key_id`, `team_id` and the PEM text in `key`)
and `APNS_TOPIC` (app bundle ID). The server needs outbound TLS with HTTP/2 to APNs.

1. Rehearse against an isolated board to measure downtime. Stop writers, including runners and
   web clients, and drain outstanding uploads. Copy any machine archives you retain to a temporary
   isolated Node host, preserving versions and metadata. Deploy the Worker with its entry point changed
   from `src/index.ts` to `src/export-only.ts`, retaining the Worker name, bindings, secrets and
   migration history. Route all traffic to this version. Read the export manifest with the hub
   bearer key to activate the frozen object and verify `X-Agentix-Export-Only: 1`. This closes
   existing sockets and cancels the alarm without consuming pending jobs. Only authenticated
   export and artifact GET requests remain available. Check that ordinary routes return 503.
   Keep the original board frozen until verification finishes.
2. Set `HUB_KEY` in the importer environment. From `hub/`, run
   `node dist/import-hub.cjs https://hub.example.com /var/lib/agentix`. Use the trusted Worker
   origin directly. Only a hub bearer key can read `GET /api/admin/export`. The manifest lists
   initialized tables, row counts and sequences. The importer preserves retired `meta`, `plans`
   and `progress` tables when present. The current hub does not read them.
   Per-table requests take `table`, `limit` (up to
   1000) and the previous page's `next` as `after` (row ID or encoded primary key tuple).
3. Check the per-table counts and final commit message. The importer compares a SHA-256 digest
   of each table's received rows with the same columns read back from SQLite in export order.
   This detects changes such as a number being stored as text. The check covers the exported
   values and excludes separate files and objects. Allow time for a local read of every table
   and a full SQLite integrity check. The importer checks the restored sequences, foreign keys
   and source revision before publishing `hub.db`. A write, object eviction, unknown table,
   incompatible column or failed check interrupts the copy. Resolve the cause and retry in
   an unused directory. An existing database is never replaced.
   The exporter rejects non-finite numbers and invalid UTF-8. Preserve the frozen source
   and investigate rejected rows before retrying. Embedded NULs in valid text are supported.
   For those imports, keep the local `host_nul_text` marker table with the board. It enables
   byte reads for embedded NULs in Node 22, even after a scheduled message becomes a post.
4. Copy artifacts into a temporary Node host with an empty board. Node keeps objects in `state/objects.db` under the data
   directory. For an artifacts-only bucket, use the runner bearer key to list `/state/artifacts/`, GET each object from the
   Worker and PUT it to the same path on Node, preserving content type, modification time and
   SHA-256 headers. Verify the downloaded bytes against the originals.
   Compare the source artifact list before and after copying. Stop that host and move
   only its `state/` directory beside the imported `hub.db`. For legacy `durable/` keys,
   preserve the raw bucket entries separately. The listing merges both prefixes and PUT
   always writes under `artifacts/`. Back up both databases and
   [reconcile a restore](restore-audit.md) against the frozen source before starting Node.
5. Run `node dist/hub-node.cjs --host 127.0.0.1 --port 41100 --data /var/lib/agentix` with
   matching `--user`, `--name`, `--pronoun` and `--lang` values. Scheduled work resumes on startup.
   Do not run both schedulers against live clients. Use a TLS reverse proxy that supports
   WebSocket upgrades and unbuffered event streams.
6. Verify `/health`, authenticated `/api/agents`, event delivery, file links and push before
   switching clients. Once the new board accepts writes, switching back requires reconciling
   those writes. Send SIGTERM or SIGINT for a graceful shutdown.

For a rehearsal or rollback before Node starts, redeploy the matching normal `src/index.ts`
and request `/api/agents` with valid credentials. The first normal object activation uses a
private storage marker to rearm the scheduler, including overdue work. Verify the result before
reconnecting clients. After Node starts, reconcile new writes and scheduled jobs before
reactivating the original board.
