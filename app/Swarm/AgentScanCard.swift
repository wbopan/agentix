import SwiftUI
import UIKit

/// Active tab inside the on-demand Agent Detail sheet/popover.
enum AgentDetailTab: String, CaseIterable, Hashable {
    case status
    case steps
}

/// On-demand Agent Detail Status panel ("Status" tab of Agent Detail): presented via the native iOS
/// bottom sheet (`AgentCardSheet`, iPhone & compact iPad) and anchored popover (`AgentCardPresenter`,
/// regular iPad & Mac Catalyst) when tapping an agent's avatar or status capsule in chat.
/// Calm Apple cold-neutral palette:
/// - Header: tappable 40 pt (Mac 36 pt) `AgentIcon` (opens Change Avatar), tappable name (opens
///   Rename) + model & live state subtitle, right-aligned 48h cost + cache hit rate.
/// - Compaction & Recycle debug strip: compact summary of compaction and recycle counts/times.
/// - 48h Activity: real-time monochrome context accumulation curve (`0 → max`) over a 6 pt
///   wake-colored activity strip (System Blue = the user only; neutral grays = Peer / Timer),
///   physically distinguishing Recycle (transparent session-split gap + teal solid line + dot)
///   from Compaction (continuous squeeze cliff + orange dashed line + downward triangle).
/// - Context: monochrome 4-step tonal bar (`Messages`, `Tools`, `Thinking`, `Other`).
/// - Footer: single hairline + 4 borderless neutral capsules (`Pin/Unpin`, `Recycle`, `Copy ID`,
///   `Archive` in quiet red ink without loud fill).
struct AgentScanCard: View {
    @Environment(AppModel.self) private var model
    @Environment(Nav.self) private var nav
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    enum Presentation {
        /// Embedded inside `OverviewCard` on the Overview page.
        case embedded
        /// Anchored popover on regular-width iPad and Mac Catalyst.
        case popover
        /// Native iOS bottom sheet (`.sheet`) on iPhone and compact iPad.
        case sheet
    }

    let id: String
    let look: Look
    let state: AgentState
    var presentation: Presentation = .embedded
    /// Dismisses the hosting sheet or popover and invokes the completion once dismissal finishes.
    var dismissAndRun: ((@escaping @MainActor () -> Void) -> Void)? = nil

    @State private var info: SessionInfo?
    @State private var copiedID = false
    @State private var recycling = false
    @State private var avatarHover = false
    @State private var titleHover = false

    private var facts: AgentFacts { AgentFacts(id: id, model: model) }

    init(
        id: String,
        look: Look,
        state: AgentState,
        presentation: Presentation = .embedded,
        dismissAndRun: ((@escaping @MainActor () -> Void) -> Void)? = nil
    ) {
        self.id = id
        self.look = look
        self.state = state
        self.presentation = presentation
        self.dismissAndRun = dismissAndRun
        _info = State(initialValue: AgentCardInfoCache.get(id))
    }

