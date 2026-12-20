#if os(macOS)
import AgentixCore
import AppKit
import SwiftUI
import UniformTypeIdentifiers

// MARK: - Observable State

enum MacComposerSpecialKey { case up, down, tab, escape }

struct MacComposerAttachment: Identifiable {
    let id: String
    let attachment: Attachment
    let thumb: NSImage?
}

struct MacVoiceDraft: Identifiable, Equatable {
    let id: String
    let seconds: Int
    let state: String
}

struct MacCompletionItem: Identifiable {
    enum Kind {
        case command(String)
        case agent(name: String, session: String?, look: Look)
    }
    let id = UUID()
    var kind: Kind
    var label: String
    var detail: String
}

struct MacCompletion {
    enum Kind { case slash, mention }
    var kind: Kind
    var range: NSRange
    var query: String
    var items: [MacCompletionItem] = []
    var index = 0
    var key: String { "\(kind):\(range.location)" }
}

@MainActor @Observable
final class MacComposerState {
    enum VoicePhase: Equatable { case idle, recording, finalizing }
    enum ActionKind: Equatable { case sending, send, stop, stopping, continueTurn, voice }

    var config = ComposerConfig()
    var page = ComposerPageState()
    var agentLook: Look?
    var text = ""
    var pendingQuote: String?
    var attachments: [MacComposerAttachment] = []
    var errorText: String?
    var voiceDrafts: [MacVoiceDraft] = []
    var completion: MacCompletion?
    var measuredFieldHeight: CGFloat = ComposerMetrics.field
    var textScale: CGFloat = ComposerMetrics.textScale
    var isDropTargeted = false

    // Voice state
    var voicePhase: VoicePhase = .idle
    var voiceFinishMode = "send"
    var voicePreviewText = ""
    var waveLevels = [CGFloat](repeating: 0.08, count: 24)
    @ObservationIgnored var voiceEditAfter = false
    @ObservationIgnored var voicePreDraft = ""
    @ObservationIgnored var voicePreBefore = ""
    @ObservationIgnored var voicePreAfter = ""
    @ObservationIgnored var voiceText = ""
    @ObservationIgnored var voiceUtterances: [(text: String, definite: Bool)] = []
    @ObservationIgnored weak var textView: MacComposerTextView?

    // Callbacks wired by ComposerView
    @ObservationIgnored var onTextEdited: ((String, (location: Int, text: String, composing: Bool)?) -> Void)?
    @ObservationIgnored var onSelectionChanged: (() -> Void)?
    @ObservationIgnored var onFieldHeightChanged: (() -> Void)?
    @ObservationIgnored var onInteraction: (() -> Void)?
    @ObservationIgnored var onReturn: ((ReturnIntent) -> Bool)?
    @ObservationIgnored var onSpecialKey: ((MacComposerSpecialKey) -> Bool)?
    @ObservationIgnored var onPasteImages: (() -> Bool)?
    @ObservationIgnored var onDismissQuote: (() -> Void)?
    @ObservationIgnored var onRemoveAttachment: ((String) -> Void)?
    @ObservationIgnored var onPreviewAttachment: ((String) -> Void)?
    @ObservationIgnored var onAction: (() -> Void)?
    @ObservationIgnored var onContinue: (() -> Void)?
    @ObservationIgnored var onProgress: (() -> Void)?
    @ObservationIgnored var onScrollToBottom: (() -> Void)?
    @ObservationIgnored var onModelPicker: (() -> Void)?
    @ObservationIgnored var onPickPhotos: (() -> Void)?
    @ObservationIgnored var onPickFiles: (() -> Void)?
    @ObservationIgnored var onStartVoice: (() -> Void)?
    @ObservationIgnored var onVoiceCancel: (() -> Void)?
    @ObservationIgnored var onVoiceStop: (() -> Void)?
    @ObservationIgnored var onVoiceSend: (() -> Void)?
    @ObservationIgnored var onVoiceDraftOp: ((String, String) -> Void)?
    @ObservationIgnored var onPickCompletion: ((Int) -> Void)?
    @ObservationIgnored var onHoverCompletion: ((Int) -> Void)?

    var activeError: String? {
        let e = errorText ?? (config.screen == .home ? config.error : nil)
        return (e?.isEmpty == false) ? e : nil
    }

    var canSendNow: Bool {
        !attachments.isEmpty || !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    var actionKind: ActionKind {
        if config.sending { return .sending }
        if canSendNow { return .send }
        if config.screen == .chat, config.working { return page.stopping ? .stopping : .stop }
        if config.screen == .chat, !config.readOnly, page.canContinue { return .continueTurn }
        return .voice
    }

    func resetWave() {
        waveLevels = [CGFloat](repeating: 0.06, count: 24)
    }

    func pushWaveLevel(_ level: CGFloat) {
        let bars = waveLevels.count
        let mid = bars / 2
        var next = waveLevels
        for i in 0..<(mid - 1) { next[i] = next[i + 1] }
        for i in stride(from: bars - 1, to: mid, by: -1) { next[i] = next[i - 1] }
        let live = max(0.06, min(1, level))
        next[mid - 1] = live
        next[mid] = live
        waveLevels = next
    }

    func refreshVoicePreview() {
        guard voicePhase != .idle else { voicePreviewText = ""; return }
        let hasVoice = !voiceText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        if !hasVoice {
            voicePreviewText = voicePreDraft
        } else {
            voicePreviewText = ComposerView.insertVoiceText(voicePreBefore, voicePreAfter, voiceText).text
        }
    }
}


#endif
