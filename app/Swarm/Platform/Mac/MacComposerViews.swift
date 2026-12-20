#if os(macOS)
import AgentixCore
import AppKit
import SwiftUI
import UniformTypeIdentifiers

// MARK: - SwiftUI Panel & Overlays

struct MacComposerPanelView: View {
    let state: MacComposerState
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        let m = ComposerMetrics.self
        VStack(spacing: m.stackGap) {
            if !state.voiceDrafts.isEmpty {
                VStack(spacing: 6) {
                    ForEach(state.voiceDrafts) { draft in
                        voiceDraftRow(draft)
                    }
                }
            }
            if let error = state.activeError {
                Text(error)
                    .font(.system(size: m.subFont))
                    .foregroundStyle(Color.red)
                    .padding(.horizontal, 12)
                    .frame(height: 26)
                    .background(Color.bubble, in: .capsule)
                    .overlay(Capsule().stroke(Color.line, lineWidth: 0.5))
            }
            if state.config.readOnly {
                Text(state.config.readOnlyText.isEmpty ? "Read only: from the Antigravity app" : state.config.readOnlyText)
                    .font(.system(size: m.uiFont))
                    .foregroundStyle(Color.ink2)
                    .frame(maxWidth: .infinity)
                    .frame(height: 46)
                    .glassPanel(.capsule)
            } else {
                mainPanel
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottom)
    }

    private var mainPanel: some View {
        let m = ComposerMetrics.self
        let panelShape = RoundedRectangle(cornerRadius: m.radius, style: .continuous)
        let fieldShape = RoundedRectangle(cornerRadius: m.radius - m.pad, style: .continuous)
        return VStack(spacing: 0) {
            if !state.attachments.isEmpty {
                attachmentStrip
                    .frame(height: 56 + 12)
            }
            VStack(spacing: m.quoteGap) {
                if let quote = state.pendingQuote, state.config.screen == .chat {
                    quotePill(quote)
                        .padding(.top, m.quoteInset)
                        .padding(.horizontal, m.quoteInset)
                }
                if state.voicePhase != .idle {
                    ScrollView {
                        Text(state.voicePreviewText)
                            .font(.system(size: (m.baseFont * state.textScale).rounded(.toNearestOrEven)))
                            .foregroundStyle(.primary)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(.horizontal, 16)
                            .padding(.vertical, max(6, (m.field - m.lineHeight) / 2))
                    }
                    .frame(height: max(m.field, min(140, state.measuredFieldHeight)))
                    .contentShape(.rect)
                    .onTapGesture { state.onVoiceStop?() }
                } else {
                    ZStack(alignment: .topLeading) {
                        MacComposerTextField(state: state)
                            .frame(height: max(m.field, state.measuredFieldHeight))
                        if state.text.isEmpty {
                            Text("Ask anything")
                                .font(.system(size: (m.baseFont * state.textScale).rounded(.toNearestOrEven)))
                                .foregroundStyle(Color(.tertiaryLabel))
                                .padding(.horizontal, 16)
                                .padding(.top, max(6, (m.field - m.lineHeight) / 2))
                                .allowsHitTesting(false)
                        }
                    }
                }
            }
            .background(Color(platform: ComposerFill.field), in: fieldShape)
            .clipShape(fieldShape)

            Spacer().frame(height: m.rowGap)

            if state.voicePhase != .idle {
                voiceBar.frame(height: m.toolbar)
            } else {
                toolbar.frame(height: m.toolbar)
            }
        }
        .padding(m.pad)
        .glassPanel(panelShape)
        .overlay {
            if state.isDropTargeted {
                panelShape.strokeBorder(Color.accentColor, lineWidth: 2)
                    .allowsHitTesting(false)
            }
        }
    }

