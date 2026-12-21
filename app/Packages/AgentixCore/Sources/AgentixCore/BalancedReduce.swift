import Foundation

/// Combines elements left-to-right in a balanced binary tree (`O(log n)` depth) rather than a
/// linear fold (`O(n)` depth).
///
/// SwiftUI's `Text` concatenation (`Text("\(a)\(b)")`) stores nested binary nodes that layout and
/// `TextRenderer` traverse recursively on the main thread. On iOS (1 MB Thread 0 stack), a linear
/// fold over ~100–150 `@agent` spans overflows the stack guard (`SIGSEGV`); balanced pairwise
/// reduction keeps depth at `ceil(log2(n))`.
public enum BalancedReduce {
    public static func combine<T>(_ items: [T], empty: T, _ merge: (T, T) -> T) -> T {
        guard !items.isEmpty else { return empty }
        var level = items
        while level.count > 1 {
            var next: [T] = []
            next.reserveCapacity((level.count + 1) / 2)
            var i = 0
            while i < level.count {
                if i + 1 < level.count {
                    next.append(merge(level[i], level[i + 1]))
                } else {
                    next.append(level[i])
                }
                i += 2
            }
            level = next
        }
        return level[0]
    }
}
