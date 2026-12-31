import AgentixCore
import SwiftUI

// MARK: - Settings building blocks
//
// Every pane is content for a system grouped `Form` on both the Mac and iOS. Rows are plain `Toggle`, `Picker`,
// `LabeledContent` and `TextField`, one line each; an explanation goes once in the section footer. Do not add
// card backgrounds, dividers, paddings, fonts or badges here: the form supplies them.

extension SettingsPaneTint {
    var color: Color {
        switch self {
        case .blue: .blue
        case .purple: .purple
        case .red: .red
        case .engineAntigravity: .engineAntigravity
        case .engineClaude: .engineClaude
        case .engineCodex: .engineCodex
        case .teal: .teal
        case .indigo: .indigo
        case .orange: .orange
        case .slate: Color(.systemGray)
        case .networkBlue: .blue
        }
    }
}

/// A pane's icon: a white symbol on a colored square, as in System Settings, or the engine's own logo on the
/// background its app icon has.
struct SettingsIconSquare: View {
    let pane: SettingsPane
    var size: CGFloat = isMac ? 20 : 28

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: Corner.icon(size), style: .continuous)
        ZStack {
            switch pane {
            case .antigravity:
                shape.fill(.white)
                mark("brand-antigravity-color")
            case .claude:
                shape.fill(Color.engineClaude)
                mark(EngineKind.claude.brand).foregroundStyle(.white)
            case .codex:
                shape.fill(.white)
                mark(EngineKind.codex.brand).foregroundStyle(.black)
            default:
                shape.fill(pane.tint.color.gradient)
                // Sized by its box, not by a font: symbols of one font size differ a lot in width.
                Image(systemName: pane.symbol)
                    .resizable()
                    .scaledToFit()
                    .fontWeight(.medium)
                    .foregroundStyle(.white)
                    .frame(width: size * 0.6, height: size * 0.56)
            }
        }
        .overlay {
            // White tiles need an edge on a light sidebar.
            if pane == .antigravity || pane == .codex {
                shape.strokeBorder(.black.opacity(0.12), lineWidth: 0.5)
            }
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }

    private func mark(_ name: String) -> some View {
        Image(name)
            .resizable()
            .scaledToFit()
            .frame(width: size * 0.66, height: size * 0.66)
    }
}

/// One sentence under a section. macOS centers a bare footer `Text`, so align it with the rows.
struct SettingsFootnote: View {
    let text: String

    init(_ text: String) { self.text = text }

    var body: some View {
        Text(text)
#if os(macOS)
            .font(.subheadline)
            .foregroundStyle(.secondary)
            .multilineTextAlignment(.leading)
            .frame(maxWidth: .infinity, alignment: .leading)
#endif
    }
}

extension View {
    /// Offers `Reset to Default` on right-click or long press while a setting differs from its default.
    func settingsReset(_ isModified: Bool, _ reset: @escaping () -> Void) -> some View {
        contextMenu {
            if isModified {
                Button("Reset to Default", systemImage: "arrow.uturn.backward", action: reset)
            }
        }
    }
}

extension View {
    /// Several buttons in one row: iOS would otherwise fire all of them from a tap anywhere in the row.
    @ViewBuilder func settingsRowButtons() -> some View {
#if os(iOS)
        buttonStyle(.borderless)
#else
        self
#endif
    }
}

/// Reads a length of time the way a person would say it.
enum SettingsFormat {
    static func count(_ n: Int, _ unit: String) -> String { "\(n) \(unit)\(n == 1 ? "" : "s")" }

    static func seconds(_ n: Int) -> String {
        n >= 60 && n % 60 == 0 ? count(n / 60, "minute") : count(n, "second")
    }

    static func minutes(_ n: Int) -> String {
        n >= 60 && n % 60 == 0 ? count(n / 60, "hour") : count(n, "minute")
    }

    static func hours(_ n: Int) -> String {
        n >= 48 && n % 24 == 0 ? count(n / 24, "day") : count(n, "hour")
    }

    static func days(_ n: Int) -> String { count(n, "day") }

    static func tokens(_ n: Int) -> String {
        n >= 1_000_000 && n % 1_000_000 == 0 ? "\(n / 1_000_000)M" : "\(n / 1_000)K"
    }
}

/// A value to read, with an optional second line that identifies the item (an email, an error).
struct SettingsValueRow: View {
    let title: String
    var detail: String? = nil
    let value: String

    init(_ title: String, detail: String? = nil, value: String) {
        self.title = title
        self.detail = detail
        self.value = value
    }

    var body: some View {
        LabeledContent {
            Text(value)
        } label: {
            Text(title)
            if let detail, !detail.isEmpty { Text(detail) }
        }
    }
}

