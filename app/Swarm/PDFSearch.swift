import Combine
import PDFKit

/// Use PDFKit's asynchronous text search. The find highlight belongs to the
/// viewer, independently of the user's selection and any open reply.
@MainActor
final class PDFSearch {
    weak var view: PDFView?
    lazy var finder = DocumentFind(pdf: self)
    var replyHighlight: PDFSelection? {
        didSet { displayHighlights() }
    }

    private var pending: Task<Void, Never>?
    private weak var searching: PDFDocument?
    private var subscriptions = Set<AnyCancellable>()
    private var matches: [PDFSelection] = []
    private var index = 0

    func clear() {
        pending?.cancel()
        pending = nil
        subscriptions.removeAll()
        searching?.cancelFindString()
        searching = nil
        matches.removeAll()
        index = 0
        displayHighlights()
    }

    func search(_ term: String) {
        clear()
        guard !term.isEmpty, let document = view?.document else { return }
        pending = Task { [weak self, weak document] in
            try? await Task.sleep(for: .milliseconds(150))
            guard !Task.isCancelled, let self, let document,
                  view?.document === document, finder.visible, finder.query == term else { return }
            begin(term, in: document)
        }
    }

    private func begin(_ term: String, in document: PDFDocument) {
        let center = NotificationCenter.default
        searching = document
        center.publisher(for: .PDFDocumentDidFindMatch, object: document)
            .receive(on: DispatchQueue.main)
            .sink { [weak self] notification in
                guard let self, searching === view?.document, finder.query == term,
                      let match = notification.userInfo?["PDFDocumentFoundSelection"] as? PDFSelection else { return }
                matches.append(match)
                if matches.count == 1 { move(by: 0) }
            }
            .store(in: &subscriptions)
        center.publisher(for: .PDFDocumentDidEndFind, object: document)
            .receive(on: DispatchQueue.main)
            .sink { [weak self] _ in
                guard let self, searching === view?.document, finder.query == term else { return }
                searching = nil
                subscriptions.removeAll()
                report()
            }
            .store(in: &subscriptions)
        document.beginFindString(term, withOptions: .caseInsensitive)
    }

    func move(by delta: Int) {
        guard !matches.isEmpty else { return }
        index = (index + delta + matches.count) % matches.count
        displayHighlights()
        view?.go(to: matches[index])
        report()
    }

    private func report() {
        finder.report(index: index + 1, total: matches.count, hasEarlier: false)
    }

    private func displayHighlights() {
        var highlights: [PDFSelection] = []
        if let replyHighlight { highlights.append(replyHighlight) }
        if matches.indices.contains(index) {
            let hit = matches[index]
            hit.color = PlatformColor.systemYellow.withAlphaComponent(0.6)
            highlights.append(hit)
        }
        view?.highlightedSelections = highlights.isEmpty ? nil : highlights
    }
}
