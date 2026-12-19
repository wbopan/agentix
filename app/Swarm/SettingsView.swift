import AgentixCore
import SwiftUI
import UIKit

// Settings: on the Mac a window of its own (Swarm > Settings…, ⌘,) with a preferences toolbar
// of panes and "Label: control" rows; on iPhone and iPad a grouped form in a sheet, one page
// per pane. Both draw the same panes from the same rows (`SettingsSection`, `SettingsRow`).

enum SettingsPane: String, CaseIterable, Identifiable {
    case general, display, connection, about

    var id: String { rawValue }

    var title: String {
        switch self {
        case .general: "General"
        case .display: "Display"
        case .connection: "Connection"
        case .about: "About"
        }
    }

    var symbol: String {
        switch self {
        case .general: "gearshape"
        case .display: "textformat.size"
        case .connection: "network"
        case .about: "info.circle"
        }
    }

    /// The tile color of the pane's icon in the iPhone list.
    var tint: Color {
        switch self {
        case .general: .gray
        case .display: .blue
        case .connection: .orange
        case .about: .gray
        }
    }
}

/// The app's own preferences, kept in UserDefaults (the web views follow them through `ChatWebHost`).
enum Prefs {
    static let appearance = "appearance"
    static let textScale = "textScale"
    static let hideThinking = "hideThinking"
    static let showEvents = "showEvents"
    static let hideRevive = "hideRevive"
    static let showAgentMessages = "showAgentMessages"
    static let voiceInputDeviceUID = "voiceInputDeviceUID"
    static let sendAudioAttachment = "sendAudioAttachment"
    /// Kept on the runner and shared by every device (AppModel.syncSharedPrefs), where agents can change them too
    /// (the board's `settings` tool). The microphone stays on each device.
    static let shared = [appearance, textScale, hideThinking, showEvents, hideRevive, showAgentMessages,
                         sendAudioAttachment]

    /// A shared setting as this device holds it; nil when it was never set here.
    static func value(_ key: String, in defaults: UserDefaults = .standard) -> PrefValue? {
        guard defaults.object(forKey: key) != nil else { return nil }
        switch key {
        case appearance: return defaults.string(forKey: key).map(PrefValue.string)
        case textScale: return .number(defaults.double(forKey: key))
        default: return .bool(defaults.bool(forKey: key))
        }
    }

    /// The text sizes the slider stops at, as a scale of the platform's own body size.
    static let textScales: [Double] = [0.85, 0.92, 1, 1.08, 1.16, 1.25, 1.35]

    static func colorScheme(_ value: String) -> ColorScheme? {
        switch value {
        case "light": .light
        case "dark": .dark
        default: nil
        }
    }

    static func userInterfaceStyle(_ value: String) -> UIUserInterfaceStyle {
        switch value {
        case "light": .light
        case "dark": .dark
        default: .unspecified
        }
    }
}

/// What the panes read from the runner: agy's settings. The quota lives on Runtime > Usage.
@MainActor
final class SettingsData {
    let config = SharedFetch<AgyConfig>()

    /// What is still missing (first open, or after a failure); joins requests already in flight.
    func loadOnce(_ model: AppModel) async {
        await load(model, refresh: false)
    }

    /// Pull to refresh: fetches them again.
    func load(_ model: AppModel, refresh: Bool = true) async {
        await loadConfig(model, refresh: refresh)?.value
    }

    private func loadConfig(_ model: AppModel, refresh: Bool) -> Task<Void, Never>? {
        config.load(refresh: refresh) {
            let config = try await model.api.config()
            if let q = config.settings.first(where: { $0.key == "queuedMessages" })?.choice {
                model.meta?.steering = (q != "queue")
            }
            return config
        }
    }

