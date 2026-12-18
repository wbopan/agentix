// Unit tests for SharedFetch.
// Run by scripts/agent-state-check.js, which compiles this with Swarm/SharedFetch.swift.
import Foundation

nonisolated(unsafe) var failures = 0
func check(_ cond: Bool, _ what: String, line: Int = #line) {
    if !cond { failures += 1; print("FAIL line \(line): \(what)") }
}

@MainActor final class Counter { var n = 0 }
struct Boom: LocalizedError { var errorDescription: String? { "boom" } }

/// A slow fetch like the hub's /v1/usage. Task.sleep throws CancellationError if the request's own task is cancelled.
func slow<V: Sendable>(_ v: V, _ calls: Counter, ms: Int = 80) -> @Sendable @MainActor () async throws -> V {
    { calls.n += 1; try await Task.sleep(for: .milliseconds(ms)); return v }
}

// 1. The view that started the load goes away mid-flight (push inside a NavigationStack cancels its
//    `.task`): the request keeps going, lands, and nothing says "cancelled".
do {
    let usage = SharedFetch<Int>()
    let calls = Counter()
    let viewTask = Task { @MainActor in await usage.load(slow(42, calls))?.value }
    try? await Task.sleep(for: .milliseconds(10))
    viewTask.cancel()
    // The pushed Usage page asks too: it joins, no second request.
    await usage.load(slow(99, calls))?.value
    check(usage.value == 42, "request survives the cancelled caller and its value lands")
    check(usage.error == nil, "no error after the caller was cancelled")
    check(calls.n == 1, "the pushed page joined the request in flight (calls=\(calls.n))")
}

// 2. Concurrent loads share one request; a loaded value is not fetched again unless refreshed.
do {
    let f = SharedFetch<String>()
    let calls = Counter()
    let a = f.load(slow("a", calls))
    let b = f.load(slow("b", calls))
    check(a != nil && b != nil, "both callers get a task to wait on")
    await a?.value
    await b?.value
    check(calls.n == 1 && f.value == "a", "concurrent loads send one request (calls=\(calls.n))")
    check(f.load(slow("c", calls)) == nil, "loaded value: plain load does nothing")
    await f.load(refresh: true, slow("d", calls))?.value
    check(calls.n == 2 && f.value == "d", "refresh fetches again")
}

// 3. A cancellation from below (URLSession -999, CancellationError) is never written as an error,
//    leaves the value empty, and the next load tries again.
for (name, err) in [("URLError.cancelled", URLError(.cancelled) as Error),
                    ("NSURLErrorDomain -999", NSError(domain: NSURLErrorDomain, code: NSURLErrorCancelled) as Error),
                    ("CancellationError", CancellationError() as Error)] {
    let f = SharedFetch<Int>()
    await f.load { throw err }?.value
    check(f.error == nil, "\(name) is not shown as an error")
    check(f.value == nil, "\(name) does not mark the value loaded")
    let retry = f.load { 7 }
    check(retry != nil, "\(name): next load retries")
    await retry?.value
    check(f.value == 7 && f.error == nil, "\(name): retry loads the value")
}

// 4. A real failure is shown, and the next load retries and clears it.
do {
    let f = SharedFetch<Int>()
    await f.load { throw Boom() }?.value
    check(f.error == "boom" && f.value == nil, "real error is shown (error=\(f.error ?? "nil"))")
    await f.load { 5 }?.value
    check(f.value == 5 && f.error == nil, "retry after a real error loads and clears it")
    // A failed refresh keeps what is shown and reports the error.
    await f.load(refresh: true) { throw Boom() }?.value
    check(f.value == 5 && f.error == "boom", "failed refresh keeps the old value")
}

// 5. Two stores fail independently: config's error never lands on usage.
do {
    let config = SharedFetch<Int>()
    let usage = SharedFetch<Int>()
    let calls = Counter()
    let c = config.load { throw Boom() }
    let u = usage.load(slow(3, calls))
    await c?.value
    await u?.value
    check(config.error == "boom" && usage.error == nil && usage.value == 3, "errors stay with their own store")
}

check(isCancellation(URLError(.cancelled)) && !isCancellation(URLError(.timedOut)) && !isCancellation(Boom()),
      "isCancellation only matches cancellations")

if failures > 0 { print("shared fetch tests: \(failures) failure(s)"); exit(1) }
print("shared fetch tests: ok")
