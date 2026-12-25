#if os(macOS)
import AgentixCore
import AppKit
import SwiftUI
import WebKit

extension BugReport {
    /// Takes the picture and the logs now, then opens the sheet over the front window (on top of
    /// any sheet already open there).
    static func begin(model: AppModel, nav: Nav?) {
        guard model.bugDraft == nil, !BugReportPresenter.shared.isActive else { return }
        let started = CACurrentMediaTime()
        let t = Date().timeIntervalSince1970
        let window = contentWindow()
        let image = window.flatMap(screenshot)
        let shotMs = (CACurrentMediaTime() - started) * 1000
        var context: [String: Any] = [
            "chat": nav?.current ?? NSNull(),
            "focused": nav?.focusedSessionID ?? NSNull(),
            "page": nav?.page.map { "\($0)" } ?? NSNull(),
            "drawer": nav.map { "\($0.drawer)" } ?? "none",
            "pane": nav.map { "\($0.pane)" } ?? "none",
            "connected": model.connected,
            "footprint_mb": footprintMB(),
            "screenshot_ms": (shotMs * 10).rounded() / 10,
            "sessions": model.sessions.count,
            "working": model.sessions.filter(\.working).map(\.id),
            "first_responder": window?.firstResponder.map { String(describing: type(of: $0)) } ?? "",
            "presented": sheetChain(of: window),
            "responder_in": nav.map { n in
                n.rootHost.webView.containsFirstResponder ? "main"
                    : n.loadedPaneHost?.webView.containsFirstResponder == true ? "pane" : "other"
            } ?? "other",
        ]
        if let window {
            let size = window.contentLayoutRect.size
            context["window"] = [size.width, size.height]
            context["safe"] = [window.frame.height - size.height, 0, 0, 0]
            context["scale"] = window.backingScaleFactor
        }
        let draft = BugDraft(t: t, image: image, app: Trace.recent(Self.window + 5, until: t), context: context)
        // The pages' rings are read now too, before the sheet adds its own events.
        let pages = watchedWebViews()
        draft.webReady = Task { @MainActor [weak window] in
            var out: [[String: Any]] = []
            for webView in pages {
                let raw = try? await webView.evaluateJavaScript("window.SwarmTrace ? SwarmTrace.dump(\(Int(Self.window + 5))) : null")
                var page: [String: Any] = ["name": watchedName(webView), "visible": webView.window != nil && webView.alphaValue > 0]
                if let s = raw as? String, let obj = try? JSONSerialization.jsonObject(with: Data(s.utf8)) {
                    page["trace"] = obj
                } else {
                    page["trace"] = NSNull()
                }
                out.append(page)
            }
            draft.web = out
            if let image, let window {
                // A web view's content is drawn outside the app's layers: paste in each page's own snapshot.
                let visible = pages.filter { $0.window === window && !$0.isHiddenOrHasHiddenAncestor && $0.alphaValue > 0 }
                let filled = await pastePages(image, window: window, pages: visible)
                draft.fullImage = filled
                draft.previewImage = filled
            }
        }
        if let image { draft.previewImage = image }
        Trace.log("bug_report_open", ["screenshot_ms": shotMs])
        model.bugDraft = draft
        BugReportPresenter.shared.present(draft: draft, model: model, sourceWindow: window)
    }

    /// The active top-level window (Settings or chat), falling back to the main/front chat window.
    static func contentWindow() -> NSWindow? {
        if let key = NSApp.keyWindow {
            var root = key
            while let parent = root.sheetParent { root = parent }
            if root.canBecomeMain { return root }
        }
        return NSApp.mainWindow ?? MacWindows.chatWindows.first
    }

    /// The sheets open over `window`, outermost last.
    private static func sheetChain(of window: NSWindow?) -> [String] {
        var out: [String] = []
        var sheet = window?.attachedSheet
        while let s = sheet {
            out.append(s.title.isEmpty ? String(describing: type(of: s.contentViewController ?? NSViewController())) : s.title)
            sheet = s.attachedSheet
        }
        return out
    }

    /// The window's content as the app draws it (its layer tree, 1x for a wide window). Web views
    /// come out blank here and are pasted in afterwards (`pastePages`).
    private static func screenshot(_ window: NSWindow) -> NSImage? {
        guard let view = window.contentView, view.bounds.width > 0, view.bounds.height > 0 else { return nil }
        if view.layer == nil { view.wantsLayer = true }
        guard let layer = view.layer else { return nil }
        let scale = view.bounds.width > 1400 ? 1 : min(window.backingScaleFactor, 2)
        let width = Int(view.bounds.width * scale), height = Int(view.bounds.height * scale)
        guard width > 0, height > 0,
              let ctx = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
                                  space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
        else { return nil }
        ctx.setFillColor(NSColor.windowBackgroundColor.cgColor)
        ctx.fill(CGRect(x: 0, y: 0, width: width, height: height))
        ctx.scaleBy(x: scale, y: scale)
        if view.isFlipped {
            ctx.translateBy(x: 0, y: view.bounds.height)
            ctx.scaleBy(x: 1, y: -1)
        }
        layer.render(in: ctx)
        guard let cg = ctx.makeImage() else { return nil }
        return NSImage(cgImage: cg, size: view.bounds.size)
    }

