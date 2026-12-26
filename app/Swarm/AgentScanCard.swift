import AgentixCore
import SwiftUI
#if os(macOS)
import AppKit
#else
import UIKit
#endif

// MARK: - Detail Tab Token (kept for source compatibility with callers)

enum AgentDetailTab: String, CaseIterable, Hashable {
    case status
    case steps

    var title: String {
        switch self {
        case .status: return "Status"
        case .steps: return "Steps"
        }
    }
}

// MARK: - Unified Agent Detail Sheet (Mac / Regular iPad / iPhone)

struct AgentCardSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(Nav.self) private var nav
    @Environment(\.dismiss) private var dismiss
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass

    let id: String
    var initialTab: AgentDetailTab = .status
    let scheduleAfterDismiss: (@escaping @MainActor () -> Void) -> Void

    private enum PhoneOverlaySheet: String, Identifiable {
        case context
        case triggers
        var id: String { rawValue }
    }

    @State private var selectedDetent: PresentationDetent = .large
    @State private var info: SessionInfo?
    @State private var infoLoadFailed = false
    @State private var infoReloadNonce = 0
    @State private var window: TimelineWindow = .h24
    @State private var selectedSlotIdx: Int? = nil
    @State private var activeOverlaySheet: PhoneOverlaySheet? = nil
    @State private var recycling = false
    @State private var jumpToTimestamp: Double? = nil
    @State private var navPath = NavigationPath()

    private var isWideDesktop: Bool {
#if os(macOS)
        true
#else
        !Idiom.isPhone && horizontalSizeClass == .regular
#endif
    }

    private var look: Look { model.look(of: id) }
    private var state: AgentState {
        model.agentState(id) ?? model.peer(for: id).map { model.agentState($0) } ?? .idle
    }
    private var facts: AgentFacts { AgentFacts(id: id, model: model) }
    private var liveItems: [Item] { model.details[id]?.items ?? [] }
    private var working: Bool { model.details[id]?.state.working ?? false }

    private var activeRunningItem: Item? {
        guard working else { return nil }
        return liveItems.last(where: { $0.kind == "tool" && $0.tool?.running == true && !StepText.waits($0) })
            ?? liveItems.last(where: { $0.live == true })
            ?? liveItems.last(where: { $0.kind == "thought" || $0.kind == "commentary" })
    }

    init(
        id: String,
        initialTab: AgentDetailTab = .status,
        scheduleAfterDismiss: @escaping (@escaping @MainActor () -> Void) -> Void
    ) {
        self.id = id
        self.initialTab = initialTab
        self.scheduleAfterDismiss = scheduleAfterDismiss
        _info = State(initialValue: AgentCardInfoCache.get(id))
    }

    var body: some View {
        Group {
            if isWideDesktop {
                UnifiedTraceStudioView(
                    id: id,
                    look: look,
                    state: state,
                    dismissAndRun: { action in
                        scheduleAfterDismiss(action)
                        dismiss()
                    }
                )
            } else {
                compactPhoneSheet
            }
        }
        .environment(model)
        .environment(nav)
        .modifier(AgentDetailSheetSizing(isWideDesktop: isWideDesktop, selectedDetent: $selectedDetent))
    }

    private var compactPhoneSheet: some View {
        NavigationStack(path: $navPath) {
            VStack(spacing: 0) {
                compactPhoneHeader

                TrajectoryTimelineView(
                    info: info,
                    liveItems: liveItems,
                    compactMode: true,
                    infoLoadFailed: infoLoadFailed,
                    onRetryInfo: {
                        infoLoadFailed = false
                        infoReloadNonce += 1
                    },
                    window: $window,
                    selectedSlotIdx: $selectedSlotIdx,
                    onSelectSlotTimestamp: { ts in jumpToTimestamp = ts }
                )
                .padding(.horizontal, 14)
                .padding(.top, 2)
                .padding(.bottom, 8)
                .background(Color.paper)
                Rectangle().fill(Color.cardHairline).frame(height: 0.5)

                TraceExplorerView(
                    id: id,
                    splitMode: false,
                    externalScrollTargetTs: jumpToTimestamp
                )
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
            .background(Color.paper)
            .navigationBarBackButtonHidden(true)
            .navigationBarHiddenOnPhone()
            .navigationDestination(for: Item.self) { item in
                TraceItemReader(
                    item: item,
                    turn: nil,
                    sessionID: id,
                    embedded: false
                )
                .environment(model)
                .inlineNavigationTitle()
#if os(iOS)
                .toolbar(.visible, for: .navigationBar)
#endif
            }
        }
        .sheet(item: $activeOverlaySheet) { sheet in
            Group {
                switch sheet {
                case .context:
                    ScrollView {
                        ContextUsagePanel(
                            info: info,
                            infoLoadFailed: infoLoadFailed,
                            onRetryInfo: {
                                infoLoadFailed = false
                                infoReloadNonce += 1
                            }
                        )
                        .padding(.top, 8)
                        .padding(.horizontal, 18)
                        .padding(.bottom, 20)
                    }
                    .background(Color.paper.ignoresSafeArea())
                    .safeAreaBar(edge: .top, spacing: 0) {
                        ModalInspectorHeader {
                            Text("Context & Usage")
                                .font(.ui(size: ModalMetrics.titleFontSize, weight: .semibold))
                                .foregroundStyle(Color.primary)
                                .lineLimit(1)
                        } trailing: {
                            ModalGlassCloseButton { activeOverlaySheet = nil }
                        }
                    }
                case .triggers:
                    ScrollView {
                        TriggersPanel(id: id, info: info) { action in
                            activeOverlaySheet = nil
                            scheduleAfterDismiss(action)
                            dismiss()
                        }
                        .padding(.top, 8)
                        .padding(.horizontal, 18)
                        .padding(.bottom, 20)
                    }
                    .background(Color.paper.ignoresSafeArea())
                    .safeAreaBar(edge: .top, spacing: 0) {
                        ModalInspectorHeader {
                            Text("Triggers")
                                .font(.ui(size: ModalMetrics.titleFontSize, weight: .semibold))
                                .foregroundStyle(Color.primary)
                                .lineLimit(1)
                        } trailing: {
                            ModalGlassCloseButton { activeOverlaySheet = nil }
                        }
                    }
                    .environment(model)
                }
            }
            .presentationDetents([.medium, .large])
            .presentationDragIndicator(.visible)
        }
        .background {
            Button("Close") { dismiss() }
                .keyboardShortcut(.cancelAction)
                .hidden()
        }
        .task(id: "\(id)|\(state.isBusy)|\(infoReloadNonce)") {
            infoLoadFailed = false
            await loadInfo(
                id: id,
                isBusy: state.isBusy,
                model: model,
                onUpdate: { fresh in
                    info = fresh
                    infoLoadFailed = false
                },
                onFailure: {
                    if info == nil { infoLoadFailed = true }
                }
            )
        }
        .onReceive(NotificationCenter.default.publisher(for: .openConversationFromDetail)) { note in
            if let conv = note.object as? String {
                nav.openInMain(conv)
            }
        }
    }

    private var compactPhoneHeader: some View {
        let agent = facts
        let canEdit = !agent.isSubagent
        let modelLabel = formattedModelName(info: info, fallback: model.summary(id)?.model)
        let bgCount = model.details[id]?.state.backgroundTasks?.count ?? 0
        let wakeCount = info?.triggers?.scheduledWakes.count ?? 0
        let subCount = info?.triggers?.subscriptions.count ?? 0
        let triggerCount = bgCount + wakeCount + subCount

        return ModalInspectorHeader {
            HStack(spacing: 10) {
                Button {
                    guard canEdit else { return }
                    let target = agent.pickerTarget
                    scheduleAfterDismiss { nav.keys.picking = target }
                    dismiss()
                } label: {
                    AgentIcon(look: look, size: 34, state: state).hitArea(.circle)
                }
                .buttonStyle(.plain)
                .disabled(!canEdit)

                VStack(alignment: .leading, spacing: 2) {
                    Button {
                        guard canEdit else { return }
                        let targetID = id
                        scheduleAfterDismiss { nav.keys.renaming = targetID }
                        dismiss()
                    } label: {
                        Text(agent.name)
                            .font(.ui(size: 15, weight: .semibold))
                            .foregroundStyle(Color.primary)
                            .lineLimit(1)
                    }
                    .buttonStyle(.plain)
                    .disabled(!canEdit)

                    if working {
                        TimelineView(.periodic(from: .now, by: 0.5)) { ctx in
                            let running = activeRunningItem
                            let label: String = {
                                guard let running else { return "Working" }
                                if running.kind == "thought" { return "Thinking" }
                                if running.kind == "commentary" { return "Responding" }
                                return StepText.line(running, running: true)
                            }()
                            let sec = running?.ts.map { max(0.1, ctx.date.timeIntervalSince1970 - $0) }
                            Button {
                                if let running { navPath.append(running) }
                            } label: {
                                HStack(spacing: 4) {
                                    Text(label)
                                    if let sec {
                                        Text(StepText.duration(sec))
                                            .monospacedDigit()
                                    }
                                }
                                .font(.ui(size: 11.5, weight: .medium))
                                .foregroundStyle(Color.green)
                                .lineLimit(1)
                            }
                            .buttonStyle(.plain)
                        }
                    } else {
                        HStack(spacing: 6) {
                            if let boardID = agent.boardID(model) {
                                Text("@\(boardID)")
                            }
                            if let modelLabel {
                                Text(modelLabel)
                            }
                        }
                        .font(.ui(size: 11.5))
                        .foregroundStyle(Color(.tertiaryLabel))
                        .lineLimit(1)
                    }
                }
            }
        } trailing: {
            HStack(spacing: 8) {
                ContextRingButton(info: info, infoLoadFailed: infoLoadFailed) {
                    activeOverlaySheet = .context
                }

                if triggerCount > 0 {
                    ModalGlassCluster {
                        Button { activeOverlaySheet = .triggers } label: {
                            HStack(spacing: 4) {
                                Image(systemName: "bell")
                                    .font(.system(size: ModalMetrics.capsuleIconSize, weight: .medium))
                                Text("\(triggerCount)")
                                    .font(.ui(size: ModalMetrics.capsuleFontSize, weight: .medium))
                                    .monospacedDigit()
                            }
                            .foregroundStyle(Color.primary)
                            .padding(.horizontal, 8)
                            .frame(height: ModalMetrics.buttonSize - 4)
                            .hitArea(.capsule)
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(triggerCount == 1 ? "1 active trigger" : "\(triggerCount) active triggers")

                        ModalGlassClusterDivider()

                        AgentDetailMoreMenu(
                            id: id,
                            state: state,
                            recycling: $recycling,
                            clustered: true,
                            dismissAndRun: { action in
                                scheduleAfterDismiss(action)
                                dismiss()
                            }
                        )
                    }
                } else {
                    AgentDetailMoreMenu(
                        id: id,
                        state: state,
                        recycling: $recycling,
                        showTriggersAction: { activeOverlaySheet = .triggers },
                        triggerCount: 0,
                        dismissAndRun: { action in
                            scheduleAfterDismiss(action)
                            dismiss()
                        }
                    )
                }

                ModalGlassCloseButton(bindCancelShortcut: false) { dismiss() }
            }
        }
    }
}

// MARK: - Window-Adaptive Large Sheet Sizing (Mac & Regular iPad)

private struct AgentDetailSheetSizing: ViewModifier {
    let isWideDesktop: Bool
    @Binding var selectedDetent: PresentationDetent

    @ViewBuilder
    func body(content: Content) -> some View {
#if os(macOS)
        content
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .presentationSizing(LargeSheetSizing())
#else
        if isWideDesktop {
            content.presentationSizing(.page)
        } else {
            content
                .presentationDetents([.large], selection: $selectedDetent)
                .presentationDragIndicator(.visible)
        }
#endif
    }
}

extension Notification.Name {
    static let openConversationFromDetail = Notification.Name("openConversationFromDetail")
}
