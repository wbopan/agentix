# Native navigation and drafts

The [Apple app](native-app.md) keeps Everything at the top of a manual pin list.
Selecting a pinned chat opens it in the main column and restores its side pane.
Unpinned and archived chats open in the side pane or the iPhone drawer.
Choose **Open in Main** to promote a chat without pinning it.

**Pin** groups a chat with its creator, regardless of which chat is open.
If the creator is a child, the new pin appears immediately after it under
the same top-level chat. Expand that group to see its children if folded.
If the creator is unpinned, unavailable or Everything, the new pin goes
at the top of the movable list. A pin with no visible host appears at
the top level until its group is available again. These temporary rows
keep their original notification settings. To use one as a group or
reorder it, choose **Move to Top Level** first.

## Windows and history

On Mac and on iPads that support multiple scenes, use **Open in New Window** on
an agent or press ⇧⌘N for a new window at Everything. Use ⌥⇧⌘O to open the side
pane’s chat, file or artifact in a separate window. Each window keeps its own
history. Use **Chat → Main History** to return to a previous chat or page.
The side pane has its own history in the Back button’s context menu.
On Mac, press ⌘Return in Command Center to open the selected agent or page in a new window.

## Finding conversations and messages

Press ⌘P for Command Center or ⌘K to search only message text. In message
search, Return opens the matching message even when another chat has the
same name as the search term. Press ⌘F to search from the sidebar. The sidebar search field lets you narrow results to
**Messages** or browse **Archived** conversations before typing.
Both Command Center and sidebar search show message snippets. If searching
the Hub fails, you can retry. Local matches remain available in the mixed lists. A result with a
message ID opens the matching message when available, including in another
window opened with ⌘Return. In a long conversation, choose **Keep Searching**
to load another batch of earlier messages.
If an older transcript renderer cannot jump to that ID, the app offers text matches.

Use **Find in Chat** in the chat header or ⇧⌘F to search the active
transcript. On an iPhone, hold the chat title to open the menu. In the right
pane or drawer, hold or right-click the member's title to search just that chat.
The shortcut also works in text documents and PDFs. On a PDF, select **Find in File** from
the title menu. The current match is highlighted separately from any passage
selected for a reply. ⌘E starts with the selection. ⌘G and
⇧⌘G move between matches. When the transcript supports it, **Search Earlier**
extends the search beyond the loaded messages. Press ⌘/ for the shortcut list
or open **Settings → Voice & Input → Keyboard Shortcuts**.

The agent menu groups opening and read status first, pinning and editing
in the middle, and archive actions last. Choose **Copy → Copy Link** for
an agent or **Copy → Copy ID** for a mention. Chats without a board ID
show **Copy Link** directly. The app accepts
`agentix://agent/example`, `agentix://chat/session?msg=message`,
`agentix://wiki/topics/notes.md`, `agentix://channels/design#23` and
`agentix://settings/network`. A channel link uses the post number within that
channel. Omit the number to open the channel. The current time range and
channel filters still apply. When you follow a link from the Wiki, the app
waits for pending edits to save. If the editor reports a conflict, it stays open.
Links to earlier sessions follow their agent and look for the original
message in its history. The app also recognizes links under the configured
primary and alternate Hub addresses. Links stay within the current account.

On Hubs with manual read markers, swipe a pinned chat or use its menu to
mark it read or unread. ⇧⌘U toggles the current chat. ⌥⌘U jumps to the next
unread chat in the visible pin order. ⌥⌘J jumps to a pending question, checking
visible pins and then peers of the current chat. To change the order without
dragging, open a sidebar row’s **Move Pin** menu on Mac or **Reorder** on iPhone
and iPad and choose **Move Up** or **Move Down**. Undo is available for sibling moves and for
moving a single chat between groups. With the Mac pin list focused, ↑ and ↓
visit visible chats. Use ← and → to collapse or expand a group, go to its
parent or enter the first child. ⌥↑ and ⌥↓ move a pin among its siblings.

## Drafts and attachments

A pencil beside a chat indicates an unfinished draft. The app saves unsent
text locally, including when you close the window. Other windows showing the
same chat pick up edits when their text still matches the previous draft.
Adding or removing a file also updates windows that share the same attachment list.
For long drafts, choose **+ → Expand Composer**. Attachments stay in memory.
After a restart, reopening a draft that had attachments shows a reminder
to add them again. If you stop dictation and
press ⌘Return while it finishes, the app queues the final text. Switching
away from the chat cancels that request. Return alone stops dictation for editing.

If the app closes before delivery is confirmed, select **Review Unconfirmed
Messages** in the chat menu. Check the transcript before copying the text
back into the composer. The app does not resend those copies on launch.
A failed notification reply goes into that chat’s draft. If the editor has
uncommitted input or the windows disagree, the reply appears under **Review
Unconfirmed Messages** so you can check both copies first. Removing a failed
message offers Undo, which restores the item for manual retry.

## Reconnecting

After an extended interruption, use the sidebar connection menu to retry,
switch between configured endpoints or open Network Settings. Switching
routes to the same Hub keeps draft text and open chats.

Changing the primary address or token starts a separate session. Copy important
drafts first. The app closes open chats, starts a new local draft store and stops
retrying pending sends across this boundary. To keep your drafts and open chats,
switch between endpoints using the picker.

## Verification

After building the unsigned macOS Debug app, run
`bash scripts/mac-navigation.sh /path/to/DerivedData` from `app/`.
This exercises offscreen AppKit windows, routing, WebKit and PDFKit search,
input method cancellation, draft recovery and attachment handling. See the
[Mac regression checks](../app/README.md) for the sidebar, local Hub and
inline reply tests.

The [simulator instructions](../app/README.md) cover the default UI suite.
Voice tests use the simulator's microphone. The local speech fixture returns
a transcript only after it receives audio, so an empty recording fails the test.

`testDraftRecoveryAndExpansion` and
`testNavigationLinksAndFind` exercise the composer across a restart, check
that Find stays below the system bars, and open chat and settings links.
With a renderer that reports match counts, `testFindInMemberFromTitle` opens
an unpinned member from a message, holds the title and checks that only the
member's transcript is searched. With Search Earlier support,
`testFindEarlierAndLinkToOldReply` checks that the first reply starts outside
the initial page, can be found after loading earlier messages, and opens
directly from a cold launch.
