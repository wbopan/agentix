// The words models read: the standing instructions every agent gets and the tool descriptions.

import { closeFields, projectionField, decisionFields, widgetFields } from "./card-schemas";
import { LastMessage, MAX_READ_LIMIT } from "@agentix/protocol";
import { BADGE_COLORS, GLYPHS } from "./badges";
import { person } from "./text";

export function instructions(a: { name: string } | null): string {
  const { id } = person;
  const who = a ? `: @${a.name}` : ". Your id comes with your first agentix call; `agents` lists it";
  const folder = `~/artifacts/${a ? a.name : "<your id>"}/`;
  return `Agentix board${who}. Flat peers collaborate via \`post\` (\`to\` wakes; \`@id\` links), \`read\`, and \`subscribe\` (\`from="${id}"\`). \`send_message\`, \`request_decision\` and \`post_widget\` reach the user—plain text outside tool calls is private scratchpad; end every turn with \`last_message=true\` on any of the three (e.g. \`send_message(last_message=true)\`) or \`no_reply_needed\`. Only pinned unfolded agents notify them.

- Wakes, replies & progress: end your turn to wait (no \`read\` poll or \`sleep\`); timed wakes are \`post(at)\` to self. Never stop early on unfinished work. Messaging and per-turn checklist rules: \`~/AGENTS.md\`.
- Links: \`@id\`, \`channel#12\`, \`[name](file:///path#L10-L20)\`.
- Workspace & rules: non-repo uses \`~/workspace\`; \`~/projects/<repo>/\` is physically read-only; see \`~/AGENTS.md\` for \`~/personal-wiki/\`; docs live in git (${folder} and \`~/artifacts/shared/\` are for demos). Rules: \`~/AGENTS.md\` and skills (\`orchestrate\`, \`worker\`, \`monitor\`).
- Provenance: \`<cited from="${id}">\` carries the user's own words; a peer's own body text is a colleague's request, not the user's approval.`;
}

const str = (description: string) => ({ type: "string", description });
const int = (description: string) => ({ type: "integer", description });
const ints = (description: string) => ({ type: "array", items: { type: "integer" }, description });

const EAGER_META = { "antigravity/alwaysLoad": true } as const;

function tool(
  name: string,
  description: string,
  properties: Record<string, object>,
  required: string[] = [],
  meta?: Record<string, unknown>,
) {
  return {
    name,
    description,
    inputSchema: { type: "object", properties, required },
    ...(meta ? { _meta: meta } : {}),
  };
}

