import AgentixCore
import SwiftUI

struct TraceStatusStrip: View {
    @Environment(AppModel.self) private var model
    let id: String
    let state: AgentState
    let nextWake: Double?
    let jump: (Item?) -> Void
    let openQuestion: () -> Void
    @State private var confirming = false
    @State private var stopping = false
    @State private var stopFailed = false
    @State private var stopTurn: String?

    var body: some View {
        let detail = model.details[id]
        let items = detail?.items ?? []
        let working = detail?.state.working == true
        let last = items.last { !TraceLayout.isUnstartedPending($0) && $0.kind != "event" }
        let active = TraceLayout.activeRunningItem(in: items, working: working, isWaitingTool: StepText.waits)
        let turn = items.last { ["user", "inbox", "wake"].contains($0.kind) && $0.turnStart != false && !TraceLayout.isUnstartedPending($0) }
        let key = working ? turn?.id : nil
        Group {
            if state == .asking || detail?.state.question != nil {
                Button(action: openQuestion) {
                    HStack {
                        Image(systemName: "questionmark.circle").foregroundStyle(Color.orange)
                        Text("Waiting for your answer")
                        Spacer()
                        Text("Open chat").foregroundStyle(Color.accentColor)
                    }
                    .contentShape(.rect)
                }
            } else if working {
                HStack(spacing: 8) {
                    Button { jump(active) } label: {
                        HStack(spacing: 6) {
                            NativeSpinner(size: 11)
                            Text(phase(active)).lineLimit(1)
                            if let ts = active?.ts ?? turn?.ts, ts > 0 {
                                TimelineView(.periodic(from: .now, by: 1)) { context in
                                    Text(StepText.duration(max(0.1, context.date.timeIntervalSince1970 - ts)))
                                        .monospacedDigit()
                                        .foregroundStyle(Color.ink2)
                                }
                                .fixedSize()
                            }
                        }
                    }
                    Spacer(minLength: 4)
                    if detail?.state.offline != true && detail?.state.canSend != false {
                        Button(stopping ? "Stopping…" : stopFailed ? "Retry stop" : "Stop") {
                            stopTurn = key
                            confirming = true
                        }
                        .foregroundStyle(stopFailed ? Color.red : Color.ink2)
                        .disabled(stopping)
                        .confirmationDialog("Stop this turn?", isPresented: $confirming, titleVisibility: .visible) {
                            Button("Stop", role: .destructive) { stop() }
                        }
                    }
                }
            } else if let last, TraceFilter.isError(last), last.local == nil {
                Button { jump(last) } label: {
                    HStack {
                        Image(systemName: "exclamationmark.circle").foregroundStyle(Color.red)
                        Text(last.kind == "error" ? "Turn failed" : "Last tool failed")
                        if let code = last.tool?.exit { Text("Exit \(code)").foregroundStyle(Color.ink2) }
                        Spacer()
                        Text("Jump to error").foregroundStyle(Color.accentColor)
                    }
                    .contentShape(.rect)
                }
            } else if let nextWake, nextWake > Date.now.timeIntervalSince1970 {
                Label("Next wake \(Date(timeIntervalSince1970: nextWake).formatted(date: .abbreviated, time: .shortened))",
                      systemImage: "clock")
                    .foregroundStyle(Color.ink2)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .font(.ui(size: 12, weight: .medium))
        .lineLimit(1)
        .buttonStyle(.plain)
        .padding(.horizontal, ui(18))
        .padding(.bottom, 6)
        .onChange(of: key) { _, _ in
            confirming = false
            stopping = false
            stopFailed = false
        }
    }

    private func phase(_ active: Item?) -> String {
        guard let active else { return "Working" }
        switch active.kind {
        case "thought": return "Thinking"
        case "agent", "commentary": return "Responding"
        default: return StepText.line(active, running: true)
        }
    }

    private func stop() {
        let target = stopTurn
        let generation = model.serverGeneration
        stopping = true
        Haptics.interrupt()
        Task {
            guard generation == model.serverGeneration, let detail = model.details[id], detail.state.working,
                  detail.items.last(where: {
                      ["user", "inbox", "wake"].contains($0.kind) && $0.turnStart != false && !TraceLayout.isUnstartedPending($0)
                  })?.id == target else { stopping = false; return }
            let sent = await model.cancel(id)
            guard generation == model.serverGeneration, target == stopTurn else { return }
            if !sent { stopping = false; stopFailed = true; Haptics.error() }
        }
    }
}
