import AgentixCore
import SwiftUI
#if os(macOS)
import AppKit
#else
import UIKit
#endif

// Level 2 Artifact subpage (Mac/iPad right pane) and iPhone drawer `PhoneArtifactPage`,
// sharing `ArtifactWebHost` (`index.html?mode=artifact`), `ArtifactCapsuleMenu`, and the
// bottom floating Liquid Glass Proceed approval bar.

struct ArtifactPaneView: View {
    @Environment(AppModel.self) private var model
    @Environment(Nav.self) private var nav
    @Environment(\.colorScheme) private var colorScheme

    let sessionID: String
    let relPath: String
    let scopeID: String
    var topPadding: CGFloat = 0
    /// When > 0 (iPad right pane ignoring navigation-bar safe area), guarantees total top clearance
    /// (`safeAreaInsets.top + inset.top`) without double-counting safe area.
    var minTopClearance: CGFloat = 0
    var reloadTrigger: Int = 0

    @State private var hostOwnerID = UUID()
    @State private var loaded: ArtifactDetailResponse?
    @State private var activeKey: String = ""
    @State private var activeFetchID = UUID()
    @State private var activeSubmitID: UUID? = nil

    private var targetKey: String { "\(sessionID)|\(relPath)" }

    private var host: ArtifactWebHost { nav.artifactHost }
    @State private var isLoading = false
    @State private var loadError: String?
    @State private var comment = ""
    @State private var submitting = false
    @State private var feedbackError: String?
    @State private var previewImages: PreviewRequest?

    private var summary: ArtifactSummary? {
        model.artifacts(for: sessionID).first(where: { $0.relPath == relPath })
            ?? loaded?.artifact
    }

    private var resolvedArtifact: ArtifactSummary {
        summary ?? ArtifactSummary(
            id: relPath,
            name: (relPath as NSString).lastPathComponent,
            relPath: relPath,
            kind: Self.inferKind(relPath),
            url: "/v1/sessions/\(sessionID)/brain/\(relPath)"
        )
    }

    private var needsReview: Bool {
        resolvedArtifact.needsReview
    }

    private var themeName: String {
        colorScheme == .dark ? "dark" : "light"
    }

    private var bottomWebInset: Double {
        needsReview ? 104 : 28
    }

    var body: some View {
        ZStack(alignment: .bottom) {
            ArtifactWebView(host: host)
                .modifier(FindOverlay(host: host.inner, identity: targetKey))
                .background(Color.paper)
                .overlay {
                    if isLoading && loaded == nil {
                        WaitSpinner()
                    } else if let loadError, loaded == nil {
                        VStack(spacing: 12) {
                            ContentUnavailableView("Couldn't load artifact", systemImage: "doc.text", description: Text(loadError))
                            Button("Retry") {
                                Task { await fetch() }
                            }
                            .buttonStyle(.glass)
                        }
                        .padding(24)
                    }
                }

            bottomFadeMask

            if needsReview {
                approvalBar
                    .transition(.move(edge: .bottom).combined(with: .opacity))
            }
        }
        .background(Color.paper)
        .modifier(MediaPreviewPresentation(
            request: $previewImages,
            nav: nav,
            model: model,
            onAnnotateRegion: { req, ann, att in
                guard let draftID = req.draftID else { return false }
                return nav.deliverPreviewAnnotation(ann, attachment: att, expectedDraftID: draftID)
            }
        ))
        .onAppear {
            host.inner.claimOwner(hostOwnerID)
            bindHost()
            applyHostInsets()
            host.setTheme(themeName)
            nav.syncPaneHostVisibility()
        }
        .onDisappear {
            nav.loadedArtifactHost?.inner.releaseOwner(hostOwnerID, hide: true)
        }
        .onChange(of: colorScheme) { _, _ in
            host.setTheme(themeName)
        }
        .onChange(of: topPadding) { _, _ in
            applyHostInsets()
        }
        .onChange(of: minTopClearance) { _, _ in
            applyHostInsets()
        }
        .onChange(of: nav.split) { _, _ in
            applyHostInsets()
        }
        .onChange(of: needsReview) { _, _ in
            applyHostInsets()
        }
        .onChange(of: targetKey, initial: true) { _, nextKey in
            guard activeKey != nextKey else { return }
            activeKey = nextKey
            activeFetchID = UUID()
            activeSubmitID = nil
            loaded = nil
            loadError = nil
            comment = ""
            feedbackError = nil
            submitting = false
        }
        .onChange(of: summary?.mtime) { oldMtime, newMtime in
            if oldMtime != newMtime, newMtime != nil {
                Task { await fetch() }
            }
        }
        .task(id: "\(sessionID)|\(relPath)|\(reloadTrigger)") {
            await fetch()
        }
    }

