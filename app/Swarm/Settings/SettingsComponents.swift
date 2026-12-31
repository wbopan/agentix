import AgentixCore
import SwiftUI

// MARK: - Option A Visual Primitives (Classic Apple System Settings)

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
        case .green: .green
        }
    }
}

/// Classic Apple Settings colored rounded icon square (`Corner.icon(size)` with white SF Symbol).
struct SettingsIconSquare: View {
    let symbol: String
    let tint: Color
    var size: CGFloat = isMac ? 20 : 28

    var body: some View {
        ZStack {
            RoundedRectangle(cornerRadius: Corner.icon(size), style: .continuous)
                .fill(tint.gradient)
            Image(systemName: symbol)
                .font(.system(size: size * 0.56, weight: .semibold))
                .foregroundStyle(.white)
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }
}

/// Scope pill displayed beside the pane title on macOS (brand-tinted for engines, neutral otherwise).
struct SettingsScopePill: View {
    let text: String
    var tint: Color? = nil

    var body: some View {
        Text(text)
            .font(.caption.weight(tint != nil ? .semibold : .medium))
            .foregroundStyle(tint ?? Color.ink2)
            .padding(.horizontal, 8)
            .padding(.vertical, 3)
            .background(
                (tint?.opacity(0.13) ?? Color(.tertiarySystemFill)),
                in: Capsule()
            )
            .lineLimit(1)
    }
}

/// Subtle accent indicator dot marking a setting modified from its default value.
struct SettingsModifiedDot: View {
    var body: some View {
        Circle()
            .fill(Color.accentColor)
            .frame(width: 6, height: 6)
            .accessibilityLabel("Modified from default")
    }
}

/// Grouped section container: white card on light gray canvas on macOS, native grouped Section on iOS.
struct SettingsCardSection<Content: View>: View {
    var title: String?
    var scope: String?
    var footer: String?
    @ViewBuilder var content: Content

    init(
        title: String? = nil,
        scope: String? = nil,
        footer: String? = nil,
        @ViewBuilder content: () -> Content
    ) {
        self.title = title
        self.scope = scope
        self.footer = footer
        self.content = content()
    }

    var body: some View {
        if isMac {
            VStack(alignment: .leading, spacing: 6) {
                if title != nil || scope != nil {
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        if let title, !title.isEmpty {
                            Text(title)
                                .font(.footnote.weight(.semibold))
                                .foregroundStyle(.primary)
                        }
                        Spacer(minLength: 8)
                        if let scope, !scope.isEmpty {
                            Text(scope)
                                .font(.caption)
                                .foregroundStyle(Color(.tertiaryLabel))
                        }
                    }
                    .padding(.horizontal, 4)
                }

                VStack(spacing: 0) {
                    content
                }
                .background(Color.paper, in: .rect(cornerRadius: Corner.tile))
                .overlay(
                    RoundedRectangle(cornerRadius: Corner.tile, style: .continuous)
                        .strokeBorder(Color.cardHairline, lineWidth: 0.5)
                )

                if let footer, !footer.isEmpty {
                    Text(footer)
                        .font(.caption)
                        .foregroundStyle(Color(.tertiaryLabel))
                        .padding(.horizontal, 4)
                        .padding(.top, 1)
                }
            }
        } else {
            Section {
                content
            } header: {
                if let title, !title.isEmpty {
                    HStack {
                        Text(title)
                        Spacer()
                        if let scope, !scope.isEmpty {
                            Text(scope)
                                .font(.caption2)
                                .foregroundStyle(.secondary)
                                .textCase(nil)
                        }
                    }
                }
            } footer: {
                if let footer, !footer.isEmpty {
                    Text(footer)
                }
            }
        }
    }
}

/// Hairline separator between rows inside a macOS settings card (no-op on iOS `Form`).
struct SettingsRowDivider: View {
    var leadingInset: CGFloat = 14

    var body: some View {
        if isMac {
            Rectangle()
                .fill(Color.cardHairline)
                .frame(height: 0.5)
                .padding(.leading, leadingInset)
        }
    }
}

/// Standard editable row with optional subtitle, non-default blue dot, inline Reset action, and native control.
struct SettingsControlRow<Control: View>: View {
    let title: String
    var subtitle: String? = nil
    var isModified: Bool = false
    var onReset: (() -> Void)? = nil
    @ViewBuilder var control: Control

