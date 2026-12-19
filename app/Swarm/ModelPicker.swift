import AgentixCore
import SwiftUI
#if os(macOS)
import AppKit
#else
import UIKit
#endif

// The model picker (the user picked design C, 2026-12-13): one popover with the engine as a segmented
// control, the account it runs on with what is left of its plan, the models, and the effort. Every pick
// applies at once and the popover stays open, so a model and its effort are two taps, not three menus.
// It opens from the chip inside the composer and from + > Model (`modelPicker` from the page).

/// The three engine families, the picker's tabs.
enum EngineKind: String, CaseIterable, Sendable {
    case claude, agy, codex

    var name: String {
        switch self {
        case .claude: "Claude Code"
        case .agy: "Antigravity"
        case .codex: "Codex"
        }
    }

    var short: String {
        switch self {
        case .claude: "Claude"
        case .agy: "Antigravity"
        case .codex: "Codex"
        }
    }

    var symbol: String {
        switch self {
        case .claude: "asterisk"
        case .agy: "sparkle"
        case .codex: "terminal"
        }
    }

    var brand: String {
        switch self {
        case .claude: "brand-claude"
        case .agy: "brand-antigravity"
        case .codex: "brand-openai"
        }
    }

    func modelBrand(_ name: String) -> String {
        guard self == .agy else { return brand }
        if name.hasPrefix("Gemini") { return "brand-gemini" }
        if ["Claude ", "Opus ", "Sonnet ", "Haiku ", "Fable "].contains(where: { name.hasPrefix($0) }) {
            return EngineKind.claude.brand
        }
        return brand
    }

    /// An engine slot (`claude-code-2`, `antigravity`, `codex`) or a new-chat mode (`chat` is Antigravity).
    nonisolated static func of(slot: String) -> EngineKind {
        if slot == "claude" || slot.hasPrefix("claude-") { return .claude }
        if slot == "codex" || slot.hasPrefix("codex-") { return .codex }
        return .agy
    }

    /// A conversation's `source`.
    nonisolated static func of(source: String?) -> EngineKind {
        source == "claude" ? .claude : source == "codex" ? .codex : .agy
    }
}

/// What a plan has left for one model: the week's share, and whether a window ran out and until when.
struct Quota: Equatable, Sendable {
    var week: Double
    var fiveHours: Double?
    var weekReset: Double?
    /// The window that ran out: "5h" or "week".
    var out: String?
    var until: Double?

    var blocked: Bool { out != nil }
}

/// A choice in the picker. `slot` nil is Auto (new chats only): the account with the most left.
struct PickerSelection: Equatable, Sendable {
    var kind: EngineKind
    var slot: String?
    var model: String
}

enum ModelPickerTarget: Equatable, Sendable {
    case home
    case chat(String)
}

/// The chip inside the composer: the model, its effort and the engine, orange when its plan ran out.
struct ModelChip: Equatable, Sendable {
    var title: String
    var effort: String
    var symbol: String
    var warn: Bool

    var json: [String: Any] { ["title": title, "effort": effort, "symbol": symbol, "warn": warn] }
}

/// The engines' accounts with their models (`meta`) and their plans' quota (`/v1/usage`).
struct PickerCatalog: Sendable {
    var slots: [EngineKind: [EngineAccount]] = [:]
    var usage: [UsageAccount] = []

    init(meta: Meta?, usage: Usage?) {
        slots[.claude] = (meta?.resolvedClaudeEngines ?? []).filter { !$0.models.isEmpty }
        slots[.agy] = (meta?.resolvedAgyEngines ?? []).filter { !$0.models.isEmpty }
        slots[.codex] = (meta?.resolvedCodexEngines ?? []).filter { !$0.models.isEmpty }
        if slots[.agy]?.isEmpty != false, let models = meta?.models, !models.isEmpty {
            slots[.agy] = [EngineAccount(id: "antigravity", family: "antigravity", name: "Antigravity", models: models, model: meta?.model)]
        }
        self.usage = usage?.accounts ?? []
    }

    var kinds: [EngineKind] { EngineKind.allCases.filter { !accounts($0).isEmpty } }

    func accounts(_ kind: EngineKind) -> [EngineAccount] { slots[kind] ?? [] }

