# Reading and replying in chat

## Finding your place

On hosts that track reading position, **New** marks the first unread reply in the
loaded history. If the unread replies fit on screen, chat opens at the bottom.
Otherwise it opens at the divider. Chat checks again as cards load unless
you've already moved to another message. The marker stays in place as you read.
Reaching the last reply in an active window or sending a reply acknowledges
the conversation. Visible decisions and drafts must load before the read timer
starts. Opening the sidebar over the chat on a phone pauses that timer.
An explicit unread mark from another device stays in place
while you read. Scrolling through earlier messages keeps new replies below
you. Use **Jump to latest** to catch up.

In the browser, open **Find in conversation** with the search button or
Ctrl/Command + Shift + F. Enter and Shift + Enter move between matches.
Find includes waiting questions and their answers. It reads decisions in
the loaded history even when they are offscreen. Matches update as cards
load, fold and reopen. A successful jump takes
precedence over the initial **New** position, even if a card is still loading.
**Search earlier** loads another page of history. If the current page has no
matches, Find jumps to the first match it finds on the earlier page, including
inside a decision that loads later. Scrolling, jumping elsewhere or changing the
query cancels that jump. **Retry search** keeps your query after a connection
failure. Escape closes Find.
Home and End move to the edges of the loaded conversation outside text fields.

Long code listings fold in the transcript. Finding a line inside one expands
it. Use **Expand** to inspect code, tables and diagrams in a larger view.
Copying a table gives you tab-separated rows for a spreadsheet. Copying or
quoting a diagram gives you its source. Use **Show code** to select just a
few lines. If a diagram cannot render, its source stays readable.

Hover over a time such as 09:30 UTC to see your local time. Chat uses the
supplied date or today's date in the stated time zone. Ambiguous abbreviations
such as CST stay as written. In the browser, web links open in a new tab.
If the browser blocks clipboard access, chat selects the text for manual copying.

When the browser reconnects, the existing messages stay visible while chat
refreshes. If the refresh fails, **Retry** reloads the conversation without
resending a message.

## Replies and drafts

In the browser, Up at the start of the message field recalls an earlier request.
Escape restores your draft. Ctrl/Command + Enter queues a message. Selecting a
suggested reply sends it separately and leaves the text and quotes in the
composer. Option/Alt-click inserts the suggestion instead.

If a message fails to send and newer replies arrive, **Retry** asks you to
confirm before resending. **Delete** also takes two presses. Switching actions
cancels the previous confirmation. Hosts that support editing failed messages
offer **Edit** to put the message back in the composer.

Known members appear by name in cards. Select a linked name to open that chat.
Inside a button the name is part of the label. Copying or sending the text
keeps the original mention.

If a card asks to send a message, review the confirmation above the composer.
Long previews scroll so you can check the full text before choosing **Send**.

On a decision card, **Not now** keeps the question open. **Resume** brings back
the choices and your unsent reply. Arrow keys and number keys move focus between
choices. Enter activates the focused choice. Ctrl/Command + Enter submits a
custom reply from its text field. If a question is revised while you are
editing it, review the new wording before reusing your answer. Once answered,
the card folds into a compact single-row receipt pill showing your answer and a
truncated question preview (cross-thread cards keep only the peer's icon).
Select the pill to expand the full question, options and answer details, or use
**View reply** to jump to a custom reply in chat (if it isn't in the loaded
conversation, its text expands in place).

On an [outbound draft](how-it-works.md#editable-drafts), **Send** or
Ctrl/Command + Enter starts a three-second countdown. Choose **Undo** or press
Escape to return to the field you were editing. Leaving the chat
during the countdown cancels it. **Send now** submits immediately. A submission
receipt confirms that the agent got the request. Only a separate result from
the agent reports whether it sent the message. **Copy** never submits it.
On a copy-only draft, **Close** clears the pending request separately from
copying. Editable subjects, copy-only drafts and delivery updates require Hub
support.

The browser saves composer text and quotes in site storage. Decision replies
and outbound draft edits stay in the current tab across reloads and chat
switches. Closing the tab ends that editing session. Saved edits expire after
30 days. If storage is unavailable, edits can survive a chat switch but may be
lost on reload. Native hosts must provide an account scope for persistent card
edits.
