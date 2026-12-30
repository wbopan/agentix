import CoreGraphics
import Foundation

/// Expanded crop region and the highlighted selection rectangle within that crop (both in top-left pixel coordinates).
public struct SpotlightCrop: Equatable, Sendable {
    public let cropRect: CGRect
    public let highlightRect: CGRect

    public init(cropRect: CGRect, highlightRect: CGRect) {
        self.cropRect = cropRect
        self.highlightRect = highlightRect
    }
}

/// Computes a single expanded spotlight crop that preserves surrounding visual context around a user's box selection.
public enum PreviewSpotlight {
    /// Minimum selection side (in pixels) required to produce a crop.
    public static let minSelectionPixels: CGFloat = 4

    /// Computes an expanded crop around `selection` (in top-left pixel coordinates of an image of `imageSize`)
    /// so the model sees both the selected target and its neighboring context in a single spotlight-dimmed image.
    public static func compute(selection: CGRect, imageSize: CGSize) -> SpotlightCrop? {
        guard imageSize.width >= minSelectionPixels, imageSize.height >= minSelectionPixels else { return nil }
        let bounds = CGRect(origin: .zero, size: imageSize)
        let clamped = selection.standardized.intersection(bounds)
        guard !clamped.isNull,
              clamped.width >= minSelectionPixels,
              clamped.height >= minSelectionPixels else { return nil }

        let padX = max(clamped.width * 0.75, imageSize.width * 0.16)
        let padY = max(clamped.height * 0.75, imageSize.height * 0.16)

        let targetW = min(imageSize.width, max(clamped.width + padX * 2, imageSize.width * 0.36))
        let targetH = min(imageSize.height, max(clamped.height + padY * 2, imageSize.height * 0.36))

        let rawMinX = clamped.midX - targetW / 2
        let rawMinY = clamped.midY - targetH / 2

        let originX = max(0, min(imageSize.width - targetW, rawMinX))
        let originY = max(0, min(imageSize.height - targetH, rawMinY))

        let cropMinX = floor(originX)
        let cropMinY = floor(originY)
        let cropMaxX = min(imageSize.width, ceil(originX + targetW))
        let cropMaxY = min(imageSize.height, ceil(originY + targetH))
        let crop = CGRect(
            x: cropMinX,
            y: cropMinY,
            width: max(1, cropMaxX - cropMinX),
            height: max(1, cropMaxY - cropMinY)
        )
        let highlight = CGRect(
            x: max(0, clamped.minX - crop.minX),
            y: max(0, clamped.minY - crop.minY),
            width: min(crop.width, clamped.width),
            height: min(crop.height, clamped.height)
        )
        return SpotlightCrop(cropRect: crop, highlightRect: highlight)
    }
}

/// Formats preview text selections and region source references for direct composer injection.
public enum PreviewQuote {
    /// Maximum length of a selection that still benefits from short before/after anchor context.
    public static let contextThreshold = 120
    /// Maximum number of surrounding characters kept on each side of a short quote.
    public static let contextRadius = 56

    /// Formats selected preview text with its source location and optional surrounding context for short phrases.
    /// Reserves budget for the source/page suffix so long selections never truncate the origin metadata.
    public static func formatText(
        selected rawSelected: String,
        source rawSource: String?,
        page: Int? = nil,
        before rawBefore: String? = nil,
        after rawAfter: String? = nil
    ) -> String? {
        guard var selected = ComposerQuote.normalize(rawSelected) else { return nil }
        var suffixLines: [String] = []

        if let origin = formatRegionSource(source: rawSource, page: page) {
            suffixLines.append("— \(origin)")
        }

        if selected.count < contextThreshold {
            let before = compactSnippet(rawBefore, keepTail: true)
            let after = compactSnippet(rawAfter, keepTail: false)
            if !before.isEmpty || !after.isEmpty {
                let single = ComposerQuote.preview(selected)
                let left = before.isEmpty ? "" : "…\(before) "
                let right = after.isEmpty ? "" : " \(after)…"
                suffixLines.append("Context: \(left)[\(single)]\(right)")
            }
        }

        guard !suffixLines.isEmpty else { return selected }
        let suffix = "\n" + suffixLines.joined(separator: "\n")
        let maxSelectedLength = max(1, ComposerQuote.maxLength - suffix.count)
        if selected.count > maxSelectedLength {
            selected = String(selected.prefix(maxSelectedLength)).trimmingCharacters(in: .whitespacesAndNewlines)
        }
        return ComposerQuote.normalize(selected + suffix)
    }

