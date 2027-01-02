import AgentixCore
import SwiftUI
#if os(macOS)
import AppKit
#else
import UIKit
#endif

// MARK: - Agent Detail

struct UnifiedTraceStudioView: View {
    @Environment(AppModel.self) private var model
    @Environment(Nav.self) private var nav
    @Environment(\.dismiss) private var dismiss

    let id: String
    let look: Look
    let state: AgentState
    let liveItems: [Item]
    let wide: Bool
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

    @State private var filter = TraceFilter.all
    @State private var showControls = false
    @State private var stop = TraceStop()

    var body: some View {
        let target = stop.target(id, model: model)
        Group {
            if wide {
                studio
            } else {
                NavigationStack {
                    studio
                        .navigationBarHiddenOnPhone()
                        .navigationDestination(for: Item.self) { item in
                            TraceItemReader(item: item, turn: nil, sessionID: id,
                                            embedded: false, openFile: openFile)
                                .inlineNavigationTitle()
#if os(iOS)
                                .toolbar(.visible, for: .navigationBar)
#endif
                        }
                }
            }
        }
        .confirmationDialog("Stop this turn?", isPresented: Binding(
            get: { stop.pending != nil }, set: { if !$0 { stop.pending = nil } }
        ), titleVisibility: .visible, presenting: stop.pending) { request in
            Button("Stop", role: .destructive) {
                Task { await stop.stop(request, model: model) }
            }
        }
        .onChange(of: target) { _, _ in stop = TraceStop() }
        .alert("Couldn’t stop this turn", isPresented: $stop.failed) {
            Button("OK", role: .cancel) {}
        }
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

    private var openFile: (String) -> Void {
        let generation = model.serverGeneration
        return { path in
            dismissAndRun {
                guard generation == model.serverGeneration else { return }
                nav.openTraceSource(path, session: id)
            }
        }
    }

    private var studio: some View {
        let layout = TraceLayout.build(from: liveItems, working: model.details[id]?.state.working == true)
        return VStack(spacing: 0) {
            studioHeader(errors: layout.errorCount)
            Divider()
            TraceExplorerView(id: id, splitMode: wide, jump: jump, openFile: openFile,
                              filter: $filter, showControls: $showControls, layout: layout)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .background(Color.paper)
    }

    private func studioHeader(errors: Int) -> some View {
        let agent = facts
        let canEdit = !agent.isSubagent
        let address = agent.boardID(model).map { "@" + $0 }
        let modelLabel = TraceContentPresentation.firstNonblank(info?.modelName, info?.model, model.summary(id)?.model)
            .map(TraceContentPresentation.modelTitle)
        let signals = self.signals
        let count = signals.badgeCount

        return ModalInspectorHeader {
            HStack(spacing: wide ? 10 : 6) {
                Button {
                    let target = agent.pickerTarget
                    dismissAndRun { nav.keys.picking = target }
                } label: {
                    AgentIcon(look: look, size: wide ? ui(32) : 28, state: state).hitArea(.circle)
                }
                .buttonStyle(.plain)
                .disabled(!canEdit)

                VStack(alignment: .leading, spacing: 2) {
                    Button {
                        dismissAndRun { nav.keys.renaming = id }
                    } label: {
                        Text(agent.name)
                            .font(.ui(size: 14.5, weight: .semibold))
                            .foregroundStyle(Color.primary)
                            .lineLimit(1)
                    }
                    .buttonStyle(.plain)
                    .disabled(!canEdit)
                    let subtitle = [address, modelLabel, state.traceLabel.localized].compactMap { $0 }.joined(separator: "  ")
                    HStack(spacing: wide ? 9 : 4) {
                        if let address { Text(verbatim: address).truncationMode(.middle) }
                        if let modelLabel {
                            Text(verbatim: wide ? modelLabel : ComposerTextHelpers.shortModelTitle(modelLabel))
                        }
                        Text(state.traceLabel.localized).layoutPriority(1)
                    }
                    .font(.ui(size: wide ? 11.5 : 11))
                    .foregroundStyle(Color.ink2)
                    .lineLimit(1)
                    .minimumScaleFactor(0.9)
                    .accessibilityElement(children: .combine)
                    .accessibilityLabel(subtitle)
                    .help(subtitle)
                }
            }
        } trailing: {
            HStack(spacing: wide ? 8 : 5) {
                if errors > 0 {
                    Button {
                        filter = filter == .errors ? .all : .errors
                        showControls = false
                        Haptics.selection()
                    } label: {
                        HStack(spacing: 5) {
                            Image(systemName: "exclamationmark.circle").foregroundStyle(Color.red)
                            if wide { Text("Errors only") }
                            Text("\(errors)").foregroundStyle(Color.red).monospacedDigit()
                        }
                        .font(.ui(size: 12, weight: .medium))
                        .foregroundStyle(Color.primary)
                        .padding(.horizontal, wide ? 10 : 7)
                        .frame(height: ModalMetrics.buttonSize)
                        .glassControl(.capsule, tint: filter == .errors ? Color.red.opacity(0.16) : nil)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Errors only, \(errors)")
                    .accessibilityAddTraits(filter == .errors ? .isSelected : [])
                    .help(filter == .errors ? "Show all steps" : "Show errors only")
                }

                ContextRingButton(info: info, infoLoadFailed: infoLoadFailed) {
                    showContextPopover = true
                }
                .inspectorPanel(isPresented: $showContextPopover, wide: wide, width: 490, height: 520) {
                    contextPanel
                }

                // Keep both hit targets in place while counts arrive independently.
                ModalGlassCluster {
                    Button { showTriggersPopover = true } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "bell")
                                .foregroundStyle(signals.hasPausedFailures ? Color.orange : Color.primary)
                                .font(.system(size: ModalMetrics.capsuleIconSize, weight: .medium))
                            if wide && count > 0 {
                                Text("\(count)").font(.ui(size: 12, weight: .medium)).monospacedDigit()
                            }
                        }
                        .foregroundStyle(Color.primary)
                        .padding(.horizontal, 9)
                        .frame(height: ModalMetrics.buttonSize - 4)
                        .hitArea(.capsule)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(count == 0 ? "Triggers" : count == 1 ? "1 trigger" : "\(count) triggers")
                    ModalGlassClusterDivider()
                    AgentDetailMoreMenu(
                        id: id, recycling: $recycling, showControls: $showControls,
                        stop: stop, state: state, jump: $jump, dismissAndRun: dismissAndRun
                    )
                }
                .inspectorPanel(isPresented: $showTriggersPopover, wide: wide, width: 360, height: 360) {
                    TracePanel(title: "Triggers", compact: !wide, close: { showTriggersPopover = false }) {
                        if let next = signals.nextWake {
                            Label("Next wake \(Date(timeIntervalSince1970: next).formatted(date: .abbreviated, time: .shortened))",
                                  systemImage: "clock")
                                .font(.ui(size: 12)).foregroundStyle(Color.ink2)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .padding(.bottom, 8)
                        }
                        TriggersPanel(id: id, info: info, dismissAndRun: { action in
                            showTriggersPopover = false
                            dismissAndRun(action)
                        }, automations: automations, infoLoadFailed: infoLoadFailed)
                    }
                }
                ModalGlassCloseButton { dismiss() }
            }
        }
        .onChange(of: errors) { _, count in
            if count == 0, filter == .errors { filter = .all }
        }
    }

    private var contextPanel: some View {
        let generation = model.serverGeneration
        return TracePanel(title: "Context & Usage", compact: !wide, close: { showContextPopover = false }) {
            VStack(spacing: 16) {
                TrajectoryTimelineView(
                    info: info, liveItems: liveItems, compactMode: !wide, infoLoadFailed: infoLoadFailed,
                    onRetryInfo: retryInfo, window: $window, selectedSlotIdx: $selectedSlotIdx,
                    onSelect: { target in
                        jump = target
                        showContextPopover = false
                        selectedSlotIdx = nil
                    }
                )
                Divider()
                ContextUsagePanel(
                    info: info, infoLoadFailed: infoLoadFailed, onRetryInfo: retryInfo,
                    onRecycle: !recycling && facts.canRecycle(in: model) ? {
                        showContextPopover = false
                        dismissAndRun {
                            Task { await AgentFacts.recycleIfIdle(id, model: model, generation: generation) }
                        }
                    } : nil
                )
            }
        }
    }

    private func retryInfo() {
        infoLoadFailed = false
        infoReloadNonce += 1
    }
}

// MARK: - Quiet Overflow Menu (Pin / Recycle / Copy ID / Archive)

struct AgentDetailMoreMenu: View {
    @Environment(AppModel.self) private var model
    @Environment(Nav.self) private var nav