    private var bottomFadeMask: some View {
        LinearGradient(
            colors: [Color.paper.opacity(0), Color.paper.opacity(0.92), Color.paper],
            startPoint: .top,
            endPoint: .bottom
        )
        .frame(height: needsReview ? 96 : 36)
        .allowsHitTesting(false)
        .ignoresSafeArea(.container, edges: .bottom)
    }

    private var approvalBar: some View {
        VStack(spacing: 6) {
            if let feedbackError, !feedbackError.isEmpty {
                Text(feedbackError)
                    .font(.ui(size: 12))
                    .foregroundStyle(.red)
                    .lineLimit(2)
                    .padding(.horizontal, 16)
            }
            HStack(spacing: 8) {
                TextField("Add feedback...", text: $comment)
                    .textFieldStyle(.plain)
                    .font(.ui(size: 14))
                    .foregroundStyle(.primary)
                    .submitLabel(.send)
                    .disabled(submitting)
                    .onSubmit { submitFeedback() }
                    .padding(.leading, 12)
                    .padding(.vertical, 8)

                let trimmed = comment.trimmingCharacters(in: .whitespacesAndNewlines)
                Button { submitFeedback() } label: {
                    HStack(spacing: 5) {
                        if submitting {
                            NativeSpinner(size: 13)
                        } else {
                            Image(systemName: trimmed.isEmpty ? "checkmark" : "paperplane.fill")
                                .font(.system(size: ui(13), weight: .semibold))
                        }
                        Text(trimmed.isEmpty ? "Proceed" : "Send")
                            .font(.ui(size: 14, weight: .semibold))
                    }
                    .foregroundStyle(.white)
                    .padding(.horizontal, 14)
                    .frame(height: 32)
                    .background(Color.accentColor, in: .capsule)
                }
                .buttonStyle(.plain)
                .disabled(submitting)
                .padding(.trailing, 4)
            }
            .frame(minHeight: 40)
            .glassControl(.capsule)
            .padding(.horizontal, 14)
            .padding(.bottom, 10)
        }
    }

    private func bindHost() {
        host.apiProvider = { [model] in model.api }
        host.onAnnotateText = { [nav] annotation in
            nav.deliverPreviewAnnotation(annotation)
        }
        host.onAction = { action in
            switch action {
            case .openSession(let sid), .openMember(let sid):
                nav.open(sid)
            case .previewImage(let urls, let index, let sourceRect):
                previewImages = PreviewRequest(urls: urls, index: index, draftID: nav.previewTargetDraftID(), sourceRect: sourceRect)
            case .openLink(let url):
                nav.openWeb(url, in: scopeID)
            case .openArtifact(let sid, let targetPath, _):
                nav.openArtifact(targetPath, in: sid?.isEmpty == false ? sid! : sessionID)
            case .openSwarmPane(let target, _, _, let focus):
                if target == "overview" {
                    let section = focus.flatMap(Nav.OverviewFocus.Section.init(rawValue:))
                    nav.openOverview(for: sessionID, focus: section)
                }
            case .copyText(let text):
                Pasteboard.string = text
            case .annotateText(let annotation):
                _ = nav.deliverPreviewAnnotation(annotation)
            case .unfocusedEnter:
                _ = nav.handleUnfocusedEnter(model: model, from: host.inner.webView)
            case .openFileLink(let path, let lineStart, let lineEnd, _):
                nav.openFile(FileRef(path: path, lineStart: lineStart, lineEnd: lineEnd), in: scopeID)
            default:
                break
            }
        }
    }

    private func applyHostInsets() {
#if os(macOS)
        host.inner.suppressTopFade = true
#else
        host.inner.suppressTopFade = nav.split
        host.inner.topEdgeEffectMode = nav.split ? .hard : .hidden
#endif
        host.inner.minTopClearance = Double(minTopClearance)
        host.setInsets(top: minTopClearance > 0 ? 0 : Double(topPadding), bottom: bottomWebInset)
    }

