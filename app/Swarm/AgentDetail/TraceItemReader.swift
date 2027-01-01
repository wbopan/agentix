import AgentixCore
import SwiftUI
#if os(macOS)
import AppKit
#else
import UIKit
#endif

// MARK: - Preview Helpers

/// Bounded raw head before stripping inbox boilerplate so 50 KB seeds never run prefix regexes
/// across the whole body just to render a `.lineLimit(1)` row.
func boundedInboxPreview(_ body: String, maxChars: Int = 240) -> String {
    let rawHead: String
    if let cut = body.index(body.startIndex, offsetBy: max(1024, maxChars * 4), limitedBy: body.endIndex) {
        rawHead = String(body[..<cut])
    } else {
        rawHead = body
    }
    return plainPreview(StepText.inbox(rawHead), maxChars: maxChars)
}

/// Prepare only what the reader opens. In particular, a long shell result should not be
/// decoded and flattened to populate an invisible Fields tab, or diffed on every resize.
@MainActor
private final class PreparedTraceItem {
    let item: Item
    init(_ item: Item) { self.item = item }
    lazy var overview = TraceContentPresentation.overview(for: item, stripInbox: StepText.inbox)
    lazy var fields = TraceWireProperties.partition(item: item, stripInbox: StepText.inbox)
    lazy var raw = TraceWireProperties.itemJSON(for: item)
    lazy var fieldsJSON = TraceWireProperties.rawJSONString(for: item, stripInbox: StepText.inbox)
}

extension StepText {
    /// A legacy summary can already contain the verb that the default label prepends.
    static func inspectorLine(_ item: Item, running: Bool) -> String {
        guard let tool = item.tool else { return TraceWireProperties.displayName(for: item) }
        let line = StepText.line(item, running: running)
        if let summary = tool.summary, let verb = tool.verb?.isEmpty == false ? tool.verb : tool.name,
           summary.hasPrefix(verb + " "), line == verb + " " + summary {
            return summary
        }
        return line
    }
}

// MARK: - Step reader

struct TraceItemReader: View {
    @Environment(AppModel.self) private var model
    @Environment(TraceFailureIndex.self) private var failures: TraceFailureIndex?
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    let item: Item
    let turn: TraceTurn?
    let sessionID: String
    let embedded: Bool
    var openFile: ((String) -> Void)?

    private enum ViewMode: String, CaseIterable, Identifiable {
        case overview = "Overview"
        case fields = "Fields"
        case raw = "Raw"
        var id: String { rawValue }
    }

    private struct Source: Equatable {
        let generation: Int
        let session: String
        let id: String
        let ord: Double
        let ts: Double?
        let kind: String
        let tool: String?

        func matches(_ step: Item) -> Bool {
            id == step.id && ord == step.ord && ts == step.ts && kind == step.kind && tool == step.tool?.name
        }
    }

    private struct Request: Equatable {
        let source: Source
        let retry: Int
        let status: String?
        let live: Bool
        let hasDuration: Bool
    }

    @State private var fullItem: (source: Source, value: Item)?
    @State private var requestID: UUID?
    @State private var incomplete = false
    @State private var retry = 0
    @State private var mode: ViewMode = .overview
    @State private var showMoreFields = false
    @State private var expandedIDs: Set<String> = []
    @State private var copied = false
    @State private var viewportSize: CGSize = .zero
    @State private var cached: PreparedTraceItem?

    /// Follows live session updates for `item.id` so both desktop split-pane and iPhone
    /// pushed snapshots stay current when a running tool streams or finishes.
    private var liveItem: Item {
        model.details[sessionID]?.items.last(where: { $0.id == item.id }) ?? item
    }

    private var activeItem: Item {
        let live = liveItem
        guard fullItem?.source == source, let full = fullItem?.value, full.id == live.id else { return live }
        // While live-streaming or running, prefer live status/output and only borrow richer args.
        if live.live == true || live.tool?.running == true {
            if var mergedTool = live.tool, mergedTool.args == nil, let fullArgs = full.tool?.args {
                mergedTool.args = fullArgs
                var merged = live
                merged.tool = mergedTool
                return merged
            }
            return live
        }
        // Once completed, ignore any stale running/live snapshot fetched before completion.
        if full.live == true || full.tool?.running == true {
            return live
        }
        return full
    }

    private var source: Source {
        let step = liveItem
        return Source(generation: model.serverGeneration, session: sessionID, id: step.id,
                      ord: step.ord, ts: step.ts, kind: step.kind, tool: step.tool?.name)
    }

