import Foundation

/// Navigation only. Neither a link nor a web fragment can change the configured Hub.
public enum DeepLink: Equatable, Sendable {
    case chat(String, message: String?)
    case agent(String)
    case wiki
    case wikiFile(String)
    case channels
    case channel(String, post: Int?)
    case settings(String?)

    public init?(_ url: URL, endpoints: HubEndpoints? = nil) {
        guard let parts = URLComponents(url: url, resolvingAgainstBaseURL: false),
              parts.user == nil, parts.password == nil else { return nil }
        if parts.scheme?.lowercased() != "agentix" {
            guard let endpoints, let fragment = parts.percentEncodedFragment,
                  fragment.hasPrefix("/"), !fragment.hasPrefix("//"), parts.query == nil,
                  [endpoints.primary, endpoints.alternate].contains(where: { address in
                      guard !address.isEmpty, let base = URLComponents(string: address) else { return false }
                      return base.scheme?.lowercased() == parts.scheme?.lowercased()
                          && base.host?.lowercased() == parts.host?.lowercased() && base.port == parts.port
                          && base.path.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
                              == parts.path.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
                  }),
                  let native = URL(string: "agentix:/" + fragment, encodingInvalidCharacters: false),
                  let link = Self(native) else { return nil }
            self = link
            return
        }
        guard parts.port == nil, let host = parts.host,
              !parts.percentEncodedPath.lowercased().contains("%2f") else { return nil }
        let id = String(parts.path.dropFirst())
        if host == "wiki", !id.isEmpty {
            guard parts.query == nil, parts.fragment == nil, id.hasSuffix(".md"),
                  id.rangeOfCharacter(from: .controlCharacters.union(CharacterSet(charactersIn: "%?#\\:\""))) == nil,
                  id.split(separator: "/", omittingEmptySubsequences: false).allSatisfy({
                      !$0.isEmpty && !$0.hasPrefix(".")
                  }) else { return nil }
            self = .wikiFile(id)
            return
        }
        guard !id.contains("/"), id != ".", id != "..",
              id.rangeOfCharacter(from: .controlCharacters.union(.whitespacesAndNewlines)
                  .union(CharacterSet(charactersIn: "%?#\\"))) == nil else { return nil }
        if host == "channels", !id.isEmpty {
            guard parts.query == nil, id.wholeMatch(of: /[A-Za-z0-9][A-Za-z0-9_.-]{0,39}/) != nil else { return nil }
            if let fragment = parts.fragment {
                guard let seq = Int(fragment), seq > 0, String(seq) == fragment else { return nil }
                self = .channel(id, post: seq)
            } else {
                self = .channel(id, post: nil)
            }
            return
        }
        guard parts.fragment == nil else { return nil }
        let items = parts.queryItems ?? []
        guard items.isEmpty || (host == "chat" && items.count == 1 && items.first?.name == "msg"
                               && items.first?.value?.isEmpty == false) else { return nil }
        switch host {
        case "chat" where !id.isEmpty: self = .chat(id, message: items.first?.value)
        case "agent" where !id.isEmpty: self = .agent(id)
        case "wiki" where id.isEmpty: self = .wiki
        case "channels" where id.isEmpty: self = .channels
        case "settings": self = .settings(id.isEmpty ? nil : id)
        default: return nil
        }
    }

    public var url: URL? {
        var parts = URLComponents()
        parts.scheme = "agentix"
        switch self {
        case .agent(let name): parts.host = "agent"; parts.path = "/" + name
        case .chat(let id, let message):
            parts.host = "chat"
            parts.path = "/" + id
            if let message { parts.queryItems = [URLQueryItem(name: "msg", value: message)] }
        case .wiki: parts.host = "wiki"
        case .wikiFile(let path): parts.host = "wiki"; parts.path = "/" + path
        case .channels: parts.host = "channels"
        case .channel(let name, let post):
            parts.host = "channels"
            parts.path = "/" + name
            parts.fragment = post.map(String.init)
        case .settings(let pane):
            parts.host = "settings"
            if let pane { parts.path = "/" + pane }
        }
        guard let url = parts.url, Self(url) == self else { return nil }
        return url
    }
}