    var body: some View {
        let _ = Perf.count("body.AgentScanCard")
        let agent = facts
        let isSheet = presentation == .sheet
        VStack(alignment: .leading, spacing: 0) {
            VStack(alignment: .leading, spacing: ui(15)) {
                headerRow(agent)
                if showRuntimeStrip {
                    runtimeDebugStrip
                }
                activitySection
                contextSection
            }
            .padding(.horizontal, ui(18))
            .padding(.top, isSheet ? 12 : ui(14))
            .padding(.bottom, ui(15))

            Rectangle()
                .fill(Color.cardHairline)
                .frame(height: 0.5)

            actionDock(agent)
                .padding(.horizontal, ui(16))
                .padding(.top, isSheet ? 14 : ui(12))
                .padding(.bottom, isSheet ? 16 : ui(14))
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .task(id: "\(id)|\(state.isBusy)") {
            await load()
        }
    }

    // MARK: - Header

    private func headerRow(_ agent: AgentFacts) -> some View {
        let canEdit = !agent.isSubagent
        return HStack(alignment: .center, spacing: ui(12)) {
            HStack(alignment: .center, spacing: ui(11)) {
                Button {
                    guard canEdit else { return }
                    let target = agent.pickerTarget
                    runAfterDismiss { nav.keys.picking = target }
                } label: {
                    AgentIcon(look: look, size: ui(40), state: state)
                        .scaleEffect(avatarHover && !reduceMotion ? 1.04 : 1)
                        .animation(Motion.quick, value: avatarHover)
                        .hitArea(.circle)
                }
                .buttonStyle(.plain)
                .disabled(!canEdit)
                .onHover { avatarHover = canEdit && $0 }
                .accessibilityLabel("Change Avatar")

                VStack(alignment: .leading, spacing: 2) {
                    Button {
                        guard canEdit else { return }
                        let targetID = id
                        runAfterDismiss { nav.keys.renaming = targetID }
                    } label: {
                        Text(agent.name)
                            .font(.ui(size: 16.5, weight: .semibold))
                            .foregroundStyle(Color.primary)
                            .opacity(titleHover ? 0.68 : 1)
                            .lineLimit(1)
                            .hitArea(.rect)
                    }
                    .buttonStyle(.plain)
                    .disabled(!canEdit)
                    .onHover { titleHover = canEdit && $0 }
                    .accessibilityLabel("Rename \(agent.name)")

                    if let m = displayModelName {
                        HStack(spacing: 6) {
                            Text(m)
                            Text(liveStateLabel)
                        }
                        .font(.ui(size: 12))
                        .foregroundStyle(Color(.tertiaryLabel))
                        .lineLimit(1)
                    } else {
                        Text(liveStateLabel)
                            .font(.ui(size: 12))
                            .foregroundStyle(Color(.tertiaryLabel))
                            .lineLimit(1)
                    }
                }
            }
            .frame(minWidth: 0, maxWidth: .infinity, alignment: .leading)

            VStack(alignment: .trailing, spacing: 2) {
                Text(cost48hHeadline)
                    .font(.ui(size: 19.5, weight: .semibold))
                    .monospacedDigit()
                    .foregroundStyle(Color.primary)
                    .lineLimit(1)

                HStack(spacing: 7) {
                    Text(costWindowLabel)
                    if let hitText = cacheHitText {
                        Text(hitText)
                    }
                }
                .font(.ui(size: 11))
                .monospacedDigit()
                .foregroundStyle(Color(.tertiaryLabel))
                .lineLimit(1)
            }
            .fixedSize(horizontal: true, vertical: false)
            .help(costHelp)
        }
    }

    private var displayModelName: String? {
        let raw = info?.modelName ?? info?.model ?? model.summary(id)?.model
        guard let raw, !raw.isEmpty else { return nil }
        // Trim parenthesized effort suffix for quiet header readability when very long.
        if let open = raw.firstIndex(of: "("), raw.count > 22 {
            return raw[..<open].trimmingCharacters(in: .whitespaces)
        }
        return raw
    }

    private var liveStateLabel: String {
        switch state {
        case .asking: return "Asking"
        case .working, .speaking: return "Working"
        case .idle:
            let bg = model.details[id]?.state.backgroundTasks ?? []
            return bg.isEmpty ? "Idle" : "Waiting"
        }
    }

    private var showRuntimeStrip: Bool {
        let snap = activitySnapshot
        return !snap.compactionTimes.isEmpty || !snap.recycleTimes.isEmpty
    }

    /// Compact debug summary of compaction and recycle events so the user can check at a glance
    /// whether and when context was compacted or recycled.
    private var runtimeDebugStrip: some View {
        let snap = activitySnapshot
        return HStack(spacing: 12) {
            if !snap.compactionTimes.isEmpty {
                HStack(spacing: 4) {
                    DownTriangle()
                        .fill(Color.orange)
                        .frame(width: 6.5, height: 5.5)
                    Text(runtimeEventText("Compact", times: snap.compactionTimes))
                }
            }
            if !snap.recycleTimes.isEmpty {
                HStack(spacing: 4) {
                    Capsule()
                        .fill(Color.teal)
                        .frame(width: 2, height: 9)
                    Text(runtimeEventText("Recycle", times: snap.recycleTimes))
                }
            }
            Spacer(minLength: 0)
        }
        .font(.ui(size: 11.5, weight: .medium))
        .monospacedDigit()
        .foregroundStyle(Color.ink2)
        .padding(.horizontal, 11)
        .padding(.vertical, 7)
        .background(Color.pillFill, in: .rect(cornerRadius: Corner.tile))
        .lineLimit(1)
    }

    private func runtimeEventText(_ name: String, times: [Double]) -> String {
        if let latest = times.last {
            return "\(name) ×\(times.count) (\(shortClock(latest)))"
        }
        return "\(name) ×\(times.count)"
    }

    private var cost48hHeadline: String {
        if let c48 = info?.cost48h { return money(c48.total, estimated: c48.estimated) }
        if let c = info?.cost { return money(c.total, estimated: c.estimated) }
        return "–"
    }

    private var costWindowLabel: String {
        info?.cost48h != nil ? "48h" : "Total"
    }

    private var cacheHitText: String? {
        if let hit = info?.cost48h?.cacheHit {
            return "\(Int((hit * 100).rounded()))% cached"
        }
        if let t = info?.tokens, t.input + t.cached > 0 {
            let pct = Int((Double(t.cached) / Double(t.input + t.cached) * 100).rounded())
            return "\(pct)% cached"
        }
        return nil
    }

    private var costHelp: String {
        if let c48 = info?.cost48h {
            var lines = c48.groups.filter { $0.amount > 0 }.map { "\($0.name) \(money($0.amount))" }
            if let total = info?.cost?.total, total > c48.total + 0.01 {
                lines.append("Session total \(money(total, estimated: info?.cost?.estimated ?? false))")
            }
            return lines.joined(separator: "\n")
        }
        guard let c = info?.cost else { return "" }
        return c.models.map { "\($0.name) \(money($0.amount, estimated: $0.estimated))" }.joined(separator: "\n")
    }

    // MARK: - 48h Activity & Real-Time Context Curve

    private enum WakeKind: String {
        case user, peer, timer, system
    }

    private struct ActivitySnapshot {
        var workingLabel: String
        var maxContext: Int
        var points: [(u: Double, frac: Double)]
        var intervals: [(u0: Double, u1: Double, wake: WakeKind)]
        var recycles: [Double]
        var compactions: [Double]
        var recycleTimes: [Double]
        var compactionTimes: [Double]
        var hasUser: Bool
        var hasPeer: Bool
        var hasTimer: Bool
    }

    private var activitySnapshot: ActivitySnapshot {
        guard let act = info?.activity48h else {
            return ActivitySnapshot(
                workingLabel: "–",
                maxContext: info?.context?.max ?? 0,
                points: [],
                intervals: [],
                recycles: [],
                compactions: [],
                recycleTimes: [],
                compactionTimes: [],
                hasUser: false,
                hasPeer: false,
                hasTimer: false
            )
        }
        let span = max(1, act.end - act.start)
        let norm: (Double) -> Double = { max(0, min(1, ($0 - act.start) / span)) }

        let rawSeries = (act.contextSeries ?? []).compactMap { pair -> (Double, Int)? in
            guard pair.count >= 2, pair[1] > 0 else { return nil }
            return (norm(pair[0]), Int(pair[1]))
        }.sorted { $0.0 < $1.0 }

        let peakTokens = rawSeries.map(\.1).max() ?? 0
        let declaredMax = info?.context?.max ?? 0
        let ceiling = max(declaredMax, peakTokens, 1)
        let points = rawSeries.map { (u: $0.0, frac: min(1.0, Double($0.1) / Double(ceiling))) }

        let wakes: [(u: Double, kind: WakeKind)] = (act.wakes ?? []).compactMap { w in
            let kind = WakeKind(rawValue: w.kind) ?? .peer
            return (norm(w.ts), kind)
        }.sorted { $0.u < $1.u }

        func priority(_ k: WakeKind) -> Int {
            switch k {
            case .user: 4
            case .timer: 3
            case .peer: 2
            case .system: 1
            }
        }

        var hasUser = false, hasPeer = false, hasTimer = false
        let intervals: [(u0: Double, u1: Double, wake: WakeKind)] = act.intervals.compactMap { pair in
            guard pair.count >= 2 else { return nil }
            let u0 = norm(pair[0])
            let u1 = max(u0, norm(pair[1]))
            var best: WakeKind = .peer
            var bestP = 0
            for w in wakes where w.u >= u0 - 0.012 && w.u <= u1 + 0.004 {
                let p = priority(w.kind)
                if p > bestP { bestP = p; best = w.kind }
            }
            if bestP == 0 {
                // Fall back to nearest preceding wake within 15 minutes, else neutral peer.
                if let prev = wakes.last(where: { $0.u <= u0 && (u0 - $0.u) <= 0.012 }) {
                    best = prev.kind
                }
            }
            switch best {
            case .user: hasUser = true
            case .peer: hasPeer = true
            case .timer, .system: hasTimer = true
            }
            return (u0, u1, best)
        }

        let recTimes = (act.recycles ?? []).sorted()
        let compTimes = (act.compactions ?? []).sorted()
        let label = act.workingSeconds > 0 ? StepText.span(act.workingSeconds) : "0m"

        return ActivitySnapshot(
            workingLabel: label,
            maxContext: declaredMax > 0 ? declaredMax : peakTokens,
            points: points,
            intervals: intervals,
            recycles: recTimes.map(norm),
            compactions: compTimes.map(norm),
            recycleTimes: recTimes,
            compactionTimes: compTimes,
            hasUser: hasUser,
            hasPeer: hasPeer,
            hasTimer: hasTimer
        )
    }

    private var activitySection: some View {
        let snap = activitySnapshot
        let dark = colorScheme == .dark
        let reserveCurve = info == nil || !snap.points.isEmpty
        let canvasHeight: CGFloat = reserveCurve ? 68 : 20

        return VStack(alignment: .leading, spacing: 0) {
            HStack(alignment: .firstTextBaseline) {
                Text("48h Activity")
                    .font(.ui(size: 12, weight: .medium))
                    .foregroundStyle(Color.ink2)
                Spacer(minLength: 8)
                Text(snap.workingLabel)
                    .font(.ui(size: 14.5, weight: .semibold))
                    .monospacedDigit()
                    .foregroundStyle(Color.primary)
            }
            .padding(.bottom, 7)

            Canvas { g, size in
                drawActivityCanvas(&g, size: size, snap: snap, dark: dark)
            }
            .frame(maxWidth: .infinity)
            .frame(height: canvasHeight)
            .accessibilityHidden(true)

            HStack {
                Text("48h ago")
                Spacer()
                Text("24h ago")
                Spacer()
                Text("Now")
            }
            .font(.ui(size: 10.2))
            .monospacedDigit()
            .foregroundStyle(Color(.tertiaryLabel))
            .padding(.top, 4)

            if snap.hasUser || snap.hasPeer || snap.hasTimer || !snap.recycles.isEmpty || !snap.compactions.isEmpty {
                activityLegend(snap)
                    .padding(.top, 7)
            }
        }
        .help(activityHelp)
    }

    private func activityLegend(_ snap: ActivitySnapshot) -> some View {
        HStack(spacing: 8) {
            HStack(spacing: 10) {
                if snap.hasUser {
                    legendDot(color: Color.accentColor, label: "You")
                }
                if snap.hasPeer {
                    legendDot(color: Color.primary.opacity(0.54), label: "Peer")
                }
                if snap.hasTimer {
                    legendDot(color: Color.primary.opacity(0.28), label: "Timer")
                }
            }
            Spacer(minLength: 6)
            HStack(spacing: 10) {
                if !snap.recycleTimes.isEmpty {
                    HStack(spacing: 4) {
                        Capsule()
                            .fill(Color.teal)
                            .frame(width: 2, height: 9)
                        Text(eventBadgeLabel("Recycle", times: snap.recycleTimes))
                    }
                    .foregroundStyle(Color.ink2)
                }
                if !snap.compactionTimes.isEmpty {
                    HStack(spacing: 4) {
                        DownTriangle()
                            .fill(Color.orange)
                            .frame(width: 6.5, height: 5.5)
                        Text(eventBadgeLabel("Compact", times: snap.compactionTimes))
                    }
                    .foregroundStyle(Color.ink2)
                }
            }
        }
        .font(.ui(size: 10.8))
        .monospacedDigit()
        .lineLimit(1)
    }

    private func legendDot(color: Color, label: String) -> some View {
        HStack(spacing: 4) {
            Circle().fill(color).frame(width: 5.5, height: 5.5)
            Text(label).foregroundStyle(Color.ink2)
        }
    }

    private func eventBadgeLabel(_ name: String, times: [Double]) -> String {
        if times.count == 1, let ts = times.last {
            return "\(name) \(shortClock(ts))"
        }
        return "\(name) ×\(times.count)"
    }

    private func shortClock(_ ts: Double) -> String {
        let d = Date(timeIntervalSince1970: ts)
        let f = DateFormatter()
        f.dateFormat = "HH:mm"
        return f.string(from: d)
    }

    private var activityHelp: String {
        guard let act = info?.activity48h else { return "" }
        let recycles = act.recycles ?? []
        let compactions = act.compactions ?? []
        guard !recycles.isEmpty || !compactions.isEmpty else { return "" }
        let cal = Calendar.current
        let fmtToday = DateFormatter()
        fmtToday.dateFormat = "HH:mm"
        let fmtOther = DateFormatter()
        fmtOther.dateFormat = "MM-dd HH:mm"
        func labelTimes(_ xs: [Double]) -> String {
            xs.sorted(by: >).map { ts in
                let d = Date(timeIntervalSince1970: ts)
                return cal.isDateInToday(d) ? fmtToday.string(from: d) : fmtOther.string(from: d)
            }.joined(separator: "、")
        }
        var lines: [String] = []
        if !recycles.isEmpty { lines.append("Recycle \(labelTimes(recycles))") }
        if !compactions.isEmpty { lines.append("Compact \(labelTimes(compactions))") }
        return lines.joined(separator: "\n")
    }

    // MARK: - Canvas Drawing

    private func drawActivityCanvas(
        _ g: inout GraphicsContext,
        size: CGSize,
        snap: ActivitySnapshot,
        dark: Bool
    ) {
        let w = size.width
        guard w > 10 else { return }
        let hasCurve = !snap.points.isEmpty
        let topY: CGFloat = 4
        let curveBotY: CGFloat = hasCurve ? 46 : 4
        let barY: CGFloat = hasCurve ? 52 : 4
        let barH: CGFloat = 6
        let barR: CGFloat = barH / 2
        let gapPx: CGFloat = 3.0
        let gapU = Double(gapPx / w)

        if hasCurve {
            // Dashed ceiling line + quiet max label
            var grid = Path()
            grid.move(to: CGPoint(x: 0, y: topY))
            grid.addLine(to: CGPoint(x: w, y: topY))
            g.stroke(
                grid,
                with: .color(Color.primary.opacity(dark ? 0.11 : 0.09)),
                style: StrokeStyle(lineWidth: 0.75, dash: [2, 3])
            )
            if snap.maxContext > 0 {
                let label = Text(compact(snap.maxContext))
                    .font(.system(size: 9, weight: .regular))
                    .foregroundStyle(Color(.tertiaryLabel))
                g.draw(g.resolve(label), at: CGPoint(x: 0, y: topY + 2), anchor: .topLeading)
            }

            // Split points into separate session islands around every Recycle cut so each Recycle
            // visibly breaks the session into a fresh island (transparent gap, no mismatched mask!).
            let chunks = splitPoints(snap.points, cuts: snap.recycles)
            let curveH = curveBotY - topY
            let fillGrad = Gradient(colors: [
                Color.primary.opacity(dark ? 0.14 : 0.11),
                Color.primary.opacity(0.01),
            ])
            let activeColor = Color.primary.opacity(dark ? 0.72 : 0.68)
            let idleColor = Color.primary.opacity(0.22)

            for chunk in chunks where !chunk.isEmpty {
                let pts = chunk.map { p -> (u: Double, pt: CGPoint, frac: Double) in
                    let clampedU = clampAwayFromCuts(p.u, cuts: snap.recycles, gapU: gapU)
                    let x = CGFloat(clampedU) * w
                    let y = curveBotY - CGFloat(max(0.025, min(1.0, p.frac))) * curveH
                    return (p.u, CGPoint(x: x, y: y), p.frac)
                }
                if pts.count == 1 {
                    let p = pts[0].pt
                    let dot = CGRect(x: p.x - 1.5, y: p.y - 1.5, width: 3, height: 3)
                    g.fill(Path(ellipseIn: dot), with: .color(activeColor))
                    continue
                }
                var area = Path()
                area.move(to: CGPoint(x: pts[0].pt.x, y: curveBotY))
                area.addLine(to: pts[0].pt)
                var activePath = Path()
                var idlePath = Path()
                for i in 1..<pts.count {
                    let prev = pts[i - 1], cur = pts[i]
                    let du = cur.u - prev.u
                    let isDrop = (prev.frac - cur.frac) > 0.16
                    if isDrop {
                        // Continuous vertical squeeze drop (Compaction)
                        let corner = CGPoint(x: cur.pt.x, y: prev.pt.y)
                        area.addLine(to: corner)
                        area.addLine(to: cur.pt)
                        activePath.move(to: prev.pt)
                        activePath.addLine(to: corner)
                        activePath.addLine(to: cur.pt)
                    } else if du > 0.036 {
                        // Quiet flat hold across idle stretch
                        let hold = CGPoint(x: cur.pt.x, y: prev.pt.y)
                        area.addLine(to: hold)
                        area.addLine(to: cur.pt)
                        idlePath.move(to: prev.pt)
                        idlePath.addLine(to: hold)
                        activePath.move(to: hold)
                        activePath.addLine(to: cur.pt)
                    } else {
                        area.addLine(to: cur.pt)
                        activePath.move(to: prev.pt)
                        activePath.addLine(to: cur.pt)
                    }
                }
                area.addLine(to: CGPoint(x: pts[pts.count - 1].pt.x, y: curveBotY))
                area.closeSubpath()

                g.fill(
                    area,
                    with: .linearGradient(fillGrad, startPoint: CGPoint(x: 0, y: topY), endPoint: CGPoint(x: 0, y: curveBotY))
                )
                g.stroke(idlePath, with: .color(idleColor), style: StrokeStyle(lineWidth: 1.1, dash: [2, 2.5]))
                g.stroke(activePath, with: .color(activeColor), style: StrokeStyle(lineWidth: 1.45, lineCap: .round, lineJoin: .round))
            }
        }

        // Bottom 6 pt wake-colored activity strip, split cleanly across Recycle boundaries
        let trackColor = Color.primary.opacity(dark ? 0.08 : 0.055)
        let spans = splitRange(cuts: snap.recycles, gapU: gapU)
        for (s0, s1) in spans {
            let sx = CGFloat(s0) * w
            let sw = max(2, CGFloat(s1 - s0) * w)
            let rect = CGRect(x: sx, y: barY, width: sw, height: barH)
            g.fill(Path(roundedRect: rect, cornerRadius: barR), with: .color(trackColor))

            var clipped = g
            clipped.clip(to: Path(roundedRect: rect, cornerRadius: barR))
            for iv in snap.intervals {
                let a = max(s0, iv.u0), b = min(s1, iv.u1)
                guard b >= a else { continue }
                let ix = CGFloat(a) * w
                let iw = max(2.0, CGFloat(b - a) * w)
                let color: Color = switch iv.wake {
                case .user: Color.accentColor
                case .peer: Color.primary.opacity(0.54)
                case .timer, .system: Color.primary.opacity(0.27)
                }
                clipped.fill(Path(CGRect(x: ix, y: barY, width: iw, height: barH)), with: .color(color))
            }
        }

        // Recycle cuts: solid teal vertical line + circle dot inside the clean session-split gap
        for u in snap.recycles {
            let x = CGFloat(u) * w
            var cut = Path()
            cut.move(to: CGPoint(x: x, y: topY))
            cut.addLine(to: CGPoint(x: x, y: barY + barH + 1))
            g.stroke(cut, with: .color(Color.teal), style: StrokeStyle(lineWidth: 1.5, lineCap: .round))
            let r: CGFloat = 2.3
            let dot = CGRect(x: x - r, y: barY + barH + 3.0, width: r * 2, height: r * 2)
            g.fill(Path(ellipseIn: dot), with: .color(Color.teal))
        }

        // Compaction cuts: continuous orange dashed vertical line + downward squeeze triangle
        for u in snap.compactions {
            let x = CGFloat(u) * w
            var cut = Path()
            cut.move(to: CGPoint(x: x, y: topY))
            cut.addLine(to: CGPoint(x: x, y: barY + barH + 1))
            g.stroke(cut, with: .color(Color.orange), style: StrokeStyle(lineWidth: 1.25, dash: [2.5, 2]))
            var tri = Path()
            tri.move(to: CGPoint(x: x - 3.2, y: barY + barH + 2.8))
            tri.addLine(to: CGPoint(x: x + 3.2, y: barY + barH + 2.8))
            tri.addLine(to: CGPoint(x: x, y: barY + barH + 8.0))
            tri.closeSubpath()
            g.fill(tri, with: .color(Color.orange))
        }
    }

    private func splitPoints(_ pts: [(u: Double, frac: Double)], cuts: [Double]) -> [[(u: Double, frac: Double)]] {
        guard !cuts.isEmpty else { return [pts] }
        var out: [[(u: Double, frac: Double)]] = []
        var cur: [(u: Double, frac: Double)] = []
        var ci = 0
        for p in pts {
            while ci < cuts.count && p.u > cuts[ci] {
                if !cur.isEmpty { out.append(cur); cur = [] }
                ci += 1
            }
            cur.append(p)
        }
        if !cur.isEmpty { out.append(cur) }
        return out
    }

    private func clampAwayFromCuts(_ u: Double, cuts: [Double], gapU: Double) -> Double {
        var out = u
        for c in cuts {
            if abs(out - c) < gapU {
                out = out < c ? max(0, c - gapU) : min(1, c + gapU)
            }
        }
        return out
    }

    private func splitRange(cuts: [Double], gapU: Double) -> [(Double, Double)] {
        guard !cuts.isEmpty else { return [(0, 1)] }
        var out: [(Double, Double)] = []
        var cursor = 0.0
        for c in cuts {
            let right = max(cursor, c - gapU)
            if right > cursor + 0.002 { out.append((cursor, right)) }
            cursor = min(1.0, c + gapU)
        }
        if 1.0 > cursor + 0.002 { out.append((cursor, 1.0)) }
        return out
    }

    // MARK: - Current Context Breakdown (Monochrome Tonal Ramp)

    private struct ContextBucket: Identifiable {
        let id: String
        let label: String
        let tokens: Int
        let share: Double
        let opacity: Double
    }

    private var contextBuckets: [ContextBucket] {
        guard let c = info?.context, c.max > 0 else { return [] }
        var messages = 0, tools = 0, thinking = 0, other = 0
        for g in c.groups where g.tokens > 0 {
            switch g.key ?? "" {
            case "user", "replies": messages += g.tokens
            case "results": tools += g.tokens
            case "thinking": thinking += g.tokens
            default: other += g.tokens
            }
        }
        if messages + tools + thinking + other == 0, c.used > 0 {
            messages = c.used
        }
        let raw: [(String, String, Int, Double)] = [
            ("messages", "Messages", messages, 0.84),
            ("tools", "Tools", tools, 0.54),
            ("thinking", "Thinking", thinking, 0.34),
            ("other", "Other", other, 0.18),
        ]
        return raw.compactMap { id, label, tok, op in
            guard tok > 0 else { return nil }
            return ContextBucket(id: id, label: label, tokens: tok, share: min(1.0, Double(tok) / Double(c.max)), opacity: op)
        }
    }

    private var contextSection: some View {
        let buckets = contextBuckets
        let used = info?.context.map { compact($0.used) } ?? "–"
        let maxText = info?.context.flatMap { $0.max > 0 ? "/ \(compact($0.max))" : nil }
        let dark = colorScheme == .dark

        return VStack(alignment: .leading, spacing: 0) {
            HStack(alignment: .firstTextBaseline) {
                Text("Context")
                    .font(.ui(size: 12, weight: .medium))
                    .foregroundStyle(Color.ink2)
                Spacer(minLength: 8)
                HStack(alignment: .firstTextBaseline, spacing: 4) {
                    Text(used)
                        .font(.ui(size: 14.5, weight: .semibold))
                        .monospacedDigit()
                        .foregroundStyle(Color.primary)
                    if let maxText {
                        Text(maxText)
                            .font(.ui(size: 12))
                            .monospacedDigit()
                            .foregroundStyle(Color(.tertiaryLabel))
                    }
                }
            }
            .padding(.bottom, 7)

            GeometryReader { geo in
                let totalW = geo.size.width
                let gap: CGFloat = 2
                let count = buckets.count
                let totalGap = CGFloat(max(0, count - 1)) * gap
                let usableW = max(0, totalW - totalGap)
                ZStack(alignment: .leading) {
                    Capsule()
                        .fill(Color.primary.opacity(dark ? 0.08 : 0.055))
                    HStack(spacing: gap) {
                        ForEach(buckets) { b in
                            Rectangle()
                                .fill(Color.primary.opacity(b.opacity))
                                .frame(width: max(2, usableW * b.share))
                        }
                        Spacer(minLength: 0)
                    }
                    .clipShape(Capsule())
                }
            }
            .frame(height: 7)

            if !buckets.isEmpty {
                HStack(spacing: 4) {
                    ForEach(buckets) { b in
                        HStack(spacing: 3) {
                            RoundedRectangle(cornerRadius: 1.5, style: .continuous)
                                .fill(Color.primary.opacity(b.opacity))
                                .frame(width: 5, height: 5)
                            Text(b.label)
                                .foregroundStyle(Color(.tertiaryLabel))
                            Text(compact(b.tokens))
                                .fontWeight(.medium)
                                .foregroundStyle(Color.ink2)
                        }
                        .lineLimit(1)
                        .fixedSize(horizontal: true, vertical: false)
                        if b.id != buckets.last?.id {
                            Spacer(minLength: 2)
                        }
                    }
                }
                .font(.ui(size: 10.5))
                .monospacedDigit()
                .minimumScaleFactor(0.85)
                .padding(.top, 8)
            }
        }
        .help(contextHelp)
    }

    private var contextHelp: String {
        guard let c = info?.context else { return "" }
        return c.groups.filter { $0.tokens > 0 }.map { "\($0.name) \(compact($0.tokens))" }.joined(separator: "\n")
    }

    // MARK: - Bottom Capsule Action Dock (4 Borderless Neutral Capsules)

    @ViewBuilder
    private func actionDock(_ agent: AgentFacts) -> some View {
        if agent.isSubagent {
            HStack(spacing: ui(7)) {
                if let parent = agent.parentConversation {
                    let parentTitle = model.summary(parent).map { plain($0.title) }.flatMap { $0.isEmpty ? nil : $0 } ?? "Parent"
                    capsuleButton(title: "Open \(parentTitle)", icon: "arrow.up.left") {
                        runAfterDismiss { nav.openInMain(parent) }
                    }
                }
                if let copied = agent.copyableBoardID(model) {
                    copyIDButton(copied)
                }
                Spacer(minLength: 0)
            }
        } else {
            let pinned = agent.pinned
            let canRecycle = agent.boardID(model) != nil && !state.isBusy && !recycling
            HStack(spacing: ui(6)) {
                capsuleButton(
                    title: pinned ? "Unpin" : "Pin",
                    icon: pinned ? "pin.slash" : "pin"
                ) {
                    let targetID = id
                    Task { await model.togglePin(targetID, pinned: pinned) }
                }

                if agent.boardID(model) != nil {
                    capsuleButton(
                        title: "Recycle",
                        icon: "arrow.2.circlepath",
                        spinning: recycling,
                        disabled: !canRecycle
                    ) {
                        let targetID = id
                        recycling = true
                        Task {
                            defer { recycling = false }
                            await model.recycle(targetID)
                            if let dismissAndRun, model.summary(targetID) == nil || nav.active != targetID {
                                dismissAndRun {}
                            }
                        }
                    }
                }

                if let copied = agent.copyableBoardID(model) {
                    copyIDButton(copied)
                }

                Spacer(minLength: 0)

                capsuleButton(
                    title: Cmd.archive.title,
                    icon: Cmd.archive.symbol,
                    destructive: true
                ) {
                    let targetID = id
                    runAfterDismiss { nav.archive(targetID, model: model) }
                }
            }
        }
    }

    private func copyIDButton(_ copied: String) -> some View {
        capsuleButton(
            title: copiedID ? "Copied" : "Copy ID",
            icon: copiedID ? "checkmark" : "doc.on.doc"
        ) {
            UIPasteboard.general.string = copied
            withAnimation(Motion.quick) { copiedID = true }
            Task {
                try? await Task.sleep(for: .milliseconds(1200))
                await MainActor.run {
                    withAnimation(Motion.quick) { copiedID = false }
                }
            }
        }
    }

    private func capsuleButton(
        title: String,
        icon: String,
        spinning: Bool = false,
        destructive: Bool = false,
        disabled: Bool = false,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            HStack(spacing: ui(4.5)) {
                if spinning {
                    NativeSpinner(size: ui(11.5))
                        .frame(width: ui(12), height: ui(12))
                } else {
                    Image(systemName: icon)
                        .font(.system(size: ui(11.5), weight: .medium))
                        .foregroundStyle(destructive ? Color.red.opacity(0.88) : Color.ink2)
                }
                Text(title)
                    .font(.ui(size: 12, weight: .medium))
                    .foregroundStyle(destructive ? Color.red : Color.primary)
                    .lineLimit(1)
                    .minimumScaleFactor(0.82)
            }
            .padding(.horizontal, ui(10))
            .frame(height: presentation == .sheet ? 34 : ui(30))
        }
        .buttonStyle(CardCapsuleButtonStyle())
        .disabled(disabled)
        .opacity(disabled ? 0.45 : 1)
    }

