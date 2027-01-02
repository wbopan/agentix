import Foundation

public struct OnboardingEngine: Codable, Equatable, Identifiable, Sendable {
    public let id: String
    public let family: String
    public let label: String
    public let defaultModel: String

    public init(id: String, family: String, label: String, defaultModel: String) {
        self.id = id
        self.family = family
        self.label = label
        self.defaultModel = defaultModel
    }
}

public struct OnboardingPerson: Codable, Equatable, Sendable {
    public let id: String
    public let name: String
    public let lang: String
    /// The Hub detected `lang` from its system and nobody chose it, so the app's own language fits better.
    public let langAuto: Bool?

    public init(id: String, name: String, lang: String, langAuto: Bool? = nil) {
        self.id = id
        self.name = name
        self.lang = lang
        self.langAuto = langAuto
    }
}

public struct OnboardingStatusResponse: Codable, Equatable, Sendable {
    public let completed: Bool
    public let needsOnboarding: Bool
    public let setupStatus: String?
    public let person: OnboardingPerson
    public let machine: String?
    public let engines: [OnboardingEngine]
    public let repos: [String]
    public let homeSession: String?
    public let setupAgent: String?
    public let setupSession: String?

    public init(
        completed: Bool,
        needsOnboarding: Bool,
        setupStatus: String? = nil,
        person: OnboardingPerson,
        machine: String?,
        engines: [OnboardingEngine],
        repos: [String],
        homeSession: String?,
        setupAgent: String?,
        setupSession: String?
    ) {
        self.completed = completed
        self.needsOnboarding = needsOnboarding
        self.setupStatus = setupStatus
        self.person = person
        self.machine = machine
        self.engines = engines
        self.repos = repos
        self.homeSession = homeSession
        self.setupAgent = setupAgent
        self.setupSession = setupSession
    }
}

public enum OnboardingGoal: String, CaseIterable, Identifiable, Codable, Sendable {
    case repos
    case memory
    case remote
    case sandbox

    public var id: String { rawValue }

    public var title: String {
        switch self {
        case .repos: "Add Git Repositories"
        case .memory: "Initialize Shared Memory"
        case .remote: "Phone and Remote Access"
        case .sandbox: "Sandbox and Engine Defaults"
        }
    }

    public var subtitle: String {
        switch self {
        case .repos: "Clone or register repositories into ~/projects"
        case .memory: "Set up your profile. Automatic reviews use your coding engine’s quota."
        case .remote: "Configure Tailscale or Cloudflare tunnel"
        case .sandbox: "Review Seatbelt, bubblewrap, and models"
        }
    }

    public static let defaultSelection: [OnboardingGoal] = [.repos, .memory]
}

public struct OnboardingStartRequest: Encodable, Equatable, Sendable {
    public let name: String?
    public let lang: String?
    public let goals: [String]?
    public let skip: Bool?

    public init(name: String? = nil, lang: String? = nil, goals: [OnboardingGoal]? = nil, skip: Bool? = nil) {
        let trimmed = name?.trimmingCharacters(in: .whitespacesAndNewlines)
        self.name = (trimmed?.isEmpty == false) ? trimmed : nil
        self.lang = lang
        self.goals = goals?.map(\.rawValue)
        self.skip = skip
    }
}

public struct OnboardingStartResponse: Decodable, Equatable, Sendable {
    public let ok: Bool
    public let skipped: Bool?
    public let alreadyStarted: Bool?
    public let pending: Bool?
    public let agent: String?
    public let sessionId: String?
    public let channel: String?

    public init(
        ok: Bool,
        skipped: Bool? = nil,
        alreadyStarted: Bool? = nil,
        pending: Bool? = nil,
        agent: String? = nil,
        sessionId: String? = nil,
        channel: String? = nil
    ) {
        self.ok = ok
        self.skipped = skipped
        self.alreadyStarted = alreadyStarted
        self.pending = pending
        self.agent = agent
        self.sessionId = sessionId
        self.channel = channel
    }
}

/// Parses a pasted Hub address, `./agentix up` Web sign-in link (`/?token=...`), or `/mcp/<token>` URL.
public struct OnboardingConnectionInput: Equatable, Sendable {
    public let base: String
    public let token: String?

    public init(base: String, token: String?) {
        self.base = base
        self.token = token
    }

    public static func parse(_ rawInput: String) -> OnboardingConnectionInput? {
        let trimmed = rawInput.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, let components = URLComponents(string: trimmed) else { return nil }
        guard let scheme = components.scheme?.lowercased(),
              scheme == "http" || scheme == "https",
              let host = components.host, !host.isEmpty,
              components.user == nil, components.password == nil else { return nil }

        var token: String?
        if let queryToken = components.queryItems?.first(where: { $0.name == "token" })?.value?
            .trimmingCharacters(in: .whitespacesAndNewlines),
           !queryToken.isEmpty {
            token = queryToken
        }

        let path = components.path
        if token == nil, path.hasPrefix("/mcp/") {
            let candidate = String(path.dropFirst("/mcp/".count))
                .trimmingCharacters(in: CharacterSet(charactersIn: "/"))
            if !candidate.isEmpty, !candidate.contains("/") {
                token = candidate
            }
        }

        var baseComponents = URLComponents()
        baseComponents.scheme = scheme
        baseComponents.host = host
        baseComponents.port = components.port
        if !path.isEmpty && path != "/" && !path.hasPrefix("/mcp/") {
            let cleanedPath = path.hasSuffix("/") ? String(path.dropLast()) : path
            baseComponents.path = cleanedPath
        }
        guard let base = baseComponents.string, HubEndpoints.valid(base, alternate: false) else { return nil }
        return OnboardingConnectionInput(base: base, token: token)
    }
}

/// Decides when the first-run Apple-native onboarding sheet should present automatically.
public enum OnboardingPresentationPolicy {
    public static func shouldShowOnLaunch(
        hasToken: Bool,
        dismissedLocally: Bool,
        launchTestArgsActive: Bool
    ) -> Bool {
        guard !launchTestArgsActive else { return false }
        return !hasToken && !dismissedLocally
    }

    public static func shouldPromptForHub(
        status: OnboardingStatusResponse?,
        dismissedForHub: Bool,
        launchTestArgsActive: Bool
    ) -> Bool {
        guard !launchTestArgsActive, !dismissedForHub, let status else { return false }
        return status.needsOnboarding
    }
}
