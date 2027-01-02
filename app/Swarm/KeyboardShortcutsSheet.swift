import SwiftUI

struct KeyboardShortcutsSheet: View {
    @Environment(\.dismiss) private var dismiss
    @State private var search = ""

    private var gestures: [(title: String, action: String)] {
#if os(macOS)
        let items = [
            ("Dictate in an empty composer or reply", "Hold Space"),
            ("Go back or forward", "Swipe with two fingers"),
            ("Browse pinned chats", "↑ ↓ in the sidebar"),
            ("Collapse or expand a group", "← → in the sidebar"),
            ("Move a pin", "⌥↑ ⌥↓ in the sidebar"),
            ("Nest a pin", "Drag it onto a chat"),
        ]
#else
        let items = [
            ("Dictate", "Press and hold the composer"),
            ("Nest a pin", "Drag its handle onto a chat in Reorder mode"),
        ]
#endif
        return (items + [("Reply to a passage", "Select text")]).filter {
            matches([$0.0, $0.1, $0.0.localized, $0.1.localized, "Sidebar & Gestures"])
        }
    }

    private func matches(_ words: [String]) -> Bool {
        let term = search.trimmingCharacters(in: .whitespacesAndNewlines)
        return term.isEmpty || words.contains { $0.localizedStandardContains(term) }
    }

    private var commands: [AppCommand] {
        Cmd.all.filter { command in
#if !os(macOS)
            if [Cmd.newWindow.id, Cmd.detach.id].contains(command.id),
               Idiom.current != .pad || !UIApplication.shared.supportsMultipleScenes { return false }
#endif
            guard let glyphs = command.glyphs else { return false }
            return matches([command.group.rawValue, command.title, glyphs] + command.zh)
        }
    }

    var body: some View {
        let shortcuts = commands
        let hints = gestures
        NavigationStack {
            List {
                ForEach(AppCommand.Group.allCases, id: \.rawValue) { group in
                    let commands = shortcuts.filter { $0.group == group }
                    if !commands.isEmpty {
                        Section(group.rawValue.localized) {
                            ForEach(commands) { command in
                                LabeledContent(command.title) {
                                    Text(command.glyphs ?? "").font(.body.monospacedDigit())
                                }
                            }
                        }
                    }
                }
                if !hints.isEmpty {
                    Section("Sidebar & Gestures") {
                        ForEach(hints, id: \.title) { hint in
                            LabeledContent(hint.title.localized, value: hint.action.localized)
                        }
                    }
                }
            }
            .overlay {
                if hints.isEmpty && shortcuts.isEmpty {
                    ContentUnavailableView.search(text: search)
                }
            }
            .searchable(text: $search)
            .navigationTitle("Keyboard Shortcuts")
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }.keyboardShortcut(.cancelAction)
                }
            }
        }
#if os(macOS)
        .frame(width: 460, height: 520)
#endif
    }
}