    init(
        _ title: String,
        subtitle: String? = nil,
        isModified: Bool = false,
        onReset: (() -> Void)? = nil,
        @ViewBuilder control: () -> Control
    ) {
        self.title = title
        self.subtitle = subtitle
        self.isModified = isModified
        self.onReset = onReset
        self.control = control()
    }

    var body: some View {
        if isMac {
            HStack(alignment: .center, spacing: 14) {
                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 6) {
                        Text(title)
                            .font(.subheadline)
                            .foregroundStyle(.primary)
                        if isModified {
                            SettingsModifiedDot()
                        }
                    }
                    if let subtitle, !subtitle.isEmpty {
                        Text(subtitle)
                            .font(.caption)
                            .foregroundStyle(Color.ink2)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                Spacer(minLength: 12)
                if isModified, let onReset {
                    Button("Reset", action: onReset)
                        .buttonStyle(.plain)
                        .font(.caption.weight(.medium))
                        .foregroundStyle(Color.accentColor)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 3)
                        .contentShape(.rect)
                }
                control.labelsHidden()
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 9)
            .frame(minHeight: 38)
        } else {
            HStack(alignment: .center, spacing: 10) {
                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 6) {
                        Text(title)
                            .foregroundStyle(.primary)
                        if isModified {
                            SettingsModifiedDot()
                        }
                    }
                    if let subtitle, !subtitle.isEmpty {
                        Text(subtitle)
                            .font(.caption)
                            .foregroundStyle(Color.ink2)
                    }
                    if isModified, let onReset {
                        Button("Reset", action: onReset)
                            .buttonStyle(.plain)
                            .font(.caption.weight(.medium))
                            .foregroundStyle(Color.accentColor)
                            .padding(.top, 1)
                    }
                }
                Spacer(minLength: 8)
                control
                    .labelsHidden()
                    .layoutPriority(1)
            }
        }
    }
}

/// Toggle row styled natively for both macOS Option A cards and iOS grouped `Form`.
struct SettingsToggleRow: View {
    let title: String
    var subtitle: String? = nil
    @Binding var isOn: Bool
    var defaultValue: Bool? = nil

    init(
        _ title: String,
        subtitle: String? = nil,
        isOn: Binding<Bool>,
        defaultValue: Bool? = nil
    ) {
        self.title = title
        self.subtitle = subtitle
        self._isOn = isOn
        self.defaultValue = defaultValue
    }

    private var isModified: Bool {
        guard let defaultValue else { return false }
        return isOn != defaultValue
    }

    var body: some View {
        SettingsControlRow(
            title,
            subtitle: subtitle,
            isModified: isModified,
            onReset: defaultValue.map { def in { isOn = def } }
        ) {
            Toggle(title, isOn: $isOn)
                .toggleStyle(.switch)
                .controlSize(isMac ? .small : .regular)
        }
    }
}

/// Honest read-only display row for server-side policies awaiting backend `configs("policies")` wiring
/// or older Hubs without `/v1/configs/policies`.
struct SettingsPolicyDisplayRow: View {
    let title: String
    var subtitle: String? = nil
    let value: String
    var statusLabel: String = "Server default"
    var isModified: Bool = false

    var body: some View {
        if isMac {
            HStack(alignment: .center, spacing: 14) {
                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 6) {
                        Text(title)
                            .font(.subheadline)
                            .foregroundStyle(.primary)
                        if isModified {
                            SettingsModifiedDot()
                        }
                    }
                    if let subtitle, !subtitle.isEmpty {
                        Text(subtitle)
                            .font(.caption)
                            .foregroundStyle(Color.ink2)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                Spacer(minLength: 12)
                Text(statusLabel)
                    .font(.caption2.weight(.medium))
                    .foregroundStyle(Color(.tertiaryLabel))
                Text(value)
                    .font(.caption.monospaced())
                    .foregroundStyle(isModified ? Color.accentColor : Color.ink2)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3)
                    .background(
                        isModified ? Color.accentSoft : Color(.tertiarySystemFill),
                        in: .rect(cornerRadius: Corner.mark)
                    )
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 9)
            .frame(minHeight: 38)
        } else {
            HStack(alignment: .center, spacing: 10) {
                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 6) {
                        Text(title)
                            .foregroundStyle(.primary)
                        if isModified {
                            SettingsModifiedDot()
                        }
                    }
                    if let subtitle, !subtitle.isEmpty {
                        Text(subtitle)
                            .font(.caption)
                            .foregroundStyle(Color.ink2)
                    }
                }
                Spacer(minLength: 8)
                VStack(alignment: .trailing, spacing: 2) {
                    Text(value)
                        .font(.subheadline.monospacedDigit())
                        .foregroundStyle(isModified ? Color.accentColor : Color.ink2)
                    Text(statusLabel)
                        .font(.caption2)
                        .foregroundStyle(Color(.tertiaryLabel))
                }
            }
        }
    }
}

