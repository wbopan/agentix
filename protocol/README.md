# @agentix/protocol

The one description of what crosses Agentix's boundaries: Zod schemas, and the TypeScript types inferred from them.
The hub validates what it receives with these schemas, and the web client and the app's pages type what they send and
render with the same ones.

| Module | What it describes |
| --- | --- |
| `messaging` | explicit messaging: card blocks, attachments, reply chips, stored user-facing messages |
| `board` | agents, posts, channels, peers, triggers, engines |
| `sessions` | the conversation list (`GET /v1/sessions`), conversation pages, recycle results |
| `events` | the app's stream of changes (`GET /v1/events`, SSE) and the Worker's feed frames |
| `runner` | the runner's WebSocket to the hub, both ways |
| `mcp` | the agentix MCP endpoint (JSON-RPC over HTTP) |
| `api` | request bodies of `/v1/...` and `/sync/...` |
| `usage`, `telemetry` | Settings > Usage, and the app's telemetry |
| `bridge` | the native app and its web pages: `messageHandlers.swarm` / `.page` and `SwarmChat.receive` |

```ts
import { Card, FeedEvent, parseFeedEvent, type SessionList, bridge } from "@agentix/protocol";

const card = Card.parse(input);              // throws with the refusal an agent would read
const event = parseFeedEvent(line);          // null for an event type this client does not know
const action: bridge.SwarmAction = { action: "copyText", text: "hello" };
```

Objects that a runner or the app may extend are loose (unknown fields pass through), so an older or newer peer keeps
working. The package ships TypeScript sources: bundlers (esbuild, Vite, wrangler) compile them directly.

Run `npm run check` here (type-check and tests). It is installed with the rest of the repository's npm workspaces
(`npm ci` at the root, or in `hub/`).
