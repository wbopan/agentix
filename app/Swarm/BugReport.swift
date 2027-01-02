import AgentixCore
import Foundation
import ObjectiveC
import SwiftUI
#if os(macOS)
import AppKit
#else
import UIKit
#endif
import WebKit
#if os(iOS)
import CoreMotion
#endif

/// The app's flight recorder: every telemetry event plus dense probes (keyboard frames, web view
/// frames, requests, stream events, bridge messages, voice states) kept in memory only, the last
/// minute at most. Nothing here is uploaded on its own: a bug report (`BugReport`) takes the last
/// seconds of it, with the same window from both web views (`Web/trace.js`), swarmd and the runner.
enum Trace {
    /// One shared ring; `log` is called from any thread.
    private final class Ring: @unchecked Sendable {
        let lock = NSLock()
        var items: [(t: Double, kind: String, data: [String: Any])?] = Array(repeating: nil, count: Trace.capacity)
        var next = 0
    }
    static let capacity = 4000
    private static let ring = Ring()

    static func log(_ kind: String, _ data: [String: Any] = [:]) {
        let t = Date().timeIntervalSince1970
        ring.lock.lock()
        ring.items[ring.next] = (t, kind, data)
        ring.next = (ring.next + 1) % capacity
        ring.lock.unlock()
    }

    /// The entries of the last `seconds`, oldest first, ready for JSON.
    static func recent(_ seconds: Double, until end: Double = Date().timeIntervalSince1970) -> [[String: Any]] {
        let from = end - seconds
        ring.lock.lock()
        let items = ring.items, start = ring.next
        ring.lock.unlock()
        var out: [[String: Any]] = []
        for i in 0..<capacity {
            guard let e = items[(start + i) % capacity], e.t >= from, e.t <= end + 1 else { continue }
            var row = e.data.mapValues(jsonSafe)
            row["t"] = (e.t * 1000).rounded() / 1000
            row["kind"] = e.kind
            out.append(row)
        }
        return out
    }