/// A preference kept in UserDefaults.
struct SettingsToggleRow: View {
    let title: String
    @Binding var isOn: Bool
    let defaultValue: Bool

    init(_ title: String, isOn: Binding<Bool>, defaultValue: Bool) {
        self.title = title
        self._isOn = isOn
        self.defaultValue = defaultValue
    }

    var body: some View {
        Toggle(title, isOn: $isOn)
            .settingsReset(isOn != defaultValue) { isOn = defaultValue }
    }
}

/// A switch saved with `PUT /v1/configs/policies`. Older Hubs without policies show the value to read.
struct SettingsPolicyToggleRow: View {
    let title: String
    let value: Bool
    let isModified: Bool
    let editable: Bool
    var disabled: Bool = false
    let onChange: (Bool) -> Void
    let onReset: () -> Void

    var body: some View {
        if editable {
            Toggle(title, isOn: Binding(get: { value }, set: onChange))
                .disabled(disabled)
                .settingsReset(isModified, onReset)
        } else {
            SettingsValueRow(title, value: value ? "On" : "Off")
        }
    }
}

/// A pop-up menu saved with `PUT /v1/configs/policies`. Older Hubs without policies show the value to read.
struct SettingsPolicyChoiceRow<Value: Hashable>: View {
    let title: String
    let value: Value
    let displayValue: String
    let options: [(Value, String)]
    let isModified: Bool
    let editable: Bool
    var disabled: Bool = false
    let onChange: (Value) -> Void
    let onReset: () -> Void

    var body: some View {
        if editable {
            Picker(title, selection: Binding(get: { value }, set: onChange)) {
                ForEach(Array(options.enumerated()), id: \.offset) { _, option in
                    Text(option.1).tag(option.0)
                }
            }
            .disabled(disabled)
            .settingsReset(isModified, onReset)
        } else {
            SettingsValueRow(title, value: displayValue)
        }
    }
}

/// A pop-up menu of integer presets that keeps a custom value set through MCP or the API.
struct SettingsPolicyIntRow: View {
    let title: String
    let value: Int
    let presets: [Int]
    let format: (Int) -> String
    let isModified: Bool
    let editable: Bool
    var disabled: Bool = false
    let onChange: (Int) -> Void
    let onReset: () -> Void

    var body: some View {
        let values = presets.contains(value) ? presets : (presets + [value]).sorted()
        SettingsPolicyChoiceRow(
            title: title,
            value: value,
            displayValue: format(value),
            options: values.map { ($0, format($0)) },
            isModified: isModified,
            editable: editable,
            disabled: disabled,
            onChange: onChange,
            onReset: onReset
        )
    }
}

/// A line of text that saves on Return or when it loses focus.
struct SettingsTextRow: View {
    let title: String
    let value: String
    let onCommit: (String) -> Void

    @State private var draft = ""
    @FocusState private var focused: Bool

    init(_ title: String, value: String, onCommit: @escaping (String) -> Void) {
        self.title = title
        self.value = value
        self.onCommit = onCommit
    }

    var body: some View {
        field
            .noAutocapitalization()
            .autocorrectionDisabled()
            .focused($focused)
            .onSubmit(commit)
            .onAppear { draft = value }
            .onChange(of: value) { _, next in
                if !focused { draft = next }
            }
            .onChange(of: focused) { _, isFocused in
                if !isFocused { commit() }
            }
#if os(macOS)
            .onExitCommand {
                draft = value
                focused = false
            }
#endif
    }

    @ViewBuilder private var field: some View {
#if os(macOS)
        TextField(title, text: $draft, prompt: Text("Not set"))
#else
        LabeledContent(title) {
            TextField("Not set", text: $draft)
                .multilineTextAlignment(.trailing)
        }
#endif
    }

    private func commit() {
        if draft != value { onCommit(draft) }
    }
}

struct SettingsLoadingRow: View {
    var body: some View {
        HStack {
            Spacer()
            NativeSpinner(size: 16)
            Spacer()
        }
    }
}

// MARK: - Advanced sheet

#if os(macOS)
private extension View {
    /// `Done` holds the Return shortcut, so Escape needs a button of its own.
    func closesOnEscape(_ close: @escaping () -> Void) -> some View {
        background {
            Button("Close", action: close)
                .keyboardShortcut(.cancelAction)
                .hidden()
        }
    }
}
#endif

/// The trailing `Advanced…` button that ends a pane, and the sheet with its rarely changed settings.
/// `SettingsData.advancedPane` drives it so a search hit can open the sheet that holds the setting.
struct SettingsAdvancedSection<Content: View>: View {
    @Environment(AppModel.self) private var model
    let pane: SettingsPane
    let data: SettingsData
    let onRestore: () -> Void
    @ViewBuilder var content: Content

