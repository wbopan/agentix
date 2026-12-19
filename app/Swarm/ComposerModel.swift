import AgentixCore
import SwiftUI

// MARK: - Native composer (DESIGN.md "Composer")
//
// The composer is a native view laid over the page's web view, not part of the page (UIKit on iOS,
// `Platform/Mac/MacComposer.swift` on the Mac). On iOS it moves with the system keyboard in the
// keyboard's own animation (`HostContainerView`), so it never waits for WebKit to lay the page out
// again: the page only learns how much of its foot the composer covers (`--dock-height`) and keeps
// its transcript clear of it.

/// What the app tells the composer about the screen it sits on.
struct ComposerConfig: Equatable {
    enum Screen: Equatable { case none, chat, home }
    var screen: Screen = .none
    var sessionId: String?
    var readOnly = false
    var readOnlyText = ""
    var working = false
    /// Home only: New Chat is being created.
    var sending = false
    var chip: ModelChip?
    var hasModels = false
    /// Home only: why creating the chat failed.
    var error: String?
}

/// The page's own view of the chat that the composer shows (`composerState` from app.js).
struct ComposerPageState: Equatable {
    var canContinue = false
    var stopping = false
    /// The progress button: nil hides it.
    var progress: Progress?
    /// Earlier prompts, newest first (↑ in an empty composer).
    var history: [String] = []
    /// New Chat lists active chats under its title: on the iPhone the field leaves the first one room.
    var homeActive = false
    /// The agent's badge above the composer while the reader is away from the end of the chat: nil hides it, otherwise
    /// what waits at the end ("working", "unread", "waiting" or "").
    var below: String?

    struct Progress: Equatable {
        var count: String
        var expanded: Bool
        var wide: Bool
    }
}

/// What the composer asks the app to do.
enum ComposerEvent {
    case send(text: String, mode: String, attachments: [IncomingAttachment])
    case createSession(text: String, attachments: [IncomingAttachment])
    case stop
    case continueTurn
    case toggleProgress
    /// The agent's badge above the composer: back to the end of the chat.
    case scrollToBottom
    case draftChanged(String)
    case pickPhotos
    case pickFiles
    /// The panel's frame in the composer's coordinates.
    case modelPicker(CGRect)
    case previewImages(urls: [String], index: Int)
    case voiceStart
    case voiceEnd(mode: String)
    case voiceCancel
    case voiceDraft(id: String, op: String)
    case voiceDelivered(String)
    case mentioned(name: String, session: String?)
    /// The composer's height or its place changed: the container lays it out again.
    case layout(animated: Bool = false)
    case interaction
}

/// Sizes of the two-row panel (DESIGN.md "Composer", `--composer-*` on the page).
@MainActor
enum ComposerMetrics {
#if os(macOS)
    static let toolbar: CGFloat = 36
    static let field: CGFloat = 36
    static let pad: CGFloat = 6
    static let button: CGFloat = 28
    static let hit = CGSize(width: 42, height: 32)
    static let progress = CGSize(width: 56, height: 28)
    static let baseFont: CGFloat = 15
    static let lineFactor: CGFloat = 1.55
    static let uiFont: CGFloat = 13.5
    static let subFont: CGFloat = 12
    static let plusSymbol: CGFloat = 15
    static let side: CGFloat = 32
    static let readWidth: CGFloat = 756
    static let brand: CGFloat = 15
    static let quoteInset: CGFloat = 4
    static let quoteHeight: CGFloat = 32
    static let quoteIcon: CGFloat = 12
    static let quoteDismiss: CGFloat = 11
#else
    static let toolbar: CGFloat = 44
    static let field: CGFloat = 48
    static let pad: CGFloat = 8
    static let button: CGFloat = 38
    static let hit = CGSize(width: 54, height: 44)
    static let progress = CGSize(width: 68, height: 38)
    static let baseFont: CGFloat = 17
    static let lineFactor: CGFloat = 1.5
    static let uiFont: CGFloat = 15
    static let subFont: CGFloat = 13
    static let plusSymbol: CGFloat = 20
    static let side: CGFloat = 16
    static let readWidth: CGFloat = 640
    static let brand: CGFloat = 17
    static let quoteInset: CGFloat = 5
    static let quoteHeight: CGFloat = 36
    static let quoteIcon: CGFloat = 13
    static let quoteDismiss: CGFloat = 12
#endif
    /// Between the field and the toolbar.
    static let rowGap: CGFloat = 4
    /// Between the embedded quote pill and the typing area inside `field`.
    static let quoteGap: CGFloat = 2
    /// The panel's corners, concentric with the field's.
    static var radius: CGFloat { field / 2 + pad }
    /// The embedded quote pill's corners, concentric with `field` (`radius - pad`).
    static var quoteRadius: CGFloat { (radius - pad) - quoteInset }
    static let maxLines = 8
    /// Above the docked keyboard and at each side of the panel while it is up (iPhone).
    static let keyboardGap: CGFloat = 10
    /// Between rows stacked above the panel (an error, kept recordings).
    static let stackGap: CGFloat = 10

    static var isPhone: Bool { Idiom.isPhone }

    /// iPhone at rest: the panel's corners concentric with the screen's (`--rest-inset`).
    static var restInset: CGFloat {
        let screen = Corner.screen > 0 ? Corner.screen : 55
        return min(26, max(side, screen - radius))
    }

    static var textScale: CGFloat {
        let s = UserDefaults.standard.double(forKey: "textScale")
        return s > 0 ? CGFloat(s) : 1
    }
    static var bodyFont: PlatformFont { .systemFont(ofSize: (baseFont * textScale).rounded(.toNearestOrEven)) }
    static var lineHeight: CGFloat { (baseFont * textScale * lineFactor).rounded() }
}

/// The composer's grays on the glass: a neutral light gray, no system blue cast (`tertiarySystemFill` made the white composer look dirty).
/// The field stays a step lighter than the round controls and the progress capsule.
@MainActor
enum ComposerFill {
    static let field = PlatformColor.dynamic(light: PlatformColor.black.withAlphaComponent(0.035), dark: PlatformColor.white.withAlphaComponent(0.07))
    static let control = PlatformColor.dynamic(light: PlatformColor.black.withAlphaComponent(0.05), dark: PlatformColor.white.withAlphaComponent(0.1))
    static let quote = PlatformColor.dynamic(light: .white, dark: PlatformColor.white.withAlphaComponent(0.095))
    static let quoteBorder = PlatformColor.dynamic(light: PlatformColor.black.withAlphaComponent(0.08), dark: PlatformColor.white.withAlphaComponent(0.07))
    static let quoteInk = PlatformColor.dynamic(light: PlatformColor.black.withAlphaComponent(0.80), dark: PlatformColor.white.withAlphaComponent(0.84))
}
