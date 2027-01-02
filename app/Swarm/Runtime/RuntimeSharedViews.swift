import SwiftUI

/// Shared visual building blocks for the native Runtime control panel (Usage, Automations, Plugins, Processes).
/// Strictly uses `Theme.swift` tokens (`Corner.*`, `Color.*`, `Motion.*`) and system controls.

struct RuntimeGroupCard<Extra: View, Content: View>: View {
    let title: String
    var foot: String? = nil
    @ViewBuilder var extra: () -> Extra
    @ViewBuilder var content: () -> Content

    init(
        title: String,
        foot: String? = nil,
        @ViewBuilder extra: @escaping () -> Extra = { EmptyView() },
        @ViewBuilder content: @escaping () -> Content
    ) {
        self.title = title
        self.foot = foot
        self.extra = extra
        self.content = content
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .firstTextBaseline) {
                Text(title.localized)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(Color.ink2)
                Spacer(minLength: 8)
                extra()
            }
            .padding(.horizontal, 4)

            VStack(spacing: 0) {
                content()
            }
            .background(Color.paper, in: .rect(cornerRadius: Corner.tile))
            .overlay(
                RoundedRectangle(cornerRadius: Corner.tile, style: .continuous)
                    .strokeBorder(Color.cardHairline, lineWidth: 1)
            )

            if let foot, !foot.isEmpty {
                Text(foot)
                    .font(.caption)
                    .foregroundStyle(Color(.tertiaryLabel))
                    .padding(.horizontal, 4)
            }
        }
    }
}

struct RuntimeProgressBar: View {
    let fraction: Double
    var tint: Color = .accentColor
    var height: CGFloat = 5

    var body: some View {
        GeometryReader { geo in
            let clamped = max(0, min(1, fraction))
            ZStack(alignment: .leading) {
                Capsule()
                    .fill(Color(.tertiarySystemFill))
                Capsule()
                    .fill(tint)
                    .frame(width: geo.size.width * clamped)
            }
        }
        .frame(height: height)
    }
}

struct RuntimeMetricTile: View {
    let name: String
    var trailingLabel: String? = nil
    let primary: String
    let secondary: String
    var fraction: Double? = nil
    var tint: Color = .accentColor
    var subtitle: String? = nil
    var footnote: String? = nil
    var stale: Bool = false

    @ViewBuilder
    private var value: some View {
        if !primary.isEmpty {
            Text(primary)
                .font(.title2.weight(.semibold).monospacedDigit())
                .foregroundStyle(.primary)
        }
        if !secondary.isEmpty {
            Text(secondary).font(.caption).foregroundStyle(Color.ink2)
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Text(name.localized)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(.primary)
                    .lineLimit(1)
                Spacer(minLength: 4)
                if let trailingLabel, !trailingLabel.isEmpty {
                    Text(trailingLabel)
                        .font(.caption)
                        .foregroundStyle(Color.ink2)
                        .lineLimit(1)
                }
            }

            ViewThatFits(in: .horizontal) {
                HStack(alignment: .firstTextBaseline, spacing: 3) { value }
                VStack(alignment: .leading, spacing: 2) { value }
            }

            if let fraction {
                RuntimeProgressBar(fraction: fraction, tint: tint)
                    .padding(.vertical, 2)
            }

            if let subtitle, !subtitle.isEmpty {
                Text(subtitle.localized)
                    .font(.caption)
                    .foregroundStyle(Color.ink2)
                    .lineLimit(1)
            }

            if let footnote, !footnote.isEmpty {
                Text(footnote)
                    .font(.caption)
                    .foregroundStyle(Color(.tertiaryLabel))
                    .lineLimit(2)
            }
        }
        .padding(14)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(Color.paper, in: .rect(cornerRadius: Corner.tile))
        .overlay(
            RoundedRectangle(cornerRadius: Corner.tile, style: .continuous)
                .strokeBorder(Color.cardHairline, lineWidth: 1)
        )
        .opacity(stale ? 0.65 : 1)
    }
}

struct RuntimeSplitSegment: Identifiable {
    var id: String
    var value: Double
    var color: Color
    var label: String
}

struct RuntimeStackedSplitBar: View {
    let parts: [RuntimeSplitSegment]

