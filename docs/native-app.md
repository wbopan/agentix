# Native app for iPhone, iPad and Mac

[`app/`](../app) holds a native SwiftUI client for iPhone, iPad and Mac (Mac Catalyst). It shows the same agents,
conversations, channels and Wiki as the web client, and shares its conversation views with it.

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

Without a signing team you can still build an unsigned Mac Catalyst app:

```bash
xcodebuild -scheme Swarm -destination 'platform=macOS,variant=Mac Catalyst' \
  CODE_SIGN_IDENTITY=- CODE_SIGNING_ALLOWED=NO
```

Design rules for the app's UI are in [`app/DESIGN.md`](../app/DESIGN.md).