    /// Formats the source label (file path or URL, plus optional 1-based page number) for a preview selection.
    public static func formatRegionSource(source rawSource: String?, page: Int? = nil) -> String? {
        let trimmed = (rawSource ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty {
            if let page, page > 0 { return "p. \(page)" }
            return nil
        }
        if let page, page > 0 {
            return "\(trimmed) (p. \(page))"
        }
        return trimmed
    }

    private static func compactSnippet(_ raw: String?, keepTail: Bool) -> String {
        guard let raw else { return "" }
        let collapsed = raw
            .replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard !collapsed.isEmpty else { return "" }
        if collapsed.count <= contextRadius { return collapsed }
        if keepTail {
            return String(collapsed.suffix(contextRadius)).trimmingCharacters(in: .whitespaces)
        }
        return String(collapsed.prefix(contextRadius)).trimmingCharacters(in: .whitespaces)
    }
}

/// Aspect-fit image coordinate helpers shared by macOS and iOS image region capture.
public enum PreviewImageMath {
    /// Returns the fitted rectangle of an image of `imageSize` inside a container of `containerSize`.
    public static func aspectFitRect(imageSize: CGSize, in containerSize: CGSize) -> CGRect {
        guard imageSize.width > 0, imageSize.height > 0,
              containerSize.width > 0, containerSize.height > 0 else { return .zero }
        let scale = min(containerSize.width / imageSize.width, containerSize.height / imageSize.height)
        let w = imageSize.width * scale
        let h = imageSize.height * scale
        return CGRect(
            x: (containerSize.width - w) / 2,
            y: (containerSize.height - h) / 2,
            width: w,
            height: h
        )
    }

    /// Maps a selection rectangle in an aspect-fit image view's top-left coordinates to a normalized
    /// `[0, 1]` rectangle inside the underlying image, clamping out any letterbox margin.
    public static func normalizedRectInImage(
        selectionInImageView: CGRect,
        imageViewSize: CGSize,
        imageSize: CGSize
    ) -> CGRect? {
        let fitted = aspectFitRect(imageSize: imageSize, in: imageViewSize)
        guard fitted.width > 0, fitted.height > 0 else { return nil }
        let hit = selectionInImageView.standardized.intersection(fitted)
        guard !hit.isNull, hit.width >= 2, hit.height >= 2 else { return nil }
        return CGRect(
            x: (hit.minX - fitted.minX) / fitted.width,
            y: (hit.minY - fitted.minY) / fitted.height,
            width: hit.width / fitted.width,
            height: hit.height / fitted.height
        )
    }

    /// Maps a selection rectangle in a visible scroll viewport (top-left origin `(0, 0)`) over a
    /// zoomed/panned aspect-fit image view into normalized `[0, 1]` coordinates in the underlying image.
    public static func normalizedRectInZoomedViewport(
        selectionInViewport: CGRect,
        contentOffset: CGPoint,
        zoomScale: CGFloat,
        imageViewUnscaledSize: CGSize,
        imageSize: CGSize
    ) -> CGRect? {
        guard zoomScale > 0 else { return nil }
        let inContent = selectionInViewport.standardized.offsetBy(dx: contentOffset.x, dy: contentOffset.y)
        let inImageView = CGRect(
            x: inContent.minX / zoomScale,
            y: inContent.minY / zoomScale,
            width: inContent.width / zoomScale,
            height: inContent.height / zoomScale
        )
        return normalizedRectInImage(
            selectionInImageView: inImageView,
            imageViewSize: imageViewUnscaledSize,
            imageSize: imageSize
        )
    }
}

/// Pure responsive thresholds for `PaneSafariBar`'s web address capsule so inline controls never
/// overflow narrow Mac/iPad panes (including 300–360 pt panes with a region-capture button).
public enum SafariBarLayout {
    public struct CapsuleControls: Equatable, Sendable {
        public let historyInMenu: Bool
        public let reloadInMenu: Bool

