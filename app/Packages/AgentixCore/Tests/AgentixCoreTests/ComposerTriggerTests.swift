// Composer menus and Return.
import Foundation
import Testing
@testable import AgentixCore

private func token(_ text: String, _ caret: Int? = nil) -> ComposerTrigger.Token? {
    let ns = text as NSString
    return ComposerTrigger.token(in: ns, caret: caret ?? ns.length)
}

@Suite("Composer trigger")
@MainActor
struct ComposerTriggerTests {
    @Test("Anywhere in the draft: at the start, after a space, right after Chinese, English or punctuation.")
    func anywhereInTheDraftAtTheStart() {
        #expect(token("@fr") == .init(kind: .mention, range: NSRange(location: 0, length: 3), query: "fr"), "@ at the start")
        #expect(token("/rev") == .init(kind: .slash, range: NSRange(location: 0, length: 4), query: "rev"), "/ at the start")
        #expect(token("问一下@fr")?.query == "fr" && token("问一下@fr")?.range == NSRange(location: 3, length: 3), "@ right after Chinese")
        #expect(token("请帮我/rev")?.kind == .slash && token("请帮我/rev")?.query == "rev", "/ right after Chinese")
        #expect(token("hello@fr")?.kind == .mention, "@ right after English")
        #expect(token("look at this /rev")?.query == "rev", "/ after a space, mid-message")
        #expect(token("（@fr")?.kind == .mention && token("。/rev")?.kind == .slash, "after punctuation")
        #expect(token("你好＠fr")?.kind == .mention && token("你好／rev")?.kind == .slash, "full-width triggers")
        #expect(token("@") == .init(kind: .mention, range: NSRange(location: 0, length: 1), query: ""), "a bare trigger")
    }

    @Test("A space or a line break ends the token; the nearest trigger wins.")
    func aSpaceOrALineBreakEnds() {
        #expect(token("@frontend ") == nil, "space closes the mention")
        #expect(token("/rev\nmore") == nil, "a line break closes the command")
        #expect(token("@a/b")?.kind == .slash && token("@a/b")?.query == "b", "nearest trigger")
        #expect(token("plain text") == nil && token("") == nil, "no trigger")
    }

    @Test("The caret decides, not the end of the text.")
    func theCaretDecidesNotTheEndOf() {
        #expect(token("@fr and more", 3)?.query == "fr", "token at a caret before the end")
        #expect(token("a @fr b", 7) == nil, "caret after the token")
    }

    @Test("Picking replaces only the trigger and query, never the text before it.")
    func pickingReplacesOnlyTheTriggerAndQuery() {
        let draft = "先看一下这里@fro" as NSString
        if let t = ComposerTrigger.token(in: draft, caret: draft.length) {
            #expect(draft.replacingCharacters(in: t.range, with: "@frontend ") == "先看一下这里@frontend ", "replace only the token")
        } else { Issue.record("token for replacement") }
    }

    @Test("UTF-16 offsets with emoji before the trigger.")
    func utf16OffsetsWithEmojiBeforeThe() {
        #expect(token("👍@fr")?.range == NSRange(location: 2, length: 3), "range in UTF-16 after an emoji")
    }

    @Test("Only typing the trigger opens a menu: the key alone, or an input method committing text that ends with it.")
    func onlyTypingTheTriggerOpensAMenu() {
        let at5 = NSRange(location: 5, length: 3)
        #expect(ComposerTrigger.typed("@", at: 5, composing: false, token: at5), "typed @")
        #expect(ComposerTrigger.typed("／", at: 5, composing: false, token: at5), "typed full-width slash")
        #expect(ComposerTrigger.typed("你好@", at: 3, composing: true, token: at5), "an input method commits text ending with @")
        #expect(!ComposerTrigger.typed("see https://x.com/", at: -12, composing: false, token: at5), "a paste ending with / does not open")
        #expect(!ComposerTrigger.typed("a@sw", at: 4, composing: false, token: at5), "a paste holding @ does not open")
        #expect(!ComposerTrigger.typed("s", at: 6, composing: false, token: at5), "typing into an old token does not open")
        #expect(!ComposerTrigger.typed("@", at: 9, composing: false, token: at5), "a trigger typed elsewhere")
        #expect(!ComposerTrigger.typed("", at: 5, composing: false, token: at5), "a deletion")
    }

    @Test("Only the query up to the UTF-16 caret is ranked")
    func mentionAtCaret() {
        #expect(token("接管 @P") == .init(kind: .mention, range: NSRange(location: 3, length: 2), query: "P"))
        #expect(token("👍接管＠项目 后文", 6)?.query == "项")
        #expect(token("👍接管＠项目 后文", 5)?.query == "")
        #expect(token("👍接管＠项目 后文", 4) == nil)
        #expect(token("接管 @P\n下一行") == nil)
    }

    @Test("Completions fit whole rows above the keyboard and below the toolbar")
    func completionHeight() {
        for room in -20...500 {
            let height = CompletionLayout.height(count: 30, available: CGFloat(room), maxRows: 8)
            #expect(height <= CGFloat(max(room, 0)))
            #expect(height == 0 || (Int(height) - 10) % 38 == 0)
        }
        #expect(CompletionLayout.height(count: 30, available: 220, maxRows: 5) == 200)
        #expect(CompletionLayout.height(count: 1, available: 500, maxRows: 8) == 48)
        #expect(CompletionLayout.height(count: 30, available: 47, maxRows: 8) == 0)
    }

    @Test("Return sends on a completed miss, never while loading or when matches cannot fit")
    func returnWithCompletion() {
        #expect(ReturnIntent.completionAction(loading: true, hasMatches: false, visible: false) == .wait)
        #expect(ReturnIntent.completionAction(loading: true, hasMatches: true, visible: true) == .wait)
        #expect(ReturnIntent.completionAction(loading: false, hasMatches: false, visible: false) == .send)
        #expect(ReturnIntent.completionAction(loading: false, hasMatches: true, visible: false) == .wait)
        #expect(ReturnIntent.completionAction(loading: false, hasMatches: true, visible: true) == .pick)
    }

    @Test("Return goes by the keys held on the press itself.")
    func returnGoesByTheKeysHeldOn() {
        let shift: UInt = 1 << 17, control: UInt = 1 << 18, option: UInt = 1 << 19, command: UInt = 1 << 20, caps: UInt = 1 << 16
        #expect(ReturnIntent.of(flags: 0) == .send, "Return sends")
        #expect(ReturnIntent.of(flags: caps) == .send, "Caps Lock does not change Return")
        #expect(ReturnIntent.of(flags: shift) == .lineBreak, "Shift-Return breaks the line")
        #expect(ReturnIntent.of(flags: option) == .lineBreak && ReturnIntent.of(flags: control) == .lineBreak, "Option or Control-Return breaks the line")
        #expect(ReturnIntent.of(flags: command) == .queue && ReturnIntent.of(flags: command | shift) == .queue, "⌘Return queues")
    }
}
