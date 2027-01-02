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
            if separateFailure != nil {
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
                TraceConsole(command: command, failed: TraceFilter.isError(item), duration: item.tool?.secs)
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
                Text(label.localized).fontWeight(.medium)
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
                    TraceDiffLine(line: edit.lines[row.index], compact: false).textSelection(.enabled)
                }
            }
        }
        .background(Color.pillFill, in: .rect(cornerRadius: Corner.row))
        .clipShape(.rect(cornerRadius: Corner.row))
    }

}

struct TraceDiffLine: View {
    let line: TraceContentPresentation.Edit.Line
    let compact: Bool

    var body: some View {
        let (text, color): (String, Color) = switch line {
        case .addition(let s): ("+ " + s, .green)
        case .removal(let s): ("- " + s, .red)
        case .context(let s): ("  " + s, .clear)
        case .header(let s): (s, .secondary)
        }
        return Text(verbatim: text)
            .font(.system(size: 12, design: .monospaced))
            .lineLimit(compact ? 1 : nil)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 8)
            .padding(.vertical, 2)
            .background(color.opacity(0.12))
    }
}

private struct TraceConsole: View {
    let command: TraceContentPresentation.Command
    let failed: Bool
    let duration: Double?

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(alignment: .firstTextBaseline, spacing: 7) {
                Text("$").foregroundStyle(.secondary)
                Text(verbatim: command.source).textSelection(.enabled)
            }
            .font(.system(size: 12, weight: .medium, design: .monospaced))
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(12)
            .background(Color.bubble)
            .contextMenu {
                Button("Copy Command") { Pasteboard.string = command.source; Haptics.copied() }
            }
            if let combined = command.combined, !combined.isEmpty {
                TraceConsoleStream(text: combined, name: "Output", tail: failed)
            }
            if let stdout = command.stdout, !stdout.isEmpty {
                TraceConsoleStream(text: stdout, name: "stdout", tail: failed)
            }
            if let stderr = command.stderr, !stderr.isEmpty {
                TraceConsoleStream(text: stderr, name: "stderr", tail: failed)
            }
            if command.exit != nil || failed || duration != nil {
                Divider()
                HStack {
                    if let code = command.exit {
                        Text("Exit \(code)").foregroundStyle(code == 0 ? Color.ink2 : Color.red)
                    } else if failed {
                        Text("Failed").foregroundStyle(Color.red)
                    }
                    Spacer()
                    if let duration { Text(StepText.duration(duration)).foregroundStyle(Color.ink2) }
                }
                .font(.ui(size: 12, weight: .medium)).monospacedDigit()
                .padding(10)
                .background(Color.bubble)
            }
        }
        .background(Color.paper)
        .clipShape(.rect(cornerRadius: Corner.tile))
        .overlay(RoundedRectangle(cornerRadius: Corner.tile).strokeBorder(Color.cardHairline, lineWidth: 1))
    }
}

private struct TraceConsoleStream: View {
    let text: String
    let name: String
    let tail: Bool
    @State private var expanded = false
    @State private var swapped = false

    var body: some View {
        let count = TraceContentPresentation.logicalLineCount(of: text)
        let long = count > 80 || text.utf8.count > 12_000
        let end = tail != swapped
        let cropped = long && !expanded
        let chunk = cropped ? String(end ? text.suffix(8_000) : text.prefix(8_000)) : text
        let lines = chunk.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline)
        let rows = cropped ? (end ? lines.suffix(48) : lines.prefix(48)) : lines[...]
        VStack(alignment: .leading, spacing: 0) {
            Divider()
            HStack {
                Text(name.localized).foregroundStyle(Color.ink2)
                Spacer()
                if long {
                    if !expanded { Button(end ? "Start" : "End") { swapped.toggle() } }
                    Button(expanded ? "Less" : "Show all") { expanded.toggle() }
                }
                Button {
                    Pasteboard.string = text
                    Haptics.copied()
                } label: {
                    Image(systemName: "doc.on.doc").frame(width: 24, height: 24).hitArea(.circle)
                }
                .accessibilityLabel("Copy \(name)")
            }
            .buttonStyle(.borderless)
            .font(.ui(size: 11))
            .padding(.horizontal, 10)
            LazyVStack(alignment: .leading, spacing: 0) {
                ForEach(rows.indices, id: \.self) { index in
                    let line = String(rows[index])
                    let diagnostic = line.localizedCaseInsensitiveContains("error:")
                    let warning = line.localizedCaseInsensitiveContains("warning:")
                    let tint: Color = diagnostic ? .red : warning ? .orange : .clear
                    HStack(alignment: .firstTextBaseline, spacing: 9) {
                        if !cropped {
                            Text("\(index + 1)").foregroundStyle(.secondary)
                                .frame(minWidth: 18, alignment: .trailing)
                        }
                        Text(verbatim: line).textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .font(.system(size: 11.5, design: .monospaced))
                    .padding(.horizontal, 9)
                    .padding(.vertical, 2)
                    .background(tint.opacity(0.08))
                    .overlay(alignment: .leading) { Rectangle().fill(tint).frame(width: 2) }
                }
            }
            .padding(.bottom, 10)
        }
    }
}
