import AgentixCore
import SwiftUI
#if os(macOS)
import AppKit
#else
import UIKit
#endif

/// In-memory cache for Overview deliverable image thumbnails so scrolling never flickers or re-fetches.
@MainActor
enum OverviewThumbCache {
    private static let cache: NSCache<NSString, PlatformImage> = {
        let c = NSCache<NSString, PlatformImage>()
        c.countLimit = 80
        return c
    }()

    static func image(for key: String) -> PlatformImage? {
        cache.object(forKey: key as NSString)
    }

    static func store(_ image: PlatformImage, for key: String) {
        cache.setObject(image, forKey: key as NSString)
    }
}

/// Compact deliverable preview card used both inline under Coordinator tracks and in the 2-column
/// Deliverables grid (Proposal A · Duet Stream).
struct OverviewDeliverableCard: View {
    @Environment(AppModel.self) private var model
    let item: OverviewDeliverable
    var compact: Bool = false
    var showOwner: Bool = false
    let onOpen: () -> Void

    @State private var thumb: PlatformImage?
    @State private var loading = false
    @State private var hovering = false

    private var previewHeight: CGFloat { compact ? 74 : 92 }

    var body: some View {
        Button(action: onOpen) {
            VStack(alignment: .leading, spacing: 0) {
                previewSurface
                    .frame(height: previewHeight)
                    .frame(maxWidth: .infinity)
                    .clipped()

                HStack(spacing: 5) {
                    Image(systemName: item.symbolName)
                        .font(.system(size: ui(11), weight: .medium))
                        .foregroundStyle(Color.ink2)
                    VStack(alignment: .leading, spacing: 1) {
                        Text(item.name)
                            .font(.ui(size: compact ? 12 : 12.5, weight: .medium))
                            .foregroundStyle(.primary)
                            .lineLimit(1)
                            .truncationMode(.middle)
                        if showOwner, let subtitle = cardSubtitle {
                            Text(subtitle)
                                .font(.ui(size: 11))
                                .foregroundStyle(Color(.tertiaryLabel))
                                .lineLimit(1)
                        }
                    }
                    Spacer(minLength: 0)
                    if item.needsReview == true {
                        Circle()
                            .fill(Color.orange)
                            .frame(width: 6, height: 6)
                    }
                }
                .padding(.horizontal, 8)
                .padding(.vertical, compact ? 6 : 7)
                .background(Color.paper)
            }
            .clipShape(RoundedRectangle(cornerRadius: Corner.tile, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: Corner.tile, style: .continuous)
                    .strokeBorder(hovering ? Color.line : Color.cardHairline, lineWidth: 0.75)
            )
            .hitArea(.rect)
        }
        .buttonStyle(.plain)
        .onHover { hovering = $0 }
        .task(id: item.thumbnailAPIPath ?? "") {
            await loadThumbnailIfNeeded()
        }
    }

    private var cardSubtitle: String? {
        var parts: [String] = []
        if let owner = item.ownerLabel, !owner.isEmpty {
            parts.append(owner)
        }
        if let mtime = item.mtime, mtime > 0 {
            parts.append(ago(mtime))
        }
        return parts.isEmpty ? nil : parts.joined(separator: "  ")
    }

    @ViewBuilder
    private var previewSurface: some View {
        if item.isImage {
            ZStack {
                Color.bubble
                if let thumb {
                    Image(platformImage: thumb)
                        .resizable()
                        .scaledToFill()
                        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
                } else {
                    Image(systemName: "photo")
                        .font(.system(size: ui(18), weight: .light))
                        .foregroundStyle(Color(.tertiaryLabel))
                }
            }
        } else {
            VStack(alignment: .leading, spacing: 4) {
                Text(item.name)
                    .font(.ui(size: compact ? 11.5 : 12.5, weight: .semibold))
                    .foregroundStyle(.primary)
                    .lineLimit(2)
                if let summary = item.summary, !summary.isEmpty {
                    Text(plainPreview(summary, maxChars: 90))
                        .font(.ui(size: 11))
                        .foregroundStyle(Color.ink2)
                        .lineLimit(compact ? 2 : 3)
                } else if let badge = item.badge, !badge.isEmpty {
                    Text(badge)
                        .font(.ui(size: 11))
                        .foregroundStyle(Color(.tertiaryLabel))
                        .lineLimit(1)
                } else {
                    Text(kindCaption)
                        .font(.ui(size: 11))
                        .foregroundStyle(Color(.tertiaryLabel))
                        .lineLimit(1)
                }
                Spacer(minLength: 0)
            }
            .padding(9)
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            .background(Color.bubble)
        }
    }

    private var kindCaption: String {
        switch item.kind {
        case .html: "Interactive HTML"
        case .markdown: "Document"
        case .pdf: "PDF Document"
        case .code: "Source File"
        case .link: "Web Link"
        default: "File"
        }
    }

    private func loadThumbnailIfNeeded() async {
        guard item.isImage, let apiPath = item.thumbnailAPIPath else { return }
        if let cached = OverviewThumbCache.image(for: apiPath) {
            thumb = cached
            return
        }
        guard !loading else { return }
        loading = true
        defer { loading = false }
        guard let data = try? await model.api.data(apiPath, timeout: 20) else { return }
        let decoded = await Task.detached(priority: .utility) {
            PlatformImage.decoded(data)
        }.value
        if let decoded {
            OverviewThumbCache.store(decoded, for: apiPath)
            thumb = decoded
        }
    }
}
