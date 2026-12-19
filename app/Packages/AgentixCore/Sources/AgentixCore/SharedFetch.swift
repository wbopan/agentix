import Foundation
import Observation

/// One value fetched from the runner and shown by several views (Settings' agy config and quota).
///
/// The request runs in a Task this store owns, so a view going away never cancels it: pushing a
/// page inside a NavigationStack cancels the `.task` of the page underneath, which used to cancel
/// `/v1/usage` mid-flight and leave Usage showing "cancelled". Callers only wait.
/// Every caller joins the request in flight instead of sending a second one, a failed or cancelled
/// load leaves the value empty so the next `load` tries again, and a cancellation is never an error.
@Observable @MainActor
public final class SharedFetch<Value: Sendable> {
    public var value: Value?
    /// The last real failure, for the pane to show. Cleared when a new attempt starts.
    public var error: String?
    @ObservationIgnored private var inFlight: Task<Void, Never>?

    /// Starts `fetch` unless the value is already here (`refresh` fetches anyway) and returns the
    /// request to wait on: the one already in flight if there is one, nil when there is nothing to do.
    @discardableResult
    public func load(refresh: Bool = false, _ fetch: @escaping @Sendable @MainActor () async throws -> Value) -> Task<Void, Never>? {
        if let inFlight { return inFlight }
        if value != nil, !refresh { return nil }
        error = nil
        let task = Task { @MainActor in
            do {
                let v = try await fetch()
                self.value = v
                self.error = nil
            } catch {
                if !isCancellation(error) { self.error = error.localizedDescription }
            }
            self.inFlight = nil
        }
        inFlight = task
        return task
    }

    public init() {}
}

/// A request that was called off (the caller's task, or URLSession's -999 "cancelled"): never an error to show.
public nonisolated func isCancellation(_ error: Error) -> Bool {
    if error is CancellationError { return true }
    if let u = error as? URLError, u.code == .cancelled { return true }
    let ns = error as NSError
    return ns.domain == NSURLErrorDomain && ns.code == NSURLErrorCancelled
}