    func account(_ slot: String) -> EngineAccount? {
        slots.values.lazy.flatMap { $0 }.first { $0.id == slot }
    }

    /// The account's name as the user knows it: the part of its email before the @.
    func handle(_ slot: String) -> String {
        let acct = account(slot)
        if let email = acct?.email ?? usageAccount(slot)?.email, let at = email.firstIndex(of: "@") {
            return String(email[..<at])
        }
        return acct?.name ?? slot
    }

    /// "Max 20x", "Ultra", "ChatGPT Plus".
    func plan(_ slot: String) -> String? {
        guard let plan = usageAccount(slot)?.plan, !plan.isEmpty else { return nil }
        return plan.replacingOccurrences(of: "Google AI ", with: "")
    }

    func usageAccount(_ slot: String) -> UsageAccount? {
        if let hit = usage.first(where: { $0.slot == slot }) { return hit }
        guard let email = account(slot)?.email?.lowercased(), !email.isEmpty else { return nil }
        return usage.first { ($0.email ?? "").lowercased() == email && EngineKind.of(slot: $0.slot ?? slot) == EngineKind.of(slot: slot) }
    }

    /// Antigravity counts Gemini and the Claude and GPT models separately.
    static func pool(_ kind: EngineKind, model: String) -> String? {
        guard kind == .agy else { return nil }
        return model.lowercased().hasPrefix("gemini") ? "Gemini" : "Claude and GPT"
    }

    func quota(slot: String, model: String) -> Quota? {
        guard let acct = usageAccount(slot), acct.error == nil else { return nil }
        let prefix = Self.pool(EngineKind.of(slot: slot), model: model).map { "\($0), " } ?? ""
        let limits = acct.limits.filter { $0.disabled != true }
        let week = limits.first { $0.title == prefix + "Week" }
        let five = limits.first { $0.title == prefix + "5 Hours" }
        guard week != nil || five != nil else { return nil }
        var q = Quota(week: week?.remaining ?? 1, fiveHours: five?.remaining, weekReset: week?.reset)
        if let w = week, w.remaining <= 0 {
            q.out = "week"; q.until = w.reset
        } else if let f = five, f.remaining <= 0 {
            q.out = "5h"; q.until = f.reset
        }
        return q
    }

    /// Auto: the account whose plan has the most left this week among those not out right now.
    /// Auto never lands on a gateway account (Kimi, GLM): those are picked by hand.
    func best(_ kind: EngineKind, model: String) -> String? {
        let all = accounts(kind)
        let plans = all.filter { !$0.isGateway }
        let list = plans.isEmpty ? all : plans
        let open = list.filter { quota(slot: $0.id, model: model)?.blocked != true }
        return open.max { (quota(slot: $0.id, model: model)?.week ?? 1) < (quota(slot: $1.id, model: model)?.week ?? 1) }?.id
            ?? list.first?.id
    }

    func blockedEverywhere(_ kind: EngineKind, model: String) -> Bool {
        let list = accounts(kind)
        return !list.isEmpty && list.allSatisfy { quota(slot: $0.id, model: model)?.blocked == true }
    }

    func resolved(_ sel: PickerSelection) -> String? { sel.slot ?? best(sel.kind, model: sel.model) }

    func chip(_ sel: PickerSelection, models: [ModelInfo]) -> ModelChip {
        let list = models.isEmpty ? (account(resolved(sel) ?? "")?.models ?? []) : models
        let (family, variant) = Self.family(of: sel.model, in: list)
        let warn = resolved(sel).flatMap { quota(slot: $0, model: sel.model)?.blocked } ?? false
        return ModelChip(title: family?.name ?? prettyModel(sel.model),
                         effort: ModelFamily.effortLabel(variant?.effort), symbol: sel.kind.symbol, warn: warn)
    }

    static func family(of id: String, in models: [ModelInfo]) -> (ModelFamily?, ModelFamily.Variant?) {
        for f in ModelFamily.group(models.map { ($0.id, $0.label) }) {
            if let v = f.variants.first(where: { $0.value == id }) { return (f, v) }
        }
        return (nil, nil)
    }
}

