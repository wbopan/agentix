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
    var seconds: Double { Double(rawValue) }
}

// MARK: - Clean 2-Track Context & Activity Timeline

struct TrajectorySnapshot {
    var start: Double
    var end: Double
    var bucketSeconds: Double
    var activity: TraceActivity
    var windowPeak: Double
    var earlierActivity: Bool
    var maxContext: Int
    var hasDeclaredContextLimit: Bool
    var usedContext: Int
    var points: [TimelineContextPoint]
    var recycles: [Double]
    var compactions: [Double]

    var activityLabel: String {
        switch activity.unit {
        case .calls: "Model calls"
        case .cost: "Estimated spend"
        case .loadedSteps: "Loaded steps"
        }
    }
    var axisUnit: String {
        switch activity.unit {
        case .calls: "Calls"
        case .cost: "Cost"
        case .loadedSteps: "Steps"
        }
    }
}

struct TrajectoryTimelineView: View {
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    let info: SessionInfo?
    let liveItems: [Item]
    let compactMode: Bool
    var infoLoadFailed: Bool = false
    var onRetryInfo: (() -> Void)? = nil
    @Binding var window: TimelineWindow
    @Binding var selectedSlotIdx: Int?
    var onSelect: ((TraceJump) -> Void)? = nil

    private var snapshot: TrajectorySnapshot {
        let nowFallback = Date().timeIntervalSince1970
        let declaredMax = info?.context?.max ?? 0
        let t72 = info?.timeline72h
        let act48 = info?.activity48h

        let end = max(t72?.end ?? act48?.end ?? nowFallback, liveItems.compactMap(\.ts).max() ?? 0)
        let targetGran = window.autoGranularity

        // Use calls even on unmetered plans. Older runners may only report cost.
        let rawStart: Double
        let bucketSec: Double
        let rawSpend: [Double]
        let rawCalls: [Int]?

        if targetGran == .m1, (t72?.calls1m?.isEmpty == false || t72?.spend1m?.isEmpty == false), let st1 = t72?.spend1mStart {
            rawStart = st1
            bucketSec = 60
            rawSpend = t72?.spend1m ?? []
            rawCalls = t72?.calls1m
        } else if (targetGran == .m5 || targetGran == .m1),
                  (t72?.calls5m?.isEmpty == false || t72?.spend5m?.isEmpty == false), let st5 = t72?.spend5mStart {
            rawStart = st5
            bucketSec = 300
            rawSpend = t72?.spend5m ?? []
            rawCalls = t72?.calls5m
        } else if targetGran != .h1,
                  (t72?.calls15m?.isEmpty == false || t72?.spend15m?.isEmpty == false), let st15 = t72?.fineStart {
            rawStart = st15
            bucketSec = max(60, t72?.fineBucketSeconds ?? 900)
            rawSpend = t72?.spend15m ?? []
            rawCalls = t72?.calls15m
        } else if let t72, !t72.hourlySpend.isEmpty || t72.hourlyCalls?.isEmpty == false {
            rawStart = t72.start
            bucketSec = max(60, t72.bucketSeconds)
            rawSpend = t72.hourlySpend
            rawCalls = t72.hourlyCalls
        } else if let act48, let buckets = info?.cost48h?.buckets, !buckets.isEmpty {
            rawStart = act48.start
            // The legacy buckets span the entire sample. Splitting them would invent
            // activity in hours for which the runner did not report any.
            bucketSec = max(60, (act48.end - rawStart) / Double(buckets.count))
            rawSpend = buckets
            rawCalls = nil
        } else {
            let count = max(1, Int((window.seconds / targetGran.seconds).rounded()))
            rawStart = floor(end / targetGran.seconds) * targetGran.seconds - Double(count - 1) * targetGran.seconds
            bucketSec = targetGran.seconds
            rawSpend = []
            rawCalls = nil
        }

        let effectiveEnd = max(rawStart, end)
        let rawSeries: [(Double, Int)] = ((t72?.contextSeries ?? act48?.contextSeries) ?? []).compactMap { pair in
            guard pair.count >= 2, pair[1] > 0 else { return nil }
            return (pair[0], Int(pair[1]))
        }.sorted { $0.0 < $1.0 }
        let peakTok = rawSeries.map(\.1).max() ?? 0
        let ceiling = TimelineTrackGeometry.contextCeiling(declaredMax: declaredMax, peakTokens: peakTok)
        let points = rawSeries.map { TimelineContextPoint(ts: $0.0, frac: min(1.0, Double($0.1) / Double(ceiling))) }

        let visibleSlots = max(1, Int((window.seconds / bucketSec).rounded()))
        let activity = TraceActivity(start: rawStart, seconds: bucketSec, spend: rawSpend, calls: rawCalls,
                                     dots: t72?.callDots ?? [], items: liveItems,
                                     loadedStepSlots: visibleSlots, liveEnd: effectiveEnd)
        let peak = activity.bars.dropFirst(max(0, activity.slotCount - visibleSlots)).max() ?? 0
        let earlier = t72?.hourlyCalls?.contains(where: { $0 > 0 }) ?? ((t72?.spend72h ?? rawSpend.reduce(0, +)) > 0)
        return TrajectorySnapshot(
            start: rawStart,
            end: effectiveEnd,
            bucketSeconds: bucketSec,
            activity: activity,
            windowPeak: peak,
            earlierActivity: earlier,
            maxContext: declaredMax > 0 ? declaredMax : peakTok,
            hasDeclaredContextLimit: declaredMax > 0,
            usedContext: info?.context.map(\.used) ?? (rawSeries.last?.1 ?? 0),
            points: points,
            recycles: (t72?.recycles ?? act48?.recycles ?? []).sorted(),
            compactions: (t72?.compactions ?? act48?.compactions ?? []).sorted()
        )
    }

