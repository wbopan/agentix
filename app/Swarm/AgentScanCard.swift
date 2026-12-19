import SwiftUI
import UIKit

/// Active tab inside the on-demand Agent Detail sheet (used on compact iPhone; wide Mac/iPad uses
/// the unified Trace Studio where timeline and steps appear together on one large canvas).
enum AgentDetailTab: String, CaseIterable, Hashable {
    case status
    case steps
}

// MARK: - Shared Trace Categories & Timeline Controls

/// Semantic step category shared by the trajectory call-dot strip, multi-select filter chips,
/// collapsible Turn cards, and full-content reader. System Blue is strictly reserved for the user.
private enum TraceCategory: String, CaseIterable, Identifiable, Hashable {
    case user
    case message
    case shell
    case file
    case board
    case thought
    case error
    case wake

    var id: String { rawValue }

    /// Filter chips shown in the trace toolbar (Wake merges into User/Trigger filter or All).
    static let filterCases: [TraceCategory] = [.user, .message, .shell, .file, .board, .thought, .error]

    /// Quiet inline dot key shown above the trajectory timeline.
    static let dotKeyCases: [TraceCategory] = [.user, .message, .shell, .file, .board, .thought, .error]

    var label: String {
        switch self {
        case .user: return "User"
        case .wake: return "Wake"
        case .message: return "Replies"
        case .shell: return "Shell"
        case .file: return "Files"
        case .board: return "Board"
        case .thought: return "Think"
        case .error: return "Errors"
        }
    }

    var shortLabel: String {
        switch self {
        case .user: return "User"
        case .wake: return "Wake"
        case .message: return "Reply"
        case .shell: return "Shell"
        case .file: return "File"
        case .board: return "Board"
        case .thought: return "Think"
        case .error: return "Error"
        }
    }

    var color: Color {
        switch self {
        case .user: return Color.accentColor
        case .wake: return Color.ink2
        case .message: return Color.green
        case .shell: return Color.orange
        case .file: return Color.teal
        case .board: return Color.indigo
        case .thought: return Color(.tertiaryLabel)
        case .error: return Color.red
        }
    }

    static func fromCode(_ raw: String) -> TraceCategory {
        TraceCategory(rawValue: raw.lowercased()) ?? .file
    }

    static func classify(_ item: Item) -> TraceCategory {
        switch item.kind {
        case "user":
            return .user
        case "inbox", "wake":
            let hasCite = !(item.cite?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
            return hasCite ? .user : .wake
        case "agent", "commentary":
            return .message
        case "thought":
            return .thought
        case "error":
            return .error
        case "tool":
            guard let t = item.tool else { return .file }
            if t.status == "failed" { return .error }
            let nm = (t.name ?? "").lowercased()
            let ic = (t.icon ?? "").lowercased()
            if nm.contains("send_message") || nm == "user_message" {
                return .message
            }
            if ["post", "read_board", "agentix", "spawn", "agents", "conversation", "no_reply", "subscribe"].contains(where: { nm.contains($0) }) {
                return .board
            }
            if ic == "terminal" || ic == "command"
                || ["command", "exec", "bash", "shell", "terminal"].contains(where: { nm.contains($0) }) {
                return .shell
            }
            return .file
        default:
            return .wake
        }
    }
}

private enum TimelineWindow: Int, CaseIterable, Identifiable {
    case h6 = 6
    case h24 = 24
    case h72 = 72

    var id: Int { rawValue }
    var label: String { "\(rawValue)h" }
    var seconds: Double { Double(rawValue) * 3600.0 }
}

private enum SpendGranularity: Int, CaseIterable, Identifiable {
    case m5 = 300
    case m15 = 900
    case h1 = 3600

    var id: Int { rawValue }
    var label: String {
        switch self {
        case .m5: return "5m"
        case .m15: return "15m"
        case .h1: return "1h"
        }
    }
    var seconds: Double { Double(rawValue) }
}

// MARK: - Synchronized Trajectory & Spend Timeline (Context + Categorized Call Dots + 5m/15m/1h Spend)

private struct TrajectorySnapshot {
    var start: Double
    var end: Double
    var bucketSeconds: Double
    var spend: [Double]
    var calls: [Int]
    var spendWindowTotal: Double
    var spend24h: Double
    var workingLabel24h: String
    var maxContext: Int
    var points: [(ts: Double, frac: Double)]
    var dots: [(ts: Double, cat: TraceCategory, n: Int)]
    var peakIdx: Int?
    var peakSharePct: Int
    var recycles: [Double]
    var compactions: [Double]
    var activeGranularity: SpendGranularity
}

private struct TrajectoryTimelineView: View {
    @Environment(\.colorScheme) private var colorScheme

    let info: SessionInfo?
    let liveItems: [Item]
    let compactMode: Bool
    @Binding var window: TimelineWindow
    @Binding var granularity: SpendGranularity
    @Binding var selectedSlotIdx: Int?
    var onSelectSlotTimestamp: ((Double) -> Void)? = nil

    private var snapshot: TrajectorySnapshot {
        let nowFallback = Date().timeIntervalSince1970
        let declaredMax = info?.context?.max ?? 0
        let t72 = info?.timeline72h
        let act48 = info?.activity48h

        let end = max(t72?.end ?? act48?.end ?? nowFallback, liveItems.compactMap(\.ts).max() ?? 0)

        // Pick best available spend bucket series for requested granularity, gracefully falling back
        // to hourly buckets when talking to a runner that has not restarted with fine buckets yet.
        let activeGran: SpendGranularity
        let rawStart: Double
        let bucketSec: Double
        let rawSpend: [Double]
        let rawCalls: [Int]

        if granularity == .m5, let s5 = t72?.spend5m, !s5.isEmpty, let st5 = t72?.spend5mStart {
            activeGran = .m5
            rawStart = st5
            bucketSec = 300
            rawSpend = s5
            rawCalls = t72?.calls5m ?? Array(repeating: 0, count: s5.count)
        } else if (granularity == .m15 || granularity == .m5),
                  let s15 = t72?.spend15m, !s15.isEmpty, let st15 = t72?.fineStart {
            activeGran = .m15
            rawStart = st15
            bucketSec = t72?.fineBucketSeconds ?? 900
            rawSpend = s15
            rawCalls = t72?.calls15m ?? Array(repeating: 0, count: s15.count)
        } else if let t72 {
            activeGran = .h1
            rawStart = t72.start
            bucketSec = max(60, t72.bucketSeconds)
            rawSpend = t72.hourlySpend
            rawCalls = t72.hourlyCalls ?? Array(repeating: 0, count: t72.hourlySpend.count)
        } else if let act48 {
            activeGran = .h1
            rawStart = act48.start
            bucketSec = 3600
            var hourly: [Double] = []
            for b in (info?.cost48h?.buckets ?? []) {
                hourly.append(b * 0.5)
                hourly.append(b * 0.5)
            }
            while hourly.count < 48 { hourly.insert(0, at: 0) }
            rawStart = act48.start
            rawSpend = hourly
            rawCalls = Array(repeating: 0, count: hourly.count)
        } else {
            activeGran = granularity
            let count = max(24, Int((window.seconds / granularity.seconds).rounded()))
            rawStart = floor(end / granularity.seconds) * granularity.seconds - Double(count - 1) * granularity.seconds
            bucketSec = granularity.seconds
            rawSpend = Array(repeating: 0, count: count)
            rawCalls = Array(repeating: 0, count: count)
        }

        let effectiveEnd = max(rawStart + bucketSec, end)
        let rawSeries: [(Double, Int)] = ((t72?.contextSeries ?? act48?.contextSeries) ?? []).compactMap { pair in
            guard pair.count >= 2, pair[1] > 0 else { return nil }
            return (pair[0], Int(pair[1]))
        }.sorted { $0.0 < $1.0 }
        let peakTok = rawSeries.map(\.1).max() ?? 0
        let ceiling = max(declaredMax, peakTok, 1)
        let points = rawSeries.map { (ts: $0.0, frac: min(1.0, Double($0.1) / Double(ceiling))) }

        // Combine server callDots (72h across recycles) with local live items so dots are always up to date.
        var dotBins: [String: (ts: Double, cat: TraceCategory, n: Int)] = [:]
        for d in (t72?.callDots ?? []) where d.ts >= rawStart && d.ts <= effectiveEnd {
            let cat = TraceCategory.fromCode(d.cat)
            let key = "\(Int(d.ts / 60))-\(cat.rawValue)"
            if let prev = dotBins[key] {
                dotBins[key] = (prev.ts, cat, max(prev.n, d.n))
            } else {
                dotBins[key] = (d.ts, cat, max(1, d.n))
            }
        }
        for it in liveItems {
            guard let ts = it.ts, ts >= rawStart, ts <= effectiveEnd else { continue }
            guard ["user", "inbox", "wake", "agent", "commentary", "thought", "tool", "error"].contains(it.kind) else { continue }
            let cat = TraceCategory.classify(it)
            let key = "\(Int(ts / 60))-\(cat.rawValue)"
            if let prev = dotBins[key] {
                dotBins[key] = (prev.ts, cat, prev.n + 1)
            } else {
                dotBins[key] = (ts, cat, 1)
            }
        }
        let dots = dotBins.values.sorted { $0.ts < $1.ts }

        // Compute peak within the visible trailing window (e.g. last 24h or 6h)
        let visibleSlots = min(rawSpend.count, max(1, Int((window.seconds / bucketSec).rounded())))
        let sliceStart = max(0, rawSpend.count - visibleSlots)
        let slice = Array(rawSpend[sliceStart..<rawSpend.count])
        let windowTotal = slice.reduce(0, +)
        let maxVal = slice.max() ?? 0
        var peakIdx: Int? = nil
        var peakPct = 0
        if maxVal > 0, let localIdx = slice.firstIndex(of: maxVal) {
            peakIdx = sliceStart + localIdx
            let denom = max(windowTotal, 0.0001)
            peakPct = Int((maxVal / denom * 100).rounded())
        }

        let workSec = t72?.workingSeconds24h ?? act48?.workingSeconds ?? 0
        let workLbl = workSec > 0 ? StepText.span(workSec) : "0m"

        return TrajectorySnapshot(
            start: rawStart,
            end: effectiveEnd,
            bucketSeconds: bucketSec,
            spend: rawSpend,
            calls: rawCalls,
            spendWindowTotal: windowTotal,
            spend24h: t72?.spend24h ?? info?.cost48h?.total ?? windowTotal,
            workingLabel24h: workLbl,
            maxContext: declaredMax > 0 ? declaredMax : peakTok,
            points: points,
            dots: dots,
            peakIdx: peakIdx,
            peakSharePct: peakPct,
            recycles: (t72?.recycles ?? act48?.recycles ?? []).sorted(),
            compactions: (t72?.compactions ?? act48?.compactions ?? []).sorted(),
            activeGranularity: activeGran
        )
    }

    private func selectedReadout(_ snap: TrajectorySnapshot) -> String? {
        guard let idx = selectedSlotIdx, idx >= 0, idx < snap.spend.count else { return nil }
        let t0 = snap.start + Double(idx) * snap.bucketSeconds
        let t1 = min(snap.end, t0 + snap.bucketSeconds)
        let v = snap.spend[idx]
        let c = idx < snap.calls.count ? snap.calls[idx] : 0
        let denom = max(snap.spendWindowTotal, snap.spend24h)
        let pct = (denom > 0 && v > 0) ? " (\(Int((v / denom * 100).rounded()))%)" : ""
        let callStr = c > 0 ? " \(c) call\(c == 1 ? "" : "s")" : ""
        return "\(clockHM(t0))–\(clockHM(t1))  \(money(v))\(pct)\(callStr)"
    }

