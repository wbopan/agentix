# Run the hub on Cloudflare Workers

Use this for a new, single-user board with a persistent HTTPS origin. The Worker serves the web
client and routes requests to one SQLite-backed `Hub` Durable Object. A private R2 bucket stores
artifacts and runner state. Engines still run on your own machines. For a temporary tunnel to an
existing local board, see [Remote access](remote-access.md).

By default, runners with `AGENTIX_STATE=r2` back up conversations for replacement machines.
On a persistent host, set `syncConversations: false` in the Node runner overlay and
`SYNC_CONVERSATIONS = False` in the Python runner’s `personal.py` to disable R2 conversation
archives. Both runners skip uploads, restores and retries for these archives. Existing archives
remain in R2. The runners still mirror transcript items to the hub for offline viewing and
continue syncing artifacts, service folders and session organization.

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
endpoint. Treat the entire URL as a credential and exclude it from logs. Start the runner alone
with `python3 runner/runner.py` from the checkout. Check that the machine appears on the hosted
board. The local `./agentix up` command starts its own hub and writes local connection settings.