/// "11:50" today, "Sun 06:20" otherwise.
func resetTime(_ ts: Double?) -> String {
    guard let ts else { return "" }
    let date = Date(timeIntervalSince1970: ts)
    let f = DateFormatter()
    f.locale = Locale(identifier: "en_US_POSIX")
    f.dateFormat = Calendar.current.isDateInToday(date) ? "HH:mm" : "EEE HH:mm"
    return f.string(from: date)
}

// MARK: - Panel

struct ModelPickerPanel: View {
    @Environment(AppModel.self) private var model
    let target: ModelPickerTarget
    let close: () -> Void

    /// In a chat, another engine waits here for the handoff button; nothing else is held back.
    @State private var draft: PickerSelection?
    @State private var showAccounts = false

    private var catalog: PickerCatalog { model.pickerCatalog }
    private var sessionID: String? { if case .chat(let id) = target { return id } else { return nil } }
    private var applied: PickerSelection? { sessionID.map { model.chatSelection($0) } ?? model.homeSelection }
    private var working: Bool { sessionID.flatMap { model.details[$0]?.state.working } ?? false }

    var body: some View {
        GeometryReader { geometry in
            if let sel = draft ?? applied, !catalog.kinds.isEmpty {
                // The list yields first. With a keyboard in landscape the entire panel can scroll.
                ScrollView {
                    content(sel, height: max(geometry.size.height, ui(sessionID == nil ? 258 : 326)))
                }
                .scrollBounceBehavior(.basedOnSize)
            } else {
                ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .task { await model.refreshPickerUsage() }
    }

    private func content(_ sel: PickerSelection, height: CGFloat) -> some View {
        let kinds = catalog.kinds
        let convKind = sessionID == nil ? nil : applied?.kind
        return VStack(spacing: ui(10)) {
            Segmented(items: kinds.map(\.short), selected: kinds.firstIndex(of: sel.kind),
                      enabled: kinds.map { !(working && convKind != nil && $0 != convKind) }) { pickKind(kinds[$0]) }
                .frame(height: ui(34))
            accountGroup(sel)
            Group {
                if showAccounts {
                    accountList(sel)
                } else {
                    modelGroup(sel)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(Color(.tertiarySystemFill), in: .rect(cornerRadius: Corner.tile))
            .clipShape(.rect(cornerRadius: Corner.tile))
            effort(sel).frame(height: ui(34))
            if sessionID != nil {
                footer(sel).frame(height: ui(58))
            }
        }
        .padding(ui(12))
        .frame(height: height)
        .background(shortcuts(kinds: kinds, sel: sel))
    }

    @ViewBuilder
    private func footer(_ sel: PickerSelection) -> some View {
        if let d = draft {
            VStack(spacing: 4) {
                Button { handoff(d) } label: {
                    HStack {
                        brand(d.kind.brand)
                        Text("Handoff to \(d.kind.name)").font(.ui(size: 17, weight: .semibold))
                    }
                    .frame(maxWidth: .infinity)
                }
                .buttonStyle(.borderedProminent)
                .buttonBorderShape(.capsule)
                Text("Start a new conversation with prior context").font(.ui(size: 13)).foregroundStyle(.secondary)
            }
        } else if let slot = catalog.resolved(sel) {
            Text("\(sel.kind.name)  \(catalog.handle(slot))")
                .font(.ui(size: 13)).foregroundStyle(.secondary).lineLimit(1)
        }
    }

    private func brand(_ name: String) -> some View {
        Image(name).renderingMode(.template).resizable().scaledToFit()
            .frame(width: ui(17), height: ui(17)).accessibilityHidden(true)
    }

    // MARK: Account

    private func accountGroup(_ sel: PickerSelection) -> some View {
        let accounts = catalog.accounts(sel.kind)
        let slot = catalog.resolved(sel) ?? accounts.first?.id ?? ""
        let multi = accounts.count > 1
        let quota = catalog.quota(slot: slot, model: sel.model)
        let blocked = quota?.blocked == true
        let pool = PickerCatalog.pool(sel.kind, model: sel.model)
        let subtitle = [catalog.plan(slot), pool].compactMap { $0 }.joined(separator: "  ")
        return HStack(spacing: 4) {
            Button {
                withAnimation(Motion.quick) { showAccounts.toggle() }
            } label: {
                HStack(spacing: 8) {
                    brand(sel.kind.brand)
                    VStack(alignment: .leading, spacing: 1) {
                        Text((multi && sel.slot == nil ? "Auto  " : "") + catalog.handle(slot))
                            .font(.ui(size: 17, weight: .medium))
                        Text(blocked ? status(quota, plan: nil) : subtitle)
                            .font(.ui(size: 13)).foregroundStyle(blocked ? Color.orange : Color.secondary)
                    }
                    Spacer(minLength: 0)
                    if !blocked { QuotaLabel(quota: quota).fixedSize() }
                    if multi {
                        Image(systemName: "chevron.down").font(.ui(size: 12, weight: .semibold)).foregroundStyle(.tertiary)
                            .rotationEffect(.degrees(showAccounts ? 180 : 0))
                    }
                }
                .lineLimit(1)
                .frame(maxHeight: .infinity)
                .contentShape(.rect)
            }
            .buttonStyle(PickerRowStyle())
            .disabled(!multi)
            .accessibilityIdentifier("picker-account")
            if blocked, draft == nil, let alt = catalog.best(sel.kind, model: sel.model),
               alt != slot, catalog.quota(slot: alt, model: sel.model)?.blocked != true {
                Button("Switch to \(catalog.handle(alt))") { pickAccount(alt) }
                    .buttonStyle(.borderedProminent).buttonBorderShape(.capsule)
                    .controlSize(.small).lineLimit(1)
            }
        }
        .padding(.horizontal, ui(12))
        .frame(height: ui(52))
        .background(blocked ? Color.orange.opacity(0.13) : Color(.tertiarySystemFill), in: .rect(cornerRadius: Corner.tile))
    }

    private func accountList(_ sel: PickerSelection) -> some View {
        ScrollView {
            VStack(spacing: 0) {
                if sessionID == nil {
                    accountRow(title: "Auto", subtitle: catalog.best(sel.kind, model: sel.model).map { catalog.handle($0) } ?? "",
                               quota: nil, checked: sel.slot == nil) { pickAccount(nil) }
                }
                ForEach(catalog.accounts(sel.kind), id: \.id) { a in
                    let q = catalog.quota(slot: a.id, model: sel.model)
                    Divider().padding(.leading, 12)
                    accountRow(title: catalog.handle(a.id), subtitle: status(q, plan: catalog.plan(a.id)), warn: q?.blocked == true,
                               quota: q, checked: sel.slot == a.id) { pickAccount(a.id) }
                }
            }
        }
        .scrollBounceBehavior(.basedOnSize)
    }

    private func status(_ q: Quota?, plan: String?) -> String {
        guard let q else { return plan ?? "" }
        if q.blocked { return "\(q.out == "5h" ? "5h limit reached" : "Weekly limit reached"), resets \(resetTime(q.until))" }
        var parts = [plan, "\(Int((q.week * 100).rounded()))% weekly left"].compactMap { $0 }
        if q.weekReset != nil { parts.append("resets \(resetTime(q.weekReset))") }
        return parts.joined(separator: ", ")
    }

    private func accountRow(title: String, subtitle: String, warn: Bool = false, quota: Quota?, checked: Bool,
                            action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 10) {
                VStack(alignment: .leading, spacing: 1) {
                    Text(title).font(.ui(size: 17))
                    if !subtitle.isEmpty {
                        Text(subtitle).font(.ui(size: 13)).foregroundStyle(warn ? Color.orange : Color.secondary)
                    }
                }
                Spacer(minLength: 4)
                if let quota { Battery(quota: quota) }
                Image(systemName: "checkmark").font(.ui(size: 15, weight: .semibold)).foregroundStyle(.tint)
                    .opacity(checked ? 1 : 0)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 7)
            .frame(minHeight: ui(44))
            .contentShape(.rect)
        }
        .buttonStyle(PickerRowStyle())
    }

    // MARK: Models and effort

    private func models(_ sel: PickerSelection) -> [ModelInfo] {
        if let slot = catalog.resolved(sel), let acct = catalog.account(slot) { return acct.models }
        return catalog.accounts(sel.kind).first?.models ?? []
    }

    @ViewBuilder
    private func modelGroup(_ sel: PickerSelection) -> some View {
        let families = ModelFamily.group(models(sel).map { ($0.id, $0.label) })
        let current = families.first { f in f.variants.contains { $0.value == sel.model } }
        let pool = PickerCatalog.pool(sel.kind, model: sel.model)
        let slot = catalog.resolved(sel)
        ScrollViewReader { proxy in
            ScrollView {
                VStack(spacing: 0) {
                    ForEach(Array(families.enumerated()), id: \.element.name) { i, f in
                        let id = f.variants.last?.value ?? ""
                        let out = catalog.blockedEverywhere(sel.kind, model: id)
                        let q = slot.flatMap { catalog.quota(slot: $0, model: id) }
                        // A time only where it differs from the account row: the other pool, or a model nobody can run.
                        let note = out || (q?.blocked == true && PickerCatalog.pool(sel.kind, model: id) != pool)
                        if i > 0 { Divider().padding(.leading, 12) }
                        Button { pickFamily(f, from: current) } label: {
                            HStack {
                                brand(sel.kind.modelBrand(f.name))
                                Text(f.name).font(.ui(size: 17)).foregroundStyle(out ? Color(.tertiaryLabel) : Color.primary)
                                Spacer(minLength: 4)
                                if note { Text(resetTime(q?.until)).font(.ui(size: 13)).foregroundStyle(.orange) }
                                Image(systemName: "checkmark").font(.ui(size: 15, weight: .semibold)).foregroundStyle(.tint)
                                    .opacity(f == current ? 1 : 0)
                            }
                            .padding(.horizontal, 12)
                            .frame(minHeight: ui(44))
                            .contentShape(.rect)
                        }
                        .buttonStyle(PickerRowStyle())
                        .disabled(out)
                        .id(f.name)
                    }
                }
            }
            .scrollBounceBehavior(.basedOnSize)
            .onChange(of: current?.name, initial: true) { _, name in
                if let name { proxy.scrollTo(name) }
            }
        }
    }

    @ViewBuilder
    private func effort(_ sel: PickerSelection) -> some View {
        let found = PickerCatalog.family(of: sel.model, in: models(sel))
        if let family = found.0, family.variants.count > 1 {
            let items = family.variants.map { ModelFamily.effortLabel($0.effort) }
            let index = family.variants.firstIndex { $0 == found.1 }
            let control = Segmented(items: items, selected: index, fitContent: items.count > 5) { pickModel(family.variants[$0].value) }
            if items.count > 5 {
                ScrollView(.horizontal, showsIndicators: false) { control }
            } else {
                control
            }
        } else {
            Text("No effort levels for this model").font(.ui(size: 13)).foregroundStyle(.secondary)
                .frame(maxWidth: .infinity)
        }
    }

    /// ⌘1 to ⌘3 pick the engine, ↑ ↓ the model, ← → the effort (hardware keyboards, the Mac).
    private func shortcuts(kinds: [EngineKind], sel: PickerSelection) -> some View {
        let families = ModelFamily.group(models(sel).map { ($0.id, $0.label) })
        let fi = families.firstIndex { f in f.variants.contains { $0.value == sel.model } }
        let (family, variant) = PickerCatalog.family(of: sel.model, in: models(sel))
        let vi = family?.variants.firstIndex { $0 == variant }
        return ZStack {
            ForEach(Array(kinds.prefix(9).enumerated()), id: \.offset) { i, k in
                Button("") { pickKind(k) }.keyboardShortcut(KeyEquivalent(Character("\(i + 1)")), modifiers: .command)
            }
            Button("") { if let fi, fi > 0 { pickFamily(families[fi - 1], from: families[fi]) } }.keyboardShortcut(.upArrow, modifiers: [])
            Button("") { if let fi, fi + 1 < families.count { pickFamily(families[fi + 1], from: families[fi]) } }.keyboardShortcut(.downArrow, modifiers: [])
            Button("") { if let family, let vi, vi > 0 { pickModel(family.variants[vi - 1].value) } }.keyboardShortcut(.leftArrow, modifiers: [])
            Button("") { if let family, let vi, vi + 1 < family.variants.count { pickModel(family.variants[vi + 1].value) } }.keyboardShortcut(.rightArrow, modifiers: [])
            Button("") { if let d = draft { handoff(d) } else { close() } }.keyboardShortcut(.return, modifiers: [])
        }
        .opacity(0)
        .accessibilityHidden(true)
    }

    // MARK: Picks

    private func defaultModel(_ kind: EngineKind, slot: String?) -> String {
        let acct = slot.flatMap { catalog.account($0) } ?? catalog.accounts(kind).first
        return acct?.model ?? acct?.models.first?.id ?? ""
    }

    private func pickKind(_ kind: EngineKind) {
        showAccounts = false
        guard let applied else { return }
        if sessionID != nil {
            if kind == applied.kind { draft = nil; return }
            let m = defaultModel(kind, slot: nil)
            draft = PickerSelection(kind: kind, slot: catalog.best(kind, model: m), model: m)
            return
        }
        guard kind != applied.kind else { return }
        let m = defaultModel(kind, slot: nil)
        model.applyHome(PickerSelection(kind: kind, slot: applied.slot == nil ? nil : catalog.best(kind, model: m), model: m))
    }

    private func pickFamily(_ f: ModelFamily, from current: ModelFamily?) {
        let effort = current.flatMap { c in c.variants.first { v in v.value == (draft ?? applied)?.model }?.effort }
        pickModel(f.closest(to: effort).value)
    }

    private func pickModel(_ id: String) {
        if var d = draft {
            d.model = id
            if let slot = d.slot, catalog.quota(slot: slot, model: id)?.blocked == true { d.slot = catalog.best(d.kind, model: id) }
            draft = d
            return
        }
        guard var sel = applied, sel.model != id else { return }
        sel.model = id
        if let sid = sessionID {
            Task { await model.setModel(sid, model: id) }
            return
        }
        // A pinned account that cannot run this model (its pool is out) gives way to one that can.
        if let slot = sel.slot, catalog.quota(slot: slot, model: id)?.blocked == true, !catalog.blockedEverywhere(sel.kind, model: id) {
            sel.slot = catalog.best(sel.kind, model: id)
        }
        model.applyHome(sel)
    }

    private func pickAccount(_ slot: String?) {
        withAnimation(Motion.standard) { showAccounts = false }
        if var d = draft { d.slot = slot; d.model = modelOn(slot, d.model); draft = d; return }
        guard var sel = applied else { return }
        if let sid = sessionID {
            guard let slot, slot != sel.slot else { return }
            Task { await model.switchEngine(sid, slot: slot, model: modelOn(slot, sel.model)) }
            return
        }
        sel.slot = slot
        sel.model = modelOn(slot, sel.model)
        model.applyHome(sel)
    }

    /// The model to keep on an account: the same one when it offers it, else its default (Kimi and GLM offer one model).
    private func modelOn(_ slot: String?, _ id: String) -> String {
        guard let slot, let acct = catalog.account(slot), !acct.models.isEmpty,
              !acct.models.contains(where: { $0.id == id }) else { return id }
        return acct.model ?? acct.models[0].id
    }

    private func handoff(_ d: PickerSelection) {
        guard let sid = sessionID, let slot = d.slot ?? catalog.best(d.kind, model: d.model) else { return }
        close()
        Task { await model.switchEngine(sid, slot: slot, model: d.model) }
    }
}

/// A row that dims while pressed, like a list row.
private struct PickerRowStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .foregroundStyle(.primary)
            .background(configuration.isPressed ? Color(.systemFill) : Color.clear)
    }
}

