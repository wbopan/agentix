import AgentixCore
import SwiftUI

/// Native Runtime > Processes view: per-machine Memory, Swap, Load, Disk tiles + Memory by Kind
/// stacked bar and expandable process groups.
struct RuntimeProcessesView: View {
    @Environment(AppModel.self) private var model
    @Environment(Nav.self) private var nav
    @Environment(\.horizontalSizeClass) private var sizeClass
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Bindable var store: RuntimeStore

    private var compact: Bool { sizeClass == .compact }

    var body: some View {
        RuntimeRefreshNotice(date: store.processesFetched, error: store.processesError) {
            await store.loadProcesses(api: model.api)
        }
        if let response = store.processes {
            if response.machines.isEmpty {
                RuntimeEmptyState(title: "No Machines")
            } else {
                let machine = response.machines.first(where: { $0.machine == store.selectedMachine }) ?? response.machines[0]
                VStack(alignment: .leading, spacing: 20) {
                    machineSection(machine, all: response.machines)
                    groupsSection(machine)
                }
            }
        } else if let err = store.processesError {
            RuntimeEmptyState(title: "Processes Unavailable", subtitle: err)
        } else {
            RuntimeLoadingState()
        }
    }

    private func machineSection(_ m: RuntimeMachineProcesses, all: [RuntimeMachineProcesses]) -> some View {
        let mem = m.memory
        let totalMem = mem?.total ?? 0
        let usedMem = max(0, totalMem - (mem?.available ?? 0))
        let swapTotal = mem?.swapTotal ?? 0
        let swapUsed = max(0, swapTotal - (mem?.swapFree ?? 0))
        let load = m.load?.first ?? 0
        let cpus = m.cpus ?? 0
        let loadSub: String? = {
            guard !compact, let arr = m.load, arr.count >= 3 else { return nil }
            return String(format: "%.1f over 5 min, %.1f over 15", arr[1], arr[2])
        }()

        let columns = compact
            ? [GridItem(.flexible(), spacing: 10), GridItem(.flexible(), spacing: 10)]
            : [GridItem(.adaptive(minimum: 200), spacing: 12)]

        return VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text(m.machine)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(Color.ink2)
                Spacer()
                if all.count > 1 {
                    let machinePicker = Picker("Machine", selection: Binding(
                        get: { store.selectedMachine ?? m.machine },
                        set: { store.selectedMachine = $0 }
                    )) {
                        ForEach(all) { item in
                            Text(item.machine).tag(item.machine)
                        }
                    }
                    if compact && all.count > 2 {
                        machinePicker.pickerStyle(.menu)
                    } else {
                        machinePicker.pickerStyle(.segmented).fixedSize()
                    }
                }
            }
            .padding(.horizontal, 4)

            if let at = m.at, at > 0 {
                Text("Sampled \(Date(timeIntervalSince1970: at).formatted(date: .abbreviated, time: .shortened))")
                    .font(.caption).foregroundStyle(Color.ink2).padding(.horizontal, 4)
            }