    private static func jsonSafe(_ v: Any) -> Any {
        switch v {
        case is String, is Bool, is Int, is NSNull: return v
        case let d as Double: return d.isFinite ? (d * 10).rounded() / 10 : 0
        case let f as CGFloat: return Double(f).isFinite ? (Double(f) * 10).rounded() / 10 : 0
        case let r as CGRect: return [r.minX, r.minY, r.width, r.height].map { ($0 * 10).rounded() / 10 }
        case let s as CGSize: return [s.width, s.height]
#if os(iOS)
        case let i as UIEdgeInsets: return [i.top, i.left, i.bottom, i.right]
#else
        case let i as NSEdgeInsets: return [i.top, i.left, i.bottom, i.right]
#endif
        case let a as [Any]: return a.map(jsonSafe)
        case let m as [String: Any]: return m.mapValues(jsonSafe)
        default: return String(describing: v)
        }
    }

#if os(iOS)
    /// Every touch and key press the app gets, at the one place they all pass (`UIWindow.sendEvent`): what was hit
    /// and when. Moves and hovers are left out; the pages record their own detail (`trace.js`).
    @MainActor private static func watchInput() {
        guard let original = class_getInstanceMethod(UIWindow.self, #selector(UIWindow.sendEvent(_:))),
              let traced = class_getInstanceMethod(UIWindow.self, #selector(UIWindow.swarmTracedSendEvent(_:))) else { return }
        method_exchangeImplementations(original, traced)
    }

    @MainActor static func input(_ event: UIEvent, in window: UIWindow) {
        if event.type == .touches, let touches = event.allTouches {
            for touch in touches where touch.phase == .began || touch.phase == .ended || touch.phase == .cancelled {
                let p = touch.location(in: window)
                var data: [String: Any] = ["phase": touch.phase == .began ? "began" : touch.phase == .ended ? "ended" : "cancelled",
                                           "x": Int(p.x), "y": Int(p.y), "type": touch.type == .indirectPointer ? "pointer" : "touch"]
                if touch.phase == .began {
                    data["view"] = touch.view.map { String(describing: type(of: $0)) } ?? ""
                    if touch.tapCount > 1 { data["taps"] = touch.tapCount }
                }
                Trace.log("touch", data)
            }
        } else if event.type == .presses, let presses = (event as? UIPressesEvent)?.allPresses {
            for press in presses where press.phase == .began {
                guard let key = press.key else { continue }
                let named = key.charactersIgnoringModifiers.count != 1 || key.modifierFlags.contains(.command) || key.modifierFlags.contains(.control)
                Trace.log("native_key", ["key": named ? key.charactersIgnoringModifiers : "char", "code": key.keyCode.rawValue,
                                         "mods": Int(key.modifierFlags.rawValue & 0x1F0000)])
            }
        }
    }

    /// System events no single screen owns: the app's life cycle, the keyboard, memory warnings.
    @MainActor static func start() {
        watchInput()
        // A shake files a bug report (`ShakeMonitor`); iOS would otherwise also offer Undo Typing for the field in focus.
        UIApplication.shared.applicationSupportsShakeToEdit = false
#if os(iOS)
        ShakeMonitor.shared.start()
#endif
        let center = NotificationCenter.default
        let plain: [(Notification.Name, String)] = [
            (UIApplication.didBecomeActiveNotification, "app_active"),
            (UIApplication.willResignActiveNotification, "app_resign"),
            (UIApplication.didEnterBackgroundNotification, "app_background"),
            (UIApplication.willEnterForegroundNotification, "app_foreground"),
            (UIApplication.didReceiveMemoryWarningNotification, "memory_warning"),
        ]
        for (name, kind) in plain {
            center.addObserver(forName: name, object: nil, queue: .main) { _ in
                Trace.log(kind, kind == "memory_warning" ? ["footprint_mb": BugReport.footprintMB()] : [:])
            }
        }
        let keyboard: [(Notification.Name, String)] = [
            (UIResponder.keyboardWillShowNotification, "will_show"),
            (UIResponder.keyboardWillHideNotification, "will_hide"),
            (UIResponder.keyboardWillChangeFrameNotification, "will_change"),
            (UIResponder.keyboardDidHideNotification, "did_hide"),
        ]
        for (name, phase) in keyboard {
            center.addObserver(forName: name, object: nil, queue: .main) { note in
                let info = note.userInfo ?? [:]
                let end = (info[UIResponder.keyboardFrameEndUserInfoKey] as? NSValue)?.cgRectValue ?? .zero
                let duration = info[UIResponder.keyboardAnimationDurationUserInfoKey] as? Double ?? 0
                let local = info[UIResponder.keyboardIsLocalUserInfoKey] as? Bool ?? true
                MainActor.assumeIsolated {
                    let window = BugReport.keyWindow()
                    Trace.log("keyboard", ["phase": phase, "end": end, "duration": duration, "local": local,
                                           "window": window?.bounds.size ?? .zero,
                                           "safe": window?.safeAreaInsets ?? .zero])
                }
            }
        }
    }
#else
    /// Every click and key press the app gets (a local event monitor): what was hit and when.
    /// Moves and hovers are left out; the pages record their own detail (`trace.js`).
    @MainActor private static var inputMonitor: Any?

    /// System events no single screen owns: the app's life cycle and memory pressure.
    @MainActor static func start() {
        if inputMonitor == nil {
            inputMonitor = NSEvent.addLocalMonitorForEvents(matching: [.leftMouseDown, .leftMouseUp, .rightMouseDown, .keyDown]) { event in
                MainActor.assumeIsolated { input(event) }
                return event
            }
        }
        let center = NotificationCenter.default
        let plain: [(Notification.Name, String)] = [
            (NSApplication.didBecomeActiveNotification, "app_active"),
            (NSApplication.willResignActiveNotification, "app_resign"),
            (NSApplication.didHideNotification, "app_background"),
            (NSApplication.didUnhideNotification, "app_foreground"),
            (PlatformApp.didReceiveMemoryWarning, "memory_warning"),
        ]
        for (name, kind) in plain {
            center.addObserver(forName: name, object: nil, queue: .main) { _ in
                Trace.log(kind, kind == "memory_warning" ? ["footprint_mb": BugReport.footprintMB()] : [:])
            }
        }
    }

    @MainActor private static func input(_ event: NSEvent) {
        switch event.type {
        case .leftMouseDown, .leftMouseUp, .rightMouseDown:
            let p = event.locationInWindow
            // A system sheet can deliver a pointer event without usable window coordinates.
            guard let x = Int(exactly: p.x.rounded(.towardZero)),
                  let y = Int(exactly: p.y.rounded(.towardZero)) else { return }
            var data: [String: Any] = ["phase": event.type == .leftMouseUp ? "ended" : "began",
                                       "x": x, "y": y, "type": "pointer"]
            if event.type != .leftMouseUp {
                if let hit = event.window?.contentView?.hitTest(p) { data["view"] = String(describing: type(of: hit)) }
                if event.clickCount > 1 { data["taps"] = event.clickCount }
            }
            Trace.log("touch", data)
        case .keyDown:
            let chars = event.charactersIgnoringModifiers ?? ""
            let named = chars.count != 1 || event.modifierFlags.contains(.command) || event.modifierFlags.contains(.control)
            Trace.log("native_key", ["key": named ? chars : "char", "code": Int(event.keyCode),
                                     "mods": Int(event.modifierFlags.rawValue & 0x1F0000)])
        default:
            break
        }
    }
#endif
}

// MARK: Report

/// What a report carries, taken the moment it is asked for: the window as it was and the last
/// 15 seconds of every log. The sheet only adds a note.
@MainActor @Observable
final class BugDraft: Identifiable {
    let id = UUID()
    let t: Double
    /// Aspect ratio (w / h) of the captured window so the preview slot keeps a fixed height before the
    /// off-thread thumbnail arrives (DESIGN.md: nothing moves without a reason).
    let imageAspect: CGFloat?
    /// Downsampled preview thumbnail shown in the sheet (never the full 2560px bitmap).
    var previewImage: PlatformImage?
    /// Full-resolution image kept only for upload, updated if `fillBlankPages` pastes web snapshots.
    @ObservationIgnored var fullImage: PlatformImage?
    /// Kept out of `@Observable` tracking: typing in `BugNoteField` never invalidates `BugReportSheet.body`.
    @ObservationIgnored var note = ""
    var sending = false
    var error: String?
    @ObservationIgnored let app: [[String: Any]]
    @ObservationIgnored let context: [String: Any]
    @ObservationIgnored var web: [[String: Any]] = []
    @ObservationIgnored var webReady: Task<Void, Never>?

    init(t: Double, image: PlatformImage?, app: [[String: Any]], context: [String: Any]) {
        self.t = t
        self.fullImage = image
        if let s = image?.size, s.width > 0, s.height > 0 {
            self.imageAspect = s.width / s.height
        } else {
            self.imageAspect = nil
        }
        self.app = app
        self.context = context
    }
}

@MainActor
enum BugReport {
    static let window: Double = 15

    /// Pages that keep a `SwarmTrace` ring (chat pages, Wiki and Environment), by name.
    private static let webViews = NSMapTable<WKWebView, NSString>.weakToStrongObjects()

    static func watch(_ webView: WKWebView, name: String) {
        webViews.setObject(name as NSString, forKey: webView)
    }

    /// The pages being watched, and the name each was watched under.
    static func watchedWebViews() -> [WKWebView] {
        webViews.keyEnumerator().allObjects.compactMap { $0 as? WKWebView }
    }

    static func watchedName(_ webView: WKWebView) -> String {
        webViews.object(forKey: webView).map(String.init) ?? "page"
    }

#if os(iOS)
    static func keyWindow() -> UIWindow? {
        contentWindow()
    }

    /// The active app content window (never the bug-report overlay window itself).
    static func contentWindow() -> UIWindow? {
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        let active = scenes.filter { $0.activationState == .foregroundActive }
        for scene in active + scenes {
            if let key = scene.keyWindow, !key.isHidden, !isOverlayWindow(key), key.rootViewController != nil {
                return key
            }
            if let normal = scene.windows.first(where: {
                !$0.isHidden && !isOverlayWindow($0) && $0.windowLevel == .normal && $0.rootViewController != nil
            }) {
                return normal
            }
            if let any = scene.windows.first(where: {
                !$0.isHidden && !isOverlayWindow($0) && $0.rootViewController != nil
            }) {
                return any
            }
        }
        return nil
    }

    static func isOverlayWindow(_ window: UIWindow) -> Bool {
#if os(iOS)
        return window is BugReportOverlayWindow
#else
        return false
#endif
    }

    /// The class of whatever has the keyboard focus now.
    private static func firstResponder() -> String {
        UIResponder.swarmFound = nil
        UIApplication.shared.sendAction(#selector(UIResponder.swarmReportFirstResponder), to: nil, from: nil, for: nil)
        defer { UIResponder.swarmFound = nil }
        return UIResponder.swarmFound.map { String(describing: type(of: $0)) } ?? ""
    }

    /// What is presented over `window`, outermost last (a sheet, an alert, a cover).
    private static func presentedChain(in window: UIWindow?) -> [String] {
        var out: [String] = []
        var vc = window?.rootViewController?.presentedViewController
        while let v = vc {
            out.append(String(describing: type(of: v)))
            vc = v.presentedViewController
        }
        return out
    }

    /// Outermost non-dismissing controller presented on `window`, or `window.rootViewController`.
    private static func topPresentedController(in window: UIWindow?) -> UIViewController? {
        guard var top = window?.rootViewController else { return nil }
        while let next = top.presentedViewController, !next.isBeingDismissed {
            top = next
        }
        return top
    }
#endif

    nonisolated static func footprintMB() -> Double {
        var info = task_vm_info_data_t()
        var count = mach_msg_type_number_t(MemoryLayout<task_vm_info_data_t>.size / MemoryLayout<natural_t>.size)
        let kr = withUnsafeMutablePointer(to: &info) {
            $0.withMemoryRebound(to: integer_t.self, capacity: Int(count)) { task_info(mach_task_self_, task_flavor_t(TASK_VM_INFO), $0, &count) }
        }
        return kr == KERN_SUCCESS ? (Double(info.phys_footprint) / 1_048_576 * 10).rounded() / 10 : 0
    }

#if os(iOS)
    /// Takes the picture and the logs now, then opens the sheet above whatever is on screen.
    static func begin(model: AppModel, nav: Nav?) {
        guard model.bugDraft == nil, !BugReportPresenter.shared.isActive else { return }
        let started = CACurrentMediaTime()
        let t = Date().timeIntervalSince1970
        let capturedWindow = contentWindow()
        let topVC = topPresentedController(in: capturedWindow)
        let hasActiveModal = topVC != nil && topVC !== capturedWindow?.rootViewController
        let image = screenshot(window: capturedWindow, topPresented: topVC)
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
            "first_responder": firstResponder(),
            "presented": presentedChain(in: capturedWindow),
            "responder_in": nav.map { n in
                n.rootHost.webView.containsFirstResponder ? "main"
                    : n.loadedPaneHost?.webView.containsFirstResponder == true ? "pane" : "other"
            } ?? "other",
        ]
        if let w = capturedWindow {
            context["window"] = [w.bounds.width, w.bounds.height]
            context["safe"] = [w.safeAreaInsets.top, w.safeAreaInsets.left, w.safeAreaInsets.bottom, w.safeAreaInsets.right]
            context["scale"] = w.screen.scale
        }
        let draft = BugDraft(t: t, image: image, app: Trace.recent(window + 5, until: t), context: context)
        // Generate the sheet's downsampled preview thumbnail off the main thread immediately.
        if let image {
            Task { @MainActor in
                if let thumb = await makePreview(image), draft.previewImage == nil {
                    draft.previewImage = thumb
                }
            }
        }
        // The pages' rings are read now too, before the sheet adds its own events.
        let pages = webViews.keyEnumerator().allObjects.compactMap { $0 as? WKWebView }
        draft.webReady = Task { @MainActor [weak capturedWindow, weak topVC] in
            var out: [[String: Any]] = []
            for webView in pages {
                let name = webViews.object(forKey: webView).map(String.init) ?? "page"
                let raw = try? await webView.evaluateJavaScript("window.SwarmTrace ? SwarmTrace.dump(\(Int(window + 5))) : null")
                var page: [String: Any] = ["name": name, "visible": webView.window != nil && webView.alpha > 0]
                if let s = raw as? String, let obj = try? JSONSerialization.jsonObject(with: Data(s.utf8)) {
                    page["trace"] = obj
                } else {
                    page["trace"] = NSNull()
                }
                out.append(page)
            }
            draft.web = out
            if let image, let window = capturedWindow {
                let topView = topVC?.viewIfLoaded
                let visiblePages = pages.filter { page in
                    guard page.window === window, !page.isHidden, page.alpha > 0 else { return false }
                    let inTopSubtree = topView.map { page.isDescendant(of: $0) } ?? false
                    return BugReportPresentationPolicy.shouldCaptureWebView(
                        inTopPresentedSubtree: inTopSubtree,
                        hasActiveModal: hasActiveModal
                    )
                }
                let filled = await fillBlankPages(image, window: window, pages: visiblePages)
                draft.fullImage = filled
                if filled !== image || draft.previewImage == nil {
                    draft.previewImage = await makePreview(filled) ?? filled
                }
            }
        }
        Trace.log("bug_report_open", ["screenshot_ms": shotMs])
        model.bugDraft = draft
        BugReportPresenter.shared.present(draft: draft, model: model, sourceWindow: capturedWindow)
    }

    /// Downsamples the captured window image off the main thread for display in the 300 pt preview box.
    private static func makePreview(_ image: UIImage) async -> UIImage? {
        let size = image.size
        guard size.width > 0, size.height > 0 else { return image }
        let maxW: CGFloat = 1040, maxH: CGFloat = 600
        let factor = min(1, min(maxW / (size.width * image.scale), maxH / (size.height * image.scale)))
        let target = CGSize(width: max(1, (size.width * image.scale * factor).rounded()),
                            height: max(1, (size.height * image.scale * factor).rounded()))
        return await image.byPreparingThumbnail(ofSize: target)
    }

    /// The window as it shows, including any active `.sheet` / `.fullScreenCover` (compositing a
    /// separate modal `UIWindow` if UIKit hosted the active sheet outside `window`).
    /// (The window server's picture of it, `MotionProbe.windowImage`, came back as an empty frame
    /// with only the traffic lights on the user's Mac, 2026-12-02.) A wide Mac window is taken at 1x.
    private static func screenshot(window: UIWindow?, topPresented: UIViewController?) -> UIImage? {
        guard let window else { return nil }
        let format = UIGraphicsImageRendererFormat()
        format.scale = window.bounds.width > 1400 ? 1 : min(window.screen.scale, 2)
        let modalWindow: UIWindow? = {
            guard let w = topPresented?.viewIfLoaded?.window,
                  w !== window,
                  !w.isHidden,
                  w.alpha > 0,
                  w.bounds.width > 0,
                  w.bounds.height > 0,
                  !isOverlayWindow(w)
            else { return nil }
            return w
        }()
        return UIGraphicsImageRenderer(bounds: window.bounds, format: format).image { _ in
            // With pending updates committed first: otherwise a web view can come out black (iPad, 2026-12-02).
            window.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
            if let modalWindow {
                let converted = modalWindow.convert(modalWindow.bounds, to: window)
                let targetRect: CGRect
                if converted.width > 0, converted.height > 0, window.bounds.intersects(converted) {
                    targetRect = converted
                } else {
                    let size = CGSize(width: min(modalWindow.bounds.width, window.bounds.width),
                                      height: min(modalWindow.bounds.height, window.bounds.height))
                    targetRect = CGRect(
                        x: ((window.bounds.width - size.width) / 2).rounded(),
                        y: ((window.bounds.height - size.height) / 2).rounded(),
                        width: size.width,
                        height: size.height
                    )
                }
                modalWindow.drawHierarchy(in: targetRect, afterScreenUpdates: true)
            }
        }
    }

    /// `drawHierarchy` can leave a web view's content out (black on the iPad, blank on the Mac). Where a page's area of
    /// the picture is one flat color, the page's own snapshot is pasted in. Pixel inspection and compositing run off
    /// the main thread so they never stall typing while the sheet opens.
    private static func fillBlankPages(_ image: UIImage, window: UIWindow, pages: [WKWebView]) async -> UIImage {
        let candidates: [(WKWebView, CGRect)] = pages.compactMap { page in
            let rect = page.convert(page.bounds, to: window).intersection(window.bounds)
            return (rect.width > 20 && rect.height > 20) ? (page, rect) : nil
        }
        guard !candidates.isEmpty, let cg = image.cgImage else { return image }
        let scale = image.scale
        let rects = candidates.map(\.1)
        let flatFlags = await Task.detached(priority: .userInitiated) {
            rects.map { isFlat(cg, scale: scale, rect: $0) }
        }.value
        var pastes: [(CGRect, UIImage)] = []
        for ((page, rect), flat) in zip(candidates, flatFlags) where flat {
            let config = WKSnapshotConfiguration()
            config.afterScreenUpdates = false
            if let shot = try? await page.takeSnapshot(configuration: config) { pastes.append((rect, shot)) }
        }
        Trace.log("bug_report_pasted", ["pages": pastes.count])
        guard !pastes.isEmpty else { return image }
        return await Task.detached(priority: .userInitiated) {
            let format = UIGraphicsImageRendererFormat()
            format.scale = image.scale
            return UIGraphicsImageRenderer(size: image.size, format: format).image { _ in
                image.draw(at: .zero)
                for (rect, shot) in pastes { shot.draw(in: rect) }
            }
        }.value
    }
#endif

    /// Whether `rect` (in points) of `cg` is a single color: drawn down to 12x12 pixels, every channel within 4.
    nonisolated private static func isFlat(_ cg: CGImage, scale s: CGFloat, rect: CGRect) -> Bool {
        let crop = CGRect(x: rect.minX * s, y: rect.minY * s, width: rect.width * s, height: rect.height * s).integral
        guard let part = cg.cropping(to: crop) else { return false }
        let n = 12
        var px = [UInt8](repeating: 0, count: n * n * 4)
        let drawn = px.withUnsafeMutableBytes { buf -> Bool in
            guard let ctx = CGContext(data: buf.baseAddress, width: n, height: n, bitsPerComponent: 8, bytesPerRow: n * 4,
                                      space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
            else { return false }
            ctx.interpolationQuality = .low
            ctx.draw(part, in: CGRect(x: 0, y: 0, width: n, height: n))
            return true
        }
        guard drawn else { return false }
        for c in 0..<4 {
            var lo = UInt8.max, hi = UInt8.min
            for i in stride(from: c, to: px.count, by: 4) { lo = min(lo, px[i]); hi = max(hi, px[i]) }
            if hi - lo > 4 { return false }
        }
        return true
    }

    static func send(_ draft: BugDraft, model: AppModel) async -> Bool {
        draft.sending = true
        draft.error = nil
        await draft.webReady?.value
        let build = Int(Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "") ?? 0
        var body: [String: Any] = [
            "t": draft.t, "device": Telemetry.device, "build": build, "note": draft.note,
            "system": ProcessInfo.processInfo.operatingSystemVersionString, "context": draft.context, "app": draft.app, "web": draft.web,
        ]
        do {
            if let image = draft.fullImage {
#if os(macOS)
                let jpeg: Data?
                if let cg = image.cgImage {
                    jpeg = await Task.detached(priority: .userInitiated) {
                        PlatformImage.jpegData(of: cg, compressionQuality: 0.7)
                    }.value
                } else {
                    jpeg = nil
                }
#else
                let jpeg = await Task.detached(priority: .userInitiated) { image.jpegData(compressionQuality: 0.7) }.value
#endif
                if let jpeg { body["screenshot"] = jpeg.base64EncodedString() }
            }
            let data = try await Task.detached(priority: .userInitiated) { [body = Box(body)] in
                try JSONSerialization.data(withJSONObject: body.value)
            }.value
            _ = try await model.api.postRaw("/v1/reports", body: data, timeout: 60)
            draft.sending = false
            return true
        } catch {
            draft.sending = false
            draft.error = "\(error.localizedDescription)"
            return false
        }
    }

    private struct Box: @unchecked Sendable {
        let value: [String: Any]
        init(_ value: [String: Any]) { self.value = value }
    }
}

#if os(iOS)
extension UIWindow {
    /// Swapped with `sendEvent(_:)` by `Trace.watchInput`: calling it calls the original.
    @objc dynamic func swarmTracedSendEvent(_ event: UIEvent) {
        Trace.input(event, in: self)
        TranscriptTap.handle(event, in: self)
        swarmTracedSendEvent(event)
    }
}

extension UIResponder {
    nonisolated(unsafe) static var swarmFound: UIResponder?
    @objc func swarmReportFirstResponder() { UIResponder.swarmFound = self }
}
#endif

// MARK: Shake

extension Notification.Name {
    static let deviceShaken = Notification.Name("dev.agentix.deviceShaken")
}

#if os(iOS)
/// A deliberate shake opens a bug report on iPhone and iPad (`RootView`; the Mac has ⇧⌘B and the Help menu).
/// UIKit's `.motionShake` fired on a phone slipped into a pocket, so this reads the
/// accelerometer at 30 Hz, only while the app is in front and no report sheet is open, and lets
/// `ShakeDetector` decide. The proximity sensor is left alone: turning it on blanks the screen whenever
/// something passes over the earpiece.
@MainActor
final class ShakeMonitor {
    static let shared = ShakeMonitor()
    private let motion = CMMotionManager()
    private var detector = ShakeDetector()
    private var foreground = false
    private var listening = false
    /// The report sheet is open (`RootView`). When it closes the detector settles again before it listens.
    var paused = false { didSet { if paused != oldValue { update() } } }

    func start() {
        guard motion.isDeviceMotionAvailable else { return }
        motion.deviceMotionUpdateInterval = 1.0 / 30
        let center = NotificationCenter.default
        center.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main) { _ in
            MainActor.assumeIsolated { ShakeMonitor.shared.setForeground(true) }
        }
        center.addObserver(forName: UIApplication.willResignActiveNotification, object: nil, queue: .main) { _ in
            MainActor.assumeIsolated { ShakeMonitor.shared.setForeground(false) }
        }
        center.addObserver(forName: UserDefaults.didChangeNotification, object: nil, queue: .main) { _ in
            MainActor.assumeIsolated { ShakeMonitor.shared.update() }
        }
        setForeground(UIApplication.shared.applicationState == .active)
    }

    private func setForeground(_ on: Bool) {
        foreground = on
        update()
    }

    private func update() {
        let userEnabled = Prefs.bool(Prefs.shakeToReportBug, default: SettingsDefaults.shakeToReportBug)
        let listen = userEnabled && foreground && !paused && motion.isDeviceMotionAvailable
        guard listen != listening else { return }
        listening = listen
        if listen {
            detector.arm(at: ProcessInfo.processInfo.systemUptime)
            motion.startDeviceMotionUpdates(to: .main) { data, _ in
                guard let data else { return }
                let a = data.userAcceleration, t = data.timestamp
                MainActor.assumeIsolated { ShakeMonitor.shared.sample(t: t, x: a.x, y: a.y, z: a.z) }
            }
        } else {
            motion.stopDeviceMotionUpdates()
            detector.disarm()
        }
    }

    private func sample(t: Double, x: Double, y: Double, z: Double) {
        guard listening, detector.add(t: t, x: x, y: y, z: z) else { return }
        Haptics.interrupt()
        Trace.log("shake", [:])
        NotificationCenter.default.post(name: .deviceShaken, object: nil)
    }
}
#endif

// MARK: Sheet

#if os(macOS)
/// Native `NSTextView` for the bug report note: keeps IME pre-edit composition and placeholder
/// visibility synchronized without SwiftUI `TextEditor` overlay overlap.
@MainActor
private final class BugNoteNSTextView: NSTextView {
    var onSubmit: (() -> Void)?
    var onCommittedTextSync: ((String) -> Void)?
    private(set) var isProgrammaticUpdate = false
    private var imeUpdateDepth = 0
    private var didAutoFocus = false

    private final class PassThroughLabel: NSTextField {
        override func hitTest(_ point: NSPoint) -> NSView? { nil }
    }

    let placeholderField: NSTextField = {
        let f = PassThroughLabel(labelWithString: "What happened".localized)
        f.textColor = .placeholderTextColor
        f.isEditable = false
        f.isSelectable = false
        f.isBezeled = false
        f.isBordered = false
        f.drawsBackground = false
        f.lineBreakMode = .byTruncatingTail
        f.translatesAutoresizingMaskIntoConstraints = false
        return f
    }()

    func configure() {
        isRichText = false
        importsGraphics = false
        isAutomaticQuoteSubstitutionEnabled = false
        isAutomaticDashSubstitutionEnabled = false
        isAutomaticSpellingCorrectionEnabled = false
        isContinuousSpellCheckingEnabled = false
        writingToolsBehavior = .none
        allowsUndo = true
        drawsBackground = false
        font = .systemFont(ofSize: ui(17))
        textColor = .labelColor
        insertionPointColor = .labelColor
        textContainerInset = NSSize(width: 0, height: 2)
        self.textContainer?.lineFragmentPadding = 2
        if placeholderField.superview == nil {
            placeholderField.font = font
            addSubview(placeholderField)
            NSLayoutConstraint.activate([
                placeholderField.topAnchor.constraint(equalTo: topAnchor, constant: 2),
                placeholderField.leadingAnchor.constraint(equalTo: leadingAnchor),
                placeholderField.trailingAnchor.constraint(lessThanOrEqualTo: trailingAnchor),
            ])
        }
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        guard !didAutoFocus, let win = window else { return }
        didAutoFocus = true
        DispatchQueue.main.async { [weak self, weak win] in
            guard let self, let win, self.window === win else { return }
            if win.firstResponder !== self {
                win.makeFirstResponder(self)
            }
        }
    }

    func setProgrammaticText(_ value: String) {
        isProgrammaticUpdate = true
        imeUpdateDepth += 1
        if hasMarkedText() {
            inputContext?.discardMarkedText()
            if hasMarkedText() {
                unmarkText()
            }
        }
        string = value
        imeUpdateDepth -= 1
        updatePlaceholder()
        isProgrammaticUpdate = false
        let end = (value as NSString).length
        let range = NSRange(location: end, length: 0)
        setSelectedRange(range)
        scrollRangeToVisible(range)
    }

    func updatePlaceholder() {
        guard imeUpdateDepth == 0 else { return }
        let marked = hasMarkedText()
        if !marked, !isProgrammaticUpdate {
            onCommittedTextSync?(string)
        }
        placeholderField.isHidden = !ComposerPlaceholderVisibility.shouldShow(
            text: string,
            hasMarkedText: marked
        )
    }

    override func setMarkedText(_ string: Any, selectedRange: NSRange, replacementRange: NSRange) {
        imeUpdateDepth += 1
        super.setMarkedText(string, selectedRange: selectedRange, replacementRange: replacementRange)
        imeUpdateDepth -= 1
        if imeUpdateDepth == 0 { updatePlaceholder() }
    }

    override func unmarkText() {
        imeUpdateDepth += 1
        super.unmarkText()
        imeUpdateDepth -= 1
        if imeUpdateDepth == 0 { updatePlaceholder() }
    }

    override func insertText(_ string: Any, replacementRange: NSRange) {
        imeUpdateDepth += 1
        super.insertText(string, replacementRange: replacementRange)
        imeUpdateDepth -= 1
        if imeUpdateDepth == 0 { updatePlaceholder() }
    }

    override func doCommand(by selector: Selector) {
        imeUpdateDepth += 1
        super.doCommand(by: selector)
        imeUpdateDepth -= 1
        if imeUpdateDepth == 0 { updatePlaceholder() }
    }

    override func resignFirstResponder() -> Bool {
        imeUpdateDepth += 1
        let ok = super.resignFirstResponder()
        imeUpdateDepth -= 1
        if imeUpdateDepth == 0 { updatePlaceholder() }
        return ok
    }

    override func keyDown(with event: NSEvent) {
        if !hasMarkedText(),
           (event.keyCode == 36 || event.keyCode == 76),
           event.modifierFlags.contains(.command) {
            onSubmit?()
            return
        }
        super.keyDown(with: event)
    }
}

/// The note: native AppKit text view, the cursor already in it. Voice dictation appends through
/// `syncVersion`; typing only writes the draft.
private struct BugNoteField: NSViewRepresentable {
    let draft: BugDraft
    let syncVersion: Int
    let onSubmit: () -> Void

    @MainActor
    final class Coordinator: NSObject, NSTextViewDelegate {
        let draft: BugDraft
        var lastSyncVersion: Int
        init(draft: BugDraft, syncVersion: Int) {
            self.draft = draft
            self.lastSyncVersion = syncVersion
        }
        func textDidChange(_ notification: Notification) {
            guard let tv = notification.object as? BugNoteNSTextView else { return }
            if !tv.isProgrammaticUpdate {
                draft.note = tv.string
            }
            tv.updatePlaceholder()
        }
    }

    func makeCoordinator() -> Coordinator { Coordinator(draft: draft, syncVersion: syncVersion) }

    func makeNSView(context: Context) -> NSScrollView {
        let scroll = NSScrollView(frame: NSRect(x: 0, y: 0, width: 320, height: 112))
        scroll.drawsBackground = false
        scroll.hasVerticalScroller = true
        scroll.hasHorizontalScroller = false
        scroll.autohidesScrollers = true
        scroll.borderType = .noBorder

        let tv = BugNoteNSTextView(frame: NSRect(origin: .zero, size: scroll.contentSize))
        tv.configure()
        tv.delegate = context.coordinator
        tv.isVerticallyResizable = true
        tv.isHorizontallyResizable = false
        tv.minSize = NSSize(width: 0, height: 112)
        tv.maxSize = NSSize(width: CGFloat.greatestFiniteMagnitude, height: CGFloat.greatestFiniteMagnitude)
        tv.autoresizingMask = [.width]
        tv.textContainer?.containerSize = NSSize(width: scroll.contentSize.width, height: CGFloat.greatestFiniteMagnitude)
        tv.textContainer?.widthTracksTextView = true
        tv.onSubmit = onSubmit
        tv.onCommittedTextSync = { [weak draft] committed in
            guard let draft, draft.note != committed else { return }
            draft.note = committed
        }
        tv.setAccessibilityLabel("What happened".localized)
        tv.setProgrammaticText(draft.note)
        scroll.documentView = tv
        return scroll
    }

    func updateNSView(_ scroll: NSScrollView, context: Context) {
        guard let tv = scroll.documentView as? BugNoteNSTextView else { return }
        tv.onSubmit = onSubmit
        if context.coordinator.lastSyncVersion != syncVersion {
            context.coordinator.lastSyncVersion = syncVersion
            tv.setProgrammaticText(draft.note)
        }
    }
}
#else
/// Native `UITextView` for the bug report note: keeps typing and Chinese IME completely inside UIKit
/// instead of SwiftUI `Form`'s self-sizing `TextField(..., axis:.vertical)` cell, which caused 300–440 ms
/// main-thread hangs while typing.
private final class BugNoteTextView: UITextView {
    var onSubmit: (() -> Void)?
    let placeholderLabel: UILabel = {
        let l = UILabel()
        l.text = "What happened".localized
        l.textColor = .placeholderText
        l.isUserInteractionEnabled = false
        l.translatesAutoresizingMaskIntoConstraints = false
        return l
    }()

    override init(frame: CGRect, textContainer: NSTextContainer?) {
        super.init(frame: frame, textContainer: textContainer)
        backgroundColor = .clear
        font = .systemFont(ofSize: ui(17))
        textColor = .label
        textContainerInset = UIEdgeInsets(top: 2, left: 0, bottom: 2, right: 0)
        self.textContainer.lineFragmentPadding = 0
        isScrollEnabled = true
        alwaysBounceVertical = false
        keyboardDismissMode = .interactive
        placeholderLabel.font = font
        addSubview(placeholderLabel)
        NSLayoutConstraint.activate([
            placeholderLabel.topAnchor.constraint(equalTo: topAnchor, constant: 2),
            placeholderLabel.leadingAnchor.constraint(equalTo: leadingAnchor),
            placeholderLabel.trailingAnchor.constraint(lessThanOrEqualTo: trailingAnchor),
        ])
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    override func didMoveToWindow() {
        super.didMoveToWindow()
    }

    override var keyCommands: [UIKeyCommand]? {
        let cmd = UIKeyCommand(input: "\r", modifierFlags: .command, action: #selector(handleCmdReturn))
        cmd.wantsPriorityOverSystemBehavior = true
        return (super.keyCommands ?? []) + [cmd]
    }

    @objc private func handleCmdReturn() {
        onSubmit?()
    }

    func updatePlaceholder() {
        placeholderLabel.isHidden = !ComposerPlaceholderVisibility.shouldShow(
            text: text ?? "",
            hasMarkedText: markedTextRange != nil
        )
    }

    override func setMarkedText(_ markedText: String?, selectedRange: NSRange) {
        super.setMarkedText(markedText, selectedRange: selectedRange)
        updatePlaceholder()
    }

    override func setAttributedMarkedText(_ markedText: NSAttributedString?, selectedRange: NSRange) {
        super.setAttributedMarkedText(markedText, selectedRange: selectedRange)
        updatePlaceholder()
    }

    override func unmarkText() {
        super.unmarkText()
        updatePlaceholder()
    }

    override func insertText(_ text: String) {
        super.insertText(text)
        updatePlaceholder()
    }

    override func deleteBackward() {
        super.deleteBackward()
        updatePlaceholder()
    }

    override func resignFirstResponder() -> Bool {
        let ok = super.resignFirstResponder()
        updatePlaceholder()
        return ok
    }
}

private struct BugNoteField: UIViewRepresentable {
    let draft: BugDraft
    /// Incremented only when voice dictation appends text, so keyboard typing never triggers `updateUIView`.
    let syncVersion: Int
    let onSubmit: () -> Void

    final class Coordinator: NSObject, UITextViewDelegate {
        let draft: BugDraft
        var lastSyncVersion: Int
        init(draft: BugDraft, syncVersion: Int) {
            self.draft = draft
            self.lastSyncVersion = syncVersion
        }
        func textViewDidChange(_ textView: UITextView) {
            draft.note = textView.text ?? ""
            (textView as? BugNoteTextView)?.updatePlaceholder()
        }

        func textViewDidChangeSelection(_ textView: UITextView) {
            (textView as? BugNoteTextView)?.updatePlaceholder()
        }

        func textViewDidEndEditing(_ textView: UITextView) {
            (textView as? BugNoteTextView)?.updatePlaceholder()
        }
    }

    func makeCoordinator() -> Coordinator { Coordinator(draft: draft, syncVersion: syncVersion) }

    func makeUIView(context: Context) -> BugNoteTextView {
        let tv = BugNoteTextView()
        tv.delegate = context.coordinator
        tv.text = draft.note
        tv.onSubmit = onSubmit
        tv.updatePlaceholder()
        tv.accessibilityLabel = "What happened".localized
        return tv
    }

    func updateUIView(_ uiView: BugNoteTextView, context: Context) {
        uiView.onSubmit = onSubmit
        if context.coordinator.lastSyncVersion != syncVersion {
            context.coordinator.lastSyncVersion = syncVersion
            uiView.text = draft.note
            let end = (draft.note as NSString).length
            uiView.selectedRange = NSRange(location: end, length: 0)
            uiView.updatePlaceholder()
        }
    }
}
#endif

private struct BugReportPreview: View {
    let image: PlatformImage?
    let aspect: CGFloat

    var body: some View {
        ZStack {
            Color.clear.aspectRatio(aspect, contentMode: .fit)
            if let image {
                Image(platformImage: image)
                    .resizable()
                    .scaledToFit()
                    .transition(.arrive)
            }
        }
        .animatedSwap(image != nil)
        .frame(maxHeight: 300)
        .clipShape(.rect(cornerRadius: Corner.tile))
        .overlay(RoundedRectangle(cornerRadius: Corner.tile).stroke(Color(.separator), lineWidth: 0.5))
        .frame(maxWidth: .infinity)
        .accessibilityLabel("Screenshot")
    }
}

struct BugReportSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @AppStorage(Prefs.appearance) private var appearance = "system"
    @Bindable var draft: BugDraft
    var onClose: (() -> Void)? = nil
    @State private var voice: VoiceInputController?
    @State private var recording = false
    @State private var heard = ""
    @State private var noteSync = 0

    private static var sendShortcutHint: String? {
#if os(macOS)
        "⌘↩"
#else
        nil
#endif
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                if let aspect = draft.imageAspect {
                    BugReportPreview(image: draft.previewImage, aspect: aspect)
                        .padding(10)
                        .background(Color.paper, in: .rect(cornerRadius: Corner.block))
                        .overlay(
                            RoundedRectangle(cornerRadius: Corner.block, style: .continuous)
                                .strokeBorder(Color.cardHairline, lineWidth: 0.5)
                        )
                }

                VStack(alignment: .leading, spacing: 8) {
                    ZStack(alignment: .bottomTrailing) {
                        BugNoteField(draft: draft, syncVersion: noteSync, onSubmit: submit)
                            .padding(.trailing, ModalMetrics.buttonSize + 10)
                            .frame(minHeight: 112)

                        ModalGlassIconButton(
                            symbol: recording ? "stop.fill" : "mic",
                            label: recording ? "Stop Recording".localized : "Voice Note".localized,
                            activeTint: recording ? Color.red : nil
                        ) {
                            recording ? stopVoice() : startVoice()
                        }
                        .animatedSwap(recording, animation: Motion.quick)
                    }
                    FoldReveal(isExpanded: recording && !heard.isEmpty) {
                        Text(heard)
                            .font(.ui(size: 13))
                            .foregroundStyle(Color.ink2)
                    }
                }
                .padding(12)
                .background(Color.paper, in: .rect(cornerRadius: Corner.block))
                .overlay(
                    RoundedRectangle(cornerRadius: Corner.block, style: .continuous)
                        .strokeBorder(Color.cardHairline, lineWidth: 0.5)
                )

                FoldReveal(isExpanded: draft.error != nil) {
                    if let error = draft.error {
                        Text(error)
                            .font(.ui(size: 12.5))
                            .foregroundStyle(Color.red)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(.horizontal, 12)
                            .padding(.vertical, 10)
                            .background(Color.red.opacity(0.08), in: .rect(cornerRadius: Corner.row))
                    }
                }

                HStack(spacing: 8) {
#if os(macOS)
                    Text("Window screenshot & last 15s app/web logs attached")
#else
                    Text("Screenshot & 15s logs attached")
#endif
                    Spacer(minLength: 8)
                    Text("Private")
                }
                .font(.ui(size: 11.5))
                .foregroundStyle(Color(.tertiaryLabel))
                .padding(.horizontal, 4)
            }
            .padding(.top, 8)
            .padding(.horizontal, 18)
            .padding(.bottom, 20)
        }
        .background(Color.bubble.ignoresSafeArea())
        .safeAreaBar(edge: .top, spacing: 0) {
            ModalFormHeader(title: "Report a Bug", onClose: close) {
                ModalGlassPrimaryButton(
                    title: "Send",
                    shortcutHint: Self.sendShortcutHint,
                    busy: draft.sending,
                    isDisabled: recording,
                    action: submit
                )
                .keyboardShortcut(.return, modifiers: .command)
            }
        }
        .animatedSwap(recording, animation: Motion.fold)
        .animatedSwap(draft.error != nil, animation: Motion.fold)
        .preferredColorScheme(Prefs.colorScheme(appearance))
        .presentationDetents([.large])
        .presentationDragIndicator(.visible)
#if os(macOS)
        .frame(minWidth: 520, idealWidth: 556, minHeight: 560, idealHeight: 590)
#endif
        .onDisappear {
            voice?.cancel()
        }
    }

    private func submit() {
        guard !draft.sending, !recording else { return }
        Task {
            if await BugReport.send(draft, model: model) {
                Haptics.success()
                close()
            } else {
                Haptics.error()
            }
        }
    }

    private func close() {
        voice?.cancel()
        if let onClose {
            onClose()
        } else {
            if model.bugDraft?.id == draft.id { model.bugDraft = nil }
            dismiss()
        }
    }

    private func startVoice() {
        let ctrl = voice ?? VoiceInputController(apiProvider: { [model] in model.api }) { msg in
            Task { @MainActor in handleVoice(msg) }
        }
        voice = ctrl
        heard = ""
        recording = true
        Haptics.voiceStart()
        ctrl.start(sessionId: nil)
    }

    private func stopVoice() {
        voice?.finish(mode: .stop)
    }

    private func handleVoice(_ msg: [String: Any]) {
        switch msg["kind"] as? String {
        case "preparing", "ready", "partial":
            heard = msg["text"] as? String ?? heard
        case "final":
            let text = (msg["text"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            if !text.isEmpty {
                draft.note = draft.note.isEmpty ? text : draft.note + "\n" + text
                noteSync += 1
            }
            heard = ""
            recording = false
        case "error":
            Haptics.error()
            draft.error = msg["message"] as? String
            heard = ""
            recording = false
        case "cancelled":
            heard = ""
            recording = false
        default:
            break
        }
    }
}

// MARK: Top-level Presenter

#if os(iOS)
/// Dedicated transparent overlay window on iPhone & iPad so `BugReportSheet` presents immediately
/// over any active `.sheet`, `.fullScreenCover`, `UIAlertController`, `UIActivityViewController`,
/// `QLPreviewController`, or mid-transition modal without colliding with SwiftUI's presentation tree
///.
private final class BugReportOverlayWindow: UIWindow {}

private final class BugReportHostViewController: UIViewController {
    weak var sourceWindow: UIWindow?

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .clear
    }

    override var supportedInterfaceOrientations: UIInterfaceOrientationMask {
        sourceWindow?.rootViewController?.supportedInterfaceOrientations ?? super.supportedInterfaceOrientations
    }

    override var preferredStatusBarStyle: UIStatusBarStyle {
        guard let root = sourceWindow?.rootViewController else { return super.preferredStatusBarStyle }
        var top = root
        while let next = top.presentedViewController, !next.isBeingDismissed { top = next }
        return top.preferredStatusBarStyle
    }
}

private final class BugReportHostingController: UIHostingController<AnyView> {
    var onDidDisappear: (@MainActor () -> Void)?

    override func viewDidDisappear(_ animated: Bool) {
        super.viewDidDisappear(animated)
        if isBeingDismissed || presentingViewController == nil {
            // Defer one main-actor turn so programmatic dismiss completion or
            // UIAdaptivePresentationControllerDelegate runs first; this catches any unexpected
            // UIKit dismissal (e.g. parent modal closed).
            Task { @MainActor [weak self] in
                self?.onDidDisappear?()
            }
        }
    }
}

/// Presents `BugReportSheet` above whatever screen or modal is active on iPhone and iPad, and
/// guarantees `model.bugDraft` and `ShakeMonitor` never get stuck on any close or failure path:
/// hosts the sheet inside a dedicated `BugReportOverlayWindow` at `UIWindow.Level.normal + 1`
/// (above every modal, below keyboard / IME / edit menus), then tears the window down completely
/// on dismiss and restores key focus to the previous window. The Mac has its own presenter
/// (`Platform/Mac/MacBugReport.swift`).
@MainActor
final class BugReportPresenter: NSObject, UIAdaptivePresentationControllerDelegate {
    static let shared = BugReportPresenter()

    private var state = BugReportPresentationState()
    private var activeDraft: BugDraft?
    private weak var model: AppModel?
    private var hostingController: BugReportHostingController?
    private var retryTask: Task<Void, Never>?
    private var overlayWindow: BugReportOverlayWindow?
    private weak var previousKeyWindow: UIWindow?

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

    func present(draft: BugDraft, model: AppModel, sourceWindow: UIWindow?) {
        guard state.begin(draftID: draft.id) else { return }
        self.activeDraft = draft
        self.model = model
        syncShakeMonitor()

        presentInOverlayWindow(draft: draft, model: model, sourceWindow: sourceWindow)
    }

    func dismiss(draftID: UUID?) {
        switch state.requestDismiss(draftID: draftID) {
        case .noop:
            return
        case .cancelImmediately:
            let id = draftID ?? activeDraft?.id
            cleanupResources(clearingDraftID: id)
        case .waitForPresentCompletion:
            return
        case .dismissUIKit:
            guard let id = state.currentDraftID else { return }
            performUIKitDismiss(draftID: id)
        }
    }

    func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
        guard let id = activeDraft?.id else { return }
        finishDismiss(draftID: id)
    }

    private func makeHostingController(draft: BugDraft, model: AppModel) -> BugReportHostingController {
        let draftID = draft.id
        let view = AnyView(
            BugReportSheet(draft: draft) { [weak self] in
                self?.dismiss(draftID: draftID)
            }
            .environment(model)
        )
        let hostingVC = BugReportHostingController(rootView: view)
        hostingVC.overrideUserInterfaceStyle = currentUserInterfaceStyle()
        hostingVC.onDidDisappear = { [weak self, weak hostingVC] in
            guard let self, let hostingVC, self.hostingController === hostingVC else { return }
            self.finishDismiss(draftID: draftID)
        }
        return hostingVC
    }

    private func currentUserInterfaceStyle() -> UIUserInterfaceStyle {
        Prefs.userInterfaceStyle(UserDefaults.standard.string(forKey: Prefs.appearance) ?? "system")
    }

    private func presentInOverlayWindow(draft: BugDraft, model: AppModel, sourceWindow: UIWindow?) {
        let targetWindow = sourceWindow ?? BugReport.contentWindow()
        let scene = targetWindow?.windowScene
            ?? UIApplication.shared.connectedScenes
                .compactMap { $0 as? UIWindowScene }
                .first { $0.activationState == .foregroundActive }
            ?? UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first

        guard let scene else {
            abortPresentation(draftID: draft.id)
            return
        }

        let window = BugReportOverlayWindow(windowScene: scene)
        window.backgroundColor = .clear
        window.isOpaque = false
        let sourceLevel = Double((targetWindow?.windowLevel ?? .normal).rawValue)
        window.windowLevel = UIWindow.Level(
            rawValue: CGFloat(BugReportPresentationPolicy.overlayWindowLevel(above: sourceLevel))
        )
        window.overrideUserInterfaceStyle = currentUserInterfaceStyle()

        let hostVC = BugReportHostViewController()
        hostVC.sourceWindow = targetWindow
        window.rootViewController = hostVC

        self.overlayWindow = window
        self.previousKeyWindow = targetWindow
        window.makeKeyAndVisible()
        window.layoutIfNeeded()

        let hostingVC = makeHostingController(draft: draft, model: model)
        hostingVC.modalPresentationStyle = .pageSheet
        hostingVC.sheetPresentationController?.detents = [.large()]
        hostingVC.sheetPresentationController?.prefersGrabberVisible = true
        hostingVC.presentationController?.delegate = self
        self.hostingController = hostingVC

        let draftID = draft.id
        hostVC.present(hostingVC, animated: true) { [weak self, weak hostingVC] in
            guard let self, let hostingVC else { return }
            self.handlePresentCompletion(draftID: draftID, hostingVC: hostingVC)
        }
        if hostingVC.presentingViewController == nil {
            abortPresentation(draftID: draftID)
        }
    }

    private func handlePresentCompletion(draftID: UUID, hostingVC: BugReportHostingController) {
        guard self.hostingController === hostingVC else { return }
        if hostingVC.presentingViewController == nil {
            abortPresentation(draftID: draftID)
            return
        }
        switch state.markPresented(draftID: draftID) {
        case .settled, .ignore:
            break
        case .dismissNow:
            performUIKitDismiss(draftID: draftID)
        }
    }

    private func performUIKitDismiss(draftID: UUID) {
        guard let hostingVC = hostingController, hostingVC.presentingViewController != nil else {
            finishDismiss(draftID: draftID)
            return
        }
        hostingVC.dismiss(animated: true) { [weak self] in
            self?.finishDismiss(draftID: draftID)
        }
    }

    private func finishDismiss(draftID: UUID) {
        guard state.finishDismiss(draftID: draftID) else { return }
        cleanupResources(clearingDraftID: draftID)
    }

    private func abortPresentation(draftID: UUID) {
        guard state.failPresentation(draftID: draftID) else { return }
        cleanupResources(clearingDraftID: draftID)
    }

    private func cleanupResources(clearingDraftID draftID: UUID?) {
        retryTask?.cancel()
        retryTask = nil
        hostingController?.onDidDisappear = nil
        hostingController = nil
        activeDraft = nil
        if let window = overlayWindow {
            window.isHidden = true
            window.rootViewController = nil
            overlayWindow = nil
        }
        if let prev = previousKeyWindow, !prev.isHidden, prev.windowScene?.activationState == .foregroundActive {
            prev.makeKey()
        }
        previousKeyWindow = nil
        if let draftID {
            if model?.bugDraft?.id == draftID { model?.bugDraft = nil }
        } else {
            model?.bugDraft = nil
        }
        syncShakeMonitor()
    }

    private func syncShakeMonitor() {
        ShakeMonitor.shared.paused = state.isShakePaused
    }
}
#endif

/// Keeps `BugReportPresenter` in sync with external `model.bugDraft` changes without attaching a
/// SwiftUI `.sheet` to `RootView` (which was blocked by any active modal/fullScreenCover,
///) and without letting SSE updates in `RootView` re-diff `BugReportSheet`
///.
struct BugReportSheetHost: ViewModifier {
    @Environment(AppModel.self) private var model

    func body(content: Content) -> some View {
        content.onChange(of: model.bugDraft?.id, initial: true) { _, _ in
            BugReportPresenter.shared.sync(draft: model.bugDraft, model: model)
        }
    }
}
