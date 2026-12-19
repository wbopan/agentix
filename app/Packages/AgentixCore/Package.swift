// swift-tools-version: 6.0
import PackageDescription

// The app's platform-neutral core: models, state machines, routing and ranking rules. It depends on
// Foundation and Observation only, so `swift test` runs it on any host, Linux included.
let package = Package(
    name: "AgentixCore",
    platforms: [.iOS("27.0"), .macOS("27.0")],
    products: [.library(name: "AgentixCore", targets: ["AgentixCore"])],
    targets: [
        .target(name: "AgentixCore"),
        .testTarget(name: "AgentixCoreTests", dependencies: ["AgentixCore"]),
    ]
)