/// The plan's share left as a battery, with the figure or, when out, the time it comes back.
private struct QuotaLabel: View {
    let quota: Quota?

    var body: some View {
        if let quota {
            HStack(spacing: 5) {
                Battery(quota: quota)
                Text(quota.blocked ? resetTime(quota.until) : "\(Int((quota.week * 100).rounded()))%")
                    .font(.ui(size: 13).monospacedDigit())
                    .foregroundStyle(quota.blocked ? Color.orange : Color.primary)
            }
        }
    }
}

private struct Battery: View {
    let quota: Quota

    var body: some View {
        let share = quota.blocked ? 0 : max(0, min(1, quota.week))
        let fill: Color = quota.blocked ? .red : share < 0.2 ? .orange : .primary
        HStack(spacing: 1) {
            RoundedRectangle(cornerRadius: Corner.mark)
                .strokeBorder(quota.blocked ? Color.red : Color(.tertiaryLabel), lineWidth: 1)
                .frame(width: ui(23), height: ui(12))
                .overlay(alignment: .leading) {
                    RoundedRectangle(cornerRadius: 2)
                        .fill(fill)
                        .frame(width: max(share > 0 ? 2 : 0, ui(19) * share), height: ui(8))
                        .padding(.leading, ui(2))
                }
            RoundedRectangle(cornerRadius: 1).fill(Color(.tertiaryLabel)).frame(width: 1.5, height: ui(4))
        }
        .accessibilityLabel(quota.blocked ? "Out" : "\(Int((quota.week * 100).rounded()))% left")
    }
}

