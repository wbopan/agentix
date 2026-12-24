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

extension AppModel {
    // MARK: Connection

    func start() {
        Telemetry.shared.api = { [weak self] in self?.api ?? API(base: API.defaultBase, token: API.defaultToken) }
        VoiceDrafts.shared.api = { [weak self] in self?.api ?? API(base: API.defaultBase, token: API.defaultToken) }
        API.onRestSessionRotated = { [weak self] _, newGeneration in
            self?.handleRestSessionRotated(to: newGeneration)
        }
        guard loop == nil else { return }
        updateConnectionTrouble()
        CrashReport.sendPending(api)
        loop = Task { [weak self] in await self?.run() }
    }

    func pauseForBackground() {
        loop?.cancel()
        loop = nil
    }

    func restart(fresh: Bool = false) {
        loop?.cancel()
        loop = nil
        API.resetRestSession(reason: "stream_restart", notify: false)
        if fresh {
            boot = ""
            watermarks.reset()
            agentStates.restartStream()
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
        while !Task.isCancelled {
            do {
                if needBootstrap {
                    if loadedOnce && lastError == nil { reconnecting = true }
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
                        guard let self else { return }
                        if held.loaded {
                            Telemetry.log("resume", ms: Date().timeIntervalSince(started) * 1000,
                                          ["list_ms": (listMs * 10).rounded() / 10, "resumed": resumed, "chats": onScreen.count])
                        }
                        await self.refreshAfterReconnect(everything: !resumed, shown: onScreen, replayFrom: replayFrom)
                        await self.warmDetails()
                    }
                    needBootstrap = false
                }
                connected = true
                reconnecting = false
                lastError = nil
                delay = 1
                handleConnectionRecovered()
                let streamStart = Date()
                var receivedAny = false
                for try await batch in api.events(since: seq, boot: boot) {
                    if Task.isCancelled { return }
                    receivedAny = true
                    applyBatch(batch)
                }
                if Date().timeIntervalSince(streamStart) >= 5 || receivedAny {
                    continue
                }
                needBootstrap = true
                connected = false
                reconnecting = loadedOnce && delay == 1
            } catch is CancellationError {
                return
            } catch {
                if Task.isCancelled { return }
                let firstDrop = connected || (loadedOnce && lastError == nil)
                needBootstrap = true
                connected = false
                reconnecting = firstDrop
                lastError = error.localizedDescription
                Telemetry.log("disconnect", ["error": error.localizedDescription, "retry_in": delay])
            }
            try? await Task.sleep(for: .seconds(delay))
            delay = min(delay * 2, 15)
        }
    }

    func isRefreshing(_ id: String) -> Bool {
        details[id] != nil && (stale.contains(id) || loading[id] != nil)
    }

    /// Loads pinned chats in the background in sidebar order so opening one is instant.
    func warmDetails() async {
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
        if let m = try? await api.meta() {
            meta = m
            API.mainMachine = m.machine
        }
    }