    private func timelineAccessibilityValue(_ snap: TrajectorySnapshot) -> String {
        var parts: [String] = [snap.activityLabel]
        if info == nil { parts.append(infoLoadFailed ? "Context unavailable" : "Loading context") }
        if !snap.activity.errors.isEmpty { parts.append("Errors marked in red") }
        if let pct = TimelineTrackGeometry.contextPercent(used: snap.usedContext, max: snap.maxContext),
           snap.hasDeclaredContextLimit {
            parts.append("Context \(compact(snap.usedContext)) of \(compact(snap.maxContext)), \(pct)%")
        } else if snap.usedContext > 0 {
            parts.append("Context \(compact(snap.usedContext)) used")
        }
        parts.append("\(window.label) window")
        if let sel = selectedReadout(snap) {
            parts.append("Selected \(sel)")
        }
        return parts.joined(separator: ", ")
    }

    private func selectedReadout(_ snap: TrajectorySnapshot) -> String? {
        guard let idx = selectedSlotIdx, idx >= 0, idx < snap.activity.slotCount else { return nil }
        let t0 = snap.start + Double(idx) * snap.bucketSeconds
        let t1 = min(snap.end, t0 + snap.bucketSeconds)
        var parts = ["\(tickLabel(t0))–\(clockHM(t1))"]
        if let counts = snap.activity.calls, counts.indices.contains(idx) {
            let count = counts[idx]
            parts.append("\(count) \(count == 1 ? "call" : "calls")")
        } else if snap.activity.unit == .loadedSteps {
            let count = Int(snap.activity.bars[idx])
            parts.append("\(count) \(count == 1 ? "step" : "steps")")
        }
        if let n = snap.activity.errors[idx] {
            parts.append("\(n) \(n == 1 ? "error" : "errors")")
        }
        return parts.joined(separator: "  ")
    }

    private func tickLabel(_ time: Double) -> String {
        guard window == .h72 else { return clockHM(time) }
        let weekday = Date(timeIntervalSince1970: time).formatted(.dateTime.weekday(.abbreviated))
        return weekday + " " + clockHM(time)
    }

