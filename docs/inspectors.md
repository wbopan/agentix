# Inspecting work in the native app

Use **Overview** for work attached to the current conversation, **Agent Detail** for one
agent's history and **Runtime** for the whole board.

## Overview

**Threads** separates requests for input, unread results and failures from ongoing work.
Working threads appear newest first by creation time. A clock marks the next scheduled
wake. For an unarchived thread, select its icon to inspect the agent or its title to
open the conversation. On Mac, hover for quick actions. Idle and archived conversations
remain available below the active groups.

**Files** marks deliverables awaiting review. **Scheduled** counts each visible wake,
routine and webhook belonging to this conversation or its unarchived tracks once.
It appears even for a single paused routine. Upcoming runs are grouped by local date.

## Agent Detail

Select the agent's icon or activity in chat. While a turn is running, select its status
to return to the live step. Stop asks for confirmation. If a turn failed, **Jump to error**
opens its last error. The ring shows context usage. The bell opens background tasks,
check-ins, subscriptions and automations. When the bell is hidden, choose **Triggers**
from the menu.

The upper chart shows context consumption. **R** marks recycling and **C** marks
compaction. The lower bars show model calls, including calls without a metered price.
Older runners may only report cost. When telemetry is unavailable, **Steps** counts
only the loaded history. Select an interval to find the corresponding step. Red marks
prioritize errors. Some commands report an exit code only in the full result. Opening
the step adds any such failure to **Errors** and the timeline for this inspection.
Load earlier turns if the selected interval predates the visible history.

Use the filters or press ⌘F to search loaded steps. A run of four or more successful
reads or searches can be expanded in place. Selecting a step opens **Overview**,
which shows the message, command output, error or edit when available. Select a file
link to open its current source. A whole-file write shows the requested content when
the previous version is unknown. Edit counts describe the requested lines.
A turn total appears only when all successful edits have enough detail.
**Fields** groups the request and response. **Raw** shows the full step loaded by the
app, including timestamps, arguments and original output strings. The copy button
copies that step as JSON, or the grouped values when viewing **Fields**.
If a full step cannot be loaded, use **Retry** to fetch it again.

## Runtime

**Usage** shows remaining quota for each reported limit. The vertical tick marks the
fraction of a five-hour or weekly window left at sample time. A bar ending before the tick
means less quota remains than time. Select an agent to open its conversation.

**Automations** lists routines and webhooks for unarchived agents. Select the title to
see the exact schedule, identifiers and latest outcome. Use the menu to pause or resume
a trigger or run a routine once. A pending routine cannot run again until it finishes.
If a change cannot be confirmed, refresh before trying it again. See
[Private triggers](how-it-works.md#private-triggers) for delivery and failure handling.

**Plugins** counts calls over seven days and shows checks from the last 24 hours.
Open a plugin to see the date and result of its last check, even if it ran earlier.
Run all checks to see progress and a summary of healthy, failed and unavailable results.

**Processes** shows the sample time and resource usage for each machine. Expand a
process group for individual entries.