        public init(historyInMenu: Bool, reloadInMenu: Bool) {
            self.historyInMenu = historyInMenu
            self.reloadInMenu = reloadInMenu
        }
    }

    public static func historyThreshold(isMac: Bool) -> CGFloat {
        isMac ? 360 : 440
    }

    public static func controls(availableWidth: CGFloat, isMac: Bool) -> CapsuleControls {
        if isMac {
            return CapsuleControls(
                historyInMenu: availableWidth < historyThreshold(isMac: true),
                reloadInMenu: availableWidth < 304
            )
        }
        return CapsuleControls(
            historyInMenu: availableWidth < historyThreshold(isMac: false),
            reloadInMenu: availableWidth < 360
        )
    }

    /// Computes the remaining width available for the address title inside `SafariAddressCapsule`
    /// given the total bar `availableWidth` (accounting for outer buttons, padding, and capsule icons).
    public static func addressTitleWidth(availableWidth: CGFloat, isMac: Bool, hasRegionButton: Bool) -> CGFloat {
        let layout = controls(availableWidth: availableWidth, isMac: isMac)
        let outerPad: CGFloat = isMac ? 24 : 32
        let circle: CGFloat = isMac ? 36 : 44
        let outerButtons: CGFloat = hasRegionButton ? 3 : 2
        let outerGaps: CGFloat = outerButtons * 8
        let capsuleWidth = availableWidth - outerPad - outerButtons * circle - outerGaps
        let mini: CGFloat = isMac ? 26 : 32
        let miniCount: CGFloat = 1 + (layout.reloadInMenu ? 0 : 1) + (layout.historyInMenu ? 0 : 2)
        let capsuleOverhead: CGFloat = 12 + miniCount * mini + 4
        return capsuleWidth - capsuleOverhead
    }
}

/// Resolves which conversation composer owns a preview annotation without leaking across sessions.
public enum PreviewTargetRoute: Equatable, Sendable {
    case main
    case member(String)

    /// Determines the destination conversation for a preview action.
    /// - In split view (`split == true`), the visible side-by-side conversation is always the main chat.
    /// - In the iPhone/compact drawer (`split == false`), walks only the live drawer stack beneath the
    ///   active preview (`phoneDrawer.pages.dropLast()`) to find the nearest enclosing `.member(id)`
    ///   (handling multi-level stacks like member -> web -> web/file without ever inheriting a stale
    ///   `agentPane` left behind after a split-to-compact resize).
    public static func resolve(
        split: Bool,
        drawerMemberIDsBelowTop: [String]
    ) -> PreviewTargetRoute {
        if split { return .main }
        if let nearest = drawerMemberIDsBelowTop.last, !nearest.isEmpty {
            return .member(nearest)
        }
        return .main
    }
}

/// Sanitizes image/file URLs and draft names into safe drag-and-drop filenames.
public enum PreviewFilename {
    public static func suggested(from rawURL: String, draftName: String? = nil) -> String {
        let trimmed = rawURL.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty || trimmed.hasPrefix("data:") {
            if let draft = draftName?.trimmingCharacters(in: .whitespacesAndNewlines), !draft.isEmpty {
                return sanitize(draft)
            }
            return "Image"
        }
        if trimmed.hasPrefix("swarm://draft/") {
            return sanitize(draftName ?? "")
        }
        if trimmed.hasPrefix("swarm://media/") {
            if let draft = draftName?.trimmingCharacters(in: .whitespacesAndNewlines),
               !draft.isEmpty,
               !(draft as NSString).pathExtension.isEmpty {
                return sanitize(draft)
            }
            if let components = URLComponents(string: trimmed),
               let src = components.queryItems?.first(where: { $0.name == "src" })?.value,
               !src.isEmpty {
                let fromSrc = suggested(from: src, draftName: nil)
                if !(fromSrc as NSString).pathExtension.isEmpty {
                    return fromSrc
                }
            }
            if let draft = draftName?.trimmingCharacters(in: .whitespacesAndNewlines), !draft.isEmpty {
                return sanitize(draft)
            }
        }
        var pathPart: String
        if let components = URLComponents(string: trimmed), components.scheme != nil {
            pathPart = components.percentEncodedPath
        } else {
            var base = trimmed
            if let hash = base.firstIndex(of: "#") { base = String(base[..<hash]) }
            if let query = base.firstIndex(of: "?") { base = String(base[..<query]) }
            pathPart = base
        }
        while pathPart.hasSuffix("/") { pathPart.removeLast() }
        guard !pathPart.isEmpty else { return "Image" }
        let rawSegment = pathPart.split(separator: "/").last.map(String.init) ?? pathPart
        let decoded = rawSegment.removingPercentEncoding ?? rawSegment
        return sanitize(decoded)
    }

