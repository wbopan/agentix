# Inspecting work in the native app

Use **Overview** for work attached to the current conversation, **Agent Detail** for one
agent's history and **Runtime** for the whole board.

## Overview

**Threads** separates requests for input, unread results and failures from ongoing work.
Working threads appear newest first by creation time. A clock marks the next scheduled
wake. For an unarchived thread, select its icon to inspect the agent or its title to
open the conversation. On iPad, tap the back button in the right pane to return to
Overview. On Mac, hover for quick actions. Idle and archived conversations remain
available below the active groups.

**Files** marks deliverables awaiting review. **Scheduled** counts each visible wake,
routine and webhook belonging to this conversation or its unarchived tracks once.
It appears even for a single paused routine. Upcoming runs are grouped by local date.

## Agent Detail

Select the agent's icon or activity in chat to see a single stream grouped by turn.
Thoughts and replies stay visible. Select a group of four or more successful reads
or searches to expand it in place. Edits show a short preview of the requested changes.
**Errors only** appears when the loaded history contains failures. Select it again
to return to all steps.

Use **More** to search, filter by tool type or jump between turns. Press ⌘F to search
loaded steps directly. Search includes thoughts, edit previews and failure summaries
as they load. It doesn't fetch unopened results or older turns.
During a run, **Jump to Live** returns to the latest activity
and **Stop** asks for confirmation. The bell opens background tasks, check-ins,
subscriptions and automations.

Select the context ring to see the full model name, token usage and activity.
**R** marks recycling and **C** marks compaction. The lower bars show model calls
or, when call counts are unavailable, only the steps in the loaded history.
Red marks show errors. Select an interval and choose **View step** or **View error**
to locate a step. Load earlier turns if the interval predates the visible history.

Select a step to open the inspector on the right or push a detail page on a phone.
The sidebar button closes the inspector. **Formatted** shows the message, console,
edit or structured fields. Select a file link to open its current source. A whole-file
write shows the requested content when the previous version is unknown. The console
labels stdout and stderr when the runner reports them separately. For combined output,
it shows **Output** and the total byte count. Remote commands show only the node
and directory reported by the step. Some commands report an exit code only in the
full result. Opening one adds any failure to the error count and timeline for this
inspection.

**Raw** shows the full step loaded by the app, including timestamps, arguments and
original output strings. The copy button copies the step as JSON in either view.
For a running command, **Formatted** follows live activity while **Raw** and copy
use the same full snapshot. Both actions stay disabled while a thought or tool result
loads or while the activity stream and detail report different states.
If the app cannot load the full step, choose **Retry**.

## Runtime

**Usage** shows remaining quota for each reported limit. The vertical tick marks the
fraction of a five-hour or weekly window left at sample time. A bar ending before the tick
means less quota remains than time. Select an agent to open its conversation.

**Automations** lists routines and webhooks for unarchived agents. Select the title to
see the full description. Irregular schedules are labeled **Custom schedule**.
Use the menu to copy an ID or exact schedule, pause or resume a trigger, or run
a routine once. A pending routine cannot run again until it finishes.
If a change cannot be confirmed, refresh before trying it again. See
[Private triggers](how-it-works.md#private-triggers) for delivery and failure handling.

**Plugins** counts calls over seven days and shows checks from the last 24 hours.
Open a plugin to see the date and result of its last check, even if it ran earlier.
Run all checks to see progress and a summary of healthy, failed and unavailable results.

**Processes** shows the sample time and resource usage for each machine. Expand a
process group for individual entries.