    private func quotePill(_ raw: String) -> some View {
        let m = ComposerMetrics.self
        let shape = RoundedRectangle(cornerRadius: m.quoteRadius, style: .continuous)
        return HStack(spacing: 7) {
            Image(systemName: "arrowshape.turn.up.left")
                .font(.system(size: m.quoteIcon, weight: .semibold))
                .foregroundStyle(Color.ink2)
            Text(ComposerQuote.preview(raw)) // design-lint: allow (plain quote excerpt matching iOS ComposerQuotePill)
                .font(.system(size: m.subFont))
                .foregroundStyle(Color(platform: ComposerFill.quoteInk))
                .lineLimit(1)
                .truncationMode(.tail)
                .frame(maxWidth: .infinity, alignment: .leading)
            Button {
                state.onDismissQuote?()
            } label: {
                Image(systemName: "xmark")
                    .font(.system(size: m.quoteDismiss, weight: .semibold))
                    .foregroundStyle(Color.ink2)
                    .frame(width: 24, height: 24)
                    .hitArea(.circle)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Remove quote")
        }
        .padding(.leading, 10)
        .padding(.trailing, 4)
        .frame(height: m.quoteHeight)
        .background(Color(platform: ComposerFill.quote), in: shape)
        .overlay(shape.strokeBorder(Color(platform: ComposerFill.quoteBorder), lineWidth: 0.5))
        .shadow(color: colorScheme == .dark ? .clear : Color.black.opacity(0.045), radius: 2, y: 1)
    }

    private var attachmentStrip: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(state.attachments) { item in
                    ZStack(alignment: .topTrailing) {
                        if let thumb = item.thumb {
                            Button { state.onPreviewAttachment?(item.id) } label: {
                                Image(platformImage: thumb)
                                    .resizable()
                                    .scaledToFill()
                                    .frame(width: 56, height: 56)
                                    .clipShape(.rect(cornerRadius: Corner.block))
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel(item.attachment.name)
                        } else {
                            HStack(spacing: 6) {
                                Image(systemName: "paperclip")
                                    .font(.system(size: 13))
                                    .foregroundStyle(Color.ink2)
                                Text(item.attachment.name)
                                    .font(.system(size: ComposerMetrics.subFont))
                                    .lineLimit(1)
                                    .truncationMode(.middle)
                                    .frame(maxWidth: 120)
                            }
                            .padding(.horizontal, 10)
                            .frame(height: 40)
                            .background(Color.bubble, in: .rect(cornerRadius: Corner.block))
                        }
                        Button { state.onRemoveAttachment?(item.id) } label: {
                            Image(systemName: "xmark.circle.fill")
                                .font(.system(size: 15))
                                .foregroundStyle(Color.ink2)
                                .background(Color.paper, in: .circle)
                        }
                        .buttonStyle(.plain)
                        .offset(x: 4, y: -4)
                        .accessibilityLabel("Remove \(item.attachment.name)")
                    }
                    .padding(.top, 6)
                }
            }
            .padding(.horizontal, 8)
        }
    }

    private var toolbar: some View {
        let m = ComposerMetrics.self
        return HStack(spacing: 6) {
            Menu {
                Button { state.onPickPhotos?() } label: { Label("Photos", systemImage: "photo") }
                Button { state.onPickFiles?() } label: { Label("Files", systemImage: "paperclip") }
                if state.actionKind != .voice, !state.config.sending {
                    Button { state.onStartVoice?() } label: { Label("Voice input", systemImage: "waveform") }
                }
                if state.config.hasModels, let chip = state.config.chip {
                    Divider()
                    let label = chip.effort.isEmpty ? chip.title : "\(chip.title) \(chip.effort)"
                    Button { state.onModelPicker?() } label: { Label("Model: \(label)", systemImage: chip.symbol) }
                }
            } label: {
                Image(systemName: "plus")
                    .font(.system(size: m.plusSymbol, weight: .regular))
                    .foregroundStyle(.primary)
                    .frame(width: m.button, height: m.button)
                    .hitArea(.circle)
            }
            .modifier(QuietMenu())
            .accessibilityLabel("Add photos or files")

            if let chip = state.config.chip, !state.config.readOnly {
                Button { state.onModelPicker?() } label: {
                    HStack(spacing: 4) {
                        let name = chip.symbol == "asterisk" ? "brand-claude"
                            : chip.symbol == "terminal" ? "brand-openai" : "brand-antigravity"
                        Image(name)
                            .renderingMode(.template)
                            .resizable()
                            .scaledToFit()
                            .frame(width: m.brand, height: m.brand)
                            .foregroundStyle(.primary)
                        Text(shortModelTitle(chip.title))
                            .font(.system(size: m.uiFont, weight: .medium))
                            .foregroundStyle(.primary)
                            .lineLimit(1)
                        if !chip.effort.isEmpty {
                            Text(chip.effort)
                                .font(.system(size: m.uiFont))
                                .foregroundStyle(Color.ink2)
                                .lineLimit(1)
                        }
                        if chip.warn {
                            Circle().fill(Color.orange).frame(width: 7, height: 7)
                        }
                    }
                    .padding(.horizontal, 6)
                    .frame(height: m.button)
                    .hitArea(.capsule)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Model and effort")
            }

            Spacer(minLength: 4)

            if let progress = state.page.progress, state.config.screen == .chat, !state.config.readOnly {
                Button { state.onProgress?() } label: {
                    HStack(spacing: 4) {
                        if !progress.wide {
                            Image(systemName: "checklist")
                                .font(.system(size: 13.5))
                        }
                        if !progress.count.isEmpty {
                            Text(progress.count)
                                .font(.system(size: m.uiFont, weight: .medium).monospacedDigit())
                        }
                    }
                    .foregroundStyle(progress.expanded ? Color.accentColor : Color.primary)
                    .frame(width: m.progress.width, height: m.progress.height)
                    .background(Color(platform: ComposerFill.control), in: .capsule)
                }
                .buttonStyle(.plain)
            }

            if state.actionKind == .continueTurn {
                Button { state.onContinue?() } label: {
                    HStack(spacing: 4) {
                        Image(systemName: "play.fill").font(.system(size: 10, weight: .semibold))
                        Text(AppModel.configuredLang == "zh" ? "继续" : "Continue")
                            .font(.system(size: 13, weight: .medium))
                    }
                    .foregroundStyle(.white)
                    .padding(.horizontal, 11)
                    .frame(height: m.button)
                    .background(Color.accentColor, in: .capsule)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Continue")
            } else {
                actionButton
            }
        }
        .padding(.horizontal, 4)
    }

    @ViewBuilder
    private var actionButton: some View {
        let m = ComposerMetrics.self
        let kind = state.actionKind
        let onAccent = kind == .send || kind == .sending
        let button = Button { state.onAction?() } label: {
            ZStack {
                Circle().fill(onAccent ? Color.accentColor : Color(platform: ComposerFill.control))
                switch kind {
                case .sending:
                    NativeSpinner(size: 13)
                case .stopping:
                    NativeSpinner(size: 13)
                case .send:
                    Image(systemName: "arrow.up")
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(.white)
                case .stop:
                    Image(systemName: "stop.fill")
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(.primary)
                case .voice:
                    Image(systemName: "waveform")
                        .font(.system(size: 13.5, weight: .medium))
                        .foregroundStyle(.primary)
                case .continueTurn:
                    EmptyView()
                }
            }
            .frame(width: m.button, height: m.button)
        }
        .buttonStyle(.plain)
        .disabled(kind == .sending || kind == .stopping)
        .accessibilityLabel(kind == .send ? "Send" : kind == .stop ? "Stop" : kind == .voice ? "Voice input" : "Working")

        if kind == .voice {
            button.overlay(RightClickVoiceMenuCatcher())
        } else {
            button
        }
    }

    private var voiceBar: some View {
        let m = ComposerMetrics.self
        let finalizing = state.voicePhase == .finalizing
        return HStack(spacing: 8) {
            Button { state.onVoiceCancel?() } label: {
                Image(systemName: "xmark")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(Color.ink2)
                    .frame(width: m.button, height: m.button)
                    .background(Color(platform: ComposerFill.control), in: .circle)
            }
            .buttonStyle(.plain)
            .disabled(finalizing)
            .accessibilityLabel("Cancel voice input")

            HStack(spacing: 3) {
                ForEach(Array(state.waveLevels.enumerated()), id: \.offset) { idx, level in
                    let norm = (CGFloat(idx) - 11.5) / 11.5
                    let weight = 0.42 + 0.58 * cos(norm * .pi * 0.48)
                    let h = max(3, 22 * max(0.14, min(1, 0.14 + level * 0.86 * weight)))
                    Capsule()
                        .fill(Color.primary)
                        .frame(width: 3, height: h)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .contentShape(.rect)
            .onTapGesture { state.onVoiceStop?() }

            Button { state.onVoiceStop?() } label: {
                ZStack {
                    Circle().fill(Color(platform: ComposerFill.control))
                    if finalizing && state.voiceFinishMode == "stop" {
                        NativeSpinner(size: 13)
                    } else {
                        Image(systemName: "stop.fill").font(.system(size: 10, weight: .semibold)).foregroundStyle(.primary)
                    }
                }
                .frame(width: m.button, height: m.button)
            }
            .buttonStyle(.plain)
            .disabled(finalizing)
            .accessibilityLabel("Stop recording")

            Button { state.onVoiceSend?() } label: {
                ZStack {
                    Circle().fill(Color.accentColor)
                    if finalizing && state.voiceFinishMode == "send" {
                        NativeSpinner(size: 13)
                    } else {
                        Image(systemName: "arrow.up").font(.system(size: 13, weight: .semibold)).foregroundStyle(.white)
                    }
                }
                .frame(width: m.button, height: m.button)
            }
            .buttonStyle(.plain)
            .disabled(finalizing)
            .accessibilityLabel("Stop and send")
        }
        .padding(.horizontal, 4)
    }

    private func voiceDraftRow(_ draft: MacVoiceDraft) -> some View {
        let busy = draft.state == "transcribing"
        return HStack(spacing: 8) {
            Image(systemName: "waveform").foregroundStyle(.primary)
            Text(String(format: "Recording %d:%02d", draft.seconds / 60, draft.seconds % 60))
                .font(.system(size: ComposerMetrics.subFont).monospacedDigit())
            if busy || draft.state == "failed" {
                if busy { NativeSpinner(size: 13) }
                Text(busy ? "Transcribing" : "Not transcribed")
                    .font(.system(size: ComposerMetrics.subFont))
                    .foregroundStyle(Color(.tertiaryLabel))
            }
            if !busy {
                Button { state.onVoiceDraftOp?(draft.id, "transcribe") } label: {
                    Image(systemName: "arrow.clockwise")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(Color.ink2)
                        .frame(width: 28, height: 28)
                        .hitArea(.circle)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Transcribe recording")
            }
            Button { state.onVoiceDraftOp?(draft.id, "discard") } label: {
                Image(systemName: "xmark")
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(Color.ink2)
                    .frame(width: 28, height: 28)
                    .hitArea(.circle)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Discard recording")
        }
        .padding(.leading, 14)
        .padding(.trailing, 8)
        .frame(height: 40)
        .glassPanel(.capsule)
    }

    private func shortModelTitle(_ raw: String) -> String { ComposerTextHelpers.shortModelTitle(raw) }
}

/// Secondary-click catcher on the mic button that opens `MacVoiceInputMenu` without interfering
/// with primary click.
private struct RightClickVoiceMenuCatcher: NSViewRepresentable {
    func makeNSView(context: Context) -> CatcherView { CatcherView() }
    func updateNSView(_ nsView: CatcherView, context: Context) {}

    final class CatcherView: NSView {
        override func hitTest(_ point: NSPoint) -> NSView? {
            guard NSApp.currentEvent?.type == .rightMouseDown || NSApp.currentEvent?.modifierFlags.contains(.control) == true else {
                return nil
            }
            return bounds.contains(convert(point, from: superview)) ? self : nil
        }

        override func rightMouseDown(with event: NSEvent) {
            MacVoiceInputMenu.present()
        }

        override func mouseDown(with event: NSEvent) {
            if event.modifierFlags.contains(.control) {
                MacVoiceInputMenu.present()
            } else {
                super.mouseDown(with: event)
            }
        }
    }
}

struct MacComposerDownView: View {
    let state: MacComposerState

    var body: some View {
        if let below = state.page.below, let look = state.agentLook {
            let iconState: AgentState? = below == "working" ? .working : below == "waiting" ? .asking : nil
            Button { state.onScrollToBottom?() } label: {
                AgentIcon(look: look, size: 28, state: iconState, unread: below == "unread")
                    .shadow(color: .black.opacity(0.16), radius: 6, y: 2)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Back to bottom")
        }
    }
}

struct MacComposerCompletionView: View {
    let state: MacComposerState

    var body: some View {
        if let comp = state.completion, !comp.items.isEmpty {
            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(spacing: 0) {
                        ForEach(Array(comp.items.enumerated()), id: \.element.id) { idx, item in
                            Button { state.onPickCompletion?(idx) } label: {
                                HStack(spacing: 10) {
                                    switch item.kind {
                                    case .command:
                                        Image(systemName: "bolt")
                                            .font(.system(size: 13))
                                            .foregroundStyle(Color.ink2)
                                            .frame(width: 20, height: 20)
                                    case .agent(_, _, let look):
                                        BadgeMark(look: look, size: 20)
                                    }
                                    Text(item.label)
                                        .font(.system(size: ComposerMetrics.uiFont, weight: .semibold))
                                        .foregroundStyle(.primary)
                                        .lineLimit(1)
                                    if !item.detail.isEmpty {
                                        Text(item.detail)
                                            .font(.system(size: ComposerMetrics.subFont))
                                            .foregroundStyle(Color.ink2)
                                            .lineLimit(1)
                                    }
                                    Spacer(minLength: 0)
                                }
                                .padding(.horizontal, 10)
                                .frame(height: 38)
                                .background(
                                    idx == comp.index ? Color.accentSoft : Color.clear,
                                    in: .rect(cornerRadius: Corner.row)
                                )
                                .contentShape(.rect)
                            }
                            .buttonStyle(.plain)
                            .id(idx)
                            .onHover { over in
                                if over { state.onHoverCompletion?(idx) }
                            }
                        }
                    }
                    .padding(5)
                }
                .onChange(of: comp.index) { _, idx in
                    proxy.scrollTo(idx, anchor: .center)
                }
            }
            .glassPanel(.rect(cornerRadius: Corner.card))
        }
    }
}


#endif
