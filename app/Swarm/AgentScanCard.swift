import SwiftUI
import UIKit

/// Active tab inside the on-demand Agent Detail sheet.
enum AgentDetailTab: String, CaseIterable, Hashable {
    case status
    case steps
}

/// On-demand Agent Detail Status panel ("Status" tab of Agent Detail):
/// - Compact screens (iPhone & compact iPad): single airy vertical column inside a tall bottom sheet.
/// - Wide screens (Mac Catalyst & regular iPad, Option M2): full-width header over a 2-column
///   desktop layout (left: scrollable 24h->72h synchronized Context + Hourly API Spend timeline +
///   Context bar; right: Active & Upcoming runtime triggers).
/// Calm Apple cold-neutral palette with minimal legends:
/// - Header: tappable `AgentIcon` (Change Avatar), tappable name (Rename) + model & live state,
///   right-aligned 24h metered API cost + cache hit rate.
/// - Synchronized Scrollable Timeline: defaults to Last 24h anchored at Now and scrolls horizontally
///   back across 72h; stacks Context curve over Hourly API Spend bars (peak hour labeled inline
///   with `$` and `%`) over a 4 pt wake micro-rail (System Blue = the user only), with continuous
///   Recycle (`R`, teal solid) and Compaction (`C`, orange dashed) vertical cuts spanning both tracks.
/// - Context: slim monochrome 4-step tonal bar with a single plain token caption.
/// - Active & Upcoming: grouped list for running background tasks, scheduled check-ins, and channel
///   subscriptions (folding >3 subscriptions cleanly), or a calm "Passive only" row when empty.
/// - Footer: sticky hairline + 4 borderless neutral capsules (`Pin/Unpin`, `Recycle`, `Copy ID`,
///   `Archive` in quiet red ink).
struct AgentScanCard: View {
    @Environment(AppModel.self) private var model
    @Environment(Nav.self) private var nav
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    let id: String
    let look: Look
    let state: AgentState
    var wideLayout: Bool = false
    /// Dismisses the hosting sheet and invokes the completion once dismissal finishes.
    var dismissAndRun: ((@escaping @MainActor () -> Void) -> Void)? = nil

    @State private var info: SessionInfo?
    @State private var copiedID = false
    @State private var recycling = false
    @State private var avatarHover = false
    @State private var titleHover = false
    @State private var showAllSubs = false
    @State private var selectedHourIdx: Int? = nil

