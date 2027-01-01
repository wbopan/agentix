# Native app for iPhone, iPad and Mac

[`app/`](../app) holds a native SwiftUI client for iPhone, iPad (UIKit) and Mac (native AppKit). It shows the same agents,
conversations, channels and Wiki as the web client, and shares its conversation views with it.

Press ⌘N on Mac or iPad to go to Everything and focus its message field.
The web client also handles ⌘N when the browser passes it to the page.
Some browsers reserve it for opening a new window.

On Mac, the window toolbar holds the conversation list toggle on the left and the pane
controls on the right. Click the four dots at the upper right or press ⌘I to toggle the pane.
In a narrow web pane, use the ellipsis menu for Back and Forward.

Selecting a pinned agent opens its main chat and restores its own right pane on wide screens.
This also works for agents under a folded sidebar group. Other agents, including archived ones,
open beside your current chat or in the right drawer on iPhone. From Channels, Wiki or Runtime,
the app returns to your most recent chat or Everything before opening the agent.
Choose **Open in Main** to move a conversation to the main column without pinning it.

On Mac and on iPads that support multiple scenes, use **Open in New Window** on
an agent or press ⇧⌘N for a new window at Everything. Use ⌥⇧⌘O to open the side
pane’s chat, file or artifact in a separate window. Each window keeps its own
history. Use **Chat → Main History** to return to a previous chat or page.
The side pane has its own history in the Back button’s context menu.
On Mac, press ⌘Return in Command Center to open the selected agent or page in a new window.

Drag an empty part of the toolbar above the sidebar or chat to move the window.
With title bar double-click set to Zoom, double-click there to resize or restore the window.

### Finding conversations and messages

Press ⌘P for Command Center or ⌘K to search messages. Press ⌘F to search
from the sidebar. The sidebar search field lets you narrow results to
**Messages** or browse **Archived** conversations before typing.
Both Command Center and sidebar search show message snippets. If searching
the Hub fails, you can retry while keeping local results. A result with a
message ID opens the matching message when available. For a very long
conversation, choose **Keep Searching** to load another batch of earlier messages.
If an older transcript renderer cannot jump to that ID, the app offers text matches.

Use **Find in Chat** in the conversation menu or ⇧⌘F to search the active
transcript or web-rendered document. ⌘E starts with the selection. ⌘G and
⇧⌘G move between matches. When the transcript supports it, **Search Earlier**
extends the search beyond the loaded messages. Press ⌘/ for the shortcut list
or open **Settings → Voice & Input → Keyboard Shortcuts**.

Use **Copy Link** to link to an agent by name. The app accepts
`agentix://agent/example`, `agentix://chat/session?msg=message` and
`agentix://settings/network`. It also recognizes chat links under your
configured primary and alternate Hub addresses. Links open within the current
Hub account.

On Hubs with manual read markers, swipe a pinned chat or use its menu to
mark it read or unread. ⇧⌘U toggles the current chat. ⌥⌘U jumps to the next
unread chat in the visible pin order. ⌥⌘J looks for a conversation waiting for
you, including peers of the current chat. Use **Move Pin** on a sidebar row
to reorder it without dragging. Undo is available for sibling moves and for
moving a single chat between groups. With the Mac pin list focused, ↑ and ↓
visit visible chats. Use ← and → to collapse or expand a group, go to its
parent or enter the first child. ⌥↑ and ⌥↓ move a pin among its siblings.

### Drafts and attachments

A pencil beside a chat indicates an unfinished draft. The app saves unsent
text locally, including when you close the window. Other windows showing the
same chat pick up edits when their text still matches the previous draft.
Adding or removing a file also updates windows that share the same attachment list.
For long drafts, choose **+ → Expand Composer**. Attachments stay in memory
and may need to be added again after a restart. If you stop dictation and
press ⌘Return while it finishes, the app queues the final text. Switching
away from the chat cancels that request. Return alone stops dictation for editing.

