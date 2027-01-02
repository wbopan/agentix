import AgentixCore
import Foundation
import SwiftUI
import UniformTypeIdentifiers
import WebKit
#if os(macOS)
import AppKit
#else
import UIKit
#endif

extension ChatWebHost {
#if os(iOS)
    // MARK: Link menu

    /// The menu a link in the page gets on long press or right click: open it as a tap would, open it
    /// in the system browser, copy it, share it.
    func linkMenu(for url: URL) -> UIContextMenuConfiguration {
        let scheme = url.scheme?.lowercased() ?? ""
        var items: [UIMenuElement] = []
        switch scheme {
        case "http", "https":
            // An outside link already opens in the browser, so it has no second "Open in Browser".
            items = [
                UIAction(title: "Open".localized, image: UIImage(systemName: "safari")) { [weak self] _ in
                    guard let self else { return }
                    if let onAction { onAction(.openLink(url: url)) } else { PlatformApp.open(url) }
                },
            ]
            if LinkRoute.opensInApp(url) {
                items.append(UIAction(title: "Open in Browser".localized, image: UIImage(systemName: "arrow.up.right.square")) { _ in
                    PlatformApp.open(url)
                })
            }
            items += [
                UIAction(title: "Copy Link".localized, image: UIImage(systemName: "link")) { _ in
                    Pasteboard.copy(url)
                },
                UIAction(title: "Share…".localized, image: UIImage(systemName: "square.and.arrow.up")) { [weak self] _ in
                    self?.share(url)
                },
            ]
        case "mailto":
            let address = String(url.absoluteString.dropFirst("mailto:".count)).components(separatedBy: "?")[0]
            items = [
                UIAction(title: "New Mail".localized, image: UIImage(systemName: "envelope")) { _ in PlatformApp.open(url) },
                UIAction(title: "Copy Address".localized, image: UIImage(systemName: "doc.on.doc")) { _ in
                    Pasteboard.string = address.removingPercentEncoding ?? address
                },
            ]
        default:
            // file://, sidecar:// and the like: the page knows how to open them, so open means a tap.
            let copy = scheme == "file"
                ? UIAction(title: "Copy Path".localized, image: UIImage(systemName: "doc.on.doc")) { _ in
                    Pasteboard.string = url.path(percentEncoded: false)
                }
                : UIAction(title: "Copy Link".localized, image: UIImage(systemName: "link")) { _ in
                    Pasteboard.string = url.absoluteString
                }
            items = [
                UIAction(title: "Open".localized, image: UIImage(systemName: "arrow.up.forward.app")) { [weak self] _ in
                    self?.clickLink(url)
                },
                copy,
            ]
        }
        return UIContextMenuConfiguration(identifier: nil, previewProvider: nil) { _ in
            UIMenu(title: "", children: items)
        }
    }

    private func clickLink(_ url: URL) {
        webView.callAsyncJavaScript(
            """
            for (const a of document.querySelectorAll("a[href]")) {
              if (a.href === href || a.getAttribute("href") === href) { a.click(); break; }
            }
            """,
            arguments: ["href": url.absoluteString],
            in: nil,
            in: .page,
            completionHandler: nil
        )
    }

    private func share(_ url: URL) {
        guard var top = webView.window?.rootViewController else { return }
        while let next = top.presentedViewController { top = next }
        let sheet = UIActivityViewController(activityItems: [url], applicationActivities: nil)
        if let pop = sheet.popoverPresentationController {
            pop.sourceView = webView
            pop.sourceRect = CGRect(x: webView.bounds.midX, y: webView.bounds.midY, width: 1, height: 1)
        }
        top.present(sheet, animated: true)
    }
#endif

    func sendCommand(_ name: String, payload: Any? = nil) {
        if let composer {
            // The composer's own commands never go through the page.
            switch name {
            case "focus":
                onInteraction?()
                composer.focus(quiet: true)
                return
            case "openMenu":
                if (payload as? String) == "model" { handleComposer(.modelPicker(composer.panelFrame)) }
                return
            case "toggleVoice": composer.toggleVoice(); return
            case "startHoldVoice": composer.startVoiceInput(); return
            case "stopHoldVoice": _ = composer.stopVoiceToEdit(); return
            case "voiceEnter": _ = composer.handleVoiceEnter(); return
            case "voiceCancel": _ = composer.handleVoiceEscape(); return
            case "submitSteer": composer.submit("steer"); return
            case "clearDraft": composer.clearDraft(); return
            case "submitQueue":
                // Only an explicit Queue command can attach to a pending transcript.
                // Return by itself still stops recording for editing.
                if composer.isStoppingDictation, !isHidden, !webView.domOwnsKey {
                    if !composer.config.readOnly {
                        composer.queuedDictationRevision = composer.draftRevision
                        composer.feedback?.show("Waiting for dictation to queue the message")
                    }
                    return
                }
                // A question's free-form field in the page takes ⌘⏎ first (app.js hands it back otherwise).
                if composer.isEditing { composer.submit("queue"); return }
            default: break
            }
        }
        var msg: [String: Any] = ["type": "command", "name": name]
        if let payload { msg["payload"] = payload }
        sendOrQueue(msg)
    }

    var effectiveTopInset: Double { headerInset + finder.reservedHeight }

    var headerInset: Double {
        guard minTopClearance > 0 else { return topInset }
#if os(macOS)
        // On macOS, WKWebView's CSS env(safe-area-inset-top) stays 0 even when NSView.safeAreaInsets.top
        // reflects the window toolbar height; pass the full top clearance in --inset-top.
        return max(topInset, minTopClearance)
#else
        let safeTop = Double(webView.safeAreaInsets.top)
        return max(topInset, max(0, minTopClearance - safeTop))
#endif
    }

