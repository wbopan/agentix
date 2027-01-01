import AgentixCore
import SwiftUI
#if os(macOS)
import AppKit
#else
import UIKit
#endif

// MARK: - Mac & Wide iPad Agent Detail Sheet

struct UnifiedTraceStudioView: View {
    @Environment(AppModel.self) private var model
    @Environment(Nav.self) private var nav
    @Environment(\.dismiss) private var dismiss

    let id: String
    let look: Look
    let state: AgentState
    let liveItems: [Item]
    let dismissAndRun: (@escaping @MainActor () -> Void) -> Void

    @State private var info: SessionInfo?
    @State private var infoLoadFailed = false
    @State private var infoReloadNonce = 0
    @State private var window: TimelineWindow = .h24
    @State private var selectedSlotIdx: Int? = nil
    @State private var showContextPopover = false
    @State private var showTriggersPopover = false
    @State private var recycling = false
    @State private var jump: TraceJump?

    private var facts: AgentFacts { AgentFacts(id: id, model: model) }
    @State private var automations = AutomationStore()
    private var signals: AgentDetailSignals {
        AgentDetailSignals(id: id, model: model, info: info, automations: automations)
    }

    init(
        id: String,
        look: Look,
        state: AgentState,
        liveItems: [Item],
        dismissAndRun: @escaping (@escaping @MainActor () -> Void) -> Void
    ) {
        self.id = id
        self.look = look
        self.state = state
        self.liveItems = liveItems
        self.dismissAndRun = dismissAndRun
    }

