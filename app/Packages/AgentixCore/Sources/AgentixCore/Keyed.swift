import Foundation
import Observation

/// A dictionary whose readers observe only the keys they read.
///
/// `AppModel` kept every chat's transcript in one observed dictionary, and every swarm in another.
/// Observation is per property, so one streamed item in one chat woke every view that had read
/// any chat (the chat list, the split view's root, every header), several times a second while an
/// agent worked. Here a view that reads `details[id]` is woken by a change to that chat alone, and
/// a write of the value a key already holds wakes nobody.
@Observable
public final class KeyedTick {
    public var count = 0

    public init() {}
}

@MainActor
public final class Keyed<Value: Equatable> {
    private var values: [String: Value] = [:]
    private var ticks: [String: KeyedTick] = [:]
    /// Moves on every change: for readers of the whole collection.
    private let anyChange = KeyedTick()
    /// Called after every change, with the key.
    public var onChange: ((String) -> Void)?

    private func tick(_ key: String) -> KeyedTick {
        if let tick = ticks[key] { return tick }
        let tick = KeyedTick()
        ticks[key] = tick
        return tick
    }

    public subscript(key: String) -> Value? {
        get {
            _ = tick(key).count
            return values[key]
        }
        set {
            guard values[key] != newValue else { return }
            values[key] = newValue
            tick(key).count += 1
            anyChange.count += 1
            onChange?(key)
        }
    }

    /// How many times `key`'s value has changed: a cheap stand-in for the value itself when a view
    /// only needs to know that it changed.
    public func revision(_ key: String) -> Int { tick(key).count }

    /// Every entry. Reading it observes every change.
    public var all: [String: Value] {
        _ = anyChange.count
        return values
    }

    /// The entry without observing it, for the model's own bookkeeping.
    public func peek(_ key: String) -> Value? { values[key] }
    public var count: Int { values.count }
    public var keys: Dictionary<String, Value>.Keys { values.keys }

    public init() {}
}