#if os(macOS)
/// The system segmented control, which can turn single segments off (another engine while a turn runs).
struct Segmented: NSViewRepresentable {
    var items: [String]
    var selected: Int?
    var enabled: [Bool] = []
    /// Each segment as wide as its title (seven efforts stay readable instead of squeezing).
    var fitContent = false
    var onPick: @MainActor (Int) -> Void

    func makeCoordinator() -> Coordinator { Coordinator(onPick: onPick) }

    func makeNSView(context: Context) -> NSSegmentedControl {
        let control = NSSegmentedControl()
        control.trackingMode = .selectOne
        control.target = context.coordinator
        control.action = #selector(Coordinator.changed(_:))
        control.setContentHuggingPriority(.required, for: .vertical)
        return control
    }

    func updateNSView(_ control: NSSegmentedControl, context: Context) {
        context.coordinator.onPick = onPick
        let titles = (0..<control.segmentCount).map { control.label(forSegment: $0) ?? "" }
        if titles != items {
            control.segmentCount = items.count
            for (i, title) in items.enumerated() { control.setLabel(title, forSegment: i) }
        }
        for i in items.indices { control.setEnabled(i < enabled.count ? enabled[i] : true, forSegment: i) }
        control.segmentDistribution = fitContent ? .fit : .fillEqually
        control.selectedSegment = selected ?? -1
    }

