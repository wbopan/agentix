import AgentixCore
import Foundation
import Network
import os

/// One task, including failed requests. Keep endpoints categorical and never log URLs,
/// remote addresses, arbitrary headers, or the contents of an error.
final class NetworkTiming: NSObject, URLSessionTaskDelegate {
    private let collected = OSAllocatedUnfairLock<URLSessionTaskMetrics?>(initialState: nil)
    private static let path: NWPathMonitor = {
        let monitor = NWPathMonitor()
        monitor.start(queue: DispatchQueue(label: "network-timing"))
        return monitor
    }()
    private let initialPath = NetworkTiming.path.currentPath
    private let endpoint: String
    private let route: HubEndpoints.Route

    init?(_ request: URLRequest, route: HubEndpoints.Route) {
        self.route = route
        guard request.httpMethod == "GET", let parts = request.url?.pathComponents else { return nil }
        if parts.suffix(2) == ["api", "agents"] { endpoint = "agents" }
        else if parts.suffix(2) == ["v1", "events"] { endpoint = "events" }
        else if parts.suffix(2) == ["v1", "sessions"] { endpoint = "list" }
        else if parts.dropLast().suffix(2) == ["v1", "sessions"] {
            endpoint = request.url?.query?.contains("before=") == true ? "older" : "detail"
        } else if parts.dropLast(2).suffix(2) == ["v1", "sessions"], let last = parts.last,
                  ["peers", "overview"].contains(last) { endpoint = last }
        else { return nil }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didFinishCollecting metrics: URLSessionTaskMetrics) {
        collected.withLock { $0 = metrics }
    }

    static func headers(_ response: URLResponse?) -> [String: Any] {
        guard let http = response as? HTTPURLResponse else { return [:] }
        var fields: [String: Any] = ["status": http.statusCode]
        if let ray = http.value(forHTTPHeaderField: "CF-Ray"),
           ray.wholeMatch(of: /[0-9A-Fa-f]{12,32}-[A-Z]{3}/) != nil {
            fields["ray"] = ray
            fields["pop"] = String(ray.suffix(3))
        }
        if let timing = http.value(forHTTPHeaderField: "Server-Timing"),
           let match = timing.firstMatch(of: /(?:^|,\s*)hub;dur=([0-9.]+)/),
           let ms = Double(match.1), ms.isFinite { fields["hub_ms"] = ms }
        return fields
    }

    func fields(response: URLResponse?, error: Error? = nil) -> [String: Any] {
        let metrics = collected.withLock { $0 }
        let tx = metrics?.transactionMetrics.last
        var data = Self.headers(response ?? tx?.response)
        data["endpoint"] = endpoint
        data["route"] = route.rawValue
        data["code"] = (error as? URLError)?.code.rawValue
        data["transactions"] = metrics?.transactionMetrics.count
        let path = initialPath.status == .satisfied ? initialPath : Self.path.currentPath
        data["interface"] = path.usesInterfaceType(.cellular) ? "cellular" :
            path.usesInterfaceType(.wifi) ? "wifi" : path.usesInterfaceType(.wiredEthernet) ? "wired" : "other"
        data["cellular"] = tx?.isCellular ?? path.usesInterfaceType(.cellular)
        data["expensive"] = tx?.isExpensive ?? path.isExpensive
        data["constrained"] = tx?.isConstrained ?? path.isConstrained
        guard let tx else { return data }
        data["reused"] = tx.isReusedConnection
        data["proto"] = tx.networkProtocolName
        data["body_bytes"] = tx.countOfResponseBodyBytesReceived
        func phase(_ key: String, _ start: Date?, _ end: Date?) {
            guard let start, let end, end >= start else { return }
            data[key] = (end.timeIntervalSince(start) * 1000).rounded()
        }
        phase("dns_ms", tx.domainLookupStartDate, tx.domainLookupEndDate)
        phase("connect_ms", tx.connectStartDate, tx.connectEndDate)
        if tx.networkProtocolName?.hasPrefix("h3") != true {
            phase("tcp_ms", tx.connectStartDate, tx.secureConnectionStartDate ?? tx.connectEndDate)
        }
        phase("tls_ms", tx.secureConnectionStartDate, tx.secureConnectionEndDate)
        phase("request_ms", tx.requestStartDate, tx.requestEndDate)
        phase("ttfb_ms", tx.requestStartDate, tx.responseStartDate)
        phase("download_ms", tx.responseStartDate, tx.responseEndDate)
        return data
    }
}
