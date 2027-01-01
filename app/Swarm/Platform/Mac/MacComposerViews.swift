#if os(macOS)
import AgentixCore
import AppKit
import SwiftUI
import UniformTypeIdentifiers

// MARK: - SwiftUI Panel & Overlays

enum MacComposerOverlayMetrics {
    static let downPad: CGFloat = 12
    static let completionBottomBleed: CGFloat = 10
}

private struct MacComposerPressStyle: ButtonStyle {
    var scale: CGFloat = 0.90
    var dimOpacity: Double = 0.85
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .scaleEffect(!reduceMotion && configuration.isPressed ? scale : 1)
            .opacity(configuration.isPressed ? dimOpacity : 1)
            .animation(reduceMotion ? nil : Motion.press, value: configuration.isPressed)
    }
}

struct MacComposerPanelView: View {
    let state: MacComposerState
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var hoveringPanel = false

    private var allowMotion: Bool { !reduceMotion && state.animateTransitions }
    private var surfaceAnim: Animation? { allowMotion ? Motion.surface : nil }
    private var standardAnim: Animation? { allowMotion ? Motion.standard : nil }
    private var quickAnim: Animation? { allowMotion ? Motion.quick : nil }
    private var pressAnim: Animation? { allowMotion ? Motion.press : nil }