    /// The rest of a reconnect, off the stream's path: the chats fetched with the list (`shown`) only again when
    /// their snapshot is older than where the stream starts, the other visible chats and their peers, and the
    /// recently opened ones.
    private func refreshAfterReconnect(everything: Bool, shown: Set<String>, replayFrom: Int) async {
        if everything {
            stale.formUnion(details.keys.filter { !shown.contains($0) })
        }
        let recent = detailAccessOrder.reversed().filter { !visibleSessionIDs.contains($0) }.prefix(6)
        Task {
            for id in recent where stale.contains(id) && loading[id] == nil {
                await load(id, force: true)
            }
        }
        await withTaskGroup(of: Void.self) { group in
            for id in visibleSessionIDs where details[id] != nil || failed[id] != nil || loading[id] != nil {
                let fresh = shown.contains(id) && details[id] != nil && !watermarks.detailBehind(id, streamFrom: replayFrom)
                if !fresh { group.addTask { await self.load(id, force: true) } }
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
        let recent = detailAccessOrder.reversed().filter { !visibleSessionIDs.contains($0) }.prefix(6)
        Task {
            for id in recent where stale.contains(id) && loading[id] == nil {
                await load(id, force: true)
            }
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
        let list = try await api.sessions()
        Perf.begin("refreshList")
        defer { Perf.end("refreshList") }

        // A list event can beat the send response. Bind the composer before publishing a new home ID.
        if let oldID = homeSessionID, homeAgent == list.homeAgent,
           let newID = list.homeSessionID, newID != oldID {
            if createdNew[newID] != nil { return } // A late list still points at a replaced session.
            recordReplacement(from: oldID, to: newID)
        }
        homeAgent = list.homeAgent
        if var ids = list.agents {
            let now = Date().timeIntervalSince1970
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

        let now = Date().timeIntervalSince1970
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
        }
        for s in list.sessions { report(s, seq: list.seq) }

        if fromHub && !boot.isEmpty {
            // keep boot and seq
        } else if boot != list.boot {
            boot = list.boot
            seq = list.seq
            watermarks.recordList(seq: list.seq)
        } else {
            seq = max(seq, list.seq)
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
                    markRead(id)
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

    /// Supersedes any visible detail load still running on a retired (wedged) REST `URLSession`
    /// so it retries immediately on the fresh connection instead of waiting out its old timeout.
    func handleRestSessionRotated(to newGeneration: Int) {
        let stuck = visibleSessionIDs.filter { id in
            guard loading[id] != nil else { return false }
            return (loadRestGeneration[id] ?? 0) < newGeneration
        }
        guard !stuck.isEmpty else { return }
        for id in stuck {
            Task { [weak self] in
                guard let self, self.loading[id] != nil, (self.loadRestGeneration[id] ?? 0) < newGeneration else { return }
                await self.load(id, force: true)
            }
        }
    }

    /// Recovers visible panes/chats that failed or stalled on a silent socket while the app was inactive.
    func handleAppDidBecomeActive() {
        guard loadedOnce else { return }
        let now = Date().timeIntervalSince1970
        var stalledSince: TimeInterval?
        var failedToReload: [String] = []
        var loadingToReload: [String] = []
        for id in visibleSessionIDs where details.peek(id) == nil {
            if loading[id] != nil {
                let loadGen = loadRestGeneration[id] ?? 0
                let started = loadStartedAt[id] ?? 0
                if loadGen < API.currentRestSessionGeneration {
                    loadingToReload.append(id)
                } else if started > 0, now - started >= DetailLoadPolicy.appActiveStaleThreshold {
                    loadingToReload.append(id)
                    stalledSince = stalledSince.map { min($0, started) } ?? started
                }
            } else if failed[id] != nil {
                failedToReload.append(id)
            }
        }
        var rotated = false
        if let since = stalledSince {
            rotated = API.rotateRestSessionIfStalled(
                since: since,
                staleAfter: DetailLoadPolicy.appActiveStaleThreshold,
                reason: "app_active_stalled"
            )
        }
        // When rotation occurred, `onRestSessionRotated` has already scheduled superseding reloads
        // for every visible `loading[id]` on the retired generation; avoid double-forcing them.
        let targets = rotated ? failedToReload : (failedToReload + loadingToReload)
        for id in targets {
            Task { [weak self] in
                await self?.load(id, force: true)
            }
        }
    }

    func load(_ id: String, force: Bool = false, warm: Bool = false) async {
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
           (loadRestGeneration[id] ?? 0) >= API.currentRestSessionGeneration {
            // Returning before a hidden request finishes can join a pre-reset mirror read or a
            // warm prefetch that fails without retrying. Only its first foreground waiter retries.
            let joined = loadGeneration[id]
            let wasWarm = loadIsWarm.contains(id)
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
        loadStartedAt[id] = Date().timeIntervalSince1970
        loadRestGeneration[id] = API.currentRestSessionGeneration
        if warm {
            loadIsWarm.insert(id)
        } else {
            loadIsWarm.remove(id)
            failed[id] = nil
        }
        pendingSSEDuringLoad[id] = []
        pendingStateDuringLoad[id] = nil
        pendingProgressDuringLoad[id] = nil
        let cached = details[id] != nil
        // The newest 80 only: a cached transcript keeps its older part when the two overlap (see the prepend below),
        // and the whole loaded depth (up to 400) made a reconnect's fetch several times slower.
        let fetchLimit = 80
        let task = Task {
            defer {
                if loadGeneration[id] == gen {
                    loading[id] = nil
                    loadStartedAt[id] = nil
                    loadRestGeneration[id] = nil
                    loadIsWarm.remove(id)
                    pendingSSEDuringLoad[id] = nil
                    pendingStateDuringLoad[id] = nil
                    pendingProgressDuringLoad[id] = nil
                }
            }
            let started = Date()
            var attempt = 0
            while let attemptTimeout = DetailLoadPolicy.timeout(attempt: attempt, warm: warm) {
                guard !Task.isCancelled, loadGeneration[id] == gen else { return }
                let fetchVersion = optimistic.version
                loadRestGeneration[id] = API.currentRestSessionGeneration
                do {
                    let r = try await api.detail(id, limit: fetchLimit, before: nil, timeout: attemptTimeout, critical: !warm)
                    guard loadGeneration[id] == gen else { return }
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
                    failed[id] = nil
                    return
                } catch {
                    if isCancellation(error) || loadGeneration[id] != gen { return }
                    let check = Self.isRetryableDetailError(error)
                    if check.retryable, DetailLoadPolicy.timeout(attempt: attempt + 1, warm: warm) != nil {
                        // Claim the freshly rotated REST generation immediately so handleRestSessionRotated
                        // does not double-fetch while this task performs its own retry.
                        loadRestGeneration[id] = API.currentRestSessionGeneration
                        let wait = DetailLoadPolicy.retryDelay(urlErrorCode: check.urlCode)
                        if wait > 0 {
                            try? await Task.sleep(for: .seconds(wait))
                        }
                        guard !Task.isCancelled, loadGeneration[id] == gen else { return }
                        attempt += 1
                        continue
                    }
                    NSLog("SWARM load %@ failed: %@", id, "\(error)")
                    Telemetry.log("load_error", session: id, ms: Date().timeIntervalSince(started) * 1000,
                                  ["error": error.localizedDescription, "attempt": attempt + 1, "warm": warm])
                    let visible = visibleSessionIDs.contains(id)
                    if details[id] == nil, !warm || visible {
                        failed[id] = error.localizedDescription
                    }
                    if !warm || visible {
                        lastError = error.localizedDescription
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
        guard !loadingOlder.contains(id) else { return }
        let gen = loadGeneration[id] ?? 0
        loadingOlder.insert(id)
        defer { loadingOlder.remove(id) }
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

    func loadPeers(_ sessionID: String) async {
        guard !sessionID.isEmpty else { return }
        guard !loadingPeers.contains(sessionID) else { return }
        loadingPeers.insert(sessionID)
        defer { loadingPeers.remove(sessionID) }
        if let list = try? await api.peers(sessionID) {
            applyPeers(list, for: sessionID)
        }
    }

    func applyPeers(_ list: [PeerAgent], for sessionID: String) {
        let projected = optimistic.applyToPeers(list, now: Date().timeIntervalSince1970)
        if peersBySession.peek(sessionID) != projected {
            peersBySession[sessionID] = projected
        }
        rememberLooks(for: projected, parentID: sessionID)
    }

    /// Prefetches the top 2-3 active/recent peers so opening one in the right pane is instant.
    func prefetchPeers(for sessionID: String, maxCount: Int = 3) async {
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
