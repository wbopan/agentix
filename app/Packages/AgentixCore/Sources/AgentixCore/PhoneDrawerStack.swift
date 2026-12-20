import Foundation

/// Pure state machine for the iPhone right-drawer push stack (`Nav.phoneStack` /
/// `Nav.phoneStackOverChat`), keeping in-place replacements (such as recycled member sessions)
/// deduplicated without pushing duplicate entries or losing `overChat` state.
public struct PhoneDrawerStack<Page: Hashable>: Equatable {
    /// Pages pushed above the Overview (or above the main chat when `overChat` is true), top last.
    public var pages: [Page]
    /// Whether the bottom page of `pages` was opened directly over the main chat (no Overview under it).
    public var overChat: Bool

    public init(pages: [Page] = [], overChat: Bool = false) {
        self.pages = pages
        self.overChat = overChat
    }

    /// Whether popping the top page reveals another page inside the drawer (rather than the main chat).
    public var popsInDrawer: Bool {
        !pages.isEmpty && !(pages.count == 1 && overChat)
    }

    /// The page revealed when popping the top page inside the drawer, or `nil` when returning to Overview.
    public var pageUnderTop: Page? {
        pages.dropLast().last
    }

    /// Clears the stack back to the Overview.
    public mutating func reset() {
        pages = []
        overChat = false
    }

    /// Synchronizes the stack with a new active `page`.
    /// Returns `true` when `page` was newly pushed onto an already-open drawer and should animate in.
    @discardableResult
    public mutating func sync(to page: Page, isOverview: Bool, drawerOpen: Bool) -> Bool {
        if isOverview {
            reset()
            return false
        }
        if let index = pages.firstIndex(of: page) {
            pages.removeSubrange((index + 1)...)
            return false
        }
        if drawerOpen {
            if pages.isEmpty { overChat = false }
            pages.append(page)
            return true
        } else {
            pages = [page]
            overChat = true
            return false
        }
    }

    /// Swaps the top page in place without pushing, deduplicating any earlier occurrence.
    public mutating func replaceTop(with page: Page) {
        guard !pages.isEmpty else { return }
        if pages.last == page { return }
        pages[pages.count - 1] = page
        pages = Self.deduplicatedKeepingLast(pages)
    }

    /// Rewrites pages in place (e.g. when a member session is recycled to a fresh ID), preserving
    /// `overChat` and deduplicating collisions while keeping the topmost occurrence so `pages.last`
    /// stays aligned with the active page.
    @discardableResult
    public mutating func mapPagesInPlace(_ transform: (Page) -> Page?) -> Bool {
        let next = Self.deduplicatedKeepingLast(pages.compactMap(transform))
        if next.isEmpty {
            let changed = !pages.isEmpty || overChat
            reset()
            return changed
        }
        guard next != pages else { return false }
        pages = next
        return true
    }

    private static func deduplicatedKeepingLast(_ input: [Page]) -> [Page] {
        var seen: Set<Page> = []
        var reversed: [Page] = []
        reversed.reserveCapacity(input.count)
        for entry in input.reversed() {
            if seen.insert(entry).inserted {
                reversed.append(entry)
            }
        }
        return Array(reversed.reversed())
    }
}

extension PhoneDrawerStack: Sendable where Page: Sendable {}