    private var fetchKey: Request {
        let live = liveItem
        return Request(source: source, retry: retry, status: live.tool?.status,
                       live: live.live == true, hasDuration: live.tool?.secs != nil)
    }

    private var displayTitle: String { TraceWireProperties.displayName(for: activeItem) }
    private var isLive: Bool { activeItem.kind == "tool" && activeItem.tool?.running == true && !StepText.waits(activeItem) }
    private var isError: Bool { TraceFilter.isError(activeItem) }

    var body: some View {
        let current = activeItem
        let prepared = cached.flatMap { $0.item == current ? $0 : nil } ?? PreparedTraceItem(current)

        VStack(spacing: 0) {
            if embedded {
                desktopHeader(current: current)
                Rectangle().fill(Color.cardHairline).frame(height: 0.5)
            } else {
                phoneMetaSubbar(current: current)
                Rectangle().fill(Color.cardHairline).frame(height: 0.5)
            }

            if incomplete {
                HStack {
                    Text("Couldn’t load the full step. Showing the preview.")
                    Spacer(minLength: 6)
                    Button("Retry") { retry += 1 }.buttonStyle(.borderless)
                }
                .font(.caption).foregroundStyle(Color.ink2)
                .padding(.horizontal, embedded ? 18 : 16)
                .padding(.top, 9)
            }

            ScrollView {
                if mode == .raw {
                    Text(verbatim: prepared.raw)
                        .font(.system(size: 11.7, design: .monospaced))
                        .foregroundStyle(Color.primary)
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(14)
                        .background(Color.bubble.opacity(0.65), in: .rect(cornerRadius: Corner.row))
                        .padding(.horizontal, embedded ? 18 : 16)
                        .padding(.vertical, 12)
                } else if mode == .overview, let presentation = prepared.overview {
                    TraceOverviewContent(
                        item: current, content: presentation, openFile: openFile,
                        directory: current.tool?.cwd ?? model.details[sessionID]?.state.cwd ?? model.summary(sessionID)?.cwd
                    )
                        .padding(.horizontal, embedded ? 18 : 16)
                        .padding(.vertical, 14)
                        .id(current.id)
                } else {
                    let partitioned = prepared.fields
                    LazyVStack(alignment: .leading, spacing: 0) {
                        ForEach(Array(partitioned.primary.enumerated()), id: \.element.id) { idx, prop in
                            propertyRow(prop, item: current, mutedKey: false)
                            if idx < partitioned.primary.count - 1 {
                                Rectangle().fill(Color.cardHairline).frame(height: 0.5)
                            }
                        }

                        if !partitioned.rest.isEmpty {
                            Rectangle().fill(Color.cardHairline).frame(height: 0.5)
                                .padding(.top, 2)
                            Button {
                                withAnimation(reduceMotion ? nil : Motion.fold) { showMoreFields.toggle() }
                            } label: {
                                HStack(spacing: 7) {
                                    Image(systemName: "chevron.right")
                                        .font(.system(size: 9.5, weight: .semibold))
                                        .foregroundStyle(Color(.tertiaryLabel))
                                        .rotationEffect(.degrees(showMoreFields ? 90 : 0))
                                        .frame(width: 10)
                                    Text(showMoreFields
                                         ? "Hide extra fields"
                                         : "\(partitioned.rest.count) more \(partitioned.rest.count == 1 ? "field" : "fields")")
                                        .font(.ui(size: 11.5, weight: .medium))
                                        .foregroundStyle(Color.ink2)
                                    Spacer(minLength: 0)
                                }
                                .padding(.vertical, 10)
                                .contentShape(.rect)
                            }
                            .buttonStyle(.plain)

                            FoldReveal(isExpanded: showMoreFields) {
                                VStack(alignment: .leading, spacing: 0) {
                                    ForEach(Array(partitioned.rest.enumerated()), id: \.element.id) { idx, prop in
                                        propertyRow(prop, item: current, mutedKey: true)
                                        if idx < partitioned.rest.count - 1 {
                                            Rectangle().fill(Color.cardHairline.opacity(0.7)).frame(height: 0.5)
                                        }
                                    }
                                }
                                .padding(.horizontal, 12)
                                .padding(.vertical, 4)
                                .background(Color.bubble.opacity(0.42), in: .rect(cornerRadius: Corner.row))
                                .padding(.bottom, 8)
                            }
                        }
                    }
                    .padding(.horizontal, embedded ? 18 : 16)
                    .padding(.vertical, 6)
                }
            }
            .id(current.id)
            .onGeometryChange(for: CGSize.self) { $0.size } action: { newSize in
                let w = newSize.width.rounded()
                let h = newSize.height.rounded()
                if abs(viewportSize.width - w) >= 8 || abs(viewportSize.height - h) >= 8 {
                    viewportSize = CGSize(width: w, height: h)
                }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(Color.paper)
        .navigationTitle(embedded ? "" : displayTitle)
        .toolbar {
            if !embedded {
                ToolbarItemGroup(placement: .primaryAction) {
                    modeToggle
                    copyButton(current)
                }
            }
        }
        .onChange(of: current, initial: true) { _, _ in cached = prepared }
        .onChange(of: source) { _, _ in
            mode = .overview
            fullItem = nil
            incomplete = false
            copied = false
            showMoreFields = false
            expandedIDs.removeAll()
        }
        .task(id: fetchKey) {
            let step = liveItem
            let request = fetchKey
            let token = UUID()
            requestID = token
            incomplete = false
            guard step.local == nil else { return }
            do {
                let loaded = try await model.api.item(sessionID, step.id)
                guard !Task.isCancelled, token == requestID, request == fetchKey else { return }
                guard request.source.matches(loaded) else { throw CocoaError(.coderInvalidValue) }
                fullItem = (request.source, loaded)
                failures?.record(loaded, for: step, session: sessionID, generation: request.source.generation)
            } catch {
                guard !Task.isCancelled, token == requestID, request == fetchKey else { return }
                // Only tools and saved thoughts are shortened by the transcript endpoint.
                incomplete = (step.kind == "thought" && step.live != true)
                    || (step.kind == "tool" && step.tool?.args == nil && step.tool?.output == nil)
            }
        }
    }

    private func desktopHeader(current: Item) -> some View {
        HStack(spacing: 10) {
            HStack(spacing: 6) {
                if isLive { NativeSpinner(size: 11) }
                Text(displayTitle)
                    .font(.ui(size: 13, weight: .semibold))
                    .foregroundStyle(isError ? Color.red : Color.primary)
                    .lineLimit(1)
            }
            .layoutPriority(1)

            ViewThatFits(in: .horizontal) {
                HStack(spacing: 7) {
                    if let ts = current.ts, ts > 0 { Text(clockHMS(ts)) }
                    if let secs = current.tool?.secs, secs >= 0 { Text(StepText.duration(secs)) }
                }
                Color.clear.frame(width: 0, height: 0)
            }
            .font(.ui(size: 11))
            .monospacedDigit()
            .foregroundStyle(Color.ink2)
            .lineLimit(1)

            Spacer(minLength: 8)

            modeToggle
            copyButton(current)
        }
        .padding(.horizontal, ui(18))
        .frame(height: ui(39))
        .background(Color.paper)
    }

    private func phoneMetaSubbar(current: Item) -> some View {
        let summary = StepText.inspectorLine(current, running: isLive)
        return HStack(spacing: 8) {
            if current.tool != nil {
                ToolIcon(name: StepText.icon(current), size: 16)
                    .foregroundStyle(Color.ink2)
            }
            Text(summary)
                .font(.ui(size: 11.5, weight: .medium))
                .foregroundStyle(Color.primary)
                .lineLimit(1)
            Spacer(minLength: 6)
            if let secs = current.tool?.secs, secs >= 0 {
                Text(StepText.duration(secs))
                    .font(.ui(size: 11))
                    .monospacedDigit()
                    .foregroundStyle(Color.ink2)
                    .fixedSize()
            } else if let ts = current.ts, ts > 0 {
                Text(clockHM(ts))
                    .font(.ui(size: 11))
                    .monospacedDigit()
                    .foregroundStyle(Color.ink2)
                    .fixedSize()
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 8)
        .background(Color.bubble.opacity(0.55))
    }

    private var modeToggle: some View {
        HStack(spacing: 1) {
            ForEach(ViewMode.allCases) { opt in
                let active = mode == opt
                Button {
                    withAnimation(reduceMotion ? nil : Motion.quick) { mode = opt }
                } label: {
                    Text(opt.rawValue)
                        .lineLimit(1)
                        .font(.ui(size: 10.5, weight: active ? .semibold : .medium))
                        .foregroundStyle(active ? Color.primary : Color.ink2)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 2.5)
                        .background(active ? Color.paper : Color.clear, in: .rect(cornerRadius: Corner.mark))
                        .hitArea(.rect)
                }
                .buttonStyle(.plain)
                .accessibilityAddTraits(active ? .isSelected : [])
            }
        }
        .padding(2)
        .fixedSize(horizontal: true, vertical: false)
        .background(Color.pillFill, in: .rect(cornerRadius: Corner.row))
    }

    private func copyButton(_ current: Item) -> some View {
        Button {
            let prepared = cached.flatMap { $0.item == current ? $0 : nil } ?? PreparedTraceItem(current)
            Pasteboard.string = mode == .fields ? prepared.fieldsJSON : prepared.raw
            Haptics.copied()
            withAnimation(reduceMotion ? nil : Motion.standard) { copied = true }
            Task {
                try? await Task.sleep(for: .milliseconds(1200))
                await MainActor.run { withAnimation(reduceMotion ? nil : Motion.standard) { copied = false } }
            }
        } label: {
            Image(systemName: copied ? "checkmark" : "doc.on.doc")
                .font(.system(size: 11.5, weight: .medium))
                .foregroundStyle(copied ? Color.green : Color.ink2)
                .contentTransition(reduceMotion ? .opacity : .symbolEffect(.replace))
                .frame(width: 26, height: 26)
                .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityLabel(mode == .fields ? "Copy fields as JSON" : "Copy step as JSON")
        .help(mode == .fields ? "Copy fields as JSON" : "Copy step as JSON")
    }

    @ViewBuilder
    private func propertyRow(_ prop: TraceFlatProperty, item: Item, mutedKey: Bool) -> some View {
        switch prop.value {
        case .string(let text) where TraceContentPresentation.isMultiline(text):
            multilinePropertyRow(prop: prop, item: item, text: text, mutedKey: mutedKey)
        case .stringArray(let list) where prop.leafKey.lowercased() == "bubbles" && !list.isEmpty:
            multilinePropertyRow(prop: prop, item: item, text: list.joined(separator: "\n\n"), mutedKey: mutedKey)
        case .structuredArray(let formatted):
            multilinePropertyRow(prop: prop, item: item, text: formatted, mutedKey: mutedKey, forceMono: true)
        default:
            scalarPropertyRow(prop: prop, mutedKey: mutedKey)
        }
    }

    private func scalarPropertyRow(prop: TraceFlatProperty, mutedKey: Bool) -> some View {
        Group {
            if embedded {
                HStack(alignment: .firstTextBaseline, spacing: 12) {
                    dottedKeyLabel(prop, muted: mutedKey)
                        .frame(minWidth: 120, maxWidth: 235, alignment: .leading)
                    scalarValueView(prop)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
            } else {
                VStack(alignment: .leading, spacing: 3) {
                    dottedKeyLabel(prop, muted: mutedKey)
                    scalarValueView(prop)
                }
            }
        }
        .padding(.vertical, 9)
        .contextMenu {
            Button("Copy Value") {
                Pasteboard.string = prop.copyText
                Haptics.copied()
            }
            Button("Copy Key & Value") {
                Pasteboard.string = "\(prop.displayPath): \(prop.copyText)"
                Haptics.copied()
            }
        }
    }

    private func multilinePropertyRow(
        prop: TraceFlatProperty,
        item: Item,
        text: String,
        mutedKey: Bool,
        forceMono: Bool = false
    ) -> some View {
        let style = TraceContentPresentation.style(for: item, property: prop, forceMono: forceMono)
        let isProse = style.isProse
        let isExpanded = expandedIDs.contains(prop.id)
        let clamped: TraceContentPresentation.ClampResult = {
            if style.neverCollapse {
                return TraceContentPresentation.ClampResult(text: text, isClamped: false, lineCount: 0)
            }
            let budget = TraceContentPresentation.clampBudget(
                viewportWidth: Double(viewportSize.width),
                viewportHeight: Double(viewportSize.height),
                embedded: embedded,
                isProse: isProse
            )
            return TraceContentPresentation.clamp(text: text, budget: budget)
        }()
        let needsClamp = clamped.isClamped
        let shownText = (!needsClamp || isExpanded) ? text : clamped.text
        let countLabel = needsClamp
            ? TraceContentPresentation.countLabel(for: text, lineCount: clamped.lineCount)
            : ""

        return VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 8) {
                dottedKeyLabel(prop, muted: mutedKey)
                Spacer(minLength: 4)
                if needsClamp {
                    Text(countLabel)
                        .font(.ui(size: 10.5))
                        .monospacedDigit()
                        .foregroundStyle(Color(.tertiaryLabel))
                    Button {
                        withAnimation(Motion.quick) {
                            if isExpanded { expandedIDs.remove(prop.id) }
                            else { expandedIDs.insert(prop.id) }
                        }
                    } label: {
                        Text(isExpanded ? "Less" : "Show all")
                            .font(.ui(size: 10.5, weight: .medium))
                            .foregroundStyle(Color.ink2)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 1.5)
                            .background(Color.pillFill, in: .rect(cornerRadius: Corner.mark))
                    }
                    .buttonStyle(.plain)
                }
            }

            VStack(alignment: .leading, spacing: 0) {
                Text(shownText)
                    .font(isProse ? .ui(size: 12.8) : .system(size: 11.7, design: .monospaced))
                    .foregroundStyle(Color.primary)
                    .lineSpacing(isProse ? 2.5 : 2)
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 9)

                if needsClamp && !isExpanded {
                    Rectangle().fill(Color.cardHairline).frame(height: 0.5)
                    Button {
                        withAnimation(Motion.quick) {
                            _ = expandedIDs.insert(prop.id)
                        }
                    } label: {
                        HStack(spacing: 5) {
                            Text("Show all (\(countLabel))")
                                .font(.ui(size: 11, weight: .medium))
                                .foregroundStyle(Color.ink2)
                            Spacer(minLength: 0)
                        }
                        .padding(.horizontal, 12)
                        .padding(.vertical, 7)
                        .contentShape(.rect)
                    }
                    .buttonStyle(.plain)
                }
            }
            .background(Color.bubble.opacity(0.65), in: .rect(cornerRadius: Corner.row))
        }
        .padding(.vertical, 10)
        .contextMenu {
            Button("Copy Value") {
                Pasteboard.string = text
                Haptics.copied()
            }
        }
    }

