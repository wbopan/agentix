# Reading and replying in chat

## Finding your place

On hosts that track reading position, **New** marks the first unread reply in the
loaded history. If the unread replies fit on screen, chat opens at the bottom.
Otherwise it opens at the divider. The marker stays in place as you read.
Reaching the last reply in an active window or sending a reply acknowledges
the conversation. Scrolling through earlier messages keeps new replies below
you. Use **Jump to latest** to catch up.

In the browser, open **Find in conversation** with the search button or
Ctrl/Command + Shift + F. Enter and Shift + Enter move between matches.
**Search earlier** loads another page of history. Escape closes Find.
Home and End move to the edges of the loaded conversation outside text fields.

Long code listings fold in the transcript. Finding a line inside one expands
it. Use **Expand** to inspect code, tables and diagrams in a larger view.
Copying a table gives you tab-separated rows for a spreadsheet. Copying a
diagram gives you its source. If a diagram cannot render, its source stays
readable.

## Replies and drafts

In the browser, Up at the start of the message field recalls an earlier request.
Escape restores your draft. Ctrl/Command + Enter queues a message. Selecting a
suggested reply sends it separately and leaves the text and quotes in the
composer. Option/Alt-click inserts the suggestion instead.

On a decision card, **Not now** keeps the question open. **Resume** brings back
the choices and your unsent reply. Arrow keys and number keys move focus between
choices. Enter activates the focused choice. Ctrl/Command + Enter submits a
custom reply from its text field. If a question is revised while you are
editing it, review the new wording before reusing your answer.

On an [outbound draft](how-it-works.md#editable-drafts), **Send** starts a
three-second countdown. **Undo** keeps the text for editing. Leaving the chat
during the countdown cancels it. **Send now** submits immediately. A submission
receipt confirms that the agent got the request. Only a separate result from
the agent reports whether it sent the message. **Copy** never submits it.
Editable subjects, copy-only drafts and delivery updates require Hub support.

The browser saves composer text, quotes and card edits in site storage.
Edits expire after 30 days. Tabs keep their own composer text across reloads.
If storage is unavailable, edits can survive a chat switch but may be lost on
reload. Native hosts must provide an account scope for persistent card edits.
