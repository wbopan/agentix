import AgentixCore
import SwiftUI
#if os(macOS)
import AppKit
#else
import UIKit
#endif

// MARK: - Shared Trace Categories & Timeline Controls

/// Semantic step category shared by the trajectory call-dot strip, multi-select filter chips,
/// collapsible Turn cards, and full-content reader. System Blue is strictly reserved for the user.
enum TraceCategory: String, CaseIterable, Identifiable, Hashable {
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

enum TimelineWindow: Int, CaseIterable, Identifiable {
    case h6 = 6
    case h24 = 24
    case h72 = 72

    var id: Int { rawValue }
    var label: String { "\(rawValue)h" }
    var seconds: Double { Double(rawValue) * 3600.0 }
}

enum SpendGranularity: Int, CaseIterable, Identifiable {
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

struct TrajectorySnapshot {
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

struct TrajectoryTimelineView: View {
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