    func updateEffectiveTopInset(force: Bool = false) {
        finder.syncClearance()
        let next = effectiveTopInset
#if os(iOS)
        composer?.transcriptTopInset = CGFloat(next)
#endif
        guard force || abs(next - lastSentTopInset) > 0.5 else { return }
        lastSentTopInset = next
        sendInset(top: next, bottom: bottomInset)
    }

    func sendInset(top: Double? = nil, bottom: Double? = nil, topFade: Bool? = nil) {
        var msg: [String: Any] = ["type": "inset"]
        if let top { msg["top"] = top }
        if let bottom { msg["bottom"] = bottom }
        if let topFade { msg["topFade"] = topFade }
        sendOrQueue(msg)
    }

    // MARK: Internal delivery & lifecycle

    func sendOrQueue(_ msg: [String: Any]) {
        if ready {
            deliver(msg)
        } else {
            queuedMessages.append(msg)
        }
    }

    func clearPendingPatch() {
        patchTask?.cancel()
        patchTask = nil
        pendingPatchSession = nil
        pendingPatchFields.removeAll()
        pendingUpsertOrder.removeAll()
        pendingUpsertByID.removeAll()
        pendingRemove.removeAll()
    }

    func flushPatch() {
        patchTask = nil
        guard let sessionId = pendingPatchSession else { return }
        var msg = pendingPatchFields
        msg["type"] = "patch"
        msg["sessionId"] = sessionId
        if !pendingUpsertOrder.isEmpty {
            msg["upsert"] = pendingUpsertOrder.compactMap { pendingUpsertByID[$0] }
        }
        if !pendingRemove.isEmpty {
            msg["remove"] = Array(pendingRemove)
        }
        pendingPatchSession = nil
        pendingPatchFields.removeAll()
        pendingUpsertOrder.removeAll()
        pendingUpsertByID.removeAll()
        pendingRemove.removeAll()
        deliver(msg)
    }

    func deliver(_ payload: [String: Any]) {
        let connectionState: String = switch payload["connection"] as? String {
        case "Offline": "offline"
        case "Sign In Required": "authFailed"
        case "Can’t reach Hub": "stalled"
        default: "reconnecting"
        }
        let type = payload["type"] as? String ?? ""
        Perf.count("deliver." + type)
        do {
            Trace.log("to_web", ["type": type, "page": hostMode ?? "chat",
                                 "session": payload["sessionId"] as? String ?? "",
                                 "upsert": (payload["upsert"] as? [Any])?.count ?? (payload["items"] as? [Any])?.count ?? 0])
        }
        webView.callAsyncJavaScript(
            """
            if (msg.connection && window.SwarmChat?.supportsConnectionActions === true) {
                msg.connection = { state, canSwitchRoute: !!alternate, alternateLabel: alternate };
            }
            window.SwarmChat?.receive(msg);
            if (msg.type === 'patch' && typeof msg.unreadBoundary === 'number') {
                window.SwarmChat?.setUnreadBoundary?.(msg.unreadBoundary, false);
            }
            """,
            arguments: ["msg": payload, "state": connectionState, "alternate": otherRouteTitle ?? ""],
            in: nil,
            in: .page,
            completionHandler: nil
        )
    }

    func injectIconNamesIfReady() {
        guard let script = IconIndex.shared.webScript else { return }
        if !hasUserScriptIcons {
            webView.configuration.userContentController.addUserScript(
                WKUserScript(source: script, injectionTime: .atDocumentStart, forMainFrameOnly: true)
            )
            hasUserScriptIcons = true
        }
        guard ready, !sentIcons else { return }
        sentIcons = true
        webView.evaluateJavaScript(script, completionHandler: nil)
    }

    func setVoiceRecording(_ recording: Bool) {
        guard isVoiceRecording != recording else { return }
        isVoiceRecording = recording
        onVoiceRecordingChanged?(recording)
    }

    /// The chat is going away: the recording is kept and transcribed for when it comes back.
    func suspendVoiceInput() {
        setVoiceRecording(false)
        voiceController?.suspend()
    }

    /// Recordings of the shown chat that outlived their composer (`VoiceDrafts`): finished ones go into
    /// the draft, the rest show as a row above the composer while they are transcribed or wait for a retry.
    func pushVoiceDrafts() {
        guard let composer else { return }
        let chat = currentVoiceSessionID ?? ""
        let store = VoiceDrafts.shared
        if voiceController?.isActive != true {
            for d in store.readyToInsert(chat: chat) {
                guard let text = d.text, draftStore?.insertedRecordings.contains(d.id) != true else { continue }
                store.handOver(d.id, result: .init(text: text, audioPath: d.audioPath))
                var event: [String: Any] = ["type": "voice", "kind": "final", "text": text, "mode": "stop", "draftId": d.id]
                if let path = d.audioPath { event["audioPath"] = path }
                composer.handleVoiceEvent(event)
            }
        }
        let pending = store.pending(chat: chat)
        let signature = chat + "/" + pending.map { "\($0.draft.id):\(Int($0.seconds.rounded())):\($0.state.rawValue)" }.joined(separator: ",")
        if signature != lastVoiceDraftsSignature {
            lastVoiceDraftsSignature = signature
            let items: [[String: Any]] = pending.map {
                ["id": $0.draft.id, "seconds": Int($0.seconds.rounded()), "state": $0.state.rawValue]
            }
            composer.handleVoiceEvent(["type": "voice", "kind": "drafts", "items": items])
        }
        if !pending.isEmpty {
            store.resume(chat: chat)
        }
    }