    private func dottedKeyLabel(_ prop: TraceFlatProperty, muted: Bool) -> some View {
        let styled: AttributedString = {
            var out = AttributedString()
            if let ns = prop.namespacePrefix {
                var prefix = AttributedString(ns)
                prefix.foregroundColor = Color(.tertiaryLabel)
                out.append(prefix)
            }
            var leaf = AttributedString(prop.leafKey)
            leaf.foregroundColor = muted ? Color.ink2 : Color.primary
            if !muted {
                leaf.font = .system(size: 11.5, weight: .medium, design: .monospaced)
            }
            out.append(leaf)
            return out
        }()

        return Text(styled)
            .font(.system(size: 11.5, design: .monospaced))
            .lineLimit(1)
            .truncationMode(.middle)
    }

    @ViewBuilder
    private func scalarValueView(_ prop: TraceFlatProperty) -> some View {
        switch prop.value {
        case .string(let s):
            Text(s)
                .font(.system(size: 12, design: .monospaced))
                .foregroundStyle(Color.primary)
                .textSelection(.enabled)
        case .int(let n):
            let isExit = prop.leafKey == "exit_code"
            Text(String(n))
                .font(.system(size: 12, weight: isExit ? .semibold : .regular, design: .monospaced))
                .monospacedDigit()
                .foregroundStyle(isExit ? (n == 0 ? Color.green : Color.red) : Color.tokNumber)
                .textSelection(.enabled)
        case .double(let d):
            Text(String(d))
                .font(.system(size: 12, design: .monospaced))
                .monospacedDigit()
                .foregroundStyle(Color.tokNumber)
                .textSelection(.enabled)
        case .bool(let b):
            Text(b ? "true" : "false")
                .font(.system(size: 12, weight: .medium, design: .monospaced))
                .foregroundStyle(Color.orange)
                .textSelection(.enabled)
        case .null:
            Text("null")
                .font(.system(size: 12, design: .monospaced))
                .italic()
                .foregroundStyle(Color(.tertiaryLabel))
        case .emptyObject:
            Text("{}")
                .font(.system(size: 12, design: .monospaced))
                .foregroundStyle(Color(.tertiaryLabel))
        case .stringArray(let list):
            if list.isEmpty {
                Text("[]")
                    .font(.system(size: 12, design: .monospaced))
                    .foregroundStyle(Color(.tertiaryLabel))
            } else {
                Text(list.joined(separator: ", "))
                    .font(.system(size: 12, design: .monospaced))
                    .foregroundStyle(Color.primary)
                    .textSelection(.enabled)
            }
        case .structuredArray:
            EmptyView()
        }
    }
}