    public static func sanitize(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed != ".", trimmed != ".." else { return "Image" }
        var out = ""
        out.reserveCapacity(trimmed.count)
        for scalar in trimmed.unicodeScalars {
            if CharacterSet.controlCharacters.contains(scalar) || scalar == "\u{007F}" {
                continue
            }
            if scalar == "/" || scalar == "\\" || scalar == ":" {
                out.append("-")
            } else {
                out.unicodeScalars.append(scalar)
            }
        }
        let cleaned = out.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleaned.isEmpty, cleaned != ".", cleaned != ".." else { return "Image" }
        guard cleaned.unicodeScalars.contains(where: { CharacterSet.alphanumerics.contains($0) }) else {
            return "Image"
        }
        return cleaned
    }
}

// MARK: - Inline Reply Capsule Placement (Claude Duet style)

/// Placement geometry for the floating native Liquid Glass `Reply` capsule anchored directly above
/// a text or region selection across Chat, FileViewer, Artifact, Web, PDF, and Image surfaces.
public struct InlineReplyPlacement: Equatable, Sendable {
    public let origin: CGPoint
    public let size: CGSize
    public let placedAbove: Bool

    public init(origin: CGPoint, size: CGSize, placedAbove: Bool) {
        self.origin = origin
        self.size = size
        self.placedAbove = placedAbove
    }
}

public enum InlineReplyLayout {
    public static let edgePadding: CGFloat = 12
    public static let defaultWidth: CGFloat = 300
    public static let minWidth: CGFloat = 180
    public static let macHeight: CGFloat = 36
    public static let touchHeight: CGFloat = 40
    /// Upper vertical bound for auto-growing iOS/iPadOS inline Reply notes before internal scrolling.
    public static let iosMaxHeight: CGFloat = 116
    /// Grace window after focus transfer during which a passive empty-selection bridge update
    /// (`reason == nil`) from `WKWebView.resignFirstResponder()` is ignored.
    public static let focusTransferGrace: TimeInterval = 0.45
    public static let macGap: CGFloat = 8
    public static let touchGap: CGFloat = 10

    /// Decides whether a `visible: false` bridge hide should be ignored while the native Reply
    /// capsule is mounted. Explicit outside clicks/taps (`reason == "outside"`) always dismiss.
    public static func shouldIgnoreDismiss(
        scrolling: Bool,
        reason: String?,
        hasUserInput: Bool,
        isVoiceActive: Bool,
        isInputFocused: Bool,
        elapsedSinceFocusTransfer: TimeInterval?
    ) -> Bool {
        if reason == "outside" { return false }
        if reason == "blur" { return true }
        if scrolling { return hasUserInput || isVoiceActive || isInputFocused }
        if reason == nil, let elapsed = elapsedSinceFocusTransfer,
           elapsed >= 0, elapsed < focusTransferGrace {
            return true
        }
        return false
    }

    /// Corner radius matching a true `Capsule()` at single-line height and staying smooth when a
    /// multiline iOS/iPadOS Reply box grows vertically up to `iosMaxHeight`.
    public static func cornerRadius(isTouch: Bool) -> CGFloat {
        (isTouch ? touchHeight : macHeight) / 2
    }

