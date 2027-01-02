import AgentixCore
import Foundation
import Network
import Observation
import SwiftUI
#if os(macOS)
import AppKit
#else
import UIKit
#endif

/// Secondary requests wait until replay and any necessary foreground snapshots finish.
/// Each connection releases only its own waiters, including on cancellation or error.
@MainActor
final class ReplayGate {
    private var waiters: [CheckedContinuation<Void, Never>] = []
    private(set) var open = false

    func wait() async {
        if !open { await withCheckedContinuation { waiters.append($0) } }
    }

    func release() {
        open = true
        for waiter in waiters { waiter.resume() }
        waiters.removeAll()
    }
}

extension AppModel {
    // MARK: Connection

    func start() {
        Telemetry.shared.api = { [weak self] in self?.api ?? API.configured }
        VoiceDrafts.shared.api = { [weak self] in self?.api ?? API.configured }
        API.onRestSessionRotated = { [weak self] _, newGeneration in
            self?.handleRestSessionRotated(to: newGeneration)
        }
        guard loop == nil else { return }
        updateConnectionTrouble()
        CrashReport.sendPending(api)
        loop = Task { [weak self] in await self?.run() }
    }

    func pauseForBackground() {
        resumeRefresh?.cancel()
        sidebarSync?.cancel()
        sidebarSync = nil
        replayGate?.release()
        cancelPrefetch()
        loop?.cancel()
        loop = nil
    }

    func restart(fresh: Bool = false) {
        resumeRefresh?.cancel()
        sidebarSync?.cancel()
        sidebarSync = nil
        replayGate?.release()
        cancelPrefetch()
        loop?.cancel()
        loop = nil
        API.resetRestSession(reason: "stream_restart", notify: false)
        if fresh {
            boot = ""
            watermarks.reset()
            resetManualReadClock()
            agentStates.restartStream()
            overviewRefresh.reset()
            for task in overviewRefreshTasks.values { task.cancel() }
            overviewRefreshTasks.removeAll()
        }
        if loadedOnce {
            reconnecting = true
            lastError = nil
        }
        start()
    }

    private func run() async {
        var delay: Double = 1
        var needBootstrap = true
        var triedFallback = false
        var refreshedDuringRetries = false
        while !Task.isCancelled {
            let fast = needBootstrap && loadedOnce && !boot.isEmpty && lastSidebar?.directoryVersion != nil
            let gate = fast ? ReplayGate() : nil
            var replayCompletedAt: Date?
            do {
                // A versioned sidebar comes from a Hub that can signal the end of SSE replay.
                // Keep applying events without waiting for another sidebar or detail snapshot.
                var fallback: Task<Void, Never>?
                defer { fallback?.cancel() }
                if let gate {
                    connected = false
                    reconnecting = true
                    replayGate = gate
                    if !triedFallback {
                        fallback = Task {
                            try? await Task.sleep(for: .seconds(3))
                            guard !Task.isCancelled else { return }
                            triedFallback = true
                            self.recoverWithoutStream(gate: gate)
                        }
                    } else {
                        gate.release()
                    }
                    needBootstrap = false
                } else if needBootstrap {
                    if loadedOnce && lastError == nil { reconnecting = true }
                    let generation = serverGeneration
                    let held = (boot: boot, seq: seq, loaded: loadedOnce)
                    let started = Date()
                    // The chats on screen are fetched again at once, beside the list. They used to wait for the
                    // list, meta and their peers, and the stream for all of that (2–6 s on the phone).
                    let onScreen: Set<String> = held.loaded
                        ? visibleSessionIDs.filter { details[$0] != nil || failed[$0] != nil || loading[$0] != nil }
                        : []
                    let shown = Task { [weak self] in
                        await withTaskGroup(of: Void.self) { group in
                            for id in onScreen { group.addTask { await self?.load(id, force: true) } }
                        }
                    }
                    try await refreshList()
                    let listMs = Date().timeIntervalSince(started) * 1000
                    if let list = lastSidebar, list.boot == boot { seq = max(seq, list.seq) }
                    let resumed = StreamWatermarks.canResume(
                        heldBoot: held.boot,
                        heldSeq: held.seq,
                        loaded: held.loaded,
                        currentBoot: boot,
                        currentSeq: seq
                    )
                    // A resumed stream replays everything missed. Otherwise it starts a little before the list's
                    // number, so what changed between the on-screen snapshots (asked for before the list) and the
                    // list is replayed too; the watermarks drop what a snapshot already has.
                    seq = StreamWatermarks.reconnectStart(heldSeq: held.seq, listSeq: seq, resumed: resumed, loaded: held.loaded)
                    let replayFrom = seq
                    if meta == nil {
                        await refreshMeta()
                    } else {
                        Task { [weak self] in await self?.refreshMeta() }
                    }
                    Task { [weak self] in
                        await shown.value
                        guard let self, self.serverGeneration == generation else { return }
                        if held.loaded {
                            Telemetry.log("resume", ms: Date().timeIntervalSince(started) * 1000,
                                          ["list_ms": (listMs * 10).rounded() / 10, "resumed": resumed, "chats": onScreen.count])
                        }
                        await self.refreshAfterReconnect(everything: !resumed, shown: onScreen, replayFrom: replayFrom)
                        await self.warmDetails()
                    }
                    needBootstrap = false
                }
                try Task.checkCancellation()
                if !fast {
                    connected = true
                    reconnecting = false
                    lastError = nil
                    delay = 1
                    handleConnectionRecovered()
                }
                let streamStart = Date()
                var replayChanged = false
                var awaitingReplay = fast
                var reset = false
                let requestedSince = seq
                for try await events in api.events(since: requestedSince, boot: boot, resume: fast) {
                    if Task.isCancelled { return }
                    let batch = events.filter { !NotificationManager.shared.consumeFeedEvent($0, model: self) }
                    if batch.isEmpty { continue }
                    if awaitingReplay && batch.contains(where: { $0.type != "caught_up" }) { replayChanged = true }
                    applyBatch(batch, replaying: awaitingReplay, requestedSince: requestedSince)
                    if awaitingReplay && batch.contains(where: { $0.type == "reset" }) {
                        // A reset invalidates even a completed fallback. Start a new
                        // snapshot before yielding, without depending on the marker.
                        fallback?.cancel()
                        triedFallback = true
                        reset = true
                        let snapshotGate = ReplayGate()
                        replayGate?.release()
                        replayGate = snapshotGate
                        recoverWithoutStream(gate: snapshotGate)
                    }
                    if awaitingReplay, let gate, batch.contains(where: { $0.type == "caught_up" }) {
                        awaitingReplay = false
                        fallback?.cancel()
                        triedFallback = false
                        connected = true
                        reconnecting = false
                        lastError = nil
                        replayCompletedAt = Date()
                        let refresh = !refreshedDuringRetries || replayChanged
                        refreshedDuringRetries = true
                        finishReplay(started: streamStart, reset: reset, gate: gate, refresh: refresh)
                    }
                }
                if awaitingReplay { throw URLError(.networkConnectionLost) }
                // A marker acknowledges replay but does not prove the stream stays open.
                if Date().timeIntervalSince(replayCompletedAt ?? streamStart) >= 5 {
                    delay = 1
                    refreshedDuringRetries = false
                    continue
                }
                needBootstrap = true
                connected = false
                reconnecting = loadedOnce && delay == 1
            } catch {
                if Task.isCancelled { return }
                if let replayCompletedAt, Date().timeIntervalSince(replayCompletedAt) >= 5 {
                    delay = 1
                    refreshedDuringRetries = false
                }
                if let gate, !triedFallback, replayCompletedAt == nil {
                    triedFallback = true
                    recoverWithoutStream(gate: gate)
                }
                let firstDrop = connected || (loadedOnce && lastError == nil)
                needBootstrap = true
                connected = false
                reconnecting = firstDrop
                connectionFailure = ConnectionFailure(error)
                lastError = UserFacingError.describe(error)
                Telemetry.log("disconnect", ["code": (error as NSError).code, "retry_in": delay])
            }
            try? await Task.sleep(for: .seconds(delay))
            delay = min(delay * 2, 15)
        }
    }

