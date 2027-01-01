import AgentixCore
import Foundation
import Testing

struct OnboardingTests {
    @Test func parsesWebSignInLinkAndExtractsToken() {
        let parsed = OnboardingConnectionInput.parse("http://127.0.0.1:41100/?token=secret_tok_123")
        #expect(parsed == OnboardingConnectionInput(base: "http://127.0.0.1:41100", token: "secret_tok_123"))
    }

    @Test func parsesTailscaleAndCloudflareHttpsLinks() {
        let ts = OnboardingConnectionInput.parse("https://mac.tailnet.ts.net:8443/?token=tok_xyz&utm=1")
        #expect(ts == OnboardingConnectionInput(base: "https://mac.tailnet.ts.net:8443", token: "tok_xyz"))

        let cf = OnboardingConnectionInput.parse("https://quick-box.trycloudflare.com/?token=cf_tok")
        #expect(cf == OnboardingConnectionInput(base: "https://quick-box.trycloudflare.com", token: "cf_tok"))
    }

    @Test func parsesMcpUrlAsFallback() {
        let parsed = OnboardingConnectionInput.parse("http://127.0.0.1:41100/mcp/mcp_token_999")
        #expect(parsed == OnboardingConnectionInput(base: "http://127.0.0.1:41100", token: "mcp_token_999"))
    }

    @Test func parsesPlainBaseUrlWithoutToken() {
        let parsed = OnboardingConnectionInput.parse("https://hub.example.test/")
        #expect(parsed == OnboardingConnectionInput(base: "https://hub.example.test", token: nil))
    }

    @Test func rejectsCredentialsAndInvalidSchemes() {
        #expect(OnboardingConnectionInput.parse("https://user:pass@hub.example.test/?token=abc") == nil)
        #expect(OnboardingConnectionInput.parse("ftp://hub.example.test/?token=abc") == nil)
        #expect(OnboardingConnectionInput.parse("not a url") == nil)
    }

    @Test func presentationPolicyRespectsTestArgsAndState() {
        #expect(OnboardingPresentationPolicy.shouldShowOnLaunch(hasToken: false, dismissedLocally: false, launchTestArgsActive: false))
        #expect(!OnboardingPresentationPolicy.shouldShowOnLaunch(hasToken: true, dismissedLocally: false, launchTestArgsActive: false))
        #expect(!OnboardingPresentationPolicy.shouldShowOnLaunch(hasToken: false, dismissedLocally: true, launchTestArgsActive: false))
        #expect(!OnboardingPresentationPolicy.shouldShowOnLaunch(hasToken: false, dismissedLocally: false, launchTestArgsActive: true))

        let pending = OnboardingStatusResponse(
            completed: false,
            needsOnboarding: true,
            person: OnboardingPerson(id: "user", name: "the user", lang: "en"),
            machine: "my-mac",
            engines: [OnboardingEngine(id: "codex", family: "codex", label: "Codex", defaultModel: "m")],
            repos: [],
            homeSession: "home-everything",
            setupAgent: nil,
            setupSession: nil
        )
        #expect(OnboardingPresentationPolicy.shouldPromptForHub(status: pending, dismissedForHub: false, launchTestArgsActive: false))
        #expect(!OnboardingPresentationPolicy.shouldPromptForHub(status: pending, dismissedForHub: true, launchTestArgsActive: false))
        #expect(!OnboardingPresentationPolicy.shouldPromptForHub(status: pending, dismissedForHub: false, launchTestArgsActive: true))

        let done = OnboardingStatusResponse(
            completed: true,
            needsOnboarding: false,
            person: pending.person,
            machine: pending.machine,
            engines: pending.engines,
            repos: [],
            homeSession: "home-everything",
            setupAgent: "setup",
            setupSession: "sid-1"
        )
        #expect(!OnboardingPresentationPolicy.shouldPromptForHub(status: done, dismissedForHub: false, launchTestArgsActive: false))
    }

    @Test func decodesSnakeCaseHubResponse() throws {
        let raw = """
        {
          "completed": false,
          "needs_onboarding": true,
          "person": { "id": "ada", "name": "Ada", "lang": "en" },
          "machine": "workstation",
          "engines": [
            { "id": "claude-code", "family": "claude-code", "label": "Claude Code", "default_model": "opus@medium" }
          ],
          "repos": ["tool"],
          "home_session": "home-everything",
          "setup_agent": null,
          "setup_session": null
        }
        """
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        let decoded = try decoder.decode(OnboardingStatusResponse.self, from: Data(raw.utf8))
        #expect(decoded.needsOnboarding)
        #expect(decoded.engines.first?.defaultModel == "opus@medium")
        #expect(decoded.homeSession == "home-everything")
    }
}
