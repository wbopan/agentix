import AgentixCore
import Foundation

/// The scope is an opaque local identifier. A primary/alternate route change leaves it intact.
/// Only composer text lives here. Attachment bytes and audio use their own caches.
@MainActor
final class DraftStore {
    private let file: URL
    private var values: [String: String] = [:]
    private var pending: Task<Void, Never>?
    private var dirty = false
    private var unreadable = false
    private var reportedFailure = false
    private let cues = Keyed<Bool>()
    var onFailure: (() -> Void)? {
        didSet { if unreadable { reportFailure() } }
    }

    init(file: URL = URL.applicationSupportDirectory
        .appending(path: "Agentix", directoryHint: .isDirectory)
        .appending(path: API.localKey("text-drafts.json"))) {
        self.file = file
        do {
            let data = try Data(contentsOf: file)
            values = try JSONDecoder().decode([String: String].self, from: data)
            for (key, value) in values where !value.isEmpty { cues[key] = true }
        } catch CocoaError.fileReadNoSuchFile {
            // First launch in this scope.
        } catch {
            // Preserve the original file when protected data is unavailable or decoding failed.
            unreadable = true
        }
    }

    var isEmpty: Bool { values.isEmpty }
    func hasDraft(_ session: String) -> Bool { cues[session] == true }

    subscript(_ session: String) -> String? {
        get { values[session] }
        set {
            let text = newValue.flatMap { $0.isEmpty ? nil : $0 }
            guard !session.isEmpty, values[session] != text else { return }
            values[session] = text
            cues[session] = text != nil
            dirty = true
            pending?.cancel()
            if text == nil {
                flush()
            } else {
                pending = Task { [weak self] in
                    try? await Task.sleep(for: .milliseconds(300))
                    if !Task.isCancelled { self?.flush() }
                }
            }
        }
    }

    func migrate(from old: String, to new: String) {
        guard old != new, !new.isEmpty, let prior = values[old] else { return }
        if let current = values[new], current != prior {
            self[new] = current + "\n" + prior
        } else {
            self[new] = prior
        }
        self[old] = nil
    }

    @discardableResult
    func flush() -> Bool {
        pending?.cancel()
        pending = nil
        guard !unreadable else { return false }
        guard dirty else { return true }
        do {
            try FileManager.default.createDirectory(at: file.deletingLastPathComponent(),
                                                    withIntermediateDirectories: true)
            let data = try JSONEncoder().encode(values)
#if os(iOS)
            try data.write(to: file, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
#else
            try data.write(to: file, options: .atomic)
#endif
            dirty = false
            reportedFailure = false
            return true
        } catch {
            reportFailure()
            return false
        }
    }

    private func reportFailure() {
        guard !reportedFailure, let onFailure else { return }
        reportedFailure = true
        onFailure()
    }
}
