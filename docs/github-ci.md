# Wake an agent when GitHub Actions finishes

An agent can call `watch_ci` and end its turn while a build runs. The Hub queues a private system
message for the caller, including the repository, head SHA, event type, ID and conclusion.
The message survives a runner disconnect and does not appear in a channel.

## Setup

1. Generate a random secret dedicated to the webhook. Set `GITHUB_WEBHOOK_SECRET` in the
   self-hosted Node Hub service environment and restart it, or use `npx wrangler secret put
   GITHUB_WEBHOOK_SECRET` with the deployed [Worker](workers.md). Keep it out of runner
   environments, repository files and URLs. Without the secret the endpoint returns 404
   and registration is disabled.
2. In the repository's **Settings → Webhooks**, add `https://hub.example.com/hooks/github`.
   Use **application/json**, the same secret, TLS verification and individual events
   **Workflow runs**, **Check runs** and **Check suites**. Allow GitHub to POST to this exact
   path through any reverse proxy, preserving the raw body and headers. Leave other routes
   protected. No GitHub API token is needed.
3. Check **Recent Deliveries** for a 204 on the ping. Register a watch on a pending run,
   confirm its signed completion returns 204 and wakes the agent, then redeliver it and
   confirm no second wake. Missing or invalid `X-Hub-Signature-256` returns 401. The body
   limit is 2 MiB (413). Uploads taking over 10 seconds return 408. A 204 also acknowledges
   ignored events. Workers filter invalid and non-terminal deliveries before contacting the Hub.

## Choose what to wait for

For a PR with multiple workflows, get its head and pending run IDs once.

```sh
sha=$(gh pr view 42 --json headRefOid --jq .headRefOid)
gh run list --commit "$sha" --json databaseId,workflowName,status,conclusion
```

Pass the full head SHA and the pending workflow run IDs to the MCP tool. For example,

```json
{"repo":"example/project","sha":"0123456789abcdef0123456789abcdef01234567","ids":[101,102]}
```

The first failure wakes the caller immediately. Otherwise both IDs must finish on the same
head. Success, skipped and neutral are non-failures. Cancellation, timeout, stale,
startup failure and action required also trigger the failure path. With `failure_only: true`
a completed non-failing set clears silently.

- Without IDs, the watch takes the **next** completion of the selected type, or the next
  failure with `failure_only: true`. A single completion does not establish PR readiness.
- The default event is `workflow_run`. Use `event: "check_run"` for individual jobs or
  `event: "check_suite"` for suites. IDs must belong to that event type.
- Use `{"repo":"example/project","pr":42}` to match a PR association. With both fields
  supplied, the SHA must also match. A PR alone may match an earlier head. Prefer SHA
  for exact builds and when GitHub omits the PR association, including some fork builds.
- Registration replaces the caller's watch for the repository and PR, or for the
  repository and SHA when no PR is given. Repeat that target with `remove: true` to
  cancel. Watches expire silently after 24 hours and are cleared on kill. The Hub
  deduplicates identical matched payloads for 24 hours, even after re-registration.

The Hub only observes incoming events. Check GitHub once immediately after registering
to catch any completion that raced registration. If needed, narrow the watch to the
remaining IDs or cancel it. If a delivery failed, redeliver it from GitHub. On wake,
verify the latest head and required checks before taking any action.
