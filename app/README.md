# Native app checks

Run the commands here from `app/`. The app uses Xcode 27 and XcodeGen. Generate the regular project with `xcodegen`. The simulator spec adds an iOS UI test target to the same project.

## Notifications and runpaths

The iOS and macOS apps embed `NotificationService.appex`. It uses the app's badge data and the push payload's `sender` to display a communication notification. Missing or invalid senders fall back to the original notification.

For a signed Release build, set your team and unique app identifier in `Config/Local.xcconfig` as described in `Config/Defaults.xcconfig`. The extension identifier appends `.NotificationService`. Provision the app for push, communication and time-sensitive notifications. Configure APNs on the server. The unsigned CI builds only check embedding and library resolution. To check an existing bundle on a Mac, run `python3 scripts/verify-rpath.py /path/to/Agentix.app`.

## Mac inline reply regression check

This dispatches clicks through an offscreen AppKit window and checks the resulting composer
annotations. It feeds transcription events directly to the inline voice session.

```sh
work=$(mktemp -d)
xcodegen
xcodebuild -scheme Swarm -configuration Debug -destination 'platform=macOS' \
  -derivedDataPath "$work" CODE_SIGNING_ALLOWED=NO build
products="$work/Build/Products/Debug"
lib="$products/Agentix.app/Contents/MacOS"
xcrun swiftc -parse-as-library -target "$(uname -m)-apple-macos27.0" -I "$products" \
  -Xlinker -rpath -Xlinker "$lib" "$lib/Agentix.debug.dylib" \
  scripts/mac-inline-reply.swift -o "$work/check-reply"
"$work/check-reply"
```

## Mac sidebar unread regression check

Using the same unsigned Debug build and shell variables as above, replay a read
acknowledgement followed by a delayed list and state events in the app model.

```sh
xcrun swiftc -parse-as-library -target "$(uname -m)-apple-macos27.0" -I "$products" \
  -Xlinker -rpath -Xlinker "$lib" "$lib/Agentix.debug.dylib" \
  scripts/mac-unread.swift -o "$work/check-unread"
"$work/check-unread"
```

## Mac endpoint switching regression check

Use the Debug build above and Node 22 or later. This starts a disposable local Hub and
connects the app model via two loopback addresses. It checks authenticated REST, SSE
retirement and reconnect, route labels, saved selection and visible chat state.
It also delays requests on a local endpoint and changes credentials to check that
retries, notification replies, sidebar updates, settings and telemetry stay isolated.

```sh
(cd .. && npm run build:node --workspace hub)
bash scripts/mac-endpoints.sh "$work"
```

## Mac title bar regression check

Open a chat with both sidebars visible. With double-click set to Fill or Zoom,
double-click the blank space between the traffic lights and the sidebar toggle,
the gap just right of the sidebar divider, and the chat title area itself. Each
should toggle the window size once (expanding and staying expanded, then restoring
on the next double-click, including cross-restoring between the gap and the chat
title) at the full height of the toolbar. Drag from the same points to move the
window. Repeat with the right pane closed. Check that the sidebar search, pane
toggle, web address field and split divider still respond independently.

## Simulator regression tests

Use a fresh English iOS simulator with the software keyboard enabled. Run one device at a time. The harness uses loopback ports 41180–41185 for a sample board, the Node runner and isolated archive and voice scenarios. The runner uses a temporary home with synthetic transcripts and skips normal engine startup. Its HTTP API still accepts writes. No account or microphone service credentials are needed.

```sh
scripts/stage_sim.sh
xcodegen generate --spec simulator.yml
python3 scripts/sim/services.py xcodebuild test -project Swarm.xcodeproj \
  -scheme Swarm -destination "platform=iOS Simulator,id=$SIMULATOR_UDID" \
  -parallel-testing-enabled NO
```

Set `SIMULATOR_UDID` to an available device from `xcrun simctl list devices available`. Repeat with an iPad. The eight default tests are listed in `simulator.yml`. To run one method, including a device-specific probe, generate its spec before the test command. This requires Node.js.

```sh
node scripts/sim-spec.js testSmokeFlow > simulator.selected.yml
xcodegen generate --spec simulator.selected.yml
```

Some individual probes require interaction. For `testDockStaysWhole`, lock and unlock the iPhone simulator when prompted. Motion probes read the app's shared simulator log, so avoid concurrent runs.

CI compiles all UI tests and starts the packaged fixtures. To run without a checkout, use the copy of `app/scripts/sim/services.py` inside the test product's `SimulatorServices` folder to wrap `xcodebuild test-without-building`. To inspect zipped Xcode Cloud build logs, iPhone and iPad test logs, result bundles and crash logs on Linux, install Python 3.11+ and `zstandard`, then run `python3 scripts/sim/xcresult.py /path/to/archives 8` with the expected test count per device. Use a fresh directory for each run.