/// Interactive boolean policy row backed by `PUT /v1/configs/policies`; falls back to read-only on older Hubs.
struct SettingsPolicyToggleRow: View {
    let title: String
    var subtitle: String? = nil
    let value: Bool
    let isModified: Bool
    let editable: Bool
    var disabled: Bool = false
    let onChange: (Bool) -> Void
    let onReset: () -> Void

    var body: some View {
        if editable {
            SettingsControlRow(
                title,
                subtitle: subtitle,
                isModified: isModified,
                onReset: onReset
            ) {
                Toggle(title, isOn: Binding(get: { value }, set: onChange))
                    .toggleStyle(.switch)
                    .controlSize(isMac ? .small : .regular)
                    .disabled(disabled)
            }
        } else {
            SettingsPolicyDisplayRow(
                title: title,
                subtitle: subtitle,
                value: value ? "Enabled" : "Off",
                statusLabel: "Server default",
                isModified: isModified
            )
        }
    }
}

/// Interactive choice policy row backed by `PUT /v1/configs/policies`; falls back to read-only on older Hubs.
struct SettingsPolicyChoiceRow<Value: Hashable>: View {
    let title: String
    var subtitle: String? = nil
    let value: Value
    let displayValue: String
    let options: [(Value, String)]
    let isModified: Bool
    let editable: Bool
    var disabled: Bool = false
    var pickerWidth: CGFloat = 170
    let onChange: (Value) -> Void
    let onReset: () -> Void

    var body: some View {
        if editable {
            SettingsControlRow(
                title,
                subtitle: subtitle,
                isModified: isModified,
                onReset: onReset
            ) {
                Picker(title, selection: Binding(get: { value }, set: onChange)) {
                    ForEach(Array(options.enumerated()), id: \.offset) { _, option in
                        Text(option.1).tag(option.0)
                    }
                }
                .disabled(disabled)
                .frame(maxWidth: isMac ? pickerWidth : nil)
                .fixedSize(horizontal: !isMac, vertical: false)
            }
        } else {
            SettingsPolicyDisplayRow(
                title: title,
                subtitle: subtitle,
                value: displayValue,
                statusLabel: "Server default",
                isModified: isModified
            )
        }
    }
}

/// Integer preset picker row that preserves any custom out-of-preset value set via MCP or API.
struct SettingsPolicyIntRow: View {
    let title: String
    var subtitle: String? = nil
    let value: Int
    let presets: [Int]
    let format: (Int) -> String
    let isModified: Bool
    let editable: Bool
    var disabled: Bool = false
    var pickerWidth: CGFloat = 150
    let onChange: (Int) -> Void
    let onReset: () -> Void

    private var resolvedOptions: [(Int, String)] {
        let sorted = presets.contains(value) ? presets : (presets + [value]).sorted()
        return sorted.map { ($0, format($0)) }
    }

    var body: some View {
        SettingsPolicyChoiceRow(
            title: title,
            subtitle: subtitle,
            value: value,
            displayValue: format(value),
            options: resolvedOptions,
            isModified: isModified,
            editable: editable,
            disabled: disabled,
            pickerWidth: pickerWidth,
            onChange: onChange,
            onReset: onReset
        )
    }
}

/// Interactive custom ASR hotwords editor (max 100 entries, <= 64 chars each); read-only on older Hubs.
struct SettingsAsrHotwordsRow: View {
    let words: [String]
    let editable: Bool
    let onAdd: ([String]) -> Void
    let onRemove: (String) -> Void
    let onReset: () -> Void

    @State private var draft = ""

    private var isModified: Bool { !words.isEmpty }