    private func runAfterDismiss(_ action: @escaping @MainActor () -> Void) {
        if let dismissAndRun {
            dismissAndRun(action)
        } else {
            action()
        }
    }

    // MARK: - Loading

    private func load() async {
        if info?.id != id { info = AgentCardInfoCache.get(id) }
        while !Task.isCancelled {
            if let fresh = try? await model.api.info(id) {
                AgentCardInfoCache.set(fresh)
                withAnimation(Motion.slow) { info = fresh }
            }
            guard state.isBusy else { return }
            try? await Task.sleep(for: .seconds(60))
        }
    }
}

@MainActor
private enum AgentCardInfoCache {
    private static var entries: [String: SessionInfo] = [:]

    static func get(_ id: String) -> SessionInfo? { entries[id] }

    static func set(_ info: SessionInfo) {
        if entries.count > 64 { entries.removeAll(keepingCapacity: true) }
        entries[info.id] = info
    }
}

private struct DownTriangle: Shape {
    func path(in rect: CGRect) -> Path {
        var p = Path()
        p.move(to: CGPoint(x: rect.minX, y: rect.minY))
        p.addLine(to: CGPoint(x: rect.maxX, y: rect.minY))
        p.addLine(to: CGPoint(x: rect.midX, y: rect.maxY))
        p.closeSubpath()
        return p
    }
}