    // One unconditional REST fallback per outage, plus any explicit replay reset.
    private func recoverWithoutStream(gate: ReplayGate) {
        // A partial replay may already have queued the sidebar. Keep its gate
        // closed across the handoff to REST, even if the stream has ended.
        if sidebarSync == nil { syncSidebar() }
        resumeRefresh?.cancel()
        resumeRefresh = Task {
            defer { gate.release() }
            await withTaskGroup(of: Void.self) { group in
                for id in visibleSessionIDs where !Task.isCancelled {
                    group.addTask { await self.load(id, force: true) }
                }
            }
        }
    }

    // A consumed pins/list event must survive a failed HTTP refresh. Coalesce changes
    // during a fetch, retry until an authoritative list lands, and stop on background.
    func syncSidebar() {
        sidebarDirty = true
        guard sidebarSync == nil else { return }
        sidebarSync = Task {
            defer { if !Task.isCancelled { sidebarSync = nil } }
            var retry: Double = 1
            while sidebarDirty && !Task.isCancelled {
                await waitForVisibleLoads()
                guard !Task.isCancelled else { return }
                sidebarDirty = false
                let before = listFetchGeneration
                do {
                    try await refreshList()
                } catch {
                    guard !Task.isCancelled else { return }
                    Telemetry.log("sidebar_error", ["code": (error as NSError).code])
                }
                if appliedListFetchGeneration > before {
                    retry = 1
                } else {
                    sidebarDirty = true
                    try? await Task.sleep(for: .seconds(retry))
                    retry = min(retry * 2, 15)
                }
            }
        }
    }

    private func needsSnapshot(_ id: String) -> Bool {
        details.peek(id) == nil || details.peek(id)?.state.offline == true || stale.contains(id)
            || (loading[id] != nil && !detailLoads.canJoin(id: id, currentRestGeneration: API.currentRestSessionGeneration))
    }

    private func finishReplay(started: Date, reset: Bool, gate: ReplayGate, refresh: Bool) {
        if !refresh && !visibleSessionIDs.contains(where: { needsSnapshot($0) }) {
            gate.release()
            handleConnectionRecovered()
            return
        }
        let snapshot = reset ? resumeRefresh : nil
        if !reset { resumeRefresh?.cancel() }
        let count = visibleSessionIDs.count
        resumeRefresh = Task {
            if let snapshot {
                await withTaskCancellationHandler {
                    await snapshot.value
                } onCancel: { snapshot.cancel() }
            } else {
                guard !Task.isCancelled else { gate.release(); return }
                handleConnectionRecovered()
                await withTaskGroup(of: Void.self) { group in
                    for id in visibleSessionIDs where needsSnapshot(id) {
                        group.addTask { await self.load(id, force: true) }
                    }
                }
                gate.release()
            }
            await waitForVisibleLoads()
            guard !Task.isCancelled else { return }
            Telemetry.log("resume", ms: Date().timeIntervalSince(started) * 1000,
                          ["resumed": !reset, "chats": count, "replay": true])
            if !reset && sidebarSync == nil { syncSidebar() }
            await sidebarSync?.value
            guard !Task.isCancelled else { return }
            await refreshMeta()
            for id in visibleSessionIDs where !Task.isCancelled { await loadPeers(id) }
            await warmDetails()
        }
    }

    func waitForVisibleLoads() async {
        while !Task.isCancelled {
            if let gate = replayGate, !gate.open {
                await gate.wait()
            } else if let task = visibleSessionIDs.compactMap({ loading[$0] }).first {
                await task.value
            } else {
                return
            }
        }
    }