    private var isPresented: Binding<Bool> {
        Binding(
            get: { data.advancedPane == pane },
            set: { data.advancedPane = $0 ? pane : nil }
        )
    }

    var body: some View {
#if os(macOS)
        Section {} footer: {
            HStack {
                Spacer()
                button
            }
        }
#else
        Section { button }
#endif
    }

    private var button: some View {
        Button("Advanced…") { data.advancedPane = pane }
            .sheet(isPresented: isPresented) {
                sheet.environment(model)
            }
    }

    @ViewBuilder private var sheet: some View {
#if os(macOS)
        VStack(spacing: 0) {
            Form { content }
                .formStyle(.grouped)
                .scrollDisabled(true)
                .fixedSize(horizontal: false, vertical: true)
            HStack {
                Button("Restore Defaults", action: onRestore)
                Spacer()
                Button("Done") { data.advancedPane = nil }
                    .keyboardShortcut(.defaultAction)
            }
            .padding([.horizontal, .bottom], 20)
        }
        .frame(width: 480)
        .closesOnEscape { data.advancedPane = nil }
#else
        NavigationStack {
            Form {
                content
                Section { Button("Restore Defaults", action: onRestore) }
            }
            .navigationTitle("Advanced")
            .inlineNavigationTitle()
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { data.advancedPane = nil }
                }
            }
        }
#endif
    }
}

// MARK: - Custom words

/// `Custom words  Edit…`, which opens the list of words dictation should recognize (100 at most, 64 characters each).
struct SettingsCustomWordsRow: View {
    let words: [String]
    let editable: Bool
    let onAdd: ([String]) -> Void
    let onRemove: (String) -> Void

    @State private var editing = false

    var body: some View {
        if editable {
            LabeledContent("Custom words") {
                HStack(spacing: 10) {
                    if !words.isEmpty { Text("\(words.count)") }
                    Button("Edit…") { editing = true }
                }
            }
            .sheet(isPresented: $editing) {
                SettingsCustomWordsSheet(words: words, onAdd: onAdd, onRemove: onRemove)
            }
        } else {
            SettingsValueRow("Custom words", value: words.isEmpty ? "None" : "\(words.count)")
        }
    }
}

private struct SettingsCustomWordsSheet: View {
    @Environment(\.dismiss) private var dismiss
    let words: [String]
    let onAdd: ([String]) -> Void
    let onRemove: (String) -> Void

    @State private var draft = ""

    var body: some View {
#if os(macOS)
        VStack(spacing: 0) {
            form.formStyle(.grouped)
            HStack {
                Spacer()
                Button("Done") { dismiss() }
                    .keyboardShortcut(.defaultAction)
            }
            .padding([.horizontal, .bottom], 20)
        }
        .frame(width: 420, height: 380)
        .closesOnEscape { dismiss() }
#else
        NavigationStack {
            form
                .navigationTitle("Custom Words")
                .inlineNavigationTitle()
                .toolbar {
                    ToolbarItem(placement: .confirmationAction) {
                        Button("Done") { dismiss() }
                    }
                }
        }
#endif
    }

    private var form: some View {
        Form {
            Section {
                HStack {
                    TextField("Word", text: $draft, prompt: Text("Add a word"))
                        .labelsHidden()
                        .noAutocapitalization()
                        .autocorrectionDisabled()
                        .onSubmit(add)
                    Button("Add", action: add)
                        .disabled(newWords.isEmpty || words.count >= 100)
                }
            } footer: {
                SettingsFootnote("Names and terms dictation should get right. Up to 100.")
            }
            if !words.isEmpty {
                Section {
                    ForEach(words, id: \.self) { word in
                        LabeledContent(word) {
                            Button("Remove", systemImage: "minus.circle") { onRemove(word) }
                                .labelStyle(.iconOnly)
                                .buttonStyle(.borderless)
                                .accessibilityLabel("Remove \(word)")
                        }
                    }
                }
            }
        }
    }

    private var newWords: [String] {
        draft
            .split(whereSeparator: { $0 == "," || $0 == "\n" || $0 == "，" })
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty && $0.count <= 64 }
    }

    private func add() {
        let items = newWords
        guard !items.isEmpty else { return }
        draft = ""
        onAdd(items)
    }
}

// MARK: - Instruction Rules Model & Native Editor Sheet

struct InstructionsListResponse: Decodable, Sendable {
    var list: [InstructionRuleItem]?
}