    func ensureVoiceController() -> VoiceInputController {
        if let existing = voiceController { return existing }
        let ctrl = VoiceInputController(
            apiProvider: { [weak self] in self?.apiProvider?() },
            deliver: { [weak self] msg in
                if let kind = msg["kind"] as? String, kind != "level" {
                    Trace.log("voice", ["kind": kind, "chars": (msg["text"] as? String)?.count ?? 0,
                                        "message": msg["message"] as? String ?? ""])
                    if kind == "final" || kind == "cancelled" || kind == "error" || kind == "finalizing" {
                        self?.setVoiceRecording(false)
                    }
                }
                self?.composer?.handleVoiceEvent(msg)
            }
        )
        voiceController = ctrl
        return ctrl
    }

    func handleProcessTerminated() {
        ready = false
        presentedSession = nil
        sentIcons = hasUserScriptIcons
        lastVoiceDraftsSignature = nil
        needsFullResync = true
        clearPendingPatch()
        queuedMessages.removeAll()
        webView.canReplySelection = false
        webView.domOwnsKey = false
        selectionAnchor.clear()
        sentCovers = []
#if os(iOS)
        touchedMedia = nil
        IOSWebScrollProbeRegistry.reset(for: webView)
        resetKeyboardScrollState(clearBaked: true)
#endif
        scrollIndicatorPolicy.markProcessTerminated()
        syncVerticalScrollIndicator()
        Telemetry.log("web_process_terminated")
        if webView.window != nil {
            needsReloadOnAttach = false
            webView.load(URLRequest(url: self.initialURL))
        } else {
            needsReloadOnAttach = true
        }
    }

    fileprivate func handleReady() {
        ready = true
        if hostMode == nil {
            webView.evaluateJavaScript("typeof window.SwarmChat?.setUnreadBoundary === 'function'") { [weak self] value, _ in
                guard let self, let supported = value as? Bool else { return }
                self.webReadSupport = supported
                self.onWebReadSupport?(supported)
            }
        }
        if MotionProbe.enabled { MotionProbe.log("ready \(hostMode ?? "chat") pending=\(swapPending)") }
        if !sentIcons {
            injectIconNamesIfReady()
        }
        sentDisplay = Self.display
        webView.domOwnsKey = false
#if os(macOS)
        var initMsg: [String: Any] = [
            "type": "init",
            "platform": "mac",
            "hardwareKeyboard": true,
            "display": sentDisplay,
            "windowActive": currentWindowActive,
        ]
#else
        lastHardwareKeyboard = HardwareKeyboard.isConnected
        var initMsg: [String: Any] = [
            "type": "init",
            "platform": "ios",
            "hardwareKeyboard": lastHardwareKeyboard,
            "display": sentDisplay,
            "phone": Idiom.isPhone,
            "screenRadius": Double(Corner.screen),
        ]
#endif
        initMsg["draftScope"] = API.localKey("chat")
        initMsg["editPending"] = hostMode == nil && composer != nil
        initMsg["lang"] = AppLanguage.current
        initMsg["nativeAnnotator"] = true
        if let hostMode { initMsg["mode"] = hostMode }
        if let currentTheme { initMsg["theme"] = currentTheme }
        if Perf.on { initMsg["perf"] = true }
        deliver(initMsg)
        sentCovers = []
        syncComposerCovers(animated: nil)
#if os(iOS)
        if let owner = webView.owner, owner.hostWebView === webView {
            keyboardInsetBakedInCSS = owner.keyboardExtraCovers
        }
#endif
        if isHidden {
            deliver(["type": "setHidden", "hidden": true])
        }
#if DEBUG
        // Simulator screenshots of states that need a tap: `-webEval '<js>'` runs once the page is up.
        if let js = UserDefaults.standard.string(forKey: "webEval"), !js.isEmpty {
            DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { [weak self] in
                self?.webView.evaluateJavaScript(js, completionHandler: nil)
            }
        }
#endif
        let top = effectiveTopInset
        lastSentTopInset = top
        if top != 0 || bottomInset != 0 || suppressTopFade {
            var insetMsg: [String: Any] = ["type": "inset"]
            if top != 0 { insetMsg["top"] = top }
            if bottomInset != 0 { insetMsg["bottom"] = bottomInset }
            if suppressTopFade { insetMsg["topFade"] = false }
            deliver(insetMsg)
        }
        defaultsObserver = defaultsObserver ?? NotificationCenter.default.addObserver(
            forName: UserDefaults.didChangeNotification, object: nil, queue: .main
        ) { [weak self] _ in
            MainActor.assumeIsolated { self?.syncDisplay() }
        }
        if needsFullResync {
            needsFullResync = false
            if let onReloadReady {
                onReloadReady()
            } else if let latestBootstrap {
#if os(iOS)
                if webView.window == nil || !ScrollIndicatorPolicy.canAdoptFrame(webView.frame) {
                    pendingBootstrapOnAdopt = true
                } else {
                    pendingBootstrapOnAdopt = false
                    deliver(latestBootstrap)
                }
#else
                deliver(latestBootstrap)
#endif
            }
        } else if let latestBootstrap {
#if os(iOS)
            if webView.window == nil || !ScrollIndicatorPolicy.canAdoptFrame(webView.frame) {
                pendingBootstrapOnAdopt = true
            } else {
                pendingBootstrapOnAdopt = false
                deliver(latestBootstrap)
            }
#else
            deliver(latestBootstrap)
#endif
        }
#if os(iOS)
        if !pendingBootstrapOnAdopt { armSwap() }
#else
        armSwap()
#endif
        scrollIndicatorPolicy.markReady(now: CACurrentMediaTime())
        syncVerticalScrollIndicator()
        if !queuedMessages.isEmpty {
            let pending = queuedMessages
            queuedMessages.removeAll()
            for msg in pending {
                if (msg["type"] as? String) == "command", (msg["name"] as? String) == "focus" {
                    webView.becomeFirstResponder()
                }
                deliver(msg)
            }
        }
        lastVoiceDraftsSignature = nil
        pushVoiceDrafts()
    }