    func cancelPrefetch() {
        for (id, task) in loading where visibleCounts[id] == nil && detailLoads.entry(for: id)?.isWarm == true {
            task.cancel()
        }
    }

    func isRefreshing(_ id: String) -> Bool {
        details[id] != nil && (stale.contains(id) || loading[id] != nil)
    }

    /// Loads pinned chats in the background in sidebar order so opening one is instant.
    func warmDetails() async {
        guard !Cellular.now, loop != nil else { return }
        try? await Task.sleep(for: .milliseconds(500))
        guard !Task.isCancelled else { return }
        await waitForVisibleLoads()
        var order: [String] = []
        var seen = Set<String>()
        func add(_ id: String) {
            guard !id.isEmpty, seen.insert(id).inserted else { return }
            order.append(id)
        }
        if let homeSessionID { add(homeSessionID) }
        for top in topLevelPins {
            add(top.id)
            if !top.isFolded {
                for child in pinnedChildren(of: top.id) { add(child.id) }
            }
        }
        let ids = order.prefix(warmCount).enumerated().compactMap { i, id -> String? in
            if loading[id] != nil { return nil }
            if details.peek(id) == nil { return id }
            return i < warmStaleCount && stale.contains(id) ? id : nil
        }
        guard !ids.isEmpty else { return }
        await withTaskGroup(of: Void.self) { group in
            var queue = ids.makeIterator()
            for _ in 0..<3 {
                guard let id = queue.next() else { break }
                group.addTask { await self.load(id, force: self.details.peek(id) != nil, warm: true) }
            }
            while await group.next() != nil {
                if Task.isCancelled { return }
                guard let id = queue.next() else { continue }
                group.addTask { await self.load(id, force: self.details.peek(id) != nil, warm: true) }
            }
        }
    }

    private func refreshMeta() async {
        let generation = serverGeneration
        async let metaFetch = try? api.meta()
        async let policiesFetch: Result<SettingsPoliciesEnvelope, Error> = {
            do { return .success(try await api.policies()) }
            catch { return .failure(error) }
        }()
        if let m = await metaFetch, generation == serverGeneration {
            meta = m
            API.mainMachine = m.machine
        }
        let policies = await policiesFetch
        guard generation == serverGeneration else { return }
        switch policies {
        case .success(let env):
            overviewExpiryHours = env.body.effectiveOverviewSignalExpiryHours(defaults: env.defaults)
        case .failure(APIError.status(404, _)):
            overviewExpiryHours = SettingsDefaults.overviewSignalExpiryHours
        case .failure:
            // Preserve the last confirmed expiry window across transient disconnects or timeouts.
            break
        }
    }

    /// The rest of a reconnect, off the stream's path: the chats fetched with the list (`shown`) only again when
    /// their snapshot is older than where the stream starts, the other visible chats and their peers.
    private func refreshAfterReconnect(everything: Bool, shown: Set<String>, replayFrom: Int) async {
        if everything {
            stale.formUnion(details.keys.filter { !shown.contains($0) })
        }
        await withTaskGroup(of: Void.self) { group in
            for id in visibleSessionIDs {
                let hasCacheOrError = details[id] != nil || failed[id] != nil
                let stuckOnRetired = loading[id] != nil
                    && !detailLoads.canJoin(id: id, currentRestGeneration: API.currentRestSessionGeneration)
                guard hasCacheOrError || stuckOnRetired else { continue }
                let fresh = shown.contains(id) && details[id] != nil && !watermarks.detailBehind(id, streamFrom: replayFrom)
                let alreadyFailedInShown = shown.contains(id) && details[id] == nil && failed[id] != nil
                if !fresh && !alreadyFailedInShown { group.addTask { await self.load(id, force: true) } }
                group.addTask { await self.loadPeers(id) }
            }
        }
    }

    func refreshActiveAfterReconnect(everything: Bool = true) async {
        if everything {
            stale.formUnion(details.keys)
        }
        guard everything else {
            await withTaskGroup(of: Void.self) { group in
                for id in visibleSessionIDs where details[id] != nil || failed[id] != nil || loading[id] != nil {
                    group.addTask { await self.load(id, force: true) }
                }
            }
            return
        }
        let visible = Array(visibleSessionIDs)
        guard !visible.isEmpty else { return }
        await withTaskGroup(of: Void.self) { group in
            // A first mirror request can still be in flight when its runner reconnects.
            // Supersede it so its old generation cannot install a read-only detail.
            for id in visible where details[id] != nil || failed[id] != nil || loading[id] != nil {
                group.addTask { await self.load(id, force: true) }
                group.addTask { await self.loadPeers(id) }
            }
        }
    }

    // MARK: Shared Prefs

    private func syncSharedPrefs(_ remote: [String: PrefValue]) {
        let defaults = UserDefaults.standard
        var missing: [String: Any] = [:]
        for key in Prefs.shared {
            if let value = remote[key] {
                sharedPrefs[key] = value
                if Prefs.value(key, in: defaults) != value { defaults.set(value.any, forKey: key) }
            } else if let local = Prefs.value(key, in: defaults) {
                sharedPrefs[key] = local
                missing[key] = local.any
            }
        }
        sharedPrefsSynced = true
        if !missing.isEmpty {
            let api = api
            Task { try? await api.setPrefs(missing) }
        }
    }

    func pushSharedPrefs() {
        guard sharedPrefsSynced else { return }
        var changed: [String: Any] = [:]
        for key in Prefs.shared {
            if let value = Prefs.value(key), sharedPrefs[key] != value {
                sharedPrefs[key] = value
                changed[key] = value.any
            }
        }
        if !changed.isEmpty {
            let api = api
            Task { try? await api.setPrefs(changed) }
        }
    }

    // MARK: List & Detail fetching