If the app closes before delivery is confirmed, select **Review Unconfirmed
Messages** in the chat menu. Check the transcript before copying the text
back into the composer. The app does not resend those copies on launch.
Removing a failed message offers Undo, which restores the item for manual retry.

The message field and toolbar share one background in light and dark mode, including during dictation.
An empty conversation shows a large spinner while loading. Fetching earlier messages shows a small
spinner above the transcript.

On iPhone and iPad, a new chat normally opens with the latest 20 visible entries.
Scroll up for older messages. Unread chats, chats waiting for a reply and refreshes
of existing transcripts keep the larger 80-entry window. Cellular, expensive and
constrained connections skip speculative transcript downloads.

### Reconnecting and diagnostics

With a cached sidebar, the app requests missed events first. The Hub sends
`: caught-up` after replay on streams opened with `resume=1`. A reset or stale
chat requires a fresh snapshot. The app then refreshes the sidebar, reusing the
previous mappings and archive list when the directory version matches.
Older clients still receive the full sidebar. Overview and mention lookups
validate in-memory snapshots with conditional requests.

To diagnose a slow return to the app, query `/v1/telemetry?src=iphone&kind=network`
and compare timestamps with `resume`, `load` and `sse_connect`. On the replay
path, resume time ends when visible chats are ready, before sidebar refresh.
The network records describe the last transaction per request, including
connection reuse, protocol, network cost flags and received body bytes.
The interface is a default-path hint. The transaction's cellular flag takes
precedence. DNS, TCP and TLS times may be absent on reused connections.
TTFB starts at request start. Hub time ends before compression and transmission.
SSE connection headers are logged at connection time and task metrics become
available when the stream ends. Edge location appears only when a valid CF-Ray
header is present. Network records omit URLs, session IDs and addresses.

To attach files on Mac, choose **+ → Files**, drag files onto the conversation or directly
into the message field, or paste them there. Check the attachment chips before sending.
If you switch conversations while a file is being prepared, it won't attach to the new chat.

Type `@` in a conversation to mention another agent. Search by name or ID without
matching case. Literal matches come before pinyin, fuzzy matches and brief descriptions.
Use ↑/↓ or Ctrl+P/Ctrl+N to move, Return or Tab to insert, and Escape to dismiss.
Ctrl+B also moves up while the menu is open. The message stays in the current conversation.

Select text in chat, files, webpages, or PDFs to float a native Liquid Glass `Reply` capsule
directly above the selection. On Mac, double-click a word to reply to it. The capsule follows the
word as you scroll while it stays in view. Longer notes wrap upward, keeping the buttons in place.
The note scrolls inside the capsule after about six lines or when it reaches the top of the pane.
On Mac, use Shift-Return for a new line. You can start typing or dictate with the
microphone button, `⌘D`, or by holding Spacebar (release to finish) right away while `⌘C` still
copies the selected text; press Return or click the up-arrow submit button to add the quote and
note as a capsule above the message field without losing your place. During dictation, click Stop
to keep the transcript open for editing. Clicking the up arrow while recording waits for the final
transcript and adds the note to the composer. Holding Spacebar also starts
voice dictation when no input is focused or when the main composer is empty, and routes directly to
the `Reply` capsule whenever one is visible. Triple-click a paragraph or drag across messages to
include replies, card text, and tables while preserving code indentation; sender labels,
timestamps, quote pills, and action buttons are excluded.

On images, drag directly (at 1× zoom on Mac, or Option-drag while zoomed) to draw a spotlight box and
attach a note in the same `Reply` capsule; on HTML pages and PDFs, hold Option and drag (or tap the
region button) to capture a visual region alongside the underlying DOM hint. Multiple text and region
annotations accumulate in a wrapping capsule shelf inside the composer—each capsule keeps its quoted
target visible alongside its note, and clicking any capsule opens an inspector to edit or remove it.
When sent, each annotation renders as a paired quote or region attachment above its own user message
bubble.