struct InstructionRuleItem: Decodable, Identifiable, Hashable, Sendable {
    var key: String
    var title: String
    var path: String
    var engines: [String]
    var max: Int?
    var editable: Bool
    var text: String

    var id: String { key }

    private enum CodingKeys: String, CodingKey {
        case key, title, path, engines, max, editable, text
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        key = (try? c.decode(String.self, forKey: .key)) ?? ""
        title = (try? c.decode(String.self, forKey: .title)) ?? key
        path = (try? c.decode(String.self, forKey: .path)) ?? key
        engines = (try? c.decode([String].self, forKey: .engines)) ?? []
        max = try? c.decodeIfPresent(Int.self, forKey: .max)
        editable = (try? c.decode(Bool.self, forKey: .editable)) ?? true
        text = (try? c.decode(String.self, forKey: .text)) ?? ""
    }

    var byteCount: Int { text.utf8.count }

    var sizeSummary: String {
        let kb = Double(byteCount) / 1000.0
        if let max, max > 0 {
            let capKB = Int((Double(max) / 1000.0).rounded())
            return String(format: "%.1f / %d KB", kb, capKB)
        }
        return String(format: "%.1f KB", kb)
    }

    func matchesEngine(_ engine: String) -> Bool {
        let lower = engines.map { $0.lowercased() }
        let isShared = lower.count >= 2 || title == "AGENTS.md" || title == "PRINCIPLES.md"
        switch engine {
        case "antigravity":
            return !isShared && (lower.contains("gemini") || lower.contains("antigravity") || path.contains(".gemini"))
        case "claude":
            return !isShared && (lower.contains("claude") || path.contains("CLAUDE.md"))
        case "codex":
            return !isShared && (lower.contains("codex") || path.contains("CODEX.md"))
        default:
            return isShared
        }
    }
}

/// Native Markdown editor sheet for viewing and updating global or engine instruction files.
struct SettingsInstructionEditorSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    let rule: InstructionRuleItem
    let onSaved: (InstructionRuleItem) -> Void

    @State private var draft: String
    @State private var saving = false
    @State private var errorMessage: String?

    init(rule: InstructionRuleItem, onSaved: @escaping (InstructionRuleItem) -> Void) {
        self.rule = rule
        self.onSaved = onSaved
        self._draft = State(initialValue: rule.text)
    }

    private var byteCount: Int { draft.utf8.count }
    private var exceedsLimit: Bool {
        guard let max = rule.max, max > 0 else { return false }
        return byteCount > max
    }
    private var canSave: Bool {
        rule.editable && !saving && !exceedsLimit && draft != rule.text && !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                if let errorMessage {
                    HStack {
                        Text(errorMessage)
                            .font(.caption)
                            .foregroundStyle(.red)
                        Spacer()
                    }
                    .padding(.horizontal, 16)
                    .padding(.vertical, 8)
                    .background(Color.red.opacity(0.08))
                }
                TextEditor(text: $draft)
                    .font(.system(.footnote, design: .monospaced))
                    .disabled(!rule.editable)
                    .padding(12)
                Divider()
                HStack(spacing: 12) {
                    Text(rule.path)
                        .font(.caption.monospaced())
                        .foregroundStyle(Color.ink2)
                        .lineLimit(1)
                        .truncationMode(.middle)
                    Spacer()
                    if !rule.editable {
                        Text("Read-only")
                            .font(.caption)
                            .foregroundStyle(Color(.tertiaryLabel))
                    }
                    let kb = Double(byteCount) / 1000.0
                    let capText = rule.max.map { " / \(Int((Double($0) / 1000.0).rounded())) KB" } ?? ""
                    Text(String(format: "%.1f KB%@", kb, capText))
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(exceedsLimit ? .red : Color.ink2)
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 10)
            }
            .navigationTitle(rule.title)
            .inlineNavigationTitle()
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Close") { dismiss() }
                }
                if rule.editable {
                    ToolbarItem(placement: .confirmationAction) {
                        Button(saving ? "Saving…" : "Save") { save() }
                            .disabled(!canSave)
                    }
                }
            }
        }
#if os(macOS)
        .frame(minWidth: 560, minHeight: 440)
#endif
        .task {
            if let fresh = try? await model.api.instruction(target: rule.key), fresh.key == rule.key {
                if draft == rule.text { draft = fresh.text }
            }
        }
    }

    private func save() {
        saving = true
        errorMessage = nil
        Task {
            do {
                let updated = try await model.api.saveInstruction(target: rule.key, text: draft)
                onSaved(updated)
                dismiss()
            } catch {
                errorMessage = error.localizedDescription
                saving = false
            }
        }
    }
}