    var body: some View {
        if !editable {
            SettingsPolicyDisplayRow(
                title: "Custom ASR Hotwords",
                subtitle: "Merged with dynamic conversation vocabulary mining (up to 100 words)",
                value: words.isEmpty ? "Auto (100 max)" : "\(words.count) custom",
                statusLabel: "Server default",
                isModified: isModified
            )
        } else {
            VStack(alignment: .leading, spacing: 8) {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    VStack(alignment: .leading, spacing: 2) {
                        HStack(spacing: 6) {
                            Text("Custom ASR Hotwords")
                                .font(isMac ? .subheadline : .body)
                                .foregroundStyle(.primary)
                            if isModified { SettingsModifiedDot() }
                        }
                        Text("Prioritized ahead of dynamic conversation terms (up to 100 words)")
                            .font(.caption)
                            .foregroundStyle(Color.ink2)
                    }
                    Spacer(minLength: 8)
                    if isModified {
                        Button("Reset", action: onReset)
                            .buttonStyle(.plain)
                            .font(.caption.weight(.medium))
                            .foregroundStyle(Color.accentColor)
                    }
                }

                if !words.isEmpty {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 6) {
                            ForEach(words, id: \.self) { word in
                                HStack(spacing: 4) {
                                    Text(word)
                                        .font(.caption)
                                        .foregroundStyle(.primary)
                                    Button {
                                        onRemove(word)
                                    } label: {
                                        Image(systemName: "xmark.circle.fill")
                                            .font(.caption2)
                                            .foregroundStyle(Color(.tertiaryLabel))
                                    }
                                    .buttonStyle(.plain)
                                    .accessibilityLabel("Remove \(word)")
                                }
                                .padding(.horizontal, 8)
                                .padding(.vertical, 4)
                                .background(Color(.tertiarySystemFill), in: Capsule())
                            }
                        }
                    }
                }

                HStack(spacing: 8) {
                    TextField("Add hotword (e.g. Agentix)", text: $draft)
                        .noAutocapitalization()
                        .autocorrectionDisabled()
                        .font(isMac ? .caption : .subheadline)
                        .padding(.horizontal, 8)
                        .padding(.vertical, isMac ? 5 : 7)
                        .background(Color(.tertiarySystemFill), in: .rect(cornerRadius: Corner.row))
                        .onSubmit(addWord)
                    Button("Add", action: addWord)
                        .buttonStyle(.bordered)
                        .controlSize(isMac ? .small : .regular)
                        .disabled(trimmedDraft.isEmpty || words.count >= 100)
                }
            }
            .padding(.horizontal, isMac ? 14 : 0)
            .padding(.vertical, isMac ? 10 : 4)
        }
    }

    private var trimmedDraft: String {
        draft.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private func addWord() {
        let items = draft
            .split(whereSeparator: { $0 == "," || $0 == "\n" || $0 == "，" })
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty && $0.count <= 64 }
        guard !items.isEmpty else { return }
        draft = ""
        onAdd(items)
    }
}

/// Interactive link row (e.g. opening an instruction file editor or jumping to another pane).
struct SettingsActionRow: View {
    let title: String
    var subtitle: String? = nil
    var badge: String? = nil
    var badgeTint: Color? = nil
    var isMonospacedBadge: Bool = false
    var action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(alignment: .center, spacing: 12) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(title)
                        .font(isMac ? .subheadline : .body)
                        .foregroundStyle(.primary)
                    if let subtitle, !subtitle.isEmpty {
                        Text(subtitle)
                            .font(.caption)
                            .foregroundStyle(Color.ink2)
                            .lineLimit(2)
                    }
                }
                Spacer(minLength: 8)
                if let badge, !badge.isEmpty {
                    Text(badge)
                        .font(isMonospacedBadge ? .caption.monospaced() : .caption.weight(.medium))
                        .foregroundStyle(badgeTint ?? Color.ink2)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 3)
                        .background(
                            (badgeTint?.opacity(0.14) ?? Color(.tertiarySystemFill)),
                            in: .rect(cornerRadius: Corner.mark)
                        )
                }
                Image(systemName: "chevron.right")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(Color(.tertiaryLabel))
            }
            .padding(.horizontal, isMac ? 14 : 0)
            .padding(.vertical, isMac ? 9 : 2)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
    }
}