    func refreshList() async throws {
        let fetchVersion = optimistic.version
        let fetchServerGen = serverGeneration
        listFetchGeneration &+= 1
        let fetchGen = listFetchGeneration
        let list = try await api.sessions(previous: lastSidebar)
        try Task.checkCancellation()
        guard fetchServerGen == serverGeneration, fetchGen >= appliedListFetchGeneration else { return }
        Perf.begin("refreshList")
        defer { Perf.end("refreshList") }

        // A list event can beat the send response. Bind the composer before publishing a new home ID.
        if let oldID = homeSessionID, homeAgent == list.homeAgent,
           let newID = list.homeSessionID, newID != oldID {
            if createdNew[newID] != nil { return } // A late list still points at a replaced session.
            recordReplacement(from: oldID, to: newID)
        }
        appliedListFetchGeneration = fetchGen
        lastSidebar = list
        homeAgent = list.homeAgent
        let now = Date().timeIntervalSince1970
        if let archived = list.archivedSessions {
            let projectedArchived = optimistic.applyToArchivedSessions(Set(archived), fetchVersion: fetchVersion, now: now)
            if projectedArchived != archivedSessions {
                archivedSessions = projectedArchived
                for sid in visibleSessionIDs { Task { await self.loadOverview(sid) } }
            }
        }
        if var ids = list.agents {
            var kept: [String: (agent: String, at: Double)] = [:]
            for (sid, entry) in recentCreatedBoardIDs where ids[sid] == nil && now - entry.at < 15 {
                ids[sid] = entry.agent
                kept[sid] = entry
            }
            recentCreatedBoardIDs = kept
            if boardIDs != ids {
                boardIDs = ids
                Mentions.invalidate()
                Task { await Mentions.refresh(self) }
                for id in visibleSessionIDs { Task { await self.loadPeers(id) } }
            }
        }

        let rawPinned = list.sessions.filter { $0.isPinned && !$0.isSubagent }
        serverSessions = rawPinned
        let pinnedRows = optimistic
            .applyToList(rawPinned, fetchVersion: fetchVersion, now: now)
            .map(applyingOptimisticRead)
        if sessions != pinnedRows { sessions = pinnedRows }

        let fromHub = list.boot == "hub"
        if !fromHub && boot != list.boot {
            agentStates.restartStream()
            watermarks.reset()
            resetManualReadClock()
        }
        for s in list.sessions {
            report(s, seq: list.seq)
            observeManualUnread(s.id, s.manualUnread, seq: list.seq)
            recordReadState(s.id, unreadAt: s.unreadAt, readAt: s.readAt)
        }

        if fromHub && !boot.isEmpty {
            // keep boot and seq
        } else if boot != list.boot {
            boot = list.boot
            seq = list.seq
            watermarks.recordList(seq: list.seq)
        } else {
            // A list cannot acknowledge unseen item deltas. Only the stream owns the replay cursor.
            watermarks.recordList(seq: list.seq)
        }
        #if DEBUG
        let drop = UserDefaults.standard.double(forKey: "dropAfter")
        if !loadedOnce, drop > 0 {
            Task { [weak self] in
                try? await Task.sleep(for: .seconds(drop))
                self?.deadBase = "http://127.0.0.1:9"
                self?.restart()
            }
        }
        #endif
        loadedOnce = true
        syncSharedPrefs(list.prefs ?? [:])
        if NotificationManager.shared.isAppActive {
            for id in NotificationManager.shared.activelyVisibleSessionIDs {
                if let s = sessions.first(where: { $0.id == id }), isUnread(s) {
                    markReadOnDisplay(id)
                } else if hasUnread(id) {
                    markReadOnDisplay(id)
                }
            }
        }
        syncBadge(force: true)
        NotificationManager.shared.reconcileDelivered(sessions: sessions)
    }

    private func refreshStaleDetail(_ id: String) {
        Task {
            guard stale.contains(id), loading[id] == nil else { return }
            await load(id, force: true)
        }
    }

    func markDetailGap(_ id: String) {
        stale.insert(id)
        if visibleCounts[id] != nil { refreshStaleDetail(id) }
    }

    private static func isRetryableDetailError(_ error: Error) -> (retryable: Bool, urlCode: URLError.Code?) {
        if isCancellation(error) { return (false, nil) }
        if case APIError.status(let code, _) = error {
            return (DetailLoadPolicy.isRetryable(statusCode: code, urlErrorCode: nil, isCancelled: false), nil)
        }
        if let urlError = error as? URLError {
            return (
                DetailLoadPolicy.isRetryable(statusCode: nil, urlErrorCode: urlError.code, isCancelled: urlError.code == .cancelled),
                urlError.code
            )
        }
        return (false, nil)
    }

    /// Executes a `DetailLoadTracker.SupersedePlan` if the target load is still at its expected
    /// generation and running on a retired REST `URLSession` generation.
    private func scheduleSupersede(_ plans: [DetailLoadTracker.SupersedePlan], targetRestGeneration: Int) {
        for plan in plans {
            Task { [weak self] in
                guard let self,
                      !self.reconnecting,
                      let current = self.detailLoads.entry(for: plan.sessionID),
                      current.generation == plan.expectedGeneration,
                      current.restGeneration < targetRestGeneration else { return }
                await self.load(
                    plan.sessionID,
                    force: true,
                    warm: false,
                    startingAttempt: plan.nextAttempt
                )
            }
        }
    }

    /// Supersedes visible detail loads still running on a retired (wedged) REST `URLSession`
    /// while preserving each load's bounded retry budget so dual-pane outages terminate cleanly.
    func handleRestSessionRotated(to newGeneration: Int) {
        let plans = detailLoads.plansForRotation(
            visibleSessionIDs: visibleSessionIDs,
            newRestGeneration: newGeneration
        )
        guard !plans.isEmpty else { return }
        scheduleSupersede(plans, targetRestGeneration: newGeneration)
    }

