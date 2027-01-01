import SwiftUI

struct KeyboardShortcutsSheet: View {
    @Environment(\.dismiss) private var dismiss
    @State private var search = ""

    var body: some View {
        NavigationStack {
            List {
                ForEach(AppCommand.Group.allCases, id: \.rawValue) { group in
                    let commands = Cmd.all.filter { command in
#if !os(macOS)
                        if [Cmd.newWindow.id, Cmd.detach.id].contains(command.id),
                           Idiom.current != .pad || !UIApplication.shared.supportsMultipleScenes { return false }
#endif
                        return command.group == group && command.glyphs != nil
                            && (search.isEmpty || command.title.localizedCaseInsensitiveContains(search)
                                || command.glyphs?.contains(search) == true)
                    }
                    if !commands.isEmpty {
                        Section(group.rawValue) {
                            ForEach(commands) { command in
                                LabeledContent(command.title) {
                                    Text(command.glyphs ?? "").font(.body.monospacedDigit())
                                }
                            }
                        }
                    }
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
