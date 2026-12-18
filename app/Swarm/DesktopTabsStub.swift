#if !AGENTIX_DESKTOP_TABS
import SwiftUI

/// Placeholder remote-desktop types used when built without an optional desktop-streaming package.
struct Machine: Identifiable, Hashable {
    let id: String
    let name: String
    var osLabel: String = "Remote Desktop"
    var isOnline: Bool = true
    var isLocal: Bool = false
}

extension Nav {
    func loadMachines() async {}

    func machineName(_ id: String) -> String { id }

    func openDesktopIDs(in scope: String) -> [String] { [] }

    func openDesktopMachines(in scope: String) -> [Machine] { [] }

    func openDesktop(_ node: String, in scope: String) {}

    func closeDesktop(_ node: String, in scope: String?) {
        if pane == .desktop(node) { closeContent() }
        if desktopCover == node { desktopCover = nil }
    }
}

@Observable @MainActor
final class DesktopSession {
    func disconnect() {}
}

struct DesktopView: View {
    let session: DesktopSession
    let node: String
    var onClose: (() -> Void)? = nil

    var body: some View { EmptyView() }
}

struct DesktopCover: View {
    let node: String
    var scopeID: String? = nil

    var body: some View { EmptyView() }
}

struct DesktopDeviceCapsuleMenu: View {
    let node: String
    let session: DesktopSession
    let height: CGFloat
    let fontSize: CGFloat
    let onDisconnect: () -> Void

    var body: some View { EmptyView() }
}
#endif