    func save(_ model: AppModel, _ key: String, _ value: Any) {
        // Show the change at once; the server's answer is the truth.
        if let i = config.value?.settings.firstIndex(where: { $0.key == key }) {
            if let b = value as? Bool { config.value?.settings[i].on = b }
            if let s = value as? String { config.value?.settings[i].choice = s }
        }
        if key == "defaultModel", let s = value as? String {
            model.meta?.model = s
            model.newModel = nil
        }
        if key == "queuedMessages", let s = value as? String {
            model.meta?.steering = (s != "queue")
        }
        Task {
            do {
                config.value = try await model.api.setConfig(key, value)
                config.error = nil
            } catch {
                if !isCancellation(error) { config.error = error.localizedDescription }
                if let fresh = try? await model.api.config() { config.value = fresh }
            }
        }
    }
}

// MARK: iPhone and iPad

/// The sheet: one grouped list of panes, each its own page.
struct SettingsView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var data = SettingsData()
    @AppStorage(Prefs.appearance) private var appearance = "system"
    /// Screenshots: `-settingsPane <pane>` opens a pane at launch.
    @State private var path: [SettingsPane] = (UserDefaults.standard.volatileDomain(forName: UserDefaults.argumentDomain)["settingsPane"] as? String)
        .flatMap(SettingsPane.init(rawValue:)).map { [$0] } ?? []

    var body: some View {
        NavigationStack(path: $path) {
            Form {
                Section {
                    ForEach(SettingsPane.allCases) { pane in
                        NavigationLink(value: pane) {
                            LabeledContent {
                                Text(trailing(pane))
                            } label: {
                                Label {
                                    Text(pane.title)
                                } icon: {
                                    Image(systemName: pane.symbol)
                                        .font(.system(size: 15, weight: .medium))
                                        .foregroundStyle(.white)
                                        .frame(width: 29, height: 29)
                                        .background(pane.tint.gradient, in: .rect(cornerRadius: Corner.icon(29)))
                                }
                            }
                        }
                    }
                }
            }
            .navigationTitle("Settings")
            .navigationBarTitleDisplayMode(.inline)
            .navigationDestination(for: SettingsPane.self) { pane in
                Form { SettingsPaneContent(pane: pane, data: data) }
                    .navigationTitle(pane.title)
                    .navigationBarTitleDisplayMode(.inline)
                    .refreshable { await data.load(model) }
                    .task { await data.loadOnce(model) }
            }
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                        .keyboardShortcut(.cancelAction)
                }
            }
        }
        // On the sheet, not the list inside the stack: pushing a pane takes the list off screen,
        // which cancels a `.task` attached to it.
        .task { await data.loadOnce(model) }
        .preferredColorScheme(Prefs.colorScheme(appearance))
    }

    private func trailing(_ pane: SettingsPane) -> String {
        switch pane {
        case .connection: model.connected ? "Connected" : "Not connected"
        case .display:
            switch appearance {
            case "light": "Light"
            case "dark": "Dark"
            default: ""
            }
        case .about: AboutInfo.version
        case .general: ""
        }
    }
}

// MARK: The panes

/// One pane's rows. Inside a `Form` on iPhone and iPad, inside `MacSettingsPage` on the Mac.
struct SettingsPaneContent: View {
    @Environment(AppModel.self) private var model
    let pane: SettingsPane
    let data: SettingsData

    var body: some View {
        switch pane {
        case .general: GeneralPane(data: data)
        case .display: DisplayPane()
        case .connection: ConnectionPane()
        case .about: AboutPane(data: data)
        }
        if let error {
            SettingsSection {
                Text(error).font(.footnote).foregroundStyle(.red)
            }
            .transition(.opacity)
        }
    }

    /// Only the failure of what this pane shows.
    private var error: String? {
        switch pane {
        case .general, .about: data.config.error
        case .display, .connection: nil
        }
    }
}

private struct GeneralPane: View {
    @Environment(AppModel.self) private var model
    @Environment(\.scenePhase) private var scenePhase
    let data: SettingsData
    private var notifications: NotificationManager { NotificationManager.shared }
    private var voiceInputs: VoiceInputDeviceManager { VoiceInputDeviceManager.shared }

    @AppStorage(Prefs.sendAudioAttachment) private var sendAudioAttachment = false

