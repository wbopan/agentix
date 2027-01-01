import AgentixCore
import SwiftUI

@MainActor
extension Nav {
    func openTraceSource(_ path: String, session: String) {
        // Resolve the file on the inspected session's machine even when a different
        // conversation owns the pane. HTML edits open as code.
        let machine = API.machine(of: session)
        let ref = FileRef(path: path, machine: machine, forceSource: true)
        openFile(ref, in: machine == nil ? session : active ?? session)
    }
}

struct TraceOverviewContent: View {
    @Environment(AppModel.self) private var model
    let item: Item
    let content: TraceContentPresentation.Overview
    let openFile: ((String) -> Void)?
    let directory: String?
    @State private var showDetails = false

    @ViewBuilder
    private func fileLabel(_ path: String) -> some View {
        if let openFile, let full = TraceContentPresentation.sourcePath(path, directory: directory) {
            Button { openFile(full) } label: {
                Text(verbatim: path).lineLimit(1).truncationMode(.middle)
                    .foregroundStyle(Color.accentColor)
            }
            .buttonStyle(.borderless)
            .help(full)
        } else {
            Text(verbatim: path).textSelection(.enabled)
        }
    }

    private var separateFailure: String? {
        if case .command = content { return nil }
        guard TraceFilter.isError(item), let output = item.tool?.output, !output.isEmpty else { return nil }
        return output
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            if TraceFilter.isError(item), item.kind != "error" {
                Label(item.local == "failed" ? "Not sent" : "Tool failed", systemImage: "exclamationmark.circle")
                    .font(.ui(size: 13, weight: .medium))
                    .foregroundStyle(Color.red)
            }
            if let separateFailure {
                TraceOutputBlock(label: "Error", text: separateFailure, preferTail: true)
            }
            switch content {
            case .prose(let title, let audience, let body):
                if let audience {
                    model.agentText(audience, size: 13).agentSpans()
                        .font(.ui(size: 13)).foregroundStyle(Color.ink2)
                }
                if let title {
                    Text(title).font(.ui(size: 15, weight: .semibold)).textSelection(.enabled)
                }
                MarkdownText(text: body, size: 14)
                if let seq = item.seq {
                    Text("#\(seq)").font(.ui(size: 11)).foregroundStyle(Color.ink2)
                }
            case .command(let command):
                if let location = command.location {
                    Text(location).font(.system(size: 12, design: .monospaced))
                        .foregroundStyle(Color.ink2).textSelection(.enabled)
                }
                TraceOutputBlock(label: "Command", text: command.source)
                if let code = command.exit {
                    Text("Exit \(code)")
                        .font(.ui(size: 12, weight: .medium)).monospacedDigit()
                        .foregroundStyle(code == 0 ? Color.green : Color.red)
                        .padding(.horizontal, 9).padding(.vertical, 4)
                        .background(Color.pillFill, in: Capsule())
                }
                if !command.stderr.isEmpty {
                    TraceOutputBlock(label: "Standard error", text: command.stderr, preferTail: true)
                }
                if !command.stdout.isEmpty {
                    TraceOutputBlock(label: "Output", text: command.stdout,
                                     preferTail: TraceFilter.isError(item) || (command.exit ?? 0) != 0)
                }
            case .write(let path, let content):
                fileLabel(path).font(.ui(size: 13, weight: .medium))
                TraceOutputBlock(label: "Requested content", text: content)
            case .edit(let edit):
                HStack {
                    if let path = edit.path { fileLabel(path) }
                    Spacer(minLength: 4)
                    Text("+\(edit.added)").foregroundStyle(Color.green)
                    Text("−\(edit.removed)").foregroundStyle(Color.red)
                }
                .font(.ui(size: 13, weight: .medium)).monospacedDigit()
                TraceDiffView(edit: edit)
            case .error(let error):
                let headline = error.split(maxSplits: 1, whereSeparator: \.isNewline).first.map(String.init) ?? "Error"
                Label(headline, systemImage: "exclamationmark.circle")
                    .foregroundStyle(Color.red)
                    .font(.ui(size: 14, weight: .medium))
                    .textSelection(.enabled)
                if headline != error {
                    DisclosureGroup("Details", isExpanded: $showDetails) {
                        TraceOutputBlock(label: "Error", text: error, preferTail: true)
                    }
                    .font(.ui(size: 13))
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

private struct TraceOutputBlock: View {
    let label: String
    let text: String
    var preferTail = false
    @State private var expanded = false
    @State private var swapped = false

    var body: some View {
        let count = TraceContentPresentation.logicalLineCount(of: text)
        let long = count > 40 || text.utf8.count > 6_000
        let tail = preferTail != swapped
        VStack(alignment: .leading, spacing: 7) {
            HStack(spacing: 8) {
                Text(label).fontWeight(.medium)
                if count > 1 { Text("\(count) lines").monospacedDigit() }
                Spacer(minLength: 0)
                if long {
                    if !expanded {
                        Button(tail ? "Start" : "End") { swapped.toggle() }
                    }
                    Button(expanded ? "Less" : "Show all") { expanded.toggle() }
                }
                Button {
                    Pasteboard.string = text
                    Haptics.copied()
                } label: {
                    Image(systemName: "doc.on.doc").frame(width: 24, height: 24).hitArea(.circle)
                }
                .accessibilityLabel("Copy \(label)")
            }
            .buttonStyle(.borderless)
            .font(.ui(size: 12))
            .foregroundStyle(Color.ink2)
            Text(verbatim: long && !expanded ? preview(tail: tail) : text)
                .font(.system(size: 12, design: .monospaced))
                .lineSpacing(2)
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(10)
                .background(Color.bubble.opacity(0.65), in: .rect(cornerRadius: Corner.row))
        }
    }

    private func preview(tail: Bool) -> String {
        let chunk = tail ? text.suffix(4_000) : text.prefix(4_000)
        let lines = chunk.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline)
        return tail ? "…\n" + lines.suffix(32).joined(separator: "\n")
                    : lines.prefix(32).joined(separator: "\n") + "\n…"
    }
}

private struct TraceDiffView: View {
    typealias Line = TraceContentPresentation.Edit.Line
    let edit: TraceContentPresentation.Edit
    @State private var expanded = Set<Int>()

    private var rows: [(index: Int, hidden: Int)] {
        var result: [(Int, Int)] = []
        var i = 0
        while i < edit.lines.count {
            var end = i
            while end < edit.lines.count, case .context = edit.lines[end] { end += 1 }
            if end - i > 8, !expanded.contains(i + 3) {
                for n in i..<(i + 3) { result.append((n, 0)) }
                result.append((i + 3, end - i - 6))
                i = end - 3
            }
            if end == i { end += 1 }
            for n in i..<end { result.append((n, 0)) }
            i = end
        }
        return result
    }

    var body: some View {
        LazyVStack(alignment: .leading, spacing: 0) {
            ForEach(rows, id: \.index) { row in
                if row.hidden > 0 {
                    Button("Show \(row.hidden) unchanged lines") { expanded.insert(row.index) }
                        .buttonStyle(.borderless)
                        .font(.ui(size: 12))
                        .padding(8)
                } else {
                    line(edit.lines[row.index])
                }
            }
        }
        .background(Color.pillFill, in: .rect(cornerRadius: Corner.row))
        .clipShape(.rect(cornerRadius: Corner.row))
    }

    private func line(_ line: Line) -> some View {
        let (text, color): (String, Color) = switch line {
        case .addition(let s): ("+ " + s, .green)
        case .removal(let s): ("- " + s, .red)
        case .context(let s): ("  " + s, .clear)
        case .header(let s): (s, .secondary)
        }
        return Text(verbatim: text)
            .font(.system(size: 12, design: .monospaced))
            .textSelection(.enabled)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 8)
            .padding(.vertical, 2)
            .background(color.opacity(0.12))
    }
}