    /// Draws each visible page's own snapshot over its place in the window picture.
    private static func pastePages(_ image: NSImage, window: NSWindow, pages: [WKWebView]) async -> NSImage {
        guard let content = window.contentView else { return image }
        var pastes: [(rect: CGRect, image: CGImage)] = []
        for page in pages {
            // In the content view's bottom-left based coordinates, which is how the picture is drawn.
            var rect = page.convert(page.bounds, to: nil).intersection(content.bounds)
            guard rect.width > 20, rect.height > 20 else { continue }
            rect.origin.y = max(0, rect.origin.y)
            let config = WKSnapshotConfiguration()
            config.afterScreenUpdates = false
            if let shot = try? await page.takeSnapshot(configuration: config), let shotCG = shot.cgImage {
                pastes.append((rect: rect, image: shotCG))
            }
        }
        Trace.log("bug_report_pasted", ["pages": pastes.count])
        guard !pastes.isEmpty, let baseCG = image.cgImage,
              let composited = BugReportScreenshotCompositor.composite(base: baseCG, pointSize: image.size, overlays: pastes)
        else { return image }
        return NSImage(cgImage: composited, size: image.size)
    }
}

/// Presents `BugReportSheet` as a sheet over the front window (stacked on a sheet already open
/// there) and guarantees `model.bugDraft` never gets stuck on any close path.
@MainActor
final class BugReportPresenter {
    static let shared = BugReportPresenter()

    private var state = BugReportPresentationState()
    private var activeDraft: BugDraft?
    private weak var model: AppModel?
    private var sheet: NSWindow?
    private weak var parent: NSWindow?

    var isActive: Bool { state.isActive }

    func sync(draft: BugDraft?, model: AppModel) {
        if let draft {
            if state.currentDraftID != draft.id {
                present(draft: draft, model: model, sourceWindow: nil)
            }
        } else if state.isActive {
            dismiss(draftID: nil)
        }
    }

    func present(draft: BugDraft, model: AppModel, sourceWindow: NSWindow?) {
        guard state.begin(draftID: draft.id) else { return }
        activeDraft = draft
        self.model = model
        var host = sourceWindow ?? BugReport.contentWindow()
        while let attached = host?.attachedSheet { host = attached }
        guard let host else {
            if state.failPresentation(draftID: draft.id) { cleanup(draftID: draft.id) }
            return
        }
        let draftID = draft.id
        let controller = NSHostingController(rootView: BugReportSheet(draft: draft) { [weak self] in
            self?.dismiss(draftID: draftID)
        }.environment(model))
        let sheet = NSWindow(contentViewController: controller)
        sheet.styleMask.insert(.fullSizeContentView)
        sheet.titleVisibility = .hidden
        sheet.titlebarAppearsTransparent = true
        sheet.isMovableByWindowBackground = true
        for btn: NSWindow.ButtonType in [.closeButton, .miniaturizeButton, .zoomButton] {
            sheet.standardWindowButton(btn)?.isHidden = true
        }
        sheet.setContentSize(CGSize(width: 556, height: 590))
        self.sheet = sheet
        parent = host
        host.beginSheet(sheet) { [weak self] _ in
            self?.finishDismiss(draftID: draftID)
        }
        if case .dismissNow = state.markPresented(draftID: draftID) { endSheet() }
    }

    func dismiss(draftID: UUID?) {
        switch state.requestDismiss(draftID: draftID) {
        case .noop, .waitForPresentCompletion:
            return
        case .cancelImmediately:
            cleanup(draftID: draftID ?? activeDraft?.id)
        case .dismissUIKit:
            endSheet()
        }
    }

    private func endSheet() {
        guard let sheet, let parent else {
            if let id = activeDraft?.id { finishDismiss(draftID: id) }
            return
        }
        parent.endSheet(sheet)
    }

    private func finishDismiss(draftID: UUID) {
        guard state.finishDismiss(draftID: draftID) else { return }
        cleanup(draftID: draftID)
    }

    private func cleanup(draftID: UUID?) {
        sheet = nil
        parent = nil
        activeDraft = nil
        if let draftID {
            if model?.bugDraft?.id == draftID { model?.bugDraft = nil }
        } else {
            model?.bugDraft = nil
        }
    }
}
#endif