private struct CardCapsuleButtonStyle: ButtonStyle {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var hovering = false

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .background(
                configuration.isPressed || hovering ? Color.pillPressedFill : Color.pillFill,
                in: Capsule()
            )
            .contentShape(Capsule())
            .scaleEffect(configuration.isPressed && !reduceMotion ? 0.96 : 1)
            .animation(reduceMotion ? nil : Motion.press, value: configuration.isPressed)
            .animation(Motion.quick, value: hovering)
            .onHover { hovering = $0 }
    }
}

// MARK: - Full-Conversation Steps Trace (Option A — Chronological Turn-Grouped Timeline)

private enum StepsFilter: String, CaseIterable, Identifiable {
    case all = "All"
    case tools = "Tools"
    case thinking = "Thinking"
    case messages = "Messages"

    var id: String { rawValue }
}

private enum TraceEntry: Identifiable {
    case event(Item)
    case turn(TraceTurn)

    var id: String {
        switch self {
        case .event(let it): return "ev-\(it.id)"
        case .turn(let t): return "turn-\(t.id)"
        }
    }
}

private struct TraceTurn: Identifiable {
    let id: String
    let opener: Item?
    let steps: [Item]
    let isLatest: Bool
    let isRunning: Bool
}

private struct AgentStepsListView: View {
    @Environment(AppModel.self) private var model