    var body: some View {
        SettingsSection {
            notificationRow
            microphoneRow
            SettingsToggle("Send Audio as Attachment", isOn: $sendAudioAttachment)
        }
        .onAppear {
            notifications.refreshAuthorizationStatus()
            voiceInputs.refresh()
        }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active {
                notifications.refreshAuthorizationStatus()
                voiceInputs.refresh()
            }
        }
        Group {
            if let config = data.config.value {
                let settings = config.settings
                let model = settings.filter { $0.key == "defaultModel" }
                let choices = settings.filter { $0.key != "defaultModel" && $0.options != nil }
                let switches = settings.filter { $0.options == nil }
                if !model.isEmpty {
                    SettingsSection(footer: "New chats start with this model.") {
                        ForEach(model) { row($0) }
                    }
                    .transition(.arrive)
                }
                SettingsSection(header: "Agent", macHeader: false) {
                    ForEach(choices) { row($0) }
                }
                .transition(.arrive)
                SettingsSection(header: "Permissions", macHeader: false) {
                    ForEach(switches) { row($0, first: $0.key == switches.first?.key) }
                }
                .transition(.arrive)
            } else {
                SettingsLoading(error: data.config.error)
            }
        }
        .animatedSwap(data.config.value != nil)
    }

    @ViewBuilder
    private var notificationRow: some View {
        let enabled = notifications.isAuthorizedForDisplay
        let status = enabled ? "Enabled" : "Off"
        let color: Color = enabled ? .secondary : .orange
        if isMac {
            SettingsRow("Notifications") {
                Button {
                    notifications.handleSettingsAction()
                } label: {
                    Text(status).foregroundStyle(color)
                }
                .buttonStyle(.plain)
            }
        } else {
            Button {
                notifications.handleSettingsAction()
            } label: {
                LabeledContent("Notifications") {
                    Text(status).foregroundStyle(color)
                }
                .foregroundStyle(.primary)
            }
            .buttonStyle(.plain)
        }
    }

    @ViewBuilder
    private var microphoneRow: some View {
        SettingsRow("Microphone") {
            Picker("Microphone", selection: Binding(
                get: { voiceInputs.effectiveSelectedUID },
                set: { voiceInputs.select(uid: $0) }
            )) {
                Label(VoiceInputDeviceManager.defaultOptionTitle, systemImage: "mic").tag("")
                ForEach(voiceInputs.devices) { device in
                    Label(device.name, systemImage: "mic").tag(device.uid)
                }
            }
        }
    }

    @ViewBuilder
    private func row(_ setting: AgySetting, first: Bool = false) -> some View {
        if setting.key == "defaultModel", let options = setting.options {
            modelRows(setting, ModelFamily.group(options.map { ($0.value, $0.label) }))
        } else if let options = setting.options {
            SettingsRow(setting.label) {
                Picker(setting.label, selection: Binding(get: { setting.choice }, set: { data.save(model, setting.key, $0) })) {
                    ForEach(options, id: \.value) { Text($0.label).tag($0.value) }
                }
            }
        } else {
            SettingsToggle(setting.label, macLabel: first ? "Permissions" : "",
                           isOn: Binding(get: { setting.on }, set: { data.save(model, setting.key, $0) }))
        }
    }

    /// The default model as two pickers: the model, then its effort.
    @ViewBuilder
    private func modelRows(_ setting: AgySetting, _ families: [ModelFamily]) -> some View {
        let family = families.first { $0.variants.contains { $0.value == setting.choice } }
        let effort = family?.variants.first { $0.value == setting.choice }?.effort
        SettingsRow(setting.label) {
            Picker(setting.label, selection: Binding(
                get: { family?.name ?? "" },
                set: { name in
                    if let f = families.first(where: { $0.name == name }) { data.save(model, setting.key, f.closest(to: effort).value) }
                }
            )) {
                ForEach(families, id: \.name) { Text($0.name).tag($0.name) }
            }
        }
        if let family, family.variants.contains(where: { $0.effort != nil }) {
            SettingsRow("Default Effort") {
                Picker("Default Effort", selection: Binding(get: { setting.choice }, set: { data.save(model, setting.key, $0) })) {
                    ForEach(family.variants, id: \.value) { Text(ModelFamily.effortLabel($0.effort)).tag($0.value) }
                }
                .disabled(family.variants.count < 2)
            }
        }
    }
}