    let id: String
    @Binding var recycling: Bool
    @Binding var showControls: Bool
    let stop: TraceStop
    let state: AgentState
    @Binding var jump: TraceJump?
    var dismissAndRun: ((@escaping @MainActor () -> Void) -> Void)? = nil

    private var agent: AgentFacts { AgentFacts(id: id, model: model) }

    var body: some View {
        let isArchived = model.archivedSessions.contains(id)
        let pinned = !isArchived && agent.pinned
        let canRecycle = !recycling && agent.canRecycle(in: model)
        let generation = model.serverGeneration

        Menu {
            Button(showControls ? "Hide Step Controls" : "Search, Filter & Jump", systemImage: "magnifyingglass") {
                showControls.toggle()
            }
            if state == .asking || model.details[id]?.state.waitingOnYou == true || model.details[id]?.state.question != nil {
                Button("Open Chat", systemImage: "bubble.left") { runAfterDismiss { nav.open(id) } }
            } else if state.isBusy {
                Button("Jump to Live", systemImage: "arrow.down.to.line") { jump = TraceJump(.live) }
            }
            if let target = stop.target(id, model: model) {
                Button(role: .destructive) {
                    stop.pending = target
                } label: {
                    Label(stop.stopping ? "Stopping…" : "Stop", systemImage: "stop.circle")
                }
                .disabled(stop.stopping)
            }
            Divider()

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
            Image(systemName: "ellipsis")
                .font(.system(size: ModalMetrics.iconSize, weight: .semibold))
                .foregroundStyle(Color.primary)
                .frame(width: ModalMetrics.buttonSize - 4, height: ModalMetrics.buttonSize - 4)
                .hitArea(.circle)
        }
        .agentDetailQuietMenu()
        .accessibilityLabel("More")
    }

    private func runAfterDismiss(_ action: @escaping @MainActor () -> Void) {
        if let dismissAndRun { dismissAndRun(action) } else { action() }
    }
}

extension View {
    /// On a phone these panels have no anchor. Present a sheet directly so a late
    /// percentage can resize the header without retaining old popover bounds.
    @ViewBuilder
    fileprivate func inspectorPanel<Panel: View>(
        isPresented: Binding<Bool>, wide: Bool, width: CGFloat, height: CGFloat,
        @ViewBuilder panel: @escaping () -> Panel
    ) -> some View {
        if wide {
            fixedSize().popover(isPresented: isPresented, arrowEdge: .top) {
                panel().frame(width: width, height: height)
            }
        } else {
            fixedSize().sheet(isPresented: isPresented, content: panel)
        }
    }

    @ViewBuilder
    func agentDetailQuietMenu() -> some View {
#if os(macOS)
        self.menuStyle(.button).buttonStyle(.plain).menuIndicator(.hidden)
#else
        self.buttonStyle(.plain)
#endif
    }
}
