import SwiftUI

/// Native SwiftUI Runtime control panel (Usage, Plugins, Processes, Settings).
/// Keeps pure control-panel interactions in native SwiftUI while `PagesWeb.swift` narrows to
/// rich document/diagram WebViews (Wiki Markdown editor and Channels SVG sequence diagram).
struct EnvironmentView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.horizontalSizeClass) private var sizeClass
    @AppStorage("environmentTab") private var tab = "usage"
    @State private var store = RuntimeStore()
    @State private var checkAllTask: Task<Void, Never>?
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
            Text("Settings").tag("settings")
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
                    case "settings":
                        RuntimeSettingsView(store: store)
                    default:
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
                    .transition(.opacity)
            }
        }
        .animation(Motion.quick, value: store.toastMessage)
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
                    } else if tab == "settings" {
                        Button("Add Repository", systemImage: "plus") {
                            store.addingRepo = true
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
            if tab == "repos" { tab = "settings" }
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

    private func loadForTab(_ current: String) async {
        let api = model.api
        switch current {
        case "plugins":
            await store.loadPlugins(api: api)
            if !Task.isCancelled, store.envConfig == nil { await store.loadEnv(api: api) }
        case "processes":
            await store.loadProcesses(api: api)
        case "settings":
            await store.loadEnv(api: api)
            if !Task.isCancelled, store.plugins == nil { await store.loadPlugins(api: api) }
        default:
            await store.loadUsage(api: api)
            if !Task.isCancelled, store.plugins == nil { await store.loadPlugins(api: api) }
        }
    }
}
