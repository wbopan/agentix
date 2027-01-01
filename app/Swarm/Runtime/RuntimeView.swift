import SwiftUI

/// Native SwiftUI Runtime control panel (Usage, Automations, Plugins, Processes).
/// Configuration and environment editing live in main Settings (`Environment` / `Network & Services`).
struct EnvironmentView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.horizontalSizeClass) private var sizeClass
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @AppStorage("environmentTab") private var tab = "usage"
    @State private var store = RuntimeStore()
    @State private var checkAllTask: Task<Void, Never>?
    @State private var automations = AutomationStore()
    @State private var refreshToken = 0

    // Desktop windows have a regular size class even when the sidebar leaves little room
    // for the fixed metric columns and a legible name.
    @State private var narrowWindow = false
    private var compact: Bool { sizeClass == .compact || narrowWindow }

    private var pushedPluginName: String? {
        guard compact, tab == "plugins" else { return nil }
        return store.selectedPlugin
    }

    private var pushedTitle: String? {
        guard let name = pushedPluginName else { return nil }
        return store.plugin(named: name)?.display ?? name
    }

    private var tabSelection: Binding<String> {
        Binding(
            get: { tab },
            set: { next in
                guard next != tab else { return }
                Haptics.selection()
                tab = next
            }
        )
    }

    private var sections: some View {
        Picker("Section", selection: tabSelection) {
            Text("Usage").tag("usage")
            Text("Automations").tag("automations")
            Text("Plugins").tag("plugins")
            Text("Processes").tag("processes")
        }
        .labelsHidden()
        .pickerStyle(.segmented)
    }

    var body: some View {
        let pushed = pushedTitle != nil
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                if let pluginName = pushedPluginName {
                    RuntimePluginDetailView(store: store, pluginName: pluginName)
                } else {
                    switch tab {
                    case "plugins":
                        RuntimePluginsView(store: store, compact: compact)
                    case "processes":
                        RuntimeProcessesView(store: store, compact: compact)
                    case "automations":
                        RuntimeAutomationsView(store: automations)
                    default:
                        RuntimeAutomationCounts(store: automations) {
                            tabSelection.wrappedValue = "automations"
                        }
                        RuntimeUsageView(store: store, compact: compact)
                    }
                }
            }
            .frame(maxWidth: 880, alignment: .leading)
            .frame(maxWidth: .infinity)
            .padding(.horizontal, compact ? 16 : 24)
            .padding(.vertical, 16)
        }
        .onGeometryChange(for: Bool.self) { $0.size.width < 620 } action: { narrowWindow = $0 }
        .refreshable {
            await loadForTab(tab)
        }
        .safeAreaInset(edge: .top, spacing: 0) {
            if compact && !pushed {
                sections
                    .padding(.horizontal, 16)
                    .padding(.bottom, 10)
            }
        }
        .overlay(alignment: .bottom) {
            if let toast = store.toastMessage {
                Text(toast)
                    .font(.caption.weight(.medium))
                    .foregroundStyle(.primary)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 8)
                    .glassPanel(.capsule)
                    .padding(.bottom, 18)
                    .transition(.edgeSlide(.bottom, reduceMotion: reduceMotion))
            }
        }
        .animation(reduceMotion ? nil : Motion.toast, value: store.toastMessage)
        .background(Color.toolsCanvas)
        .modifier(PageChrome(title: pushedTitle ?? "Runtime", back: pushed ? { store.selectedPlugin = nil } : nil))
#if os(macOS)
        .toolbar(removing: (!compact && !pushed) ? .title : nil)
#endif
        .toolbar {
            if !pushed {
                if !compact {
                    ToolbarItem(placement: .principal) { sections.fixedSize() }
                }
                ToolbarItemGroup(placement: .primaryAction) {
                    if tab == "plugins" {
                        Button("Search Plugins", systemImage: "magnifyingglass") {
                            withAnimation(reduceMotion ? nil : Motion.quick) {
                                store.pluginSearchActive.toggle()
                                if !store.pluginSearchActive { store.pluginQuery = "" }
                            }
                        }
                        Button("Run All Checks", systemImage: "arrow.clockwise") {
                            checkAllTask?.cancel()
                            checkAllTask = Task { await store.runAllChecks(api: model.api) }
                        }
                        .disabled(store.checksTotal > 0 || !store.checkingPlugins.isEmpty || store.plugins == nil)
                    } else {
                        Button("Refresh", systemImage: "arrow.clockwise") {
                            refreshToken += 1
                        }
                    }
                }
            }
        }
        .onAppear {
            if let v = UserDefaults.standard.string(forKey: "envTab"), tab != v { tab = v }
            if tab == "repos" || tab == "settings" { tab = "usage" }
        }
        .onChange(of: tab) { _, _ in
            store.resetTransientUI()
            if compact { store.selectedPlugin = nil }
            checkAllTask?.cancel()
            checkAllTask = nil
        }
        .onDisappear {
            checkAllTask?.cancel()
            checkAllTask = nil
        }
        .onChange(of: model.serverGeneration) { _, _ in
            checkAllTask?.cancel()
            store = RuntimeStore()
            automations = AutomationStore()
            refreshToken += 1
        }
        .task(id: "\(tab)#\(refreshToken)") {
            await loadForTab(tab)
        }
    }

    private func loadForTab(_ current: String) async {
        let api = model.api
        let runtime = store
        switch current {
        case "plugins":
            await runtime.loadPlugins(api: api)
            if !Task.isCancelled, runtime === store, runtime.envConfig == nil { await runtime.loadEnv(api: api) }
        case "processes":
            await runtime.loadProcesses(api: api)
        case "automations":
            await automations.load(model)
        default:
            async let counts: Void = automations.load(model)
            await runtime.loadUsage(api: api)
            if !Task.isCancelled, runtime === store, runtime.plugins == nil { await runtime.loadPlugins(api: api) }
            await counts
        }
    }
}