    var body: some View {
        let generation = model.serverGeneration
        VStack(spacing: 0) {
            studioHeader
            TraceStatusStrip(id: id, state: state, items: liveItems, nextWake: signals.nextWake) { item in
                if let item, TraceFilter.isError(item) { jump = TraceJump(.step(item.id)) }
                else { jump = TraceJump(.live) }
            } openQuestion: {
                dismissAndRun { nav.open(id) }
            }

            TrajectoryTimelineView(
                info: info,
                liveItems: liveItems,
                compactMode: false,
                infoLoadFailed: infoLoadFailed,
                onRetryInfo: {
                    infoLoadFailed = false
                    infoReloadNonce += 1
                },
                window: $window,
                selectedSlotIdx: $selectedSlotIdx,
                onSelect: { jump = $0 }
            )
            .padding(.horizontal, ui(18))
            .padding(.top, 2)
            .padding(.bottom, 8)
            .background(Color.paper)
            Rectangle().fill(Color.cardHairline).frame(height: 0.5)

            TraceExplorerView(
                id: id,
                splitMode: true,
                jump: jump,
                openFile: { path in
                    dismissAndRun {
                        guard generation == model.serverGeneration else { return }
                        nav.openTraceSource(path, session: id)
                    }
                }
            )
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .background(Color.paper)
        .task(id: "\(id)|\(model.serverGeneration)|\(state.isBusy)") {
            await automations.load(model, session: id)
        }
        .task(id: "\(id)|\(model.serverGeneration)|\(state.isBusy)|\(infoReloadNonce)") {
            info = AgentCardInfoCache.get(id, generation: model.serverGeneration)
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
                    infoLoadFailed = true
                }
            )
        }
    }

    private var studioHeader: some View {
        let agent = facts
        let canEdit = !agent.isSubagent
        let modelLabel = formattedModelName(info: info, fallback: model.summary(id)?.model)
        let signals = self.signals
        let triggerCount = signals.badgeCount
        let generation = model.serverGeneration

        return ModalInspectorHeader {
            HStack(spacing: ui(10)) {
                Button {
                    guard canEdit else { return }
                    let target = agent.pickerTarget
                    dismissAndRun { nav.keys.picking = target }
                } label: {
                    AgentIcon(look: look, size: ui(32), state: state).hitArea(.circle)
                }
                .buttonStyle(.plain)
                .disabled(!canEdit)

                VStack(alignment: .leading, spacing: 1.5) {
                    Button {
                        guard canEdit else { return }
                        let targetID = id
                        dismissAndRun { nav.keys.renaming = targetID }
                    } label: {
                        Text(agent.name)
                            .font(.ui(size: 14.5, weight: .semibold))
                            .foregroundStyle(Color.primary)
                            .lineLimit(1)
                    }
                    .buttonStyle(.plain)
                    .disabled(!canEdit)

                    HStack(spacing: 8) {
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
        } trailing: {
            HStack(spacing: ui(8)) {
                ContextRingButton(info: info, infoLoadFailed: infoLoadFailed) {
                    if showContextPopover {
                        showContextPopover = false
                    } else {
                        showTriggersPopover = false
                        showContextPopover = true
                    }
                }
                .popover(isPresented: $showContextPopover, arrowEdge: .top) {
                    ContextUsagePanel(
                        info: info,
                        infoLoadFailed: infoLoadFailed,
                        onRetryInfo: {
                            infoLoadFailed = false
                            infoReloadNonce += 1
                        },
                        onRecycle: !recycling && facts.canRecycle(in: model) ? {
                            showContextPopover = false
                            dismissAndRun {
                                Task { await AgentFacts.recycleIfIdle(id, model: model, generation: generation) }
                            }
                        } : nil
                    )
                    .padding(16)
                    .frame(width: ui(340))
                    .background(Color.paper)
                }

                HStack(spacing: 0) {
                    if triggerCount > 0 {
                        ModalGlassCluster {
                            Button {
                                if showTriggersPopover {
                                    showTriggersPopover = false
                                } else {
                                    showContextPopover = false
                                    showTriggersPopover = true
                                }
                            } label: {
                                HStack(spacing: 4.5) {
                                    Image(systemName: "bell")
                                        .foregroundStyle(signals.hasPausedFailures ? Color.orange : Color.primary)
                                        .font(.system(size: ModalMetrics.capsuleIconSize, weight: .medium))
                                    Text("\(triggerCount)")
                                        .font(.ui(size: ModalMetrics.capsuleFontSize, weight: .medium))
                                        .monospacedDigit()
                                }
                                .foregroundStyle(Color.primary)
                                .padding(.horizontal, 9)
                                .frame(height: ModalMetrics.buttonSize - 4)
                                .hitArea(.capsule)
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel(triggerCount == 1 ? "1 trigger" : "\(triggerCount) triggers")

                            ModalGlassClusterDivider()

                            AgentDetailMoreMenu(
                                id: id,
                                recycling: $recycling,
                                clustered: true,
                                dismissAndRun: dismissAndRun
                            )
                        }
                    } else {
                        AgentDetailMoreMenu(
                            id: id,
                            recycling: $recycling,
                            showTriggersAction: {
                                showContextPopover = false
                                showTriggersPopover = true
                            },
                            triggerCount: 0,
                            clustered: false,
                            dismissAndRun: dismissAndRun
                        )
                    }
                }
                .popover(isPresented: $showTriggersPopover, arrowEdge: .top) {
                    ScrollView {
                        TriggersPanel(id: id, info: info, dismissAndRun: dismissAndRun,
                                      automations: automations, infoLoadFailed: infoLoadFailed)
                            .padding(16)
                    }
                    .frame(width: ui(350), height: ui(320))
                    .background(Color.paper)
                    .environment(model)
                }

                ModalGlassCloseButton { dismiss() }
            }
        }
    }

}

// MARK: - Quiet Overflow Menu (Pin / Recycle / Copy ID / Archive)

struct AgentDetailMoreMenu: View {
    @Environment(AppModel.self) private var model
    @Environment(Nav.self) private var nav

    let id: String
    @Binding var recycling: Bool
    var showTriggersAction: (() -> Void)? = nil
    var triggerCount: Int = 0
    var clustered: Bool = false
    var dismissAndRun: ((@escaping @MainActor () -> Void) -> Void)? = nil

    private var agent: AgentFacts { AgentFacts(id: id, model: model) }

    var body: some View {
        let isArchived = model.archivedSessions.contains(id)
        let pinned = !isArchived && agent.pinned
        let canRecycle = !recycling && agent.canRecycle(in: model)
        let generation = model.serverGeneration

        Menu {
            if let showTriggersAction {
                Button {
                    showTriggersAction()
                } label: {
                    Label(triggerCount > 0 ? "Triggers (\(triggerCount))" : "Triggers", systemImage: "bell")
                }
                Divider()
            }

            if agent.isSubagent {
                if let parent = agent.parentConversation {
                    let parentTitle = model.summary(parent).map { plain($0.title) }.flatMap { $0.isEmpty ? nil : $0 } ?? "Parent"
                    Button {
                        runAfterDismiss { nav.open(parent) }
                    } label: {
                        Label("Open \(parentTitle)", systemImage: "arrow.up.left")
                    }
                }
            } else {
                if id != model.homeSessionID {
                    Button {
                        let targetID = id
                        if !pinned { nav.keys.invalidateArchiveUndo(sessionID: targetID) }
                        Task { await model.togglePin(targetID, pinned: pinned) }
                    } label: {
                        Label(pinned ? "Unpin" : "Pin", systemImage: pinned ? "pin.slash" : "pin")
                    }
                }
                if agent.boardID(model) != nil && !isArchived {
                    Button {
                        let targetID = id
                        recycling = true
                        Task {
                            defer { recycling = false }
                            await AgentFacts.recycleIfIdle(targetID, model: model, generation: generation)
                            guard generation == model.serverGeneration else { return }
                            if let dismissAndRun, model.summary(targetID) == nil || nav.active != targetID {
                                dismissAndRun {}
                            }
                        }
                    } label: {
                        Label("Recycle", systemImage: "arrow.2.circlepath")
                    }
                    .disabled(!canRecycle)
                }
            }

            if let copied = agent.copyableBoardID(model) {
                Button {
                    Pasteboard.string = copied
                } label: {
                    Label("Copy ID", systemImage: "doc.on.doc")
                }
            }

            if !agent.isSubagent && id != model.homeSessionID {
                Divider()
                if isArchived {
                    Button {
                        let targetID = id
                        runAfterDismiss { nav.unarchive(targetID, model: model) }
                    } label: {
                        Label("Unarchive", systemImage: "arrow.up.bin")
                    }
                } else {
                    Button(role: .destructive) {
                        let targetID = id
                        runAfterDismiss { nav.archive(targetID, model: model) }
                    } label: {
                        Label(Cmd.archive.title, systemImage: Cmd.archive.symbol)
                    }
                }
            }
        } label: {
            if clustered {
                Image(systemName: "ellipsis")
                    .font(.system(size: ModalMetrics.iconSize, weight: .semibold))
                    .foregroundStyle(Color.primary)
                    .frame(width: ModalMetrics.buttonSize - 4, height: ModalMetrics.buttonSize - 4)
                    .hitArea(.circle)
            } else {
                Image(systemName: "ellipsis")
                    .font(.system(size: ModalMetrics.iconSize, weight: .semibold))
                    .foregroundStyle(Color.primary)
                    .frame(width: ModalMetrics.buttonSize, height: ModalMetrics.buttonSize)
                    .glassControl(.circle)
            }
        }
        .agentDetailQuietMenu()
        .accessibilityLabel("More")
    }

    private func runAfterDismiss(_ action: @escaping @MainActor () -> Void) {
        if let dismissAndRun { dismissAndRun(action) } else { action() }
    }
}

extension View {
    @ViewBuilder
    func agentDetailQuietMenu() -> some View {
#if os(macOS)
        self.menuStyle(.button).buttonStyle(.plain).menuIndicator(.hidden)
#else
        self.buttonStyle(.plain)
#endif
    }
}
