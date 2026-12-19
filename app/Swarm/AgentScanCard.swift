import AgentixCore
import SwiftUI
#if os(macOS)
import AppKit
#else
import UIKit
#endif

/// Active tab inside the on-demand Agent Detail sheet (used on compact iPhone; wide Mac/iPad uses
/// the unified Trace Studio where timeline and steps appear together on one large canvas).
enum AgentDetailTab: String, CaseIterable, Hashable {
    case status
    case steps
}


extension Notification.Name {
    static let openConversationFromDetail = Notification.Name("agentix.openConversationFromDetail")
}

// MARK: - Compact Status Tab (`AgentScanCard` for iPhone)

struct AgentScanCard: View {
    @Environment(AppModel.self) private var model
    @Environment(Nav.self) private var nav
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    let id: String
    let look: Look
    let state: AgentState
    var wideLayout: Bool = false
    var dismissAndRun: ((@escaping @MainActor () -> Void) -> Void)? = nil

    @State private var info: SessionInfo?
    @State private var copiedID = false
    @State private var recycling = false
    @State private var window: TimelineWindow = .h24
    @State private var granularity: SpendGranularity = .m15
    @State private var selectedSlotIdx: Int? = nil

    private var facts: AgentFacts { AgentFacts(id: id, model: model) }
    private var liveItems: [Item] { model.details[id]?.items ?? [] }

    init(
        id: String,
        look: Look,
        state: AgentState,
        wideLayout: Bool = false,
        dismissAndRun: ((@escaping @MainActor () -> Void) -> Void)? = nil
    ) {
        self.id = id
        self.look = look
        self.state = state
        self.wideLayout = wideLayout
        self.dismissAndRun = dismissAndRun
        _info = State(initialValue: AgentCardInfoCache.get(id))
    }

    var body: some View {
        let _ = Perf.count("body.AgentScanCard")
        let agent = facts
        VStack(alignment: .leading, spacing: 0) {
            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    headerRow(agent)
                    TrajectoryTimelineView(
                        info: info,
                        liveItems: liveItems,
                        compactMode: true,
                        window: $window,
                        granularity: $granularity,
                        selectedSlotIdx: $selectedSlotIdx
                    )
                    ContextAndTriggersPanel(id: id, info: info, dismissAndRun: dismissAndRun)
                }
                .padding(.horizontal, 18)
                .padding(.top, 12)
                .padding(.bottom, 18)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)

            Rectangle()
                .fill(Color.cardHairline)
                .frame(height: 0.5)

            AgentActionDock(
                id: id,
                state: state,
                compact: true,
                copiedID: $copiedID,
                recycling: $recycling,
                dismissAndRun: dismissAndRun
            )
            .padding(.horizontal, 16)
            .padding(.vertical, 14)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .task(id: "\(id)|\(state.isBusy)") {
            await loadInfo(id: id, isBusy: state.isBusy, model: model) { fresh in
                withAnimation(Motion.slow) { info = fresh }
            }
        }
    }

    private func headerRow(_ agent: AgentFacts) -> some View {
        let canEdit = !agent.isSubagent
        let costLine = formattedCostHeadline(info)
        let hitLine = formattedCacheHit(info)
        let modelLabel = formattedModelName(info: info, fallback: model.summary(id)?.model)
        let liveLabel = state.label

        return HStack(alignment: .center, spacing: 12) {
            HStack(alignment: .center, spacing: 11) {
                Button {
                    guard canEdit else { return }
                    let target = agent.pickerTarget
                    runAfterDismiss { nav.keys.picking = target }
                } label: {
                    AgentIcon(look: look, size: 40, state: state).hitArea(.circle)
                }
                .buttonStyle(.plain)
                .disabled(!canEdit)

                VStack(alignment: .leading, spacing: 2) {
                    Button {
                        guard canEdit else { return }
                        let targetID = id
                        runAfterDismiss { nav.keys.renaming = targetID }
                    } label: {
                        Text(agent.name)
                            .font(.ui(size: 16.5, weight: .semibold))
                            .foregroundStyle(Color.primary)
                            .lineLimit(1)
                    }
                    .buttonStyle(.plain)
                    .disabled(!canEdit)

                    HStack(spacing: 6) {
                        if let modelLabel { Text(modelLabel) }
                        Text(liveLabel)
                    }
                    .font(.ui(size: 12))
                    .foregroundStyle(Color(.tertiaryLabel))
                    .lineLimit(1)
                }
            }
            .frame(minWidth: 0, maxWidth: .infinity, alignment: .leading)

            VStack(alignment: .trailing, spacing: 2) {
                Text(costLine.amount)
                    .font(.ui(size: 19.5, weight: .semibold))
                    .monospacedDigit()
                    .foregroundStyle(Color.primary)
                HStack(spacing: 6) {
                    Text(costLine.window)
                    if let hitLine { Text(hitLine) }
                }
                .font(.ui(size: 11))
                .monospacedDigit()
                .foregroundStyle(Color(.tertiaryLabel))
            }
            .fixedSize(horizontal: true, vertical: false)
        }
    }

    private func runAfterDismiss(_ action: @escaping @MainActor () -> Void) {
        if let dismissAndRun { dismissAndRun(action) } else { action() }
    }
}


// MARK: - Unified Entry Sheet (Mac/iPad Proposal A Large Studio + iPhone Two-Tab Sheet)

