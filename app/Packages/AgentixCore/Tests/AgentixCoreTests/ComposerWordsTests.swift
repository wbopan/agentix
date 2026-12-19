// Catalyst composer word boundaries: one reused tokenizer must give
// the answers UIKit's tokenizer gave. Expected rows were recorded from UIKit on macOS 26 (Catalyst, 2026-12-17):
// position(from: offset, toBoundary:.word, inDirection: storage forward / backward) for every offset 0...length,
// -1 for nil.
import Foundation
import Testing
@testable import AgentixCore

@Suite("Composer words")
@MainActor
struct ComposerWordsTests {
    @Test("Word boundaries: one reused tokenizer answers as UIKit's did")
    func wordBoundaries() {
        let recorded: [(String, [Int], [Int])] = [
            ("one two", [3, 3, 3, 4, 7, 7, 7, -1], [-1, 0, 0, 0, 3, 4, 4, 4]),
            ("中文，单词测试", [2, 2, 3, 5, 5, 7, 7, -1], [-1, 0, 0, 2, 3, 3, 5, 5]),
            ("a👩‍🔬 é", [1, 6, 6, 6, 6, 6, 7, 8, -1], [-1, 0, 1, 1, 1, 1, 1, 6, 7]),
            ("", [-1], [-1]),
            ("Hello, world! It's 3.14 here.",
             [5, 5, 5, 5, 5, 7, 7, 12, 12, 12, 12, 12, 14, 14, 18, 18, 18, 18, 19, 23, 23, 23, 23, 24, 28, 28, 28, 28, -1, -1],
             [-1, 0, 0, 0, 0, 0, 5, 5, 7, 7, 7, 7, 7, 12, 12, 14, 14, 14, 14, 18, 19, 19, 19, 19, 23, 24, 24, 24, 24, 28]),
            ("混合 English 和中文text混排123数字。",
             [2, 2, 3, 10, 10, 10, 10, 10, 10, 10, 11, 12, 14, 14, 18, 18, 18, 18, 19, 20, 23, 23, 23, 25, 25, 26, -1],
             [-1, 0, 0, 2, 3, 3, 3, 3, 3, 3, 3, 10, 11, 12, 12, 14, 14, 14, 14, 18, 19, 20, 20, 20, 23, 23, 25]),
            ("line one\n\nline three\n",
             [4, 4, 4, 4, 5, 8, 8, 8, 10, 10, 14, 14, 14, 14, 15, 20, 20, 20, 20, 20, -1, -1],
             [-1, 0, 0, 0, 0, 4, 5, 5, 5, 8, 8, 10, 10, 10, 10, 14, 15, 15, 15, 15, 15, 20]),
            ("日本語のテキストです。", [2, 2, 3, 4, 8, 8, 8, 8, 10, 10, -1, -1], [-1, 0, 0, 2, 3, 4, 4, 4, 4, 8, 8, 10]),
        ]

        // One instance for every text, as the composer keeps it for the whole draft.
        let words = ComposerWords()
        for (text, forward, backward) in recorded {
            words.set(text)
            #expect(!words.stale && words.length == (text as NSString).length, "\(text.debugDescription) is loaded")
            for p in 0...words.length {
                // The rows were recorded on macOS 26 (和|中文: 11..12, 12..14). macOS 27's Chinese
                // dictionary splits 和中文 as 和中|文 (11..13, 13..14), moving forward(11..12) to 13,
                // backward(13) to 11, and backward(14) to 13; everything else matches strictly.
                let forwardDrift = text.hasPrefix("混合") && (p == 11 || p == 12)
                let backwardDrift = text.hasPrefix("混合") && (p == 13 || p == 14)
                let fwd = words.forward(p) ?? -1
                if forwardDrift {
                    #expect(fwd == forward[p] || fwd == 13, "\(text.debugDescription) forward from \(p): \(fwd), expected \(forward[p]) (macOS 26) or 13 (macOS 27)")
                } else {
                    #expect(fwd == forward[p], "\(text.debugDescription) forward from \(p): \(fwd), UIKit \(forward[p])")
                }
                let bwd = words.backward(p) ?? -1
                if backwardDrift {
                    let expected27 = p == 13 ? 11 : 13
                    #expect(bwd == backward[p] || bwd == expected27, "\(text.debugDescription) backward from \(p): \(bwd), expected \(backward[p]) (macOS 26) or \(expected27) (macOS 27)")
                } else {
                    #expect(bwd == backward[p], "\(text.debugDescription) backward from \(p): \(bwd), UIKit \(backward[p])")
                }
            }
        }

        // The word under the caret, and nothing outside the text.
        words.set("one two")
        #expect(words.enclosingForward(1).map { [$0.location, $0.length] } == [0, 3], "forward encloses the word at the caret")
        #expect(words.enclosingBackward(3).map { [$0.location, $0.length] } == [0, 3], "backward encloses the word before the caret")
        #expect(words.enclosingForward(3) == nil, "no word on a space")
        #expect(words.enclosingForward(7) == nil && words.enclosingBackward(0) == nil, "nothing past either end")

        // The tokenizer keeps its own copy: changing the source string after set does not move the answers.
        let source = NSMutableString(string: "alpha beta")
        words.set(source as String)
        source.setString("x")
        #expect(words.forward(0) == 5 && words.length == 10, "answers come from the text given to set()")
    }
}