    private func fetch() async {
        let expectedSession = sessionID
        let expectedRelPath = relPath
        let reqKey = "\(expectedSession)|\(expectedRelPath)"
        let reqID = UUID()
        if activeKey != reqKey {
            activeKey = reqKey
            loaded = nil
            comment = ""
            feedbackError = nil
            submitting = false
            activeSubmitID = nil
        }
        activeFetchID = reqID
        isLoading = true
        loadError = nil
        bindHost()
        do {
            let res = try await model.fetchArtifact(expectedSession, relPath: expectedRelPath)
            guard !Task.isCancelled, activeKey == reqKey, activeFetchID == reqID else { return }
            loaded = res
            applyHostInsets()
            host.setArtifact(sessionId: expectedSession, artifact: res.artifact, content: res.content, theme: themeName)
            isLoading = false
        } catch {
            guard !Task.isCancelled, activeKey == reqKey, activeFetchID == reqID else { return }
            // Fall back to direct URL rendering if metadata summary exists (e.g. image/html).
            if let existing = summary, existing.url != nil {
                applyHostInsets()
                host.setArtifact(sessionId: expectedSession, artifact: existing, content: nil, theme: themeName)
            } else {
                loadError = error.localizedDescription
            }
            isLoading = false
        }
    }

    private func submitFeedback() {
        guard !submitting else { return }
        let expectedSession = sessionID
        let expectedRelPath = relPath
        let reqKey = "\(expectedSession)|\(expectedRelPath)"
        let submitID = UUID()
        let trimmed = comment.trimmingCharacters(in: .whitespacesAndNewlines)
        let action = trimmed.isEmpty ? "proceed" : "comment"
        activeKey = reqKey
        activeSubmitID = submitID
        submitting = true
        feedbackError = nil
        Task {
            do {
                let res = try await model.sendArtifactFeedback(
                    expectedSession,
                    relPath: expectedRelPath,
                    action: action,
                    text: trimmed.isEmpty ? nil : trimmed
                )
                guard activeKey == reqKey, activeSubmitID == submitID else { return }
                if let updated = res.artifact {
                    if var cur = loaded {
                        cur.artifact = updated
                        loaded = cur
                    }
                }
                comment = ""
                submitting = false
                activeSubmitID = nil
            } catch {
                guard activeKey == reqKey, activeSubmitID == submitID else { return }
                feedbackError = error.localizedDescription
                submitting = false
                activeSubmitID = nil
            }
        }
    }

    private static func inferKind(_ path: String) -> String {
        let ext = (path as NSString).pathExtension.lowercased()
        switch ext {
        case "md", "markdown": return "markdown"
        case "html", "htm": return "html"
        case "png", "jpg", "jpeg", "webp", "gif", "svg": return "image"
        default: return "file"
        }
    }
}

// MARK: - Centered Glass Artifact Switcher Capsule

/// Centered single-row glass Menu capsule `[icon + filename + chevron]` switching directly
/// among all artifacts in the current session without any Tab Bar.
struct ArtifactCapsuleMenu: View {
    @Environment(AppModel.self) private var model
    @Environment(Nav.self) private var nav
    let sessionID: String
    let relPath: String
    let height: CGFloat
    let fontSize: CGFloat
    var fillWidth: Bool = false
    let onSelect: (String) -> Void
    let onReload: () -> Void
    var onClose: (() -> Void)? = nil

    private var artifacts: [ArtifactSummary] {
        model.artifacts(for: sessionID)
    }

    private var current: ArtifactSummary? {
        artifacts.first(where: { $0.relPath == relPath })
    }

    private var displayName: String {
        current?.name ?? (relPath as NSString).lastPathComponent
    }

    private var symbolName: String {
        current?.symbolName ?? "doc.text"
    }

    private var copyValue: String {
        current?.url ?? relPath
    }

