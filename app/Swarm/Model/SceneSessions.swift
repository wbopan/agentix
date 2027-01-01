import Foundation

/// AppActivityState represents one foreground iOS device. Project its active scenes
/// onto that device while keeping background navigation out of notification routing.
struct SceneSessions {
    private struct Window {
        var focused: String?
        var visible = Set<String>()
    }

    private var windows: [String: Window] = [:]
    private var active: [String] = []
    var front: String? { active.last }
    var focused: String? { front.flatMap { windows[$0]?.focused } }
    var visible: Set<String> {
        active.reduce(into: Set<String>()) { sessions, id in
            if let window = windows[id] { sessions.formUnion(window.visible) }
        }
    }

    func isActive(_ id: String) -> Bool { active.contains(id) }

    mutating func activate(_ id: String, _ value: Bool) {
        active.removeAll { $0 == id }
        if value { active.append(id) }
    }

    mutating func update(_ id: String, focus: String?, visible: Set<String>?, interacted: Bool = false) {
        var window = windows[id] ?? Window()
        if let visible { window.visible = visible }
        window.focused = focus.flatMap { window.visible.contains($0) ? $0 : nil }
        windows[id] = window
        if interacted, isActive(id) { activate(id, true) }
    }

    mutating func remove(_ id: String) {
        activate(id, false)
        windows.removeValue(forKey: id)
    }
}
