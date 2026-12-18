import Foundation

// Composer menus and Return.
nonisolated(unsafe) var failed = 0
func check(_ cond: Bool, _ msg: String) {
    if !cond {
        fputs("FAIL: \(msg)\n", stderr)
        failed += 1
    }
}

func token(_ text: String, _ caret: Int? = nil) -> ComposerTrigger.Token? {
    let ns = text as NSString
    return ComposerTrigger.token(in: ns, caret: caret ?? ns.length)
}

// Anywhere in the draft: at the start, after a space, right after Chinese, English or punctuation.
check(token("@fr") == .init(kind: .mention, range: NSRange(location: 0, length: 3), query: "fr"), "@ at the start")
check(token("/rev") == .init(kind: .slash, range: NSRange(location: 0, length: 4), query: "rev"), "/ at the start")
check(token("问一下@fr")?.query == "fr" && token("问一下@fr")?.range == NSRange(location: 3, length: 3), "@ right after Chinese")
check(token("请帮我/rev")?.kind == .slash && token("请帮我/rev")?.query == "rev", "/ right after Chinese")
check(token("hello@fr")?.kind == .mention, "@ right after English")
check(token("look at this /rev")?.query == "rev", "/ after a space, mid-message")
check(token("（@fr")?.kind == .mention && token("。/rev")?.kind == .slash, "after punctuation")
check(token("你好＠fr")?.kind == .mention && token("你好／rev")?.kind == .slash, "full-width triggers")
check(token("@") == .init(kind: .mention, range: NSRange(location: 0, length: 1), query: ""), "a bare trigger")

// A space or a line break ends the token; the nearest trigger wins.
check(token("@frontend ") == nil, "space closes the mention")
check(token("/rev\nmore") == nil, "a line break closes the command")
check(token("@a/b")?.kind == .slash && token("@a/b")?.query == "b", "nearest trigger")
check(token("plain text") == nil && token("") == nil, "no trigger")

// The caret decides, not the end of the text.
check(token("@fr and more", 3)?.query == "fr", "token at a caret before the end")
check(token("a @fr b", 7) == nil, "caret after the token")

// Picking replaces only the trigger and query, never the text before it.
let draft = "先看一下这里@fro" as NSString
if let t = ComposerTrigger.token(in: draft, caret: draft.length) {
    check(draft.replacingCharacters(in: t.range, with: "@frontend ") == "先看一下这里@frontend ", "replace only the token")
} else { check(false, "token for replacement") }

// UTF-16 offsets with emoji before the trigger.
check(token("👍@fr")?.range == NSRange(location: 2, length: 3), "range in UTF-16 after an emoji")

// Only typing the trigger opens a menu: the key alone, or an input method committing text that ends with it.
let at5 = NSRange(location: 5, length: 3)
check(ComposerTrigger.typed("@", at: 5, composing: false, token: at5), "typed @")
check(ComposerTrigger.typed("／", at: 5, composing: false, token: at5), "typed full-width slash")
check(ComposerTrigger.typed("你好@", at: 3, composing: true, token: at5), "an input method commits text ending with @")
check(!ComposerTrigger.typed("see https://x.com/", at: -12, composing: false, token: at5), "a paste ending with / does not open")
check(!ComposerTrigger.typed("a@sw", at: 4, composing: false, token: at5), "a paste holding @ does not open")
check(!ComposerTrigger.typed("s", at: 6, composing: false, token: at5), "typing into an old token does not open")
check(!ComposerTrigger.typed("@", at: 9, composing: false, token: at5), "a trigger typed elsewhere")
check(!ComposerTrigger.typed("", at: 5, composing: false, token: at5), "a deletion")

// Return goes by the keys held on the press itself.
let shift: UInt = 1 << 17, control: UInt = 1 << 18, option: UInt = 1 << 19, command: UInt = 1 << 20, caps: UInt = 1 << 16
check(ReturnIntent.of(flags: 0) == .send, "Return sends")
check(ReturnIntent.of(flags: caps) == .send, "Caps Lock does not change Return")
check(ReturnIntent.of(flags: shift) == .lineBreak, "Shift-Return breaks the line")
check(ReturnIntent.of(flags: option) == .lineBreak && ReturnIntent.of(flags: control) == .lineBreak, "Option or Control-Return breaks the line")
check(ReturnIntent.of(flags: command) == .queue && ReturnIntent.of(flags: command | shift) == .queue, "⌘Return queues")

if failed > 0 { exit(1) }
print("composer trigger tests: ok")
