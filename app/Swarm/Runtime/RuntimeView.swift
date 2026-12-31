import SwiftUI

/// Native SwiftUI Runtime control panel (Usage, Plugins, Processes).
/// Configuration and environment editing live in main Settings (`Environment` / `Network & Services`).
struct EnvironmentView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.horizontalSizeClass) private var sizeClass
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @AppStorage("environmentTab") private var tab = "usage"
    @State private var store = RuntimeStore()
    @State private var checkAllTask: Task<Void, Never>?
    private struct TriggerSummary: Decodable, Sendable {
        struct Count: Decodable, Sendable {
            let active: Int
            let paused: Int
        }
        let routines: Count
        let webhooks: Count
    }

    @State private var summary: TriggerSummary?
    @State private var summaryFailed = false
    @State private var refreshToken = 0

    private var compact: Bool { sizeClass == .compact }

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
                        RuntimePluginsView(store: store)
                    case "processes":
                        RuntimeProcessesView(store: store)
                    default:
                        if let summary {
                            ViewThatFits(in: .horizontal) {
                                HStack(spacing: 16) { triggerCounts(summary) }
                                VStack(alignment: .leading, spacing: 4) { triggerCounts(summary) }
                            }
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                        } else if summaryFailed {
                            Text("Trigger counts unavailable").foregroundStyle(.secondary)
                        }
                        RuntimeUsageView(store: store)
                    }
                }
            }
            .frame(maxWidth: 880, alignment: .leading)
            .frame(maxWidth: .infinity)
            .padding(.horizontal, compact ? 16 : 24)
            .padding(.vertical, 16)
        }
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
                            withAnimation(Motion.quick) {
                                store.pluginSearchActive.toggle()
                                if !store.pluginSearchActive { store.pluginQuery = "" }
                            }
                        }
                        Button("Run All Checks", systemImage: "arrow.clockwise") {
                            checkAllTask?.cancel()
                            checkAllTask = Task { await store.runAllChecks(api: model.api) }
                        }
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
        .task(id: "\(tab)#\(refreshToken)") {
            await loadForTab(tab)
        }
    }

    @ViewBuilder
    private func triggerCounts(_ value: TriggerSummary) -> some View {
        Text("Routines  \(value.routines.active) active, \(value.routines.paused) paused")
        Text("Webhooks  \(value.webhooks.active) active, \(value.webhooks.paused) paused")
    }

    private func loadSummary() async {
        do {
            summary = try await model.api.get("/v1/triggers/summary")
            summaryFailed = false
        } catch {
            if !Task.isCancelled { summary = nil; summaryFailed = true }
        }
    }

    private func loadForTab(_ current: String) async {
        let api = model.api
        switch current {
        case "plugins":
            await store.loadPlugins(api: api)
            if !Task.isCancelled, store.envConfig == nil { await store.loadEnv(api: api) }
        case "processes":
            await store.loadProcesses(api: api)
        default:
            async let counts: Void = loadSummary()
            await store.loadUsage(api: api)
            await counts
            if !Task.isCancelled, store.plugins == nil { await store.loadPlugins(api: api) }
        }
    }
}
