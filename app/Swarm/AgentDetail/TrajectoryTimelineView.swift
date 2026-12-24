import AgentixCore
import SwiftUI
#if os(macOS)
import AppKit
#else
import UIKit
#endif

// MARK: - Timeline Window & Adaptive Spend Granularity

enum TimelineWindow: Int, CaseIterable, Identifiable {
    case h1 = 1
    case h6 = 6
    case h24 = 24
    case h72 = 72

    var id: Int { rawValue }
    var label: String { "\(rawValue)h" }
    var seconds: Double { Double(rawValue) * 3600.0 }

    /// Matches the bar density of `24h / 15m` (~60–96 buckets across the chart width).
    var autoGranularity: SpendGranularity {
        switch self {
        case .h1: return .m1
        case .h6: return .m5
        case .h24: return .m15
        case .h72: return .h1
        }
    }
}

enum SpendGranularity: Int, CaseIterable, Identifiable {
    case m1 = 60
    case m5 = 300
    case m15 = 900
    case h1 = 3600

    var id: Int { rawValue }
    var label: String {
        switch self {
        case .m1: return "1m"
        case .m5: return "5m"
        case .m15: return "15m"
        case .h1: return "1h"
        }
    }
    var seconds: Double { Double(rawValue) }
}

// MARK: - Clean 2-Track Context & Spend Timeline

struct TrajectorySnapshot {
    var start: Double
    var end: Double
    var bucketSeconds: Double
    var spend: [Double]
    var calls: [Int]
    var windowSliceStart: Int
    var spendWindowTotal: Double
    var spend24h: Double
    var maxContext: Int
    var usedContext: Int
    var points: [(ts: Double, frac: Double)]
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
    @Binding var expanded: Bool
    @Binding var window: TimelineWindow
    @Binding var selectedSlotIdx: Int?
    var onSelectSlotTimestamp: ((Double) -> Void)? = nil