    private var facts: AgentFacts { AgentFacts(id: id, model: model) }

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
            if wideLayout {
                VStack(alignment: .leading, spacing: ui(18)) {
                    headerRow(agent)
                    HStack(alignment: .top, spacing: ui(24)) {
                        ScrollView {
                            VStack(alignment: .leading, spacing: ui(18)) {
                                timelineSection
                                contextSection
                            }
                            .padding(.bottom, ui(8))
                        }
                        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)

                        ScrollView {
                            triggersSection
                                .padding(.bottom, ui(8))
                        }
                        .frame(width: ui(310), alignment: .topLeading)
                        .frame(maxHeight: .infinity, alignment: .top)
                    }
                    .frame(maxHeight: .infinity, alignment: .top)
                }
                .padding(.horizontal, ui(22))
                .padding(.top, ui(16))
                .padding(.bottom, ui(12))
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            } else {
                ScrollView {
                    VStack(alignment: .leading, spacing: ui(18)) {
                        headerRow(agent)
                        timelineSection
                        contextSection
                        triggersSection
                    }
                    .padding(.horizontal, ui(18))
                    .padding(.top, 12)
                    .padding(.bottom, 18)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            }

            Rectangle()
                .fill(Color.cardHairline)
                .frame(height: 0.5)

            actionDock(agent)
                .padding(.horizontal, wideLayout ? ui(20) : ui(16))
                .padding(.vertical, wideLayout ? ui(12) : 14)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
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
                Text(costHeadline)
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
        if let open = raw.firstIndex(of: "("), raw.count > 24 {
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

    private var costHeadline: String {
        if let t72 = info?.timeline72h { return money(t72.spend24h, estimated: t72.estimated) }
        if let c48 = info?.cost48h { return money(c48.total, estimated: c48.estimated) }
        if let c = info?.cost { return money(c.total, estimated: c.estimated) }
        return "–"
    }

    private var costWindowLabel: String {
        if info?.timeline72h != nil { return "24h" }
        if info?.cost48h != nil { return "48h" }
        return "Total"
    }

    private var cacheHitText: String? {
        if let hit = info?.timeline72h?.cacheHit24h {
            return "\(Int((hit * 100).rounded()))% cached"
        }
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
        var lines: [String] = []
        if let t72 = info?.timeline72h, t72.spend72h > t72.spend24h + 0.01 {
            lines.append("72h total \(money(t72.spend72h, estimated: t72.estimated))")
        }
        if let c48 = info?.cost48h {
            lines.append(contentsOf: c48.groups.filter { $0.amount > 0 }.map { "\($0.name) \(money($0.amount))" })
        } else if let c = info?.cost {
            lines.append(contentsOf: c.models.map { "\($0.name) \(money($0.amount, estimated: $0.estimated))" })
        }
        return lines.joined(separator: "\n")
    }

    // MARK: - Synchronized Scrollable 24h -> 72h Timeline (Context + Hourly API Spend + Wake Rail)

    private enum WakeKind: String {
        case user, peer, timer, system
    }

    private struct TimelineSnapshot {
        var start: Double
        var end: Double
        var totalHours: Int
        var bucketSeconds: Double
        var workingLabel24h: String
        var maxContext: Int
        var points: [(ts: Double, frac: Double)]
        var hourlySpend: [Double]
        var hourlyCalls: [Int]
        var spend24h: Double
        var peak24Idx: Int?
        var peak24SharePct: Int
        var intervals: [(s: Double, e: Double, wake: WakeKind)]
        var recycles: [Double]
        var compactions: [Double]
        var hasOlderThan24h: Bool
    }

    private var timelineSnapshot: TimelineSnapshot {
        let nowFallback = Date().timeIntervalSince1970
        let declaredMax = info?.context?.max ?? 0

        if let t72 = info?.timeline72h {
            let start = t72.start
            let end = max(start + 3600, t72.end)
            let bucketSec = max(60, t72.bucketSeconds)
            let spend = t72.hourlySpend
            let count = max(24, spend.count)
            let calls = t72.hourlyCalls ?? Array(repeating: 0, count: count)

            let rawSeries = (t72.contextSeries ?? []).compactMap { pair -> (Double, Int)? in
                guard pair.count >= 2, pair[1] > 0 else { return nil }
                return (pair[0], Int(pair[1]))
            }.sorted { $0.0 < $1.0 }
            let peakTok = rawSeries.map(\.1).max() ?? 0
            let ceiling = max(declaredMax, peakTok, 1)
            let points = rawSeries.map { (ts: $0.0, frac: min(1.0, Double($0.1) / Double(ceiling))) }

            let last24StartIdx = max(0, count - 24)
            let slice24 = Array(spend[last24StartIdx..<spend.count])
            let max24 = slice24.max() ?? 0
            var peakIdx: Int? = nil
            var peakPct = 0
            if max24 > 0, let localIdx = slice24.firstIndex(of: max24) {
                peakIdx = last24StartIdx + localIdx
                let denom = max(t72.spend24h, slice24.reduce(0, +))
                if denom > 0 { peakPct = Int((max24 / denom * 100).rounded()) }
            }

            let olderSpend = spend.prefix(last24StartIdx).reduce(0, +)
            let hasOlder = olderSpend > 0.001
                || (rawSeries.first?.0 ?? end) < (end - 24 * 3600)
                || (t72.intervals.first?.first ?? end) < (end - 24 * 3600)

            let intervals = classifyIntervals(t72.intervals, wakes: t72.wakes ?? [])
            let label = t72.workingSeconds24h > 0 ? StepText.span(t72.workingSeconds24h) : "0m"

            return TimelineSnapshot(
                start: start,
                end: end,
                totalHours: count,
                bucketSeconds: bucketSec,
                workingLabel24h: label,
                maxContext: declaredMax > 0 ? declaredMax : peakTok,
                points: points,
                hourlySpend: spend,
                hourlyCalls: calls,
                spend24h: t72.spend24h,
                peak24Idx: peakIdx,
                peak24SharePct: peakPct,
                intervals: intervals,
                recycles: (t72.recycles ?? []).sorted(),
                compactions: (t72.compactions ?? []).sorted(),
                hasOlderThan24h: hasOlder
            )
        }

        // Graceful fallback for older runners serving only `activity48h` + `cost48h`.
        if let act = info?.activity48h {
            let start = act.start
            let end = max(start + 3600, act.end)
            let rawBuckets = info?.cost48h?.buckets ?? []
            // Expand 24 x 2h buckets into 48 x 1h buckets evenly so the 24h scrollable view still works.
            var hourly: [Double] = []
            hourly.reserveCapacity(48)
            for b in rawBuckets {
                hourly.append(b * 0.5)
                hourly.append(b * 0.5)
            }
            while hourly.count < 48 { hourly.insert(0, at: 0) }
            let rawSeries = (act.contextSeries ?? []).compactMap { pair -> (Double, Int)? in
                guard pair.count >= 2, pair[1] > 0 else { return nil }
                return (pair[0], Int(pair[1]))
            }.sorted { $0.0 < $1.0 }
            let peakTok = rawSeries.map(\.1).max() ?? 0
            let ceiling = max(declaredMax, peakTok, 1)
            let points = rawSeries.map { (ts: $0.0, frac: min(1.0, Double($0.1) / Double(ceiling))) }
            let slice24 = Array(hourly.suffix(24))
            let sum24 = slice24.reduce(0, +)
            let max24 = slice24.max() ?? 0
            let peakIdx = max24 > 0 ? slice24.firstIndex(of: max24).map { 24 + $0 } : nil
            let peakPct = (sum24 > 0 && max24 > 0) ? Int((max24 / sum24 * 100).rounded()) : 0
            return TimelineSnapshot(
                start: start,
                end: end,
                totalHours: 48,
                bucketSeconds: 3600,
                workingLabel24h: act.workingSeconds > 0 ? StepText.span(act.workingSeconds) : "0m",
                maxContext: declaredMax > 0 ? declaredMax : peakTok,
                points: points,
                hourlySpend: hourly,
                hourlyCalls: Array(repeating: 0, count: 48),
                spend24h: sum24,
                peak24Idx: peakIdx,
                peak24SharePct: peakPct,
                intervals: classifyIntervals(act.intervals, wakes: act.wakes ?? []),
                recycles: (act.recycles ?? []).sorted(),
                compactions: (act.compactions ?? []).sorted(),
                hasOlderThan24h: true
            )
        }

        let start = floor(nowFallback / 3600.0) * 3600.0 - 71.0 * 3600.0
        return TimelineSnapshot(
            start: start,
            end: nowFallback,
            totalHours: 72,
            bucketSeconds: 3600,
            workingLabel24h: "–",
            maxContext: declaredMax,
            points: [],
            hourlySpend: Array(repeating: 0, count: 72),
            hourlyCalls: Array(repeating: 0, count: 72),
            spend24h: 0,
            peak24Idx: nil,
            peak24SharePct: 0,
            intervals: [],
            recycles: [],
            compactions: [],
            hasOlderThan24h: false
        )
    }

    private func classifyIntervals(
        _ rawIntervals: [[Double]],
        wakes rawWakes: [SessionInfo.Activity48h.Wake]
    ) -> [(s: Double, e: Double, wake: WakeKind)] {
        let wakes: [(ts: Double, kind: WakeKind)] = rawWakes.compactMap { w in
            let kind = WakeKind(rawValue: w.kind) ?? .peer
            return (w.ts, kind)
        }.sorted { $0.ts < $1.ts }

        func priority(_ k: WakeKind) -> Int {
            switch k {
            case .user: 4
            case .timer: 3
            case .peer: 2
            case .system: 1
            }
        }

        return rawIntervals.compactMap { pair in
            guard pair.count >= 2 else { return nil }
            let s = pair[0], e = max(pair[0], pair[1])
            var best: WakeKind = .peer
            var bestP = 0
            for w in wakes where w.ts >= s - 900 && w.ts <= e + 180 {
                let p = priority(w.kind)
                if p > bestP { bestP = p; best = w.kind }
            }
            if bestP == 0, let prev = wakes.last(where: { $0.ts <= s && (s - $0.ts) <= 900 }) {
                best = prev.kind
            }
            return (s, e, best)
        }
    }

    private func selectedHourReadout(_ snap: TimelineSnapshot) -> String? {
        guard let idx = selectedHourIdx, idx >= 0, idx < snap.hourlySpend.count else { return nil }
        let t0 = snap.start + Double(idx) * snap.bucketSeconds
        let t1 = min(snap.end, t0 + snap.bucketSeconds)
        let spend = snap.hourlySpend[idx]
        let calls = idx < snap.hourlyCalls.count ? snap.hourlyCalls[idx] : 0
        let denom = max(snap.spend24h, snap.hourlySpend.suffix(24).reduce(0, +))
        let pctStr: String = (denom > 0 && spend > 0) ? " (\(Int((spend / denom * 100).rounded()))%)" : ""
        let callStr = calls > 0 ? ", \(calls) call\(calls == 1 ? "" : "s")" : ""
        return "\(shortClock(t0))–\(shortClock(t1))  \(money(spend))\(pctStr)\(callStr)"
    }

    private var timelineSection: some View {
        let snap = timelineSnapshot
        let dark = colorScheme == .dark
        let canvasHeight: CGFloat = 178

        return VStack(alignment: .leading, spacing: 0) {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Text("Last 24h")
                    .font(.ui(size: 12, weight: .semibold))
                    .foregroundStyle(Color.ink2)
                if snap.totalHours > 24 {
                    HStack(spacing: 2) {
                        Image(systemName: "chevron.left")
                            .font(.system(size: ui(9), weight: .semibold))
                        Text("scroll for \(snap.totalHours)h")
                            .font(.ui(size: 10.5, weight: .medium))
                    }
                    .foregroundStyle(Color(.tertiaryLabel))
                }
                Spacer(minLength: 8)
                if let readout = selectedHourReadout(snap) {
                    Text(readout)
                        .font(.ui(size: 11.5, weight: .semibold))
                        .monospacedDigit()
                        .foregroundStyle(Color.primary)
                        .lineLimit(1)
                } else {
                    Text("\(snap.workingLabel24h) active")
                        .font(.ui(size: 12, weight: .medium))
                        .monospacedDigit()
                        .foregroundStyle(Color(.tertiaryLabel))
                }
            }
            .padding(.bottom, 6)

            GeometryReader { geo in
                let viewportW = max(180, geo.size.width)
                let pxPerHr = viewportW / 24.0
                let totalSpanHours = max(24.0, (snap.end - snap.start) / 3600.0)
                let contentW = max(viewportW, ceil(totalSpanHours * pxPerHr))

                ZStack(alignment: .topLeading) {
                    ScrollView(.horizontal, showsIndicators: false) {
                        Canvas { g, size in
                            drawTimelineCanvas(
                                &g,
                                size: size,
                                snap: snap,
                                pxPerHr: pxPerHr,
                                selectedIdx: selectedHourIdx,
                                dark: dark
                            )
                        }
                        .frame(width: contentW, height: canvasHeight)
                        .contentShape(.rect)
                        .onTapGesture { loc in
                            let hrIdx = Int(floor(loc.x / pxPerHr))
                            guard hrIdx >= 0, hrIdx < snap.hourlySpend.count else { return }
                            withAnimation(Motion.quick) {
                                selectedHourIdx = (selectedHourIdx == hrIdx) ? nil : hrIdx
                            }
                        }
                    }
                    .defaultScrollAnchor(.trailing)

                    // Subtle left-edge paper fade signaling scrollable history
                    LinearGradient(
                        colors: [Color.paper.opacity(0.92), Color.paper.opacity(0)],
                        startPoint: .leading,
                        endPoint: .trailing
                    )
                    .frame(width: 20, height: canvasHeight - 20)
                    .allowsHitTesting(false)

                    // Pinned quiet inline track labels (zero separate legend rows)
                    VStack(alignment: .leading, spacing: 0) {
                        Text(snap.maxContext > 0 ? "Context (\(compact(snap.maxContext)))" : "Context")
                            .padding(.top, 20)
                        Text("API Spend / hr")
                            .padding(.top, 55)
                    }
                    .font(.ui(size: 9.5, weight: .medium))
                    .foregroundStyle(Color(.tertiaryLabel))
                    .padding(.horizontal, 3)
                    .allowsHitTesting(false)
                }
            }
            .frame(height: canvasHeight)
        }
        .help(timelineHelp(snap))
    }

    private func timelineHelp(_ snap: TimelineSnapshot) -> String {
        let cal = Calendar.current
        let fmtToday = DateFormatter()
        fmtToday.dateFormat = "HH:mm"
        let fmtOther = DateFormatter()
        fmtOther.dateFormat = "MM-dd HH:mm"
        func labelTimes(_ xs: [Double]) -> String {
            xs.sorted(by: >).map { ts in
                let d = Date(timeIntervalSince1970: ts)
                return cal.isDateInToday(d) ? fmtToday.string(from: d) : fmtOther.string(from: d)
            }.joined(separator: ", ")
        }
        var lines: [String] = []
        if !snap.recycles.isEmpty { lines.append("Recycle (R): \(labelTimes(snap.recycles))") }
        if !snap.compactions.isEmpty { lines.append("Compact (C): \(labelTimes(snap.compactions))") }
        return lines.joined(separator: "\n")
    }

    // MARK: - Dual-Track Canvas Drawing

    private func drawTimelineCanvas(
        _ g: inout GraphicsContext,
        size: CGSize,
        snap: TimelineSnapshot,
        pxPerHr: CGFloat,
        selectedIdx: Int?,
        dark: Bool
    ) {
        let w = size.width
        guard w > 20 else { return }

        let ctxTop: CGFloat = 18
        let ctxBot: CGFloat = 76
        let ctxH = ctxBot - ctxTop
        let spTop: CGFloat = 100
        let spBot: CGFloat = 146
        let spH = spBot - spTop
        let railY: CGFloat = 154
        let railH: CGFloat = 4
        let tickY: CGFloat = 171

        let xOfTs: (Double) -> CGFloat = { ts in
            max(0, min(w, CGFloat((ts - snap.start) / 3600.0) * pxPerHr))
        }
        let xOfHr: (Int) -> CGFloat = { h in
            CGFloat(h) * pxPerHr
        }

        let gridColor = Color.primary.opacity(dark ? 0.10 : 0.08)
        let trackColor = Color.primary.opacity(dark ? 0.065 : 0.048)

        // Subtle horizontal guides
        var topRule = Path()
        topRule.move(to: CGPoint(x: 0, y: ctxTop))
        topRule.addLine(to: CGPoint(x: w, y: ctxTop))
        g.stroke(topRule, with: .color(gridColor), style: StrokeStyle(lineWidth: 0.75, dash: [2, 3]))

        var ctxBase = Path()
        ctxBase.move(to: CGPoint(x: 0, y: ctxBot))
        ctxBase.addLine(to: CGPoint(x: w, y: ctxBot))
        g.stroke(ctxBase, with: .color(gridColor), lineWidth: 0.75)

        var spBase = Path()
        spBase.move(to: CGPoint(x: 0, y: spBot))
        spBase.addLine(to: CGPoint(x: w, y: spBot))
        g.stroke(spBase, with: .color(gridColor), lineWidth: 0.75)

        // Selected hour column wash
        if let sel = selectedIdx, sel >= 0, sel < snap.hourlySpend.count {
            let sx = xOfHr(sel)
            let wash = CGRect(x: sx, y: ctxTop, width: pxPerHr, height: railY + railH - ctxTop)
            g.fill(Path(roundedRect: wash, cornerRadius: Corner.mark), with: .color(Color.primary.opacity(dark ? 0.08 : 0.055)))
        }

        // Track 1: Monochrome Context Curve split cleanly across Recycle cuts
        if !snap.points.isEmpty {
            let chunks = splitPointsByTs(snap.points, cuts: snap.recycles)
            let fillGrad = Gradient(colors: [
                Color.primary.opacity(dark ? 0.16 : 0.11),
                Color.primary.opacity(0.01),
            ])
            let activeColor = Color.primary.opacity(dark ? 0.84 : 0.78)
            let idleColor = Color.primary.opacity(0.24)
            let gapPx: CGFloat = 2.5

            for chunk in chunks where !chunk.isEmpty {
                let pts = chunk.map { p -> (ts: Double, pt: CGPoint, frac: Double) in
                    var x = xOfTs(p.ts)
                    for r in snap.recycles {
                        let rx = xOfTs(r)
                        if abs(x - rx) < gapPx {
                            x = x < rx ? max(0, rx - gapPx) : min(w, rx + gapPx)
                        }
                    }
                    let y = ctxBot - CGFloat(max(0.03, min(1.0, p.frac))) * ctxH
                    return (p.ts, CGPoint(x: x, y: y), p.frac)
                }
                if pts.count == 1 {
                    let p = pts[0].pt
                    g.fill(Path(ellipseIn: CGRect(x: p.x - 1.5, y: p.y - 1.5, width: 3, height: 3)), with: .color(activeColor))
                    continue
                }
                var area = Path()
                area.move(to: CGPoint(x: pts[0].pt.x, y: ctxBot))
                area.addLine(to: pts[0].pt)
                var activePath = Path()
                var idlePath = Path()
                for i in 1..<pts.count {
                    let prev = pts[i - 1], cur = pts[i]
                    let dt = cur.ts - prev.ts
                    let isDrop = (prev.frac - cur.frac) > 0.16
                    if isDrop {
                        let corner = CGPoint(x: cur.pt.x, y: prev.pt.y)
                        area.addLine(to: corner)
                        area.addLine(to: cur.pt)
                        activePath.move(to: prev.pt)
                        activePath.addLine(to: corner)
                        activePath.addLine(to: cur.pt)
                    } else if dt > 5400 {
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
                area.addLine(to: CGPoint(x: pts[pts.count - 1].pt.x, y: ctxBot))
                area.closeSubpath()

                g.fill(
                    area,
                    with: .linearGradient(fillGrad, startPoint: CGPoint(x: 0, y: ctxTop), endPoint: CGPoint(x: 0, y: ctxBot))
                )
                g.stroke(idlePath, with: .color(idleColor), style: StrokeStyle(lineWidth: 1.1, dash: [2, 2.5]))
                g.stroke(activePath, with: .color(activeColor), style: StrokeStyle(lineWidth: 1.5, lineCap: .round, lineJoin: .round))
            }
        }

        // Track 2: Hourly Equivalent API Spend Bars
        let maxSpend = max(0.05, snap.hourlySpend.max() ?? 0)
        let barGap: CGFloat = 2.0
        let barW = max(3.0, pxPerHr - barGap)
        let barMuted = Color.primary.opacity(dark ? 0.28 : 0.23)
        let barHighlight = Color.primary

        for h in 0..<snap.hourlySpend.count {
            let v = snap.hourlySpend[h]
            let bx = xOfHr(h) + barGap / 2
            guard bx < w else { break }
            let drawW = min(barW, max(1, w - bx))
            if v <= 0.0005 {
                let tick = CGRect(x: bx, y: spBot - 1.5, width: drawW, height: 1.5)
                g.fill(Path(roundedRect: tick, cornerRadius: 0.75), with: .color(trackColor))
                continue
            }
            let bh = max(3.5, CGFloat(v / maxSpend) * spH)
            let isPeak = (snap.peak24Idx == h)
            let isSelected = (selectedIdx == h)
            let rect = CGRect(x: bx, y: spBot - bh, width: drawW, height: bh)
            g.fill(Path(roundedRect: rect, cornerRadius: 2), with: .color(isPeak || isSelected ? barHighlight : barMuted))

            if isPeak && v > 0 {
                let labelStr = snap.peak24SharePct > 0 ? "\(money(v)) (\(snap.peak24SharePct)%)" : money(v)
                let label = Text(labelStr)
                    .font(.system(size: 9.2, weight: .semibold).monospacedDigit())
                    .foregroundStyle(Color.primary)
                let resolved = g.resolve(label)
                let cx = bx + drawW / 2
                let isNearRight = (w - cx) < 34
                let isNearLeft = cx < 34
                let anchor: UnitPoint = isNearRight ? .bottomTrailing : (isNearLeft ? .bottomLeading : .bottom)
                let lx = isNearRight ? (w - 2) : (isNearLeft ? 2 : cx)
                g.draw(resolved, at: CGPoint(x: lx, y: spBot - bh - 3), anchor: anchor)
            }
        }

        // Track 3: 4 pt Wake-Colored Activity Micro-Rail (System Blue = the user only)
        let railRect = CGRect(x: 0, y: railY, width: w, height: railH)
        g.fill(Path(roundedRect: railRect, cornerRadius: railH / 2), with: .color(trackColor))
        var clippedRail = g
        clippedRail.clip(to: Path(roundedRect: railRect, cornerRadius: railH / 2))
        for iv in snap.intervals {
            let x0 = xOfTs(iv.s)
            let x1 = xOfTs(iv.e)
            let color: Color = switch iv.wake {
            case .user: Color.accentColor
            case .peer: Color.primary.opacity(dark ? 0.48 : 0.45)
            case .timer, .system: Color.primary.opacity(dark ? 0.25 : 0.22)
            }
            clippedRail.fill(
                Path(CGRect(x: x0, y: railY, width: max(2.0, x1 - x0), height: railH)),
                with: .color(color)
            )
        }

        // Continuous Recycle (R, teal solid) and Compaction (C, orange dashed) vertical cuts across BOTH tracks
        for r in snap.recycles {
            let rx = xOfTs(r)
            var cut = Path()
            cut.move(to: CGPoint(x: rx, y: ctxTop - 2))
            cut.addLine(to: CGPoint(x: rx, y: railY + railH + 2))
            g.stroke(cut, with: .color(Color.teal), style: StrokeStyle(lineWidth: 1.35, lineCap: .round))
            let badge = CGRect(x: max(1, min(w - 15, rx - 7)), y: 2, width: 14, height: 12)
            g.fill(Path(roundedRect: badge, cornerRadius: Corner.mark), with: .color(Color.teal.opacity(dark ? 0.22 : 0.14)))
            let txt = Text("R").font(.system(size: 8.5, weight: .bold)).foregroundStyle(Color.teal)
            g.draw(g.resolve(txt), at: CGPoint(x: badge.midX, y: badge.midY), anchor: .center)
        }

        for c in snap.compactions {
            let cx = xOfTs(c)
            var cut = Path()
            cut.move(to: CGPoint(x: cx, y: ctxTop - 2))
            cut.addLine(to: CGPoint(x: cx, y: railY + railH + 2))
            g.stroke(cut, with: .color(Color.orange), style: StrokeStyle(lineWidth: 1.15, dash: [2.5, 2.2]))
            let badge = CGRect(x: max(1, min(w - 15, cx - 7)), y: 2, width: 14, height: 12)
            g.fill(Path(roundedRect: badge, cornerRadius: Corner.mark), with: .color(Color.orange.opacity(dark ? 0.22 : 0.14)))
            let txt = Text("C").font(.system(size: 8.5, weight: .bold)).foregroundStyle(Color.orange)
            g.draw(g.resolve(txt), at: CGPoint(x: badge.midX, y: badge.midY), anchor: .center)
        }

        // Clean 6-hour local wall-clock ticks (00:00, 06:00, 12:00, 18:00) + "Now"
        let tzOffset = Double(TimeZone.current.secondsFromGMT())
        let step6h = 6.0 * 3600.0
        let first6h = ceil((snap.start + tzOffset) / step6h) * step6h - tzOffset
        var tickTs = first6h
        while tickTs < snap.end - 1800 {
            let tx = xOfTs(tickTs)
            let clk = shortClock(tickTs)
            if clk == "00:00" {
                var mid = Path()
                mid.move(to: CGPoint(x: tx, y: ctxTop))
                mid.addLine(to: CGPoint(x: tx, y: railY))
                g.stroke(mid, with: .color(gridColor), style: StrokeStyle(lineWidth: 0.75, dash: [2, 3]))
            }
            let label = Text(clk)
                .font(.system(size: 9.5).monospacedDigit())
                .foregroundStyle(Color(.tertiaryLabel))
            g.draw(g.resolve(label), at: CGPoint(x: tx, y: tickY), anchor: .center)
            tickTs += step6h
        }

        let nowLabel = Text("Now")
            .font(.system(size: 9.5, weight: .semibold))
            .foregroundStyle(Color.ink2)
        g.draw(g.resolve(nowLabel), at: CGPoint(x: w - 2, y: tickY), anchor: .trailing)
    }

    private func splitPointsByTs(
        _ pts: [(ts: Double, frac: Double)],
        cuts: [Double]
    ) -> [[(ts: Double, frac: Double)]] {
        guard !cuts.isEmpty else { return [pts] }
        var out: [[(ts: Double, frac: Double)]] = []
        var cur: [(ts: Double, frac: Double)] = []
        var ci = 0
        for p in pts {
            while ci < cuts.count && p.ts >= cuts[ci] {
                if !cur.isEmpty { out.append(cur); cur = [] }
                ci += 1
            }
            cur.append(p)
        }
        if !cur.isEmpty { out.append(cur) }
        return out
    }

    // MARK: - Current Context Bar (Monochrome Tonal Ramp, Legend-Free Caption)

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
            case "results", "tools": tools += g.tokens
            case "thinking": thinking += g.tokens
            default: other += g.tokens
            }
        }
        if messages + tools + thinking + other == 0, c.used > 0 {
            messages = c.used
        }
        let raw: [(String, String, Int, Double)] = [
            ("messages", "Msg", messages, 0.84),
            ("tools", "Tools", tools, 0.54),
            ("thinking", "Think", thinking, 0.34),
            ("other", "Other", other, 0.17),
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
        let caption = buckets.map { "\($0.label) \(compact($0.tokens))" }.joined(separator: "   ")

        return VStack(alignment: .leading, spacing: 0) {
            HStack(alignment: .firstTextBaseline) {
                Text("Context")
                    .font(.ui(size: 12, weight: .semibold))
                    .foregroundStyle(Color.ink2)
                Spacer(minLength: 8)
                HStack(alignment: .firstTextBaseline, spacing: 4) {
                    Text(used)
                        .font(.ui(size: 14, weight: .semibold))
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
                let totalGap = CGFloat(max(0, buckets.count - 1)) * gap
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
            .frame(height: 6.5)

            if !caption.isEmpty {
                Text(caption)
                    .font(.ui(size: 11))
                    .monospacedDigit()
                    .foregroundStyle(Color(.tertiaryLabel))
                    .lineLimit(1)
                    .padding(.top, 7)
            }
        }
        .help(contextHelp)
    }

    private var contextHelp: String {
        guard let c = info?.context else { return "" }
        return c.groups.filter { $0.tokens > 0 }.map { "\($0.name) \(compact($0.tokens))" }.joined(separator: "\n")
    }

    // MARK: - Active & Upcoming (Background Tasks, Check-ins, Subscriptions)

    private var triggersSection: some View {
        let bgTasks = model.details[id]?.state.backgroundTasks ?? []
        let wakes = info?.triggers?.scheduledWakes ?? []
        let subs = info?.triggers?.subscriptions ?? []
        let visibleSubs = showAllSubs ? subs : Array(subs.prefix(3))
        let hiddenSubCount = max(0, subs.count - visibleSubs.count)
        let isEmpty = bgTasks.isEmpty && wakes.isEmpty && subs.isEmpty

        let summaryText: String = {
            var parts: [String] = []
            if !bgTasks.isEmpty { parts.append("\(bgTasks.count) running") }
            if !wakes.isEmpty { parts.append("\(wakes.count) check-in\(wakes.count == 1 ? "" : "s")") }
            if !subs.isEmpty { parts.append("\(subs.count) sub\(subs.count == 1 ? "" : "s")") }
            return parts.isEmpty ? "Quiet" : parts.joined(separator: ", ")
        }()

        return VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .firstTextBaseline) {
                Text("Active & Upcoming")
                    .font(.ui(size: 12, weight: .semibold))
                    .foregroundStyle(Color.ink2)
                Spacer(minLength: 8)
                Text(summaryText)
                    .font(.ui(size: 11.5))
                    .monospacedDigit()
                    .foregroundStyle(Color(.tertiaryLabel))
            }

            if isEmpty {
                HStack(spacing: 10) {
                    triggerIconTile {
                        Image(systemName: "moon")
                            .font(.system(size: ui(11.5), weight: .medium))
                            .foregroundStyle(Color(.tertiaryLabel))
                    }
                    VStack(alignment: .leading, spacing: 1.5) {
                        Text("Passive only")
                            .font(.ui(size: 13, weight: .medium))
                            .foregroundStyle(Color.ink2)
                        Text("No scheduled check-ins, subscriptions, or background tasks")
                            .font(.ui(size: 11))
                            .foregroundStyle(Color(.tertiaryLabel))
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    Spacer(minLength: 0)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 11)
                .background(Color.pillFill, in: .rect(cornerRadius: Corner.block))
            } else {
                VStack(spacing: 0) {
                    ForEach(Array(bgTasks.enumerated()), id: \.element.id) { idx, task in
                        backgroundTaskRow(task)
                        if idx < bgTasks.count - 1 || !wakes.isEmpty || !subs.isEmpty {
                            triggerRowDivider
                        }
                    }

                    ForEach(Array(wakes.enumerated()), id: \.element.id) { idx, wake in
                        scheduledWakeRow(wake)
                        if idx < wakes.count - 1 || !subs.isEmpty {
                            triggerRowDivider
                        }
                    }

                    ForEach(Array(visibleSubs.enumerated()), id: \.offset) { idx, sub in
                        subscriptionRow(sub)
                        if idx < visibleSubs.count - 1 || hiddenSubCount > 0 || (showAllSubs && subs.count > 3) {
                            triggerRowDivider
                        }
                    }

                    if hiddenSubCount > 0 {
                        Button {
                            withAnimation(Motion.quick) { showAllSubs = true }
                        } label: {
                            HStack(spacing: 10) {
                                triggerIconTile {
                                    Image(systemName: "bell")
                                        .font(.system(size: ui(11), weight: .medium))
                                        .foregroundStyle(Color(.tertiaryLabel))
                                }
                                VStack(alignment: .leading, spacing: 1) {
                                    Text("+\(hiddenSubCount) more subscription\(hiddenSubCount == 1 ? "" : "s")")
                                        .font(.ui(size: 12.5, weight: .medium))
                                        .foregroundStyle(Color.ink2)
                                    Text("Show all \(subs.count) channel listeners")
                                        .font(.ui(size: 11))
                                        .foregroundStyle(Color(.tertiaryLabel))
                                }
                                Spacer(minLength: 6)
                                Image(systemName: "chevron.down")
                                    .font(.system(size: ui(10.5), weight: .semibold))
                                    .foregroundStyle(Color(.tertiaryLabel))
                            }
                            .padding(.horizontal, 11)
                            .padding(.vertical, 9)
                            .contentShape(.rect)
                        }
                        .buttonStyle(.plain)
                    } else if showAllSubs && subs.count > 3 {
                        Button {
                            withAnimation(Motion.quick) { showAllSubs = false }
                        } label: {
                            HStack {
                                Spacer(minLength: 0)
                                Text("Show fewer subscriptions")
                                    .font(.ui(size: 11.5, weight: .medium))
                                    .foregroundStyle(Color.ink2)
                                Spacer(minLength: 0)
                            }
                            .padding(.vertical, 8)
                            .contentShape(.rect)
                        }
                        .buttonStyle(.plain)
                    }
                }
                .background(Color.pillFill, in: .rect(cornerRadius: Corner.block))
            }
        }
    }

    private var triggerRowDivider: some View {
        Rectangle()
            .fill(Color.cardHairline)
            .frame(height: 0.5)
            .padding(.leading, 45)
    }

    private func triggerIconTile<Content: View>(@ViewBuilder _ content: () -> Content) -> some View {
        content()
            .frame(width: 24, height: 24)
            .background(Color.paper, in: .rect(cornerRadius: Corner.row))
            .overlay(
                RoundedRectangle(cornerRadius: Corner.row, style: .continuous)
                    .strokeBorder(Color.cardHairline, lineWidth: 0.5)
            )
    }

    @ViewBuilder
    private func backgroundTaskRow(_ task: BackgroundTask) -> some View {
        let elapsed: String? = task.since.map { StepText.span(max(1, Date().timeIntervalSince1970 - $0)) }
        let subtitle: String = {
            let kind = (task.kind ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            return kind.isEmpty ? "Background task" : "Background \(kind)"
        }()

        let row = HStack(spacing: 10) {
            triggerIconTile {
                NativeSpinner(size: 11.5)
            }
            VStack(alignment: .leading, spacing: 1.5) {
                Text(task.title.isEmpty ? "Background task" : task.title)
                    .font(.ui(size: 12.5, weight: .medium))
                    .foregroundStyle(Color.primary)
                    .lineLimit(1)
                Text(subtitle)
                    .font(.ui(size: 11))
                    .foregroundStyle(Color(.tertiaryLabel))
                    .lineLimit(1)
            }
            .frame(minWidth: 0, maxWidth: .infinity, alignment: .leading)

            if let elapsed {
                Text(elapsed)
                    .font(.ui(size: 12, weight: .semibold))
                    .monospacedDigit()
                    .foregroundStyle(Color.green)
            }
            if task.conversation != nil {
                Image(systemName: "chevron.right")
                    .font(.system(size: ui(10), weight: .semibold))
                    .foregroundStyle(Color(.tertiaryLabel))
            }
        }
        .padding(.horizontal, 11)
        .padding(.vertical, 9)
        .contentShape(.rect)

        if let conv = task.conversation, !conv.isEmpty {
            Button {
                runAfterDismiss { nav.openInMain(conv) }
            } label: {
                row
            }
            .buttonStyle(.plain)
        } else {
            row
        }
    }

    private func scheduledWakeRow(_ wake: SessionInfo.Triggers.ScheduledWake) -> some View {
        let title = wake.title.isEmpty ? "Scheduled check-in" : wake.title
        let sub: String = wake.selfWake
            ? (wake.channel.isEmpty ? "Self check-in" : "Check-in in #\(wake.channel)")
            : "Check-in from @\(wake.sender)"
        return HStack(spacing: 10) {
            triggerIconTile {
                Image(systemName: "clock")
                    .font(.system(size: ui(11.5), weight: .medium))
                    .foregroundStyle(Color.ink2)
            }
            VStack(alignment: .leading, spacing: 1.5) {
                Text(title)
                    .font(.ui(size: 12.5, weight: .medium))
                    .foregroundStyle(Color.primary)
                    .lineLimit(1)
                model.agentText(sub, size: 11)
                    .font(.ui(size: 11))
                    .foregroundStyle(Color(.tertiaryLabel))
                    .lineLimit(1)
                    .agentSpans()
            }
            .frame(minWidth: 0, maxWidth: .infinity, alignment: .leading)

            VStack(alignment: .trailing, spacing: 1) {
                Text(shortClock(wake.at))
                    .font(.ui(size: 12, weight: .semibold))
                    .monospacedDigit()
                    .foregroundStyle(Color.primary)
                Text(relativeCountdown(wake.at))
                    .font(.ui(size: 10.5))
                    .monospacedDigit()
                    .foregroundStyle(Color(.tertiaryLabel))
            }
            .fixedSize()
        }
        .padding(.horizontal, 11)
        .padding(.vertical, 9)
    }

    private func subscriptionRow(_ sub: SessionInfo.Triggers.Subscription) -> some View {
        let channelLabel = sub.channel == "*" ? "All channels" : "#\(sub.channel)"
        let filterText = sub.sender.isEmpty ? "all posts" : "from @\(sub.sender)"
        return HStack(spacing: 10) {
            triggerIconTile {
                Image(systemName: "bell")
                    .font(.system(size: ui(11.5), weight: .medium))
                    .foregroundStyle(Color.ink2)
            }
            VStack(alignment: .leading, spacing: 1.5) {
                HStack(spacing: 5) {
                    Text(channelLabel)
                        .font(.ui(size: 12.5, weight: .medium))
                        .foregroundStyle(Color.primary)
                        .lineLimit(1)
                    model.agentText(filterText, size: 12)
                        .font(.ui(size: 12))
                        .foregroundStyle(Color.ink2)
                        .lineLimit(1)
                        .agentSpans()
                }
                Text(sub.once ? "One-shot subscription" : "Persistent subscription")
                    .font(.ui(size: 11))
                    .foregroundStyle(Color(.tertiaryLabel))
                    .lineLimit(1)
            }
            .frame(minWidth: 0, maxWidth: .infinity, alignment: .leading)

            Text(sub.once ? "Once" : "Always")
                .font(.ui(size: 10.5, weight: .medium))
                .foregroundStyle(Color.ink2)
                .padding(.horizontal, 7.5)
                .padding(.vertical, 2.5)
                .background(Color.paper, in: Capsule())
                .fixedSize()
        }
        .padding(.horizontal, 11)
        .padding(.vertical, 9)
    }

    private func shortClock(_ ts: Double) -> String {
        let d = Date(timeIntervalSince1970: ts)
        let f = DateFormatter()
        f.dateFormat = "HH:mm"
        return f.string(from: d)
    }

    private func relativeCountdown(_ ts: Double) -> String {
        let mins = Int(((ts - Date().timeIntervalSince1970) / 60).rounded())
        if mins <= 0 { return "due now" }
        if mins < 60 { return "in \(mins)m" }
        let h = mins / 60
        let m = mins % 60
        if h < 18 { return m > 0 ? "in \(h)h \(m)m" : "in \(h)h" }
        if Calendar.current.isDateInTomorrow(Date(timeIntervalSince1970: ts)) { return "tomorrow" }
        let f = DateFormatter()
        f.dateFormat = "MMM d"
        return f.string(from: Date(timeIntervalSince1970: ts))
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
            .frame(height: wideLayout ? ui(32) : 34)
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

// MARK: - Full-Conversation Steps Trace (Option A — Chronological Timeline + Mac M2 Master-Detail)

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
    let splitMode: Bool

    @State private var filter: StepsFilter = .all
    @State private var loadingOlder = false
    @State private var didInitialScroll = false
    @State private var selectedStep: Item? = nil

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

    private func buildEntries(from items: [Item]) -> [TraceEntry] {
        var out: [TraceEntry] = []
        var curOpener: Item? = nil
        var curSteps: [Item] = []

        func flush(isLatest: Bool) {
            let visibleSteps = curSteps.filter(matchesFilter)
            let includeForOpener = (filter == .all || filter == .messages) && curOpener != nil
            if includeForOpener || !visibleSteps.isEmpty {
                let turnID = curOpener?.id ?? visibleSteps.first?.id ?? "turn-\(out.count)"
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

        if splitMode {
            HStack(spacing: 0) {
                stepsColumn(stats: stats, entries: entries, lastID: lastID)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)

                Rectangle()
                    .fill(Color.cardHairline)
                    .frame(width: 0.5)

                Group {
                    if let active = selectedStep {
                        StepDetail(item: active, sessionID: id, embedded: true)
                            .environment(model)
                    } else {
                        ContentUnavailableView(
                            "Select a Step",
                            systemImage: "sidebar.right",
                            description: Text("Inspect full tool input, output, or thinking.")
                        )
                    }
                }
                .frame(width: ui(376))
                .frame(maxHeight: .infinity)
                .background(Color(.secondarySystemBackground).opacity(0.55))
                .animatedSwap(selectedStep?.id, animation: Motion.quick)
            }
            .onAppear {
                if selectedStep == nil {
                    selectedStep = items.last(where: { $0.kind == "tool" || $0.kind == "thought" })
                }
            }
        } else {
            stepsColumn(stats: stats, entries: entries, lastID: lastID)
        }
    }

    private func stepsColumn(
        stats: (total: Int, tools: Int, thinking: Int, messages: Int),
        entries: [TraceEntry],
        lastID: String?
    ) -> some View {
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
        let isSelected = splitMode && selectedStep?.id == item.id
        switch item.kind {
        case "tool":
            if splitMode {
                Button {
                    selectedStep = item
                } label: {
                    toolStepRow(item, turnRunning: turnRunning, selected: isSelected)
                }
                .buttonStyle(.plain)
            } else {
                NavigationLink(value: item) {
                    toolStepRow(item, turnRunning: turnRunning, selected: false)
                }
                .buttonStyle(.plain)
            }
        case "thought":
            if splitMode {
                Button {
                    selectedStep = item
                } label: {
                    thoughtStepRow(item, selected: isSelected)
                }
                .buttonStyle(.plain)
            } else {
                NavigationLink(value: item) {
                    thoughtStepRow(item, selected: false)
                }
                .buttonStyle(.plain)
            }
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

    private func toolStepRow(_ item: Item, turnRunning: Bool, selected: Bool) -> some View {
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
                if !splitMode {
                    Image(systemName: "chevron.right")
                        .font(.system(size: ui(10), weight: .semibold))
                        .foregroundStyle(Color(.tertiaryLabel))
                }
            }
            .fixedSize()
        }
        .padding(.horizontal, 7)
        .padding(.vertical, 6)
        .background(selected || isRunning ? Color.pillFill : Color.clear, in: .rect(cornerRadius: Corner.row))
        .contentShape(.rect)
    }

    private func thoughtStepRow(_ item: Item, selected: Bool) -> some View {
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

            if !splitMode {
                Image(systemName: "chevron.right")
                    .font(.system(size: ui(10), weight: .semibold))
                    .foregroundStyle(Color(.tertiaryLabel))
                    .padding(.top, 3)
            }
        }
        .padding(.horizontal, 7)
        .padding(.vertical, 5)
        .background(selected ? Color.pillFill : Color.clear, in: .rect(cornerRadius: Corner.row))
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

// MARK: - Unified Two-Tab Agent Detail Sheet (iPhone Tall Sheet + Mac/iPad Option M2 Wide Sheet)

/// Presents the two-tab Agent Detail (`Status` | `Steps`) as a native sheet across all platforms:
/// - iPhone & compact iPad: generous bottom sheet (`.fraction(0.86)` on `Status`, `.large` on `Steps`).
/// - Mac Catalyst & regular iPad (Option M2): centered wide desktop sheet (`840 x 620 pt` on Mac)
///   with a 2-column `Status` view and a Master-Detail `Steps` split—replacing the old small popover.
struct AgentCardSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(Nav.self) private var nav
    @Environment(\.dismiss) private var dismiss
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass

    let id: String
    var initialTab: AgentDetailTab = .status
    /// Registers a follow-up action (Rename, Change Avatar, Archive, Open Parent) to run in the
    /// sheet's `onDismiss` callback after UIKit finishes dismissing.
    let scheduleAfterDismiss: (@escaping @MainActor () -> Void) -> Void

    @State private var tab: AgentDetailTab
    @State private var selectedDetent: PresentationDetent

    private var isWideDesktop: Bool {
#if targetEnvironment(macCatalyst)
        true
#else
        UIDevice.current.userInterfaceIdiom != .phone && horizontalSizeClass == .regular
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
        NavigationStack {
            VStack(spacing: 0) {
                if isWideDesktop {
                    desktopTopBar
                    Rectangle()
                        .fill(Color.cardHairline)
                        .frame(height: 0.5)
                } else if tab == .steps {
                    compactStepsHeader
                } else {
                    Picker("Detail View", selection: $tab) {
                        Text("Status").tag(AgentDetailTab.status)
                        Text(stepCount > 0 ? "Steps (\(stepCount))" : "Steps").tag(AgentDetailTab.steps)
                    }
                    .pickerStyle(.segmented)
                    .labelsHidden()
                    .padding(.horizontal, ui(18))
                    .padding(.top, 18)
                    .padding(.bottom, 4)
                }

                Group {
                    if tab == .status {
                        AgentScanCard(
                            id: id,
                            look: look,
                            state: state,
                            wideLayout: isWideDesktop,
                            dismissAndRun: { action in
                                scheduleAfterDismiss(action)
                                dismiss()
                            }
                        )
                    } else {
                        AgentStepsListView(id: id, splitMode: isWideDesktop)
                    }
                }
                .animatedSwap(tab, animation: Motion.quick)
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
        .environment(model)
        .environment(nav)
        .modifier(AgentDetailSheetSizing(isWideDesktop: isWideDesktop, selectedDetent: $selectedDetent))
        .onChange(of: tab) { _, next in
            guard !isWideDesktop else { return }
            withAnimation(Motion.slow) {
                selectedDetent = next == .steps ? .large : .fraction(0.86)
            }
        }
        .background {
            Button("Close") { dismiss() }
                .keyboardShortcut(.cancelAction)
                .hidden()
        }
    }

    private var desktopTopBar: some View {
        ZStack {
            HStack(spacing: 9) {
                if tab == .steps {
                    AgentIcon(look: look, size: ui(24), state: state)
                    Text(facts.name)
                        .font(.ui(size: 14, weight: .semibold))
                        .foregroundStyle(Color.primary)
                        .lineLimit(1)
                } else {
                    Text("Agent Detail")
                        .font(.ui(size: 13, weight: .semibold))
                        .foregroundStyle(Color.ink2)
                }
                Spacer(minLength: 12)
                Button { dismiss() } label: {
                    Image(systemName: "xmark")
                        .font(.system(size: ui(11.5), weight: .semibold))
                        .foregroundStyle(Color.ink2)
                        .frame(width: 26, height: 26)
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
            .frame(width: ui(236))
        }
        .padding(.horizontal, ui(18))
        .frame(height: ui(52))
    }

    private var compactStepsHeader: some View {
        VStack(spacing: 9) {
            HStack(spacing: 9) {
                AgentIcon(look: look, size: ui(26), state: state)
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
        .padding(.horizontal, ui(16))
        .padding(.top, 16)
        .padding(.bottom, 8)
    }
}

private struct AgentDetailSheetSizing: ViewModifier {
    let isWideDesktop: Bool
    @Binding var selectedDetent: PresentationDetent

    @ViewBuilder
    func body(content: Content) -> some View {
#if targetEnvironment(macCatalyst)
        content
            .frame(minWidth: 780, idealWidth: 840, minHeight: 560, idealHeight: 620)
#else
        if isWideDesktop {
            content
                .presentationSizing(.page)
        } else {
            content
                .presentationDetents([.fraction(0.86), .large], selection: $selectedDetent)
                .presentationDragIndicator(.visible)
        }
#endif
    }
}