    private func syncDisplay() {
        let d = Self.display
        guard ready, d != sentDisplay else { return }
        sentDisplay = d
        deliver(["type": "display", "display": d])
    }

#if os(iOS)
    func syncHardwareKeyboard(force: Bool = false) {
        let connected = HardwareKeyboard.isConnected
        guard force || connected != lastHardwareKeyboard else { return }
        lastHardwareKeyboard = connected
        guard ready else { return }
        deliver(["type": "hardwareKeyboard", "connected": connected])
    }

    /// How far a docked software keyboard (or a hardware keyboard's shortcut bar) reaches over
    /// `view`'s foot; 0 for a floating or split iPad keyboard, which the composer does not ride.
    static func dockedKeyboardOverlap(endFrame: CGRect, in view: UIView) -> CGFloat {
        guard endFrame.height > 1, let window = view.window else { return 0 }
        let kb = window.convert(endFrame, from: nil)
        guard kb.maxY >= window.bounds.maxY - 20, kb.width >= window.bounds.width * 0.6 else { return 0 }
        let bottom = view.convert(view.bounds, to: window).maxY
        return max(0, bottom - kb.minY)
    }

    // MARK: Interactive keyboard dismissal

    @objc func transcriptPanned(_ pan: UIPanGestureRecognizer) {
        switch pan.state {
        case .began:
            guard let owner = webView.owner, owner.hostWebView === webView, owner.keyboardOverlap > 1,
                  keyboardTrack == nil else { return }
            keyboardTrackEnds = .infinity
            lastKeyboardKeepalive = CACurrentMediaTime()
            let link = CADisplayLink(target: self, selector: #selector(trackKeyboard))
            link.add(to: .main, forMode: .common)
            keyboardTrack = link
        case .changed:
            // UIKit moved the keyboard for this touch in the scroll view's own handler, just before.
            if keyboardTrack != nil { trackKeyboard() }
        case .ended, .cancelled, .failed:
            // The keyboard settles on its own if UIKit has no notification for it (it sprang back).
            if keyboardTrack != nil { keyboardTrackEnds = CACurrentMediaTime() + 0.8 }
        default:
            break
        }
    }

    private func stopKeyboardTrack(settle: Bool = false) {
        let wasTracking = keyboardTrack != nil
        keyboardTrack?.invalidate()
        keyboardTrack = nil
        if settle, wasTracking, let owner = webView.owner, owner.hostWebView === webView {
            settleKeyboardDock(targetKbExtra: owner.keyboardExtraCovers)
        }
    }

    @objc private func trackKeyboard() {
        let now = CACurrentMediaTime()
        guard now < keyboardTrackEnds, let owner = webView.owner, owner.hostWebView === webView,
              let window = owner.window, let top = keyboardTop(in: window) else { return stopKeyboardTrack(settle: true) }
        let overlap = max(0, owner.convert(owner.bounds, to: window).maxY - top)
        if abs(overlap - owner.keyboardOverlap) > 0.5 {
            owner.keyboardChanged(overlap: overlap, duration: 0, curveRaw: 7)
            lastKeyboardKeepalive = now
            syncComposerCovers(animated: nil, keyboardMoving: true)
        } else if now - lastKeyboardKeepalive >= 0.35 {
            // Refresh JS's drop-recovery timer while the finger stays down motionless mid-drag
            // so Web never commits `--dock-height` before the drag settles.
            lastKeyboardKeepalive = now
            syncComposerCovers(animated: nil, keyboardMoving: true)
        }
    }

    /// The top of the keyboard as drawn this frame, from the placeholder this process keeps for the
    /// keyboard of another process (in the text effects window).
    func keyboardTop(in window: UIWindow) -> CGFloat? {
        if keyboardPlaceholder?.window == nil {
            keyboardPlaceholder = nil
            let windows = window.windowScene?.windows ?? []
            search: for w in windows where w !== window {
                var stack: [UIView] = [w]
                while let v = stack.popLast() {
                    if String(describing: type(of: v)).contains("KeyboardPlaceholder") { keyboardPlaceholder = v; break search }
                    if stack.count < 400 { stack.append(contentsOf: v.subviews) }
                }
            }
        }
        guard let view = keyboardPlaceholder, let host = view.window, let parent = view.superview else { return nil }
        let shown = view.layer.presentation()?.frame ?? view.frame
        guard shown.height > 1 else { return nil }
        return window.convert(host.convert(parent.convert(shown, to: host), to: nil), from: nil).minY
    }

    func handleKeyboardNotification(name: Notification.Name, endFrame: CGRect, duration: Double, curveRaw: UInt) {
        let wasTracking = keyboardTrack != nil
        stopKeyboardTrack(settle: false)
        let hiding = name == UIResponder.keyboardWillHideNotification
        lastKeyboardEndFrame = hiding ? .zero : endFrame
        guard let owner = webView.owner, owner.hostWebView === webView, owner.window != nil else {
            if wasTracking || keyboardScrollMotion != nil || keyboardScrollInset > 0 {
                if let owner = webView.owner, owner.hostWebView === webView {
                    settleKeyboardDock(targetKbExtra: owner.keyboardExtraCovers)
                } else {
                    resetKeyboardScrollState(clearBaked: false)
                }
            }
            return
        }
        let overlap = hiding ? 0 : Self.dockedKeyboardOverlap(endFrame: endFrame, in: owner)
        // A full keyboard on screen means typing is on it; a connected keyboard's shortcut bar means not.
        if MotionProbe.enabled {
            MotionProbe.log("kb \(name.rawValue.replacingOccurrences(of: "UIKeyboard", with: "")) end=\(NSCoder.string(for: endFrame)) overlap=\(overlap)")
        }
        guard abs(overlap - owner.keyboardOverlap) > 0.5 else {
            // An interactive swipe-down can reach overlap == 0 before `keyboardWillHide` arrives:
            // always settle so JS unlocks `dockLayoutDeferred` and shrinks `--dock-height`.
            if wasTracking || keyboardScrollMotion != nil || keyboardScrollInset > 0 {
                settleKeyboardDock(targetKbExtra: owner.keyboardExtraCovers)
            }
            return
        }
        let startOverlap = owner.keyboardOverlap
        let startKbExtra = owner.keyboardExtraCovers
        owner.keyboardChanged(overlap: overlap, duration: duration, curveRaw: curveRaw)
        let endKbExtra = owner.keyboardExtraCovers
        beginKeyboardScrollMotion(
            startOverlap: startOverlap,
            endOverlap: overlap,
            startKbExtra: startKbExtra,
            endKbExtra: endKbExtra,
            duration: duration
        )
        syncComposerCovers(animated: (duration, curveRaw), keyboardMoving: duration > 0.01)
        keyboardSettleMark &+= 1
        let mark = keyboardSettleMark
        if duration <= 0.01 {
            settleKeyboardDock(targetKbExtra: endKbExtra)
        } else {
            DispatchQueue.main.asyncAfter(deadline: .now() + duration) { [weak self] in
                guard let self, self.keyboardSettleMark == mark else { return }
                self.settleKeyboardDock(targetKbExtra: self.webView.owner?.keyboardExtraCovers ?? endKbExtra)
            }
        }
    }
#endif

    func handleLayoutChange() {
        guard webView.window != nil else { return }
        if minTopClearance > 0 {
            updateEffectiveTopInset()
        } else {
            finder.syncClearance()
        }
#if os(iOS)
        // While a drag pulls the keyboard down, its place is the one tracked, not the last notification's.
        if keyboardTrack == nil, let owner = webView.owner, owner.hostWebView === webView {
            let overlap = lastKeyboardEndFrame.isEmpty ? 0 : Self.dockedKeyboardOverlap(endFrame: lastKeyboardEndFrame, in: owner)
            if abs(overlap - owner.keyboardOverlap) > 0.5 {
                // If SwiftUI adjusts `footGap` mid-keyboard animation, retarget using the remaining
                // duration instead of snapping with `duration: 0`.
                if let rem = owner.keyboardAnimationRemaining {
                    owner.keyboardChanged(overlap: overlap, duration: rem.duration, curveRaw: rem.curveRaw)
                    retargetKeyboardScrollMotion(endOverlap: overlap, endKbExtra: owner.keyboardExtraCovers)
                } else {
                    owner.keyboardChanged(overlap: overlap, duration: 0, curveRaw: 7)
                }
            }
        }
        let kbMoving = keyboardTrack != nil || keyboardScrollMotion != nil
        syncComposerCovers(animated: nil, keyboardMoving: kbMoving)
        if !kbMoving, pendingDockAckSeq == nil, let owner = webView.owner, owner.hostWebView === webView {
            keyboardInsetBakedInCSS = owner.keyboardExtraCovers
        }
        if pendingBootstrapOnAdopt, ready, ScrollIndicatorPolicy.canAdoptFrame(webView.frame) {
            let hadPatches = hadPatchWhileDeferred
            pendingBootstrapOnAdopt = false
            hadPatchWhileDeferred = false
            if hadPatches, let onReloadReady {
                onReloadReady()
                if swapPending { armSwap() }
            } else if var payload = latestBootstrap {
                if (payload["type"] as? String) == "setSession" {
                    payload["nativeCover"] = (swapCover != nil || webView.alpha < 1)
                    latestBootstrap = payload
                }
                deliver(payload)
                if swapPending { armSwap() }
            }
        }
#else
        syncComposerCovers(animated: nil)
#endif
    }

    func didFinishNavigation() {
#if os(iOS)
        webView.suppressFormAccessoryBar()
#endif
    }

    func handleJSMessage(_ body: [String: Any]) {
        guard let action = body["action"] as? String else { return }
        if action != "telemetry", action != "perf", action != "motionProbe", action != "contentHeight" {
            Trace.log("from_web", ["action": action, "page": hostMode ?? "chat"])
        }
        switch action {
        case "retryConnection", "switchRoute", "openSettings":
            guard hostMode == nil, !isHidden, presentedSession != nil else { return }
            onConnectionAction?(action)
        case "markReadReached":
            guard hostMode == nil, !isHidden,
                  let id = body["sessionId"] as? String, presentedSession == id,
                  let ts = (body["ts"] as? NSNumber)?.doubleValue else { return }
            onReadReached?(id, ts)
        case "findResult":
            guard body["sessionId"] as? String == presentedSession else { return }
            finder.update(body)
        case "ready":
            handleReady()
        case "arrived":
            guard let id = body["sessionId"] as? String, contentKey == "session:" + id else { return }
#if os(iOS)
            if let h = (body["contentHeight"] as? NSNumber)?.doubleValue {
                reportedContentHeight = CGFloat(max(0, h))
            }
#endif
            endSwap()
            if body["loading"] as? Bool != true {
                presentedSession = id
                releaseComposerMotion()
                onTranscriptReady?()
                Perf.end("switch")
            } else {
                refreshComposerMotionHoldTimeout()
            }
        case "dockApplied":
#if os(iOS)
            if let seq = body["seq"] as? Int {
                completeDockAck(seq: seq)
            }
#endif
        case "contentHeight":
#if os(iOS)
            if let id = body["sessionId"] as? String, contentKey == "session:" + id,
               let h = (body["height"] as? NSNumber)?.doubleValue {
                reportedContentHeight = CGFloat(max(0, h))
            }
#endif
        case "localRequest":
            guard let route = body["route"] as? String, ["drafts", "artifact-state"].contains(route),
                  let payload = body["payload"] as? String, let requestId = body["requestId"] as? String,
                  let api = apiProvider?() else { return }
            Task { @MainActor [weak self] in
                let data = try? await api.postRaw("/v1/" + route, body: Data(payload.utf8), timeout: 12)
                self?.webView.callAsyncJavaScript(
                    "window.dispatchEvent(new CustomEvent('localResult', {detail: {requestId, data}}))",
                    arguments: ["requestId": requestId, "data": data.flatMap { String(data: $0, encoding: .utf8) } ?? ""],
                    in: nil, in: .page, completionHandler: nil)
            }
        case "decisionAnswer":
            guard let id = body["id"] as? String, id.range(of: "^msg_[1-9][0-9]*$", options: .regularExpression) != nil,
                  let payload = body["payload"] as? String, let requestId = body["requestId"] as? String,
                  let api = apiProvider?() else { return }
            onInteraction?()
            Task { @MainActor [weak self] in
                let data = try? await api.postRaw("/v1/decisions/" + id, body: Data(payload.utf8), timeout: 12)
                self?.webView.callAsyncJavaScript(
                    "window.dispatchEvent(new CustomEvent('decisionResult', {detail: {requestId, ok}}))",
                    arguments: ["requestId": requestId, "ok": data != nil],
                    in: nil, in: .page, completionHandler: nil)
            }
        case "send":
            onInteraction?()
            let text = (body["text"] as? String) ?? ""
            let mode = (body["mode"] as? String) ?? "steer"
            let rawAtts = (body["attachments"] as? [[String: Any]]) ?? []
            onAction?(.send(text: text, mode: mode, attachments: Self.parseAttachments(rawAtts)))
        case "stop":
            onInteraction?()
            onAction?(.stop)
        case "editPending":
            guard hostMode == nil, !isHidden, let session = body["sessionId"] as? String,
                  session == presentedSession, let id = body["itemId"] as? String ?? body["id"] as? String else { return }
            onAction?(.editPending(itemId: id))
        case "retry":
            onInteraction?()
            if let id = body["itemId"] as? String { onAction?(.retry(itemId: id)) }
        case "discard":
            onInteraction?()
            if let id = body["itemId"] as? String { onAction?(.discard(itemId: id)) }
        case "loadOlder":
            guard let id = body["sessionId"] as? String, contentKey == "session:" + id else { return }
            onAction?(.loadOlder)
        case "setModel":
            onInteraction?()
            if let m = body["model"] as? String { onAction?(.setModel(model: m)) }
        case "setMode":
            if let m = body["mode"] as? String { onAction?(.setMode(mode: m)) }
        case "openSession":
            if let sid = body["sessionId"] as? String { onAction?(.openSession(sessionId: sid)) }
        case "answer":
            onInteraction?()
            if let qid = body["questionId"] as? String, let payload = body["payload"] as? String {
                onAction?(.answer(questionId: qid, payload: payload))
            }
        case "openStep":
            onInteraction?()
            if let id = body["itemId"] as? String { onAction?(.openStep(itemId: id)) }
        case "openReasoning":
            onInteraction?()
            if let id = body["fromId"] as? String { onAction?(.openReasoning(fromId: id)) }
        case "openBoardMessage":
            onInteraction?()
            if let m = (body["message"] as? [String: Any]).flatMap(BoardMessage.init) { onAction?(.openBoardMessage(m)) }
        case "openMember":
            if let sid = body["sessionId"] as? String { onAction?(.openMember(sessionId: sid)) }
        case "openArtifact":
            onInteraction?()
            if let relPath = (body["relPath"] as? String) ?? (body["path"] as? String), !relPath.isEmpty {
                let sid = body["sessionId"] as? String
                let url = body["url"] as? String
                onAction?(.openArtifact(sessionId: sid, relPath: relPath, url: url))
            }
        case "openSwarmPane":
            onInteraction?()
            let target = body["target"] as? String
            let seq = body["seq"] as? Int
            let channel = body["channel"] as? String
            let focus = body["focus"] as? String
            onAction?(.openSwarmPane(target: target, seq: seq, channel: channel, focus: focus))
        case "openFileLink":
            onInteraction?()
            if let path = body["path"] as? String, !path.isEmpty {
                let lineStart = body["lineStart"] as? Int
                let lineEnd = body["lineEnd"] as? Int
                let href = body["href"] as? String
                onAction?(.openFileLink(path: path, lineStart: lineStart, lineEnd: lineEnd, href: href))
            }
        case "fileState":
            let viewKind = (body["viewKind"] as? String) ?? "code"
            let mode = (body["mode"] as? String) ?? "source"
            let canToggle = (body["canToggleMode"] as? Bool) ?? false
            let wrap = (body["wrap"] as? Bool) ?? true
            let headings = (body["headingCount"] as? Int) ?? 0
            let source = (body["source"] as? String) ?? ""
            onAction?(.fileState(viewKind: viewKind, mode: mode, canToggleMode: canToggle, wrap: wrap, headingCount: headings, source: source))
        case "loadFileChunk":
            let kind = (body["kind"] as? String) ?? "next"
            let offset = (body["offset"] as? Int) ?? 0
            let nextOffset = (body["nextOffset"] as? Int) ?? 0
            onAction?(.loadFileChunk(kind: kind, offset: offset, nextOffset: nextOffset))
        case "openArchiveMember":
            if let archivePath = body["archivePath"] as? String, !archivePath.isEmpty,
               let member = body["member"] as? String, !member.isEmpty {
                onAction?(.openArchiveMember(archivePath: archivePath, member: member))
            }
        case "pickPhotos":
            onInteraction?()
            onAction?(.pickPhotos)
        case "pickFiles":
            onInteraction?()
            onAction?(.pickFiles)
        case "previewImage":
            let urls = (body["urls"] as? [String]) ?? []
            let idx = (body["index"] as? Int) ?? 0
            let sourceRect: CGRect? = (body["rect"] as? [String: Any]).flatMap { r in
                guard let x = (r["x"] as? NSNumber)?.doubleValue,
                      let y = (r["y"] as? NSNumber)?.doubleValue,
                      let w = (r["w"] as? NSNumber)?.doubleValue,
                      let h = (r["h"] as? NSNumber)?.doubleValue,
                      w > 4, h > 4 else { return nil }
                return CGRect(x: x, y: y, width: w, height: h)
            }
            if !urls.isEmpty { onAction?(.previewImage(urls: urls, index: idx, sourceRect: sourceRect)) }
        case "mediaTouch":
#if os(iOS)
            if let url = body["url"] as? String, !url.isEmpty,
               let x = body["x"] as? Double, let y = body["y"] as? Double,
               let w = body["w"] as? Double, let h = body["h"] as? Double,
               w > 4, h > 4 {
                touchedMedia = TouchedWebMedia(
                    url: url,
                    name: (body["name"] as? String) ?? "",
                    rect: CGRect(x: x, y: y, width: w, height: h),
                    scrollY: webView.scrollView.contentOffset.y,
                    timestamp: CACurrentMediaTime()
                )
            }
#endif
        case "mediaTouchClear":
#if os(iOS)
            touchedMedia = nil
#endif
        case "hscrollProbe":
#if os(iOS)
            IOSWebScrollProbeRegistry.update(from: body, for: webView)
#endif
        case "copyText":
            onInteraction?()
            if let text = body["text"] as? String {
                Haptics.copied()
                onAction?(.copyText(text: text))
            }
        case "haptic":
            Haptics.trigger(webStyle: body["style"] as? String)
        case "showMarkdown":
            onInteraction?()
            if let text = body["text"] as? String { onAction?(.showMarkdown(text: text)) }
        case "retryLoad":
            onInteraction?()
            onAction?(.retryLoad)
        case "motionProbe":
            MotionProbe.log("page \(body["line"] as? String ?? "")")
        case "telemetry":
            if let events = body["events"] as? [[String: Any]] { Telemetry.shared.add(events) }
        case "perf":
            if let stats = body["stats"] as? [String: Any] { Perf.merge(web: stats) }
        case "selectionState":
            let canReply = (body["canReply"] as? Bool) ?? false
            webView.canReplySelection = canReply
            webView.selectionActions = ((body["actions"] as? [[String: Any]]) ?? []).compactMap {
                guard let id = $0["id"] as? String, let title = $0["title"] as? String else { return nil }
                return (id, title, ($0["icon"] as? String) ?? "")
            }
            if canReply { onInteraction?() }
        case "selectionAnchor":
            let visible = (body["visible"] as? Bool) ?? false
            if visible {
                if swapPending { break }
#if os(macOS)
                // A late WebKit update must not reopen Reply after another window
                // or the composer took focus. An existing draft can still move.
                if selectionAnchor.current == nil {
                    guard webView.window?.isKeyWindow == true, composer?.isEditing != true else { break }
                }
#endif
                if hostMode == nil,
                   let sid = body["sessionId"] as? String,
                   let active = presentedSession,
                   sid != active {
                    break
                }
            }
            selectionAnchor.applyBridgeMessage(body)
        case "selectionAnchorKey":
            if let key = body["key"] as? String {
                selectionAnchor.handleKey(key)
            }
        case "pageKeyFocus":
            webView.domOwnsKey = (body["owned"] as? Bool) ?? false
        case "composerState":
            composer?.setPageState(Self.composerPageState(body))
        case "composerQuote":
            guard let text = body["text"] as? String else { break }
            let note = (body["note"] as? String) ?? ""
            let sourceKind = (body["sourceKind"] as? String) ?? "chat"
            let sourceLabel = (body["sourceLabel"] as? String) ?? (sourceKind == "chat" ? "Chat" : "Selection")
            let sourceLocation = body["sourceLocation"] as? String
            let sourceLines = body["sourceLines"] as? String
            let before = body["before"] as? String
            let after = body["after"] as? String
            let preserveWS = (body["preserveWhitespace"] as? Bool) ?? false
            let source = DraftAnnotation.Source(
                kind: sourceKind,
                label: sourceLabel,
                location: sourceLocation,
                lines: sourceLines
            )
            guard let ann = AnnotationCodec.makeText(
                excerpt: text,
                note: note,
                source: source,
                before: before,
                after: after,
                preserveWhitespace: preserveWS
            ) else { break }
            if let composer {
                guard body["draftId"] as? String == composer.draftID.uuidString else { break }
                composer.addAnnotation(
                    ann,
                    focus: (body["focus"] as? Bool) ?? false,
                    unique: (body["unique"] as? Bool) ?? false
                )
            } else {
                onInteraction?()
                onAction?(.annotateText(ann))
            }
        case "composerFiles":
            guard let composer, body["draftId"] as? String == composer.draftID.uuidString else { break }
            // Files dropped on the transcript (the page's drop ring); a drop on the panel is the composer's own.
            let files = ((body["files"] as? [[String: Any]]) ?? []).compactMap { d -> (Data, String, String)? in
                guard let b64 = d["data"] as? String, let data = Data(base64Encoded: b64) else { return nil }
                return (data, (d["name"] as? String) ?? "file", (d["mime"] as? String) ?? "application/octet-stream")
            }
            guard !files.isEmpty else { break }
            onInteraction?()
            composer.prepareAttachments {
                var out: [Attachment] = []
                for (data, name, mime) in files.prefix(ImagePrep.maxAttachments) {
                    if let att = await ImagePrep.normalizeAsync(data: data, name: name, mime: mime) { out.append(att) }
                }
                return out
            }
        case "composerKey":
            // A key pressed while the page has the keyboard focus (the transcript was clicked).
            switch body["key"] as? String {
            case "enter":
                guard selectionAnchor.current == nil else { break }
                if let onAction {
                    onAction(.unfocusedEnter)
                } else {
                    _ = composer?.handleUnfocusedEnter()
                }
            case "escape": _ = composer?.handleEscape()
            case "queue": composer?.submit("queue")
            default: break
            }
        case "menu":
            onInteraction?()
            guard let rect = Self.rect(body), let menu = body["menu"] as? String else { break }
            NativeMenu.present(in: webView, rect: rect, title: body["title"] as? String, rows: NativeMenu.rows(body)) { [weak self] row in
                var payload: [String: Any] = ["menu": menu]
                if let index = row.id as? NSNumber { payload["index"] = index } else { payload["id"] = row.id ?? "" }
                self?.sendCommand("menuPick", payload: payload)
            }
        case "agentMenu":
            onInteraction?()
            guard let rect = Self.rect(body) else { break }
            onAction?(.openAgentMenu(sessionId: body["sessionId"] as? String, rect: rect, tab: body["tab"] as? String))
        default:
            break
        }
    }

    /// The chat as the page sees it, for the composer (`composerState` from app.js).
    static func composerPageState(_ body: [String: Any]) -> ComposerPageState {
        var state = ComposerPageState()
        state.canContinue = (body["canContinue"] as? Bool) ?? false
        state.stopping = (body["stopping"] as? Bool) ?? false
        state.history = (body["history"] as? [String]) ?? []
        state.below = body["below"] as? String
        state.belowUnreadCount = max(0, body["belowUnreadCount"] as? Int ?? 0)
        if let p = body["progress"] as? [String: Any] {
            state.progress = .init(count: (p["count"] as? String) ?? "", expanded: (p["expanded"] as? Bool) ?? false,
                                   wide: (p["wide"] as? Bool) ?? false)
        }
        return state
    }

    private static func parseAttachments(_ raw: [[String: Any]]) -> [IncomingAttachment] {
        raw.map { d in
            IncomingAttachment(
                id: d["id"] as? String,
                name: (d["name"] as? String) ?? "image.jpg",
                mime: (d["mime"] as? String) ?? "application/octet-stream",
                dataBase64: (d["dataBase64"] as? String) ?? (d["data"] as? String)
            )
        }
    }


    // MARK: Local bundle resource serving

    fileprivate static var webRoot: URL? {
        Bundle.main.url(forResource: "Web", withExtension: nil)
    }

    func localAppResource(for url: URL) -> (Data, String)? {
        guard let root = Self.webRoot?.standardizedFileURL else { return nil }
        let relative = url.path.isEmpty || url.path == "/" ? "/index.html" : url.path
        let file = root.appendingPathComponent(relative).standardizedFileURL
        guard file.path.hasPrefix(root.path + "/") || file.path == root.path,
              let data = try? Data(contentsOf: file) else { return nil }
        return (data, ChatMediaCache.mimeFromPath(file.path))
    }
}

#if os(iOS)
/// Native cross-app drag-out for chat image bubbles inside `SwarmWebView`:
/// activates only when the most recent `pointerdown` landed on a chat/card/markdown image whose
/// bounding rect contains the drag start point, leaving text selection, links, scrolling, and
/// swipe-to-quote completely untouched.
@MainActor
final class ChatWebMediaDragDelegate: NSObject, UIDragInteractionDelegate {
    weak var host: ChatWebHost?
    private var liftingRect: CGRect?

