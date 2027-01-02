import AgentixCore
import SwiftUI
#if os(macOS)
import AppKit
#else
import UIKit
#endif

/// Proposal A: Apple-native three-step first-run onboarding sheet
/// (Welcome -> Connect Your Hub -> Personalize and Launch Setup Agent).
struct OnboardingView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss

    enum Step: Int, CaseIterable {
        case welcome = 0
        case connect = 1
        case personalize = 2
    }

    @State private var step: Step = .welcome
    @State private var localDetected: LocalHubCandidate?
    @State private var localStatus: OnboardingStatusResponse?
    @State private var localHealthBase: String?
    @State private var probingLocal = false

    @State private var linkOrBase = ""
    @State private var token = ""
    /// Normalized Hub base that the current `token` belongs to; changing the base clears the old token.
    @State private var tokenBoundBase = ""
    @State private var probeGeneration = 0
    @State private var probingManual = false
    @State private var connectError: String?
    @State private var copiedCommand = false

    @State private var verifiedBase = ""
    @State private var verifiedToken = ""
    @State private var verifiedActiveURL = ""
    @State private var verifiedRoute: HubEndpoints.Route = .primary
    @State private var verifiedStatus: OnboardingStatusResponse?

    @State private var displayName = ""
    /// Nil leaves the Hub following its system.
    @State private var replyLang: String?
    @State private var selectedGoals: Set<OnboardingGoal> = Set(OnboardingGoal.defaultSelection)
    @State private var launching = false
    @State private var launchError: String?

    var body: some View {
        VStack(spacing: 0) {
            Group {
                switch step {
                case .welcome:
                    welcomeStep
                case .connect:
                    connectStep
                case .personalize:
                    personalizeStep
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .animatedSwap(step, animation: Motion.arrive)

            Divider()
                .overlay(Color.cardHairline)

            footerBar
        }
        .background(Color.paper)
        .interactiveDismissDisabled(launching || probingManual)
#if os(macOS)
        .frame(width: 500, height: 564)
#endif
        .task { await prepareInitialState() }
    }

    // MARK: - Step 1: Welcome

    private var welcomeStep: some View {
        ScrollView {
            VStack(spacing: 0) {
                onboardingAppEmblem
                    .padding(.top, 28)

                Text("Welcome to Agentix")
                    .font(.ui(size: 24, weight: .bold))
                    .foregroundStyle(Color.primary)
                    .padding(.top, 14)

                Text("Turn Claude Code, Codex, and Antigravity into a self-organizing swarm.")
                    .font(.ui(size: 13.5))
                    .foregroundStyle(Color.ink2)
                    .multilineTextAlignment(.center)
                    .frame(maxWidth: 360)
                    .padding(.top, 6)

                VStack(alignment: .leading, spacing: 18) {
                    featureRow(
                        symbol: "cpu",
                        tint: Color.accentColor,
                        title: "Mix Engines Side by Side",
                        detail: "Run Claude Code, Codex, and Antigravity in one workspace with isolated git worktrees."
                    )
                    featureRow(
                        symbol: "book.closed",
                        tint: Color.engineCodex,
                        title: "Shared Git Memory",
                        detail: "Agents share a local Markdown wiki. Optional automatic updates use your coding engine’s quota."
                    )
                    featureRow(
                        symbol: "sparkles",
                        tint: Color.indigo,
                        title: "Guided by a Setup Agent",
                        detail: "Connect your Hub once, then let a dedicated agent configure repositories, memory, and access."
                    )
                }
                .padding(.top, 26)
                .padding(.horizontal, 34)
                .padding(.bottom, 20)
            }
            .frame(maxWidth: .infinity)
        }
    }

    private var onboardingAppEmblem: some View {
        ZStack {
            RoundedRectangle(cornerRadius: Corner.card, style: .continuous)
                .fill(Color.paper)
                .frame(width: 60, height: 60)
                .overlay(
                    RoundedRectangle(cornerRadius: Corner.card, style: .continuous)
                        .stroke(Color.cardHairline, lineWidth: 0.5)
                )
                .shadow(color: Color.replyCapsuleContactShadow, radius: 10, y: 4)
            Image(systemName: "paperplane.fill")
                .font(.system(size: 26, weight: .semibold))
                .foregroundStyle(Color.accentColor)
        }
    }

    private func featureRow(symbol: String, tint: Color, title: String, detail: String) -> some View {
        HStack(alignment: .top, spacing: 14) {
            ZStack {
                RoundedRectangle(cornerRadius: Corner.tile, style: .continuous)
                    .fill(tint.opacity(0.13))
                    .frame(width: 36, height: 36)
                Image(systemName: symbol)
                    .font(.system(size: 16, weight: .semibold))
                    .foregroundStyle(tint)
            }
            VStack(alignment: .leading, spacing: 2) {
                Text(title.localized)
                    .font(.ui(size: 13.5, weight: .semibold))
                    .foregroundStyle(Color.primary)
                Text(detail.localized)
                    .font(.ui(size: 12.5))
                    .foregroundStyle(Color.ink2)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    // MARK: - Step 2: Connect Your Hub

    private var connectStep: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                stepIndicator
                    .frame(maxWidth: .infinity)
                    .padding(.top, 20)

                VStack(spacing: 4) {
                    Text("Connect Your Hub")
                        .font(.ui(size: 21, weight: .bold))
                        .foregroundStyle(Color.primary)
                    Text("Sign in to the single-host Hub running on your Mac or server.")
                        .font(.ui(size: 13))
                        .foregroundStyle(Color.ink2)
                        .multilineTextAlignment(.center)
                }
                .frame(maxWidth: .infinity)

                if let local = localDetected, let status = localStatus {
                    localDetectedCard(local: local, status: status)
                } else if let healthBase = localHealthBase {
                    localSandboxRunningCard(base: healthBase)
                } else if probingLocal {
                    HStack(spacing: 10) {
                        NativeSpinner(size: 14)
                        Text("Checking for a local Hub…")
                            .font(.ui(size: 13))
                            .foregroundStyle(Color.ink2)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(12)
                    .background(Color.overviewWell, in: RoundedRectangle(cornerRadius: Corner.block, style: .continuous))
                }

                if let activeEngines = (verifiedStatus ?? localStatus)?.engines, !activeEngines.isEmpty {
                    VStack(alignment: .leading, spacing: 6) {
                        sectionHeader("Detected Engines")
                        enginePillRow(activeEngines)
                    }
                }

                VStack(alignment: .leading, spacing: 6) {
                    sectionHeader(localStatus != nil || localHealthBase != nil ? "Or Connect Remotely" : "Hub Address and Token")
                    VStack(spacing: 0) {
                        VStack(alignment: .leading, spacing: 8) {
                            TextField("Paste Web link or Hub URL", text: $linkOrBase)
                                .textFieldStyle(.roundedBorder)
                                .noAutocapitalization()
                                .autocorrectionDisabled()
                                .urlKeyboard()
                                .disabled(probingManual)
                                .onChange(of: linkOrBase) { _, value in
                                    handleLinkOrBaseChange(value)
                                }
                                .onSubmit { Task { await connectManualAndAdvance() } }

                            SecureField("Bearer token (auto-filled from Web link)", text: $token)
                                .textFieldStyle(.roundedBorder)
                                .noAutocapitalization()
                                .autocorrectionDisabled()
                                .disabled(probingManual)
                                .onChange(of: token) { _, _ in
                                    if let parsed = OnboardingConnectionInput.parse(linkOrBase) {
                                        tokenBoundBase = parsed.base
                                    }
                                    clearVerifiedIfInputDiverged()
                                }
                                .onSubmit { Task { await connectManualAndAdvance() } }

                            if let connectError {
                                Text(connectError)
                                    .font(.ui(size: 12))
                                    .foregroundStyle(Color.red)
                                    .fixedSize(horizontal: false, vertical: true)
                            }
                        }
                        .padding(14)
                    }
                    .background(Color.overviewWell, in: RoundedRectangle(cornerRadius: Corner.block, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: Corner.block, style: .continuous)
                            .stroke(Color.cardHairline, lineWidth: 0.5)
                    )
                }

                VStack(alignment: .leading, spacing: 6) {
                    sectionHeader("Need to start the Hub first?")
                    HStack {
                        Text("./agentix up")
                            .font(.system(size: 12.5, design: .monospaced))
                            .foregroundStyle(Color.ink2)
                        Spacer()
                        Button(copiedCommand ? "Copied" : "Copy") {
                            copyToClipboard("./agentix up")
                            withAnimation(Motion.quick) { copiedCommand = true }
                            Task {
                                try? await Task.sleep(for: .seconds(1.5))
                                withAnimation(Motion.quick) { copiedCommand = false }
                            }
                        }
                        .buttonStyle(.borderless)
                        .font(.ui(size: 12.5, weight: .medium))
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 10)
                    .background(Color.overviewWell, in: RoundedRectangle(cornerRadius: Corner.block, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: Corner.block, style: .continuous)
                            .stroke(Color.cardHairline, lineWidth: 0.5)
                    )
                }
            }
            .padding(.horizontal, 32)
            .padding(.bottom, 20)
        }
    }

    private func localDetectedCard(local: LocalHubCandidate, status: OnboardingStatusResponse) -> some View {
        HStack(spacing: 12) {
            Circle()
                .fill(Color.green)
                .frame(width: 9, height: 9)
            VStack(alignment: .leading, spacing: 2) {
                Text(status.machine.map { String(localized: "Local Hub Ready on \($0)") } ?? String(localized: "Local Hub Ready"))
                    .font(.ui(size: 13, weight: .semibold))
                    .foregroundStyle(Color.primary)
                Text(local.base)
                    .font(.system(size: 11.5, design: .monospaced))
                    .foregroundStyle(Color.ink2)
            }
            Spacer()
            ModalGlassPrimaryButton(title: "Use Local", isDisabled: probingManual) {
                probeGeneration &+= 1
                probingManual = false
                acceptVerifiedHub(base: local.base, activeURL: local.base, route: .primary, token: local.token, status: status)
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 12)
        .background(Color.green.opacity(0.11), in: RoundedRectangle(cornerRadius: Corner.block, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: Corner.block, style: .continuous)
                .stroke(Color.green.opacity(0.28), lineWidth: 0.5)
        )
    }

    private func localSandboxRunningCard(base: String) -> some View {
        HStack(spacing: 12) {
            Circle()
                .fill(Color.green)
                .frame(width: 9, height: 9)
            VStack(alignment: .leading, spacing: 2) {
                Text("Local Hub Running")
                    .font(.ui(size: 13, weight: .semibold))
                    .foregroundStyle(Color.primary)
                Text(base)
                    .font(.system(size: 11.5, design: .monospaced))
                    .foregroundStyle(Color.ink2)
            }
            Spacer()
#if os(macOS)
            ModalGlassCapsuleButton(title: "Choose Token File…", isDisabled: probingManual) {
                chooseTokenFileOnMac(for: base)
            }
#endif
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 12)
        .background(Color.green.opacity(0.11), in: RoundedRectangle(cornerRadius: Corner.block, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: Corner.block, style: .continuous)
                .stroke(Color.green.opacity(0.28), lineWidth: 0.5)
        )
    }

    // MARK: - Step 3: Personalize and Launch Setup Agent

    private var personalizeStep: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                stepIndicator
                    .frame(maxWidth: .infinity)
                    .padding(.top, 20)

                VStack(spacing: 4) {
                    Text("Personalize and Launch")
                        .font(.ui(size: 21, weight: .bold))
                        .foregroundStyle(Color.primary)
                    Text("Set the essentials, then hand off the rest to your Setup Agent.")
                        .font(.ui(size: 13))
                        .foregroundStyle(Color.ink2)
                        .multilineTextAlignment(.center)
                }
                .frame(maxWidth: .infinity)

                if let status = verifiedStatus, !status.engines.isEmpty {
                    enginePillRow(status.engines)
                        .frame(maxWidth: .infinity, alignment: .center)
                }

                VStack(alignment: .leading, spacing: 6) {
                    sectionHeader("You")
                    VStack(spacing: 0) {
                        HStack {
                            Text("Name")
                                .font(.ui(size: 13.5))
                            Spacer()
                            TextField("Your name", text: $displayName)
                                .multilineTextAlignment(.trailing)
                                .textFieldStyle(.plain)
                                .frame(maxWidth: 200)
                        }
                        .padding(.horizontal, 14)
                        .padding(.vertical, 10)

                        Divider().overlay(Color.cardHairline)

                        HStack {
                            Text("Reply Language")
                                .font(.ui(size: 13.5))
                            Spacer()
                            Picker("Reply Language", selection: $replyLang) {
                                if let person = verifiedStatus?.person, person.langAuto == true {
                                    let detected = AppLanguage.name(person.lang)
                                    Text("Automatic (\(detected))").tag(String?.none)
                                }
                                ForEach(AppLanguage.all, id: \.self) { Text(verbatim: AppLanguage.name($0)).tag(String?.some($0)) }
                            }
                            .pickerStyle(.menu)
                            .labelsHidden()
                        }
                        .padding(.horizontal, 14)
                        .padding(.vertical, 8)
                    }
                    .background(Color.overviewWell, in: RoundedRectangle(cornerRadius: Corner.block, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: Corner.block, style: .continuous)
                            .stroke(Color.cardHairline, lineWidth: 0.5)
                    )
                }

                VStack(alignment: .leading, spacing: 6) {
                    sectionHeader("Setup Agent Checklist")
                    VStack(spacing: 0) {
                        ForEach(Array(OnboardingGoal.allCases.enumerated()), id: \.element.id) { idx, goal in
                            if idx > 0 { Divider().overlay(Color.cardHairline) }
                            goalToggleRow(goal)
                        }
                    }
                    .background(Color.overviewWell, in: RoundedRectangle(cornerRadius: Corner.block, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: Corner.block, style: .continuous)
                            .stroke(Color.cardHairline, lineWidth: 0.5)
                    )
                }

                if let launchError {
                    Text(launchError)
                        .font(.ui(size: 12))
                        .foregroundStyle(Color.red)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            .padding(.horizontal, 32)
            .padding(.bottom, 16)
        }
    }

    private func goalToggleRow(_ goal: OnboardingGoal) -> some View {
        let on = selectedGoals.contains(goal)
        return Button {
            withAnimation(Motion.quick) {
                if on { selectedGoals.remove(goal) } else { selectedGoals.insert(goal) }
            }
        } label: {
            HStack(spacing: 12) {
                VStack(alignment: .leading, spacing: 1) {
                    Text(goal.title.localized)
                        .font(.ui(size: 13.5, weight: .medium))
                        .foregroundStyle(Color.primary)
                    Text(goal.subtitle.localized)
                        .font(.ui(size: 12))
                        .foregroundStyle(Color.ink2)
                }
                Spacer()
                Image(systemName: on ? "checkmark.square.fill" : "square")
                    .font(.system(size: 17, weight: .medium))
                    .foregroundStyle(on ? Color.accentColor : Color.ink2)
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 9)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    // MARK: - Footer and Shared Chrome

    private var stepIndicator: some View {
        HStack(spacing: 6) {
            ForEach(Step.allCases, id: \.rawValue) { candidate in
                Capsule()
                    .fill(candidate == step ? Color.accentColor : Color.cardHairline)
                    .frame(width: candidate == step ? 18 : 6, height: 6)
            }
        }
        .animatedSwap(step, animation: Motion.quick)
    }

    private func sectionHeader(_ text: String) -> some View {
        Text(text.localized.uppercased())
            .font(.ui(size: 11, weight: .semibold))
            .foregroundStyle(Color.ink2)
            .padding(.leading, 4)
    }

    private func enginePillRow(_ engines: [OnboardingEngine]) -> some View {
        HStack(spacing: 6) {
            ForEach(engines.prefix(4)) { engine in
                HStack(spacing: 5) {
                    Circle()
                        .fill(engineColor(for: engine.family))
                        .frame(width: 7, height: 7)
                    Text(engine.label)
                        .font(.ui(size: 11.5, weight: .medium))
                        .foregroundStyle(Color.primary)
                }
                .padding(.horizontal, 9)
                .padding(.vertical, 4)
                .background(Color.paper, in: Capsule())
                .overlay(Capsule().stroke(Color.cardHairline, lineWidth: 0.5))
            }
        }
    }

    private func engineColor(for family: String) -> Color {
        switch family {
        case "claude-code": Color.engineClaude
        case "codex": Color.engineCodex
        default: Color.engineAntigravity
        }
    }

    private var footerBar: some View {
        HStack {
            switch step {
            case .welcome:
                Button("Not Now") {
                    dismissOnboardingLocally()
                }
                .buttonStyle(.plain)
                .foregroundStyle(Color.ink2)
                .font(.ui(size: 13))

                Spacer()

                ModalGlassPrimaryButton(title: "Get Started") {
                    withAnimation(Motion.arrive) {
                        step = verifiedStatus != nil ? .personalize : .connect
                    }
                }
                .keyboardShortcut(.defaultAction)

            case .connect:
                ModalGlassCapsuleButton(title: "Back", isDisabled: probingManual) {
                    probeGeneration &+= 1
                    probingManual = false
                    withAnimation(Motion.arrive) { step = .welcome }
                }

                Spacer()

                ModalGlassPrimaryButton(
                    title: "Continue",
                    busy: probingManual,
                    isDisabled: linkOrBase.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && verifiedStatus == nil
                ) {
                    Task { await connectManualAndAdvance() }
                }
                .keyboardShortcut(.defaultAction)

            case .personalize:
                ModalGlassCapsuleButton(title: "Back", isDisabled: launching) {
                    withAnimation(Motion.arrive) { step = .connect }
                }

                Button("Skip to Everything") {
                    Task { await skipToEverything() }
                }
                .buttonStyle(.plain)
                .foregroundStyle(Color.ink2)
                .font(.ui(size: 13))
                .padding(.leading, 8)
                .disabled(launching)

                Spacer()

                ModalGlassPrimaryButton(
                    title: "Launch Setup Agent",
                    shortcutHint: isMac ? "⌘↩" : nil,
                    busy: launching
                ) {
                    Task { await launchSetupAgent() }
                }
                .keyboardShortcut(.return, modifiers: .command)
            }
        }
        .padding(.horizontal, 24)
        .padding(.vertical, 14)
        .background(Color.paper)
    }

    // MARK: - Actions

    private func prepareInitialState() async {
        if model.connected {
            let status: OnboardingStatusResponse?
            if let existing = model.onboardingStatus {
                status = existing
            } else {
                status = try? await model.api.onboardingStatus()
                if let status { model.onboardingStatus = status }
            }
            if let status {
                verifiedBase = model.endpoints.primary
                verifiedActiveURL = model.endpoints.active
                verifiedRoute = model.endpoints.route
                verifiedToken = model.token
                verifiedStatus = status
                linkOrBase = model.endpoints.primary
                token = model.token
                tokenBoundBase = model.endpoints.primary
                applyPersonDefaults(status.person)
                return
            }
        }

        if !model.endpoints.primary.isEmpty {
            linkOrBase = model.endpoints.primary
            if !model.token.isEmpty {
                token = model.token
                tokenBoundBase = model.endpoints.primary
            }
        }

#if os(macOS)
        probingLocal = true
        defer { probingLocal = false }
        let gen = probeGeneration
        if let local = LocalHubDetector.detect() {
            localDetected = local
            if let probed = try? await API.probeOnboarding(base: local.base, token: local.token),
               gen == probeGeneration {
                localStatus = probed
                return
            }
        }
        let defaultLocal = "http://127.0.0.1:41100"
        if await API.probeLocalHealth(base: defaultLocal), gen == probeGeneration {
            localHealthBase = defaultLocal
            if linkOrBase.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                linkOrBase = defaultLocal
            }
        }
#endif
    }

    private func handleLinkOrBaseChange(_ raw: String) {
        if let parsed = OnboardingConnectionInput.parse(raw) {
            if let extracted = parsed.token, !extracted.isEmpty {
                tokenBoundBase = parsed.base
                token = extracted
                linkOrBase = parsed.base
                clearVerifiedIfInputDiverged()
                return
            }
            if !tokenBoundBase.isEmpty, parsed.base != tokenBoundBase {
                token = ""
                tokenBoundBase = ""
            }
        } else if !tokenBoundBase.isEmpty {
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmed != tokenBoundBase {
                token = ""
                tokenBoundBase = ""
            }
        }
        clearVerifiedIfInputDiverged()
    }

    private func clearVerifiedIfInputDiverged() {
        let trimmedBase = linkOrBase.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedToken = token.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmedBase != verifiedBase || trimmedToken != verifiedToken {
            verifiedStatus = nil
            verifiedBase = ""
            verifiedActiveURL = ""
            verifiedToken = ""
            verifiedRoute = .primary
        }
    }

    private func applyPersonDefaults(_ person: OnboardingPerson) {
        if displayName.isEmpty, person.name.lowercased() != "the user" {
            displayName = person.name
        }
        replyLang = person.langAuto == true ? nil : person.lang
    }

    private func acceptVerifiedHub(
        base: String,
        activeURL: String,
        route: HubEndpoints.Route,
        token tok: String,
        status: OnboardingStatusResponse
    ) {
        verifiedBase = base
        verifiedActiveURL = activeURL
        verifiedRoute = route
        verifiedToken = tok
        verifiedStatus = status
        linkOrBase = base
        token = tok
        tokenBoundBase = base
        connectError = nil
        applyPersonDefaults(status.person)

        // When signing into an already-active Hub from a fresh device (not manually reopened from Settings),
        // connect straight into the workspace without forcing Step 3.
        if !status.needsOnboarding && !model.onboardingOpenedManually {
            commitHubIfNeeded(primaryBase: base, token: tok)
            model.onboardingStatus = status
            model.markOnboardingDismissed()
            if let home = status.homeSession, !home.isEmpty {
                model.pendingOnboardingSession = home
            }
            dismiss()
            return
        }

        withAnimation(Motion.arrive) { step = .personalize }
    }

    private func connectManualAndAdvance() async {
        guard !probingManual else { return }
        connectError = nil

        let trimmedInput = linkOrBase.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedToken = token.trimmingCharacters(in: .whitespacesAndNewlines)
        if let status = verifiedStatus, trimmedInput == verifiedBase, trimmedToken == verifiedToken {
            acceptVerifiedHub(base: verifiedBase, activeURL: verifiedActiveURL, route: verifiedRoute, token: verifiedToken, status: status)
            return
        }

        guard let parsed = OnboardingConnectionInput.parse(trimmedInput) else {
            connectError = String(localized: "Enter a valid http:// or https:// Hub address, or paste the Web link from ./agentix up.")
            return
        }
        // Re-check token binding right before probing in case autocomplete or paste bypassed onChange ordering.
        if parsed.token == nil, !tokenBoundBase.isEmpty, tokenBoundBase != parsed.base {
            token = ""
            tokenBoundBase = ""
            connectError = String(localized: "Enter the token for \(parsed.base), or paste its full sign-in link.")
            return
        }
        let resolvedToken = (parsed.token ?? trimmedToken).trimmingCharacters(in: .whitespacesAndNewlines)
        guard !resolvedToken.isEmpty else {
            connectError = String(localized: "Enter the Hub token, or paste the full Web link containing ?token=….")
            return
        }

        // Preserve configured alternate route when probing the same primary Hub.
        let useAlternate = parsed.base == model.endpoints.primary
            && model.endpoints.route == .alternate
            && !model.endpoints.alternate.isEmpty
        let probeURL = useAlternate ? model.endpoints.alternate : parsed.base
        let probeRoute: HubEndpoints.Route = useAlternate ? .alternate : .primary

        probeGeneration &+= 1
        let gen = probeGeneration
        probingManual = true
        defer { if gen == probeGeneration { probingManual = false } }
        do {
            let status = try await API.probeOnboarding(base: probeURL, token: resolvedToken)
            guard gen == probeGeneration else { return }
            acceptVerifiedHub(base: parsed.base, activeURL: probeURL, route: probeRoute, token: resolvedToken, status: status)
        } catch {
            guard gen == probeGeneration else { return }
            connectError = error.localizedDescription
        }
    }

    private func resolvedTarget() -> (primary: String, activeURL: String, route: HubEndpoints.Route, token: String) {
        let primary = verifiedBase.isEmpty ? model.endpoints.primary : verifiedBase
        let tok = verifiedToken.isEmpty ? model.token : verifiedToken
        if !verifiedActiveURL.isEmpty {
            return (primary, verifiedActiveURL, verifiedRoute, tok)
        }
        if primary == model.endpoints.primary {
            return (primary, model.endpoints.active, model.endpoints.route, tok)
        }
        return (primary, primary, .primary, tok)
    }

    private func commitHubIfNeeded(primaryBase: String, token tok: String) {
        let samePrimary = model.endpoints.primary == primaryBase
        let next = HubEndpoints(
            primary: primaryBase,
            alternate: samePrimary ? model.endpoints.alternate : "",
            route: samePrimary ? model.endpoints.route : .primary
        )
        if model.endpoints != next || model.token != tok {
            model.configureHub(next, token: tok)
        }
    }

    private func launchSetupAgent() async {
        guard !launching else { return }
        launchError = nil
        launching = true
        defer { launching = false }

        let target = resolvedTarget()
        let orderedGoals = OnboardingGoal.allCases.filter { selectedGoals.contains($0) }
        let payload = OnboardingStartRequest(
            name: displayName,
            lang: replyLang,
            goals: orderedGoals,
            skip: false
        )
        let client = API(base: target.activeURL, token: target.token, route: target.route)
        do {
            let result = try await client.startOnboarding(payload)
            var resolvedSession = result.sessionId
            var latestStatus: OnboardingStatusResponse?

            // Wait within a real wall-clock deadline for the local engine to bind a session_id.
            // Never silently dismiss on timeout, cancellation, or poll failure so the user can retry or skip.
            if resolvedSession == nil || resolvedSession?.isEmpty == true {
                let deadline = ContinuousClock.now + .seconds(15)
                var lastPollError: String?
                while ContinuousClock.now < deadline {
                    try Task.checkCancellation()
                    try await Task.sleep(for: .milliseconds(500))
                    try Task.checkCancellation()
                    do {
                        let polled = try await client.onboardingStatus()
                        lastPollError = nil
                        latestStatus = polled
                        if let sid = polled.setupSession, !sid.isEmpty {
                            resolvedSession = sid
                            break
                        }
                        if polled.setupStatus == "failed" {
                            launchError = String(localized: "Setup Agent failed to start. Check your engine sign-in and try again, or skip to Everything.")
                            return
                        }
                    } catch is CancellationError {
                        throw CancellationError()
                    } catch {
                        lastPollError = error.localizedDescription
                    }
                }
                if resolvedSession == nil || resolvedSession?.isEmpty == true {
                    if let lastPollError {
                        launchError = String(localized: "Could not verify Setup Agent startup: \(lastPollError). Try again or skip to Everything.")
                    } else {
                        launchError = String(localized: "Setup Agent is still starting. Select Launch Setup Agent again to check status, or skip to Everything.")
                    }
                    return
                }
            }

            // Commit target Hub first so `serverScope` switches before persisting dismissal & pending route.
            commitHubIfNeeded(primaryBase: target.primary, token: target.token)
            if let polled = latestStatus {
                model.onboardingStatus = polled
            } else if let current = verifiedStatus {
                model.onboardingStatus = OnboardingStatusResponse(
                    completed: true,
                    needsOnboarding: false,
                    setupStatus: "ready",
                    person: OnboardingPerson(id: current.person.id, name: displayName.isEmpty ? current.person.name : displayName, lang: replyLang ?? current.person.lang, langAuto: replyLang == nil ? current.person.langAuto : false),
                    machine: current.machine,
                    engines: current.engines,
                    repos: current.repos,
                    homeSession: current.homeSession,
                    setupAgent: result.agent ?? current.setupAgent,
                    setupSession: resolvedSession ?? current.setupSession
                )
            }
            if let sid = resolvedSession, !sid.isEmpty {
                model.pendingOnboardingSession = sid
            }
            model.markOnboardingDismissed()
            Task { try? await model.refreshList() }
            dismiss()
        } catch is CancellationError {
            launchError = String(localized: "Setup Agent launch was cancelled. Try again or skip to Everything.")
        } catch {
            launchError = error.localizedDescription
        }
    }

    private func skipToEverything() async {
        guard !launching else { return }
        launchError = nil
        launching = true
        defer { launching = false }

        let target = resolvedTarget()
        let payload = OnboardingStartRequest(name: displayName, lang: replyLang, skip: true)
        do {
            let result = try await API(base: target.activeURL, token: target.token, route: target.route)
                .startOnboarding(payload)
            commitHubIfNeeded(primaryBase: target.primary, token: target.token)
            if let current = verifiedStatus {
                model.onboardingStatus = OnboardingStatusResponse(
                    completed: true,
                    needsOnboarding: false,
                    setupStatus: "none",
                    person: OnboardingPerson(id: current.person.id, name: displayName.isEmpty ? current.person.name : displayName, lang: replyLang ?? current.person.lang, langAuto: replyLang == nil ? current.person.langAuto : false),
                    machine: current.machine,
                    engines: current.engines,
                    repos: current.repos,
                    homeSession: result.sessionId ?? current.homeSession,
                    setupAgent: nil,
                    setupSession: nil
                )
            }
            if let sid = result.sessionId ?? model.homeSessionID, !sid.isEmpty {
                model.pendingOnboardingSession = sid
            }
            model.markOnboardingDismissed()
            dismiss()
        } catch {
            launchError = error.localizedDescription
        }
    }

    private func dismissOnboardingLocally() {
        model.markOnboardingDismissed()
        dismiss()
    }

    private func copyToClipboard(_ value: String) {
#if os(macOS)
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(value, forType: .string)
#else
        UIPasteboard.general.string = value
#endif
    }

#if os(macOS)
    private func chooseTokenFileOnMac(for base: String) {
        let panel = NSOpenPanel()
        panel.title = String(localized: "Choose Agentix Hub Token")
        panel.message = String(localized: "Select ~/.agentix/hub/token to connect to your local Hub.")
        panel.canChooseFiles = true
        panel.canChooseDirectories = false
        panel.allowsMultipleSelection = false
        panel.showsHiddenFiles = true
        guard panel.runModal() == .OK, let url = panel.url else { return }
        let accessed = url.startAccessingSecurityScopedResource()
        defer { if accessed { url.stopAccessingSecurityScopedResource() } }
        guard let raw = try? String(contentsOf: url, encoding: .utf8)
            .trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
            connectError = String(localized: "The selected file did not contain a Hub token.")
            return
        }
        linkOrBase = base
        tokenBoundBase = base
        token = raw
        Task { await connectManualAndAdvance() }
    }
#endif
}