    func sizeThatFits(_ proposal: ProposedViewSize, nsView: NSSegmentedControl, context: Context) -> CGSize? {
        let natural = nsView.intrinsicContentSize
        if fitContent { return natural }
        return CGSize(width: proposal.width ?? natural.width, height: natural.height)
    }

    @MainActor
    final class Coordinator: NSObject {
        var onPick: @MainActor (Int) -> Void
        init(onPick: @escaping @MainActor (Int) -> Void) { self.onPick = onPick }
        @objc func changed(_ control: NSSegmentedControl) {
            guard control.selectedSegment >= 0 else { return }
            onPick(control.selectedSegment)
        }
    }
}

// MARK: - Presenting

/// Shows the panel as a popover at a rect of the page (the chip, or +).
@MainActor
enum ModelPickerPresenter {
    private static weak var shown: NSPopover?

    static func present(from view: NSView, rect: CGRect, model: AppModel, target: ModelPickerTarget) {
        shown?.close()
        let popover = NSPopover()
        popover.behavior = .transient
        let width = min(rect.width, ui(400))
        let preferred = ui(target == .home ? 398 : 466)
        let room = (view.window?.contentLayoutRect.height ?? 800) - 80
        let panel = ModelPickerPanel(target: target) { [weak popover] in popover?.close() }.environment(model)
        let host = NSHostingController(rootView: panel)
        host.sizingOptions = []
        popover.contentViewController = host
        popover.contentSize = CGSize(width: width, height: min(preferred, max(room, ui(200))))
        // The rect is in the page's coordinates (top left origin).
        var anchor = CGRect(x: rect.minX, y: rect.minY - 8, width: width, height: rect.height + 16)
        if !view.isFlipped { anchor.origin.y = view.bounds.height - anchor.maxY }
        popover.show(relativeTo: anchor, of: view, preferredEdge: view.isFlipped ? .minY : .maxY)
        shown = popover
    }
}
#else
/// The system segmented control, which can turn single segments off (another engine while a turn runs).
struct Segmented: UIViewRepresentable {
    var items: [String]
    var selected: Int?
    var enabled: [Bool] = []
    /// Each segment as wide as its title (seven efforts scroll instead of squeezing).
    var fitContent = false
    var onPick: @MainActor (Int) -> Void