    var body: some View {
        let snap = snapshot
        let dark = colorScheme == .dark
        let canvasHeight: CGFloat = compactMode ? 196 : 186

        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: ui(8)) {
                if !compactMode {
                    Text("Trajectory & Spend")
                        .font(.ui(size: 12, weight: .semibold))
                        .foregroundStyle(Color.primary)
                }

                segmentedTiny(
                    options: TimelineWindow.allCases,
                    selection: $window,
                    label: \.label
                )

                segmentedTiny(
                    options: SpendGranularity.allCases,
                    selection: $granularity,
                    label: \.label
                )

                if !compactMode {
                    HStack(spacing: ui(8)) {
                        ForEach(TraceCategory.dotKeyCases) { cat in
                            HStack(spacing: 3.5) {
                                Circle()
                                    .fill(cat.color)
                                    .frame(width: 6, height: 6)
                                Text(cat.shortLabel)
                                    .font(.ui(size: 10.5))
                                    .foregroundStyle(Color.ink2)
                            }
                        }
                    }
                    .padding(.leading, 4)
                }

                Spacer(minLength: 6)

                if let readout = selectedReadout(snap) {
                    Text(readout)
                        .font(.ui(size: 11, weight: .semibold))
                        .monospacedDigit()
                        .foregroundStyle(Color.primary)
                        .padding(.horizontal, 9)
                        .padding(.vertical, 3)
                        .background(Color.paper, in: Capsule())
                        .overlay(Capsule().strokeBorder(Color.cardHairline, lineWidth: 0.5))
                        .lineLimit(1)
                } else {
                    HStack(spacing: 8) {
                        Text("\(snap.workingLabel24h) active")
                        if !snap.compactions.isEmpty {
                            Text("\(snap.compactions.count) compaction\(snap.compactions.count == 1 ? "" : "s")")
                        }
                    }
                    .font(.ui(size: 11))
                    .monospacedDigit()
                    .foregroundStyle(Color(.tertiaryLabel))
                    .lineLimit(1)
                }
            }

            GeometryReader { geo in
                let viewportW = max(200, geo.size.width)
                let visibleSeconds = min(window.seconds, max(snap.bucketSeconds * 4, snap.end - snap.start))
                let pxPerSec = viewportW / max(1, visibleSeconds)
                let totalSpan = max(visibleSeconds, snap.end - snap.start)
                let contentW = max(viewportW, ceil(totalSpan * pxPerSec))

                ZStack(alignment: .topLeading) {
                    ScrollView(.horizontal, showsIndicators: false) {
                        Canvas { g, size in
                            drawTrajectoryCanvas(
                                &g,
                                size: size,
                                snap: snap,
                                pxPerSec: pxPerSec,
                                selectedIdx: selectedSlotIdx,
                                dark: dark
                            )
                        }
                        .frame(width: contentW, height: canvasHeight)
                        .contentShape(.rect)
                        .onTapGesture { loc in
                            let ts = snap.start + Double(loc.x) / max(0.0001, pxPerSec)
                            let idx = Int(floor((ts - snap.start) / snap.bucketSeconds))
                            guard idx >= 0, idx < snap.spend.count else { return }
                            withAnimation(Motion.quick) {
                                selectedSlotIdx = (selectedSlotIdx == idx) ? nil : idx
                            }
                            onSelectSlotTimestamp?(ts)
                        }
                    }
                    .defaultScrollAnchor(.trailing)

                    // Left paper fade signaling scrollable history
                    LinearGradient(
                        colors: [Color.paper.opacity(0.88), Color.paper.opacity(0)],
                        startPoint: .leading,
                        endPoint: .trailing
                    )
                    .frame(width: 18, height: canvasHeight - 18)
                    .allowsHitTesting(false)

                    // Quiet pinned left labels
                    VStack(alignment: .leading, spacing: 0) {
                        Text(snap.maxContext > 0 ? compact(snap.maxContext) : "Ctx")
                            .padding(.top, 14)
                        Text("Calls")
                            .padding(.top, 44)
                        Text(snap.activeGranularity.label)
                            .padding(.top, 52)
                    }
                    .font(.system(size: 9.5, weight: .medium).monospacedDigit())
                    .foregroundStyle(Color(.tertiaryLabel))
                    .padding(.horizontal, 3)
                    .allowsHitTesting(false)
                }
            }
            .frame(height: canvasHeight)
        }
        .onChange(of: granularity) { _, next in
            selectedSlotIdx = nil
            if next == .m5 && window != .h6 {
                withAnimation(Motion.quick) { window = .h6 }
            }
        }
        .onChange(of: window) { _, next in
            selectedSlotIdx = nil
            if next != .h6 && granularity == .m5 {
                withAnimation(Motion.quick) { granularity = .m15 }
            }
        }
    }

    private func segmentedTiny<T: Identifiable & Equatable>(
        options: [T],
        selection: Binding<T>,
        label: KeyPath<T, String>
    ) -> some View {
        HStack(spacing: 1) {
            ForEach(options) { opt in
                let active = selection.wrappedValue == opt
                Button {
                    withAnimation(Motion.quick) { selection.wrappedValue = opt }
                } label: {
                    Text(opt[keyPath: label])
                        .font(.ui(size: 10.5, weight: .semibold))
                        .foregroundStyle(active ? Color.paper : Color.ink2)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 2.5)
                        .background(active ? Color.primary : Color.clear, in: .rect(cornerRadius: Corner.mark))
                        .hitArea(.rect)
                }
                .buttonStyle(.plain)
            }
        }
        .padding(2)
        .background(Color.paper, in: .rect(cornerRadius: Corner.row))
        .overlay(
            RoundedRectangle(cornerRadius: Corner.row, style: .continuous)
                .strokeBorder(Color.cardHairline, lineWidth: 0.5)
        )
    }

    private func drawTrajectoryCanvas(
        _ g: inout GraphicsContext,
        size: CGSize,
        snap: TrajectorySnapshot,
        pxPerSec: CGFloat,
        selectedIdx: Int?,
        dark: Bool
    ) {
        let w = size.width
        guard w > 24 else { return }

        let ctxTop: CGFloat = 15
        let ctxBot: CGFloat = 52
        let ctxH = ctxBot - ctxTop
        let dotTop: CGFloat = 59
        let dotBot: CGFloat = 104
        let spTop: CGFloat = 121
        let spBot: CGFloat = 168
        let spH = spBot - spTop
        let tickY: CGFloat = size.height - 8

        let xOfTs: (Double) -> CGFloat = { ts in
            max(0, min(w, CGFloat(ts - snap.start) * pxPerSec))
        }
        let slotW = CGFloat(snap.bucketSeconds) * pxPerSec

        let gridColor = Color.primary.opacity(dark ? 0.10 : 0.075)
        let subtleGrid = Color.primary.opacity(dark ? 0.055 : 0.04)

        // Vertical clock gridlines (every 1h for 6h, 3h for 24h, 6h for 72h)
        let tickStepSec: Double = window == .h6 ? 3600 : (window == .h24 ? 3 * 3600 : 6 * 3600)
        let tzOffset = Double(TimeZone.current.secondsFromGMT())
        let firstTick = ceil((snap.start + tzOffset) / tickStepSec) * tickStepSec - tzOffset
        var tickTs = firstTick
        while tickTs < snap.end - 900 {
            let tx = xOfTs(tickTs)
            var vline = Path()
            vline.move(to: CGPoint(x: tx, y: ctxTop - 2))
            vline.addLine(to: CGPoint(x: tx, y: spBot + 2))
            g.stroke(vline, with: .color(subtleGrid), lineWidth: 0.75)

            let lbl = Text(clockHM(tickTs))
                .font(.system(size: 9.5).monospacedDigit())
                .foregroundStyle(Color(.tertiaryLabel))
            g.draw(g.resolve(lbl), at: CGPoint(x: tx, y: tickY), anchor: .center)
            tickTs += tickStepSec
        }
        let nowLbl = Text("Now")
            .font(.system(size: 9.5, weight: .semibold))
            .foregroundStyle(Color.ink2)
        g.draw(g.resolve(nowLbl), at: CGPoint(x: w - 2, y: tickY), anchor: .trailing)

        // Horizontal track dividers
        for y in [ctxBot, dotBot + 3, spBot] {
            var line = Path()
            line.move(to: CGPoint(x: 0, y: y))
            line.addLine(to: CGPoint(x: w, y: y))
            g.stroke(line, with: .color(gridColor), lineWidth: 0.75)
        }

        // Selected slot highlight wash
        if let sel = selectedIdx, sel >= 0, sel < snap.spend.count {
            let sx = CGFloat(sel) * slotW
            let wash = CGRect(x: sx, y: ctxTop, width: max(4, slotW), height: spBot - ctxTop)
            g.fill(Path(roundedRect: wash, cornerRadius: 3), with: .color(Color.accentColor.opacity(dark ? 0.14 : 0.08)))
        }

        // Track 1: Context curve split across Recycles
        if !snap.points.isEmpty {
            let chunks = splitPointsByTs(snap.points, cuts: snap.recycles)
            let fillGrad = Gradient(colors: [
                Color.primary.opacity(dark ? 0.14 : 0.09),
                Color.primary.opacity(0.01),
            ])
            let strokeColor = Color.primary.opacity(dark ? 0.80 : 0.74)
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
                    let y = ctxBot - CGFloat(max(0.04, min(1.0, p.frac))) * ctxH
                    return (p.ts, CGPoint(x: x, y: y), p.frac)
                }
                if pts.count == 1 {
                    let p = pts[0].pt
                    g.fill(Path(ellipseIn: CGRect(x: p.x - 1.8, y: p.y - 1.8, width: 3.6, height: 3.6)), with: .color(strokeColor))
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
                g.fill(area, with: .linearGradient(fillGrad, startPoint: CGPoint(x: 0, y: ctxTop), endPoint: CGPoint(x: 0, y: ctxBot)))
                g.stroke(idlePath, with: .color(idleColor), style: StrokeStyle(lineWidth: 1.0, dash: [2, 2.5]))
                g.stroke(activePath, with: .color(strokeColor), style: StrokeStyle(lineWidth: 1.5, lineCap: .round, lineJoin: .round))
                if let last = pts.last?.pt {
                    g.fill(Path(ellipseIn: CGRect(x: last.x - 2.6, y: last.y - 2.6, width: 5.2, height: 5.2)), with: .color(Color.primary))
                }
            }
        }

        // Track 2: 6-Row Categorized Call Dots (Feature 6 — System Blue strictly for User)
        let rowY: (TraceCategory) -> CGFloat = { cat in
            switch cat {
            case .user, .wake, .error: return dotTop + 4
            case .message: return dotTop + 11.5
            case .shell: return dotTop + 19
            case .file: return dotTop + 26.5
            case .board: return dotTop + 34
            case .thought: return dotTop + 40.5
            }
        }
        for guideY in [dotTop + 4, dotTop + 19, dotTop + 34] {
            var line = Path()
            line.move(to: CGPoint(x: 0, y: guideY))
            line.addLine(to: CGPoint(x: w, y: guideY))
            g.stroke(line, with: .color(subtleGrid), lineWidth: 0.6)
        }
        // Bin horizontally by 5 px per category so dense sessions stay crisp and readable.
        var pxBins: [String: (x: CGFloat, cat: TraceCategory, count: Int)] = [:]
        for d in snap.dots {
            let bx = (xOfTs(d.ts) / 5.0).rounded() * 5.0
            let key = "\(Int(bx))-\(d.cat.rawValue)"
            if let prev = pxBins[key] {
                pxBins[key] = (bx, d.cat, prev.count + d.n)
            } else {
                pxBins[key] = (bx, d.cat, d.n)
            }
        }
        let drawOrder: [TraceCategory] = [.thought, .file, .board, .shell, .wake, .message, .user, .error]
        for cat in drawOrder {
            for entry in pxBins.values where entry.cat == cat {
                let y = rowY(cat)
                let r: CGFloat = cat == .thought ? 1.6 : (cat == .error ? 3.5 : (cat == .user ? 3.1 : min(3.1, 1.7 + CGFloat(log2(Double(entry.count + 1))) * 0.45)))
                let rect = CGRect(x: entry.x - r, y: y - r, width: r * 2, height: r * 2)
                let opacity: Double = cat == .thought ? 0.42 : (cat == .user || cat == .error ? 0.96 : 0.85)
                g.fill(Path(ellipseIn: rect), with: .color(cat.color.opacity(opacity)))
                if cat == .user || cat == .error {
                    g.stroke(Path(ellipseIn: rect), with: .color(Color.paper), lineWidth: 0.8)
                }
            }
        }

        // Track 3: Fine-Grained Spend Bars (5m / 15m / 1h — Feature 7)
        let maxSpend = max(0.05, snap.spend.max() ?? 0)
        let gap: CGFloat = slotW > 7 ? 1.8 : 1.0
        let barW = max(2.2, slotW - gap)
        let barMuted = Color.primary.opacity(dark ? 0.28 : 0.22)
        let barPeak = Color.primary
        let barSel = Color.accentColor

        for i in 0..<snap.spend.count {
            let v = snap.spend[i]
            let bx = CGFloat(i) * slotW + gap / 2
            guard bx < w else { break }
            let drawW = min(barW, max(1.2, w - bx))
            if v <= 0.0005 {
                let tick = CGRect(x: bx, y: spBot - 1.5, width: drawW, height: 1.5)
                g.fill(Path(roundedRect: tick, cornerRadius: 0.75), with: .color(subtleGrid))
                continue
            }
            let bh = max(3.0, CGFloat(v / maxSpend) * (spH - 2))
            let isPeak = (snap.peakIdx == i)
            let isSel = (selectedIdx == i)
            let rect = CGRect(x: bx, y: spBot - bh, width: drawW, height: bh)
            let col = isSel ? barSel : (isPeak ? barPeak : barMuted)
            g.fill(Path(roundedRect: rect, cornerRadius: 1.8), with: .color(col))

            if isPeak && v > 0 {
                let t0 = snap.start + Double(i) * snap.bucketSeconds
                let t1 = min(snap.end, t0 + snap.bucketSeconds)
                let pctPart = snap.peakSharePct > 0 ? " (\(snap.peakSharePct)%)" : ""
                let labelStr = "\(money(v))\(pctPart) \(clockHM(t0))–\(clockHM(t1))"
                let lbl = Text(labelStr)
                    .font(.system(size: 9.5, weight: .semibold).monospacedDigit())
                    .foregroundStyle(Color.primary)
                let resolved = g.resolve(lbl)
                let nearRight = (w - bx) < 130
                let lx = nearRight ? max(4, bx - 4) : min(w - 4, bx + drawW + 5)
                let anchor: UnitPoint = nearRight ? .topTrailing : .topLeading
                g.draw(resolved, at: CGPoint(x: lx, y: max(dotBot + 5, spBot - bh - 1)), anchor: anchor)
            }
        }

        // Continuous vertical Recycle (R) & Compaction (C) cuts across all 3 tracks
        for r in snap.recycles {
            let rx = xOfTs(r)
            var cut = Path()
            cut.move(to: CGPoint(x: rx, y: ctxTop - 2))
            cut.addLine(to: CGPoint(x: rx, y: spBot))
            g.stroke(cut, with: .color(Color.teal), style: StrokeStyle(lineWidth: 1.25, lineCap: .round))
            let badge = CGRect(x: max(1, min(w - 14, rx - 6.5)), y: 1, width: 13, height: 12)
            g.fill(Path(roundedRect: badge, cornerRadius: 3.5), with: .color(Color.teal.opacity(dark ? 0.24 : 0.16)))
            g.draw(g.resolve(Text("R").font(.system(size: 8.5, weight: .bold)).foregroundStyle(Color.teal)), at: CGPoint(x: badge.midX, y: badge.midY), anchor: .center)
        }
        for c in snap.compactions {
            let cx = xOfTs(c)
            var cut = Path()
            cut.move(to: CGPoint(x: cx, y: ctxTop - 2))
            cut.addLine(to: CGPoint(x: cx, y: spBot))
            g.stroke(cut, with: .color(Color.orange), style: StrokeStyle(lineWidth: 1.1, dash: [2.5, 2.2]))
            let badge = CGRect(x: max(1, min(w - 14, cx - 6.5)), y: 1, width: 13, height: 12)
            g.fill(Path(roundedRect: badge, cornerRadius: 3.5), with: .color(Color.orange.opacity(dark ? 0.24 : 0.16)))
            g.draw(g.resolve(Text("C").font(.system(size: 8.5, weight: .bold)).foregroundStyle(Color.orange)), at: CGPoint(x: badge.midX, y: badge.midY), anchor: .center)
        }
    }

    private func splitPointsByTs(_ pts: [(ts: Double, frac: Double)], cuts: [Double]) -> [[(ts: Double, frac: Double)]] {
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
}