    let id: String
    let isCompact: Bool

    @State private var filter: StepsFilter = .all
    @State private var loadingOlder = false
    @State private var didInitialScroll = false

    private var detail: SessionDetail? { model.details[id] }
    private var working: Bool { detail?.state.working ?? false }
    private var progress: WorkProgress? { model.progress(for: id) }

    /// Committed + active live items in chronological order, filtering out duplicate transient copies.
    private var orderedItems: [Item] {
        let raw = detail?.items ?? []
        let sorted = raw.sorted { $0.ord < $1.ord }
        let committedIDs = Set(sorted.filter { $0.local == nil && $0.live != true }.map(\.id))
        return sorted.filter { item in
            if item.live == true && committedIDs.contains(item.id) { return false }
            return true
        }
    }

    private func counts(in items: [Item]) -> (total: Int, tools: Int, thinking: Int, messages: Int) {
        var tools = 0, thinking = 0, messages = 0
        for it in items {
            switch it.kind {
            case "tool": tools += 1
            case "thought": thinking += 1
            case "user", "inbox", "wake", "agent", "commentary": messages += 1
            default: break
            }
        }
        return (tools + thinking + messages, tools, thinking, messages)
    }

    private func matchesFilter(_ item: Item) -> Bool {
        switch filter {
        case .all:
            return ["tool", "thought", "agent", "commentary", "error"].contains(item.kind)
        case .tools:
            return item.kind == "tool" || item.kind == "error"
        case .thinking:
            return item.kind == "thought"
        case .messages:
            return item.kind == "agent" || item.kind == "commentary" || (item.kind == "tool" && isExplicitSendTool(item))
        }
    }

    private func isExplicitSendTool(_ item: Item) -> Bool {
        guard let name = item.tool?.name?.lowercased() else { return false }
        return name.contains("send_message") || name == "user_message"
    }

    private func isTurnOpener(_ item: Item) -> Bool {
        item.kind == "user" || item.kind == "inbox" || item.kind == "wake"
    }

    private func isBoundaryEvent(_ item: Item) -> Bool {
        item.kind == "event" && ["compacted", "recycled", "moved"].contains(item.event ?? "")
    }

    /// Groups chronological conversation items into Turn groups and context-reset boundary dividers.
    private func buildEntries(from items: [Item]) -> [TraceEntry] {
        var out: [TraceEntry] = []
        var curOpener: Item? = nil
        var curSteps: [Item] = []

        func flush(isLatest: Bool) {
            let visibleSteps = curSteps.filter(matchesFilter)
            let includeForOpener = (filter == .all || filter == .messages) && curOpener != nil
            if includeForOpener || !visibleSteps.isEmpty {
                let turnID = curOpener?.id ?? visibleSteps.first?.id ?? UUID().uuidString
                out.append(.turn(TraceTurn(
                    id: turnID,
                    opener: curOpener,
                    steps: visibleSteps,
                    isLatest: isLatest,
                    isRunning: isLatest && working
                )))
            }
            curOpener = nil
            curSteps = []
        }

        for item in items {
            if isBoundaryEvent(item) {
                flush(isLatest: false)
                out.append(.event(item))
                continue
            }
            if isTurnOpener(item) {
                if curOpener != nil || !curSteps.isEmpty {
                    flush(isLatest: false)
                }
                curOpener = item
                continue
            }
            if ["tool", "thought", "agent", "commentary", "error"].contains(item.kind) {
                curSteps.append(item)
            }
        }
        flush(isLatest: true)
        return out
    }

    var body: some View {
        let items = orderedItems
        let stats = counts(in: items)
        let entries = buildEntries(from: items)
        let lastID = items.last?.id

        VStack(spacing: 0) {
            filterStrip(stats)
                .padding(.horizontal, ui(14))
                .padding(.vertical, 8)

            Rectangle()
                .fill(Color.cardHairline)
                .frame(height: 0.5)

            if entries.isEmpty {
                ContentUnavailableView("No Steps Yet", systemImage: "list.bullet.indent")
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                ScrollViewReader { proxy in
                    ScrollView {
                        LazyVStack(alignment: .leading, spacing: 14) {
                            if detail?.hasOlder == true {
                                loadOlderRow
                            }
                            ForEach(entries) { entry in
                                switch entry {
                                case .event(let ev):
                                    boundaryDivider(ev)
                                case .turn(let turn):
                                    turnSection(turn)
                                }
                            }
                            Color.clear
                                .frame(height: 1)
                                .id("steps-bottom-anchor")
                        }
                        .padding(.horizontal, ui(14))
                        .padding(.top, 10)
                        .padding(.bottom, 22)
                    }
                    .onAppear {
                        if !didInitialScroll {
                            didInitialScroll = true
                            proxy.scrollTo("steps-bottom-anchor", anchor: .bottom)
                        }
                    }
                    .onChange(of: lastID) { _, _ in
                        guard working else { return }
                        withAnimation(Motion.quick) {
                            proxy.scrollTo("steps-bottom-anchor", anchor: .bottom)
                        }
                    }
                }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private func filterStrip(_ stats: (total: Int, tools: Int, thinking: Int, messages: Int)) -> some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                filterChip(.all, count: nil)
                filterChip(.tools, count: stats.tools)
                filterChip(.thinking, count: stats.thinking)
                filterChip(.messages, count: stats.messages)
            }
        }
    }

