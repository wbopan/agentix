import SwiftUI

// MARK: - Unified Proposal A Floating Liquid Glass Modal Chrome (macOS 27 & iOS 27)

enum ModalMetrics {
#if os(macOS)
    static let buttonSize: CGFloat = 32
    static let iconSize: CGFloat = 12.5
    static let capsuleIconSize: CGFloat = 12
    static let capsuleFontSize: CGFloat = 12.5
    static let titleFontSize: CGFloat = 14.5
    static let headerTopPadding: CGFloat = 12
    static let headerBottomPadding: CGFloat = 8
    static let headerHorizontalPadding: CGFloat = 16
    static let headerHeight: CGFloat = 56
#else
    static let buttonSize: CGFloat = 36
    static let iconSize: CGFloat = 13.5
    static let capsuleIconSize: CGFloat = 13
    static let capsuleFontSize: CGFloat = 14
    static let titleFontSize: CGFloat = 16
    static let headerTopPadding: CGFloat = 16
    static let headerBottomPadding: CGFloat = 8
    static let headerHorizontalPadding: CGFloat = 14
    static let headerHeight: CGFloat = 60
#endif
    static let fadeTailHeight: CGFloat = 20
}

// MARK: - Liquid Glass Modal Controls

/// Circular Liquid Glass close button shared by every modal sheet on macOS and iOS.
struct ModalGlassCloseButton: View {
    var bindCancelShortcut: Bool = true
    let action: () -> Void

    var body: some View {
        if bindCancelShortcut {
            button.keyboardShortcut(.cancelAction)
        } else {
            button
        }
    }

    private var button: some View {
        Button(action: action) {
            Image(systemName: "xmark")
                .font(.system(size: ModalMetrics.iconSize, weight: .semibold))
                .foregroundStyle(Color.primary)
                .frame(width: ModalMetrics.buttonSize, height: ModalMetrics.buttonSize)
                .glassControl(.circle)
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Close")
    }
}

/// Circular Liquid Glass icon button (e.g. voice mic, overflow menu, copy, region select).
struct ModalGlassIconButton: View {
    let symbol: String
    let label: String
    var activeTint: Color? = nil
    var foreground: Color = .primary
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Image(systemName: symbol)
                .font(.system(size: ModalMetrics.iconSize, weight: .semibold))
                .foregroundStyle(activeTint != nil ? Color.white : foreground)
                .frame(width: ModalMetrics.buttonSize, height: ModalMetrics.buttonSize)
                .glassControl(.circle, tint: activeTint)
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label)
    }
}

/// Neutral Liquid Glass capsule button for secondary modal actions (Copy, Automatic, Triggers).
struct ModalGlassCapsuleButton: View {
    let title: String
    var symbol: String? = nil
    var isDisabled: Bool = false
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 5) {
                if let symbol {
                    Image(systemName: symbol)
                        .font(.system(size: ModalMetrics.capsuleIconSize, weight: .medium))
                }
                Text(title)
                    .font(.ui(size: ModalMetrics.capsuleFontSize, weight: .medium))
                    .monospacedDigit()
                    .lineLimit(1)
            }
            .foregroundStyle(Color.primary)
            .padding(.horizontal, 12)
            .frame(height: ModalMetrics.buttonSize)
            .glassControl(.capsule)
        }
        .buttonStyle(.plain)
        .disabled(isDisabled)
        .opacity(isDisabled ? 0.45 : 1)
    }
}