    /// Recovers visible panes/chats that failed or stalled on a silent socket while the app was inactive.
    func handleAppDidBecomeActive() {
        guard loadedOnce, !reconnecting else { return }
        let now = Date().timeIntervalSince1970
        let currentRestGen = API.currentRestSessionGeneration
        let unloaded = Set(visibleSessionIDs.filter { details.peek($0) == nil })
        let recovery = detailLoads.appActiveRecovery(
            visibleUnloadedIDs: unloaded,
            failedIDs: Set(failed.keys),
            currentRestGeneration: currentRestGen,
            now: now
        )
        var rotated = false
        if let since = recovery.stalledSince {
            // If rotation succeeds, `onRestSessionRotated` supersedes all visible loads on older
            // generations (including `retiredPlans`). If the connection has recent responses, leave
            // healthy in-flight loads alone.
            rotated = API.rotateRestSessionIfStalled(
                since: since,
                staleAfter: DetailLoadPolicy.appActiveStaleThreshold,
                reason: "app_active_stalled"
            )
        }
        if !rotated, !recovery.retiredPlans.isEmpty {
            scheduleSupersede(recovery.retiredPlans, targetRestGeneration: API.currentRestSessionGeneration)
        }
        for id in recovery.failedToReload {
            Task { [weak self] in
                guard let self, !self.reconnecting, self.details.peek(id) == nil, self.loading[id] == nil else { return }
                await self.load(id, force: true)
            }
        }
    }

