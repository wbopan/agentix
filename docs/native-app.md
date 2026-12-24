# Native app for iPhone, iPad and Mac

[`app/`](../app) holds a native SwiftUI client for iPhone, iPad (UIKit) and Mac (native AppKit). It shows the same agents,
conversations, channels and Wiki as the web client, and shares its conversation views with it.

Press ⌘N on Mac or iPad to go to Everything and focus its message field.
The web client also handles ⌘N when the browser passes it to the page.
Some browsers reserve it for opening a new window.

On Mac, the window toolbar holds the conversation list toggle on the left and the pane
controls on the right. Click the four dots at the upper right or press ⌘I to toggle the pane.
In a narrow web pane, use the ellipsis menu for Back and Forward.

Drag an empty part of the toolbar above the sidebar or chat to move the window.
With title bar double-click set to Zoom, double-click there to resize or restore the window.

To attach files on Mac, choose **+ → Files**, drag files onto the conversation or directly
into the message field, or paste them there. Check the attachment chips before sending.
If you switch conversations while a file is being prepared, it won't attach to the new chat.

Type `@` in a conversation to mention another agent. Search by name or ID without
matching case. Literal matches come before pinyin, fuzzy matches and brief descriptions.
Use ↑/↓ or Ctrl+P/Ctrl+N to move, Return or Tab to insert, and Escape to dismiss.
Ctrl+B also moves up while the menu is open. The message stays in the current conversation.

On Mac, triple-click a paragraph to select it, then choose **Copy** or **Quote** next to the selection.
Drag across messages to include multiple replies, card text and tables. Selected code keeps its indentation.
Sender labels, timestamps, quote previews and action buttons are excluded.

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

## Test it

The platform-neutral core (models, state rules, routing and ranking) is a local Swift package with its own
tests, which run on any Mac without the app:

```bash
swift test --package-path app/Packages/AgentixCore
```

Design rules for the app's UI are in [`app/DESIGN.md`](../app/DESIGN.md).
