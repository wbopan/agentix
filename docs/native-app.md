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

Drag an empty part of the toolbar above the sidebar or chat to move the window.
With title bar double-click set to Zoom, double-click there to resize or restore the window.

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

## Language

The app follows the system's language. To use another one for Agentix only, choose **Settings → Display & Chat →
Language**, which opens the system's settings. Agents reply in the language picked during setup, whichever
language the app shows.

## Dictation and notifications

Apple dictation runs on the device by default and needs no API key. The first recording may
require an internet connection to install language files. Wait for the download to finish
before speaking. Choose a supported dictation language in **Settings → Voice & Input** if
it differs from the system language. Recognition uses one language at a time and can miss
names or words in another language. **Send recording with message** separately uploads
audio to the runner when enabled.

For cloud transcription, select **Volcengine** and save an API key in this device’s
Keychain, or explicitly choose an existing server key. Audio goes to Volcengine and usage
may incur charges. **Share conversation context** is off by default. Enabling it can send
excerpts from up to six recent messages, the conversation title, project and model names,
frequent words and custom vocabulary. Switching to Apple turns sharing off.

Without APNs, a connected Mac can show local notifications while the app is running.
The first eligible alert requests permission. Missed alerts are not replayed.
iPhone and iPad remote notifications require a Hub with APNs credentials and a topic
matching the signed app. Connecting to an unconfigured Hub does not request push access.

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
select the other one manually. Removing the alternate returns you to Primary.

Changing the primary address or token starts a separate session. Save any drafts
first. The app clears open chats and drafts and stops retrying pending sends across
this boundary. To keep them, switch between endpoints using the picker.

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
