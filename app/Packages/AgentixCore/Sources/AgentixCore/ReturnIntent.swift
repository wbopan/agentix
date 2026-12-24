import Foundation

/// What a Return press asks of the composer, from the modifier keys held on the press itself.
public enum ReturnIntent: Equatable {
    case send, lineBreak, queue

    /// A pending or hidden suggestion must never turn an attempted pick into a send.
    public enum CompletionAction { case send, pick, wait }

    public static func completionAction(loading: Bool, hasMatches: Bool, visible: Bool) -> CompletionAction {
        if loading { return .wait }
        if !hasMatches { return .send }
        return visible ? .pick : .wait
    }

    /// `flags` are an NSEvent's modifier flags.
    public static func of(flags: UInt) -> ReturnIntent {
        let shift: UInt = 1 << 17, control: UInt = 1 << 18, option: UInt = 1 << 19, command: UInt = 1 << 20
        if flags & command != 0 { return .queue }
        if flags & (shift | control | option) != 0 { return .lineBreak }
        return .send
    }
}
