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
    @Environment(Nav.self) private var nav
    @Environment(\.dismiss) private var dismiss

    enum Step: Int, CaseIterable {
        case welcome = 0
        case connect = 1
        case personalize = 2
    }

    @State private var step: Step = .welcome
    @State private var localDetected: LocalHubCandidate?
    @State private var localStatus: OnboardingStatusResponse?
    @State private var probingLocal = false

    @State private var linkOrBase = ""
    @State private var token = ""
    @State private var probingManual = false
    @State private var connectError: String?
    @State private var copiedCommand = false

    @State private var verifiedBase = ""
    @State private var verifiedToken = ""
    @State private var verifiedStatus: OnboardingStatusResponse?

    @State private var displayName = ""
    @State private var replyLang = "en"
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
                        detail: "What you tell one agent stays in a local Markdown wiki that every new session reads."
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
                Text(title)
                    .font(.ui(size: 13.5, weight: .semibold))
                    .foregroundStyle(Color.primary)
                Text(detail)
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
                    sectionHeader(localStatus != nil ? "Or Connect Remotely" : "Hub Address and Token")
                    VStack(spacing: 0) {
                        VStack(alignment: .leading, spacing: 8) {
                            TextField("Paste Web link or Hub URL", text: $linkOrBase)
                                .textFieldStyle(.roundedBorder)
                                .noAutocapitalization()
                                .autocorrectionDisabled()
                                .urlKeyboard()
                                .onChange(of: linkOrBase) { _, value in
                                    extractTokenIfPresent(from: value)
                                }
                                .onSubmit { Task { await connectManualAndAdvance() } }

                            SecureField("Bearer token (auto-filled from Web link)", text: $token)
                                .textFieldStyle(.roundedBorder)
                                .noAutocapitalization()
                                .autocorrectionDisabled()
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
                Text(status.machine.map { "Local Hub Ready on \($0)" } ?? "Local Hub Ready")
                    .font(.ui(size: 13, weight: .semibold))
                    .foregroundStyle(Color.primary)
                Text(local.base)
                    .font(.system(size: 11.5, design: .monospaced))
                    .foregroundStyle(Color.ink2)
            }
            Spacer()
            ModalGlassPrimaryButton(title: "Use Local") {
                useHub(base: local.base, token: local.token, status: status)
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
                                Text("English").tag("en")
                                Text("中文").tag("zh")
                            }
                            .pickerStyle(.segmented)
                            .labelsHidden()
                            .frame(width: 150)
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
                    Text(goal.title)
                        .font(.ui(size: 13.5, weight: .medium))
                        .foregroundStyle(Color.primary)
                    Text(goal.subtitle)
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
        Text(text.uppercased())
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
                ModalGlassCapsuleButton(title: "Back") {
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
                ModalGlassCapsuleButton(title: "Back") {
                    withAnimation(Motion.arrive) { step = .connect }
                }
                .disabled(launching)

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
                verifiedToken = model.token
                verifiedStatus = status
                linkOrBase = model.endpoints.primary
                token = model.token
                applyPersonDefaults(status.person)
                return
            }
        }

        if !model.endpoints.primary.isEmpty {
            linkOrBase = model.endpoints.primary
        }
        if !model.token.isEmpty {
            token = model.token
        }

#if os(macOS)
        if let local = LocalHubDetector.detect() {
            localDetected = local
            probingLocal = true
            defer { probingLocal = false }
            if let probed = try? await API.probeOnboarding(base: local.base, token: local.token) {
                localStatus = probed
            }
        }
#endif
    }

    private func extractTokenIfPresent(from raw: String) {
        guard let parsed = OnboardingConnectionInput.parse(raw) else { return }
        if let extracted = parsed.token, !extracted.isEmpty {
            linkOrBase = parsed.base
            token = extracted
        }
    }

    private func applyPersonDefaults(_ person: OnboardingPerson) {
        if displayName.isEmpty, person.name.lowercased() != "the user" {
            displayName = person.name
        }
        replyLang = person.lang == "zh" ? "zh" : "en"
    }

    private func useHub(base: String, token tok: String, status: OnboardingStatusResponse) {
        verifiedBase = base
        verifiedToken = tok
        verifiedStatus = status
        linkOrBase = base
        token = tok
        connectError = nil
        applyPersonDefaults(status.person)
        commitHubIfNeeded(base: base, token: tok)
        withAnimation(Motion.arrive) { step = .personalize }
    }

    private func connectManualAndAdvance() async {
        connectError = nil
        if let status = verifiedStatus,
           linkOrBase.trimmingCharacters(in: .whitespacesAndNewlines) == verifiedBase,
           token.trimmingCharacters(in: .whitespacesAndNewlines) == verifiedToken {
            withAnimation(Motion.arrive) { step = .personalize }
            return
        }

        let trimmedInput = linkOrBase.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let parsed = OnboardingConnectionInput.parse(trimmedInput) else {
            connectError = "Enter a valid http:// or https:// Hub address, or paste the Web link from ./agentix up."
            return
        }
        let resolvedToken = (parsed.token ?? token).trimmingCharacters(in: .whitespacesAndNewlines)
        guard !resolvedToken.isEmpty else {
            connectError = "Enter the Hub token, or paste the full Web link containing ?token=…."
            return
        }

        probingManual = true
        defer { probingManual = false }
        do {
            let status = try await API.probeOnboarding(base: parsed.base, token: resolvedToken)
            useHub(base: parsed.base, token: resolvedToken, status: status)
        } catch {
            connectError = error.localizedDescription
        }
    }

    private func commitHubIfNeeded(base: String, token tok: String) {
        let next = HubEndpoints(primary: base, alternate: model.endpoints.primary == base ? model.endpoints.alternate : "")
        if model.endpoints != next || model.token != tok {
            model.configureHub(next, token: tok)
        }
    }

    private func launchSetupAgent() async {
        launchError = nil
        launching = true
        defer { launching = false }

        let targetBase = verifiedBase.isEmpty ? model.endpoints.primary : verifiedBase
        let targetToken = verifiedToken.isEmpty ? model.token : verifiedToken
        commitHubIfNeeded(base: targetBase, token: targetToken)

        let orderedGoals = OnboardingGoal.allCases.filter { selectedGoals.contains($0) }
        let payload = OnboardingStartRequest(
            name: displayName,
            lang: replyLang,
            goals: orderedGoals.isEmpty ? OnboardingGoal.defaultSelection : orderedGoals,
            skip: false
        )
        do {
            let result = try await API(base: targetBase, token: targetToken, route: .primary).startOnboarding(payload)
            model.markOnboardingDismissed()
            if let sid = result.sessionId, !sid.isEmpty {
                nav.open(sid)
            } else if let agent = result.agent, !agent.isEmpty {
                model.pendingOnboardingAgent = agent
            }
            Task { try? await model.refreshList() }
            dismiss()
        } catch {
            launchError = error.localizedDescription
        }
    }

    private func skipToEverything() async {
        launchError = nil
        launching = true
        defer { launching = false }

        let targetBase = verifiedBase.isEmpty ? model.endpoints.primary : verifiedBase
        let targetToken = verifiedToken.isEmpty ? model.token : verifiedToken
        commitHubIfNeeded(base: targetBase, token: targetToken)

        let payload = OnboardingStartRequest(name: displayName, lang: replyLang, skip: true)
        let result = try? await API(base: targetBase, token: targetToken, route: .primary).startOnboarding(payload)
        model.markOnboardingDismissed()
        if let sid = result?.sessionId ?? model.homeSessionID, !sid.isEmpty {
            nav.open(sid)
        }
        dismiss()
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
}
