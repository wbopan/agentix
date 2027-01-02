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

struct MacCompletionItem {
    enum Kind {
        case command(String)
        case agent(name: String, session: String?, look: Look)
    }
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
    var loading = true
    var index = 0
    var key: String { "\(kind):\(range.location)" }
}

@MainActor @Observable
final class MacComposerState {
    enum VoicePhase: Equatable { case idle, recording, finalizing }
    enum ActionKind: Equatable { case send, stop, stopping, continueTurn, voice }

    struct PanelLayoutSignature: Equatable {
        var fieldHeight: CGFloat
        var annotationIDs: [String]
        var shelfHeight: CGFloat
        var attachmentIDs: [String]
        var hasError: Bool
        var voiceDraftIDs: [String]
        var readOnly: Bool
    }

    struct ToolbarSignature: Equatable {
        var actionKind: ActionKind
        var hasProgress: Bool
        var hasChip: Bool
    }

    var config = ComposerConfig()
    var page = ComposerPageState()
    var text = ""
    var hasMarkedText = false
    var annotations: [DraftAnnotation] = []
    var annotationThumbs: [String: NSImage] = [:]
    var inspectedAnnotationID: String?
    var measuredShelfHeight: CGFloat = 0
    var attachments: [MacComposerAttachment] = []
    var errorText: String?
    var voiceDrafts: [MacVoiceDraft] = []
    var completion: MacCompletion?
    var presentedCompletion: MacCompletion?
    var completionVisible = false
    var completionShown = false
    var showDown = false
    var downShown = false
    var downBelow: String?
    var downUnreadBadge: String?
    var downUnreadCount = 0
    /// How far the button's box sits above the foot of its host, which spans the panel's column: it
    /// rides the panel's top edge on the panel's own spring.
    var downBottom: CGFloat = 0
    var animateTransitions = false
    var expandedDraft = false
    var measuredFieldHeight: CGFloat = ComposerMetrics.field
    var textScale: CGFloat = ComposerMetrics.textScale
    var isDropTargeted = false
    /// Quietly recedes the unfocused composer when main chat and a right-pane peer chat are both visible.
    var dimmed = false

    // Voice state
    var voicePhase: VoicePhase = .idle
    var voiceFinishMode = "send"
    var voicePreviewText = ""
    var waveLevels = [CGFloat](repeating: 0.08, count: 24)
    @ObservationIgnored var voicePreviewCaret: Int?
    @ObservationIgnored var fieldWidth: CGFloat = 0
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
    @ObservationIgnored var onAttachments: ((NSPasteboard) -> Bool)?
    @ObservationIgnored var onShelfHeightChanged: (() -> Void)?
    @ObservationIgnored var onRemoveAnnotation: ((String) -> Void)?
    @ObservationIgnored var onUpdateAnnotationNote: ((String, String) -> Void)?
    @ObservationIgnored var onPreviewAnnotationImage: ((String) -> Void)?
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
        let e = errorText
        return (e?.isEmpty == false) ? e : nil
    }

    var canSendNow: Bool {
        AnnotationCodec.canSend(text: text, attachmentCount: attachments.count, annotations: annotations)
    }

    var actionKind: ActionKind {
        if canSendNow { return .send }
        if config.screen == .chat, config.working { return page.stopping ? .stopping : .stop }
        if config.screen == .chat, !config.readOnly, page.canContinue { return .continueTurn }
        return .voice
    }

    var panelLayoutSignature: PanelLayoutSignature {
        PanelLayoutSignature(
            fieldHeight: measuredFieldHeight,
            annotationIDs: config.screen == .chat && !config.readOnly ? annotations.map(\.id) : [],
            shelfHeight: config.screen == .chat && !config.readOnly ? measuredShelfHeight.rounded() : 0,
            attachmentIDs: attachments.map(\.id),
            hasError: activeError != nil,
            voiceDraftIDs: voiceDrafts.map(\.id),
            readOnly: config.readOnly
        )
    }

    var toolbarSignature: ToolbarSignature {
        ToolbarSignature(
            actionKind: actionKind,
            hasProgress: page.progress != nil && config.screen == .chat && !config.readOnly,
            hasChip: config.chip != nil && !config.readOnly
        )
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

    var displayedText: String {
        voicePhase != .idle ? voicePreviewText : text
    }

    func refreshVoicePreview() {
        guard voicePhase != .idle else {
            voicePreviewText = ""
            voicePreviewCaret = nil
            return
        }
        let hasVoice = !voiceText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        if !hasVoice {
            voicePreviewText = voicePreDraft
            voicePreviewCaret = nil
        } else {
            let inserted = ComposerView.insertVoiceText(voicePreBefore, voicePreAfter, voiceText)
            voicePreviewText = inserted.text
            voicePreviewCaret = inserted.caret
        }
    }
}


#endif
