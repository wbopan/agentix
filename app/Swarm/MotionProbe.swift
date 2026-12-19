import AgentixCore
import QuartzCore
import UIKit
import WebKit

/// Self-check for "the page flies in": with `-motionProbe YES` every frame checks each shared web
/// view and the views above it for a running frame animation (position, bounds, transform), and for
/// a web view laid out at zero size, and logs what it finds as `SWARMMOTION` lines. A recording
/// (`-cycle new,<id>,…`) with no such line has no fly-in. `ComposerUITests.testNewChatStill` reads
/// the count through the accessibility value of an invisible element.
@MainActor
final class MotionProbe: NSObject {
    static let shared = MotionProbe()
    static var enabled: Bool { UserDefaults.standard.bool(forKey: "motionProbe") }

    weak var keyboardDock: UIView?
    private var link: CADisplayLink?
    private let views = NSHashTable<UIView>.weakObjects()
    private(set) var hits = 0
    private var frames = 0
    private var lastScroll = ""
    private var lastGeom = ""
    private var lastFoot = ""

    func watch(_ view: UIView) {
        guard Self.enabled else { return }
        views.add(view)
        if link == nil {
            let l = CADisplayLink(target: self, selector: #selector(tick))
            l.add(to: .main, forMode: .common)
            link = l
            Self.log("start")
        }
    }

    private static let moving: Set<String> = ["position", "bounds", "bounds.size", "bounds.origin", "transform",
                                              "frame", "anchorPoint", "position.x", "position.y"]

    /// Saves the window as it is shown for the next `count` frames (`Caches/motion-frames/`).
    private var shots: (label: String, left: Int, index: Int)?
    func capture(_ label: String, count: Int = 36) {
        guard Self.enabled else { return }
        shots = (label, count, 0)
    }

    private func shoot() {
        guard var s = shots, s.left > 0,
              let window = views.allObjects.first(where: { $0.window != nil })?.window else { return }
        let format = UIGraphicsImageRendererFormat()
        format.scale = 0.5
        var image = UIGraphicsImageRenderer(bounds: window.bounds, format: format).image { _ in
            window.drawHierarchy(in: window.bounds, afterScreenUpdates: false)
        }
#if targetEnvironment(macCatalyst)
        // `drawHierarchy` leaves snapshot views (the page transition's pictures) blank: on the Mac
        // take the window as the window server shows it.
        if let shown = Self.windowImage() { image = UIImage(cgImage: shown) }
#endif
        if let dir = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first?
            .appendingPathComponent("motion-frames") {
            try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            let name = String(format: "%@-%02d-%.3f.jpg", s.label, s.index, CACurrentMediaTime())
            try? image.jpegData(compressionQuality: 0.6)?.write(to: dir.appendingPathComponent(name))
        }
        s.left -= 1
        s.index += 1
        shots = s.left > 0 ? s : nil
    }

#if targetEnvironment(macCatalyst)
    /// This app's largest window as composited on screen (an app may read its own windows without
    /// the screen recording permission). The calls are not in the Catalyst SDK, hence `dlsym`.
    static func windowImage() -> CGImage? {
        typealias List = @convention(c) (UInt32, UInt32) -> Unmanaged<CFArray>?
        typealias Shot = @convention(c) (CGRect, UInt32, UInt32, UInt32) -> Unmanaged<CGImage>?
        guard let handle = dlopen(nil, RTLD_NOW),
              let listSym = dlsym(handle, "CGWindowListCopyWindowInfo"),
              let shotSym = dlsym(handle, "CGWindowListCreateImage") else { return nil }
        let list = unsafeBitCast(listSym, to: List.self), shot = unsafeBitCast(shotSym, to: Shot.self)
        guard let info = list(1, 0)?.takeRetainedValue() as? [[String: Any]] else { return nil }
        let pid = Int(getpid())
        let own = info.filter { ($0["kCGWindowOwnerPID"] as? Int) == pid && ($0["kCGWindowLayer"] as? Int) == 0 }
        let area: ([String: Any]) -> CGFloat = { w in
            let b = w["kCGWindowBounds"] as? [String: CGFloat] ?? [:]
            return (b["Width"] ?? 0) * (b["Height"] ?? 0)
        }
        guard let id = own.max(by: { area($0) < area($1) })?["kCGWindowNumber"] as? UInt32 else { return nil }
        return shot(.null, 8, id, 1 | 16)?.takeRetainedValue()
    }
#endif

    private var second = (start: 0.0, frames: 0)

    @objc private func tick() {
        frames += 1
        let now = CACurrentMediaTime()
        if now - second.start >= 1 {
            if second.start > 0 { Self.log("fps \(frames - second.frames)") }
            second = (now, frames)
        }
        shoot()
        // The native composer and the keyboard as shown in this frame, as heights over the window's
        // foot: the composer must ride the keyboard, never fall behind it or run ahead
        // (`KeyboardMotionUITests`). The keyboard is this process's placeholder for it.
        if let dock = keyboardDock, let window = dock.window, let shown = dock.layer.presentation() {
            let height = window.bounds.height
            let foot = height - shown.convert(shown.bounds, to: nil).maxY
            var kb: CGFloat? = 0
            search: for w in window.windowScene?.windows ?? [] where w !== window {
                var stack: [UIView] = [w]
                while let v = stack.popLast() {
                    if String(describing: type(of: v)).contains("KeyboardPlaceholder") {
                        // A placeholder not drawn yet has no presentation: neither is the frame it is in.
                        guard let p = v.layer.presentation() else { kb = nil; break search }
                        let r = window.convert(w.convert(p.convert(p.bounds, to: nil), to: nil), from: nil)
                        if r.height > 1 { kb = max(0, height - r.minY) }
                        break search
                    }
                    if stack.count < 400 { stack.append(contentsOf: v.subviews) }
                }
            }
            let host = dock.superview.map { window.convert($0.bounds, from: $0) } ?? .zero
            let panel = window.convert((dock as? ComposerView)?.panelFrame ?? .zero, from: dock)
            if let kb, case let line = String(format: "keyboard composer foot %.1f kb=%.1f model=%.1f h=%.1f host=%.1f-%.1f panel=%.1f-%.1f", foot, kb,
                              height - window.convert(dock.bounds, from: dock).maxY, dock.frame.height, host.minY, host.maxY,
                              panel.minY, panel.maxY),
               line != lastFoot {
                lastFoot = line
                Self.log(line)
            }
        }
        for view in views.allObjects where view.window != nil {
            var v: UIView? = view
            var depth = 0
            while let cur = v, !(cur is UIWindow), depth < 40 {
                for key in cur.layer.animationKeys() ?? [] {
                    guard let anim = cur.layer.animation(forKey: key) as? CAPropertyAnimation,
                          let path = anim.keyPath, Self.moving.contains(path) else { continue }
                    hits += 1
                    Self.log("frame=\(frames) anim depth=\(depth) view=\(type(of: cur)) key=\(key) path=\(path) "
                             + "model=\(NSCoder.string(for: cur.frame)) shown=\(NSCoder.string(for: cur.layer.presentation()?.frame ?? .null))")
                }
                v = cur.superview
                depth += 1
            }
            // The page's own layers (WebKit's remote layer tree, plain CALayers that could animate implicitly).
            var stack: [(CALayer, Int)] = [(view.layer, 0)]
            var seen = 0
            while let (layer, d) = stack.popLast(), seen < 4000 {
                seen += 1
                for key in layer.animationKeys() ?? [] {
                    guard let anim = layer.animation(forKey: key) as? CAPropertyAnimation,
                          let path = anim.keyPath, Self.moving.contains(path) else { continue }
                    hits += 1
                    Self.log("frame=\(frames) anim sublayer depth=\(d) layer=\(type(of: layer)) key=\(key) path=\(path) "
                             + "model=\(NSCoder.string(for: layer.frame)) shown=\(NSCoder.string(for: layer.presentation()?.frame ?? .null))")
                }
                if d < 30 { stack.append(contentsOf: (layer.sublayers ?? []).map { ($0, d + 1) }) }
            }
            if let scroll = (view as? WKWebView)?.scrollView {
                let s = "offset=\(NSCoder.string(for: scroll.contentOffset)) inset=\(NSCoder.string(for: scroll.contentInset)) adjusted=\(NSCoder.string(for: scroll.adjustedContentInset)) size=\(NSCoder.string(for: scroll.contentSize)) frame=\(NSCoder.string(for: view.frame))"
                if s != lastScroll { lastScroll = s; Self.log("frame=\(frames) scroll \(s)") }
            }
            if let window = view.window {
                // Geometry: the web view against the window, and any layer above it that clips it.
                let r = view.convert(view.bounds, to: window)
                var clips: [String] = []
                var layer: CALayer? = view.layer.superlayer
                var d = 0
                while let l = layer, d < 60 {
                    if l.masksToBounds || l.mask != nil {
                        let c = l.convert(l.bounds, to: window.layer)
                        if c.maxY < r.maxY - 0.5 || c.minY > r.minY + 0.5 {
                            clips.append("d\(d) \(l.delegate.map { String(describing: type(of: $0)) } ?? String(describing: type(of: l))) masks=\(l.masksToBounds) mask=\(l.mask.map { NSCoder.string(for: $0.frame) } ?? "-") rect=\(NSCoder.string(for: c))")
                        }
                    }
                    layer = l.superlayer
                    d += 1
                }
                let g = "wv=\(NSCoder.string(for: r)) win=\(NSCoder.string(for: window.bounds)) safe=\(NSCoder.string(for: view.safeAreaInsets)) clips=[\(clips.joined(separator: "; "))]"
                if g != lastGeom { lastGeom = g; Self.log("frame=\(frames) geom \(g)") }
            }
            if view.bounds.width < 1 || view.bounds.height < 1 {
                hits += 1
                Self.log("frame=\(frames) empty view=\(type(of: view)) frame=\(NSCoder.string(for: view.frame))")
            }
        }
    }

    /// Appends to `Caches/motion-probe.log` (NSLog does not reach a file when the app is opened by
    /// `open`) and to the system log.
    static func log(_ line: String) {
        NSLog("SWARMMOTION %@", line)
        guard let dir = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first else { return }
        let url = dir.appendingPathComponent("motion-probe.log")
        let stamp = String(format: "%.3f", CACurrentMediaTime())
        let data = Data("\(stamp) \(line)\n".utf8)
#if targetEnvironment(simulator)
        // A UI test on the simulator reads it from the host.
        if let h = FileHandle(forWritingAtPath: "/tmp/swarm-motion-probe.log") {
            h.seekToEndOfFile(); h.write(data); try? h.close()
        } else {
            FileManager.default.createFile(atPath: "/tmp/swarm-motion-probe.log", contents: data)
        }
#endif
        if let h = try? FileHandle(forWritingTo: url) {
            h.seekToEndOfFile(); h.write(data); try? h.close()
        } else {
            try? data.write(to: url)
        }
    }

    /// The page's script errors, into the same log.
    static let errorScript = """
    window.addEventListener("error", (e) => window.webkit.messageHandlers.swarm.postMessage({action: "motionProbe",
      line: `js_error ${e.message} at ${(e.filename || "").split("/").pop()}:${e.lineno}:${e.colno}`}));
    """

    /// The page side: every frame, reports the scroll position and where the dock (what hangs above
    /// the native composer) sits, when either changed.
    static let pageScript = """
    (function(){
      const post = (line) => window.webkit.messageHandlers.swarm.postMessage({action: "motionProbe", line});
      let last = "";
      let n = 0;
      const root = document.documentElement;
      const vw = document.createElement("div");
      vw.style.cssText = "position:absolute;left:0;top:0;width:100vw;height:100dvh;visibility:hidden;pointer-events:none";
      document.body.appendChild(vw);
      // Measured after the frame's ResizeObservers and paint (a task queued from rAF), so it reads
      // what that frame showed.
      function tick(){ n++; setTimeout(measure, 0); requestAnimationFrame(tick); }
      function measure(){
        const dock = document.getElementById("composer-dock");
        if (dock) {
          const r = dock.getBoundingClientRect();
          const cw = document.documentElement.clientWidth, ch = document.documentElement.clientHeight;
          const s = `y=${Math.round(window.scrollY)}/${Math.max(0, document.documentElement.scrollHeight - innerHeight)} box=${Math.round(r.left)},${Math.round(r.top)},${Math.round(r.width)}x${Math.round(r.height)} page=${cw}x${ch} inner=${innerWidth}x${innerHeight} vw=${Math.round(vw.getBoundingClientRect().width)}x${Math.round(vw.getBoundingClientRect().height)} vp=${root.style.getPropertyValue("--vp-h")} kb=${root.style.getPropertyValue("--kb-offset")} vvtop=${root.style.getPropertyValue("--vv-top") || "0"}${root.classList.contains("keyboard-open") ? "/open" : ""} vv=${visualViewport ? Math.round(visualViewport.height) + "+" + Math.round(visualViewport.offsetTop) : "-"} pad=${getComputedStyle(dock).paddingBottom} float=${getComputedStyle(root).getPropertyValue("--dock-float")} dock=${Math.round(dock.getBoundingClientRect().top)} dockh=${Math.round(dock.getBoundingClientRect().height)} dockvar=${root.style.getPropertyValue("--dock-height")}`;
          if (s !== last) { post(`raf=${n} ${s}`); last = s; }
        }
      }
      requestAnimationFrame(tick);
    })();
    """
}