    private var snapshot: TrajectorySnapshot {
        let nowFallback = Date().timeIntervalSince1970
        let declaredMax = info?.context?.max ?? 0
        let usedCtx = info?.context?.used ?? 0
        let t72 = info?.timeline72h
        let act48 = info?.activity48h

        let end = max(t72?.end ?? act48?.end ?? nowFallback, liveItems.compactMap(\.ts).max() ?? 0)
        let targetGran = window.autoGranularity

        // Pick best available spend bucket series matching the adaptive target density,
        // falling back gracefully when connected to an older runner without 1m/5m arrays.
        let activeGran: SpendGranularity
        let rawStart: Double
        let bucketSec: Double
        let rawSpend: [Double]
        let rawCalls: [Int]

        if targetGran == .m1, let s1 = t72?.spend1m, !s1.isEmpty, let st1 = t72?.spend1mStart {
            activeGran = .m1
            rawStart = st1
            bucketSec = 60
            rawSpend = s1
            rawCalls = t72?.calls1m ?? Array(repeating: 0, count: s1.count)
        } else if (targetGran == .m5 || targetGran == .m1),
                  let s5 = t72?.spend5m, !s5.isEmpty, let st5 = t72?.spend5mStart {
            activeGran = .m5
            rawStart = st5
            bucketSec = 300
            rawSpend = s5
            rawCalls = t72?.calls5m ?? Array(repeating: 0, count: s5.count)
        } else if targetGran != .h1,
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
            activeGran = targetGran
            let count = max(24, Int((window.seconds / targetGran.seconds).rounded()))
            rawStart = floor(end / targetGran.seconds) * targetGran.seconds - Double(count - 1) * targetGran.seconds
            bucketSec = targetGran.seconds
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

        return TrajectorySnapshot(
            start: rawStart,
            end: effectiveEnd,
            bucketSeconds: bucketSec,
            spend: rawSpend,
            calls: rawCalls,
            windowSliceStart: sliceStart,
            spendWindowTotal: windowTotal,
            spend24h: t72?.spend24h ?? info?.cost48h?.total ?? windowTotal,
            maxContext: declaredMax > 0 ? declaredMax : peakTok,
            usedContext: usedCtx > 0 ? usedCtx : (rawSeries.last?.1 ?? 0),
            points: points,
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
        let denom = (idx >= snap.windowSliceStart) ? snap.spendWindowTotal : snap.spend.reduce(0, +)
        let pct = (denom > 0 && v > 0) ? " (\(min(100, Int((v / denom * 100).rounded())))%)" : ""
        return "\(clockHM(t0))–\(clockHM(t1))  \(money(v))\(pct)"
    }

    private func contextReadout(_ snap: TrajectorySnapshot) -> String? {
        guard snap.maxContext > 0 else { return nil }
        let pct = Int((Double(snap.usedContext) / Double(snap.maxContext) * 100).rounded())
        return "\(compact(snap.usedContext)) / \(compact(snap.maxContext)) (\(pct)%)"
    }

    var body: some View {
        let snap = snapshot
        let dark = colorScheme == .dark
        let canvasHeight: CGFloat = compactMode ? 88 : 104

        VStack(alignment: .leading, spacing: expanded ? 6 : 0) {
            HStack(spacing: ui(10)) {
                Button {
                    withAnimation(Motion.quick) { expanded.toggle() }
                } label: {
                    HStack(spacing: 4.5) {
                        Image(systemName: expanded ? "chevron.down" : "chevron.right")
                            .font(.system(size: 9.5, weight: .semibold))
                            .foregroundStyle(Color(.tertiaryLabel))
                            .frame(width: 10)
                        Text("Context & Spend")
                            .font(.ui(size: 11.5, weight: .semibold))
                            .foregroundStyle(Color.ink2)
                    }
                    .contentShape(.rect)
                }
                .buttonStyle(.plain)

                segmentedWindow

                Spacer(minLength: 6)

                if let readout = selectedReadout(snap) {
                    Text(readout)
                        .font(.ui(size: 11, weight: .medium))
                        .monospacedDigit()
                        .foregroundStyle(Color.primary)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 2)
                        .background(Color.pillFill, in: .rect(cornerRadius: Corner.mark))
                        .lineLimit(1)
                } else if !compactMode, let ctxStr = contextReadout(snap) {
                    Text(ctxStr)
                        .font(.ui(size: 11))
                        .monospacedDigit()
                        .foregroundStyle(Color(.tertiaryLabel))
                        .lineLimit(1)
                }
            }

            if expanded {
                if compactMode, let ctxStr = contextReadout(snap) {
                    HStack(spacing: 8) {
                        Text(ctxStr)
                            .foregroundStyle(Color.ink2)
                        Spacer(minLength: 4)
                        if let idx = snap.peakIdx, idx < snap.spend.count, snap.spend[idx] > 0 {
                            let t0 = snap.start + Double(idx) * snap.bucketSeconds
                            Text("Peak \(money(snap.spend[idx])) at \(clockHM(t0))")
                                .foregroundStyle(Color(.tertiaryLabel))
                        }
                    }
                    .font(.ui(size: 10.5))
                    .monospacedDigit()
                    .lineLimit(1)
                }

                GeometryReader { geo in
                    let viewportW = max(180, geo.size.width)
                    let visibleSeconds = min(window.seconds, max(snap.bucketSeconds * 4, snap.end - snap.start))
                    let pxPerSec = viewportW / max(1, visibleSeconds)
                    let totalSpan = max(visibleSeconds, snap.end - snap.start)
                    let contentW = max(viewportW, ceil(totalSpan * pxPerSec))

                    ZStack(alignment: .topLeading) {
                        ScrollView(.horizontal, showsIndicators: false) {
                            Canvas { g, size in
                                drawTimelineCanvas(
                                    &g,
                                    size: size,
                                    snap: snap,
                                    pxPerSec: pxPerSec,
                                    selectedIdx: selectedSlotIdx,
                                    compact: compactMode,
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
                        .id("\(window.rawValue)-\(info != nil ? 1 : 0)")
                        .transaction { $0.animation = nil }

                        LinearGradient(
                            colors: [Color.paper.opacity(0.95), Color.paper.opacity(0)],
                            startPoint: .leading,
                            endPoint: .trailing
                        )
                        .frame(width: 18, height: canvasHeight)
                        .allowsHitTesting(false)

                        VStack(alignment: .leading, spacing: 0) {
                            Text(snap.maxContext > 0 ? compact(snap.maxContext) : "Ctx")
                                .padding(.top, compactMode ? 8 : 10)
                            Text(snap.activeGranularity.label)
                                .padding(.top, compactMode ? 28 : 36)
                        }
                        .font(.system(size: 9, weight: .medium).monospacedDigit())
                        .foregroundStyle(Color(.tertiaryLabel))
                        .padding(.horizontal, 2)
                        .allowsHitTesting(false)
                    }
                }
                .frame(height: canvasHeight)
            }
        }
        .onChange(of: window) { _, _ in
            selectedSlotIdx = nil
        }
    }

    private var segmentedWindow: some View {
        HStack(spacing: 1) {
            ForEach(TimelineWindow.allCases) { opt in
                let active = window == opt
                Button {
                    withAnimation(Motion.quick) { window = opt }
                } label: {
                    Text(opt.label)
                        .font(.ui(size: 10.5, weight: active ? .semibold : .medium))
                        .foregroundStyle(active ? Color.primary : Color.ink2)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 2.5)
                        .background(active ? Color.paper : Color.clear, in: .rect(cornerRadius: Corner.mark))
                        .hitArea(.rect)
                }
                .buttonStyle(.plain)
            }
        }
        .padding(2)
        .background(Color.pillFill, in: .rect(cornerRadius: Corner.row))
    }

    private func drawTimelineCanvas(
        _ g: inout GraphicsContext,
        size: CGSize,
        snap: TrajectorySnapshot,
        pxPerSec: CGFloat,
        selectedIdx: Int?,
        compact: Bool,
        dark: Bool
    ) {
        let w = size.width
        guard w > 24 else { return }

        let ctxTop: CGFloat = compact ? 10 : 12
        let ctxBot: CGFloat = compact ? 42 : 50
        let ctxH = ctxBot - ctxTop
        let spTop: CGFloat = compact ? 48 : 58
        let spBot: CGFloat = compact ? 72 : 88
        let spH = spBot - spTop
        let tickY: CGFloat = size.height - 6

        let xOfTs: (Double) -> CGFloat = { ts in
            CGFloat(ts - snap.start) * pxPerSec
        }
        let slotW = CGFloat(snap.bucketSeconds) * pxPerSec

        let gridColor = Color.primary.opacity(dark ? 0.10 : 0.075)
        let subtleGrid = Color.primary.opacity(dark ? 0.05 : 0.038)

        let tickStepSec: Double = {
            if compact {
                switch window {
                case .h1: return 1800
                case .h6: return 2 * 3600
                case .h24: return 6 * 3600
                case .h72: return 24 * 3600
                }
            }
            switch window {
            case .h1: return 900
            case .h6: return 3600
            case .h24: return 3 * 3600
            case .h72: return 12 * 3600
            }
        }()
        let nowLbl = Text("Now")
            .font(.system(size: 9, weight: .semibold))
            .foregroundStyle(Color.ink2)
        let resolvedNow = g.resolve(nowLbl)
        let nowWidth = resolvedNow.measure(in: size).width

        let tzOffset = Double(TimeZone.current.secondsFromGMT())
        let firstTick = ceil((snap.start + tzOffset) / tickStepSec) * tickStepSec - tzOffset
        var tickItems: [(ts: Double, tx: CGFloat, resolved: GraphicsContext.ResolvedText, width: CGFloat)] = []
        var tickTs = firstTick
        while tickTs < snap.end {
            let tx = xOfTs(tickTs)
            if tx >= 0 && tx <= w {
                let lbl = Text(clockHM(tickTs))
                    .font(.system(size: 9).monospacedDigit())
                    .foregroundStyle(Color(.tertiaryLabel))
                let resolved = g.resolve(lbl)
                let width = resolved.measure(in: size).width
                tickItems.append((tickTs, tx, resolved, width))
            }
            tickTs += tickStepSec
        }
        let visibleLabels = TimelineTickLayout.visibleLabelIndices(
            candidates: tickItems.map { TimelineTickCandidate(ts: $0.ts, x: Double($0.tx), labelWidth: Double($0.width)) },
            canvasWidth: Double(w),
            nowLabelWidth: Double(nowWidth)
        )
        for (idx, tick) in tickItems.enumerated() {
            if tick.tx > 2 && tick.tx < w - 6 {
                var vline = Path()
                vline.move(to: CGPoint(x: tick.tx, y: ctxTop))
                vline.addLine(to: CGPoint(x: tick.tx, y: spBot))
                g.stroke(vline, with: .color(subtleGrid), lineWidth: 0.65)
            }
            if visibleLabels.contains(idx) {
                g.draw(tick.resolved, at: CGPoint(x: tick.tx, y: tickY), anchor: .center)
            }
        }
        g.draw(resolvedNow, at: CGPoint(x: w - 2, y: tickY), anchor: .trailing)

        for y in [ctxBot, spBot] {
            var line = Path()
            line.move(to: CGPoint(x: 0, y: y))
            line.addLine(to: CGPoint(x: w, y: y))
            g.stroke(line, with: .color(gridColor), lineWidth: 0.65)
        }

        if let sel = selectedIdx, sel >= 0, sel < snap.spend.count {
            let sx = CGFloat(sel) * slotW
            let wash = CGRect(x: sx, y: ctxTop, width: max(4, slotW), height: spBot - ctxTop)
            g.fill(Path(roundedRect: wash, cornerRadius: 3), with: .color(Color.accentColor.opacity(dark ? 0.14 : 0.08)))
        }

        // Track 1: Context usage curve split across Recycles (filtered to visible span)
        let visiblePoints = snap.points.filter { $0.ts >= snap.start && $0.ts <= snap.end }
        let visibleRecycles = snap.recycles.filter { $0 >= snap.start && $0 <= snap.end }
        let visibleCompactions = snap.compactions.filter { $0 >= snap.start && $0 <= snap.end }
        if !visiblePoints.isEmpty {
            let chunks = splitPointsByTs(visiblePoints, cuts: visibleRecycles)
            let fillGrad = Gradient(colors: [
                Color.primary.opacity(dark ? 0.12 : 0.08),
                Color.primary.opacity(0.0),
            ])
            let strokeColor = Color.primary.opacity(dark ? 0.82 : 0.78)
            let idleColor = Color.primary.opacity(0.22)
            let gapPx: CGFloat = 2.5

            for chunk in chunks where !chunk.isEmpty {
                let pts = chunk.map { p -> (ts: Double, pt: CGPoint, frac: Double) in
                    var x = xOfTs(p.ts)
                    for r in visibleRecycles {
                        let rx = xOfTs(r)
                        if abs(x - rx) < gapPx {
                            x = x < rx ? max(0, rx - gapPx) : min(w, rx + gapPx)
                        }
                    }
                    let y = ctxBot - CGFloat(max(0.05, min(1.0, p.frac))) * ctxH
                    return (p.ts, CGPoint(x: x, y: y), p.frac)
                }
                if pts.count == 1 {
                    let p = pts[0].pt
                    g.fill(Path(ellipseIn: CGRect(x: p.x - 2, y: p.y - 2, width: 4, height: 4)), with: .color(strokeColor))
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
                    let isDrop = (prev.frac - cur.frac) > 0.14
                    if isDrop {
                        let corner = CGPoint(x: cur.pt.x, y: prev.pt.y)
                        area.addLine(to: corner)
                        area.addLine(to: cur.pt)
                        activePath.move(to: prev.pt)
                        activePath.addLine(to: corner)
                        activePath.addLine(to: cur.pt)
                    } else if dt > 1800 {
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
                    g.fill(Path(ellipseIn: CGRect(x: last.x - 2.5, y: last.y - 2.5, width: 5, height: 5)), with: .color(Color.primary))
                }
            }
        }

        // Track 2: Adaptive Spend Bars (1m / 5m / 15m / 1h)
        let maxSpend = max(0.05, snap.spend.max() ?? 0)
        let gap: CGFloat = slotW > 7 ? 1.8 : (slotW > 4 ? 1.0 : 0.5)
        let barW = max(1.4, slotW - gap)
        let barMuted = Color.primary.opacity(dark ? 0.28 : 0.22)
        let barPeak = Color.primary
        let barSel = Color.accentColor

        for i in 0..<snap.spend.count {
            let v = snap.spend[i]
            let bx = CGFloat(i) * slotW + gap / 2
            guard bx < w else { break }
            let drawW = min(barW, max(1.0, w - bx))
            if v <= 0.0005 {
                let tick = CGRect(x: bx, y: spBot - 1.2, width: drawW, height: 1.2)
                g.fill(Path(roundedRect: tick, cornerRadius: 0.6), with: .color(subtleGrid))
                continue
            }
            let bh = max(3.0, CGFloat(v / maxSpend) * (spH - 2))
            let isPeak = (snap.peakIdx == i)
            let isSel = (selectedIdx == i)
            let rect = CGRect(x: bx, y: spBot - bh, width: drawW, height: bh)
            let col = isSel ? barSel : (isPeak ? barPeak : barMuted)
            g.fill(Path(roundedRect: rect, cornerRadius: 1.6), with: .color(col))

            if !compact && isPeak && v > 0 {
                let t0 = snap.start + Double(i) * snap.bucketSeconds
                let t1 = min(snap.end, t0 + snap.bucketSeconds)
                let pctPart = snap.peakSharePct > 0 ? " (\(snap.peakSharePct)%)" : ""
                let labelStr = "\(money(v))\(pctPart) \(clockHM(t0))–\(clockHM(t1))"
                let lbl = Text(labelStr)
                    .font(.system(size: 9.5, weight: .semibold).monospacedDigit())
                    .foregroundStyle(Color.primary)
                let resolved = g.resolve(lbl)
                let nearRight = (w - bx) < 150
                let lx = nearRight ? max(4, bx - 5) : min(w - 4, bx + drawW + 5)
                let anchor: UnitPoint = nearRight ? .topTrailing : .topLeading
                g.draw(resolved, at: CGPoint(x: lx, y: max(spTop, spBot - bh - 1)), anchor: anchor)
            }
        }

        // Compaction (C) & Recycle (R) vertical cuts within the active window span
        for r in visibleRecycles {
            let rx = xOfTs(r)
            guard rx >= 0 && rx <= w else { continue }
            var cut = Path()
            cut.move(to: CGPoint(x: rx, y: ctxTop))
            cut.addLine(to: CGPoint(x: rx, y: spBot))
            g.stroke(cut, with: .color(Color.teal), style: StrokeStyle(lineWidth: 1.15, lineCap: .round))
            let badge = CGRect(x: max(1, min(w - 13, rx - 6)), y: 0.5, width: 12, height: 11)
            g.fill(Path(roundedRect: badge, cornerRadius: 3), with: .color(Color.teal.opacity(dark ? 0.24 : 0.16)))
            g.draw(g.resolve(Text("R").font(.system(size: 8, weight: .bold)).foregroundStyle(Color.teal)), at: CGPoint(x: badge.midX, y: badge.midY), anchor: .center)
        }
        for c in visibleCompactions {
            let cx = xOfTs(c)
            guard cx >= 0 && cx <= w else { continue }
            var cut = Path()
            cut.move(to: CGPoint(x: cx, y: ctxTop))
            cut.addLine(to: CGPoint(x: cx, y: spBot))
            g.stroke(cut, with: .color(Color.orange), style: StrokeStyle(lineWidth: 1.0, dash: [2.5, 2]))
            let badge = CGRect(x: max(1, min(w - 13, cx - 6)), y: 0.5, width: 12, height: 11)
            g.fill(Path(roundedRect: badge, cornerRadius: 3), with: .color(Color.orange.opacity(dark ? 0.24 : 0.16)))
            g.draw(g.resolve(Text("C").font(.system(size: 8, weight: .bold)).foregroundStyle(Color.orange)), at: CGPoint(x: badge.midX, y: badge.midY), anchor: .center)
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