    private func filterChip(_ f: StepsFilter, count: Int?) -> some View {
        let active = filter == f
        return Button {
            withAnimation(Motion.quick) { filter = f }
        } label: {
            HStack(spacing: 4) {
                Text(f.rawValue)
                if let count, count > 0 {
                    Text("\(count)")
                        .monospacedDigit()
                        .opacity(active ? 0.8 : 0.65)
                }
            }
            .font(.ui(size: 11.5, weight: .medium))
            .foregroundStyle(active ? Color.paper : Color.ink2)
            .padding(.horizontal, 10)
            .frame(height: 25)
            .background(active ? Color.primary : Color.clear, in: Capsule())
            .overlay(
                Capsule()
                    .strokeBorder(active ? Color.clear : Color.line.opacity(0.75), lineWidth: 0.75)
            )
            .hitArea(.capsule)
        }
        .buttonStyle(.plain)
    }

    private var loadOlderRow: some View {
        HStack {
            Spacer(minLength: 0)
            Button {
                guard !loadingOlder else { return }
                loadingOlder = true
                Task {
                    defer { loadingOlder = false }
                    await model.loadOlder(id)
                }
            } label: {
                HStack(spacing: 6) {
                    if loadingOlder {
                        NativeSpinner(size: 11.5)
                    } else {
                        Image(systemName: "arrow.up")
                            .font(.system(size: ui(10.5), weight: .semibold))
                    }
                    Text(loadingOlder ? "Loading earlier turns…" : "Load earlier turns")
                        .font(.ui(size: 11.5, weight: .medium))
                }
                .foregroundStyle(Color.ink2)
                .padding(.horizontal, 12)
                .frame(height: 27)
                .background(Color.pillFill, in: Capsule())
                .hitArea(.capsule)
            }
            .buttonStyle(.plain)
            .disabled(loadingOlder)
            Spacer(minLength: 0)
        }
    }

    private func boundaryDivider(_ item: Item) -> some View {
        let ev = item.event ?? ""
        let label: String = switch ev {
        case "compacted": "Context compacted"
        case "recycled": "Context recycled"
        case "moved": item.body.isEmpty ? "Session moved" : item.body
        default: item.body.isEmpty ? "Context updated" : item.body
        }
        let clock = item.ts.flatMap { $0 > 0 ? shortClock($0) : nil }
        let fullLabel = clock.map { "\(label) \($0)" } ?? label

        return HStack(spacing: 8) {
            Rectangle()
                .fill(LinearGradient(colors: [.clear, Color.line.opacity(0.65)], startPoint: .leading, endPoint: .trailing))
                .frame(height: 0.75)
            HStack(spacing: 4) {
                if ev == "compacted" {
                    DownTriangle()
                        .fill(Color.orange)
                        .frame(width: 6.5, height: 5.5)
                } else if ev == "recycled" {
                    Image(systemName: "arrow.2.circlepath")
                        .font(.system(size: ui(10.5), weight: .semibold))
                        .foregroundStyle(Color.teal)
                } else {
                    Image(systemName: "arrow.left.arrow.right")
                        .font(.system(size: ui(10.5), weight: .semibold))
                        .foregroundStyle(Color.indigo)
                }
                Text(fullLabel)
                    .font(.ui(size: 11))
                    .monospacedDigit()
                    .foregroundStyle(Color(.tertiaryLabel))
                    .lineLimit(1)
            }
            .fixedSize()
            Rectangle()
                .fill(LinearGradient(colors: [Color.line.opacity(0.65), .clear], startPoint: .leading, endPoint: .trailing))
                .frame(height: 0.75)
        }
        .padding(.vertical, 2)
    }