    func load(_ id: String, force: Bool = false, warm: Bool = false, startingAttempt: Int = 0) async {
        if warm {
            guard !Task.isCancelled, !Cellular.now, !reconnecting, loop != nil, replayGate?.open != false, loading[id] == nil,
                  !visibleSessionIDs.contains(where: { loading[$0] != nil }) else { return }
        } else if visibleCounts[id] != nil {
            cancelPrefetch()
        }
        let isStale = stale.contains(id)
        // A hidden mirror request can finish after a reset. Revalidate it on return.
        if !force, let cached = details[id], cached.state.offline != true {
            touchDetail(id)
            if isStale, loading[id] == nil {
                refreshStaleDetail(id)
            }
            return
        }
        if !force, let running = loading[id],
           detailLoads.canJoin(id: id, currentRestGeneration: API.currentRestSessionGeneration) {
            // Returning before a hidden request finishes can join a pre-reset mirror read or a
            // warm prefetch that fails without retrying. Only its first foreground waiter retries.
            let joined = loadGeneration[id]
            let wasWarm = detailLoads.entry(for: id)?.isWarm ?? false
            await running.value
            if !warm, !Task.isCancelled, loadGeneration[id] == joined,
               (details.peek(id)?.state.offline == true || (wasWarm && details.peek(id) == nil)) {
                await load(id, force: true)
            }
            return
        }
        loading[id]?.cancel()
        let gen = (loadGeneration[id] ?? 0) + 1
        loadGeneration[id] = gen
        let now = Date().timeIntervalSince1970
        let entry = detailLoads.begin(
            id: id,
            generation: gen,
            startingAttempt: startingAttempt,
            restGeneration: API.currentRestSessionGeneration,
            now: now,
            warm: warm
        )
        if !warm { failed[id] = nil }
        pendingSSEDuringLoad[id] = []
        pendingStateDuringLoad[id] = nil
        pendingProgressDuringLoad[id] = nil
        let cached = details[id] != nil
        #if os(iOS)
        let fetchLimit = DetailLoadPolicy.pageLimit(
            cached: cached, unread: hasUnread(id) || openedUnread.contains(id),
            waiting: summary(id)?.waitingOnYou == true || agentState(id) == .asking
        )
        #else
        let fetchLimit = 80
        #endif
        openedUnread.remove(id)
        let task = Task {
            defer {
                detailLoads.finish(id: id, generation: gen)
                if loadGeneration[id] == gen {
                    loading[id] = nil
                    pendingSSEDuringLoad[id] = nil
                    pendingStateDuringLoad[id] = nil
                    pendingProgressDuringLoad[id] = nil
                }
            }
            let started = Date()
            var attempt = entry.attempt
            while let attemptTimeout = DetailLoadPolicy.timeout(attempt: attempt, warm: warm) {
                guard !Task.isCancelled, loadGeneration[id] == gen else { return }
                let fetchVersion = optimistic.version
                _ = detailLoads.advanceAttempt(
                    id: id,
                    generation: gen,
                    to: attempt,
                    restGeneration: API.currentRestSessionGeneration,
                    now: Date().timeIntervalSince1970
                )
                do {
                    let r = try await api.detail(id, limit: fetchLimit, before: nil, timeout: attemptTimeout, critical: !warm)
                    guard !Task.isCancelled, loadGeneration[id] == gen else { return }
                    Perf.count(cached ? "load.cached" : "load.new")
                    Telemetry.log("load", session: id, ms: Date().timeIntervalSince(started) * 1000,
                                  ["cached": cached, "items": r.detail.items.count, "warm": warm, "attempt": attempt + 1])
                    var incoming = r.detail
                    var appliedSeq = r.seq
                    var receivedItems = false
                    var missingUpdate = false
                    if let buffered = pendingSSEDuringLoad[id], !buffered.isEmpty {
                        for delta in buffered where delta.seq.map({ $0 > r.seq }) ?? true {
                            incoming.apply(upsert: delta.upsert, remove: delta.remove)
                            receivedItems = true
                            if let s = delta.seq, s > appliedSeq { appliedSeq = s }
                        }
                    }
                    if let pending = pendingProgressDuringLoad[id], pending.seq.map({ $0 > r.seq }) ?? true {
                        incoming.progress = pending.progress
                        if let s = pending.seq, s > appliedSeq { appliedSeq = s }
                    }
                    if let pendingState = pendingStateDuringLoad[id],
                       pendingState.seq.map({ $0 > r.seq }) ?? true {
                        var st = pendingState.state
                        if st.models == nil { st.models = incoming.state.models ?? meta?.models }
                        let updated = applyingOptimisticRead(st.summary)
                        st.readAt = updated.readAt
                        missingUpdate = incoming.missingUpdate(st, receivedItems: receivedItems, progress: incoming.progress)
                        incoming.state = st
                        if let s = pendingState.seq, s > appliedSeq { appliedSeq = s }
                    }
                    if let existing = details[id] {
                        if incoming.hasOlder,
                           let firstIncoming = incoming.items.first(where: { $0.local == nil }),
                           let cutIdx = existing.items.firstIndex(where: { $0.id == firstIncoming.id }),
                           cutIdx > 0 {
                            let olderPrefix = existing.items[..<cutIdx].filter { $0.local == nil }
                            if !olderPrefix.isEmpty {
                                incoming.prepend(olderPrefix, hasOlder: existing.hasOlder, oldestId: existing.oldestId)
                            }
                        }
                        let locals = existing.items.filter { $0.local != nil }
                        if !locals.isEmpty {
                            incoming.apply(upsert: locals, remove: [])
                        }
                    }
                    incoming.dropEchoes()
                    incoming.dropStaleLiveErrors()
                    incoming.state = optimistic.applyToDetail(incoming.state, fetchVersion: fetchVersion, now: Date().timeIntervalSince1970)
                    incoming.state.readAt = applyingOptimisticRead(incoming.state.summary).readAt
                    let had = details[id]
                    details[id] = incoming
                    itemsSinceState.remove(id)
                    if r.boot != "hub", (boot.isEmpty || r.boot == boot), appliedSeq > 0 {
                        watermarks.recordDetail(id, seq: appliedSeq)
                    }
                    report(incoming.state.summary, seq: appliedSeq)
                    observeManualUnread(id, incoming.state.manualUnread, seq: r.seq)
                    let badgeChanged = recordReadState(id, unreadAt: incoming.state.unreadAt, readAt: incoming.state.readAt)
                    if webReadSupport == false, manualUnread.peek(id) != true, visibleSessionIDs.contains(id),
                       NotificationManager.shared.isSessionActivelyVisible(id), hasUnread(id) {
                        markReadOnDisplay(id)
                    } else if badgeChanged {
                        syncBadge()
                    }
                    if let had, Self.changedItems(from: had.items, to: incoming.items) > 3 {
                        detailSnapshotVersion[id, default: 0] += 1
                    }
                    if artifactsBySession[id] != incoming.artifacts { artifactsBySession[id] = incoming.artifacts }
                    if progressBySession[id] != incoming.progress { progressBySession[id] = incoming.progress }
                    if liveSummaries.peek(id) != incoming.liveSummary { liveSummaries[id] = incoming.liveSummary }
                    if let inlinePeers = r.peers {
                        applyPeers(inlinePeers, for: id)
                    }
                    touchDetail(id)
                    evictDetails()
                    if missingUpdate { markDetailGap(id) } else { stale.remove(id) }
                    #if os(iOS)
                    // An unlisted chat may first reveal its pending question in this response.
                    // Publish the short page immediately and fill the older context in place.
                    if fetchLimit < 80, incoming.hasOlder, incoming.state.waitingOnYou || incoming.state.question != nil {
                        Task { await self.loadOlder(id) }
                    }
                    #endif
                    failed[id] = nil
                    return
                } catch {
                    if DetailLoadTracker.shouldIgnoreCancellation(
                        taskCancelled: Task.isCancelled,
                        generationMatches: loadGeneration[id] == gen
                    ) { return }
                    let check = Self.isRetryableDetailError(error)
                    if check.retryable, DetailLoadPolicy.timeout(attempt: attempt + 1, warm: warm) != nil {
                        let nextAttempt = attempt + 1
                        // Claim the freshly rotated REST generation and reset attemptStartedAt immediately
                        // so rotation callbacks and app_active do not double-fetch or prematurely cancel.
                        _ = detailLoads.advanceAttempt(
                            id: id,
                            generation: gen,
                            to: nextAttempt,
                            restGeneration: API.currentRestSessionGeneration,
                            now: Date().timeIntervalSince1970
                        )
                        let wait = DetailLoadPolicy.retryDelay(urlErrorCode: check.urlCode)
                        if wait > 0 {
                            try? await Task.sleep(for: .seconds(wait))
                        }
                        guard !Task.isCancelled, loadGeneration[id] == gen else { return }
                        attempt = nextAttempt
                        continue
                    }
                    NSLog("SWARM load %@ failed: %@", id, "\(error)")
                    Telemetry.log("load_error", session: id, ms: Date().timeIntervalSince(started) * 1000,
                                  ["error": error.localizedDescription, "attempt": attempt + 1, "warm": warm])
                    let visible = visibleSessionIDs.contains(id)
                    if details[id] == nil, !warm || visible {
                        failed[id] = UserFacingError.describe(error)
                    }
                    if !warm || visible {
                        lastError = UserFacingError.describe(error)
                    }
                    return
                }
            }
        }
        loading[id] = task
        await task.value
    }

    private static func changedItems(from old: [Item], to new: [Item]) -> Int {
        if old == new { return 0 }
        let before = Dictionary(old.map { ($0.id, $0) }, uniquingKeysWith: { _, latest in latest })
        var same = 0
        for item in new where before[item.id] == item { same += 1 }
        return (new.count - same) + (before.count - same)
    }