    var body: some View {
        let m = ComposerMetrics.self
        VStack(spacing: m.stackGap) {
            if !state.voiceDrafts.isEmpty {
                VStack(spacing: 6) {
                    ForEach(state.voiceDrafts) { draft in
                        voiceDraftRow(draft)
                            .transition(.opacity.combined(with: .scale(scale: 0.94, anchor: .bottom)))
                    }
                }
                .transition(.opacity.combined(with: .scale(scale: 0.94, anchor: .bottom)))
            }
            if let error = state.activeError {
                Text(error)
                    .font(.system(size: m.subFont))
                    .foregroundStyle(Color.red)
                    .padding(.horizontal, 12)
                    .frame(height: 26)
                    .background(Color.bubble, in: .capsule)
                    .overlay(Capsule().stroke(Color.line, lineWidth: 0.5))
                    .transition(.opacity.combined(with: .scale(scale: 0.92)).combined(with: .offset(y: 6)))
            }
            if state.config.readOnly {
                Text(state.config.readOnlyText.isEmpty ? "Read only: from the Antigravity app" : state.config.readOnlyText)
                    .font(.system(size: m.uiFont))
                    .foregroundStyle(Color.ink2)
                    .frame(maxWidth: .infinity)
                    .frame(height: 46)
                    .glassPanel(.capsule)
                    .transition(.opacity.combined(with: .scale(scale: 0.98)))
            } else {
                let quiet = state.dimmed
                    && !hoveringPanel
                    && !state.isDropTargeted
                    && state.text.isEmpty
                    && !state.hasMarkedText
                    && state.attachments.isEmpty
                    && state.annotations.isEmpty
                    && state.voicePhase == .idle
                mainPanel
                    // Only the dimming: the panel's height keeps its own curve, and a chat switch none.
                    .animation(quickAnim) { $0.opacity(quiet ? 0.68 : 1) }
                    .onHover { hoveringPanel = $0 }
                    .transition(.opacity.combined(with: .scale(scale: 0.98)))
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottom)
        .animation(surfaceAnim, value: state.panelLayoutSignature)
        .animation(quickAnim, value: state.activeError)
    }

    private var mainPanel: some View {
        let m = ComposerMetrics.self
        let panelShape = RoundedRectangle(cornerRadius: m.radius, style: .continuous)
        let fieldShape = RoundedRectangle(cornerRadius: m.radius - m.pad, style: .continuous)
        let voiceActive = state.voicePhase != .idle
        let showPlaceholder = ComposerPlaceholderVisibility.shouldShow(
            text: state.text,
            hasMarkedText: state.hasMarkedText,
            voiceActive: voiceActive
        )
        let showListening = VoiceListeningPlaceholder.shouldShow(
            voiceActive: voiceActive,
            displayedText: state.displayedText,
            hasMarkedText: state.hasMarkedText
        )
        return VStack(spacing: 0) {
            if !state.attachments.isEmpty {
                attachmentStrip
                    .frame(height: 56 + 12)
                    .transition(.opacity.combined(with: .scale(scale: 0.96, anchor: .top)))
            }
            VStack(spacing: m.quoteGap) {
                if !state.annotations.isEmpty, state.config.screen == .chat {
                    annotationShelf
                        .padding(.top, m.quoteInset)
                        .padding(.horizontal, m.quoteInset)
                        .transition(.opacity.combined(with: .offset(y: -4)).combined(with: .scale(scale: 0.98, anchor: .top)))
                }
                ZStack(alignment: .topLeading) {
                    MacComposerTextField(state: state)
                        .frame(height: max(m.field, state.measuredFieldHeight))
                    Text("Ask anything")
                        .font(.system(size: (m.baseFont * state.textScale).rounded(.toNearestOrEven)))
                        .foregroundStyle(Color(.tertiaryLabel))
                        .padding(.horizontal, 16)
                        .padding(.top, max(6, (m.field - m.lineHeight) / 2))
                        .opacity(showPlaceholder ? 1 : 0)
                        .transaction { $0.animation = nil }
                        .geometryGroup() // stays on the field, see the toolbar
                        .allowsHitTesting(false)
                    let animateListening = !reduceMotion && (showListening || voiceActive)
                    Text("Listening…")
                        .font(.system(size: (m.baseFont * state.textScale).rounded(.toNearestOrEven)))
                        .foregroundStyle(Color(.tertiaryLabel))
                        .padding(.horizontal, 16)
                        .padding(.top, max(6, (m.field - m.lineHeight) / 2))
                        .opacity(showListening ? 1 : 0)
                        .transaction { if !animateListening { $0.animation = nil } }
                        .animation(animateListening ? (showListening ? Motion.arrive : Motion.leave) : nil, value: showListening)
                        .geometryGroup()
                        .allowsHitTesting(false)
                }
            }
            .clipShape(fieldShape)

            Spacer().frame(height: m.rowGap)

            ZStack {
                if voiceActive {
                    voiceBar
                        .transition(.spatialPop(scale: 0.96, reduceMotion: reduceMotion))
                } else {
                    toolbar
                        .transition(.spatialPop(scale: 0.96, reduceMotion: reduceMotion))
                }
            }
            .frame(height: m.toolbar)
            .animation(standardAnim, value: voiceActive)
            // The buttons swap faster than the panel grows. Without their own geometry they also
            // moved inside it at that pace: the row dropped below the panel and sprang back up.
            .geometryGroup()
        }
        .padding(m.pad)
        .glassPanel(panelShape)
        .overlay {
            panelShape.strokeBorder(Color.accentColor, lineWidth: 2)
                .opacity(state.isDropTargeted ? 1 : 0)
                .animation(quickAnim, value: state.isDropTargeted)
                .allowsHitTesting(false)
        }
    }

    private var annotationShelf: some View {
        ScrollView(.vertical, showsIndicators: false) {
            MacWrappingPillLayout(horizontalSpacing: 5, verticalSpacing: 5) {
                ForEach(state.annotations) { ann in
                    annotationPill(ann)
                        .transition(.scale(scale: 0.82).combined(with: .opacity))
                }
            }
            .animation(surfaceAnim, value: state.annotations.map(\.id))
            .onGeometryChange(for: CGFloat.self) { proxy in
                min(64, proxy.size.height)
            } action: { nextH in
                if abs(nextH - state.measuredShelfHeight) > 0.5 {
                    state.measuredShelfHeight = nextH
                    state.onShelfHeightChanged?()
                }
            }
        }
        .frame(height: max(28, min(64, state.measuredShelfHeight > 0 ? state.measuredShelfHeight : 28)))
    }

    private func annotationPill(_ ann: DraftAnnotation) -> some View {
        let m = ComposerMetrics.self
        let isInspected = state.inspectedAnnotationID == ann.id
        let thumb = ann.attachmentID.flatMap { state.annotationThumbs[$0] }
        let trimmedNote = AnnotationCodec.singleLine(ann.note)
        let targetText = ann.targetPreview
        return HStack(spacing: 5) {
            Button {
                state.inspectedAnnotationID = isInspected ? nil : ann.id
            } label: {
                HStack(spacing: 5) {
                    if let thumb {
                        Image(platformImage: thumb)
                            .resizable()
                            .scaledToFill()
                            .frame(width: 19, height: 19)
                            .clipShape(.circle)
                            .overlay(Circle().strokeBorder(Color.line, lineWidth: 0.5))
                    } else {
                        ZStack {
                            Circle()
                                .fill(ann.kind == .region ? Color.red.opacity(0.14) : Color.accentSoft)
                                .frame(width: 19, height: 19)
                            Image(systemName: ann.kind == .region ? "viewfinder" : "quote.opening")
                                .font(.system(size: 9.5, weight: .semibold))
                                .foregroundStyle(ann.kind == .region ? Color.red : Color.accentColor)
                        }
                    }
                    if !trimmedNote.isEmpty {
                        let shortTarget = targetText.count > 24
                            ? String(targetText.prefix(23)).trimmingCharacters(in: .whitespaces) + "…"
                            : targetText
                        Text(shortTarget) // design-lint: allow (quoted annotation excerpt/source)
                            .font(.system(size: m.subFont))
                            .foregroundStyle(Color.ink2)
                            .lineLimit(1)
                        Text(trimmedNote) // design-lint: allow (plain annotation reply note)
                            .font(.system(size: m.subFont, weight: .medium))
                            .foregroundStyle(Color.primary)
                            .lineLimit(1)
                            .truncationMode(.tail)
                    } else {
                        Text(ann.pillLabel) // design-lint: allow (plain annotation pill label)
                            .font(.system(size: m.subFont, weight: .medium))
                            .foregroundStyle(Color.primary)
                            .lineLimit(1)
                            .truncationMode(.tail)
                    }
                }
                .contentShape(.capsule)
            }
            .buttonStyle(.plain)
            .frame(maxWidth: 280, alignment: .leading)

            Button {
                state.onRemoveAnnotation?(ann.id)
            } label: {
                Image(systemName: "xmark")
                    .font(.system(size: 9.5, weight: .semibold))
                    .foregroundStyle(Color.ink2)
                    .frame(width: 18, height: 18)
                    .hitArea(.circle)
            }
            .buttonStyle(MacComposerPressStyle(scale: 0.86))
            .accessibilityLabel("Remove annotation")
        }
        .padding(.leading, 5)
        .padding(.trailing, 5)
        .frame(height: 28)
        .background(Color(platform: ComposerFill.quote), in: .capsule)
        .overlay(
            Capsule().strokeBorder(
                isInspected ? Color.accentColor : Color(platform: ComposerFill.quoteBorder),
                lineWidth: isInspected ? 1.2 : 0.5
            )
        )
        .shadow(color: colorScheme == .dark ? .clear : Color.black.opacity(0.045), radius: 2, y: 1)
        .popover(
            isPresented: Binding(
                get: { state.inspectedAnnotationID == ann.id },
                set: { if !$0, state.inspectedAnnotationID == ann.id { state.inspectedAnnotationID = nil } }
            ),
            arrowEdge: .top
        ) {
            MacAnnotationInspectorPopover(
                annotation: ann,
                thumb: thumb,
                onPreviewImage: ann.attachmentID.map { id in { state.onPreviewAnnotationImage?(id) } },
                onSave: { nextNote in
                    state.onUpdateAnnotationNote?(ann.id, nextNote)
                    state.inspectedAnnotationID = nil
                },
                onRemove: {
                    state.onRemoveAnnotation?(ann.id)
                }
            )
        }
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
                            .buttonStyle(MacComposerPressStyle(scale: 0.94))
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
                        .buttonStyle(MacComposerPressStyle(scale: 0.86))
                        .offset(x: 4, y: -4)
                        .accessibilityLabel("Remove \(item.attachment.name)")
                    }
                    .padding(.top, 6)
                    .transition(.scale(scale: 0.72).combined(with: .opacity))
                }
            }
            .padding(.horizontal, 8)
            .animation(surfaceAnim, value: state.attachments.map(\.id))
        }
    }

    private var toolbar: some View {
        let m = ComposerMetrics.self
        return HStack(spacing: 6) {
            Menu {
                Button { state.onPickPhotos?() } label: { Label("Photos", systemImage: "photo") }
                Button { state.onPickFiles?() } label: { Label("Files", systemImage: "paperclip") }
                if state.expandedDraft || state.measuredFieldHeight >= m.field + 7 * m.lineHeight - 1 {
                    Button {
                        state.expandedDraft.toggle()
                        state.textView?.recomputeHeight()
                    } label: {
                        Label(state.expandedDraft ? "Collapse Composer" : "Expand Composer",
                              systemImage: state.expandedDraft ? "arrow.down.right.and.arrow.up.left" : "arrow.up.left.and.arrow.down.right")
                    }
                }
                if state.actionKind != .voice {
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
                .buttonStyle(MacComposerPressStyle(scale: 0.95, dimOpacity: 0.72))
                .accessibilityLabel("Model and effort")
                .transition(.spatialPop(scale: 0.92, anchor: .leading, reduceMotion: reduceMotion))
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
                                .contentTransition(allowMotion ? .numericText() : .identity)
                                .animation(standardAnim, value: progress.count)
                        }
                    }
                    .foregroundStyle(progress.expanded ? Color.accentColor : Color.primary)
                    .animation(quickAnim, value: progress.expanded)
                    .frame(width: m.progress.width, height: m.progress.height)
                    .background(Color(platform: ComposerFill.control), in: .capsule)
                }
                .buttonStyle(MacComposerPressStyle(scale: 0.92, dimOpacity: 0.8))
                .transition(.scale(scale: 0.86).combined(with: .opacity))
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
                .buttonStyle(MacComposerPressStyle(scale: 0.92))
                .accessibilityLabel("Continue")
                .transition(.scale(scale: 0.86).combined(with: .opacity))
            } else {
                actionButton
                    .transition(.scale(scale: 0.86).combined(with: .opacity))
            }
        }
        .padding(.horizontal, 4)
        .animation(standardAnim, value: state.toolbarSignature)
    }

    @ViewBuilder
    private var actionButton: some View {
        let m = ComposerMetrics.self
        let kind = state.actionKind
        let onAccent = kind == .send
        let button = Button { state.onAction?() } label: {
            ZStack {
                Circle()
                    .fill(onAccent ? Color.accentColor : Color(platform: ComposerFill.control))
                    .animation(standardAnim, value: onAccent)
                Group {
                    switch kind {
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
                .id(kind)
                .transition(.scale(scale: 0.65).combined(with: .opacity))
                .animation(pressAnim, value: kind)
            }
            .frame(width: m.button, height: m.button)
        }
        .buttonStyle(MacComposerPressStyle(scale: 0.88))
        .disabled(kind == .stopping)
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
                    .opacity(finalizing ? 0.38 : 1)
                    .animation(quickAnim, value: finalizing)
            }
            .buttonStyle(MacComposerPressStyle(scale: 0.88))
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
            .animation(reduceMotion ? nil : Motion.quick, value: state.waveLevels)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .contentShape(.rect)
            .onTapGesture { state.onVoiceStop?() }

            Button { state.onVoiceStop?() } label: {
                let spinning = finalizing && state.voiceFinishMode == "stop"
                ZStack {
                    Circle().fill(Color(platform: ComposerFill.control))
                    Group {
                        if spinning {
                            NativeSpinner(size: 13)
                        } else {
                            Image(systemName: "stop.fill").font(.system(size: 10, weight: .semibold)).foregroundStyle(.primary)
                        }
                    }
                    .id(spinning)
                    .transition(.scale(scale: 0.72).combined(with: .opacity))
                    .animation(quickAnim, value: spinning)
                }
                .opacity(finalizing && !spinning ? 0.38 : 1)
                .animation(quickAnim, value: finalizing)
                .frame(width: m.button, height: m.button)
            }
            .buttonStyle(MacComposerPressStyle(scale: 0.88))
            .disabled(finalizing)
            .accessibilityLabel("Stop recording")

            Button { state.onVoiceSend?() } label: {
                let spinning = finalizing && state.voiceFinishMode == "send"
                ZStack {
                    Circle().fill(Color.accentColor)
                    Group {
                        if spinning {
                            NativeSpinner(size: 13)
                        } else {
                            Image(systemName: "arrow.up").font(.system(size: 13, weight: .semibold)).foregroundStyle(.white)
                        }
                    }
                    .id(spinning)
                    .transition(.scale(scale: 0.72).combined(with: .opacity))
                    .animation(quickAnim, value: spinning)
                }
                .opacity(finalizing && !spinning ? 0.38 : 1)
                .animation(quickAnim, value: finalizing)
                .frame(width: m.button, height: m.button)
            }
            .buttonStyle(MacComposerPressStyle(scale: 0.88))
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
                .buttonStyle(MacComposerPressStyle(scale: 0.88))
                .accessibilityLabel("Transcribe recording")
            }
            Button { state.onVoiceDraftOp?(draft.id, "discard") } label: {
                Image(systemName: "xmark")
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(Color.ink2)
                    .frame(width: 28, height: 28)
                    .hitArea(.circle)
            }
            .buttonStyle(MacComposerPressStyle(scale: 0.88))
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
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private func statusDotColor(for below: String) -> Color? {
        switch below {
        case "waiting": return .orange
        case "unread": return .accentColor
        default: return nil
        }
    }

    private func statusLabel(for below: String) -> String {
        switch below {
        case "waiting": return "Waiting for reply"
        case "unread": return state.downUnreadCount > 1 ? "\(state.downUnreadCount) unread messages" : "Unread messages"
        default: return ""
        }
    }

    var body: some View {
        let visible = state.downShown
        Group {
            if let below = state.downBelow {
                Button { state.onScrollToBottom?() } label: {
                    Image(systemName: "arrow.down")
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(.primary)
                        .frame(width: 32, height: 32)
                        .glassControl(.circle)
                        .overlay(alignment: .topTrailing) {
                            if let badge = state.downUnreadBadge {
                                Text(badge)
                                    .font(.system(size: 10, weight: .semibold).monospacedDigit())
                                    .foregroundStyle(.white)
                                    .padding(.horizontal, 3)
                                    .frame(minWidth: 16, minHeight: 16)
                                    .background(Color.accentColor, in: Capsule())
                                    .offset(x: 4, y: -4)
                            } else if let dotColor = statusDotColor(for: below) {
                                Circle()
                                    .fill(dotColor)
                                    .frame(width: 9, height: 9)
                                    .overlay(Circle().stroke(Color.paper, lineWidth: 1.5))
                                    .offset(x: 1, y: -1)
                            }
                        }
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Back to bottom")
                .accessibilityValue(statusLabel(for: below))
                .padding(MacComposerOverlayMetrics.downPad)
                .opacity(visible ? 1 : 0)
                .scaleEffect(visible ? 1 : 0.72)
                .offset(y: visible ? 0 : 10)
                .animation(reduceMotion ? nil : (visible ? Motion.surface : Motion.quick), value: visible)
                .geometryGroup()
                .padding(.bottom, state.downBottom)
                .animation(!reduceMotion && state.animateTransitions ? Motion.surface : nil, value: state.downBottom)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottomTrailing)
    }
}

struct MacComposerCompletionView: View {
    let state: MacComposerState
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        let visible = state.completionShown
        Group {
            if let comp = state.presentedCompletion, !comp.items.isEmpty {
                ScrollViewReader { proxy in
                    ScrollView {
                        LazyVStack(spacing: 0) {
                            ForEach(Array(comp.items.enumerated()), id: \.offset) { idx, item in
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
                                    .frame(height: CompletionLayout.rowHeight)
                                    .background(
                                        idx == comp.index ? Color.accentSoft : Color.clear,
                                        in: .rect(cornerRadius: Corner.row)
                                    )
                                    .animation(reduceMotion ? nil : Motion.quick, value: comp.index)
                                    .contentShape(.rect)
                                }
                                .buttonStyle(.plain)
                                .id(idx)
                                .onHover { over in
                                    if over { state.onHoverCompletion?(idx) }
                                }
                            }
                        }
                    }
                    .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { height in
                        if height > 0 { proxy.scrollTo(comp.index) }
                    }
                    .padding(CompletionLayout.inset)
                    .onChange(of: comp.index) { _, idx in
                        proxy.scrollTo(idx)
                    }
                    .onChange(of: comp.query) { _, _ in proxy.scrollTo(0, anchor: .top) }
                }
                .glassPanel(.rect(cornerRadius: Corner.card))
                .padding(.bottom, MacComposerOverlayMetrics.completionBottomBleed)
                .opacity(visible ? 1 : 0)
                .scaleEffect(visible ? 1 : 0.96, anchor: .bottom)
                .offset(y: visible ? 0 : 8)
                .animation(reduceMotion ? nil : (visible ? Motion.surface : Motion.quick), value: visible)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
    }
}

/// Horizontal wrapping layout for compact annotation capsules inside the composer field top.
private struct MacWrappingPillLayout: Layout {
    var horizontalSpacing: CGFloat = 5
    var verticalSpacing: CGFloat = 5

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let maxW = proposal.width ?? .infinity
        var x: CGFloat = 0
        var y: CGFloat = 0
        var rowH: CGFloat = 0
        var usedW: CGFloat = 0
        for sub in subviews {
            let sz = sub.sizeThatFits(ProposedViewSize(width: maxW, height: nil))
            if x > 0, x + horizontalSpacing + sz.width > maxW {
                x = 0
                y += rowH + verticalSpacing
                rowH = 0
            }
            if x > 0 { x += horizontalSpacing }
            x += sz.width
            rowH = max(rowH, sz.height)
            usedW = max(usedW, x)
        }
        return CGSize(width: proposal.width ?? usedW, height: y + rowH)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        var x = bounds.minX
        var y = bounds.minY
        var rowH: CGFloat = 0
        for sub in subviews {
            let sz = sub.sizeThatFits(ProposedViewSize(width: bounds.width, height: nil))
            if x > bounds.minX, x + horizontalSpacing + sz.width > bounds.maxX {
                x = bounds.minX
                y += rowH + verticalSpacing
                rowH = 0
            }
            if x > bounds.minX { x += horizontalSpacing }
            sub.place(at: CGPoint(x: x, y: y), proposal: ProposedViewSize(sz))
            x += sz.width
            rowH = max(rowH, sz.height)
        }
    }
}

/// Liquid Glass popover opened when clicking an accumulated annotation capsule to preview or edit its note.
private struct MacAnnotationInspectorPopover: View {
    let annotation: DraftAnnotation
    let thumb: NSImage?
    let onPreviewImage: (() -> Void)?
    let onSave: (String) -> Void
    let onRemove: () -> Void

    @State private var noteText: String

    init(
        annotation: DraftAnnotation,
        thumb: NSImage?,
        onPreviewImage: (() -> Void)?,
        onSave: @escaping (String) -> Void,
        onRemove: @escaping () -> Void
    ) {
        self.annotation = annotation
        self.thumb = thumb
        self.onPreviewImage = onPreviewImage
        self.onSave = onSave
        self.onRemove = onRemove
        _noteText = State(initialValue: annotation.note)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 6) {
                Image(systemName: annotation.kind == .region ? "viewfinder" : "quote.opening")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(annotation.kind == .region ? Color.red : Color.accentColor)
                Text(annotation.source.label.isEmpty ? "Annotation" : annotation.source.label)
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(Color.primary)
                    .lineLimit(1)
                Spacer(minLength: 4)
                if let page = annotation.source.page, page > 0 {
                    Text("p.\(page)")
                        .font(.system(size: 11))
                        .foregroundStyle(Color.ink2)
                }
            }

            if let thumb {
                Button {
                    onPreviewImage?()
                } label: {
                    Image(platformImage: thumb)
                        .resizable()
                        .scaledToFit()
                        .frame(maxWidth: .infinity, maxHeight: 150)
                        .clipShape(.rect(cornerRadius: Corner.row))
                        .overlay(
                            RoundedRectangle(cornerRadius: Corner.row, style: .continuous)
                                .strokeBorder(Color.cardHairline, lineWidth: 0.5)
                        )
                }
                .buttonStyle(.plain)
            }

            if !annotation.excerpt.isEmpty {
                ScrollView {
                    Text(annotation.excerpt) // design-lint: allow (quoted annotation excerpt)
                        .font(.system(size: 12.5))
                        .foregroundStyle(Color.ink2)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .textSelection(.enabled)
                }
                .frame(maxHeight: 110)
                .padding(8)
                .background(Color.bubble, in: .rect(cornerRadius: Corner.row))
            }

            if let dom = annotation.domHint, !dom.isEmpty {
                Text(dom) // design-lint: allow (technical CSS selector hint)
                    .font(.system(size: 10.5, design: .monospaced))
                    .foregroundStyle(Color.ink2)
                    .lineLimit(2)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 5)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(Color.bubble, in: .rect(cornerRadius: Corner.mark))
            }

            TextField("Reply", text: $noteText)
                .textFieldStyle(.plain)
                .focusEffectDisabled()
                .font(.system(size: 13))
                .padding(.horizontal, 10)
                .padding(.vertical, 7)
                .background(Color.paper, in: .rect(cornerRadius: Corner.row))
                .overlay(
                    RoundedRectangle(cornerRadius: Corner.row, style: .continuous)
                        .strokeBorder(Color.cardHairline, lineWidth: 0.5)
                )
                .onSubmit { onSave(noteText) }

            HStack {
                Button(role: .destructive) {
                    onRemove()
                } label: {
                    Text("Remove")
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(Color.red)
                        .padding(.horizontal, 10)
                        .frame(height: 26)
                        .background(Color.red.opacity(0.10), in: .capsule)
                }
                .buttonStyle(.plain)

                Spacer()

                Button {
                    onSave(noteText)
                } label: {
                    Text("Save")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(.white)
                        .padding(.horizontal, 12)
                        .frame(height: 26)
                        .background(Color.accentColor, in: .capsule)
                }
                .buttonStyle(.plain)
            }
        }
        .padding(12)
        .frame(width: 300)
        .background(Color.popoverSurface)
    }
}


#endif