    var body: some View {
        Menu {
            if !artifacts.isEmpty {
                ForEach(artifacts) { item in
                    Button {
                        onSelect(item.relPath)
                    } label: {
                        if item.relPath == relPath {
                            Label(item.name, systemImage: "checkmark")
                        } else {
                            Text(item.name)
                        }
                    }
                }
                Divider()
            }
            Button {
                nav.loadedArtifactHost?.inner.finder.show()
            } label: {
                Label("Find in Document", systemImage: "magnifyingglass")
            }
            Button {
                Pasteboard.string = copyValue
            } label: {
                Label("Copy Link", systemImage: "link")
            }
            Button(action: onReload) {
                Label("Reload", systemImage: "arrow.clockwise")
            }
            if let onClose {
                Divider()
                Button(role: .destructive, action: onClose) {
                    Label("Close Tab", systemImage: "xmark")
                }
            }
        } label: {
            HStack(spacing: 6) {
                Image(systemName: symbolName)
                    .font(.system(size: fontSize, weight: .medium))
                    .foregroundStyle(Color.accentColor)
                Text(displayName)
                    .font(.system(size: fontSize, weight: .semibold))
                    .foregroundStyle(.primary)
                    .lineLimit(1)
                    .truncationMode(.tail)
                    .frame(maxWidth: fillWidth ? .infinity : nil, alignment: .leading)
                if current?.needsReview == true {
                    Circle()
                        .fill(Color.orange)
                        .frame(width: 7, height: 7)
                }
                Image(systemName: "chevron.down")
                    .font(.system(size: fontSize - 2, weight: .semibold))
                    .foregroundStyle(Color.ink2)
            }
            .padding(.leading, 13)
            .padding(.trailing, 11)
            .frame(maxWidth: fillWidth ? .infinity : nil)
            .frame(height: height)
            .glassControl(.capsule)
        }
        .modifier(QuietMenu())
        .menuOrder(.fixed)
        .accessibilityLabel(displayName)
    }
}

// MARK: - iPhone drawer artifact page

struct PhoneArtifactPage: View {
    @Environment(AppModel.self) private var model
    @Environment(Nav.self) private var nav
    let sessionID: String
    let relPath: String
    let scopeID: String?
    let windowTopInset: CGFloat

    @State private var reloadTrigger = 0

    var body: some View {
        let effectiveScope = scopeID ?? sessionID
        ZStack(alignment: .top) {
            ArtifactPaneView(
                sessionID: sessionID,
                relPath: relPath,
                scopeID: effectiveScope,
                topPadding: MembersView.topBarHeight + 6,
                minTopClearance: windowTopInset + MembersView.topBarHeight + 6,
                reloadTrigger: reloadTrigger
            )
            .ignoresSafeArea(.container, edges: [.top, .bottom])

            TopEdgeBlur(depth: MembersView.topBarBlurDepth)

            GlassEffectContainer(spacing: 8) {
                HStack(spacing: 8) {
                    Button {
                        nav.phoneBack()
                    } label: {
                        Image(systemName: "chevron.left")
                            .font(.system(size: PaneSafariBar.iconSize, weight: .semibold))
                            .foregroundStyle(.primary)
                            .frame(width: PaneSafariBar.circleSize, height: PaneSafariBar.circleSize)
                            .glassControl(.circle)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Back")

                    ArtifactCapsuleMenu(
                        sessionID: sessionID,
                        relPath: relPath,
                        height: PaneSafariBar.circleSize,
                        fontSize: 15,
                        fillWidth: true,
                        onSelect: { next in
                            let resolvedSID = nav.resolvedArtifactSessionID(sessionID)
                            let normalizedNext = PaneTab.normalizedArtifactPath(next)
                            nav.recordPaneTab(.artifact(sessionID: resolvedSID, relPath: normalizedNext), in: effectiveScope)
                            nav.phoneReplaceTop(.artifact(normalizedNext, sessionID: resolvedSID))
                        },
                        onReload: { reloadTrigger += 1 },
                        onClose: nil
                    )

                    Button {
                        reloadTrigger += 1
                    } label: {
                        Image(systemName: "arrow.clockwise")
                            .font(.system(size: PaneSafariBar.iconSize, weight: .semibold))
                            .foregroundStyle(.primary)
                            .frame(width: PaneSafariBar.circleSize, height: PaneSafariBar.circleSize)
                            .glassControl(.circle)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Reload")
                }
            }
            .padding(.horizontal, MembersView.topBarHorizontalPad)
            .padding(.top, MembersView.topBarTopPad)
            .padding(.bottom, MembersView.topBarBottomPad)
            .frame(height: MembersView.topBarHeight)
        }
        .background(Color.paper)
    }
}
