import SwiftUI

/// Native Runtime > Settings view: edits swarmd's versioned `environment` config (machine, timezone,
/// accounts, repositories, plugin toggles, git identity, runtime versions, egress, 1Password secrets).
struct RuntimeSettingsView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.horizontalSizeClass) private var sizeClass
    @Bindable var store: RuntimeStore

    @State private var newRepoText = ""
    @State private var newSecretText = ""
    @State private var pendingRemoveRepo: String?
    @FocusState private var repoFieldFocused: Bool
    @FocusState private var secretFieldFocused: Bool

    private var compact: Bool { sizeClass == .compact }
    private var iconSize: CGFloat { compact ? 29 : 20 }

    var body: some View {
        if let env = store.envConfig {
            VStack(alignment: .leading, spacing: 18) {
                statusHeader(env)
                generalGroup(env)
                if !env.accounts.isEmpty { accountsGroup(env) }
                reposGroup(env)
                if store.plugins != nil { pluginsGroup }
                gitGroup(env)
                runtimeToolsGroup(env)
                networkGroup(env)
                secretsGroup(env)
                versionFooter(env)
            }
            .alert(
                "Remove \(pendingRemoveRepo ?? "")?",
                isPresented: Binding(get: { pendingRemoveRepo != nil }, set: { if !$0 { pendingRemoveRepo = nil } })
            ) {
                Button("Remove", role: .destructive) {
                    if let name = pendingRemoveRepo {
                        pendingRemoveRepo = nil
                        Task { await store.removeRepo(named: name, api: model.api) }
                    }
                }
                Button("Cancel", role: .cancel) { pendingRemoveRepo = nil }
            } message: {
                if let name = pendingRemoveRepo {
                    Text("~/projects/\(name) stays on the machine.")
                }
            }
        } else if let err = store.envError {
            RuntimeEmptyState(title: "Environment Unavailable", subtitle: err)
        } else {
            RuntimeLoadingState()
        }
    }

    // MARK: - Status Header

    @ViewBuilder
    private func statusHeader(_ env: RuntimeEnvConfig) -> some View {
        if let status = store.envStatus {
            let applied = status.status.appliedVersion ?? 0
            HStack(spacing: 8) {
                if applied >= env.version {
                    Circle().fill(Color.green).frame(width: 8, height: 8)
                    Text("Up to date on \(status.machine)")
                } else {
                    NativeSpinner(size: 12)
                    Text("Applying version \(env.version) on \(status.machine)")
                }
            }
            .font(.caption)
            .foregroundStyle(Color.ink2)
            .padding(.horizontal, 4)
        } else if env.version > 0 {
            HStack(spacing: 8) {
                Circle().fill(Color(.tertiaryLabel)).frame(width: 8, height: 8)
                Text("Version \(env.version)")
            }
            .font(.caption)
            .foregroundStyle(Color.ink2)
            .padding(.horizontal, 4)
        }
    }

    // MARK: - General

    private func generalGroup(_ env: RuntimeEnvConfig) -> some View {
        RuntimeGroupCard(title: "General") {
            EditableFieldRow(
                label: "Machine Name",
                value: env.field("machine"),
                symbol: "cpu",
                tint: .indigo,
                iconSize: iconSize
            ) { newValue in
                Task { await store.setField("machine", value: newValue, api: model.api) }
            }
            RuntimeHairline(leadingInset: iconSize + 24)
            EditableFieldRow(
                label: "Time Zone",
                value: env.field("timezone"),
                symbol: "clock",
                tint: .orange,
                iconSize: iconSize
            ) { newValue in
                Task { await store.setField("timezone", value: newValue, api: model.api) }
            }
        }
    }

    // MARK: - Accounts

    private func accountsGroup(_ env: RuntimeEnvConfig) -> some View {
        RuntimeGroupCard(title: "Accounts") {
            ForEach(Array(env.accounts.enumerated()), id: \.element.id) { idx, acct in
                if idx > 0 { RuntimeHairline(leadingInset: iconSize + 24) }
                let meta = RuntimeFormat.engineDisplay(acct.engine)
                let reported = store.envStatus?.status.secrets?[acct.statusKey]
                let isErr = reported?.state == "error"
                let subtitle = isErr ? RuntimeFormat.secretError(reported?.error) : (acct.email ?? acct.item ?? "")
                HStack(spacing: 12) {
                    RuntimeSquareIcon(symbol: "sparkles", tint: meta.color, size: iconSize)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(acct.label).font(.subheadline).foregroundStyle(.primary)
                        if !subtitle.isEmpty {
                            Text(subtitle)
                                .font(.caption)
                                .foregroundStyle(isErr ? .red : Color.ink2)
                        }
                    }
                    Spacer()
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 10)
                .onAppear { secretFieldFocused = true }
            }
        }
    }

    // MARK: - Repositories

    private func reposGroup(_ env: RuntimeEnvConfig) -> some View {
        let repos = env.repos
        return RuntimeGroupCard(
            title: "Repositories",
            foot: "Cloned into ~/projects when the environment starts.",
            extra: {
                if !repos.isEmpty {
                    Button(store.editingRepos ? "Done" : "Edit") {
                        withAnimation(Motion.quick) { store.editingRepos.toggle() }
                    }
                    .buttonStyle(.plain)
                    .font(.caption.weight(.medium))
                    .foregroundStyle(Color.accentColor)
                }
            }
        ) {
            ForEach(Array(repos.enumerated()), id: \.element.id) { idx, repo in
                if idx > 0 { RuntimeHairline(leadingInset: iconSize + 24) }
                repoRow(repo)
            }
            if !repos.isEmpty { RuntimeHairline(leadingInset: iconSize + 24) }
            if store.addingRepo {
                HStack(spacing: 12) {
                    RuntimeSquareIcon(symbol: "plus", tint: .accentColor, size: iconSize)
                    TextField("github.com/owner/repo", text: $newRepoText)
                        .textFieldStyle(.plain)
                        .noAutocapitalization()
                        .urlKeyboard()
                        .focused($repoFieldFocused)
                        .onSubmit {
                            let value = newRepoText
                            newRepoText = ""
                            Task { await store.addRepo(value, api: model.api) }
                        }
                    Button("Cancel") {
                        newRepoText = ""
                        store.addingRepo = false
                    }
                    .buttonStyle(.plain)
                    .font(.caption)
                    .foregroundStyle(Color.ink2)
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 10)
                .onAppear { repoFieldFocused = true }
            } else {
                Button {
                    newRepoText = ""
                    store.addingRepo = true
                } label: {
                    HStack(spacing: 12) {
                        RuntimeSquareIcon(symbol: "plus", tint: .accentColor, size: iconSize)
                        Text("Add Repository")
                            .font(.subheadline)
                            .foregroundStyle(Color.accentColor)
                        Spacer()
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 10)
                    .contentShape(.rect)
                }
                .buttonStyle(.plain)
            }
        }
    }

    private func repoRow(_ repo: RuntimeRepoEntry) -> some View {
        let status = store.envStatus?.status.repos?[repo.name]
        let isErr = status?.state == "error"
        let isCloning = status?.state == "cloning"
        let subtitle: String = {
            guard let status else { return repo.branch ?? "" }
            if isCloning {
                if let p = status.progress { return "Cloning, \(Int((p * 100).rounded()))%" }
                return "Cloning"
            }
            if isErr { return RuntimeFormat.cloneError(status.error) }
            if status.state == "missing" { return "Not cloned yet" }
            let branch = repo.branch ?? status.branch ?? "main"
            let wt = status.worktreeCount
            return wt > 0 ? "\(branch), \(wt) \(wt == 1 ? "worktree" : "worktrees")" : branch
        }()

        return HStack(spacing: 12) {
            if store.editingRepos {
                Button {
                    pendingRemoveRepo = repo.name
                } label: {
                    Image(systemName: "minus.circle.fill")
                        .foregroundStyle(.red)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Remove \(repo.name)")
            }
            RuntimeSquareIcon(symbol: "arrow.triangle.branch", tint: isErr ? .red : .runtimeRepo, size: iconSize)
            VStack(alignment: .leading, spacing: 3) {
                Text(repo.name).font(.subheadline).foregroundStyle(.primary)
                if !subtitle.isEmpty {
                    Text(subtitle)
                        .font(.caption)
                        .foregroundStyle(isErr ? .red : Color.ink2)
                }
                if isCloning, let progress = status?.progress {
                    RuntimeProgressBar(fraction: progress, tint: .accentColor, height: 3)
                }
            }
            Spacer()
            if isCloning {
                NativeSpinner(size: 13)
            } else if let head = status?.head, !head.isEmpty {
                Text(String(head.prefix(7)))
                    .font(.caption.monospaced())
                    .foregroundStyle(Color.ink2)
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
    }

    // MARK: - Plugins Switches

    private var pluginsGroup: some View {
        let sorted = (store.plugins ?? []).sorted { $0.display.localizedCaseInsensitiveCompare($1.display) == .orderedAscending }
        return RuntimeGroupCard(title: "Plugins") {
            if compact {
                ForEach(Array(sorted.enumerated()), id: \.element.id) { idx, p in
                    if idx > 0 { RuntimeHairline(leadingInset: iconSize + 24) }
                    pluginToggleRow(p)
                }
            } else {
                let columns = [GridItem(.adaptive(minimum: 240), spacing: 0)]
                LazyVGrid(columns: columns, spacing: 0) {
                    ForEach(sorted) { p in
                        pluginToggleRow(p)
                    }
                }
            }
        }
    }

    private func pluginToggleRow(_ plugin: RuntimePlugin) -> some View {
        HStack(spacing: 10) {
            RuntimePluginIconView(
                store: store,
                name: plugin.name,
                iconKey: plugin.iconKey,
                hasRemoteIcon: plugin.icon == true,
                size: iconSize
            )
            Text(plugin.display)
                .font(.subheadline)
                .foregroundStyle(.primary)
                .lineLimit(1)
            Spacer(minLength: 8)
            Toggle("", isOn: Binding(
                get: { plugin.enabled },
                set: { next in
                    Task { await store.setPluginEnabled(plugin.name, on: next, api: model.api) }
                }
            ))
            .labelsHidden()
            .toggleStyle(.switch)
            .controlSize(compact ? .regular : .small)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 9)
    }

    // MARK: - Git & Runtime Versions

    private func gitGroup(_ env: RuntimeEnvConfig) -> some View {
        RuntimeGroupCard(title: "Git") {
            EditableFieldRow(label: "Name", value: env.field("git.name"), symbol: "person.fill", tint: .green, iconSize: iconSize) { val in
                Task { await store.setField("git.name", value: val, api: model.api) }
            }
            RuntimeHairline(leadingInset: iconSize + 24)
            EditableFieldRow(label: "Email", value: env.field("git.email"), symbol: "envelope.fill", tint: .green, iconSize: iconSize) { val in
                Task { await store.setField("git.email", value: val, api: model.api) }
            }
        }
    }

    private func runtimeToolsGroup(_ env: RuntimeEnvConfig) -> some View {
        let keys = env.runtimeKeys
        return RuntimeGroupCard(title: "Runtime") {
            ForEach(Array(keys.enumerated()), id: \.element) { idx, key in
                if idx > 0 { RuntimeHairline(leadingInset: iconSize + 24) }
                EditableFieldRow(
                    label: RuntimeFormat.runtimeToolLabel(key),
                    value: env.field("runtime.\(key)"),
                    symbol: "shippingbox.fill",
                    tint: .secondary,
                    iconSize: iconSize
                ) { val in
                    Task { await store.setField("runtime.\(key)", value: val, api: model.api) }
                }
            }
        }
    }

    // MARK: - Network

    private func networkGroup(_ env: RuntimeEnvConfig) -> some View {
        let outs = env.egressOutbounds
        return RuntimeGroupCard(title: "Network") {
            if outs.isEmpty {
                HStack {
                    Text("Direct").font(.subheadline).foregroundStyle(Color(.tertiaryLabel))
                    Spacer()
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 10)
            } else {
                ForEach(Array(outs.enumerated()), id: \.element) { idx, name in
                    if idx > 0 { RuntimeHairline(leadingInset: iconSize + 24) }
                    let eg = store.envStatus?.status.egress?[name]
                    let active = eg?.active ?? (idx == 0)
                    HStack(spacing: 12) {
                        RuntimeSquareIcon(symbol: "globe", tint: .accentColor, size: iconSize)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(name).font(.subheadline).foregroundStyle(.primary)
                            Text(active ? "In use" : "Standby").font(.caption).foregroundStyle(Color.ink2)
                        }
                        Spacer()
                        if let ms = eg?.ms {
                            Text("\(Int(ms.rounded())) ms")
                                .font(.subheadline.monospacedDigit())
                                .foregroundStyle(Color.ink2)
                        }
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 10)
                }
            }
        }
    }

    // MARK: - Secrets

    private func secretsGroup(_ env: RuntimeEnvConfig) -> some View {
        let secrets = env.secrets
        return RuntimeGroupCard(
            title: "Secrets",
            foot: "Read from 1Password when the environment starts.",
            extra: {
                Button(store.editingSecrets ? "Done" : "Edit") {
                    withAnimation(Motion.quick) { store.editingSecrets.toggle() }
                }
                .buttonStyle(.plain)
                .font(.caption.weight(.medium))
                .foregroundStyle(Color.accentColor)
            }
        ) {
            if secrets.isEmpty && !store.editingSecrets {
                HStack {
                    Text("None").font(.subheadline).foregroundStyle(Color(.tertiaryLabel))
                    Spacer()
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 10)
            } else {
                ForEach(Array(secrets.enumerated()), id: \.element.id) { idx, sc in
                    if idx > 0 { RuntimeHairline(leadingInset: iconSize + 24) }
                    let reported = store.envStatus?.status.secrets?[sc.statusKey]
                    let isErr = reported?.state == "error"
                    HStack(spacing: 12) {
                        if store.editingSecrets {
                            Button {
                                Task { await store.removeSecret(at: sc.index, api: model.api) }
                            } label: {
                                Image(systemName: "minus.circle.fill").foregroundStyle(.red)
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel("Remove \(sc.item)")
                        }
                        RuntimeSquareIcon(symbol: "key.fill", tint: .runtimeSecret, size: iconSize)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(sc.item).font(.subheadline).foregroundStyle(.primary)
                            if isErr {
                                Text(RuntimeFormat.secretError(reported?.error))
                                    .font(.caption)
                                    .foregroundStyle(.red)
                            } else if !sc.targetLabel.isEmpty {
                                Text(sc.targetLabel)
                                    .font(sc.isMonospacedTarget ? .caption.monospaced() : .caption)
                                    .foregroundStyle(Color.ink2)
                            }
                        }
                        Spacer()
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 10)
                }
            }

            if store.editingSecrets {
                if !secrets.isEmpty { RuntimeHairline(leadingInset: iconSize + 24) }
                HStack(spacing: 12) {
                    RuntimeSquareIcon(symbol: "plus", tint: .accentColor, size: iconSize)
                    TextField("1Password item", text: $newSecretText)
                        .textFieldStyle(.plain)
                        .noAutocapitalization()
                        .focused($secretFieldFocused)
                        .onSubmit {
                            let val = newSecretText
                            newSecretText = ""
                            Task { await store.addSecret(item: val, api: model.api) }
                        }
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 10)
                .onAppear { secretFieldFocused = true }
            }
        }
    }

    @ViewBuilder
    private func versionFooter(_ env: RuntimeEnvConfig) -> some View {
        if let updated = env.updated, updated > 0 {
            let by = (env.by?.isEmpty == false) ? " by \(env.by!)" : ""
            Text("Version \(env.version), edited \(RuntimeFormat.shortDate(updated / 1000))\(by)")
                .font(.caption)
                .foregroundStyle(Color(.tertiaryLabel))
                .frame(maxWidth: .infinity, alignment: .center)
                .padding(.top, 4)
        }
    }
}

private struct EditableFieldRow: View {
    let label: String
    let value: String
    let symbol: String
    let tint: Color
    let iconSize: CGFloat
    let onCommit: (String) -> Void

    @State private var editing = false
    @State private var draft = ""
    @FocusState private var focused: Bool

    var body: some View {
        Group {
            if editing {
                HStack(spacing: 12) {
                    RuntimeSquareIcon(symbol: symbol, tint: tint, size: iconSize)
                    Text(label)
                        .font(.subheadline)
                        .foregroundStyle(.primary)
                    Spacer(minLength: 12)
                    TextField("Not set", text: $draft)
                        .textFieldStyle(.plain)
                        .multilineTextAlignment(.trailing)
                        .noAutocapitalization()
                        .focused($focused)
                        .frame(maxWidth: 260)
                        .onAppear { focused = true }
                        .onSubmit { commit() }
                        .onChange(of: focused) { _, isFocused in
                            if !isFocused, editing { commit() }
                        }
#if os(macOS)
                        .onExitCommand { editing = false }
#endif
                }
            } else {
                Button {
                    draft = value
                    editing = true
                } label: {
                    HStack(spacing: 12) {
                        RuntimeSquareIcon(symbol: symbol, tint: tint, size: iconSize)
                        Text(label)
                            .font(.subheadline)
                            .foregroundStyle(.primary)
                        Spacer(minLength: 12)
                        Text(value.isEmpty ? "Not set" : value)
                            .font(.subheadline)
                            .foregroundStyle(value.isEmpty ? Color(.tertiaryLabel) : Color.ink2)
                            .lineLimit(1)
                    }
                    .contentShape(.rect)
                }
                .buttonStyle(.plain)
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
    }

    private func commit() {
        editing = false
        onCommit(draft)
    }
}