/// Prominent tinted System Blue Liquid Glass confirmation button (e.g. Send in Bug Report).
struct ModalGlassPrimaryButton: View {
    let title: String
    var shortcutHint: String? = nil
    var busy: Bool = false
    var isDisabled: Bool = false
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 4) {
                if busy {
                    NativeSpinner(size: 12)
                } else {
                    Text(title)
                        .font(.ui(size: ModalMetrics.capsuleFontSize, weight: .semibold))
                        .lineLimit(1)
                    if let shortcutHint {
                        Text(shortcutHint)
                            .font(.ui(size: 10.5, weight: .medium))
                            .opacity(0.82)
                    }
                }
            }
            .padding(.horizontal, 6)
            .frame(minHeight: ModalMetrics.buttonSize - 6)
        }
        .buttonStyle(.glassProminent)
        .buttonBorderShape(.capsule)
        .tint(.accentColor)
        .disabled(busy || isDisabled)
        .animatedSwap(busy, animation: Motion.quick)
    }
}

/// Grouped Liquid Glass capsule pairing 2+ secondary controls (e.g. Triggers | More in Agent Detail).
struct ModalGlassCluster<Content: View>: View {
    @ViewBuilder let content: Content

    var body: some View {
        HStack(spacing: 2) {
            content
        }
        .padding(.horizontal, 3)
        .frame(height: ModalMetrics.buttonSize)
        .glassControl(.capsule)
    }
}

/// Subtle hairline divider inside a `ModalGlassCluster`.
struct ModalGlassClusterDivider: View {
    var body: some View {
        Rectangle()
            .fill(Color.cardHairline)
            .frame(width: 1, height: 14)
    }
}

// MARK: - Floating Modal Headers & Top Scroll Fade

/// Soft top-edge fade behind floating modal chrome so scrolled content melts gently under the glass controls.
struct ModalTopFade: View {
    let color: Color

    var body: some View {
        VStack(spacing: 0) {
            color.opacity(0.94)
            LinearGradient(
                colors: [color.opacity(0.94), color.opacity(0)],
                startPoint: .top,
                endPoint: .bottom
            )
            .frame(height: ModalMetrics.fadeTailHeight)
        }
        .padding(.bottom, -ModalMetrics.fadeTailHeight)
        .allowsHitTesting(false)
    }
}

/// Form modal floating header: leading circular Liquid Glass close, centered title, trailing primary action.
struct ModalFormHeader<Trailing: View>: View {
    let title: String
    var fadeColor: Color = .paper
    let onClose: () -> Void
    @ViewBuilder let trailing: Trailing

    var body: some View {
        ZStack {
            Text(title)
                .font(.ui(size: ModalMetrics.titleFontSize, weight: .semibold))
                .foregroundStyle(Color.primary)
                .lineLimit(1)
                .padding(.horizontal, 92)

            HStack(spacing: 8) {
                ModalGlassCloseButton(action: onClose)
                Spacer(minLength: 8)
                trailing
            }
        }
        .padding(.horizontal, ModalMetrics.headerHorizontalPadding)
        .padding(.top, ModalMetrics.headerTopPadding)
        .padding(.bottom, ModalMetrics.headerBottomPadding)
        .frame(minHeight: ModalMetrics.headerHeight)
        .background(alignment: .top) {
            ModalTopFade(color: fadeColor)
        }
    }
}

/// Inspector modal floating header: leading identity/title, trailing Liquid Glass actions and close button.
struct ModalInspectorHeader<Leading: View, Trailing: View>: View {
    var fadeColor: Color = .paper
    var showTopFade: Bool = true
    @ViewBuilder let leading: Leading
    @ViewBuilder let trailing: Trailing

    var body: some View {
        HStack(spacing: 10) {
            leading
                .frame(minWidth: 0, maxWidth: .infinity, alignment: .leading)
            trailing
                .fixedSize(horizontal: true, vertical: false)
        }
        .padding(.horizontal, ModalMetrics.headerHorizontalPadding)
        .padding(.top, ModalMetrics.headerTopPadding)
        .padding(.bottom, ModalMetrics.headerBottomPadding)
        .frame(minHeight: ModalMetrics.headerHeight)
        .background(alignment: .top) {
            if showTopFade {
                ModalTopFade(color: fadeColor)
            }
        }
    }
}