    func makeCoordinator() -> Coordinator { Coordinator(onPick: onPick) }

    func makeUIView(context: Context) -> UISegmentedControl {
        let control = UISegmentedControl()
        control.addTarget(context.coordinator, action: #selector(Coordinator.changed(_:)), for: .valueChanged)
        control.setContentHuggingPriority(.required, for: .vertical)
        return control
    }

    func updateUIView(_ control: UISegmentedControl, context: Context) {
        context.coordinator.onPick = onPick
        let titles = (0..<control.numberOfSegments).map { control.titleForSegment(at: $0) ?? "" }
        if titles != items {
            control.removeAllSegments()
            for (i, title) in items.enumerated() { control.insertSegment(withTitle: title, at: i, animated: false) }
        }
        for i in items.indices { control.setEnabled(i < enabled.count ? enabled[i] : true, forSegmentAt: i) }
        control.apportionsSegmentWidthsByContent = fitContent
        control.selectedSegmentIndex = selected ?? UISegmentedControl.noSegment
    }

    func sizeThatFits(_ proposal: ProposedViewSize, uiView: UISegmentedControl, context: Context) -> CGSize? {
        let natural = uiView.intrinsicContentSize
        if fitContent { return natural }
        return CGSize(width: proposal.width ?? natural.width, height: natural.height)
    }

    @MainActor
    final class Coordinator: NSObject {
        var onPick: @MainActor (Int) -> Void
        init(onPick: @escaping @MainActor (Int) -> Void) { self.onPick = onPick }
        @objc func changed(_ control: UISegmentedControl) {
            guard control.selectedSegmentIndex >= 0 else { return }
            onPick(control.selectedSegmentIndex)
        }
    }
}

// MARK: - Presenting

/// Shows the panel as a popover at a rect of the page (the chip, or +), on every device: on the iPhone too
/// it stays a popover over the chat instead of turning into a sheet.
@MainActor
enum ModelPickerPresenter {
    @MainActor
    private final class Delegate: NSObject, UIPopoverPresentationControllerDelegate {
        func adaptivePresentationStyle(for controller: UIPresentationController,
                                       traitCollection: UITraitCollection) -> UIModalPresentationStyle { .none }
    }