/// Lightweight status model for a row inside the bottom `Built-in Guards & Mechanisms` disclosure.
struct SettingsGuardItem: Identifiable, Hashable {
    enum Tone: Hashable { case active, warning, muted }
    let id: String
    let name: String
    let value: String
    var detail: String? = nil
    var tone: Tone = .active
}

/// Option A bottom collapsible `Built-in Guards & Mechanisms` card (collapsed by default).
struct SettingsGuardsDisclosure: View {
    let title: String
    let items: [SettingsGuardItem]
    @State private var expanded = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    init(title: String = "Built-in Guards & Mechanisms", items: [SettingsGuardItem]) {
        self.title = title
        self.items = items
    }

    var body: some View {
        if isMac {
            VStack(spacing: 0) {
                Button {
                    withAnimation(reduceMotion ? nil : Motion.fold) { expanded.toggle() }
                } label: {
                    HStack(spacing: 8) {
                        Text(title)
                            .font(.footnote.weight(.semibold))
                            .foregroundStyle(.primary)
                        Text("\(items.count)")
                            .font(.caption2.weight(.medium).monospacedDigit())
                            .foregroundStyle(Color.ink2)
                            .padding(.horizontal, 7)
                            .padding(.vertical, 2)
                            .background(Color(.tertiarySystemFill), in: Capsule())
                        Spacer()
                        Image(systemName: "chevron.right")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(Color(.tertiaryLabel))
                            .rotationEffect(.degrees(expanded ? 90 : 0))
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 10)
                    .contentShape(.rect)
                }
                .buttonStyle(.plain)

                FoldReveal(isExpanded: expanded) {
                    VStack(spacing: 0) {
                        Rectangle().fill(Color.cardHairline).frame(height: 0.5)
                        ForEach(Array(items.enumerated()), id: \.element.id) { idx, item in
                            if idx > 0 {
                                SettingsRowDivider(leadingInset: 26)
                            }
                            HStack(alignment: .firstTextBaseline, spacing: 8) {
                                Circle()
                                    .fill(dotColor(item.tone))
                                    .frame(width: 6, height: 6)
                                VStack(alignment: .leading, spacing: 1) {
                                    Text(item.name)
                                        .font(.caption)
                                        .foregroundStyle(.primary)
                                    if let detail = item.detail, !detail.isEmpty {
                                        Text(detail)
                                            .font(.caption2)
                                            .foregroundStyle(Color.ink2)
                                    }
                                }
                                Spacer(minLength: 10)
                                Text(item.value)
                                    .font(.caption2.monospaced())
                                    .foregroundStyle(Color.ink2)
                            }
                            .padding(.horizontal, 14)
                            .padding(.vertical, 7)
                        }
                    }
                }
            }
            .background(Color.paper, in: .rect(cornerRadius: Corner.tile))
            .overlay(
                RoundedRectangle(cornerRadius: Corner.tile, style: .continuous)
                    .strokeBorder(Color.cardHairline, lineWidth: 0.5)
            )
        } else {
            Section(title) {
                DisclosureGroup(isExpanded: $expanded) {
                    ForEach(items) { item in
                        HStack(alignment: .firstTextBaseline, spacing: 8) {
                            Circle()
                                .fill(dotColor(item.tone))
                                .frame(width: 6, height: 6)
                            VStack(alignment: .leading, spacing: 1) {
                                Text(item.name)
                                    .font(.subheadline)
                                    .foregroundStyle(.primary)
                                if let detail = item.detail, !detail.isEmpty {
                                    Text(detail)
                                        .font(.caption)
                                        .foregroundStyle(Color.ink2)
                                }
                            }
                            Spacer(minLength: 8)
                            Text(item.value)
                                .font(.caption.monospaced())
                                .foregroundStyle(Color.ink2)
                        }
                    }
                } label: {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("View \(items.count) Built-in Guards")
                            .foregroundStyle(.primary)
                        Text(items.prefix(3).map { "\($0.name) (\($0.value))" }.joined(separator: ", "))
                            .font(.caption)
                            .foregroundStyle(Color.ink2)
                            .lineLimit(1)
                    }
                }
            }
        }
    }

    private func dotColor(_ tone: SettingsGuardItem.Tone) -> Color {
        switch tone {
        case .active: .green
        case .warning: .orange
        case .muted: Color(.tertiaryLabel)
        }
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