    init(host: ChatWebHost) {
        self.host = host
    }

    func dragInteraction(_ interaction: UIDragInteraction, itemsForBeginning session: any UIDragSession) -> [UIDragItem] {
        liftingRect = nil
        guard let host,
              let touched = host.touchedMedia,
              CACurrentMediaTime() - touched.timestamp < 3.0,
              let view = interaction.view else {
            return []
        }
        let loc = session.location(in: view)
        guard touched.rect.contains(loc) else {
            return []
        }

        let safeName = PreviewFilename.suggested(
            from: touched.url,
            draftName: touched.name.isEmpty ? nil : touched.name
        )
        let provider: NSItemProvider
        if let data = ChatMediaCache.shared.cachedImageDataSync(for: touched.url),
           let image = UIImage(data: data) {
            provider = NSItemProvider(object: image)
            provider.suggestedName = safeName
        } else {
            let url = touched.url
            provider = FileDragProvider.asyncProvider(name: safeName, fallbackType: .image) { [weak host] in
                guard let host, let api = host.apiProvider?() else { return nil }
                return await ChatMediaCache.shared.loadImageData(for: url, api: api)
            }
        }
        liftingRect = touched.rect.intersection(view.bounds)
        let item = UIDragItem(itemProvider: provider)
        item.localObject = touched.url
        return [item]
    }

    func dragInteraction(
        _ interaction: UIDragInteraction,
        previewForLifting item: UIDragItem,
        session: any UIDragSession
    ) -> UITargetedDragPreview? {
        guard let view = interaction.view, view.window != nil,
              let rect = liftingRect, !rect.isNull, rect.width > 8, rect.height > 8 else {
            return nil
        }
        let params = UIPreviewParameters()
        params.backgroundColor = .clear
        params.visiblePath = UIBezierPath(roundedRect: rect, cornerRadius: Corner.block)
        return UITargetedDragPreview(view: view, parameters: params)
    }

    func dragInteraction(_ interaction: UIDragInteraction, session: any UIDragSession, didEndWith operation: UIDropOperation) {
        liftingRect = nil
        host?.touchedMedia = nil
    }
}
#endif