    func loadOlder(_ id: String) async {
        guard let current = details[id], current.hasOlder, let before = current.oldestId, !before.isEmpty else { return }
        // A link, a scroll and a second window can request the same page.
        // Every caller needs the result before inspecting the next cursor.
        let task: Task<Void, Never>
        if let active = loadingOlder[id] {
            task = active
        } else {
            let gen = loadGeneration[id] ?? 0
            task = Task {
                guard !Task.isCancelled, (loadGeneration[id] ?? 0) == gen,
                      details[id]?.oldestId == before else { return }
                await fetchOlderPage(id, before: before, generation: gen)
            }
            loadingOlder[id] = task
        }
        await task.value
        if loadingOlder[id] == task { loadingOlder[id] = nil }
    }

    private func fetchOlderPage(_ id: String, before: String, generation gen: Int) async {
        var attempt = 0
        while let attemptTimeout = DetailLoadPolicy.olderTimeout(attempt: attempt) {
            do {
                let r = try await api.detail(id, limit: 80, before: before, timeout: attemptTimeout, critical: true)
                guard (loadGeneration[id] ?? 0) == gen, details[id]?.oldestId == before else { return }
                details[id]?.prepend(r.detail.items, hasOlder: r.detail.hasOlder, oldestId: r.detail.oldestId)
                return
            } catch {
                if isCancellation(error) || (loadGeneration[id] ?? 0) != gen { return }
                let check = Self.isRetryableDetailError(error)
                if check.retryable, DetailLoadPolicy.olderTimeout(attempt: attempt + 1) != nil {
                    let wait = DetailLoadPolicy.retryDelay(urlErrorCode: check.urlCode)
                    if wait > 0 { try? await Task.sleep(for: .seconds(wait)) }
                    guard !Task.isCancelled, (loadGeneration[id] ?? 0) == gen, details[id]?.oldestId == before else { return }
                    attempt += 1
                    continue
                }
                NSLog("SWARM loadOlder %@ failed: %@", id, "\(error)")
                return
            }
        }
    }

    // MARK: Peers (Interacted Agents)

    func peers(for sessionID: String) -> [PeerAgent] {
        peersBySession[sessionID] ?? []
    }

    func overview(for sessionID: String) -> SessionOverview? {
        overviewBySession[sessionID]
    }

    func visibleOverviewParents(referencing sid: String, includeSelf: Bool = true) -> [String] {
        visibleSessionIDs.filter { id in
            (includeSelf && id == sid)
                || peersBySession.peek(id)?.contains(where: { $0.session == sid }) == true
                || overviewBySession.peek(id)?.tracks.contains(where: { $0.session == sid }) == true
                || overviewBySession.peek(id)?.connected.contains(where: { $0.session == sid }) == true
        }
    }

    func scheduleOverviewRefresh(for sessionID: String, debounce: Duration = .zero) {
        guard !sessionID.isEmpty else { return }
        if debounce == .zero {
            overviewRefreshTasks.removeValue(forKey: sessionID)?.cancel()
            Task { await self.loadOverview(sessionID) }
            return
        }
        if overviewRefreshTasks[sessionID] != nil { return }
        overviewRefreshTasks[sessionID] = Task { [weak self] in
            try? await Task.sleep(for: debounce)
            guard let self, !Task.isCancelled else { return }
            self.overviewRefreshTasks.removeValue(forKey: sessionID)
            await self.loadOverview(sessionID)
        }
    }

    func loadOverview(_ sessionID: String) async {
        guard !sessionID.isEmpty else { return }
        guard overviewRefresh.beginFetch(sessionID) else { return }
        let generation = serverGeneration
        loadingOverview.insert(sessionID)
        var shouldRerun = false
        repeat {
            let startedAt = Date().timeIntervalSince1970
            await waitForVisibleLoads()
            guard generation == serverGeneration else { return }
            let result = try? await api.overview(sessionID, tag: overviewTags[sessionID], cached: overviewBySession.peek(sessionID))
            guard generation == serverGeneration else { return }
            let fetched = result?.0
            if let fetched {
                overviewTags[sessionID] = result?.1
                overviewFetchedAt[sessionID] = Date().timeIntervalSince1970
                if overviewBySession.peek(sessionID) != fetched {
                    overviewBySession[sessionID] = fetched
                }
                let allPeers = (fetched.tracks + fetched.connected).map(\.asPeerAgent)
                if !allPeers.isEmpty {
                    rememberLooks(for: allPeers, parentID: sessionID)
                }
            }
            shouldRerun = overviewRefresh.finishFetch(sessionID, startedAt: startedAt, succeeded: fetched != nil) && !Task.isCancelled
            if shouldRerun {
                _ = overviewRefresh.beginFetch(sessionID)
            }
        } while shouldRerun
        loadingOverview.remove(sessionID)
    }

    /// Returns the server overview reconciled with live SSE agent states, or a local fallback
    /// when connected to an older hub before `/v1/sessions/<id>/overview` is available.
    func resolvedOverview(for sessionID: String, now: Double = Date().timeIntervalSince1970) -> SessionOverview {
        var overview = overviewBySession[sessionID] ?? OverviewGrouping.fallbackOverview(
            sessionID: sessionID,
            selfBoardID: boardIDs[sessionID],
            peers: peers(for: sessionID),
            artifacts: artifacts(for: sessionID),
            cwd: details[sessionID]?.state.cwd ?? summary(sessionID)?.cwd,
            liveState: { self.agentState($0) }
        )
        overview.tracks = overview.tracks.map { reconcileOverviewTrack($0, parentID: sessionID, now: now) }
        overview.connected = overview.connected.map { reconcileOverviewTrack($0, parentID: sessionID, now: now) }
        return overview
    }