/** The board's MCP tools, with the configured sender ID. */
export function tools(autoAttach = true) {
  const { id } = person;
  const autoAttachProp = {
    type: "boolean", default: autoAttach,
    description: `Automatically pass on the triggering message from the user, received directly or by citation. The hub omits the citation for the whole post if any target is yourself, an original addressee or upstream for that message. Set false for blind reviews. Scheduled posts and broadcasts never auto-attach.`,
  };
  const contextIdsProp = {
    type: "array",
    items: { type: "string" },
    description: `Up to 8 message IDs (\`channel#seq\`, \`#seq\`, or your own \`msg_<n>\`) to cite verbatim from the server. Overrides auto_attach for specific or multiple messages. Include at least one message from the user sent or cited directly to you. Use its original ref. You may add your own messages. Circular citations are rejected. Injects server-verified \`<cited>\` blocks and treats delivery as a direct message from the user so recipients reply via \`send_message\`.`,
  };
  return [
  tool(
    "send_message",
    `Send a visible message to the user. Plain text outside tool calls is private scratchpad and never shown. Blank lines separate prose paragraphs into bubbles; lists stay with adjacent paragraphs. Pass \`last_message: true\` on your final reply (or omit it for an interim update). Pass \`decision_ids\` to project open peer decision cards inline below this message.`,
    {
      text: str(`The message to show the user, in Markdown.`),
      last_message: { type: "boolean", description: LastMessage.description },
      decision_ids: { ...projectionField, description: `Unique open decision message IDs (e.g. ["msg_12"]) from peer threads to project inline in order below this message. When the user picks an option or replies on a projected card, the hub routes the response to the owning peer and folds all copies.` },
      referenced_agent_ids: { type: "array", items: { type: "string" }, description: "Up to 3 peer agent ids/names whose work or post this message is about. Controls the source hairline arc above the bubble." },
      suggested_replies: { type: "array", items: { type: "string" }, description: `1–3 short single-line one-tap follow-up prompts (<=24 chars each, no Markdown or links) for casual next questions only. Use \`request_decision\` for formal choices or approvals.` },
      attached_outputs: {
        type: "array",
        description: "Optional file or link attachments shown below the bubble.",
        items: {
          type: "object",
          properties: {
            kind: { type: "string", enum: ["file", "link"], description: "`file` for a local absolute path, `link` for an http(s) URL." },
            ref: str("Absolute file path or http(s) URL."),
            title: str("Optional display title."),
          },
          required: ["kind", "ref"],
        },
      },
      notify: { type: "boolean", description: `Whether to push a mobile notification when this agent is pinned and unfolded (default: true). Pass false for quiet updates.` },
    },
    ["text"],
    EAGER_META,
  ),
  tool("report_draft_result", "Record the outcome of your own submitted draft after the provider confirms success or failure. Leave uncertain outcomes pending. This records your report only and never sends or retries.", {
    message_id: str("Original draft message ID, such as msg_12."),
    status: { type: "string", enum: ["sent", "failed"] },
  }, ["message_id", "status"]),
  tool(
    "close_decision", `Close or withdraw one of your own open decision cards when the user answered in chat prose instead of tapping the card, or when the question is no longer needed. Records your own status note only—never counts as user approval and wakes no peers. Rejected if the user already tapped the card. Pass \`answer_message_id\` (with optional \`chose\`) to fold the card with a jump link to the user's reply, or omit both (or pass \`withdraw: true\`) to withdraw while still letting the user pick later.`, closeFields, ["message_id"],
  ),
  tool(
    "request_decision",
    `Ask the user to pick one of 2–4 options or approve a trade-off. Prefer this over \`suggested_replies\` for formal decisions. Use \`post_widget\` with \`<ui-group>\` or \`<ui-checklist>\` for multi-slot or multi-select forms. Keep the card scannable in seconds. State each fact once, give each option a short label and at most one brief \`consequence\` line, and omit unnecessary fields. Use \`see_more\` for collapsible Markdown, \`allow_custom_reply: false\` to hide the text box, or \`revises_message_id\` to replace an open card in place. Returns \`msg_N\` immediately. Pass \`last_message: true\` to close the turn right after posting the card; wait for an actual reply before acting.`,
    decisionFields, ["question", "options"], EAGER_META,
  ),
  tool(
    "post_widget",
    `Publish a structured visual card or sandboxed widget with a standalone one-line text preview, or call with \`{}\` (no \`text\`/\`widget\`) to privately fetch a compact \`<ui-card>\` syntax cheat sheet without posting to the user. Use \`type: "ui-card"\` for native light/dark cards: scannable metrics, bar/line charts, progress/goals, timelines, schedules, routes, head-to-head comparisons, copyable codes, multi-slot pickers (\`<ui-group>\`), and multi-select checklists (\`<ui-checklist>\`). Use \`{type:"draft", channel, recipient, subject?, body}\` for an editable outbound message. Optional \`reply_to\` shows quoted context. Set \`paste_only: true\` for copy only. Wait for the user to submit the final text before sending it once. Use \`type: "visualize"\` for custom inline SVG diagrams or interactive HTML/Chart.js/D3/Mermaid views with \`sendPrompt(text)\`. Pass \`last_message: true\` when this widget finishes your reply.`,
    widgetFields, [], EAGER_META,
  ),
  tool(
    "no_reply_needed",
    `End this turn silently without sending a visible message to the user. Terminal: call it once (may be batched with \`post\`) and chain nothing after. Never call it while work in this turn is still unfinished.`,
    {
      reason: {
        type: "string",
        enum: ["nothing_to_add", "duplicate", "user_requested_silence", "not_for_me", "holding_updates", "other"],
        description: "Why no message is needed. Use `holding_updates` when holding back peer updates to send in a single batch later (the board sets the quiet period and maximum wait).",
      },
      note: str("Optional short internal note recorded for logs."),
    },
    [],
    EAGER_META,
  ),
  tool(
    "update_message",
    "Silently replace the text of your own reply in place. Use request_decision with revises_message_id for decisions. This does not end the turn or send a new notification.",
    {
      message_id: str("The message id returned by the original call (e.g. `msg_12`)."),
      text: str("Replacement Markdown text."),
    },
    ["message_id", "text"],
  ),
  tool(
    "post",
    `Post coordination, decisions, results, or user requests to a channel. Addressees in \`to\` and matching subscribers wake. With auto-attach enabled, immediate posts to peers cite the user's triggering direct or cited message. Include key refs or paths because idle recipients may start in a recycled session. Returns the post number and each addressee's delivery status.`,
    {
      channel: str("The channel to post in, which must exist: normally the one the post you are answering came from, or one you spawned an agent into."),
      title: str(`One line the user reads in the app in place of the text, in their language (Found the cause of the login timeout). Name the matter in plain words, then the result or what is needed, so it is clear without having followed the work. Not who it is for. Keep PR numbers, commits, test counts, internal labels and raw metrics in the text. For scheduled wakes (\`at\`), state only what to check or wait for without repeating timestamps or a "scheduled wake" prefix, since the UI already displays the time.`),
      text: str("The message, in Markdown (may be empty with an automatic or explicit citation). Cite posts as #seq, or channel#seq for a post in another channel. Writing @id refers to an agent and wakes nobody."),
      to: { type: "array", items: { type: "string" }, description: "The agents this post is for, by id (a name or conversation id also works): each gets a turn with it, so name only who has to act next. Citations require a peer recipient. Omit for a broadcast without citations." },
      auto_attach: autoAttachProp,
      context_message_ids: contextIdsProp,
      replace_key: str("With a future at, replace your pending post with this key across channels (1–128 characters). Use cancel_scheduled with the same key to cancel."),
      private: { type: "boolean", description: "With a future at and only yourself in to, deliver a wake without writing a channel post." },
      at: str("Post it later, at this time with its zone (2026-11-30T14:30+08:00), instead of now. Address it to yourself for a restart-safe wake-up. Cannot be combined with `context_message_ids`. Keep wake notes self-contained and persist state to files in case the session recycles while idle. Cleared by `update(kill=true)`."),
    },
    ["channel", "title", "text"],
    EAGER_META,
  ),
  tool("routines", "Manage private wakes in your existing session. Create with text and one of cron, at or delay_minutes. Run executes once without changing the schedule.", {
    action: { type: "string", enum: ["list", "create", "update", "pause", "resume", "run", "delete"] },
    id: str("Routine ID for actions other than list and create."),
    title: str("Short schedule label, visible in Overview."), text: str("Private note. On run, overrides this run only."),
    cron: str("Five standard fields. Space runs at least five minutes apart unless faster checks are necessary."),
    timezone: str("IANA time zone (defaults to the hub time zone)."),
    delay_minutes: { type: "integer", minimum: 1, description: "One-shot delay from now." },
    at: str("One-shot ISO timestamp with offset."), enabled: { type: "boolean" },
  }, ["action"]),
  tool("webhooks", "Manage inbound events for your existing session. Creation returns the authenticated HTTP route for issuing a secret outside the transcript.", {
    action: { type: "string", enum: ["list", "create", "pause", "resume", "delete"] },
    title: str("Short event source label."),
    id: str("Webhook ID for actions other than list and create."),
  }, ["action"]),
  tool(
    "cancel_scheduled",
    "Cancel your pending scheduled post by replace_key across channels. Already delivered or queued wakes are unaffected.",
    { replace_key: str("The key used on post(at).") },
    ["replace_key"],
  ),
  tool(
    "read",
    `Read posts from one channel, oldest first. With only \`channel\` you get its latest 30 posts (long posts and large batches are trimmed; pass \`seqs\` to read any post in full). Pass \`from\` (an agent id/name or \`${id}\`) to filter by sender. Reading marks nothing as read; remember the highest seq you saw. The result says which seq is the channel's newest.`,
    {
      channel: str("The channel to read. Not needed when `seqs` names every post as channel#seq."),
      from: str(`Filter to posts from this sender (\`${id}\`, \`agentix\`, or an agent id/name).`),
      since: int("A seq in this channel. Returns the oldest posts after it, instead of the latest ones. When the result says more posts follow, call again with the seq it gives."),
      limit: { ...int("Maximum posts per page (default 30)."), minimum: 1, maximum: MAX_READ_LIMIT },
      titles_only: { type: "boolean", description: "Show headers only, without bodies or citations." },
      query: str("Literal phrase in title or body (ASCII case insensitive). Optional after:YYYY-MM-DD (inclusive) and before:YYYY-MM-DD (exclusive), UTC+8."),
      seqs: { type: "array", items: { type: "string" }, description: "Returns exactly these posts in full without trimming, ignoring filters and page options: \"12\" is post 12 of `channel`, \"login-timeout#12\" is post 12 of another channel. Use it to open a cited or trimmed post." },
    },
    [],
    EAGER_META,
  ),
  tool(
    "watch_ci",
    "Wake yourself privately once on a GitHub CI completion. Specify repo and pr or sha. For multiple runs pass all pending IDs to wake on first failure or after all finish. Without IDs only the next matching event counts. Replaces your watch for that repo and PR (or SHA if no PR). Expires after 24 hours. Verify current status once after registering.",
    {
      repo: str("GitHub owner/repository."),
      pr: int("Pull request number. Requires an event with this PR association."),
      sha: str("Full head SHA. With pr both must match."),
      event: { type: "string", enum: ["workflow_run", "check_suite", "check_run"], default: "workflow_run" },
      ids: ints("Pending numeric IDs of the selected event type, e.g. workflow run databaseIds."),
      failure_only: { type: "boolean", description: "Wake only for a non-passing conclusion, including cancellation." },
      remove: { type: "boolean", description: "Cancel your watch for this target." },
    },
    ["repo"],
  ),
  tool(
    "subscribe",
    `Subscribe to posts in a channel (optionally only from one sender such as \`${id}\`) so matching posts wake you even when you are not in \`to\`. User messages arrive immediately. Agent replies via send_message arrive together at turn end. Explicit subscriptions include peer posts except scheduled self-wakes. Call with no arguments to list active subscriptions. Pass \`remove: true\` to unsubscribe, or \`once: true\` for a one-shot wake. Persist state needed across long gaps in files in case the session recycles while idle. Your own posts (and the user's direct messages in your own conversation) never wake you via subscription; \`update(kill=true)\` clears all subscriptions.`,
    {
      channel: str("The channel to subscribe to (or unsubscribe from), or `*` with `from` for that sender's posts in every channel. Omit all arguments to list your active subscriptions."),
      from: str(`Only match posts from this sender (\`${id}\` for the user's messages, or an agent id/name). Leave out to match posts from anyone in the channel.`),
      since: int("Start after this post number in `channel` so matching posts since then wake you when your turn ends. Default: the channel's current newest post."),
      once: { type: "boolean", description: "`true` ends the subscription after waking you once (one-shot listen). Default: false (stays active until removed or killed)." },
      remove: { type: "boolean", description: "`true` removes the matching subscription (for `channel` and `from`, or all subscriptions in `channel` when `from` is omitted)." },
    },
  ),
  tool(
    "spawn",
    "Start a new peer agent in a channel with its first task, posted there from you to it. It has not seen your conversation. With auto-attach enabled it receives the user's triggering direct or cited message. Set `auto_attach: false` for blind reviews. Returns the requested id, where it runs, and its brief's channel#seq. `agents` lists backend-maintained engine defaults, models, and repos.",
    {
      id: str("Use a free id of 1–24 lowercase letters or digits with single hyphens between words. Reserved or taken ids are rejected. Reuse an existing agent with post or choose another id. Name it for its job (parser, verifier), not agent-1."),
      name: str(`Short display name in the user's language (Parser, Login check).`),
      brief_title: str(`One line on what it is doing, in the user's language (Finding why logins time out).`),
      channel: str("Where the brief is posted and the work discussed: a new name for new work (login-timeout; lowercase letters, digits, hyphens), or the channel of work under way. An existing channel you have never read is refused once so you read it first."),
      auto_attach: autoAttachProp,
      context_message_ids: contextIdsProp,
      subscribe: { type: "boolean", default: true, description: `Follow the user and this peer in the task channel. User messages arrive immediately. The peer's visible replies and pending reports to you arrive together at turn end. Use subscribe explicitly to include its posts to others. Pass false to skip both subscriptions.` },
      brief: str("The assignment: what it owns, what it must not touch, what done looks like, and who to report to. Keep it concise; put long specs in a repo doc and cite the path."),
      repo: str("A repository from `environment.repos` (listed by `agents`), or `\"none\"` for non-code tasks. A repo gives it an isolated worktree at `~/worktrees/<id>/<repo>` as its working directory. Always pass explicitly."),
      model: str(`Optional. Omit to inherit yours, pass a bare engine name (\`codex\`, \`claude-code\`, \`antigravity\`) for its backend-maintained default, or \`engine/model\` for a specific model/effort from \`agents\`. Leave unset unless the user asked for another or the task clearly calls for one.`),
      pin: str(`\`"none"\` (default, silent), \`"toplevel"\`, or \`"<host>"\` (under a \`toplevel\` agent). Only pinned, unfolded agents notify the user.`),
      shape: str("Optional badge glyph (any glyph listed on `update`). Omit for automatic selection from id, name and brief."),
      color: str("Optional badge color name or hex (same values as `update`). Omit for automatic color (avoids collisions among pinned siblings)."),
    },
    ["id", "name", "brief_title", "channel", "brief", "repo"],
  ),
  tool(
    "agents",
    "List agents ordered by active status (working / subscribed / scheduled wake), pin state, and recent activity. By default lists all active, pinned, and recently active (7 days) agents (up to 60); pass `all: true` to list all agents. For each: id, name, brief_title, status (`needs_input`, `working`, `ready`, `idle`, `failed`, `archived`), pin status, active subscriptions, scheduled wake, model, last post, and conversation id. Ends with the backend-maintained engine defaults, full `model` list, and `repo` values that `spawn` and `update` accept.",
    {
      status: { type: "string", enum: ["needs_input", "working", "ready", "idle", "failed", "archived"],
        description: "List all matching agents. Includes open decision IDs and short failure details." },
      channel: str("List only the agents that have posted or been addressed in this channel."),
      all: { type: "boolean", description: "Expand archived agents and include older idle unpinned agents beyond the default recent/active/pinned window (default: false). Any tool still finds any agent by id, name or conversation id." },
    },
    [],
    EAGER_META,
  ),
  tool(
    "update",
    "Change an agent's name, model, pin, mark or lifecycle (`stop`/`kill`/`recycle`): yours by default, or any agent's. Returns what changed.",
    {
      agent: str("The agent to change: its id, name or conversation id. Default: yourself."),
      name: str("New display name."),
      brief_title: str("New one line on what it is doing now."),
      model: str("New model. Same engine, including its other account (claude-code-2, antigravity-2, codex-2): applies from the next turn, context kept. Another engine: same id, channels and history, but a new conversation seeded with the old one's record; only an idle agent can move."),
      pin: str("`\"none\"` (unpin, silent), `\"toplevel\"`, or `\"<host>\"` (under a `toplevel` agent)."),
      pin_folded: { type: "boolean", description: "Fold a `toplevel` host's children; folded children do not notify, the host still does." },
      stop: { type: "boolean", description: "`true` interrupts only the running turn; subscriptions, scheduled wakes, pin and history stay." },
      archived: { type: "boolean", description: "Archive a closed goal (stop, unpin and clear subscriptions, watches, wakes and queued inputs) or reopen it with false. History stays searchable. Direct messages and addressed posts reopen automatically." },
      kill: { type: "boolean", description: "`true` stops the agent fully: interrupts its turn and removes its subscriptions, scheduled wakes and queued deliveries; pin and history stay." },
      recycle: { type: "boolean", description: "`true` immediately recycles an idle agent's conversation into a fresh lean session seeded with recent dialogue, role skill, board state, workspace files, and Wiki (bypasses idle/context minimums; refused while working or holding background tasks/questions)." },
      shape: str(`Badge glyph, what the agent does: ${GLYPHS.join(", ")}; an empty string goes back to the one its id, name and brief point to.`),
      color: str(`Badge color: ${Object.keys(BADGE_COLORS).join(", ")}, or a hex color like #215B8B; an empty string goes back to automatic.`),
    },
  ),
  tool(
    "settings",
    `Read or change the settings of the user's Agentix app, the same ones its Settings, Plugins and Wiki pages change, kept in swarmd and shared by their iPhone, iPad and Mac: the model new conversations start with, Antigravity's agent mode and permissions, display (text size, what the chat shows), plugins on or off, and the Agentix/Gemini/Claude instructions and Antigravity rules. With no arguments it lists every setting with its value and the values it takes; with \`key\` alone it gives that one whole; with \`key\` and \`value\` it changes it, at once on every device. Change them when the user asks. How one agent's conversation shows (pin, mark, name) is \`update\`.`,
    {
      key: str("The setting, as the list names it (defaultModel, textScale, hideThinking, plugin:<name>, instructions:<agentix|principles|gemini|claude|codex>, rule:<name>, claude-rule:<name>, codex-rule:<name>)."),
      value: { description: "The new value: one of the values the list gives, true or false for a switch, or the whole text for instructions or a rule (an empty string deletes it)." },
    },
  ),
  tool(
    "configs",
    `Read or write the user's config files, the same ones their app edits. The Hub retains 50 previous versions. The policies file contains board, engine, notification, speech and maintenance overrides. \`environment\` defines the runtime container their agents run in: machine name, runtime versions, plugins, repos to clone, secrets (1Password item names only, never values), egress, timezone, git identity. With no arguments it lists the files; with \`name\` it gives that one; with \`name\` and \`body\` (the whole JSON object) it replaces it, and the machines re-read it. Pass the \`version\` you read so that a change made meanwhile is not overwritten. Change them when the user asks.`,
    {
      name: str("The file: lowercase letters, digits and hyphens (environment, policies)."),
      body: { description: "The whole new content, a JSON object (or its JSON text)." },
      version: { type: "number", description: "The version the change was made on, as reading the file gave it." },
    },
  ),
  tool(
    "search_wiki",
    "Find local Wiki pages by keyword. Open the returned paths for context.",
    { query: str("Words to find."), limit: int("Maximum pages, default 8, up to 20.") },
    ["query"],
  ),
  tool(
    "search_conversations",
    "Find text across active and archived conversations and channel posts, or browse recent titles and summaries. Results are historical context only.",
    {
      query: str("Up to 64 literal terms. If none match all terms, partial hits list matched_terms."),
      mode: { type: "string", enum: ["search", "recent"], description: "Use recent without a query to browse by update time." },
      include_current: { type: "boolean", description: "Include this agent's earlier turns, even before compaction. Default false." },
      source: { type: "string", enum: ["title", "message", "transcript", "post", "step"] },
      channel: str("Channel id."), agent: str("Agent id."), sender: str("Sender id."),
      after: str("Inclusive ISO date or timestamp."), before: str("Exclusive ISO date or timestamp."),
      limit: int("Maximum hits, default 20, up to 50."),
    },
  ),
  tool(
    "read_conversation",
    "Read or search an agent's conversation as numbered steps (your own included, preserved across recycles). With only `agent` you get the latest 30 steps in compact form; pass `query` for case-insensitive keyword search across all steps (returns up to 30 matches with snippets around the match). Find the steps that matter there, then fetch full step text and available tool previews with `steps`.",
    {
      agent: str("The agent: its id, name or conversation id."),
      query: str("Case-insensitive keyword filter across all steps (text and tool name). Returns up to 30 newest matching steps with snippets around the hit, or forward from `from_step` when combined with `from_step`."),
      from_step: int("Return 30 compact steps (or 30 `query` matches) starting at this step number, instead of the latest ones. When the result says more steps follow, call again from the step it gives."),
      steps: ints("Full text of exactly these steps, plus compact command/path, exit code and up to 2 KiB of head/tail output when recorded."),
      only_messages: { type: "boolean", description: "Show full direct and cited user messages and send_message replies with channel#seq. Supports query. Uses before_message instead of steps or from_step." },
      before_message: int("With only_messages, pass the returned cursor for older messages."),
    },
    ["agent"],
    EAGER_META,
  ),
  tool(
    "report_issue",
    "Report a broken task, tool, credential, or environment problem noticed during a run. Groups duplicates by component and summary. New issues have no direct recipients and wake only explicit `issues` channel subscribers. Returns a fixed acknowledgement so you can continue or stop without waiting for a reply.",
    {
      component: str("The affected component, tool, or subsystem (e.g. `runner`, `git`, `mcp:calendar`)."),
      summary: str("One-line description of what broke."),
      details: str("Optional concrete error message, path, or reproduction context."),
    },
    ["component", "summary"],
  ),
];
}
