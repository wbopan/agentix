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

    @State private var selectedDetent: PresentationDetent = .large
    @State private var traceIndex = TraceDetailIndex()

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
    private var liveItems: [Item] {
        traceIndex.applying(to: model.details[id]?.items ?? [], session: id, generation: model.serverGeneration)
    }
    init(
        id: String,
        initialTab: AgentDetailTab = .status,
        scheduleAfterDismiss: @escaping (@escaping @MainActor () -> Void) -> Void
    ) {
        self.id = id
        self.initialTab = initialTab
        self.scheduleAfterDismiss = scheduleAfterDismiss
    }

    var body: some View {
        UnifiedTraceStudioView(id: id, look: look, state: state, liveItems: liveItems, wide: isWideDesktop) { action in
            scheduleAfterDismiss(action)
            dismiss()
        }
        .id(id)
        .task(id: id) { await model.load(id) }
        // A replacement Hub may reuse the session and step identifiers on the phone's navigation stack.
        .onChange(of: model.serverGeneration) { _, _ in dismiss() }
        .environment(model)
        .environment(nav)
        .environment(traceIndex)
        .modifier(AgentDetailSheetSizing(isWideDesktop: isWideDesktop, selectedDetent: $selectedDetent))
    }

}

struct TracePanel<Content: View>: View {
    let title: String
    let compact: Bool
    let close: () -> Void
    @ViewBuilder let content: Content

    var body: some View {
        ScrollView {
            content.padding(16)
        }
        .background(Color.paper.ignoresSafeArea())
        .safeAreaBar(edge: .top, spacing: 0) {
            if compact {
                ModalInspectorHeader {
                    Text(title.localized)
                        .font(.ui(size: ModalMetrics.titleFontSize, weight: .semibold))
                } trailing: {
                    ModalGlassCloseButton(action: close)
                }
            }
        }
        .presentationDetents([.large])
        .presentationDragIndicator(compact ? .visible : .hidden)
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