struct AgentCardSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(Nav.self) private var nav
    @Environment(\.dismiss) private var dismiss
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass

    let id: String
    var initialTab: AgentDetailTab = .status
    let scheduleAfterDismiss: (@escaping @MainActor () -> Void) -> Void

    @State private var tab: AgentDetailTab
    @State private var selectedDetent: PresentationDetent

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
    private var stepCount: Int {
        (model.details[id]?.items ?? []).filter { $0.isStep }.count
    }

    init(
        id: String,
        initialTab: AgentDetailTab = .status,
        scheduleAfterDismiss: @escaping (@escaping @MainActor () -> Void) -> Void
    ) {
        self.id = id
        self.initialTab = initialTab
        self.scheduleAfterDismiss = scheduleAfterDismiss
        _tab = State(initialValue: initialTab)
        _selectedDetent = State(initialValue: initialTab == .steps ? .large : .fraction(0.86))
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
        .background {
            Button("Close") { dismiss() }
                .keyboardShortcut(.cancelAction)
                .hidden()
        }
    }

    private var compactPhoneSheet: some View {
        NavigationStack {
            VStack(spacing: 0) {
                if tab == .steps {
                    compactStepsHeader
                } else {
                    Picker("Detail View", selection: $tab) {
                        Text("Status").tag(AgentDetailTab.status)
                        Text(stepCount > 0 ? "Steps (\(stepCount))" : "Steps").tag(AgentDetailTab.steps)
                    }
                    .pickerStyle(.segmented)
                    .labelsHidden()
                    .padding(.horizontal, 18)
                    .padding(.top, 18)
                    .padding(.bottom, 4)
                }

                Group {
                    if tab == .status {
                        AgentScanCard(
                            id: id,
                            look: look,
                            state: state,
                            wideLayout: false,
                            dismissAndRun: { action in
                                scheduleAfterDismiss(action)
                                dismiss()
                            }
                        )
                    } else {
                        TraceExplorerView(id: id, splitMode: false)
                    }
                }
                .animatedSwap(tab, animation: Motion.quick)
            }
            .background(Color.paper)
            .navigationBarBackButtonHidden(true)
            .navigationBarHiddenOnPhone()
            .navigationDestination(for: Item.self) { item in
                TraceItemReader(
                    item: item,
                    turn: nil,
                    sessionID: id,
                    searchQuery: "",
                    embedded: false
                )
                .environment(model)
                .inlineNavigationTitle()
#if os(iOS)
                .toolbar(.visible, for: .navigationBar)
#endif
            }
        }
        .onChange(of: tab) { _, next in
            withAnimation(Motion.slow) {
                selectedDetent = next == .steps ? .large : .fraction(0.86)
            }
        }
    }

    private var compactStepsHeader: some View {
        VStack(spacing: 9) {
            HStack(spacing: 9) {
                AgentIcon(look: look, size: 26, state: state)
                Text(facts.name)
                    .font(.ui(size: 15, weight: .semibold))
                    .foregroundStyle(Color.primary)
                    .lineLimit(1)
                if stepCount > 0 {
                    Text("\(stepCount) steps")
                        .font(.ui(size: 12))
                        .monospacedDigit()
                        .foregroundStyle(Color(.tertiaryLabel))
                        .lineLimit(1)
                }
                Spacer(minLength: 6)
                Button { dismiss() } label: {
                    Image(systemName: "xmark")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(Color.ink2)
                        .frame(width: 28, height: 28)
                        .background(Color.pillFill, in: Circle())
                        .hitArea(.circle)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Close")
            }

            Picker("Detail View", selection: $tab) {
                Text("Status").tag(AgentDetailTab.status)
                Text(stepCount > 0 ? "Steps (\(stepCount))" : "Steps").tag(AgentDetailTab.steps)
            }
            .pickerStyle(.segmented)
            .labelsHidden()
        }
        .padding(.horizontal, 16)
        .padding(.top, 16)
        .padding(.bottom, 8)
    }
}

// MARK: - Window-Adaptive Large Sheet Sizing (Mac & Regular iPad)

#if os(macOS)
/// The Mac's Agent Detail sheet: most of the window it opens over, within limits.
@MainActor
private func desktopStudioTargetSize() -> CGSize {
    let win = (NSApp.keyWindow ?? NSApp.mainWindow)?.contentLayoutRect.size ?? CGSize(width: 1440, height: 900)
    let targetW = min(max(1140, win.width - 112), 1380)
    let targetH = min(max(720, win.height - 72), 880)
    return CGSize(width: targetW.rounded(), height: targetH.rounded())
}
#endif

private struct AgentDetailSheetSizing: ViewModifier {
    let isWideDesktop: Bool
    @Binding var selectedDetent: PresentationDetent

    @ViewBuilder
    func body(content: Content) -> some View {
#if os(macOS)
        let target = desktopStudioTargetSize()
        content
            .frame(minWidth: 1120, idealWidth: target.width, minHeight: 700, idealHeight: target.height)
            .presentationSizing(.fitted)
#else
        if isWideDesktop {
            content
                .frame(minWidth: 940, idealWidth: 1120, minHeight: 660, idealHeight: 780)
                .presentationSizing(.fitted)
        } else {
            content
                .presentationDetents([.fraction(0.86), .large], selection: $selectedDetent)
                .presentationDragIndicator(.visible)
        }
#endif
    }
}