private struct DisplayPane: View {
    @AppStorage(Prefs.appearance) private var appearance = "system"
    @AppStorage(Prefs.textScale) private var textScale = 1.0
    @AppStorage(Prefs.hideThinking) private var hideThinking = true
    @AppStorage(Prefs.showEvents) private var showEvents = false
    @AppStorage(Prefs.hideRevive) private var hideRevive = false
    @AppStorage(Prefs.showAgentMessages) private var showAgentMessages = false

    private var step: Binding<Double> {
        Binding(
            get: { Double(Prefs.textScales.enumerated().min { abs($0.element - textScale) < abs($1.element - textScale) }?.offset ?? 2) },
            set: { textScale = Prefs.textScales[max(0, min(Prefs.textScales.count - 1, Int($0.rounded())))] }
        )
    }

    var body: some View {
        SettingsSection {
            SettingsRow("Appearance") {
                Picker("Appearance", selection: $appearance) {
                    Text("System").tag("system")
                    Text("Light").tag("light")
                    Text("Dark").tag("dark")
                }
            }
            SettingsRow("Text Size") {
                HStack(spacing: 10) {
                    Image(systemName: "textformat.size.smaller").foregroundStyle(.secondary)
                    Slider(value: step, in: 0...Double(Prefs.textScales.count - 1), step: 1)
                        .accessibilityValue("\(Int((textScale * 100).rounded()))%")
                    Image(systemName: "textformat.size.larger").foregroundStyle(.secondary)
                }
                .frame(maxWidth: 260)
                .alignmentGuide(.firstTextBaseline) { $0[VerticalAlignment.center] + 5 }
            }
        }
        SettingsSection(header: "Conversation", footer: "Events are background tasks finishing, timers and agy's notices.",
                        macHeader: false) {
            SettingsToggle("Hide finished thinking", macLabel: "Conversation", isOn: $hideThinking)
            SettingsToggle("Show events", isOn: $showEvents)
            SettingsToggle("Show agent messages", isOn: $showAgentMessages)
            SettingsToggle("Hide revive messages", isOn: $hideRevive)
        }
    }
}

private struct ConnectionPane: View {
    @Environment(AppModel.self) private var model
    @State private var base = ""
    @State private var token = ""

    var body: some View {
        SettingsSection(header: "Server", macHeader: false) {
            SettingsRow("Address", stacked: true) {
                TextField("Address", text: $base, axis: .vertical)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .keyboardType(.URL)
                    .font(.footnote.monospaced())
                    .macFieldStyle()
                    .onSubmit(apply)
            }
            SettingsRow("Token", stacked: true) {
                SecureField("Token", text: $token)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .macFieldStyle()
                    .onSubmit(apply)
            }
            SettingsRow("Status") {
                Text(model.connected ? "Connected" : (model.reconnecting ? "Connecting" : "Not connected"))
                    .foregroundStyle(model.connected ? Color.secondary : Color.orange)
            }
            if let e = model.lastError, !model.connected {
                SettingsRow("") { Text(e).font(.footnote).foregroundStyle(.secondary) }
            }
            SettingsButtons {
                Button("Reconnect") {
                    apply()
                    model.restart(fresh: true)
                }
                Button("Reset to Default") {
                    base = API.defaultBase
                    token = API.defaultToken
                    apply()
                }
                .disabled(base == API.defaultBase && token == API.defaultToken)
            }
        }
        .onAppear {
            base = model.base
            token = model.token
        }
        .onDisappear(perform: apply)
    }

    private func apply() {
        let b = base.trimmingCharacters(in: .whitespacesAndNewlines)
        let t = token.trimmingCharacters(in: .whitespacesAndNewlines)
        if !b.isEmpty, b != model.base { model.base = b }
        if t != model.token { model.token = t }
    }
}

private struct AboutPane: View {
    let data: SettingsData

