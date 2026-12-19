import Foundation

/// What a Return press asks of the composer, from the modifier keys held on the press itself.
public enum ReturnIntent: Equatable {
    case send, lineBreak, queue

    /// `flags` are an NSEvent's modifier flags.
    public static func of(flags: UInt) -> ReturnIntent {
        let shift: UInt = 1 << 17, control: UInt = 1 << 18, option: UInt = 1 << 19, command: UInt = 1 << 20
        if flags & command != 0 { return .queue }
        if flags & (shift | control | option) != 0 { return .lineBreak }
        return .send
    }
}