            LazyVGrid(columns: columns, spacing: compact ? 10 : 12) {
                sizeTile(name: "Memory", used: usedMem, total: totalMem)
                if swapTotal > 0 {
                    sizeTile(name: "Swap", used: swapUsed, total: swapTotal)
                }
                RuntimeMetricTile(
                    name: "Load",
                    trailingLabel: cpus > 0 ? String(format: "%.2f×", load / Double(cpus)) : nil,
                    primary: String(format: "%.1f", load),
                    secondary: cpus > 0 ? "on \(cpus) cores" : "",
                    fraction: cpus > 0 ? load / Double(cpus) : nil,
                    subtitle: loadSub
                )
                if let disk = m.disk {
                    sizeTile(name: "Disk", used: disk.used, total: disk.total)
                }
            }
        }
    }

    private func sizeTile(name: String, used: Double, total: Double) -> some View {
        let formatted = RuntimeFormat.gb(used).split(separator: " ", maxSplits: 1)
        let number = formatted.first.map(String.init) ?? "0"
        let unit = formatted.count > 1 ? String(formatted[1]) : "MB"
        return RuntimeMetricTile(
            name: name,
            trailingLabel: total > 0 ? RuntimeFormat.share(used / total) : nil,
            primary: number,
            secondary: "\(unit) of \(RuntimeFormat.gb(total))",
            fraction: total > 0 ? used / total : nil
        )
    }

    private func groupsSection(_ m: RuntimeMachineProcesses) -> some View {
        let groups = (m.groups ?? []).filter { $0.rss > 0 }.sorted { $0.rss > $1.rss }
        let maxRSS = max(1, groups.first?.rss ?? 1)
        let splitSegments = groups.map { g in
            let meta = RuntimeFormat.procKindDisplay(g.kind)
            return RuntimeSplitSegment(
                id: g.kind,
                value: g.rss,
                color: meta.color,
                label: "\(meta.label) \(RuntimeFormat.gb(g.rss))"
            )
        }

        return VStack(alignment: .leading, spacing: 10) {
            Text("Memory by Kind")
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(Color.ink2)
                .padding(.horizontal, 4)

            if !splitSegments.isEmpty {
                RuntimeStackedSplitBar(parts: splitSegments)
            }

            VStack(spacing: 0) {
                if !compact {
                    HStack(spacing: 12) {
                        Text("Kind").frame(maxWidth: .infinity, alignment: .leading)
                        Text("Memory").frame(width: 190, alignment: .leading)
                        Text("CPU").frame(width: 60, alignment: .trailing)
                        Text("Processes").frame(width: 76, alignment: .trailing)
                    }
                    .font(.caption.weight(.medium))
                    .foregroundStyle(Color.ink2)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 9)
                    RuntimeHairline(leadingInset: 0)
                }

                ForEach(Array(groups.enumerated()), id: \.element.id) { idx, g in
                    if idx > 0 { RuntimeHairline(leadingInset: 0) }
                    let open = store.expandedProcessKinds.contains(g.kind)
                    let meta = RuntimeFormat.procKindDisplay(g.kind)

                    Button {
                        withAnimation(reduceMotion ? nil : Motion.fold) {
                            if open { store.expandedProcessKinds.remove(g.kind) }
                            else { store.expandedProcessKinds.insert(g.kind) }
                        }
                    } label: {
                        if compact {
                            VStack(alignment: .leading, spacing: 6) {
                                HStack(spacing: 8) {
                                    Image(systemName: "chevron.right")
                                        .font(.system(size: 10, weight: .semibold))
                                        .foregroundStyle(Color(.tertiaryLabel))
                                        .rotationEffect(.degrees(open ? 90 : 0))
                                    Circle().fill(meta.color).frame(width: 7, height: 7)
                                    Text(meta.label).font(.subheadline).foregroundStyle(.primary)
                                    Text("×\(g.count)").font(.caption.monospacedDigit()).foregroundStyle(Color.ink2)
                                    Spacer()
                                    Text(RuntimeFormat.gb(g.rss))
                                        .font(.subheadline.monospacedDigit())
                                        .foregroundStyle(Color.ink2)
                                }
                                RuntimeProgressBar(fraction: max(0.01, g.rss / maxRSS), tint: meta.color, height: 4)
                            }
                            .padding(.horizontal, 14)
                            .padding(.vertical, 10)
                            .background(open ? Color.accentSoft : Color.clear)
                            .contentShape(.rect)
                        } else {
                            HStack(spacing: 12) {
                                HStack(spacing: 8) {
                                    Image(systemName: "chevron.right")
                                        .font(.system(size: 10, weight: .semibold))
                                        .foregroundStyle(Color(.tertiaryLabel))
                                        .rotationEffect(.degrees(open ? 90 : 0))
                                    Circle().fill(meta.color).frame(width: 8, height: 8)
                                    Text(meta.label).font(.subheadline).foregroundStyle(.primary)
                                }
                                .frame(maxWidth: .infinity, alignment: .leading)

                                HStack(spacing: 8) {
                                    RuntimeProgressBar(fraction: max(0.01, g.rss / maxRSS), tint: meta.color, height: 5)
                                        .frame(width: 110)
                                    Text(RuntimeFormat.gb(g.rss))
                                        .font(.subheadline.monospacedDigit())
                                        .foregroundStyle(Color.ink2)
                                        .frame(width: 72, alignment: .trailing)
                                }
                                .frame(width: 190, alignment: .leading)

                                Text(g.cpu.flatMap { $0 > 0 ? "\(Int($0.rounded()))%" : nil } ?? "")
                                    .font(.subheadline.monospacedDigit())
                                    .foregroundStyle(Color.ink2)
                                    .frame(width: 60, alignment: .trailing)

                                Text("\(g.count)")
                                    .font(.subheadline.monospacedDigit())
                                    .foregroundStyle(Color.ink2)
                                    .frame(width: 76, alignment: .trailing)
                            }
                            .padding(.horizontal, 14)
                            .padding(.vertical, 10)
                            .background(open ? Color.accentSoft : Color.clear)
                            .contentShape(.rect)
                        }
                    }
                    .buttonStyle(.plain)

                    FoldReveal(isExpanded: open) {
                        processItemsView(g.items)
                    }
                }
            }
            .background(Color.paper, in: .rect(cornerRadius: Corner.tile))
            .overlay(
                RoundedRectangle(cornerRadius: Corner.tile, style: .continuous)
                    .strokeBorder(Color.cardHairline, lineWidth: 1)
            )
        }
    }

    private func owner(of detail: String) -> String? {
        guard let marker = detail.range(of: "/worktrees/"),
              let name = detail[marker.upperBound...].split(separator: "/").first,
              let session = model.sessionID(forAgentName: String(name)),
              model.boardIDs[session] == String(name) else { return nil }
        return session
    }

    private func processItemsView(_ items: [RuntimeProcessItem]) -> some View {
        VStack(spacing: 0) {
            ForEach(Array(items.enumerated()), id: \.element.id) { idx, item in
                if idx > 0 { RuntimeHairline(leadingInset: 14) }
                HStack(spacing: 10) {
                    VStack(alignment: .leading, spacing: 2) {
                        HStack(spacing: 5) {
                            Text(item.name).font(.caption.weight(.medium)).foregroundStyle(.primary)
                            if item.count > 1 {
                                Text("×\(item.count)").font(.caption2.monospacedDigit()).foregroundStyle(Color.ink2)
                            }
                        }
                        if let detail = item.detail, !detail.isEmpty {
                            if let session = owner(of: detail) {
                                Button { nav.open(session) } label: {
                                    HStack(spacing: 4) {
                                        BadgeMark(look: model.look(of: session), size: 13)
                                        Text(model.summary(session)?.title ?? session).font(.caption).lineLimit(1)
                                    }
                                }
                                .buttonStyle(.borderless)
                            }
                            Text(detail)
                                .textSelection(.enabled)
                                .help(detail)
                                .font(.caption2.monospaced())
                                .foregroundStyle(Color.ink2)
                                .lineLimit(1)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)

                    Text(RuntimeFormat.gb(item.rss))
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(Color.ink2)
                        .frame(width: 64, alignment: .trailing)

                    if !compact {
                        Text(item.cpu.flatMap { $0 > 0 ? "\(Int($0.rounded()))%" : nil } ?? "")
                            .font(.caption.monospacedDigit())
                            .foregroundStyle(Color.ink2)
                            .frame(width: 44, alignment: .trailing)
                    }

                    Text(item.age.map(RuntimeFormat.ago) ?? "")
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(Color(.tertiaryLabel))
                        .frame(width: 48, alignment: .trailing)
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 8)
            }
        }
        .background(Color.bubble)
    }
}