    private static let delegate = Delegate()

    @MainActor
    private final class Weak {
        weak var controller: UIViewController?
    }

    static func present(from view: UIView, rect: CGRect, model: AppModel, target: ModelPickerTarget) {
        guard var top = view.window?.rootViewController else { return }
        while let next = top.presentedViewController { top = next }
        let box = Weak()
        // Anchor above the entire composer. UIKit owns the glass and the presentation animation.
        let window = view.window
        let anchor = view.convert(rect, to: window)
        let inset = window?.safeAreaInsets ?? .zero
        let height = window?.bounds.height ?? .infinity
        let room = max(anchor.minY - inset.top, height - inset.bottom - anchor.maxY) - 40
        let phone = Idiom.isPhone
        let width = phone ? rect.width : min(rect.width, ui(400))
        let preferred = ui(target == .home ? 398 : 466)
        let panel = ModelPickerPanel(target: target) { box.controller?.dismiss(animated: true) }.environment(model)
        let host = UIHostingController(rootView: panel)
        host.preferredContentSize = CGSize(width: width, height: min(preferred, max(room, ui(200))))
        host.modalPresentationStyle = .popover
        host.view.backgroundColor = .clear
        if let pop = host.popoverPresentationController {
            pop.sourceView = view
            pop.sourceRect = CGRect(x: rect.minX, y: rect.minY - 8, width: width, height: rect.height + 16)
            pop.permittedArrowDirections = [.down, .up]
            pop.delegate = delegate
        }
        box.controller = host
        top.present(host, animated: true)
    }
}
#endif