    private func reconcileOverviewTrack(_ track: OverviewTrack, parentID: String, now: Double) -> OverviewTrack {
        var next = track
        if (track.archivedAt ?? 0) > 0 || track.session.map(archivedSessions.contains) == true {
            next.archivedAt = track.archivedAt ?? now * 1000
            next.status = .archived
            next.statusReason = nil
            next.unread = false
            next.nextWake = nil
            next.workingDetail = nil
            next.waitingDetail = nil
            next.waitKind = nil
            return next
        }
        if overviewRefresh.shouldClearWorkingDetail(parentID: parentID, track: track) {
            next.workingDetail = nil
        }
        if let sid = next.session, (readStates[sid] != nil || summary(sid) != nil) {
            let stillUnread = hasFreshUnread(sid, now: now)
            if !stillUnread && next.unread {
                next.unread = false
                if next.status == .ready {
                    next.status = .idle
                    next.statusReason = nil
                }
            } else if stillUnread {
                // Advance `lastTs` to the fresh SSE `unreadAt` so a >24h quiet thread that just
                // received a new reply is not immediately expired back to `.idle` before the next
                // `/overview` fetch completes.
                let uAt = max(readStates[sid]?.unreadAt ?? 0, summary(sid)?.unreadAt ?? 0)
                if uAt > next.lastTs {
                    next.lastTs = uAt
                }
                if !next.unread {
                    next.unread = true
                    if next.status == .idle {
                        next.status = .ready
                        next.statusReason = .unread
                    }
                }
            }
        }
        // Defensively expire stale non-live signals beyond `overviewStaleSignalWindow` before live-SSE working overlay
        // so a track woken over SSE against an older Hub is never overwritten back to `.idle`.
        if next.status == .ready || (next.status == .needsInput && next.statusReason != .question) {
            if next.stableTs > 0 && (now - next.stableTs) > overviewStaleSignalWindow {
                next.status = .idle
                next.statusReason = nil
                next.unread = false
            }
        }
        let live = agentState(track.asPeerAgent)
        switch live {
        case .asking:
            next.status = .needsInput
            next.statusReason = .question
        case .working, .speaking:
            if next.status != .needsInput {
                next.status = .working
                next.statusReason = .working
            }
        case .idle:
            if next.status == .working {
                next.status = next.unread ? .ready : .idle
                next.statusReason = next.unread ? .unread : nil
            }
        }
        return next
    }

    func loadPeers(_ sessionID: String) async {
        guard !sessionID.isEmpty else { return }
        guard !loadingPeers.contains(sessionID) else { return }
        let generation = serverGeneration
        loadingPeers.insert(sessionID)
        defer { if generation == serverGeneration { loadingPeers.remove(sessionID) } }
        await waitForVisibleLoads()
        guard generation == serverGeneration, !Task.isCancelled else { return }
        if let list = try? await api.peers(sessionID), generation == serverGeneration {
            applyPeers(list, for: sessionID)
        }
    }

    func applyPeers(_ list: [PeerAgent], for sessionID: String) {
        let projected = optimistic.applyToPeers(list, now: Date().timeIntervalSince1970)
        var badgeChanged = false
        for p in projected {
            if let sid = p.session, p.unreadAt != nil || p.readAt != nil || p.manualUnread != nil {
                observeManualUnread(sid, p.manualUnread, seq: nil)
                if recordReadState(sid, unreadAt: p.unreadAt, readAt: p.readAt) { badgeChanged = true }
            }
        }
        if badgeChanged { syncBadge() }
        if peersBySession.peek(sessionID) != projected {
            peersBySession[sessionID] = projected
        }
        rememberLooks(for: projected, parentID: sessionID)
    }

    /// Prefetches the top 2-3 active/recent peers so opening one in the right pane is instant.
    func prefetchPeers(for sessionID: String, maxCount: Int = 3) async {
        guard !Cellular.now else { return }
        let list = peersBySession.peek(sessionID) ?? []
        guard !list.isEmpty else { return }
        let priority: (PeerAgent) -> Int = { p in
            switch self.agentState(p) {
            case .asking: 0
            case .working, .speaking: 1
            case .idle: 2
            }
        }
        let candidates = list
            .filter { p in
                guard let conv = p.session, !conv.isEmpty, conv != sessionID else { return false }
                return details.peek(conv) == nil && loading[conv] == nil
            }
            .sorted { a, b in
                let pa = priority(a), pb = priority(b)
                if pa != pb { return pa < pb }
                return a.effectiveTs > b.effectiveTs
            }
            .prefix(maxCount)
            .compactMap(\.session)

        for id in candidates {
            guard !Task.isCancelled else { return }
            await load(id, warm: true)
        }
    }


    // MARK: Artifacts

    func artifacts(for sessionID: String) -> [ArtifactSummary] {
        artifactsBySession[sessionID] ?? details[sessionID]?.artifacts ?? []
    }

    func loadArtifacts(_ sessionID: String) async {
        if let list = try? await api.artifacts(sessionID) {
            artifactsBySession[sessionID] = list
            details[sessionID]?.artifacts = list
        }
    }

    func fetchArtifact(_ sessionID: String, relPath: String) async throws -> ArtifactDetailResponse {
        let res = try await api.artifact(sessionID, relPath: relPath)
        upsertArtifactSummary(res.artifact, in: sessionID)
        return res
    }

    @discardableResult
    func sendArtifactFeedback(_ sessionID: String, relPath: String, action: String, text: String? = nil) async throws -> ArtifactFeedbackResponse {
        let res = try await api.artifactFeedback(sessionID, relPath: relPath, action: action, text: text)
        if let updated = res.artifact {
            upsertArtifactSummary(updated, in: sessionID)
        }
        if let item = res.item, !removedItems.contains("\(sessionID)/\(item.id)") {
            details[sessionID]?.apply(upsert: [item], remove: [])
        }
        return res
    }

    private func upsertArtifactSummary(_ updated: ArtifactSummary, in sessionID: String) {
        var list = artifacts(for: sessionID)
        if let idx = list.firstIndex(where: { $0.relPath == updated.relPath || $0.id == updated.id }) {
            list[idx] = updated
        } else {
            list.insert(updated, at: 0)
        }
        artifactsBySession[sessionID] = list
        details[sessionID]?.artifacts = list
    }

}