With **Send Audio as Attachment** enabled, the app uploads the recording in the background
and includes its WAV path with the transcript. New recordings use a single numeric filename
so agents can copy the path without skipping a UUID segment. Existing recordings keep their paths.

## Build it

You need Xcode and [XcodeGen](https://github.com/yonaskolb/XcodeGen):

```bash
cd app
xcodegen
open Swarm.xcodeproj
```

To sign it for your devices, create an untracked `app/Config/Local.xcconfig` with your Apple `DEVELOPMENT_TEAM` and
bundle identifier. You can also set a default hub address and token there (`SWARM_DEFAULT_BASE`,
`SWARM_DEFAULT_TOKEN`), or enter them later in the app's Settings.

Without a signing team you can still build an unsigned native macOS app:

```bash
xcodebuild -scheme Swarm -destination 'generic/platform=macOS' \
  CODE_SIGN_IDENTITY=- CODE_SIGNING_ALLOWED=NO
```

## Switch routes to the same Hub

In **Settings → Network & Services → Hub**, enter a trusted HTTPS address in **Alternate**
and choose **Apply**. Both addresses receive the same bearer token. Changing the primary
address clears the alternate field. Use **Endpoint** to switch immediately without losing
your open conversation. The choice is local to this device. If a route is offline,
select the other one manually. After an extended interruption, use the
connection menu in the sidebar to retry, switch routes or open network settings.
Removing the alternate returns you to Primary.

Changing the primary address or token starts a separate session. Copy important
drafts first. The app closes open chats, starts a new local draft store and stops
retrying pending sends across this boundary. To keep your drafts and open chats,
switch between endpoints using the picker.

To prefill both addresses in a private build, use the following in `Config/Local.xcconfig`.
The empty expansion keeps the two slashes from starting a comment.

```xcconfig
SWARM_DEFAULT_BASE = https:/$()/hub.example.test
SWARM_ALTERNATE_BASE = https:/$()/direct.example.test
```

The app starts on Primary by default. Network timings and SSE connection events label
the request with `route` (`primary` or `alternate`) so you can compare the paths.

## Test it

The platform-neutral core (models, state rules, routing and ranking) is a local Swift package with its own
tests, which run on any Mac without the app:

```bash
swift test --package-path app/Packages/AgentixCore
```

After building the unsigned macOS Debug app, run
`bash scripts/mac-navigation.sh /path/to/DerivedData` from `app/`.
This opens two offscreen AppKit windows and checks routing, WebKit Find,
input method cancellation, draft recovery and attachment handling. See the
[Mac regression checks](../app/README.md) for the sidebar, local Hub and
inline reply tests.

The [simulator instructions](../app/README.md) cover the default UI suite.
Two additional probes, `testDraftRecoveryAndExpansion` and
`testNavigationLinksAndFind`, exercise the composer across a restart, check
that Find stays below the system bars, and open chat and settings links.

To check sidebar recovery with the native app and a local Hub, start with a cached
sidebar and an unpinned chat. Use a loopback proxy to close the first resumed
event stream just after the caught-up marker and return HTTP 503 on the next
attempt. After the fallback list request completes, pin the chat from another
client. Forward the replayed pins event on the third attempt, then close the
stream before the marker. Let the fourth attempt through unchanged. Without a
manual refresh, verify that the sidebar and mention directory match a fresh
session list, even when the last replay is empty.

For the foreground priority check, keep a cached chat visible and trigger a
replay reset. Drop the stream immediately after the reset, then repeat with
the stream open but the caught-up marker held back. Delay the chat response
by half a second. In each fallback, verify that the chat response arrives
before the first sidebar request and that the app fetches the list only once
before reconnecting. Repeat after an initial HTTP 503 on the stream. Change
the visible chat on the Hub after the first fallback, then trigger a new reset
on the retry. The new message must appear even if the marker never arrives.

Design rules for the app's UI are in [`app/DESIGN.md`](../app/DESIGN.md).