    var body: some View {
        SettingsSection {
            SettingsRow(Telemetry.isBeta ? "Agentix Beta" : "Agentix") { Text(AboutInfo.version).foregroundStyle(.secondary) }
            if let config = data.config.value {
                SettingsRow("Antigravity CLI") { Text(config.version).foregroundStyle(.secondary) }
                if !config.trusted.isEmpty {
                    SettingsRow("Trusted Folders", stacked: true) {
                        VStack(alignment: .leading, spacing: 4) {
                            ForEach(config.trusted, id: \.self) {
                                Text($0).font(.footnote.monospaced()).foregroundStyle(.secondary).textSelection(.enabled)
                            }
                        }
                    }
                }
            }
        }
    }
}

enum AboutInfo {
    static var version: String {
        let info = Bundle.main.infoDictionary
        let v = info?["CFBundleShortVersionString"] as? String ?? "?"
        return v
    }
}

/// A spinner while the pane's data is on its way; nothing once it failed (the pane shows the error).
private struct SettingsLoading: View {
    let error: String?
    var body: some View {
        if error == nil {
            SettingsSection { ProgressView().frame(maxWidth: .infinity) }
        }
    }
}

// MARK: Rows

private extension View {
    /// A bordered text field on the Mac, where a plain one reads as a label.
    @ViewBuilder func macFieldStyle() -> some View {
        if isMac { textFieldStyle(.roundedBorder) } else { self }
    }
}

#if targetEnvironment(macCatalyst)
let isMac = true
#else
let isMac = false
#endif

/// Width of the Mac's label column; labels end at its right edge, controls start after it.
private let macLabelWidth: CGFloat = 190

/// A group of rows: a form section on iPhone, a block followed by a rule on the Mac.
struct SettingsSection<Content: View>: View {
    var header: String?
    /// A quiet value at the header's end (an account's plan).
    var headerTrailing: String?
    var footer: String?
    /// The Mac shows the header as a bold line of its own; off where the rows carry their own labels.
    var macHeader = true
    @ViewBuilder var content: Content

    init(header: String? = nil, headerTrailing: String? = nil, footer: String? = nil, macHeader: Bool = true,
         @ViewBuilder content: () -> Content) {
        self.header = header
        self.headerTrailing = headerTrailing
        self.footer = footer
        self.macHeader = macHeader
        self.content = content()
    }

    var body: some View {
        if isMac {
            VStack(alignment: .leading, spacing: 8) {
                if let header, macHeader {
                    MacRow(header) {
                        if let headerTrailing { Text(headerTrailing).font(.footnote).foregroundStyle(.secondary).fontWeight(.regular) }
                    }
                    .fontWeight(.semibold)
                }
                content
                if let footer {
                    MacRow("") { Text(footer).font(.footnote).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true) }
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.vertical, 12)
            .overlay(alignment: .bottom) {
                Divider().padding(.leading, macLabelWidth + 12)
            }
        } else {
            Section {
                content
            } header: {
                if let header {
                    HStack {
                        Text(header)
                        Spacer()
                        if let headerTrailing { Text(headerTrailing).fontWeight(.regular) }
                    }
                }
            } footer: {
                if let footer { Text(footer) }
            }
        }
    }
}

/// "Label: control" on the Mac; the control with its own label on iPhone.
struct SettingsRow<Control: View>: View {
    let label: String
    /// iPhone: the label above a wide control (a long address) instead of beside it.
    var stacked = false
    @ViewBuilder var control: Control

    init(_ label: String, stacked: Bool = false, @ViewBuilder control: () -> Control) {
        self.label = label
        self.stacked = stacked
        self.control = control()
    }

    var body: some View {
        if isMac {
            MacRow(label.isEmpty ? "" : label + ":") { control.labelsHidden() }
        } else if label.isEmpty {
            control
        } else if stacked {
            VStack(alignment: .leading, spacing: 6) {
                Text(label).font(.footnote).foregroundStyle(.secondary)
                control.labelsHidden()
            }
        } else {
            LabeledContent(label) { control.labelsHidden() }
        }
    }
}

/// A switch on iPhone; on the Mac a checkbox in the control column, the way Mac settings show one.
struct SettingsToggle: View {
    let title: String
    var detail: String?
    /// The Mac's label for a group of checkboxes, on the first of them ("Permissions:").
    var macLabel = ""
    @Binding var isOn: Bool