// MARK: - Shared Context Breakdown + Triggers Section (Used in iPhone Status & Mac Triggers Popover)

private struct ContextAndTriggersPanel: View {
    @Environment(AppModel.self) private var model
    @Environment(\.colorScheme) private var colorScheme

    let id: String
    let info: SessionInfo?
    var dismissAndRun: ((@escaping @MainActor () -> Void) -> Void)? = nil

    @State private var showAllSubs = false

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
        if messages + tools + thinking + other == 0, c.used > 0 { messages = c.used }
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

    var body: some View {
        VStack(alignment: .leading, spacing: ui(16)) {
            contextSection
            triggersSection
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
                let usableW = max(0, totalW - CGFloat(max(0, buckets.count - 1)) * gap)
                ZStack(alignment: .leading) {
                    Capsule().fill(Color.primary.opacity(dark ? 0.08 : 0.055))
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
    }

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
        let kind = (task.kind ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let subtitle = kind.isEmpty ? "Background task" : "Background \(kind)"
        let row = HStack(spacing: 10) {
            triggerIconTile { NativeSpinner(size: 11.5) }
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
                if let dismissAndRun {
                    dismissAndRun { NotificationCenter.default.post(name: .openConversationFromDetail, object: conv) }
                }
            } label: { row }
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
                Text(clockHM(wake.at))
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
}

private extension Notification.Name {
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
        let liveLabel = liveStateWord(state: state, bgEmpty: (model.details[id]?.state.backgroundTasks ?? []).isEmpty)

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

// MARK: - Shared Action Dock & Cache Helpers

private struct AgentActionDock: View {
    @Environment(AppModel.self) private var model
    @Environment(Nav.self) private var nav

    let id: String
    let state: AgentState
    let compact: Bool
    @Binding var copiedID: Bool
    @Binding var recycling: Bool
    var dismissAndRun: ((@escaping @MainActor () -> Void) -> Void)?

    private var agent: AgentFacts { AgentFacts(id: id, model: model) }

    var body: some View {
        if agent.isSubagent {
            HStack(spacing: ui(6)) {
                if let parent = agent.parentConversation {
                    let parentTitle = model.summary(parent).map { plain($0.title) }.flatMap { $0.isEmpty ? nil : $0 } ?? "Parent"
                    dockButton(title: "Open \(parentTitle)", icon: "arrow.up.left") {
                        runAfterDismiss { nav.openInMain(parent) }
                    }
                }
                if let copied = agent.copyableBoardID(model) {
                    copyButton(copied)
                }
                if compact { Spacer(minLength: 0) }
            }
        } else {
            let pinned = agent.pinned
            let canRecycle = agent.boardID(model) != nil && !state.isBusy && !recycling
            HStack(spacing: ui(6)) {
                dockButton(title: pinned ? "Unpin" : "Pin", icon: pinned ? "pin.slash" : "pin") {
                    let targetID = id
                    Task { await model.togglePin(targetID, pinned: pinned) }
                }
                if agent.boardID(model) != nil {
                    dockButton(title: "Recycle", icon: "arrow.2.circlepath", spinning: recycling, disabled: !canRecycle) {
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
                    copyButton(copied)
                }
                if compact { Spacer(minLength: 0) }
                dockButton(title: Cmd.archive.title, icon: Cmd.archive.symbol, destructive: true) {
                    let targetID = id
                    runAfterDismiss { nav.archive(targetID, model: model) }
                }
            }
        }
    }

    private func copyButton(_ copied: String) -> some View {
        dockButton(title: copiedID ? "Copied" : "Copy ID", icon: copiedID ? "checkmark" : "doc.on.doc") {
            UIPasteboard.general.string = copied
            withAnimation(Motion.quick) { copiedID = true }
            Task {
                try? await Task.sleep(for: .milliseconds(1200))
                await MainActor.run { withAnimation(Motion.quick) { copiedID = false } }
            }
        }
    }

    private func dockButton(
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
                    NativeSpinner(size: ui(11))
                        .frame(width: ui(11.5), height: ui(11.5))
                } else {
                    Image(systemName: icon)
                        .font(.system(size: ui(11), weight: .medium))
                        .foregroundStyle(destructive ? Color.red.opacity(0.88) : Color.ink2)
                }
                Text(title)
                    .font(.ui(size: 11.5, weight: .medium))
                    .foregroundStyle(destructive ? Color.red : Color.primary)
                    .lineLimit(1)
            }
            .padding(.horizontal, ui(9.5))
            .frame(height: compact ? 34 : ui(28))
        }
        .buttonStyle(CardCapsuleButtonStyle())
        .disabled(disabled)
        .opacity(disabled ? 0.45 : 1)
    }

    private func runAfterDismiss(_ action: @escaping @MainActor () -> Void) {
        if let dismissAndRun { dismissAndRun(action) } else { action() }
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

@MainActor
private func loadInfo(id: String, isBusy: Bool, model: AppModel, onUpdate: @escaping (SessionInfo) -> Void) async {
    while !Task.isCancelled {
        if let fresh = try? await model.api.info(id) {
            AgentCardInfoCache.set(fresh)
            onUpdate(fresh)
        }
        guard isBusy else { return }
        try? await Task.sleep(for: .seconds(30))
    }
}

private func formattedCostHeadline(_ info: SessionInfo?) -> (amount: String, window: String) {
    if let t72 = info?.timeline72h { return (money(t72.spend24h, estimated: t72.estimated), "24h") }
    if let c48 = info?.cost48h { return (money(c48.total, estimated: c48.estimated), "48h") }
    if let c = info?.cost { return (money(c.total, estimated: c.estimated), "Total") }
    return ("–", "24h")
}

private func formattedCacheHit(_ info: SessionInfo?) -> String? {
    if let hit = info?.timeline72h?.cacheHit24h { return "\(Int((hit * 100).rounded()))% cached" }
    if let hit = info?.cost48h?.cacheHit { return "\(Int((hit * 100).rounded()))% cached" }
    if let t = info?.tokens, t.input + t.cached > 0 {
        return "\(Int((Double(t.cached) / Double(t.input + t.cached) * 100).rounded()))% cached"
    }
    return nil
}

private func formattedModelName(info: SessionInfo?, fallback: String?) -> String? {
    let raw = info?.modelName ?? info?.model ?? fallback
    guard let raw, !raw.isEmpty else { return nil }
    if let open = raw.firstIndex(of: "("), raw.count > 24 {
        return raw[..<open].trimmingCharacters(in: .whitespaces)
    }
    return raw
}

private func liveStateWord(state: AgentState, bgEmpty: Bool) -> String {
    switch state {
    case .asking: return "Asking"
    case .working, .speaking: return "Working"
    case .idle: return bgEmpty ? "Idle" : "Waiting"
    }
}

private func clockHM(_ ts: Double) -> String {
    let f = DateFormatter()
    f.dateFormat = "HH:mm"
    return f.string(from: Date(timeIntervalSince1970: ts))
}

private func clockHMS(_ ts: Double) -> String {
    let f = DateFormatter()
    f.dateFormat = "HH:mm:ss"
    return f.string(from: Date(timeIntervalSince1970: ts))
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
            .background(configuration.isPressed || hovering ? Color.pillPressedFill : Color.pillFill, in: Capsule())
            .contentShape(Capsule())
            .scaleEffect(configuration.isPressed && !reduceMotion ? 0.96 : 1)
            .animation(reduceMotion ? nil : Motion.press, value: configuration.isPressed)
            .animation(Motion.quick, value: hovering)
            .onHover { hovering = $0 }
    }
}

// MARK: - Full-Conversation Collapsible Turn Model & Searchable Helpers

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
    let number: Int
    let opener: Item?
    /// All visible items inside this turn (including opener so every message is selectable & searchable).
    let steps: [Item]
    let allSteps: [Item]
    let startTs: Double?
    let endTs: Double?
    let isLatest: Bool
    let isRunning: Bool

    var isUserTriggered: Bool {
        guard let opener else { return false }
        return opener.kind == "user" || !(opener.cite?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
    }

    var durationSeconds: Double? {
        guard let s = startTs, let e = endTs, e > s else { return nil }
        return e - s
    }

    var categoryCounts: [(cat: TraceCategory, count: Int)] {
        var map: [TraceCategory: Int] = [:]
        for it in allSteps {
            let c = TraceCategory.classify(it)
            map[c, default: 0] += 1
        }
        return TraceCategory.allCases.compactMap { c in
            guard let n = map[c], n > 0 else { return nil }
            return (c, n)
        }
    }

    var dotFingerprint: [TraceCategory] {
        var seen: [TraceCategory] = []
        for it in allSteps {
            let c = TraceCategory.classify(it)
            if !seen.contains(c) { seen.append(c) }
            if seen.count >= 6 { break }
        }
        return seen
    }
}

private func fullMessageContent(of item: Item) -> String {
    switch item.kind {
    case "user":
        return item.body
    case "inbox", "wake":
        let cite = item.cite?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let body = StepText.inbox(item.body).trimmingCharacters(in: .whitespacesAndNewlines)
        if !cite.isEmpty && !body.isEmpty && cite != body {
            return "\(cite)\n\n\(body)"
        }
        return !cite.isEmpty ? cite : body
    case "agent", "commentary", "thought", "error":
        return item.body
    case "tool":
        if let msgTxt = item.userMessageText, !msgTxt.isEmpty { return msgTxt }
        if let post = item.tool?.post, !post.isEmpty { return post }
        return [
            item.tool?.done, item.tool?.doing, item.tool?.summary, item.tool?.detail,
            item.tool?.command, item.tool?.args, item.tool?.output,
        ].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: "\n")
    default:
        return item.body
    }
}

private func searchableHaystack(of item: Item) -> String {
    var parts: [String] = [
        item.sender ?? "",
        item.title ?? "",
        item.channel ?? "",
        item.cite ?? "",
        item.body,
        item.userMessageText ?? "",
    ]
    if let t = item.tool {
        parts.append(contentsOf: [
            t.name ?? "", t.verb ?? "", t.summary ?? "", t.doing ?? "", t.done ?? "",
            t.detail ?? "", t.command ?? "", t.args ?? "", t.post ?? "", t.output ?? "",
        ])
    }
    return parts.joined(separator: "\n").lowercased()
}

private func itemDisplayTitle(_ item: Item, turnRunning: Bool) -> (kind: String, preview: String) {
    let cat = TraceCategory.classify(item)
    switch item.kind {
    case "user":
        return ("User", plain(item.body))
    case "inbox", "wake":
        let hasCite = !(item.cite?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
        let k = hasCite ? "User (cited)" : (item.sender.map { "@\($0)" } ?? (item.source == "timer" ? "Timer" : "Wake"))
        let txt = hasCite ? (item.cite ?? item.body) : StepText.inbox(item.body)
        return (k, plain(txt))
    case "agent", "commentary":
        return ("Reply", plain(item.body))
    case "thought":
        let first = item.body.trimmingCharacters(in: .whitespacesAndNewlines)
            .split(separator: "\n", maxSplits: 1).first.map(String.init) ?? ""
        return ("Think", first.replacingOccurrences(of: "**", with: ""))
    case "error":
        return ("Error", item.body.isEmpty ? "Run failed" : plain(item.body))
    case "tool":
        let t = item.tool
        let isRunning = turnRunning && t?.running == true && !StepText.waits(item)
        if cat == .message, let txt = item.userMessageText, !txt.isEmpty {
            return ("Reply", plain(txt))
        }
        let act = t?.act.flatMap { $0.count == 2 ? $0[isRunning ? 0 : 1] : nil }
        let line = act ?? StepText.line(item, running: isRunning)
        let det = act != nil ? (t?.detail ?? "") : ""
        let full = det.isEmpty ? line : "\(line) \(det)"
        return (t?.name ?? "Tool", full)
    default:
        return (item.kind.capitalized, plain(item.body))
    }
}

// MARK: - Full Untruncated Message & Step Reader (Feature 2)

private struct TraceItemReader: View {
    @Environment(AppModel.self) private var model

    let item: Item
    let turn: TraceTurn?
    let sessionID: String
    let searchQuery: String
    let embedded: Bool
    var activeRunningItem: Item? = nil
    var canPrev: Bool = false
    var canNext: Bool = false
    var onPrev: (() -> Void)? = nil
    var onNext: (() -> Void)? = nil
    var onJumpToLive: (() -> Void)? = nil

    @State private var copied = false

    private var cat: TraceCategory { TraceCategory.classify(item) }

    private var badgeTitle: String {
        switch item.kind {
        case "user": return "User Message"
        case "inbox":
            if !(item.cite?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true) {
                return "User Message (Cited)"
            }
            return item.sender.map { "Board Post from @\($0)" } ?? "Board Post"
        case "wake":
            return item.source == "timer" ? "Scheduled Check-in" : "Wake Event"
        case "agent", "commentary":
            return "Agent Reply"
        case "thought":
            return "Thinking"
        case "error":
            return "Run Error"
        case "tool":
            if cat == .message { return "Agent Reply" }
            return item.tool?.name ?? "Tool Call"
        default:
            return item.kind.capitalized
        }
    }

    var body: some View {
        VStack(spacing: 0) {
            readerHeader
            Rectangle().fill(Color.cardHairline).frame(height: 0.5)

            if item.kind == "tool" && cat != .message {
                VStack(spacing: 0) {
                    if item.tool?.running == true {
                        liveRunningBanner(item)
                    }
                    StepDetail(item: item, sessionID: sessionID, embedded: true)
                        .environment(model)
                }
            } else if item.kind == "thought" {
                StepDetail(item: item, sessionID: sessionID, embedded: true)
                    .environment(model)
            } else {
                fullMessageBody
            }

            if embedded, let live = activeRunningItem, live.id != item.id {
                Rectangle().fill(Color.cardHairline).frame(height: 0.5)
                liveFooterStrip(live)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(embedded ? Color.clear : Color.paper)
    }

    private var readerHeader: some View {
        let fullText = fullMessageContent(of: item)
        return HStack(spacing: ui(8)) {
            HStack(spacing: 6) {
                Circle()
                    .fill(cat.color)
                    .frame(width: 7, height: 7)
                Text(badgeTitle)
                    .font(.ui(size: 11.5, weight: .semibold))
                    .foregroundStyle(cat == .thought ? Color.primary : cat.color)
                    .lineLimit(1)
            }
            .padding(.horizontal, 9)
            .padding(.vertical, 3.5)
            .background(cat.color.opacity(0.12), in: Capsule())

            HStack(spacing: 7) {
                if let turn {
                    Text("Turn #\(turn.number)")
                }
                if let ts = item.ts, ts > 0 {
                    Text(clockHMS(ts))
                }
                if !fullText.isEmpty && (item.kind != "tool" || cat == .message) {
                    Text("\(fullText.count) chars")
                }
            }
            .font(.ui(size: 11))
            .monospacedDigit()
            .foregroundStyle(Color(.tertiaryLabel))
            .lineLimit(1)

            Spacer(minLength: 6)

            if embedded {
                HStack(spacing: 5) {
                    Button { onPrev?() } label: {
                        Image(systemName: "chevron.up")
                            .font(.system(size: ui(10.5), weight: .semibold))
                            .frame(width: 24, height: 24)
                            .background(Color.paper, in: .rect(cornerRadius: Corner.mark))
                            .overlay(RoundedRectangle(cornerRadius: Corner.mark, style: .continuous).strokeBorder(Color.cardHairline, lineWidth: 0.5))
                    }
                    .buttonStyle(.plain)
                    .disabled(!canPrev)
                    .opacity(canPrev ? 1 : 0.35)

                    Button { onNext?() } label: {
                        Image(systemName: "chevron.down")
                            .font(.system(size: ui(10.5), weight: .semibold))
                            .frame(width: 24, height: 24)
                            .background(Color.paper, in: .rect(cornerRadius: Corner.mark))
                            .overlay(RoundedRectangle(cornerRadius: Corner.mark, style: .continuous).strokeBorder(Color.cardHairline, lineWidth: 0.5))
                    }
                    .buttonStyle(.plain)
                    .disabled(!canNext)
                    .opacity(canNext ? 1 : 0.35)
                }
            }

            Button {
                UIPasteboard.general.string = fullText
                withAnimation(Motion.quick) { copied = true }
                Task {
                    try? await Task.sleep(for: .milliseconds(1200))
                    await MainActor.run { withAnimation(Motion.quick) { copied = false } }
                }
            } label: {
                Text(copied ? "Copied" : "Copy")
                    .font(.ui(size: 11, weight: .medium))
                    .foregroundStyle(Color.ink2)
                    .padding(.horizontal, 9)
                    .frame(height: 24)
                    .background(Color.paper, in: .rect(cornerRadius: Corner.mark))
                    .overlay(RoundedRectangle(cornerRadius: Corner.mark, style: .continuous).strokeBorder(Color.cardHairline, lineWidth: 0.5))
            }
            .buttonStyle(.plain)
        }
        .padding(.horizontal, ui(16))
        .padding(.vertical, 9)
        .background(Color(.secondarySystemBackground).opacity(0.65))
    }

    private var fullMessageBody: some View {
        let fullText = fullMessageContent(of: item)
        let isUserMsg = item.kind == "user" || !(item.cite?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)

        return ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                if !searchQuery.isEmpty {
                    let count = occurrences(of: searchQuery, in: fullText)
                    if count > 0 {
                        HStack(spacing: 6) {
                            Image(systemName: "magnifyingglass")
                                .font(.system(size: ui(10.5), weight: .semibold))
                            Text("\(count) match\(count == 1 ? "" : "es") for \"\(searchQuery)\"")
                                .font(.ui(size: 11.5, weight: .medium))
                        }
                        .foregroundStyle(Color.accentColor)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 5)
                        .background(Color.accentColor.opacity(0.10), in: Capsule())
                    }
                }

                // Trigger context quote when reading an agent reply inside a turn
                if cat == .message, let opener = turn?.opener, opener.id != item.id {
                    let openerText = fullMessageContent(of: opener)
                    if !openerText.isEmpty {
                        let trigLabel: String = {
                            if opener.kind == "user" || !(opener.cite?.isEmpty ?? true) { return "In reply to your message" }
                            if let s = opener.sender, !s.isEmpty { return "Triggered by @\(s)" }
                            return "Turn trigger"
                        }()
                        VStack(alignment: .leading, spacing: 4) {
                            model.agentText(trigLabel, size: 11)
                                .font(.ui(size: 11, weight: .semibold))
                                .foregroundStyle(opener.kind == "user" ? Color.accentColor : Color.indigo)
                                .agentSpans()
                            Text(openerText)
                                .font(.ui(size: 12))
                                .foregroundStyle(Color.ink2)
                                .lineLimit(4)
                                .textSelection(.enabled)
                        }
                        .padding(.horizontal, 12)
                        .padding(.vertical, 9)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(Color.pillFill, in: .rect(cornerRadius: Corner.row))
                    }
                }

                if item.kind == "error" {
                    Text(fullText.isEmpty ? "Run failed" : fullText)
                        .font(.ui(size: 13.5, weight: .medium))
                        .foregroundStyle(Color.red)
                        .textSelection(.enabled)
                        .padding(14)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(Color.red.opacity(0.08), in: .rect(cornerRadius: Corner.block))
                } else {
                    MarkdownText(text: fullText.isEmpty ? "(Empty message)" : fullText, size: 14.5)
                        .textSelection(.enabled)
                        .padding(isUserMsg ? 14 : 0)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(
                            isUserMsg ? Color(uiColor: .userBubbleBg) : Color.clear,
                            in: .rect(cornerRadius: Corner.block)
                        )
                }

                // Compact Turn call summary
                if let turn, !turn.categoryCounts.isEmpty {
                    Rectangle().fill(Color.cardHairline).frame(height: 0.5).padding(.top, 4)
                    VStack(alignment: .leading, spacing: 7) {
                        HStack(spacing: 8) {
                            Text("Turn #\(turn.number) Summary")
                                .font(.ui(size: 11, weight: .semibold))
                                .foregroundStyle(Color.ink2)
                            Text("\(turn.allSteps.count) step\(turn.allSteps.count == 1 ? "" : "s")")
                                .font(.ui(size: 11))
                                .monospacedDigit()
                                .foregroundStyle(Color(.tertiaryLabel))
                            if let dur = turn.durationSeconds {
                                Text(StepText.duration(dur))
                                    .font(.ui(size: 11))
                                    .monospacedDigit()
                                    .foregroundStyle(Color(.tertiaryLabel))
                            }
                        }
                        HStack(spacing: 7) {
                            ForEach(turn.categoryCounts.prefix(5), id: \.cat) { entry in
                                HStack(spacing: 5) {
                                    Circle().fill(entry.cat.color).frame(width: 6.5, height: 6.5)
                                    Text("\(entry.cat.shortLabel) \(entry.count)")
                                        .font(.ui(size: 11, weight: .medium))
                                        .monospacedDigit()
                                        .foregroundStyle(Color.primary)
                                }
                                .padding(.horizontal, 9)
                                .padding(.vertical, 5)
                                .background(Color.pillFill, in: .rect(cornerRadius: Corner.row))
                            }
                        }
                    }
                }
            }
            .padding(ui(18))
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    private func liveRunningBanner(_ running: Item) -> some View {
        TimelineView(.periodic(from: .now, by: 0.5)) { ctx in
            let elapsed = running.ts.map { max(0.1, ctx.date.timeIntervalSince1970 - $0) }
            HStack(spacing: 8) {
                NativeSpinner(size: 11.5)
                Text(StepText.line(running, running: true))
                    .font(.ui(size: 12, weight: .semibold))
                    .foregroundStyle(Color.primary)
                    .lineLimit(1)
                Spacer(minLength: 6)
                if let elapsed {
                    Text(StepText.duration(elapsed))
                        .font(.ui(size: 11.5, weight: .semibold))
                        .monospacedDigit()
                        .foregroundStyle(Color.green)
                }
            }
            .padding(.horizontal, ui(16))
            .padding(.vertical, 8)
            .background(Color.green.opacity(0.09))
        }
    }

    private func liveFooterStrip(_ live: Item) -> some View {
        TimelineView(.periodic(from: .now, by: 0.5)) { ctx in
            let elapsed = live.ts.map { max(0.1, ctx.date.timeIntervalSince1970 - $0) }
            Button { onJumpToLive?() } label: {
                HStack(spacing: 8) {
                    NativeSpinner(size: 11)
                    Text("Live")
                        .font(.ui(size: 11, weight: .semibold))
                        .foregroundStyle(Color.green)
                    Text(StepText.line(live, running: true))
                        .font(.ui(size: 11.5, weight: .medium))
                        .foregroundStyle(Color.primary)
                        .lineLimit(1)
                    Spacer(minLength: 6)
                    if let elapsed {
                        Text(StepText.duration(elapsed))
                            .font(.ui(size: 11, weight: .semibold))
                            .monospacedDigit()
                            .foregroundStyle(Color.green)
                    }
                }
                .padding(.horizontal, ui(16))
                .padding(.vertical, 8)
                .background(Color.green.opacity(0.08))
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
        }
    }

    private func occurrences(of needle: String, in haystack: String) -> Int {
        let q = needle.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !q.isEmpty else { return 0 }
        let h = haystack.lowercased()
        var count = 0
        var start = h.startIndex
        while let range = h.range(of: q, range: start..<h.endIndex) {
            count += 1
            start = range.upperBound
        }
        return count
    }
}

// MARK: - Searchable, Filterable, Collapsible Turn Explorer (Features 1–5)

private struct TraceExplorerView: View {
    @Environment(AppModel.self) private var model

    let id: String
    let splitMode: Bool
    var externalScrollTargetTs: Double? = nil

    @State private var searchText = ""
    @State private var activeFilters: Set<TraceCategory> = []
    @State private var collapsedTurnIDs: Set<String> = []
    @State private var autoFollowLive = true
    @State private var loadingOlder = false
    @State private var didInitialScroll = false
    @State private var selectedItemID: String? = nil
    @State private var matchIndex = 0
    @FocusState private var searchFocused: Bool

    private var detail: SessionDetail? { model.details[id] }
    private var working: Bool { detail?.state.working ?? false }
    private var progress: WorkProgress? { model.progress(for: id) }

    private var orderedItems: [Item] {
        let raw = detail?.items ?? []
        let sorted = raw.sorted { $0.ord < $1.ord }
        let committedIDs = Set(sorted.filter { $0.local == nil && $0.live != true }.map(\.id))
        return sorted.filter { item in
            if item.live == true && committedIDs.contains(item.id) { return false }
            return true
        }
    }

    private var activeRunningItem: Item? {
        guard working else { return nil }
        return orderedItems.last(where: { $0.kind == "tool" && $0.tool?.running == true && !StepText.waits($0) })
            ?? orderedItems.last(where: { $0.live == true })
    }

    private func categoryTotals(in items: [Item]) -> [TraceCategory: Int] {
        var counts: [TraceCategory: Int] = [:]
        for it in items where ["user", "inbox", "wake", "agent", "commentary", "thought", "tool", "error"].contains(it.kind) {
            let cat = TraceCategory.classify(it)
            let bucket: TraceCategory = (cat == .wake) ? .user : cat
            counts[bucket, default: 0] += 1
        }
        return counts
    }

    private func matchesFiltersAndSearch(_ item: Item, query: String) -> Bool {
        if !activeFilters.isEmpty {
            let cat = TraceCategory.classify(item)
            let bucket: TraceCategory = (cat == .wake) ? .user : cat
            if !activeFilters.contains(bucket) { return false }
        }
        if !query.isEmpty {
            return searchableHaystack(of: item).contains(query)
        }
        return true
    }

    private func buildEntries(from items: [Item], query: String) -> (entries: [TraceEntry], visibleItems: [Item], turnsByItem: [String: TraceTurn]) {
        var out: [TraceEntry] = []
        var visibleFlat: [Item] = []
        var turnLookup: [String: TraceTurn] = [:]
        var curOpener: Item? = nil
        var curSteps: [Item] = []
        var turnNumber = 0

        func flush(isLatest: Bool) {
            var allInTurn: [Item] = []
            if let op = curOpener { allInTurn.append(op) }
            allInTurn.append(contentsOf: curSteps)
            guard !allInTurn.isEmpty else {
                curOpener = nil
                curSteps = []
                return
            }
            turnNumber += 1
            let filtered = allInTurn.filter { matchesFiltersAndSearch($0, query: query) }
            if !filtered.isEmpty {
                let turnID = curOpener?.id ?? allInTurn.first?.id ?? "turn-\(turnNumber)"
                let times = allInTurn.compactMap(\.ts).filter { $0 > 0 }
                let turn = TraceTurn(
                    id: turnID,
                    number: turnNumber,
                    opener: curOpener,
                    steps: filtered,
                    allSteps: allInTurn,
                    startTs: times.min(),
                    endTs: times.max(),
                    isLatest: isLatest,
                    isRunning: isLatest && working
                )
                out.append(.turn(turn))
                visibleFlat.append(contentsOf: filtered)
                for it in filtered { turnLookup[it.id] = turn }
            }
            curOpener = nil
            curSteps = []
        }

        for item in items {
            if item.kind == "event" && ["compacted", "recycled", "moved"].contains(item.event ?? "") {
                flush(isLatest: false)
                out.append(.event(item))
                continue
            }
            if ["user", "inbox", "wake"].contains(item.kind) {
                if curOpener != nil || !curSteps.isEmpty { flush(isLatest: false) }
                curOpener = item
                continue
            }
            if ["tool", "thought", "agent", "commentary", "error"].contains(item.kind) {
                curSteps.append(item)
            }
        }
        flush(isLatest: true)
        return (out, visibleFlat, turnLookup)
    }

    var body: some View {
        let items = orderedItems
        let query = searchText.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let totals = categoryTotals(in: items)
        let totalCount = totals.values.reduce(0, +)
        let built = buildEntries(from: items, query: query)
        let entries = built.entries
        let visibleItems = built.visibleItems
        let turnsByItem = built.turnsByItem
        let allTurnIDs = entries.compactMap { entry -> String? in
            if case .turn(let t) = entry { return t.id }
            return nil
        }
        let allFolded = !allTurnIDs.isEmpty && allTurnIDs.allSatisfy { collapsedTurnIDs.contains($0) }
        let selectedItem: Item? = visibleItems.first(where: { $0.id == selectedItemID }) ?? visibleItems.last
        let selectedIdx: Int? = selectedItem.flatMap { sel in visibleItems.firstIndex(where: { $0.id == sel.id }) }

        VStack(spacing: 0) {
            toolbar(
                totalCount: totalCount,
                totals: totals,
                visibleItems: visibleItems,
                matchingTurnCount: allTurnIDs.count,
                allTurnIDs: allTurnIDs,
                allFolded: allFolded,
                query: query
            )
            Rectangle().fill(Color.cardHairline).frame(height: 0.5)

            if splitMode {
                HStack(spacing: 0) {
                    turnsList(entries: entries, visibleItems: visibleItems, lastID: items.last?.id, query: query)
                        .frame(minWidth: ui(420), idealWidth: ui(540), maxWidth: ui(600), maxHeight: .infinity)

                    Rectangle()
                        .fill(Color.cardHairline)
                        .frame(width: 0.5)

                    Group {
                        if let active = selectedItem {
                            TraceItemReader(
                                item: active,
                                turn: turnsByItem[active.id],
                                sessionID: id,
                                searchQuery: query,
                                embedded: true,
                                activeRunningItem: activeRunningItem,
                                canPrev: (selectedIdx ?? 0) > 0,
                                canNext: (selectedIdx ?? visibleItems.count) < visibleItems.count - 1,
                                onPrev: {
                                    if let idx = selectedIdx, idx > 0 {
                                        selectedItemID = visibleItems[idx - 1].id
                                        autoFollowLive = false
                                    }
                                },
                                onNext: {
                                    if let idx = selectedIdx, idx < visibleItems.count - 1 {
                                        selectedItemID = visibleItems[idx + 1].id
                                    }
                                },
                                onJumpToLive: {
                                    autoFollowLive = true
                                    if let live = activeRunningItem ?? visibleItems.last {
                                        selectedItemID = live.id
                                    }
                                }
                            )
                        } else {
                            ContentUnavailableView(
                                query.isEmpty ? "No Steps Yet" : "No Matching Steps",
                                systemImage: query.isEmpty ? "list.bullet.indent" : "magnifyingglass"
                            )
                        }
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .animatedSwap(selectedItem?.id, animation: Motion.quick)
                }
            } else {
                turnsList(entries: entries, visibleItems: visibleItems, lastID: items.last?.id, query: query)
            }
        }
        .background {
            Button("Find") { searchFocused = true }
                .keyboardShortcut("f", modifiers: .command)
                .hidden()
        }
        .onChange(of: items.last?.id) { _, newLast in
            guard working, autoFollowLive, let newLast else { return }
            if splitMode { selectedItemID = newLast }
        }
    }

    private func toolbar(
        totalCount: Int,
        totals: [TraceCategory: Int],
        visibleItems: [Item],
        matchingTurnCount: Int,
        allTurnIDs: [String],
        allFolded: Bool,
        query: String
    ) -> some View {
        VStack(spacing: 7) {
            HStack(spacing: ui(8)) {
                HStack(spacing: 6) {
                    Image(systemName: "magnifyingglass")
                        .font(.system(size: ui(11.5), weight: .medium))
                        .foregroundStyle(Color(.tertiaryLabel))
                    TextField("Search messages, tools, output", text: $searchText)
                        .font(.ui(size: 12))
                        .textFieldStyle(.plain)
                        .focused($searchFocused)
                        .onChange(of: searchText) { _, _ in matchIndex = 0 }

                    if !query.isEmpty {
                        Text("\(visibleItems.count) in \(matchingTurnCount)t")
                            .font(.ui(size: 10.5, weight: .semibold))
                            .monospacedDigit()
                            .foregroundStyle(Color.accentColor)
                            .fixedSize()

                        if !visibleItems.isEmpty {
                            Button {
                                matchIndex = (matchIndex - 1 + visibleItems.count) % visibleItems.count
                                selectedItemID = visibleItems[matchIndex].id
                                autoFollowLive = false
                            } label: {
                                Image(systemName: "chevron.up")
                                    .font(.system(size: ui(9.5), weight: .semibold))
                                    .frame(width: 19, height: 19)
                                    .background(Color.paper, in: .rect(cornerRadius: Corner.mark))
                            }
                            .buttonStyle(.plain)

                            Button {
                                matchIndex = (matchIndex + 1) % visibleItems.count
                                selectedItemID = visibleItems[matchIndex].id
                                autoFollowLive = false
                            } label: {
                                Image(systemName: "chevron.down")
                                    .font(.system(size: ui(9.5), weight: .semibold))
                                    .frame(width: 19, height: 19)
                                    .background(Color.paper, in: .rect(cornerRadius: Corner.mark))
                            }
                            .buttonStyle(.plain)
                        }

                        Button { searchText = "" } label: {
                            Image(systemName: "xmark.circle.fill")
                                .font(.system(size: ui(12)))
                                .foregroundStyle(Color(.tertiaryLabel))
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(.horizontal, 9)
                .frame(height: ui(29))
                .frame(maxWidth: splitMode ? ui(276) : .infinity)
                .background(Color.pillFill, in: .rect(cornerRadius: Corner.row))
                .overlay(RoundedRectangle(cornerRadius: Corner.row, style: .continuous).strokeBorder(Color.cardHairline, lineWidth: 0.5))

                if splitMode {
                    filterChipsStrip(totalCount: totalCount, totals: totals)
                }

                HStack(spacing: 6) {
                    Button {
                        withAnimation(Motion.quick) {
                            if allFolded {
                                collapsedTurnIDs.removeAll()
                            } else {
                                // Keep the latest running turn expanded when folding older turns
                                let toFold = allTurnIDs.dropLast(working ? 1 : 0)
                                collapsedTurnIDs = Set(toFold)
                            }
                        }
                    } label: {
                        Text(allFolded ? "Expand" : "Fold turns")
                            .font(.ui(size: 11, weight: .medium))
                            .foregroundStyle(Color.ink2)
                            .padding(.horizontal, 9)
                            .frame(height: ui(26))
                            .background(Color.pillFill, in: .rect(cornerRadius: Corner.row))
                            .hitArea(.rect)
                    }
                    .buttonStyle(.plain)

                    Button {
                        withAnimation(Motion.quick) {
                            autoFollowLive.toggle()
                            if autoFollowLive, let last = visibleItems.last {
                                selectedItemID = last.id
                            }
                        }
                    } label: {
                        HStack(spacing: 5) {
                            Circle()
                                .fill(working && autoFollowLive ? Color.green : Color(.tertiaryLabel))
                                .frame(width: 6, height: 6)
                            Text("Live")
                                .font(.ui(size: 11, weight: .semibold))
                                .foregroundStyle(working && autoFollowLive ? Color.green : Color.ink2)
                        }
                        .padding(.horizontal, 9)
                        .frame(height: ui(26))
                        .background(
                            (working && autoFollowLive ? Color.green.opacity(0.12) : Color.pillFill),
                            in: .rect(cornerRadius: Corner.row)
                        )
                        .hitArea(.rect)
                    }
                    .buttonStyle(.plain)
                }
                .fixedSize()
            }

            if !splitMode {
                filterChipsStrip(totalCount: totalCount, totals: totals)
            }
        }
        .padding(.horizontal, ui(14))
        .padding(.vertical, 8)
    }

    private func filterChipsStrip(totalCount: Int, totals: [TraceCategory: Int]) -> some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 5) {
                let isAll = activeFilters.isEmpty
                Button {
                    withAnimation(Motion.quick) { activeFilters.removeAll() }
                } label: {
                    HStack(spacing: 4) {
                        Text("All")
                        if totalCount > 0 {
                            Text("\(totalCount)").monospacedDigit().opacity(0.75)
                        }
                    }
                    .font(.ui(size: 11, weight: .medium))
                    .foregroundStyle(isAll ? Color.paper : Color.ink2)
                    .padding(.horizontal, 9)
                    .frame(height: ui(25))
                    .background(isAll ? Color.primary : Color.clear, in: Capsule())
                    .overlay(Capsule().strokeBorder(isAll ? Color.clear : Color.line.opacity(0.75), lineWidth: 0.75))
                    .hitArea(.capsule)
                }
                .buttonStyle(.plain)

                ForEach(TraceCategory.filterCases) { cat in
                    let count = totals[cat] ?? 0
                    let active = activeFilters.contains(cat)
                    if count > 0 || active {
                        Button {
                            withAnimation(Motion.quick) {
                                if active { activeFilters.remove(cat) } else { activeFilters.insert(cat) }
                            }
                        } label: {
                            HStack(spacing: 4.5) {
                                Circle().fill(cat.color).frame(width: 6, height: 6)
                                Text(cat.label)
                                Text("\(count)").monospacedDigit().opacity(0.72)
                            }
                            .font(.ui(size: 11, weight: .medium))
                            .foregroundStyle(active ? Color.primary : (cat == .error ? Color.red : Color.ink2))
                            .padding(.horizontal, 8.5)
                            .frame(height: ui(25))
                            .background(active ? Color.pillFill : Color.clear, in: Capsule())
                            .overlay(
                                Capsule().strokeBorder(
                                    active ? cat.color.opacity(0.65) : (cat == .error ? Color.red.opacity(0.35) : Color.line.opacity(0.75)),
                                    lineWidth: active ? 1.0 : 0.75
                                )
                            )
                            .hitArea(.capsule)
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
        }
    }

    private func turnsList(entries: [TraceEntry], visibleItems: [Item], lastID: String?, query: String) -> some View {
        Group {
            if entries.isEmpty {
                ContentUnavailableView(
                    query.isEmpty ? "No Steps Yet" : "No Matches",
                    systemImage: query.isEmpty ? "list.bullet.indent" : "magnifyingglass"
                )
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                ScrollViewReader { proxy in
                    ScrollView {
                        LazyVStack(alignment: .leading, spacing: 9) {
                            if detail?.hasOlder == true {
                                loadOlderRow
                            }
                            ForEach(entries) { entry in
                                switch entry {
                                case .event(let ev):
                                    boundaryDivider(ev)
                                case .turn(let turn):
                                    turnCard(turn, forceExpanded: !query.isEmpty)
                                        .id("turn-anchor-\(turn.id)")
                                }
                            }
                            Color.clear.frame(height: 1).id("steps-bottom-anchor")
                        }
                        .padding(.horizontal, ui(12))
                        .padding(.vertical, 10)
                    }
                    .onAppear {
                        if !didInitialScroll {
                            didInitialScroll = true
                            proxy.scrollTo("steps-bottom-anchor", anchor: .bottom)
                        }
                    }
                    .onChange(of: lastID) { _, _ in
                        guard working && autoFollowLive else { return }
                        withAnimation(Motion.quick) {
                            proxy.scrollTo("steps-bottom-anchor", anchor: .bottom)
                        }
                    }
                    .onChange(of: externalScrollTargetTs) { _, targetTs in
                        guard let targetTs else { return }
                        let turns: [TraceTurn] = entries.compactMap { if case .turn(let t) = $0 { return t } else { return nil } }
                        if let best = turns.min(by: { abs(($0.startTs ?? 0) - targetTs) < abs(($1.startTs ?? 0) - targetTs) }) {
                            autoFollowLive = false
                            collapsedTurnIDs.remove(best.id)
                            if let firstStep = best.steps.first { selectedItemID = firstStep.id }
                            withAnimation(Motion.standard) {
                                proxy.scrollTo("turn-anchor-\(best.id)", anchor: .top)
                            }
                        }
                    }
                }
            }
        }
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
        let clock = item.ts.flatMap { $0 > 0 ? clockHM($0) : nil }
        let fullLabel = clock.map { "\(label) \($0)" } ?? label

        return HStack(spacing: 8) {
            Rectangle()
                .fill(LinearGradient(colors: [.clear, Color.line.opacity(0.65)], startPoint: .leading, endPoint: .trailing))
                .frame(height: 0.75)
            HStack(spacing: 4) {
                if ev == "compacted" {
                    DownTriangle().fill(Color.orange).frame(width: 6.5, height: 5.5)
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

    private func turnCard(_ turn: TraceTurn, forceExpanded: Bool) -> some View {
        let isCollapsed = !forceExpanded && collapsedTurnIDs.contains(turn.id)
        let accentColor: Color = turn.isRunning ? Color.green : (turn.isUserTriggered ? Color.accentColor : Color.line)
        let openerPreview: String = {
            if let op = turn.opener {
                let raw = turn.isUserTriggered ? (op.cite?.isEmpty == false ? op.cite! : op.body) : StepText.inbox(op.body)
                let cleaned = plain(raw)
                if !cleaned.isEmpty { return cleaned }
            }
            return turn.steps.first.map { itemDisplayTitle($0, turnRunning: turn.isRunning).preview } ?? "Turn #\(turn.number)"
        }()

        let badgeText: String = {
            if turn.isUserTriggered { return "You" }
            if let sender = turn.opener?.sender, !sender.isEmpty { return "@\(sender)" }
            if turn.opener?.source == "timer" { return "Timer" }
            if turn.opener?.source == "task" { return "Task" }
            return "System"
        }()

        let foldSummary: String = {
            var parts = turn.categoryCounts.prefix(4).map { "\($0.count) \($0.cat.shortLabel.lowercased())" }
            if let dur = turn.durationSeconds { parts.append(StepText.duration(dur)) }
            return parts.joined(separator: ", ")
        }()

        return VStack(alignment: .leading, spacing: 0) {
            Button {
                withAnimation(Motion.quick) {
                    if isCollapsed { collapsedTurnIDs.remove(turn.id) } else { collapsedTurnIDs.insert(turn.id) }
                }
            } label: {
                VStack(alignment: .leading, spacing: 3) {
                    HStack(spacing: 6) {
                        Image(systemName: isCollapsed ? "chevron.right" : "chevron.down")
                            .font(.system(size: ui(9.5), weight: .semibold))
                            .foregroundStyle(Color(.tertiaryLabel))
                            .frame(width: 10)

                        Text("#\(turn.number)")
                            .font(.ui(size: 11, weight: .semibold))
                            .monospacedDigit()
                            .foregroundStyle(Color(.tertiaryLabel))

                        model.agentText(badgeText, size: 10.5)
                            .agentSpans()
                            .font(.ui(size: 10.5, weight: .semibold))
                            .foregroundStyle(turn.isUserTriggered ? Color.accentColor : (badgeText.hasPrefix("@") ? Color.indigo : Color.ink2))
                            .padding(.horizontal, 6.5)
                            .padding(.vertical, 1.5)
                            .background(
                                turn.isUserTriggered ? Color(uiColor: .userBubbleBg) : (badgeText.hasPrefix("@") ? Color.indigo.opacity(0.12) : Color.pillFill),
                                in: Capsule()
                            )
                            .fixedSize()

                        model.agentText(openerPreview, size: 12)
                            .font(.ui(size: 12, weight: .medium))
                            .foregroundStyle(Color.primary)
                            .lineLimit(1)
                            .agentSpans()
                            .frame(minWidth: 0, maxWidth: .infinity, alignment: .leading)

                        if turn.isRunning {
                            HStack(spacing: 4) {
                                Circle().fill(Color.green).frame(width: 5.5, height: 5.5)
                                Text("Live")
                                    .font(.ui(size: 10, weight: .semibold))
                                    .foregroundStyle(Color.green)
                            }
                            .padding(.horizontal, 6)
                            .padding(.vertical, 1.5)
                            .background(Color.green.opacity(0.12), in: Capsule())
                        }

                        HStack(spacing: 2.5) {
                            ForEach(turn.dotFingerprint) { cat in
                                Circle().fill(cat.color).frame(width: 5, height: 5)
                            }
                        }

                        if let ts = turn.startTs {
                            Text(clockHM(ts))
                                .font(.ui(size: 10.5))
                                .monospacedDigit()
                                .foregroundStyle(Color(.tertiaryLabel))
                        }
                    }

                    if isCollapsed && !foldSummary.isEmpty {
                        Text(foldSummary)
                            .font(.ui(size: 10.5))
                            .monospacedDigit()
                            .foregroundStyle(Color(.tertiaryLabel))
                            .lineLimit(1)
                            .padding(.leading, 18)
                    }
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 8)
                .background(
                    turn.isUserTriggered
                        ? Color(uiColor: .userBubbleBg).opacity(0.45)
                        : Color(.secondarySystemBackground).opacity(0.8)
                )
                .contentShape(.rect)
            }
            .buttonStyle(.plain)

            if !isCollapsed {
                Rectangle().fill(Color.cardHairline).frame(height: 0.5)
                VStack(alignment: .leading, spacing: 2) {
                    ForEach(turn.steps) { step in
                        stepRow(step, turn: turn)
                    }
                }
                .padding(.horizontal, 6)
                .padding(.vertical, 5)

                if turn.isLatest, let prog = progress {
                    let allSteps = prog.groups.flatMap(\.steps)
                    if !allSteps.isEmpty {
                        activeChecklistCard(allSteps)
                            .padding(.horizontal, 8)
                            .padding(.bottom, 8)
                    }
                }
            }
        }
        .background(Color.paper)
        .overlay(alignment: .leading) {
            Rectangle().fill(accentColor).frame(width: 3)
        }
        .clipShape(RoundedRectangle(cornerRadius: Corner.tile, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: Corner.tile, style: .continuous)
                .strokeBorder(turn.isRunning ? Color.green.opacity(0.42) : Color.cardHairline, lineWidth: turn.isRunning ? 1.0 : 0.75)
        )
    }

    @ViewBuilder
    private func stepRow(_ item: Item, turn: TraceTurn) -> some View {
        let cat = TraceCategory.classify(item)
        let isRunning = turn.isRunning && item.kind == "tool" && item.tool?.running == true && !StepText.waits(item)
        let isSelected = splitMode && selectedItemID == item.id
        let display = itemDisplayTitle(item, turnRunning: turn.isRunning)

        let rowContent = VStack(alignment: .leading, spacing: 3) {
            HStack(spacing: 7) {
                Group {
                    if isRunning {
                        NativeSpinner(size: 11)
                    } else {
                        Circle().fill(cat.color).frame(width: 7, height: 7)
                    }
                }
                .frame(width: 12)

                Text(display.kind)
                    .font(.ui(size: 10.5, weight: .semibold))
                    .foregroundStyle(cat == .error ? Color.red : Color.ink2)
                    .lineLimit(1)
                    .fixedSize()

                model.agentText(display.preview, size: 12)
                    .font(.ui(size: 12))
                    .foregroundStyle(cat == .error ? Color.red : Color.primary)
                    .lineLimit(1)
                    .agentSpans()
                    .frame(minWidth: 0, maxWidth: .infinity, alignment: .leading)

                if isRunning {
                    TimelineView(.periodic(from: .now, by: 0.5)) { ctx in
                        let sec = item.ts.map { max(0.1, ctx.date.timeIntervalSince1970 - $0) } ?? 0.5
                        Text(StepText.duration(sec))
                            .font(.ui(size: 10.5, weight: .semibold))
                            .monospacedDigit()
                            .foregroundStyle(Color.green)
                    }
                    .fixedSize()
                } else if let s = item.tool?.secs, s >= 0.1 {
                    Text(StepText.duration(s))
                        .font(.ui(size: 10.5))
                        .monospacedDigit()
                        .foregroundStyle(cat == .error ? Color.red : Color(.tertiaryLabel))
                        .fixedSize()
                } else if !splitMode {
                    Image(systemName: "chevron.right")
                        .font(.system(size: ui(9.5), weight: .semibold))
                        .foregroundStyle(Color(.tertiaryLabel))
                }
            }

            if isRunning {
                let tail = item.tool?.command ?? item.tool?.detail ?? item.tool?.output ?? ""
                if !tail.isEmpty {
                    Text(plain(tail))
                        .font(.system(size: ui(10.5), design: .monospaced))
                        .foregroundStyle(Color.ink2)
                        .lineLimit(1)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 3.5)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(Color(.secondarySystemBackground), in: .rect(cornerRadius: Corner.mark))
                        .padding(.leading, 19)
                }
            }
        }
        .padding(.horizontal, 7)
        .padding(.vertical, 5.5)
        .background(
            isRunning
                ? Color.green.opacity(0.08)
                : (isSelected ? Color.pillFill : (cat == .user ? Color(uiColor: .userBubbleBg).opacity(0.35) : Color.clear)),
            in: .rect(cornerRadius: Corner.row)
        )
        .overlay(
            RoundedRectangle(cornerRadius: Corner.row, style: .continuous)
                .strokeBorder(isSelected ? Color.line.opacity(0.85) : Color.clear, lineWidth: 0.75)
        )
        .contentShape(.rect)

        if splitMode {
            Button {
                selectedItemID = item.id
                autoFollowLive = false
            } label: { rowContent }
            .buttonStyle(.plain)
        } else {
            NavigationLink(value: item) { rowContent }
                .buttonStyle(.plain)
        }
    }

    private func activeChecklistCard(_ steps: [WorkProgress.Step]) -> some View {
        let active = steps.filter { $0.status != "cancelled" }
        let done = active.filter { $0.status == "completed" }.count
        let fraction: Double = active.isEmpty ? 0 : Double(done) / Double(active.count)
        let visible = steps.filter { $0.status == "working" || $0.status == "pending" }.prefix(3)

        return VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text("Current Checklist")
                    .font(.ui(size: 11, weight: .semibold))
                    .foregroundStyle(Color.primary)
                Spacer(minLength: 6)
                Text("\(done) / \(active.count)")
                    .font(.ui(size: 11, weight: .semibold))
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
                    StepGlyph(step: step, size: 12.5).frame(width: 14)
                    Text(step.title)
                        .font(.ui(size: 11.5, weight: step.status == "working" ? .medium : .regular))
                        .foregroundStyle(step.status == "working" ? Color.primary : Color.ink2)
                        .lineLimit(1)
                    Spacer(minLength: 0)
                }
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 8)
        .background(Color.pillFill, in: .rect(cornerRadius: Corner.row))
    }
}

// MARK: - Mac & Wide iPad Unified Trace Studio (Proposal A)

private struct UnifiedTraceStudioView: View {
    @Environment(AppModel.self) private var model
    @Environment(Nav.self) private var nav
    @Environment(\.dismiss) private var dismiss

    let id: String
    let look: Look
    let state: AgentState
    let dismissAndRun: (@escaping @MainActor () -> Void) -> Void

    @State private var info: SessionInfo?
    @State private var window: TimelineWindow = .h24
    @State private var granularity: SpendGranularity = .m15
    @State private var selectedSlotIdx: Int? = nil
    @State private var timelineExpanded = true
    @State private var showTriggersPopover = false
    @State private var copiedID = false
    @State private var recycling = false
    @State private var jumpToTimestamp: Double? = nil

    private var facts: AgentFacts { AgentFacts(id: id, model: model) }
    private var liveItems: [Item] { model.details[id]?.items ?? [] }
    private var working: Bool { model.details[id]?.state.working ?? false }

    private var activeRunningTool: Item? {
        guard working else { return nil }
        return liveItems.last(where: { $0.kind == "tool" && $0.tool?.running == true && !StepText.waits($0) })
    }

    init(
        id: String,
        look: Look,
        state: AgentState,
        dismissAndRun: @escaping (@escaping @MainActor () -> Void) -> Void
    ) {
        self.id = id
        self.look = look
        self.state = state
        self.dismissAndRun = dismissAndRun
        _info = State(initialValue: AgentCardInfoCache.get(id))
    }

    var body: some View {
        VStack(spacing: 0) {
            studioHeader
            Rectangle().fill(Color.cardHairline).frame(height: 0.5)

            if timelineExpanded {
                TrajectoryTimelineView(
                    info: info,
                    liveItems: liveItems,
                    compactMode: false,
                    window: $window,
                    granularity: $granularity,
                    selectedSlotIdx: $selectedSlotIdx,
                    onSelectSlotTimestamp: { ts in jumpToTimestamp = ts }
                )
                .padding(.horizontal, ui(18))
                .padding(.vertical, 10)
                .background(Color(.secondarySystemBackground).opacity(0.65))
                Rectangle().fill(Color.cardHairline).frame(height: 0.5)
            }

            TraceExplorerView(
                id: id,
                splitMode: true,
                externalScrollTargetTs: jumpToTimestamp
            )
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .background(Color.paper)
        .task(id: "\(id)|\(state.isBusy)") {
            await loadInfo(id: id, isBusy: state.isBusy, model: model) { fresh in
                withAnimation(Motion.slow) { info = fresh }
            }
        }
        .onReceive(NotificationCenter.default.publisher(for: .openConversationFromDetail)) { note in
            if let conv = note.object as? String {
                nav.openInMain(conv)
            }
        }
    }

    private var studioHeader: some View {
        let agent = facts
        let canEdit = !agent.isSubagent
        let costLine = formattedCostHeadline(info)
        let hitLine = formattedCacheHit(info)
        let modelLabel = formattedModelName(info: info, fallback: model.summary(id)?.model)
        let ctxText: String? = info?.context.flatMap { c in
            guard c.max > 0 else { return nil }
            let pct = Int((Double(c.used) / Double(c.max) * 100).rounded())
            return "Ctx \(compact(c.used)) / \(compact(c.max)) (\(pct)%)"
        }
        let bgCount = model.details[id]?.state.backgroundTasks?.count ?? 0
        let wakeCount = info?.triggers?.scheduledWakes.count ?? 0
        let subCount = info?.triggers?.subscriptions.count ?? 0
        let triggerCount = bgCount + wakeCount + subCount
        let triggersTitle: String = {
            if triggerCount == 0 { return "Triggers" }
            var parts: [String] = []
            if wakeCount > 0 { parts.append("\(wakeCount) check-in") }
            if bgCount > 0 { parts.append("\(bgCount) bg") }
            if parts.isEmpty && subCount > 0 { parts.append("\(subCount) sub") }
            return "Triggers (\(parts.joined(separator: ", ")))"
        }()

        return HStack(spacing: ui(12)) {
            HStack(spacing: ui(10)) {
                Button {
                    guard canEdit else { return }
                    let target = agent.pickerTarget
                    dismissAndRun { nav.keys.picking = target }
                } label: {
                    AgentIcon(look: look, size: ui(34), state: state).hitArea(.circle)
                }
                .buttonStyle(.plain)
                .disabled(!canEdit)

                VStack(alignment: .leading, spacing: 1.5) {
                    HStack(spacing: 8) {
                        Button {
                            guard canEdit else { return }
                            let targetID = id
                            dismissAndRun { nav.keys.renaming = targetID }
                        } label: {
                            Text(agent.name)
                                .font(.ui(size: 14.5, weight: .semibold))
                                .foregroundStyle(Color.primary)
                                .lineLimit(1)
                        }
                        .buttonStyle(.plain)
                        .disabled(!canEdit)

                        if working {
                            liveHeaderBadge
                        }
                    }

                    HStack(spacing: 8) {
                        if let boardID = agent.boardID(model) {
                            Text("@\(boardID)")
                        }
                        if let modelLabel { Text(modelLabel) }
                        if let ctxText { Text(ctxText).monospacedDigit() }
                    }
                    .font(.ui(size: 11.5))
                    .foregroundStyle(Color(.tertiaryLabel))
                    .lineLimit(1)
                }
            }
            .frame(minWidth: 0, maxWidth: .infinity, alignment: .leading)

            VStack(alignment: .trailing, spacing: 1) {
                Text(costLine.amount)
                    .font(.ui(size: 15, weight: .semibold))
                    .monospacedDigit()
                    .foregroundStyle(Color.primary)
                HStack(spacing: 6) {
                    Text(costLine.window)
                    if let hitLine { Text(hitLine) }
                }
                .font(.ui(size: 10.5))
                .monospacedDigit()
                .foregroundStyle(Color(.tertiaryLabel))
            }
            .fixedSize()

            Rectangle()
                .fill(Color.cardHairline)
                .frame(width: 0.5, height: 24)

            HStack(spacing: ui(6)) {
                Button {
                    withAnimation(Motion.quick) { timelineExpanded.toggle() }
                } label: {
                    Image(systemName: timelineExpanded ? "chart.bar.xaxis" : "chart.bar")
                        .font(.system(size: ui(11.5), weight: .medium))
                        .foregroundStyle(timelineExpanded ? Color.primary : Color.ink2)
                        .frame(width: ui(28), height: ui(28))
                        .background(Color.pillFill, in: Circle())
                        .hitArea(.circle)
                }
                .buttonStyle(.plain)
                .accessibilityLabel(timelineExpanded ? "Hide Timeline" : "Show Timeline")

                Button { showTriggersPopover.toggle() } label: {
                    HStack(spacing: 5) {
                        Image(systemName: "bell")
                            .font(.system(size: ui(11), weight: .medium))
                            .foregroundStyle(triggerCount > 0 ? Color.primary : Color.ink2)
                        Text(triggersTitle)
                            .font(.ui(size: 11.5, weight: .medium))
                            .foregroundStyle(Color.primary)
                            .lineLimit(1)
                    }
                    .padding(.horizontal, ui(10))
                    .frame(height: ui(28))
                }
                .buttonStyle(CardCapsuleButtonStyle())
                .popover(isPresented: $showTriggersPopover, arrowEdge: .top) {
                    ScrollView {
                        ContextAndTriggersPanel(id: id, info: info, dismissAndRun: dismissAndRun)
                            .padding(18)
                    }
                    .frame(width: ui(380), height: ui(440))
                    .background(Color.paper)
                    .environment(model)
                }

                AgentActionDock(
                    id: id,
                    state: state,
                    compact: false,
                    copiedID: $copiedID,
                    recycling: $recycling,
                    dismissAndRun: dismissAndRun
                )

                Button { dismiss() } label: {
                    Image(systemName: "xmark")
                        .font(.system(size: ui(11.5), weight: .semibold))
                        .foregroundStyle(Color.ink2)
                        .frame(width: ui(28), height: ui(28))
                        .background(Color.pillFill, in: Circle())
                        .hitArea(.circle)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Close")
            }
        }
        .padding(.horizontal, ui(18))
        .frame(height: ui(56))
    }

    private var liveHeaderBadge: some View {
        TimelineView(.periodic(from: .now, by: 0.5)) { ctx in
            let running = activeRunningTool
            let label = running.map { StepText.line($0, running: true) } ?? "Working"
            let sec = running?.ts.map { max(0.1, ctx.date.timeIntervalSince1970 - $0) }
            HStack(spacing: 5) {
                NativeSpinner(size: 10.5)
                Text(label)
                    .font(.ui(size: 11, weight: .semibold))
                    .foregroundStyle(Color.green)
                    .lineLimit(1)
                if let sec {
                    Text(StepText.duration(sec))
                        .font(.ui(size: 11, weight: .semibold))
                        .monospacedDigit()
                        .foregroundStyle(Color.green)
                }
            }
            .padding(.horizontal, 8.5)
            .padding(.vertical, 3)
            .background(Color.green.opacity(0.12), in: Capsule())
            .frame(maxWidth: ui(260), alignment: .leading)
        }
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
            .toolbar(.hidden, for: .navigationBar)
            .navigationDestination(for: Item.self) { item in
                TraceItemReader(
                    item: item,
                    turn: nil,
                    sessionID: id,
                    searchQuery: "",
                    embedded: false
                )
                .environment(model)
                .navigationBarTitleDisplayMode(.inline)
                .toolbar(.visible, for: .navigationBar)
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

// MARK: - Window-Adaptive Large Sheet Sizing (Mac Catalyst & Regular iPad)

@MainActor
private func desktopStudioTargetSize() -> CGSize {
    let winBounds = UIApplication.shared.connectedScenes
        .compactMap { $0 as? UIWindowScene }
        .flatMap { $0.windows }
        .first(where: { $0.isKeyWindow })?.bounds ?? CGRect(x: 0, y: 0, width: 1440, height: 900)
    let targetW = min(max(1140, winBounds.width - 112), 1380)
    let targetH = min(max(720, winBounds.height - 72), 880)
    return CGSize(width: targetW.rounded(), height: targetH.rounded())
}

/// Ensures UIKit on Mac Catalyst honors our large workspace sheet size instead of clamping to a
/// narrow default `formSheet` preferredContentSize.
private struct MacSheetSizeBridge: UIViewControllerRepresentable {
    let size: CGSize

    func makeUIViewController(context: Context) -> SizingVC {
        let vc = SizingVC()
        vc.targetSize = size
        return vc
    }

    func updateUIViewController(_ vc: SizingVC, context: Context) {
        vc.targetSize = size
        vc.applySize()
    }

    final class SizingVC: UIViewController {
        var targetSize: CGSize = CGSize(width: 1260, height: 824)

        override func viewWillAppear(_ animated: Bool) {
            super.viewWillAppear(animated)
            applySize()
        }

        override func didMove(toParent parent: UIViewController?) {
            super.didMove(toParent: parent)
            applySize()
        }

        func applySize() {
            var cursor: UIViewController? = parent
            while let vc = cursor {
                if vc.presentingViewController != nil {
                    vc.preferredContentSize = targetSize
                    break
                }
                cursor = vc.parent
            }
        }
    }
}

private struct AgentDetailSheetSizing: ViewModifier {
    let isWideDesktop: Bool
    @Binding var selectedDetent: PresentationDetent

    @ViewBuilder
    func body(content: Content) -> some View {
#if targetEnvironment(macCatalyst)
        let target = desktopStudioTargetSize()
        content
            .frame(minWidth: 1120, idealWidth: target.width, minHeight: 700, idealHeight: target.height)
            .background(MacSheetSizeBridge(size: target))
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
