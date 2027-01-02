import AgentixCore
import SwiftUI

/// The list endpoint abbreviates saved thoughts and omits edit arguments and tool output.
/// Fetch only rows that need those fields as they enter the lazy stack.
private struct TracePreview<Content: View>: View {
    @Environment(AppModel.self) private var model
    @Environment(TraceDetailIndex.self) private var traceIndex
    let session: String
    let item: Item
    let needsDetail: Bool
    @ViewBuilder let content: (Item) -> Content

    private struct Request: Equatable {
        let generation: Int
        let session: String
        let preview: Item
    }

    @State private var result: (Request, Item)?

    var body: some View {
        let key = Request(generation: model.serverGeneration, session: session, preview: item)
        content(result.flatMap { $0.0 == key ? $0.1 : nil } ?? item)
            .task(id: key) {
                guard needsDetail, item.local == nil, item.live != true, item.tool?.running != true,
                      result?.0 != key,
                      let preview = model.details[session]?.items.last(where: { $0.id == item.id }),
                      TraceContentPresentation.matchesPreview(preview, full: item) else { return }
                guard let full = try? await model.api.item(session, item.id),
                      !Task.isCancelled, model.serverGeneration == key.generation,
                      model.details[session]?.items.last(where: { $0.id == item.id }) == preview,
                      TraceContentPresentation.matchesPreview(preview, full: full) else { return }
                traceIndex.record(full, for: preview, session: session, generation: key.generation)
                result = (key, full)
            }
    }
}

struct TraceProseRow: View {
    let item: Item
    let session: String
    let user: Bool
    let peer: Bool
    let fallback: String

    var body: some View {
        let thought = item.kind == "thought"
        TracePreview(session: session, item: item, needsDetail: thought) { step in
            HStack(alignment: .firstTextBaseline, spacing: 10) {
                VStack(alignment: .leading, spacing: 5) {
                    if thought {
                        Text("Thought").font(.ui(size: 11.5)).foregroundStyle(.secondary)
                    } else if peer {
                        Text(step.sender.map { "@" + $0 } ?? (step.source == "timer" ? "Scheduled".localized : "Wake".localized))
                            .font(.ui(size: 12, weight: .medium)).foregroundStyle(Color.ink2)
                    }
                    let body = step.userMessageText ?? (peer ? StepText.inbox(step.body) : step.body)
                    let text = [step.cite, body].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: "\n\n")
                    Text(MarkdownText.inline(text.isEmpty ? fallback : text))
                        .font(.ui(size: thought ? 13 : 14, weight: user ? .medium : .regular))
                        .foregroundStyle(thought ? Color.ink2 : Color.primary)
                        .lineSpacing(3)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                if let ts = step.ts, ts > 0 {
                    Text(clockHM(ts)).font(.ui(size: 11)).monospacedDigit()
                        .foregroundStyle(.secondary).fixedSize()
                }
            }
            .padding(.leading, thought || user ? 12 : 4)
            .padding(.trailing, user ? 12 : 4)
            .padding(.vertical, user ? 10 : 6)
            .background(user ? Color(platform: PlatformColor.userBubbleBg).opacity(0.7) : Color.clear,
                        in: .rect(cornerRadius: Corner.tile))
            .overlay(alignment: .leading) {
                if thought { Rectangle().fill(Color.line).frame(width: 2) }
            }
        }
    }
}

struct TraceToolPreview: View {
    let item: Item
    let session: String
    let selected: Bool

    var body: some View {
        let failed = TraceFilter.isError(item)
        let needsDetail = item.kind == "tool" && (item.tool?.args == nil || (failed && item.tool?.output == nil))
        TracePreview(session: session, item: item, needsDetail: needsDetail) { step in
            let overview = TraceContentPresentation.overview(for: step)
            VStack(alignment: .leading, spacing: 0) {
                if failed {
                    failure(step, overview: overview)
                } else if case .edit(let edit) = overview {
                    editHeader(edit.path ?? "Patch", edit: edit)
                    Divider()
                    ForEach(Array(edit.preview.enumerated()), id: \.offset) { _, line in
                        TraceDiffLine(line: line, compact: true)
                    }
                } else if case .write(let path, _) = overview {
                    editHeader(path, edit: nil)
                } else {
                    editHeader(StepText.inspectorLine(step, running: false), edit: nil)
                }
            }
            .font(.ui(size: 12))
            .clipShape(.rect(cornerRadius: Corner.tile))
            .overlay(RoundedRectangle(cornerRadius: Corner.tile).strokeBorder(Color.cardHairline, lineWidth: 1))
        }
    }

    private func editHeader(_ path: String, edit: TraceContentPresentation.Edit?) -> some View {
        HStack(spacing: 6) {
            Image(systemName: "pencil").foregroundStyle(Color.ink2)
            Text(verbatim: path).font(.system(size: 12, design: .monospaced))
                .lineLimit(1).truncationMode(.middle)
            if let edit {
                Text("+\(edit.added)").foregroundStyle(Color.green).fixedSize()
                Text("−\(edit.removed)").foregroundStyle(Color.red).fixedSize()
            }
            Spacer(minLength: 0)
            Text(selected ? "Inspecting →" : edit == nil ? "Inspect ›" : "Inspect diff ›")
                .foregroundStyle(Color.accentColor).fixedSize()
        }
        .padding(10)
        .background(Color.bubble.opacity(0.65))
    }

    private func failure(_ step: Item, overview: TraceContentPresentation.Overview?) -> some View {
        let detail = TraceWireProperties.failureDetail(for: step)
        let label: String = {
            if case .command(let command) = overview { return command.source }
            return step.tool == nil ? "Error" : StepText.inspectorLine(step, running: false)
        }()
        return VStack(spacing: 0) {
            HStack(spacing: 7) {
                Image(systemName: "exclamationmark.circle").foregroundStyle(Color.red)
                Text(verbatim: label).font(.system(size: 12, design: .monospaced)).lineLimit(1)
                Spacer(minLength: 0)
                if let code = detail.exit {
                    Text("Exit \(code)").fontWeight(.medium).foregroundStyle(Color.red).fixedSize()
                }
                if let secs = step.tool?.secs { Text(StepText.duration(secs)).foregroundStyle(Color.ink2).fixedSize() }
                if let ts = step.ts { Text(clockHM(ts)).foregroundStyle(Color.ink2).fixedSize() }
            }
            .padding(10)
            .background(Color.red.opacity(0.07))
            Divider()
            HStack {
                Text(verbatim: TraceContentPresentation.diagnostic(detail.message))
                    .font(.system(size: 11.5, design: .monospaced))
                    .lineLimit(1).foregroundStyle(Color.ink2)
                Spacer(minLength: 0)
                Text(selected ? "Inspecting →" : "Inspect →").foregroundStyle(Color.accentColor).fixedSize()
            }
            .padding(10)
        }
    }
}