    init(_ title: String, detail: String? = nil, macLabel: String = "", isOn: Binding<Bool>) {
        self.title = title
        self.detail = detail
        self.macLabel = macLabel
        self._isOn = isOn
    }

    var body: some View {
        if isMac {
            MacRow(macLabel.isEmpty ? "" : macLabel + ":") {
                VStack(alignment: .leading, spacing: 2) {
                    Checkbox(title: title, isOn: $isOn).fixedSize()
                        .alignmentGuide(.firstTextBaseline) { $0[VerticalAlignment.center] + 5 }
                    if let detail {
                        Text(detail).font(.footnote).foregroundStyle(.secondary).padding(.leading, 22)
                    }
                }
            }
        } else {
            Toggle(isOn: $isOn) {
                if let detail {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(title)
                        Text(detail).font(.footnote).foregroundStyle(.secondary)
                    }
                } else {
                    Text(title)
                }
            }
        }
    }
}

/// Buttons side by side under a group: in the control column on the Mac, one row each on iPhone.
struct SettingsButtons<Content: View>: View {
    @ViewBuilder var content: Content

    var body: some View {
        if isMac {
            MacRow("") { HStack(spacing: 8) { content } }
        } else {
            content
        }
    }
}

private struct MacRow<Control: View>: View {
    let label: String
    @ViewBuilder var control: Control

    init(_ label: String, @ViewBuilder control: () -> Control) {
        self.label = label
        self.control = control()
    }

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 12) {
            Text(label)
                .multilineTextAlignment(.trailing)
                .frame(width: macLabelWidth, alignment: .trailing)
            control
                .frame(maxWidth: .infinity, alignment: .leading)
        }
    }
}

/// The Mac's own checkbox (a UISwitch in its checkbox style, which carries its title).
struct Checkbox: UIViewRepresentable {
    let title: String
    @Binding var isOn: Bool

    func makeUIView(context: Context) -> UISwitch {
        let s = UISwitch()
        s.preferredStyle = .checkbox
        s.addTarget(context.coordinator, action: #selector(Coordinator.changed(_:)), for: .valueChanged)
        return s
    }

    func updateUIView(_ s: UISwitch, context: Context) {
        context.coordinator.isOn = $isOn
        s.title = title
        if s.isOn != isOn { s.setOn(isOn, animated: false) }
    }

    func makeCoordinator() -> Coordinator { Coordinator(isOn: $isOn) }

    @MainActor final class Coordinator: NSObject {
        var isOn: Binding<Bool>
        init(isOn: Binding<Bool>) { self.isOn = isOn }
        @objc func changed(_ s: UISwitch) { isOn.wrappedValue = s.isOn }
    }
}

// MARK: The Mac window

#if targetEnvironment(macCatalyst)
/// The Settings window: a preferences toolbar of panes, the picked pane's rows, and a window
/// that fits them.
struct MacSettingsWindow: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismissWindow) private var dismissWindow
    @State private var data = SettingsData()
    @AppStorage("settingsPane") private var paneID = SettingsPane.general.rawValue
    @AppStorage(Prefs.appearance) private var appearance = "system"
    @State private var height: CGFloat = 300

    private var pane: SettingsPane { SettingsPane(rawValue: paneID) ?? .general }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                SettingsPaneContent(pane: pane, data: data)
            }
            .animatedSwap(pane, animation: Motion.quick)
            .animatedSwap(data.config.error != nil, animation: Motion.quick)
            .padding(.horizontal, 28)
            .padding(.bottom, 16)
            .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { height = $0 }
        }
        .scrollBounceBehavior(.basedOnSize)
        .background(Color(.systemBackground))
        .background(SettingsWindowChrome(pane: pane, height: height) { next in
            withAnimation(Motion.quick) { paneID = next.rawValue }
        })
        .task { await data.loadOnce(model) }
        .preferredColorScheme(Prefs.colorScheme(appearance))
        .background {
            Button("Close") { dismissWindow(id: "settings") }
                .keyboardShortcut("w", modifiers: .command)
                .hidden()
            Button("Close") { dismissWindow(id: "settings") }
                .keyboardShortcut(.cancelAction)
                .hidden()
        }
    }
}