    @ViewBuilder
    private func turnSection(_ turn: TraceTurn) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            if let opener = turn.opener {
                turnTriggerCard(opener, stepCount: turn.steps.count, isRunning: turn.isRunning)
            }
            if !turn.steps.isEmpty {
                VStack(alignment: .leading, spacing: 2) {
                    ForEach(turn.steps) { step in
                        stepRow(step, turnRunning: turn.isRunning)
                    }
                }
                .padding(.leading, 18)
                .background(alignment: .leading) {
                    Rectangle()
                        .fill(Color.line.opacity(0.55))
                        .frame(width: 1)
                        .padding(.leading, 7.5)
                        .padding(.vertical, 10)
                }
            }
            if turn.isLatest, let prog = progress {
                let allSteps = prog.groups.flatMap(\.steps)
                if !allSteps.isEmpty {
                    activeChecklistCard(allSteps)
                        .padding(.top, 4)
                }
            }
        }
    }

    private func turnTriggerCard(_ opener: Item, stepCount: Int, isRunning: Bool) -> some View {
        let isUser = opener.kind == "user" || !(opener.cite?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
        let rawText = isUser ? (opener.cite?.isEmpty == false ? opener.cite! : opener.body) : StepText.inbox(opener.body)
        let preview = plain(rawText)
        let clock = opener.ts.flatMap { $0 > 0 ? shortClock($0) : nil }
        let rightMeta: String = {
            var parts: [String] = []
            if let clock { parts.append(clock) }
            if isRunning { parts.append("Running") }
            else if stepCount > 0 { parts.append("\(stepCount) step\(stepCount == 1 ? "" : "s")") }
            return parts.joined(separator: "  ")
        }()

        return VStack(alignment: .leading, spacing: 3) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                if isUser {
                    Text("You")
                        .font(.ui(size: 11.5, weight: .semibold))
                        .foregroundStyle(Color.accentColor)
                } else if let sender = opener.sender, !sender.isEmpty {
                    model.agentText("@\(sender)", size: 11.5)
                        .font(.ui(size: 11.5, weight: .semibold))
                        .agentSpans()
                        .lineLimit(1)
                } else {
                    Text(opener.source == "timer" ? "Timer" : opener.source == "task" ? "Background task" : "System")
                        .font(.ui(size: 11.5, weight: .semibold))
                        .foregroundStyle(Color.ink2)
                }
                Spacer(minLength: 6)
                if !rightMeta.isEmpty {
                    Text(rightMeta)
                        .font(.ui(size: 11))
                        .monospacedDigit()
                        .foregroundStyle(Color(.tertiaryLabel))
                }
            }
            if !preview.isEmpty {
                model.agentText(preview, size: 13)
                    .font(.ui(size: 13))
                    .foregroundStyle(isUser ? Color(uiColor: .userBubbleInk) : Color.primary)
                    .lineLimit(2)
                    .agentSpans()
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .padding(.horizontal, 11)
        .padding(.vertical, 8)
        .background(
            isUser ? Color(uiColor: .userBubbleBg) : Color.pillFill,
            in: .rect(cornerRadius: Corner.tile)
        )
    }

    @ViewBuilder
    private func stepRow(_ item: Item, turnRunning: Bool) -> some View {
        switch item.kind {
        case "tool":
            NavigationLink(value: item) {
                toolStepRow(item, turnRunning: turnRunning)
            }
            .buttonStyle(.plain)
        case "thought":
            NavigationLink(value: item) {
                thoughtStepRow(item)
            }
            .buttonStyle(.plain)
        case "agent", "commentary":
            let snippet = plain(item.body)
            if !snippet.isEmpty {
                HStack(alignment: .top, spacing: 8) {
                    timelineDot {
                        Sym("chat_bubble", size: 12)
                            .foregroundStyle(Color.ink2)
                    }
                    model.agentText(snippet, size: 12.5)
                        .font(.ui(size: 12.5))
                        .foregroundStyle(Color.primary)
                        .lineLimit(2)
                        .agentSpans()
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.horizontal, 9)
                        .padding(.vertical, 6)
                        .background(Color.bubble, in: .rect(cornerRadius: Corner.row))
                }
                .padding(.vertical, 3)
            }
        case "error":
            HStack(alignment: .top, spacing: 8) {
                timelineDot {
                    Image(systemName: "exclamationmark.circle.fill")
                        .font(.system(size: ui(12)))
                        .foregroundStyle(Color.red)
                }
                Text(item.body.isEmpty ? "Run failed" : item.body)
                    .font(.ui(size: 12.5, weight: .medium))
                    .foregroundStyle(Color.red)
                    .lineLimit(2)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            .padding(.vertical, 5)
        default:
            EmptyView()
        }
    }

    private func toolStepRow(_ item: Item, turnRunning: Bool) -> some View {
        let t = item.tool
        let isRunning = turnRunning && t?.running == true && !StepText.waits(item)
        let isFailed = t?.status == "failed"
        let act = t?.act.flatMap { $0.count == 2 ? $0[isRunning ? 0 : 1] : nil }
        let line = act ?? StepText.line(item, running: isRunning)
        let detail = act != nil ? (t?.detail ?? "") : ""

        return HStack(alignment: .center, spacing: 8) {
            timelineDot {
                if isRunning {
                    NativeSpinner(size: 11.5)
                } else if isFailed {
                    Image(systemName: "exclamationmark.circle")
                        .font(.system(size: ui(12), weight: .semibold))
                        .foregroundStyle(Color.red)
                } else {
                    ToolIcon(name: StepText.icon(item), size: 13)
                        .foregroundStyle(Color.ink2)
                }
            }

            Text("\(model.agentText(line, size: 13).fontWeight(.medium))\(model.agentText(detail.isEmpty ? "" : " " + detail, size: 13).foregroundColor(Color.ink2))")
                .font(.ui(size: 13))
                .foregroundStyle(isFailed ? Color.red : Color.primary)
                .lineLimit(1)
                .agentSpans()
                .frame(maxWidth: .infinity, alignment: .leading)

            HStack(spacing: 4) {
                if let s = t?.secs, s >= 0.1 {
                    Text(StepText.duration(s))
                        .font(.ui(size: 11))
                        .monospacedDigit()
                        .foregroundStyle(isFailed ? Color.red : Color(.tertiaryLabel))
                }
                Image(systemName: "chevron.right")
                    .font(.system(size: ui(10), weight: .semibold))
                    .foregroundStyle(Color(.tertiaryLabel))
            }
            .fixedSize()
        }
        .padding(.horizontal, 7)
        .padding(.vertical, 6)
        .background(isRunning ? Color.pillFill : Color.clear, in: .rect(cornerRadius: Corner.row))
        .contentShape(.rect)
    }

    private func thoughtStepRow(_ item: Item) -> some View {
        let raw = item.body.trimmingCharacters(in: .whitespacesAndNewlines)
        let lines = raw.split(separator: "\n", maxSplits: 1, omittingEmptySubsequences: true).map(String.init)
        let first = (lines.first ?? "").replacingOccurrences(of: "**", with: "")
        let rest = lines.count > 1 ? plain(lines[1]) : ""

        return HStack(alignment: .top, spacing: 8) {
            timelineDot {
                Sym("lightbulb", size: 12)
                    .foregroundStyle(Color.ink2)
            }
            .padding(.top, 1)

            Group {
                if !rest.isEmpty {
                    Text("\(Text(first).fontWeight(.semibold).foregroundStyle(Color.primary)) \(Text(rest).foregroundStyle(Color.ink2))")
                } else {
                    Text(first)
                        .foregroundStyle(Color.ink2)
                }
            }
            .font(.ui(size: 12.5))
            .lineLimit(2)
            .multilineTextAlignment(.leading)
            .frame(maxWidth: .infinity, alignment: .leading)

            Image(systemName: "chevron.right")
                .font(.system(size: ui(10), weight: .semibold))
                .foregroundStyle(Color(.tertiaryLabel))
                .padding(.top, 3)
        }
        .padding(.horizontal, 7)
        .padding(.vertical, 5)
        .contentShape(.rect)
    }

    private func timelineDot<Content: View>(@ViewBuilder _ content: () -> Content) -> some View {
        content()
            .frame(width: 16, height: 16)
            .background(Color.paper, in: Circle())
            .offset(x: -18)
            .frame(width: 0)
    }

    private func activeChecklistCard(_ steps: [WorkProgress.Step]) -> some View {
        let active = steps.filter { $0.status != "cancelled" }
        let done = active.filter { $0.status == "completed" }.count
        let fraction: Double = active.isEmpty ? 0 : Double(done) / Double(active.count)
        let visible = steps.filter { $0.status == "working" || $0.status == "pending" }.prefix(3)

        return VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text("Current Checklist")
                    .font(.ui(size: 11.5, weight: .semibold))
                    .foregroundStyle(Color.primary)
                Spacer(minLength: 6)
                Text("\(done) / \(active.count)")
                    .font(.ui(size: 11.5, weight: .semibold))
                    .monospacedDigit()
                    .foregroundStyle(Color.green)
            }
            GeometryReader { geo in
                ZStack(alignment: .leading) {
                    Capsule().fill(Color.line.opacity(0.45))
                    Capsule()
                        .fill(Color.green)
                        .frame(width: max(fraction > 0 ? 4 : 0, geo.size.width * fraction))
                }
            }
            .frame(height: 3.5)
            ForEach(Array(visible)) { step in
                HStack(spacing: 7) {
                    StepGlyph(step: step, size: 13)
                        .frame(width: 15)
                    Text(step.title)
                        .font(.ui(size: 12, weight: step.status == "working" ? .medium : .regular))
                        .foregroundStyle(step.status == "working" ? Color.primary : Color.ink2)
                        .lineLimit(1)
                    Spacer(minLength: 0)
                }
            }
        }
        .padding(.horizontal, 11)
        .padding(.vertical, 9)
        .background(Color.pillFill, in: .rect(cornerRadius: Corner.tile))
    }

    private func shortClock(_ ts: Double) -> String {
        let d = Date(timeIntervalSince1970: ts)
        let f = DateFormatter()
        f.dateFormat = "HH:mm"
        return f.string(from: d)
    }
}

// MARK: - Two-Tab Agent Detail Container (Shared by Sheet & Popover)

private struct AgentDetailContainer: View {
    @Environment(AppModel.self) private var model

    let id: String
    let presentation: AgentScanCard.Presentation
    @Binding var tab: AgentDetailTab
    var onClose: (() -> Void)? = nil
    var onStatusHeightChange: ((CGFloat) -> Void)? = nil
    let dismissAndRun: (@escaping @MainActor () -> Void) -> Void

    private var look: Look { model.look(of: id) }
    private var state: AgentState {
        model.agentState(id) ?? model.peer(for: id).map { model.agentState($0) } ?? .idle
    }
    private var facts: AgentFacts { AgentFacts(id: id, model: model) }
    private var stepCount: Int {
        (model.details[id]?.items ?? []).filter { $0.isStep }.count
    }

    var body: some View {
        let isSheet = presentation == .sheet
        VStack(spacing: 0) {
            if tab == .steps {
                compactHeader(isSheet: isSheet)
            } else {
                Picker("Detail View", selection: $tab) {
                    Text("Status").tag(AgentDetailTab.status)
                    Text(stepCount > 0 ? "Steps (\(stepCount))" : "Steps").tag(AgentDetailTab.steps)
                }
                .pickerStyle(.segmented)
                .labelsHidden()
                .padding(.horizontal, ui(18))
                .padding(.top, isSheet ? 18 : ui(14))
                .padding(.bottom, 4)
            }

            if tab == .status {
                ScrollView {
                    AgentScanCard(
                        id: id,
                        look: look,
                        state: state,
                        presentation: presentation,
                        dismissAndRun: dismissAndRun
                    )
                    .onGeometryChange(for: CGFloat.self) { proxy in
                        // Include top segmented picker chrome (~54 pt) for snug sheet sizing.
                        ceil(proxy.size.height) + (isSheet ? 54 : 46)
                    } action: { h in
                        onStatusHeightChange?(h)
                    }
                }
                .scrollBounceBehavior(.basedOnSize)
            } else {
                AgentStepsListView(id: id, isCompact: !isSheet)
            }
        }
        .background(Color.paper)
        .navigationBarBackButtonHidden(true)
        .toolbar(.hidden, for: .navigationBar)
        .navigationDestination(for: Item.self) { item in
            StepDetail(item: item, sessionID: id)
                .environment(model)
                .navigationBarTitleDisplayMode(.inline)
                .toolbar(.visible, for: .navigationBar)
        }
    }