    var body: some View {
        let snap = snapshot
        let dark = colorScheme == .dark
        let metrics = TimelineTrackGeometry(compact: compactMode)
        let canvasHeight = CGFloat(metrics.canvasHeight)
        let nearLimit = TimelineTrackGeometry.isNearContextLimit(
            used: snap.usedContext,
            max: snap.maxContext,
            hasDeclaredLimit: snap.hasDeclaredContextLimit
        )
        let hasEarlierActivity = info != nil
            && snap.windowPeak <= TimelineTrackGeometry.minVisibleSpend
            && snap.earlierActivity && snap.activity.errors.isEmpty
            && window != .h72

        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: ui(8)) {
                segmentedWindow

                Spacer(minLength: 6)

                if let readout = selectedReadout(snap) {
                    Text(readout)
                        .font(.ui(size: 11, weight: .medium))
                        .monospacedDigit()
                        .foregroundStyle(Color.accentColor)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 2)
                        .background(Color.accentColor.opacity(dark ? 0.16 : 0.10), in: .rect(cornerRadius: Corner.mark))
                        .lineLimit(1)
                } else if info == nil {
                    if infoLoadFailed, let onRetryInfo {
                        Button(action: onRetryInfo) {
                            Text("Retry timeline")
                                .font(.ui(size: 10.5, weight: .medium))
                                .foregroundStyle(Color.ink2)
                                .padding(.horizontal, 7)
                                .padding(.vertical, 2)
                                .background(Color.pillFill, in: .capsule)
                                .lineLimit(1)
                                .hitArea(.capsule)
                        }
                        .buttonStyle(.plain)
                    } else if !infoLoadFailed {
                        NativeSpinner(size: 10)
                    }
                } else if hasEarlierActivity {
                    Button {
                        withAnimation(reduceMotion ? nil : Motion.quick) { window = .h72 }
                    } label: {
                        HStack(spacing: 3) {
                            Text("Quiet in \(window.label), view 72h")
                                .lineLimit(1)
                            Image(systemName: "chevron.right")
                                .font(.system(size: 8, weight: .semibold))
                        }
                        .font(.ui(size: 10.5, weight: .medium))
                        .monospacedDigit()
                        .foregroundStyle(Color.ink2)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 2.5)
                        .background(Color.pillFill, in: .capsule)
                        .hitArea(.capsule)
                    }
                    .buttonStyle(.plain)
                }
            }

            if infoLoadFailed, let info, let retry = onRetryInfo {
                HStack {
                    if let date = AgentCardInfoCache.timestamp(info.id) {
                        Text("Couldn’t refresh. Showing data from \(date.formatted(date: .abbreviated, time: .shortened))")
                    } else {
                        Text("Couldn’t refresh timeline")
                    }
                    Spacer()
                    Button("Retry", action: retry).buttonStyle(.borderless)
                }
                .font(.caption)
                .foregroundStyle(Color.ink2)
            }

            GeometryReader { geo in
                let axisW = CGFloat(metrics.axisGutterWidth)
                let hasMeasuredWidth = geo.size.width > axisW + 40
                let plotViewportW = max(140, geo.size.width - axisW)
                let dataAndBucketSpan = TimelineTrackGeometry.canvasSpanSeconds(
                    visibleSeconds: 0,
                    dataSpanSeconds: snap.end - snap.start,
                    bucketCount: snap.activity.slotCount,
                    bucketSeconds: snap.bucketSeconds
                )
                let visibleSeconds = min(window.seconds, max(snap.bucketSeconds * 4, dataAndBucketSpan))
                let pxPerSec = plotViewportW / max(1, visibleSeconds)
                let totalSpan = TimelineTrackGeometry.canvasSpanSeconds(
                    visibleSeconds: visibleSeconds,
                    dataSpanSeconds: snap.end - snap.start,
                    bucketCount: snap.activity.slotCount,
                    bucketSeconds: snap.bucketSeconds
                )
                let contentW = max(plotViewportW, ceil(totalSpan * pxPerSec))

                if hasMeasuredWidth {
                    HStack(spacing: 0) {
                        Canvas { g, size in
                            drawLeftAxis(
                                &g,
                                size: size,
                                snap: snap,
                                metrics: metrics,
                                nearLimit: nearLimit,
                                dark: dark
                            )
                        }
                        .frame(width: axisW, height: canvasHeight)
                        .background(Color.paper)
                        .allowsHitTesting(false)

                        ScrollView(.horizontal, showsIndicators: false) {
                            Canvas { g, size in
                                drawTimelineCanvas(
                                    &g,
                                    size: size,
                                    snap: snap,
                                    metrics: metrics,
                                    pxPerSec: pxPerSec,
                                    selectedIdx: selectedSlotIdx,
                                    nearLimit: nearLimit,
                                    compact: compactMode,
                                    dark: dark
                                )
                            }
                            .frame(width: contentW, height: canvasHeight)
                            .contentShape(.rect)
                            .onTapGesture { loc in
                                let ts = snap.start + Double(loc.x) / max(0.0001, pxPerSec)
                                let idx = Int(floor((ts - snap.start) / snap.bucketSeconds))
                                guard idx >= 0, idx < snap.activity.slotCount else { return }
                                let next: Int? = (selectedSlotIdx == idx) ? nil : idx
                                withAnimation(reduceMotion ? nil : Motion.quick) {
                                    selectedSlotIdx = next
                                }
                                if next != nil {
                                    let start = snap.start + Double(idx) * snap.bucketSeconds
                                    let error = snap.activity.firstError[idx]
                                    onSelect?(TraceJump(.slot(start..<(start + snap.bucketSeconds),
                                                              near: error ?? ts, errorsOnly: error != nil)))
                                }
                            }
                        }
                        .defaultScrollAnchor(.trailing, for: .initialOffset)
                        .id("\(window.rawValue)-\(info != nil ? 1 : 0)")
                        .transaction { $0.animation = nil }
                    }
                    .overlay(alignment: .top) {
                        if snap.points.isEmpty && (infoLoadFailed || info != nil) {
                            let caption: LocalizedStringKey = snap.activity.unit == .loadedSteps
                                ? "Showing loaded steps only" : "No context samples"
                            Text(caption)
                                .font(.caption).foregroundStyle(Color.ink2)
                                .padding(.top, CGFloat(metrics.contextTop + 8))
                                .allowsHitTesting(false)
                        }
                    }
                    .accessibilityElement(children: .ignore)
                    .accessibilityLabel("Context and activity timeline")
                    .accessibilityValue(timelineAccessibilityValue(snap))
                }
            }
            .frame(height: canvasHeight)
            .help("R: session recycled, C: context compacted. Red marks show errors.")
        }
        .onChange(of: snap.start) { _, _ in selectedSlotIdx = nil }
        .onChange(of: window) { _, _ in
            selectedSlotIdx = nil
        }
    }

    private var segmentedWindow: some View {
        HStack(spacing: 1) {
            ForEach(TimelineWindow.allCases) { opt in
                let active = window == opt
                Button {
                    withAnimation(reduceMotion ? nil : Motion.quick) { window = opt }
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
                .accessibilityAddTraits(active ? .isSelected : [])
            }
        }
        .padding(2)
        .background(Color.pillFill, in: .rect(cornerRadius: Corner.row))
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Timeline window")
    }

    private func drawLeftAxis(
        _ g: inout GraphicsContext,
        size: CGSize,
        snap: TrajectorySnapshot,
        metrics: TimelineTrackGeometry,
        nearLimit: Bool,
        dark: Bool
    ) {
        let ctxTop = CGFloat(metrics.contextTop)
        let ctxBot = CGFloat(metrics.contextBottom)
        let boundLine = Color.primary.opacity(dark ? 0.17 : 0.145)
        let maxLine = nearLimit ? Color.orange.opacity(dark ? 0.48 : 0.44) : boundLine

        let tickStart = size.width - 3.5
        let tickEnd = size.width
        var topTick = Path()
        topTick.move(to: CGPoint(x: tickStart, y: ctxTop))
        topTick.addLine(to: CGPoint(x: tickEnd, y: ctxTop))
        g.stroke(topTick, with: .color(maxLine), lineWidth: nearLimit ? 1.0 : 0.85)

        var botTick = Path()
        botTick.move(to: CGPoint(x: tickStart, y: ctxBot))
        botTick.addLine(to: CGPoint(x: tickEnd, y: ctxBot))
        g.stroke(botTick, with: .color(boundLine), lineWidth: 0.9)

        let labelX = size.width - 5.5
        let unit = Text(snap.axisUnit).font(.system(size: 9, weight: .medium)).foregroundStyle(Color.ink2)
        g.draw(g.resolve(unit), at: CGPoint(x: labelX, y: CGFloat(metrics.spendBottom) - 6), anchor: .trailing)
        guard snap.maxContext > 0 else { return }
        let maxText = Text(TimelineTrackGeometry.maxAxisLabel(maxContext: snap.maxContext))
            .font(.system(size: 9, weight: .semibold).monospacedDigit())
            .foregroundStyle(nearLimit ? Color.orange : Color.ink2)
        g.draw(g.resolve(maxText), at: CGPoint(x: labelX, y: ctxTop), anchor: .trailing)

        let zeroText = Text("0K")
            .font(.system(size: 9, weight: .medium).monospacedDigit())
            .foregroundStyle(Color(.tertiaryLabel))
        g.draw(g.resolve(zeroText), at: CGPoint(x: labelX, y: ctxBot), anchor: .trailing)
    }

    private func drawTimelineCanvas(
        _ g: inout GraphicsContext,
        size: CGSize,
        snap: TrajectorySnapshot,
        metrics: TimelineTrackGeometry,
        pxPerSec: CGFloat,
        selectedIdx: Int?,
        nearLimit: Bool,
        compact: Bool,
        dark: Bool
    ) {
        let w = size.width
        guard w > 24 else { return }

        let xOfTs: (Double) -> CGFloat = { ts in
            CGFloat(ts - snap.start) * pxPerSec
        }
        let slotW = CGFloat(snap.bucketSeconds) * pxPerSec

        drawBackdropAndTicks(
            &g,
            size: size,
            snap: snap,
            metrics: metrics,
            xOfTs: xOfTs,
            slotW: slotW,
            selectedIdx: selectedIdx,
            nearLimit: nearLimit,
            compact: compact,
            dark: dark
        )

        let visibleRecycles = snap.recycles.filter { $0 >= snap.start && $0 <= snap.end }
        let visibleCompactions = snap.compactions.filter { $0 >= snap.start && $0 <= snap.end }

        drawContextTrack(
            &g,
            width: w,
            snap: snap,
            metrics: metrics,
            xOfTs: xOfTs,
            visibleRecycles: visibleRecycles,
            nearLimit: nearLimit,
            dark: dark
        )

        drawActivityTrack(
            &g,
            width: w,
            snap: snap,
            metrics: metrics,
            slotW: slotW,
            selectedIdx: selectedIdx,
            dark: dark
        )

        drawLifecycleCuts(
            &g,
            width: w,
            metrics: metrics,
            xOfTs: xOfTs,
            visibleRecycles: visibleRecycles,
            visibleCompactions: visibleCompactions,
            dark: dark
        )
    }

    private func drawBackdropAndTicks(
        _ g: inout GraphicsContext,
        size: CGSize,
        snap: TrajectorySnapshot,
        metrics: TimelineTrackGeometry,
        xOfTs: (Double) -> CGFloat,
        slotW: CGFloat,
        selectedIdx: Int?,
        nearLimit: Bool,
        compact: Bool,
        dark: Bool
    ) {
        let w = size.width
        let ctxTop = CGFloat(metrics.contextTop)
        let ctxBot = CGFloat(metrics.contextBottom)
        let spBot = CGFloat(metrics.spendBottom)
        let tickY = CGFloat(metrics.tickY)

        let corridorFill = Color.primary.opacity(dark ? 0.036 : 0.028)
        let boundLine = Color.primary.opacity(dark ? 0.17 : 0.145)
        let maxLine = nearLimit ? Color.orange.opacity(dark ? 0.48 : 0.44) : boundLine
        let gridColor = Color.primary.opacity(dark ? 0.10 : 0.075)
        let subtleGrid = Color.primary.opacity(dark ? 0.05 : 0.038)

        // Subtle recessed fill strictly spanning [0K .. max] so the context ceiling and floor read at a glance.
        let corridor = CGRect(x: 0, y: ctxTop, width: w, height: ctxBot - ctxTop)
        g.fill(Path(corridor), with: .color(corridorFill))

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

        let nowLbl = Text(infoLoadFailed && info != nil ? tickLabel(snap.end) : "Now")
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
                let lbl = Text(tickLabel(tickTs))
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

        // Explicit max ceiling line, 0K floor line, and spend baseline.
        var ceilingPath = Path()
        ceilingPath.move(to: CGPoint(x: 0, y: ctxTop))
        ceilingPath.addLine(to: CGPoint(x: w, y: ctxTop))
        g.stroke(ceilingPath, with: .color(maxLine), lineWidth: nearLimit ? 1.0 : 0.85)

        var floorPath = Path()
        floorPath.move(to: CGPoint(x: 0, y: ctxBot))
        floorPath.addLine(to: CGPoint(x: w, y: ctxBot))
        g.stroke(floorPath, with: .color(boundLine), lineWidth: 0.9)

        var spendBase = Path()
        spendBase.move(to: CGPoint(x: 0, y: spBot))
        spendBase.addLine(to: CGPoint(x: w, y: spBot))
        g.stroke(spendBase, with: .color(gridColor), lineWidth: 0.7)

        if let sel = selectedIdx, sel >= 0, sel < snap.activity.slotCount {
            let sx = CGFloat(sel) * slotW
            let wash = CGRect(x: sx, y: ctxTop, width: max(4, slotW), height: spBot - ctxTop)
            g.fill(Path(roundedRect: wash, cornerRadius: 3), with: .color(Color.accentColor.opacity(dark ? 0.14 : 0.08)))
        }
    }

    private func drawContextTrack(
        _ g: inout GraphicsContext,
        width w: CGFloat,
        snap: TrajectorySnapshot,
        metrics: TimelineTrackGeometry,
        xOfTs: (Double) -> CGFloat,
        visibleRecycles: [Double],
        nearLimit: Bool,
        dark: Bool
    ) {
        let ctxTop = CGFloat(metrics.contextTop)
        let ctxBot = CGFloat(metrics.contextBottom)

        let visiblePoints = TimelineTrackGeometry.visibleContextPoints(
            snap.points,
            windowStart: snap.start,
            windowEnd: snap.end,
            recycles: snap.recycles,
            compactions: snap.compactions,
            carryIdleWhenEmpty: snap.usedContext > 0,
            carryIdleTail: snap.usedContext > 0
        )
        guard !visiblePoints.isEmpty else { return }

        let chunks = splitPointsByTs(visiblePoints, cuts: visibleRecycles)
        let fillGrad = Gradient(colors: [
            Color.primary.opacity(dark ? 0.14 : 0.095),
            Color.primary.opacity(0.0),
        ])
        let strokeColor = Color.primary.opacity(dark ? 0.86 : 0.82)
        let idleColor = Color.primary.opacity(0.22)
        let gapPx: CGFloat = 2.5

        for (chunkIdx, chunk) in chunks.enumerated() where !chunk.isEmpty {
            let pts = chunk.map { p -> (ts: Double, pt: CGPoint, frac: Double, idleAfter: Bool) in
                var x = max(0, min(w, xOfTs(p.ts)))
                for r in visibleRecycles {
                    let rx = xOfTs(r)
                    if abs(x - rx) < gapPx {
                        x = x < rx ? max(0, rx - gapPx) : min(w, rx + gapPx)
                    }
                }
                let y = CGFloat(metrics.contextY(forFraction: p.frac))
                return (p.ts, CGPoint(x: x, y: y), p.frac, p.idleAfter)
            }
            if pts.count == 1 {
                let p = pts[0].pt
                if chunkIdx == chunks.count - 1 {
                    drawTerminalDot(&g, at: p, width: w, nearLimit: nearLimit, dark: dark)
                } else {
                    g.fill(Path(ellipseIn: CGRect(x: p.x - 2.2, y: p.y - 2.2, width: 4.4, height: 4.4)), with: .color(strokeColor))
                }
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
                if prev.idleAfter || dt > 1800 {
                    let hold = CGPoint(x: cur.pt.x, y: prev.pt.y)
                    area.addLine(to: hold)
                    area.addLine(to: cur.pt)
                    idlePath.move(to: prev.pt)
                    idlePath.addLine(to: hold)
                    if abs(cur.pt.y - prev.pt.y) > 0.25 {
                        activePath.move(to: hold)
                        activePath.addLine(to: cur.pt)
                    }
                } else if isDrop {
                    let corner = CGPoint(x: cur.pt.x, y: prev.pt.y)
                    area.addLine(to: corner)
                    area.addLine(to: cur.pt)
                    activePath.move(to: prev.pt)
                    activePath.addLine(to: corner)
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
            g.stroke(activePath, with: .color(strokeColor), style: StrokeStyle(lineWidth: 1.6, lineCap: .round, lineJoin: .round))

            if chunkIdx == chunks.count - 1, let last = pts.last?.pt {
                drawTerminalDot(&g, at: last, width: w, nearLimit: nearLimit, dark: dark)
            }
        }
    }

    private func drawTerminalDot(
        _ g: inout GraphicsContext,
        at point: CGPoint,
        width w: CGFloat,
        nearLimit: Bool,
        dark: Bool
    ) {
        let dotRadius: CGFloat = 2.6
        let haloRadius: CGFloat = 5.2
        let margin = nearLimit ? haloRadius : dotRadius
        let cx = min(max(margin, w - margin), max(margin, point.x))
        if nearLimit {
            g.fill(
                Path(ellipseIn: CGRect(x: cx - haloRadius, y: point.y - haloRadius, width: haloRadius * 2, height: haloRadius * 2)),
                with: .color(Color.orange.opacity(dark ? 0.24 : 0.20))
            )
        }
        g.fill(
            Path(ellipseIn: CGRect(x: cx - dotRadius, y: point.y - dotRadius, width: dotRadius * 2, height: dotRadius * 2)),
            with: .color(nearLimit ? Color.orange : Color.primary)
        )
    }

    private func drawActivityTrack(
        _ g: inout GraphicsContext,
        width w: CGFloat,
        snap: TrajectorySnapshot,
        metrics: TimelineTrackGeometry,
        slotW: CGFloat,
        selectedIdx: Int?,
        dark: Bool
    ) {
        let spBot = CGFloat(metrics.spendBottom)
        let spH = CGFloat(metrics.spendHeight)
        let subtleGrid = Color.primary.opacity(dark ? 0.05 : 0.038)
        let ceiling = snap.activity.unit == .cost ? TimelineTrackGeometry.spendScaleCeiling(
            windowPeak: snap.windowPeak,
            allPeak: snap.activity.bars.max() ?? 0
        ) : max(1, snap.windowPeak > 0 ? snap.windowPeak : snap.activity.bars.max() ?? 0)
        let gap: CGFloat = slotW > 7 ? 1.8 : (slotW > 4 ? 1.0 : 0.5)
        let barW = max(1.6, slotW - gap)
        let barMuted = Color.primary.opacity(dark ? 0.36 : 0.30)
        let barSel = Color.accentColor

        for i in 0..<snap.activity.bars.count {
            let v = snap.activity.bars[i]
            let rawBx = CGFloat(i) * slotW + gap / 2
            if v <= TimelineTrackGeometry.minVisibleSpend {
                guard rawBx < w else { break }
                let drawW = min(barW, max(1.0, w - rawBx))
                let tick = CGRect(x: rawBx, y: spBot - 1.2, width: drawW, height: 1.2)
                g.fill(Path(roundedRect: tick, cornerRadius: 0.6), with: .color(subtleGrid))
                continue
            }
            let drawW = min(barW, w)
            let bx = min(rawBx, max(0, w - drawW))
            let bh = min(spH - 1.5, max(3.0, CGFloat(v / ceiling) * (spH - 1.5)))
            let isSel = (selectedIdx == i)
            let rect = CGRect(x: bx, y: spBot - bh, width: drawW, height: bh)
            g.fill(Path(roundedRect: rect, cornerRadius: 1.5), with: .color(isSel ? barSel : barMuted))
        }
        for i in snap.activity.errors.keys {
            let x = CGFloat(i) * slotW + gap / 2
            g.fill(Path(CGRect(x: x, y: spBot - 3, width: max(2, barW), height: 3)), with: .color(.red))
        }
    }

    private func drawLifecycleCuts(
        _ g: inout GraphicsContext,
        width w: CGFloat,
        metrics: TimelineTrackGeometry,
        xOfTs: (Double) -> CGFloat,
        visibleRecycles: [Double],
        visibleCompactions: [Double],
        dark: Bool
    ) {
        let spBot = CGFloat(metrics.spendBottom)
        let badgeY = CGFloat(metrics.crownBadgeY)
        let badgeH = CGFloat(metrics.crownBadgeHeight)
        let cutStartY = CGFloat(metrics.lifecycleCutTop)
        let badgeW: CGFloat = 12

        let recycleXs = visibleRecycles.map { Double(xOfTs($0)) }
        let keptRecycleBadges = TimelineTickLayout.visibleBadgeIndices(
            xs: recycleXs,
            canvasWidth: Double(w),
            badgeWidth: Double(badgeW)
        )
        var reserved: [(left: Double, right: Double)] = []
        for (idx, rxDouble) in recycleXs.enumerated() {
            let rx = CGFloat(rxDouble)
            guard rx >= 0 && rx <= w else { continue }
            var cut = Path()
            cut.move(to: CGPoint(x: rx, y: cutStartY))
            cut.addLine(to: CGPoint(x: rx, y: spBot))
            g.stroke(cut, with: .color(Color.teal), style: StrokeStyle(lineWidth: 1.15, lineCap: .round))
            if keptRecycleBadges.contains(idx) {
                let left = max(1, min(w - badgeW - 1, rx - badgeW / 2))
                let badge = CGRect(x: left, y: badgeY, width: badgeW, height: badgeH)
                reserved.append((left: Double(left), right: Double(left + badgeW)))
                g.fill(Path(roundedRect: badge, cornerRadius: 3), with: .color(Color.teal.opacity(dark ? 0.24 : 0.16)))
                g.draw(g.resolve(Text("R").font(.system(size: 8, weight: .bold)).foregroundStyle(Color.teal)), at: CGPoint(x: badge.midX, y: badge.midY), anchor: .center)
            }
        }

        let compactXs = visibleCompactions.map { Double(xOfTs($0)) }
        let keptCompactBadges = TimelineTickLayout.visibleBadgeIndices(
            xs: compactXs,
            canvasWidth: Double(w),
            badgeWidth: Double(badgeW),
            reservedRects: reserved
        )
        for (idx, cxDouble) in compactXs.enumerated() {
            let cx = CGFloat(cxDouble)
            guard cx >= 0 && cx <= w else { continue }
            var cut = Path()
            cut.move(to: CGPoint(x: cx, y: cutStartY))
            cut.addLine(to: CGPoint(x: cx, y: spBot))
            g.stroke(cut, with: .color(Color.orange), style: StrokeStyle(lineWidth: 1.0, dash: [2.5, 2]))
            if keptCompactBadges.contains(idx) {
                let left = max(1, min(w - badgeW - 1, cx - badgeW / 2))
                let badge = CGRect(x: left, y: badgeY, width: badgeW, height: badgeH)
                g.fill(Path(roundedRect: badge, cornerRadius: 3), with: .color(Color.orange.opacity(dark ? 0.24 : 0.16)))
                g.draw(g.resolve(Text("C").font(.system(size: 8, weight: .bold)).foregroundStyle(Color.orange)), at: CGPoint(x: badge.midX, y: badge.midY), anchor: .center)
            }
        }
    }

    private func splitPointsByTs(_ pts: [TimelineContextPoint], cuts: [Double]) -> [[TimelineContextPoint]] {
        guard !cuts.isEmpty else { return [pts] }
        var out: [[TimelineContextPoint]] = []
        var cur: [TimelineContextPoint] = []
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