    var body: some View {
        let total = parts.reduce(0) { $0 + max(0, $1.value) }
        VStack(alignment: .leading, spacing: 10) {
            GeometryReader { geo in
                let width = max(0, geo.size.width - CGFloat(max(0, parts.count - 1) * 2))
                HStack(spacing: 2) {
                    ForEach(parts) { part in
                        let ratio = total > 0 ? max(0, part.value) / total : 0
                        RoundedRectangle(cornerRadius: 3, style: .continuous)
                            .fill(part.color)
                            .frame(width: width * ratio)
                    }
                }
            }
            .frame(height: 8)
            .clipShape(Capsule())

            FlowLegend(parts: parts)
        }
        .padding(14)
        .background(Color.paper, in: .rect(cornerRadius: Corner.tile))
        .overlay(
            RoundedRectangle(cornerRadius: Corner.tile, style: .continuous)
                .strokeBorder(Color.cardHairline, lineWidth: 1)
        )
    }
}

private struct FlowLegend: View {
    let parts: [RuntimeSplitSegment]

    var body: some View {
        let columns = [GridItem(.adaptive(minimum: 120), spacing: 10, alignment: .leading)]
        LazyVGrid(columns: columns, alignment: .leading, spacing: 6) {
            ForEach(parts) { part in
                HStack(spacing: 6) {
                    Circle()
                        .fill(part.color)
                        .frame(width: 8, height: 8)
                    Text(part.label)
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(Color.ink2)
                        .lineLimit(1)
                }
            }
        }
    }
}

struct RuntimeSquareIcon: View {
    let symbol: String
    let tint: Color
    let size: CGFloat

    var body: some View {
        ZStack {
            RoundedRectangle(cornerRadius: Corner.icon(size), style: .continuous)
                .fill(tint)
            Image(systemName: symbol)
                .font(.system(size: size * 0.56, weight: .semibold))
                .foregroundStyle(.white)
        }
        .frame(width: size, height: size)
    }
}

struct RuntimePluginIconView: View {
    @Environment(AppModel.self) private var model
    let store: RuntimeStore
    let name: String
    let iconKey: String
    let hasRemoteIcon: Bool
    let size: CGFloat

    var body: some View {
        Group {
            if let img = store.pluginIcons[name] {
                Image(platformImage: img)
                    .resizable()
                    .scaledToFill()
                    .frame(width: size, height: size)
                    .clipShape(.rect(cornerRadius: Corner.icon(size)))
            } else {
                RuntimeSquareIcon(symbol: "puzzlepiece.extension.fill", tint: Color(.secondaryLabel), size: size)
            }
        }
        .task(id: "\(name)#\(hasRemoteIcon)") {
            store.loadPluginIcon(name: name, iconKey: iconKey, hasRemoteIcon: hasRemoteIcon, api: model.api)
        }
    }
}

struct RuntimeLoadingState: View {
    var body: some View {
        HStack {
            Spacer()
            NativeSpinner(size: 18)
            Spacer()
        }
        .padding(.vertical, 48)
    }
}

struct RuntimeEmptyState: View {
    let title: String
    var subtitle: String? = nil

    var body: some View {
        VStack(spacing: 6) {
            Text(title.localized)
                .font(.headline)
                .foregroundStyle(.primary)
            if let subtitle, !subtitle.isEmpty {
                Text(subtitle.localized)
                    .font(.subheadline)
                    .foregroundStyle(Color.ink2)
                    .multilineTextAlignment(.center)
            }
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 48)
        .padding(.horizontal, 24)
    }
}

struct RuntimeHairline: View {
    var leadingInset: CGFloat = 14

    var body: some View {
        Rectangle()
            .fill(Color.cardHairline)
            .frame(height: 1)
            .padding(.leading, leadingInset)
    }
}

struct RuntimeRefreshNotice: View {
    let date: Date?
    let error: String?
    let refresh: @MainActor () async -> Void
    @State private var refreshing = false

    var body: some View {
        if let error {
            HStack {
                let message = date.map { "\(error). Showing data from \($0.formatted(date: .abbreviated, time: .shortened))" } ?? error
                Text(message)
                    .foregroundStyle(date == nil ? Color.red : Color.ink2)
                Spacer(minLength: 4)
                Button("Retry") {
                    refreshing = true
                    Task {
                        await refresh()
                        refreshing = false
                    }
                }
                .disabled(refreshing)
            }
            .font(.caption)
        }
    }
}
