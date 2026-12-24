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
    public static func formatText(
        selected rawSelected: String,
        source rawSource: String?,
        page: Int? = nil,
        before rawBefore: String? = nil,
        after rawAfter: String? = nil
    ) -> String? {
        guard let selected = ComposerQuote.normalize(rawSelected) else { return nil }
        var lines: [String] = [selected]

        if let origin = formatRegionSource(source: rawSource, page: page) {
            lines.append("— \(origin)")
        }

        if selected.count < contextThreshold {
            let before = compactSnippet(rawBefore, keepTail: true)
            let after = compactSnippet(rawAfter, keepTail: false)
            if !before.isEmpty || !after.isEmpty {
                let single = ComposerQuote.preview(selected)
                let left = before.isEmpty ? "" : "…\(before) "
                let right = after.isEmpty ? "" : " \(after)…"
                lines.append("Context: \(left)[\(single)]\(right)")
            }
        }

        return ComposerQuote.normalize(lines.joined(separator: "\n"))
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
}