    private func compactHeader(isSheet: Bool) -> some View {
        VStack(spacing: 9) {
            HStack(spacing: 9) {
                AgentIcon(look: look, size: ui(26), state: state)
                Text(facts.name)
                    .font(.ui(size: 15, weight: .semibold))
                    .foregroundStyle(Color.primary)
                    .lineLimit(1)
                if stepCount > 0 && isSheet {
                    Text("\(stepCount) steps")
                        .font(.ui(size: 12))
                        .monospacedDigit()
                        .foregroundStyle(Color(.tertiaryLabel))
                        .lineLimit(1)
                }
                Spacer(minLength: 6)
                if isSheet, let onClose {
                    Button(action: onClose) {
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
            }

            Picker("Detail View", selection: $tab) {
                Text("Status").tag(AgentDetailTab.status)
                Text(stepCount > 0 ? "Steps (\(stepCount))" : "Steps").tag(AgentDetailTab.steps)
            }
            .pickerStyle(.segmented)
            .labelsHidden()
        }
        .padding(.horizontal, ui(16))
        .padding(.top, isSheet ? 16 : ui(12))
        .padding(.bottom, 8)
    }
}

// MARK: - Native Bottom Sheet (iPhone & Compact iPad)

/// Presents the two-tab Agent Detail (`Status` | `Steps`) in iOS's native bottom sheet:
/// snug content-fitted detent on `Status`, smoothly expanding to `.large` on `Steps`.
struct AgentCardSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(Nav.self) private var nav
    @Environment(\.dismiss) private var dismiss

    let id: String
    var initialTab: AgentDetailTab = .status
    /// Registers a follow-up action (Rename, Change Avatar, Archive, Open Parent) to run in the
    /// sheet's `onDismiss` callback after UIKit finishes dismissing.
    let scheduleAfterDismiss: (@escaping @MainActor () -> Void) -> Void

    @State private var tab: AgentDetailTab
    @State private var contentHeight: CGFloat = 456
    @State private var selectedDetent: PresentationDetent

    init(
        id: String,
        initialTab: AgentDetailTab = .status,
        scheduleAfterDismiss: @escaping (@escaping @MainActor () -> Void) -> Void
    ) {
        self.id = id
        self.initialTab = initialTab
        self.scheduleAfterDismiss = scheduleAfterDismiss
        _tab = State(initialValue: initialTab)
        _selectedDetent = State(initialValue: initialTab == .steps ? .large : .height(456))
    }

    var body: some View {
        NavigationStack {
            AgentDetailContainer(
                id: id,
                presentation: .sheet,
                tab: $tab,
                onClose: { dismiss() },
                onStatusHeightChange: { newHeight in
                    let clamped = min(max(newHeight, 300), 580)
                    if abs(clamped - contentHeight) > 1 {
                        let keepLarge = selectedDetent == .large || tab == .steps
                        contentHeight = clamped
                        if !keepLarge {
                            selectedDetent = .height(clamped)
                        }
                    }
                },
                dismissAndRun: { action in
                    scheduleAfterDismiss(action)
                    dismiss()
                }
            )
            .environment(model)
            .environment(nav)
        }
        .onChange(of: tab) { _, next in
            withAnimation(Motion.slow) {
                selectedDetent = next == .steps ? .large : .height(contentHeight)
            }
        }
        .background {
            Button("Close") { dismiss() }
                .keyboardShortcut(.cancelAction)
                .hidden()
        }
        .presentationDetents([.height(contentHeight), .large], selection: $selectedDetent)
        .presentationDragIndicator(.visible)
    }
}

// MARK: - Popover Presentation (Regular iPad & Mac Catalyst)

private struct AgentCardPopover: View {
    @Environment(AppModel.self) private var model
    @Environment(Nav.self) private var nav

    let id: String
    let initialTab: AgentDetailTab
    let width: CGFloat
    let onTabChange: (AgentDetailTab) -> Void
    let onStatusHeightChange: (CGFloat) -> Void
    let dismissAndRun: (@escaping @MainActor () -> Void) -> Void

    @State private var tab: AgentDetailTab

    init(
        id: String,
        initialTab: AgentDetailTab,
        width: CGFloat,
        onTabChange: @escaping (AgentDetailTab) -> Void,
        onStatusHeightChange: @escaping (CGFloat) -> Void,
        dismissAndRun: @escaping (@escaping @MainActor () -> Void) -> Void
    ) {
        self.id = id
        self.initialTab = initialTab
        self.width = width
        self.onTabChange = onTabChange
        self.onStatusHeightChange = onStatusHeightChange
        self.dismissAndRun = dismissAndRun
        _tab = State(initialValue: initialTab)
    }

    var body: some View {
        NavigationStack {
            AgentDetailContainer(
                id: id,
                presentation: .popover,
                tab: $tab,
                onStatusHeightChange: onStatusHeightChange,
                dismissAndRun: dismissAndRun
            )
            .environment(model)
            .environment(nav)
        }
        .frame(width: width)
        .onChange(of: tab) { _, next in
            onTabChange(next)
        }
    }
}

/// Presents the two-tab Agent Detail (`Status` | `Steps`) as an adaptive native popover anchored at
/// the tapped avatar or capsule on regular-width iPad and Mac Catalyst (iPhone and compact iPad use
/// `AgentCardSheet` via `.sheet`).
@MainActor
enum AgentCardPresenter {
    @MainActor
    private final class Delegate: NSObject, UIPopoverPresentationControllerDelegate {
        func adaptivePresentationStyle(
            for controller: UIPresentationController,
            traitCollection: UITraitCollection
        ) -> UIModalPresentationStyle { .none }
    }

    private static let delegate = Delegate()

    @MainActor
    private final class Weak {
        weak var controller: UIViewController?
        var statusHeight: CGFloat = ui(420)
        var currentTab: AgentDetailTab = .status
    }

    static func present(
        id: String,
        initialTab: AgentDetailTab = .status,
        in view: UIView,
        rect: CGRect,
        model: AppModel,
        nav: Nav
    ) {
        guard var top = view.window?.rootViewController else { return }
        while let next = top.presentedViewController { top = next }
        let box = Weak()
        box.currentTab = initialTab
        let hostWidth = view.window?.bounds.width ?? view.bounds.width
        let width: CGFloat = min(ui(432), max(340, hostWidth - 24))
        let window = view.window
        let anchor = view.convert(rect, to: window)
        let inset = window?.safeAreaInsets ?? .zero
        let maxRoom = max(anchor.minY - inset.top, (window?.bounds.height ?? 800) - inset.bottom - anchor.maxY) - 24
        let stepsHeight = min(ui(620), max(maxRoom, ui(460)))

        func targetHeight(for tab: AgentDetailTab) -> CGFloat {
            if tab == .steps { return stepsHeight }
            return min(max(box.statusHeight, ui(320)), max(maxRoom, ui(320)))
        }

        let card = AgentCardPopover(
            id: id,
            initialTab: initialTab,
            width: width,
            onTabChange: { next in
                box.currentTab = next
                box.controller?.preferredContentSize = CGSize(width: width, height: targetHeight(for: next))
            },
            onStatusHeightChange: { h in
                box.statusHeight = h
                if box.currentTab == .status {
                    box.controller?.preferredContentSize = CGSize(width: width, height: targetHeight(for: .status))
                }
            },
            dismissAndRun: { action in
                if let vc = box.controller {
                    vc.dismiss(animated: true) {
                        Task { @MainActor in action() }
                    }
                } else {
                    action()
                }
            }
        )
        .environment(model)
        .environment(nav)

        let host = UIHostingController(rootView: card)
        host.view.backgroundColor = .clear
        host.preferredContentSize = CGSize(width: width, height: targetHeight(for: initialTab))
        host.modalPresentationStyle = .popover
        if let pop = host.popoverPresentationController {
            pop.sourceView = view
            pop.sourceRect = CGRect(x: rect.minX, y: rect.minY - 6, width: max(rect.width, 32), height: max(rect.height, 32) + 12)
            pop.permittedArrowDirections = [.down, .up]
            pop.delegate = delegate
        }
        box.controller = host
        top.present(host, animated: true)
    }
}