    /// Computes the maximum vertical height an iOS/iPadOS inline Reply box may expand to within
    /// the visible space between `topLimit` and `bottomLimit` (already cleared of soft keyboard).
    public static func resolvedMaxHeight(
        containerHeight: CGFloat,
        topLimit: CGFloat = 8,
        bottomLimit: CGFloat? = nil,
        isTouch: Bool = false
    ) -> CGFloat {
        let baseH = isTouch ? touchHeight : macHeight
        let effectiveBottom = min(
            containerHeight - edgePadding,
            bottomLimit ?? (containerHeight - edgePadding)
        )
        let available = max(baseH, effectiveBottom - topLimit)
        return min(iosMaxHeight, available).rounded(.down)
    }

    /// Clamps a measured multiline content height to `[baseHeight, resolvedMaxHeight]`.
    public static func resolvedHeight(
        measuredHeight: CGFloat?,
        containerHeight: CGFloat,
        topLimit: CGFloat = 8,
        bottomLimit: CGFloat? = nil,
        isTouch: Bool = false
    ) -> CGFloat {
        let baseH = isTouch ? touchHeight : macHeight
        guard let measuredHeight, measuredHeight.isFinite else { return baseH }
        let maxH = resolvedMaxHeight(
            containerHeight: containerHeight,
            topLimit: topLimit,
            bottomLimit: bottomLimit,
            isTouch: isTouch
        )
        let clamped = min(max(measuredHeight, baseH), maxH)
        return (clamped * 2).rounded() / 2
    }

    /// Anchors the `Reply` capsule at the top-left edge directly above the first visible line of the
    /// selection, clamping within `[edgePadding, containerWidth - edgePadding]` and falling back
    /// below the selection only when placing above would collide with `topLimit`.
    public static func place(
        containerSize: CGSize,
        selectionRect: CGRect?,
        topLimit: CGFloat = 8,
        bottomLimit: CGFloat? = nil,
        isTouch: Bool = false,
        height: CGFloat? = nil
    ) -> InlineReplyPlacement {
        let curH = height == nil
            ? (isTouch ? touchHeight : macHeight)
            : resolvedHeight(
                measuredHeight: height,
                containerHeight: containerSize.height,
                topLimit: topLimit,
                bottomLimit: bottomLimit,
                isTouch: isTouch
            )
        let maxFitWidth = max(0, containerSize.width - edgePadding * 2)
        let curW = maxFitWidth < minWidth
            ? maxFitWidth
            : min(defaultWidth, max(minWidth, maxFitWidth))
        let gap = isTouch ? touchGap : macGap
        let effectiveBottom = min(
            containerSize.height - edgePadding,
            bottomLimit ?? (containerSize.height - edgePadding)
        )
        let safeBottom = max(topLimit + curH, effectiveBottom)

        guard let rect = selectionRect, rect.width > 0 || rect.height > 0 else {
            let x = max(edgePadding, (containerSize.width - curW) / 2)
            let y = max(topLimit, safeBottom - curH - 8)
            return InlineReplyPlacement(
                origin: CGPoint(x: x.rounded(), y: y.rounded()),
                size: CGSize(width: curW.rounded(), height: curH),
                placedAbove: true
            )
        }

        let aboveY = rect.minY - curH - gap
        let belowY = rect.maxY + gap
        let rawY: CGFloat
        let placedAbove: Bool
        if aboveY >= topLimit {
            rawY = aboveY
            placedAbove = true
        } else if belowY + curH <= safeBottom {
            rawY = belowY
            placedAbove = false
        } else {
            rawY = aboveY
            placedAbove = true
        }
        let y = clamp(rawY, lo: topLimit, hi: max(topLimit, safeBottom - curH))
        let x = clamp(rect.minX, lo: edgePadding, hi: max(edgePadding, containerSize.width - edgePadding - curW))
        return InlineReplyPlacement(
            origin: CGPoint(x: x.rounded(), y: y.rounded()),
            size: CGSize(width: curW.rounded(), height: curH),
            placedAbove: placedAbove
        )
    }

    private static func clamp(_ v: CGFloat, lo: CGFloat, hi: CGFloat) -> CGFloat {
        min(max(v, lo), max(lo, hi))
    }
}