/// Puts the preferences toolbar on the window, keeps the title on the picked pane and sizes the
/// window to the pane.
private struct SettingsWindowChrome: UIViewRepresentable {
    let pane: SettingsPane
    let height: CGFloat
    let pick: (SettingsPane) -> Void

    static let width: CGFloat = 640

    func makeUIView(context: Context) -> ChromeView {
        let v = ChromeView()
        v.coordinator = context.coordinator
        return v
    }

    func updateUIView(_ v: ChromeView, context: Context) {
        context.coordinator.pick = pick
        context.coordinator.pane = pane
        context.coordinator.height = height
        context.coordinator.apply()
    }

    func makeCoordinator() -> Coordinator { Coordinator(pane: pane, pick: pick) }

    final class ChromeView: UIView {
        weak var coordinator: Coordinator?
        override func didMoveToWindow() {
            super.didMoveToWindow()
            coordinator?.scene = window?.windowScene
            coordinator?.apply()
        }
    }

    @MainActor final class Coordinator: NSObject, NSToolbarDelegate {
        var pane: SettingsPane
        var pick: (SettingsPane) -> Void
        var height: CGFloat = 300
        weak var scene: UIWindowScene?
        private var toolbar: NSToolbar?
        private var lastHeight: CGFloat = 0

        init(pane: SettingsPane, pick: @escaping (SettingsPane) -> Void) {
            self.pane = pane
            self.pick = pick
        }

        func apply() {
            MacWindowTabbing.apply()
            guard let scene, let titlebar = scene.titlebar else { return }
            if toolbar == nil {
                let t = NSToolbar(identifier: "settings")
                t.delegate = self
                t.displayMode = .iconAndLabel
                t.allowsUserCustomization = false
                titlebar.toolbar = t
                titlebar.toolbarStyle = .preference
                titlebar.titleVisibility = .visible
                titlebar.separatorStyle = .line
                toolbar = t
            }
            toolbar?.selectedItemIdentifier = NSToolbarItem.Identifier(pane.rawValue)
            scene.title = pane.title
            let top = scene.windows.first?.safeAreaInsets.top ?? 0
            let h = (min(760, max(160, height)) + top).rounded()
            if abs(h - lastHeight) >= 1 {
                lastHeight = h
                let size = CGSize(width: SettingsWindowChrome.width, height: h)
                scene.sizeRestrictions?.minimumSize = size
                scene.sizeRestrictions?.maximumSize = size
                scene.sizeRestrictions?.allowsFullScreen = false
            }
        }

        @objc private func select(_ item: NSToolbarItem) {
            if let p = SettingsPane(rawValue: item.itemIdentifier.rawValue) { pick(p) }
        }

        nonisolated func toolbarDefaultItemIdentifiers(_ toolbar: NSToolbar) -> [NSToolbarItem.Identifier] {
            SettingsPane.allCases.map { NSToolbarItem.Identifier($0.rawValue) }
        }

        nonisolated func toolbarAllowedItemIdentifiers(_ toolbar: NSToolbar) -> [NSToolbarItem.Identifier] {
            toolbarDefaultItemIdentifiers(toolbar)
        }

        nonisolated func toolbarSelectableItemIdentifiers(_ toolbar: NSToolbar) -> [NSToolbarItem.Identifier] {
            toolbarDefaultItemIdentifiers(toolbar)
        }

        nonisolated func toolbar(_ toolbar: NSToolbar, itemForItemIdentifier id: NSToolbarItem.Identifier,
                                 willBeInsertedIntoToolbar flag: Bool) -> NSToolbarItem? {
            MainActor.assumeIsolated {
                guard let p = SettingsPane(rawValue: id.rawValue) else { return nil }
                let item = NSToolbarItem(itemIdentifier: id)
                item.image = UIImage(systemName: p.symbol)
                item.label = p.title
                item.toolTip = p.title
                item.target = self
                item.action = #selector(select(_:))
                return item
            }
        }
    }
}
#endif
