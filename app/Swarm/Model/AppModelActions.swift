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
    // MARK: Actions

    func attempt(_ work: () async throws -> Void) async {
        let generation = serverGeneration
        do {
            try await work()
        } catch {
            guard generation == serverGeneration else { return }
            lastError = UserFacingError.describe(error)
        }
    }

    func localMessage(_ text: String, _ attachments: [Attachment], queued: Bool = false) -> (item: Item, images: [Attachment], draftKeys: [String]) {
        localSeq += 1
        let key = "local\(localSeq)"
        var localMedia: [MediaItem] = []
        var imageAttachments: [Attachment] = []
        var draftKeys: [String] = []
        for (idx, att) in attachments.enumerated() where att.isImage {
            let draftKey = "local-\(key)-\(idx)"
            ChatMediaCache.shared.saveDraft(att, key: draftKey)
            draftKeys.append(draftKey)
            let draftURL = "swarm://draft/\(draftKey)"
            let mediaKey = ChatMediaCache.key(of: att.data)
            ChatMediaCache.shared.storeKeyed(att.data, mime: att.mime, key: mediaKey)
            let size = PlatformImage(data: att.data).map { ($0.pixelSize.width, $0.pixelSize.height) }
            localMedia.append(MediaItem(id: "\(key)-\(idx)", name: att.name, mime: att.mime, url: draftURL, thumbUrl: draftURL,
                                        w: size.map { Int($0.0) }, h: size.map { Int($0.1) }, key: mediaKey))
            imageAttachments.append(att)
        }
        let mine = Item(id: key, ord: 3_000_000_000 + Double(localSeq), kind: "user", text: text,
                        ts: Date().timeIntervalSince1970, live: true, queued: queued ? true : nil,
                        attachments: attachments.isEmpty ? nil : attachments.map(\.name),
                        media: localMedia.isEmpty ? nil : localMedia, local: "sending")
        return (mine, imageAttachments, draftKeys)
    }

    private static func isRetryableSendError(_ error: Error) -> Bool {
        if error is CancellationError { return false }
        if case APIError.status(let code, _) = error {
            return SendRetry.isRetryable(statusCode: code, urlErrorCode: nil, isCancelled: false)
        }
        if let urlError = error as? URLError {
            return SendRetry.isRetryable(statusCode: nil, urlErrorCode: urlError.code, isCancelled: urlError.code == .cancelled)
        }
        return false
    }

    private func sleepForSendRetry(key: String, seconds: Double) async {
        let sleeper = Task<Void, Never> {
            try? await Task.sleep(for: .seconds(seconds))
        }
        sendSleepTasks[key] = sleeper
        await sleeper.value
        if sendSleepTasks[key] == sleeper {
            sendSleepTasks.removeValue(forKey: key)
        }
    }

    private func wakeSendRetries() {
        for (_, sleeper) in sendSleepTasks {
            sleeper.cancel()
        }
    }

    func handleConnectionRecovered() {
        NotificationCenter.default.post(name: .agentixDecisionChanged, object: nil)
        wakeSendRetries()
        flushRetryableUnsent()
    }

#if os(iOS)
    private func beginSendBackgroundTask(key: String) {
        endSendBackgroundTask(key: key)
        let taskID = UIApplication.shared.beginBackgroundTask(withName: "swarm-send-\(key)") { [weak self] in
            self?.endSendBackgroundTask(key: key)
        }
        if taskID != .invalid {
            activeSendBackgroundTasks[key] = taskID
        }
    }

    private func endSendBackgroundTask(key: String) {
        guard let taskID = activeSendBackgroundTasks.removeValue(forKey: key), taskID != .invalid else { return }
        UIApplication.shared.endBackgroundTask(taskID)
    }
#else
    private func beginSendBackgroundTask(key: String) {}
    private func endSendBackgroundTask(key: String) {}
#endif

    private func flushRetryableUnsent() {
        let ready = sendGuard.claimRetryableForReconnect(now: Date().timeIntervalSince1970)
        guard !ready.isEmpty else { return }
        for entry in ready {
            guard let payload = unsentPayloads.removeValue(forKey: entry.key) else { continue }
            let placeholderPresent = details.peek(payload.sessionID).map { d in
                d.items.contains { $0.id == entry.key }
            } ?? true
            guard placeholderPresent else {
                drafts.resolve(payload.clientMsgID)
                ChatMediaCache.shared.removeDrafts(payload.draftKeys)
                continue
            }
            ChatMediaCache.shared.removeDrafts(payload.draftKeys)
            details[payload.sessionID]?.apply(upsert: [], remove: [entry.key])
            let generation = serverGeneration
            Task { [weak self] in
                guard let self, generation == self.serverGeneration else { return }
                await self.send(
                    payload.sessionID,
                    text: payload.text,
                    attachments: payload.attachments,
                    invert: payload.invert,
                    clientMsgID: payload.clientMsgID,
                    startedAt: payload.started,
                    isAutoRetry: true
                )
            }
        }
    }

    func send(
        _ id: String,
        text: String,
        attachments: [Attachment],
        invert: Bool = false,
        clientMsgID: String? = nil,
        startedAt: Date? = nil,
        isAutoRetry: Bool = false
    ) async {
        NotificationManager.shared.recordInteraction()
        let now = Date().timeIntervalSince1970
        if let i = sessions.firstIndex(where: { $0.id == id }) {
            sessions[i].sortAt = max(sessions[i].effectiveSortAt, now)
        }
        markRead(id, force: true)
        let working = details[id]?.state.working ?? listed[id]?.working ?? false
        let hasQuestion = details[id]?.state.question != nil
        let defaultSteers = meta?.steering ?? true
        let steer = defaultSteers != invert
        let expectQueued = working && !hasQuestion && !steer
        let (mine, imageAttachments, draftKeys) = localMessage(text, attachments, queued: expectQueued)
        let seqNum = localSeq
        let key = mine.id
        let msgID = (clientMsgID?.isEmpty == false) ? clientMsgID! : UUID().uuidString.lowercased()
        guard sendGuard.begin(key) else { return }
        details[id]?.apply(upsert: [mine], remove: [])
        let started = startedAt ?? Date()
        if !expectQueued { awaitingReply[id] = started }
        let generation = serverGeneration
        let prevTask = sessionSendTail[id]
        let task = Task<Void, Never> { [weak self] in
            await prevTask?.value
            guard let self, generation == self.serverGeneration else { return }
            await self.performSend(
                id: id, key: key, seqNum: seqNum, mine: mine,
                text: text, attachments: attachments, invert: invert,
                clientMsgID: msgID, isAutoRetry: isAutoRetry,
                imageAttachments: imageAttachments, draftKeys: draftKeys,
                started: started
            )
        }
        sessionSendTail[id] = task
        await task.value
        if sessionSendTail[id] == task {
            sessionSendTail.removeValue(forKey: id)
        }
    }

    private func performSend(
        id: String,
        key: String,
        seqNum: Int,
        mine: Item,
        text: String,
        attachments: [Attachment],
        invert: Bool,
        clientMsgID: String,
        isAutoRetry: Bool,
        imageAttachments: [Attachment],
        draftKeys: [String],
        started: Date
    ) async {
        let generation = serverGeneration
        beginSendBackgroundTask(key: key)
        defer { endSendBackgroundTask(key: key) }
        var attempt = 0
        while generation == serverGeneration {
            let placeholderPresent = details.peek(id).map { d in d.items.contains { $0.id == key } } ?? true
            guard sendGuard.shouldContinueRetry(key, localPlaceholderPresent: placeholderPresent) else {
                sendGuard.succeed(key)
                drafts.resolve(clientMsgID)
                unsentPayloads.removeValue(forKey: key)
                ChatMediaCache.shared.removeDrafts(draftKeys)
                awaitingReply[id] = nil
                return
            }
            let elapsedBeforeSend = Date().timeIntervalSince(started)
            if (attempt > 0 || isAutoRetry) && !SendRetry.withinAutoRetryWindow(elapsedSeconds: elapsedBeforeSend) {
                let entry = SendQueueGuard.Entry(
                    key: key,
                    sessionID: id,
                    seq: seqNum,
                    retryable: false,
                    clientMsgID: clientMsgID,
                    startedAt: started.timeIntervalSince1970
                )
                if sendGuard.fail(entry) {
                    var failed = mine
                    failed.local = "failed"
                    details[id]?.apply(upsert: [failed], remove: [])
                    unsentPayloads[key] = PendingSend(
                        key: key, sessionID: id, seq: seqNum,
                        text: text, attachments: attachments, invert: invert,
                        draftKeys: draftKeys, clientMsgID: clientMsgID, started: started
                    )
                    lastError = UserFacingError.describe(URLError(.timedOut))
                } else {
                    drafts.resolve(clientMsgID)
                    ChatMediaCache.shared.removeDrafts(draftKeys)
                }
                awaitingReply[id] = nil
                Telemetry.log("send_error", session: id, ms: elapsedBeforeSend * 1000,
                              ["error": "auto-retry window expired before dispatch", "retries": attempt,
                               "retryable": false, "stale_age": true])
                return
            }
            do {
                let result = try await api.send(id, text: text, attachments: attachments, invert: invert, clientMsgID: clientMsgID)
                guard generation == serverGeneration else { return }
                let sent = result.item
                sendGuard.succeed(key)
                drafts.resolve(clientMsgID)
                unsentPayloads.removeValue(forKey: key)
                if let serverMedia = sent?.media {
                    for (m, att) in zip(serverMedia, imageAttachments) {
                        ChatMediaCache.shared.storeRemote(att.data, mime: att.mime, for: m.url)
                        if let thumb = m.thumbUrl {
                            ChatMediaCache.shared.storeRemote(att.data, mime: att.mime, for: thumb)
                        }
                    }
                }
                if let newID = result.recycledTo, !newID.isEmpty, newID != id {
                    Telemetry.log("send", session: newID, ms: Date().timeIntervalSince(started) * 1000,
                                  ["recycled": true, "invert": invert,
                                   "attachments": attachments.count, "retries": attempt])
                    await applyRecycledSession(
                        from: id,
                        to: newID,
                        agent: result.agent,
                        session: result.session,
                        started: started,
                        sentItem: sent,
                        localItem: mine,
                        draftKeys: draftKeys
                    )
                    return
                }
                if sent?.queued == true { awaitingReply[id] = nil }
                Telemetry.log("send", session: id, ms: Date().timeIntervalSince(started) * 1000,
                              ["queued": sent?.queued ?? false, "invert": invert,
                               "attachments": attachments.count, "retries": attempt])
                let known = details[id]?.items.contains { $0.id == sent?.id } ?? false
                let fresh = sent.flatMap { known || removedItems.contains("\(id)/\($0.id)") ? nil : $0 }
                details[id]?.apply(upsert: fresh.map { [$0] } ?? [], remove: [key])
                ChatMediaCache.shared.removeDrafts(draftKeys)
                return
            } catch {
                guard generation == serverGeneration else { return }
                let elapsed = Date().timeIntervalSince(started)
                let retryable = Self.isRetryableSendError(error)
                if retryable, let delay = SendRetry.delay(afterFailure: attempt, elapsedSeconds: elapsed) {
                    Telemetry.log("send_retry", session: id, ms: elapsed * 1000,
                                  ["attempt": attempt + 1, "delay_s": delay, "error": error.localizedDescription])
                    attempt += 1
                    await sleepForSendRetry(key: key, seconds: delay)
                    continue
                }
                let allowReconnectFlush = retryable && SendRetry.withinAutoRetryWindow(elapsedSeconds: elapsed)
                let entry = SendQueueGuard.Entry(
                    key: key,
                    sessionID: id,
                    seq: seqNum,
                    retryable: allowReconnectFlush,
                    clientMsgID: clientMsgID,
                    startedAt: started.timeIntervalSince1970
                )
                if sendGuard.fail(entry) {
                    var failed = mine
                    failed.local = "failed"
                    details[id]?.apply(upsert: [failed], remove: [])
                    unsentPayloads[key] = PendingSend(
                        key: key, sessionID: id, seq: seqNum,
                        text: text, attachments: attachments, invert: invert,
                        draftKeys: draftKeys, clientMsgID: clientMsgID, started: started
                    )
                    lastError = UserFacingError.describe(error)
                } else {
                    drafts.resolve(clientMsgID)
                    ChatMediaCache.shared.removeDrafts(draftKeys)
                }
                awaitingReply[id] = nil
                Telemetry.log("send_error", session: id, ms: elapsed * 1000,
                              ["error": error.localizedDescription, "retries": attempt,
                               "retryable": allowReconnectFlush, "stale_age": retryable && !allowReconnectFlush])
                return
            }
        }
    }

    func retry(_ key: String) async {
        guard sendGuard.claimForManualRetry(key) != nil,
              let payload = unsentPayloads.removeValue(forKey: key) else { return }
        ChatMediaCache.shared.removeDrafts(payload.draftKeys)
        details[payload.sessionID]?.apply(upsert: [], remove: [key])
        // Manual retry resets the wall-clock retry window while preserving the original client_msg_id
        // so the hub deduplicates cleanly if the earlier attempt actually committed.
        await send(
            payload.sessionID,
            text: payload.text,
            attachments: payload.attachments,
            invert: payload.invert,
            clientMsgID: payload.clientMsgID
        )
    }

    /// Only a local failure can be undone. Restoring the original retry key preserves
    /// deduplication, and a reconnect must never send a restored message automatically.
    func discardFailed(_ key: String, in session: String, feedback: ToastCenter, undo: UndoManager?) {
        guard let payload = unsentPayloads[key], payload.sessionID == session,
              sendGuard.unsent[key]?.sessionID == session,
              let item = details.peek(session)?.items.first(where: { $0.id == key && $0.local == "failed" }) else { return }
        let generation = serverGeneration
        discard(key)
        feedback.offerUndo("Message removed", name: "Remove Message", manager: undo) { [weak self, weak feedback] in
            guard let self, generation == self.serverGeneration,
                  !self.sendGuard.inFlight.contains(key), self.unsentPayloads[key] == nil else { return }
            guard var detail = self.details.peek(session), self.createdNew[session] == nil else {
                feedback?.show("Conversation changed. Couldn’t restore the message.")
                return
            }
            detail.apply(upsert: [item], remove: [])
            guard detail.items.contains(where: { $0.id == key }) else {
                feedback?.show("Message already delivered")
                return
            }
            let entry = SendQueueGuard.Entry(key: key, sessionID: session, seq: payload.seq, retryable: false,
                                             clientMsgID: payload.clientMsgID, startedAt: payload.started.timeIntervalSince1970)
            guard self.sendGuard.fail(entry) else { return }
            self.unsentPayloads[key] = payload
            for (id, image) in zip(payload.draftKeys, payload.attachments.filter(\.isImage)) {
                ChatMediaCache.shared.saveDraft(image, key: id)
            }
            self.drafts.retainSend(payload.clientMsgID, session: session, text: payload.text,
                                   hasAttachments: !payload.attachments.isEmpty)
            self.drafts.flush()
            self.details[session] = detail
        }
    }

    func discard(_ key: String) {
        sendGuard.discard(key)
        sendSleepTasks.removeValue(forKey: key)?.cancel()
        if let payload = unsentPayloads.removeValue(forKey: key) {
            drafts.resolve(payload.clientMsgID)
            ChatMediaCache.shared.removeDrafts(payload.draftKeys)
            details[payload.sessionID]?.apply(upsert: [], remove: [key])
            return
        }
        ChatMediaCache.shared.removeDrafts(withPrefix: "local-\(key)-")
        for (sid, detail) in details.all where detail.items.contains(where: { $0.id == key }) {
            details[sid]?.apply(upsert: [], remove: [key])
        }
    }

    /// Turn-level Stop: interrupts only the active turn (keeps subscriptions, scheduled wakes, pin & history).
    @discardableResult
    func cancel(_ id: String) async -> Bool {
        let generation = serverGeneration
        do {
            try await api.cancel(id)
            guard generation == serverGeneration else { return false }
            return true
        } catch {
            guard generation == serverGeneration else { return false }
            Telemetry.log("stop_failed", session: id, ["error": String(describing: error)])
            return false
        }
    }

    func unarchiveAgent(_ id: String) async throws {
        let generation = serverGeneration
        if let pending = archiveTasks[id] {
            let err = await pending.task.value
            guard generation == serverGeneration else { throw CancellationError() }
            if err != nil && !archivedSessions.contains(id) { return }
        }
        let wasArchived = archivedSessions.contains(id)
        let prevArchivedAt = localArchivedAt[id]
        let token = optimistic.begin(.unarchive(id: id))
        archivedSessions.remove(id)
        localArchivedAt.removeValue(forKey: id)
        do {
            try await api.unarchive(id)
            guard generation == serverGeneration else { throw CancellationError() }
            optimistic.commit(token, now: Date().timeIntervalSince1970)
            optimistic.unarchive(id)
            Mentions.invalidate()
            Task { [weak self] in
                guard let self else { return }
                await Mentions.refresh(self)
            }
            for sid in visibleSessionIDs { Task { await self.loadOverview(sid) } }
        } catch {
            guard generation == serverGeneration else { throw CancellationError() }
            optimistic.fail(token)
            if wasArchived { archivedSessions.insert(id) }
            if let prevArchivedAt { localArchivedAt[id] = prevArchivedAt }
            throw error
        }
    }

    /// Reverses a recent archive: waits for any in-flight archive call to settle first so server
    /// writes never reorder, then reopens and restores the previous pin placement (including promoted
    /// children that are still top-level).
    @discardableResult
    func undoArchive(_ snapshot: ArchiveUndoSnapshot) async throws -> Bool {
        let generation = serverGeneration
        let id = snapshot.id
        let runToken = UUID()
        let task = Task<Result<Bool, Error>, Never> { [weak self] in
            guard let self, generation == self.serverGeneration else { return .success(false) }
            do {
                return .success(try await self.performUndoArchive(snapshot))
            } catch {
                return .failure(error)
            }
        }
        let waiter = Task<Void, Never> { _ = await task.value }
        unarchiveTasks[id] = (runToken, waiter)
        let result = await task.value
        guard generation == serverGeneration else { return false }
        if unarchiveTasks[id]?.token == runToken {
            unarchiveTasks.removeValue(forKey: id)
        }
        return try result.get()
    }

    private func performUndoArchive(_ snapshot: ArchiveUndoSnapshot) async throws -> Bool {
        let generation = serverGeneration
        if let pending = archiveTasks[snapshot.id] {
            let err = await pending.task.value
            guard generation == serverGeneration else { return false }
            if err != nil && !archivedSessions.contains(snapshot.id) { return false }
        }
        var topKeys = Set<String>()
        var topIDs = Set<String>()
        for host in topLevelPins {
            topIDs.insert(host.id)
            topKeys.insert(host.id)
            topKeys.insert(hostKey(for: host.id))
        }
        let plan = ArchiveUndo.resolve(snapshot, topLevelPinKeys: topKeys, currentTopLevelIDs: topIDs)
        switch plan {
        case .unarchiveOnly:
            try await unarchiveAgent(snapshot.id)
            return true
        case .restorePin(let target, let order, let folded, let children):
            do {
                try await applySetPin(snapshot.id, to: target, order: order)
                guard generation == serverGeneration else { return false }
            } catch {
                guard generation == serverGeneration else { return false }
                let statusCode: Int?
                if case APIError.status(let code, _) = error {
                    statusCode = code
                } else {
                    statusCode = nil
                }
                guard target != "toplevel", ArchiveUndo.shouldFallbackToTopLevel(statusCode: statusCode) else {
                    throw error
                }
                try await applySetPin(snapshot.id, to: "toplevel", order: nil)
                guard generation == serverGeneration else { return false }
            }
            if !children.isEmpty {
                let restoredHostKey = hostKey(for: snapshot.id)
                for child in children {
                    // Re-verify live state before each child move so a child archived or moved
                    // while the host restore was in flight is never silently resurrected.
                    guard !archivedSessions.contains(snapshot.id), archiveTasks[snapshot.id] == nil else { break }
                    guard topLevelPins.contains(where: { $0.id == child.id }),
                          !archivedSessions.contains(child.id),
                          archiveTasks[child.id] == nil else { continue }
                    _ = await setPin(child.id, to: restoredHostKey, order: child.previousOrder)
                    guard generation == serverGeneration else { return false }
                }
            }
            if folded && target == "toplevel", !archivedSessions.contains(snapshot.id), archiveTasks[snapshot.id] == nil {
                await setFolded(snapshot.id, folded: true)
            }
            return true
        }
    }

    /// Older hubs also understand kill with unpin as the archive action.
    /// Applies optimistically so the sidebar responds immediately, guards against stale in-flight
    /// snapshots, and rolls back completely if the server rejects the stop/unpin.
    func archiveAgent(_ id: String) async -> String? {
        await startArchiveAgent(id).value
    }

    func startArchiveAgent(_ id: String) -> Task<String?, Never> {
        let generation = serverGeneration
        guard id != homeSessionID else {
            return Task { "Everything cannot be archived.".localized }
        }
        let runToken = UUID()
        let priorUnarchive = unarchiveTasks[id]?.task
        let task = Task<String?, Never> { [weak self] in
            await priorUnarchive?.value
            guard let self, generation == self.serverGeneration else { return nil }
            let error = await self.performArchiveAgent(id)
            if self.archiveTasks[id]?.token == runToken {
                self.archiveTasks.removeValue(forKey: id)
            }
            return error
        }
        archiveTasks[id] = (runToken, task)
        return task
    }

    private func performArchiveAgent(_ id: String) async -> String? {
        let generation = serverGeneration
        let prevSessions = sessions
        let prevDetailState = details.peek(id)?.state
        let prevReport = agentStates.reports[id]
        let promoted = promotedChildrenForHost(id)
        var prevChildDetails: [String: SessionState] = [:]
        for child in promoted {
            if let st = details.peek(child.id)?.state { prevChildDetails[child.id] = st }
        }
        var prevPeers: [String: [PeerAgent]] = [:]
        for (sid, list) in peersBySession.all where list.contains(where: { $0.session == id || $0.id == id }) {
            prevPeers[sid] = list
        }

        let token = optimistic.begin(.archive(id: id, promotedChildren: promoted))
        applyArchiveLocally(id, promoted: promoted)

        let started = Date()
        do {
            let res = try await api.kill(id, unpin: true)
            guard generation == serverGeneration else { return nil }
            guard res.ok == true else {
                throw APIError.status(500, "The agent did not confirm stopping.".localized)
            }
            if res.unpinned != true {
                try await api.organize(id, ["pin": "none"])
                guard generation == serverGeneration else { return nil }
            }
            optimistic.commit(token, now: Date().timeIntervalSince1970)
            archivedSessions.insert(id)
            localArchivedAt[id] = Date().timeIntervalSince1970 * 1000
            Mentions.invalidate()
            Task { [weak self] in
                guard let self else { return }
                await Mentions.refresh(self)
            }
            for sid in visibleSessionIDs { Task { await self.loadOverview(sid) } }
            Telemetry.log("archive", session: id, ms: Date().timeIntervalSince(started) * 1000)
            return nil
        } catch {
            guard generation == serverGeneration else { return nil }
            let message = UserFacingError.describe(error)
            optimistic.fail(token)
            let now = Date().timeIntervalSince1970
            rollbackList(fallback: prevSessions, now: now)
            restoreDetailState(id, previous: prevDetailState, now: now)
            for (cid, prev) in prevChildDetails {
                restoreDetailState(cid, previous: prev, now: now)
            }
            if !optimistic.isArchived(id, now: now), let prevReport {
                if agentStates.report(id, working: prevReport.working, pose: prevReport.pose, asking: prevReport.asking) {
                    agentStatesVersion += 1
                }
            }
            for (sid, list) in prevPeers {
                let projected = optimistic.applyToPeers(list, now: now)
                if peersBySession.peek(sid) != projected { peersBySession[sid] = projected }
            }
            lastError = message
            Telemetry.log("kill_failed", session: id, ms: Date().timeIntervalSince(started) * 1000,
                          ["error": String(describing: error)])
            Task { [weak self] in try? await self?.refreshList() }
            return message
        }
    }

    private func applyArchiveLocally(_ id: String, promoted: [PromotedChild]) {
        var next = sessions
        for child in promoted {
            if let idx = next.firstIndex(where: { $0.id == child.id }) {
                next[idx].pin = "toplevel"
                next[idx].pinOrder = child.order
                next[idx].pinFolded = false
            }
            if details.peek(child.id) != nil {
                details[child.id]?.state.pin = "toplevel"
                details[child.id]?.state.pinOrder = child.order
                details[child.id]?.state.pinFolded = false
            }
        }
        next.removeAll { $0.id == id }
        if details.peek(id) != nil {
            details[id]?.state.working = false
            details[id]?.state.waitingOnYou = false
            details[id]?.state.question = nil
            details[id]?.state.hasSubs = false
            details[id]?.state.nextWake = nil
            details[id]?.state.nextWakeTitle = nil
            details[id]?.state.pose = nil
            details[id]?.state.pin = "none"
            details[id]?.state.pinOrder = 0
            details[id]?.state.pinFolded = false
        }
        if agentStates.report(id, working: false, pose: nil, asking: false) {
            agentStatesVersion += 1
        }
        for (sid, list) in peersBySession.all where list.contains(where: { $0.session == id || $0.id == id }) {
            var copy = list
            for i in copy.indices where copy[i].session == id || copy[i].id == id {
                copy[i].state = "idle"
                copy[i].pose = nil
            }
            peersBySession[sid] = copy
        }
        sessions = next
        NotificationManager.shared.clearDelivered(sessionID: id)
        syncBadge(force: true)
    }

    func setModel(_ id: String, model: String) async {
        let generation = serverGeneration
        let prevSessions = sessions
        let prevDetailState = details.peek(id)?.state
        let token = optimistic.begin(.setModel(id: id, model: model))
        details[id]?.state.model = model
        if let i = sessions.firstIndex(where: { $0.id == id }) {
            sessions[i].model = model
        }
        do {
            try await api.setModel(id, model: model)
            guard generation == serverGeneration else { return }
            optimistic.commit(token, now: Date().timeIntervalSince1970)
        } catch {
            guard generation == serverGeneration else { return }
            optimistic.fail(token)
            let now = Date().timeIntervalSince1970
            rollbackList(fallback: prevSessions, now: now)
            restoreDetailState(id, previous: prevDetailState, now: now)
            reportActionError(title: "Model Switch Failed", error: error)
        }
    }

    func answer(_ questionID: String, payload: String, in id: String) async {
        let generation = serverGeneration
        NotificationManager.shared.recordInteraction()
        await attempt {
            try await api.answer(questionID, payload: Data(payload.utf8))
            guard generation == serverGeneration else { return }
            if details[id]?.state.question?.id == questionID { details[id]?.state.question = nil }
            markRead(id, force: true)
        }
    }

    // MARK: Pin Tree mutations (optimistic + anti-snapback + server sync)

    /// The menu and keyboard share this action. An unpinned agent's creator may not be
    /// cached here. Show the committed placement once, never a provisional top-level row.
    func togglePin(_ id: String, pinned: Bool) async {
        let generation = serverGeneration
        if pinned {
            await setPin(id, to: "none")
            return
        }
        do {
            if let pending = archiveTasks[id] { _ = await pending.task.value }
            guard generation == serverGeneration else { return }
            let placement = try await api.pinByCreator(id)
            guard generation == serverGeneration else { return }
            // Pinning an archived agent atomically reopens it on the Hub.
            if archivedSessions.remove(id) != nil {
                localArchivedAt.removeValue(forKey: id)
                optimistic.unarchive(id)
                Mentions.invalidate()
                Task { [weak self] in
                    guard let self else { return }
                    await Mentions.refresh(self)
                }
                for sid in visibleSessionIDs { Task { await self.loadOverview(sid) } }
            }
            // The pins event can arrive before the HTTP response.
            guard listed.peek(id) == nil else { return }
            if placement.pin != "toplevel" {
                // Another device may have just pinned the host. Fetch both rows together.
                guard let host = sessionID(forAgentName: placement.pin), listed.peek(host)?.isPinnedTopLevel == true else {
                    try await refreshList()
                    return
                }
            }
            let applied = applyPin(id, to: placement.pin, order: placement.pinOrder)
            optimistic.commitImmediate(
                .setPin(id: id, target: placement.pin, order: applied.order,
                        promotedChildren: applied.promoted, fallbackRow: applied.row),
                now: Date().timeIntervalSince1970
            )
        } catch {
            guard generation == serverGeneration else { return }
            try? await refreshList()
            guard generation == serverGeneration else { return }
            reportActionError(title: "Pin Failed", error: error)
        }
    }

    /// Sets an agent's pin target (`"none"`, `"toplevel"`, or `"<host_agent_name>"`).
    /// Enforces 1-level nesting and promotes a demoted/unpinned host's children to the end of `toplevel`.
    @discardableResult
    func setPin(_ id: String, to target: String, order: Double? = nil) async -> Bool {
        let generation = serverGeneration
        do {
            try await applySetPin(id, to: target, order: order)
            guard generation == serverGeneration else { return false }
            return true
        } catch {
            guard generation == serverGeneration else { return false }
            reportActionError(title: target == "none" ? "Unpin Failed" : "Pin Failed", error: error)
            return false
        }
    }

    private func applySetPin(_ id: String, to target: String, order: Double? = nil) async throws {
        let generation = serverGeneration
        if let pending = archiveTasks[id] { _ = await pending.task.value }
        guard generation == serverGeneration else { throw CancellationError() }
        let prevSessions = sessions
        let prevDetailState = details.peek(id)?.state
        let wasArchived = archivedSessions.contains(id)
        let prevArchivedAt = localArchivedAt[id]
        let promoted = target == "toplevel" ? [] : promotedChildrenForHost(id)
        var prevChildDetails: [String: SessionState] = [:]
        for child in promoted {
            if let st = details.peek(child.id)?.state { prevChildDetails[child.id] = st }
        }

        let applied = applyPin(id, to: target, order: order, promoted: promoted)
        let token = optimistic.begin(.setPin(
            id: id, target: target, order: applied.order,
            promotedChildren: applied.promoted, fallbackRow: applied.row
        ))
        if target != "none" && wasArchived {
            archivedSessions.remove(id)
            localArchivedAt.removeValue(forKey: id)
        }
        do {
            var change: [String: Any] = ["pin": target]
            if let order { change["pin_order"] = order }
            try await api.organize(id, change)
            guard generation == serverGeneration else { throw CancellationError() }
            optimistic.commit(token, now: Date().timeIntervalSince1970)
            if target != "none" && wasArchived {
                optimistic.unarchive(id)
                Mentions.invalidate()
                Task { [weak self] in
                    guard let self else { return }
                    await Mentions.refresh(self)
                }
                for sid in visibleSessionIDs { Task { await self.loadOverview(sid) } }
            }
        } catch {
            guard generation == serverGeneration else { throw CancellationError() }
            optimistic.fail(token)
            if target != "none" && wasArchived {
                archivedSessions.insert(id)
                if let prevArchivedAt { localArchivedAt[id] = prevArchivedAt }
            }
            let now = Date().timeIntervalSince1970
            rollbackList(fallback: prevSessions, now: now)
            restoreDetailState(id, previous: prevDetailState, now: now)
            for (cid, prev) in prevChildDetails {
                restoreDetailState(cid, previous: prev, now: now)
            }
            try? await refreshList()
            throw error
        }
    }

    private func promotedChildrenForHost(_ id: String) -> [PromotedChild] {
        guard isPinnedTopLevel(id) else { return [] }
        let kids = childrenByHostID[id] ?? []
        guard !kids.isEmpty else { return [] }
        var tailOrder = sessions.filter(\.isPinnedTopLevel).map { $0.pinOrder ?? 0 }.max() ?? 0
        return kids.map { kid in
            tailOrder += 1000
            return PromotedChild(id: kid.id, order: tailOrder)
        }
    }

    @discardableResult
    private func applyPin(
        _ id: String,
        to target: String,
        order: Double?,
        promoted: [PromotedChild]? = nil
    ) -> (order: Double, promoted: [PromotedChild], row: SessionSummary?) {
        var next = sessions
        let promotedChildren = promoted ?? (target == "toplevel" ? [] : promotedChildrenForHost(id))

        // Promote children if a toplevel host is unpinned or demoted under another host.
        for child in promotedChildren {
            if let idx = next.firstIndex(where: { $0.id == child.id }) {
                next[idx].pin = "toplevel"
                next[idx].pinOrder = child.order
                next[idx].pinFolded = false
            }
            if details.peek(child.id) != nil {
                details[child.id]?.state.pin = "toplevel"
                details[child.id]?.state.pinOrder = child.order
                details[child.id]?.state.pinFolded = false
            }
        }

        var committedOrder: Double = 0
        var fallbackRow: SessionSummary?
        if target == "none" {
            next.removeAll { $0.id == id }
            if details.peek(id) != nil {
                details[id]?.state.pin = "none"
                details[id]?.state.pinOrder = 0
                details[id]?.state.pinFolded = false
            }
            NotificationManager.shared.clearDelivered(sessionID: id)
        } else {
            let siblingMax: Double
            if target == "toplevel" {
                siblingMax = next.filter { $0.isPinnedTopLevel && $0.id != id }.map { $0.pinOrder ?? 0 }.max() ?? 0
            } else {
                siblingMax = next.filter { $0.pinHostName == target && $0.id != id }.map { $0.pinOrder ?? 0 }.max() ?? 0
            }
            let newOrder = order ?? (siblingMax + 1000)
            committedOrder = newOrder
            if let idx = next.firstIndex(where: { $0.id == id }) {
                next[idx].pin = target
                next[idx].pinOrder = newOrder
                if target != "toplevel" { next[idx].pinFolded = false }
                fallbackRow = next[idx]
            } else if var row = summary(id) {
                row.pin = target
                row.pinOrder = newOrder
                row.pinFolded = false
                next.append(row)
                fallbackRow = row
            } else {
                let p = peer(for: id)
                let row = SessionSummary(
                    id: id,
                    title: p?.label ?? boardLabels.values.first(where: { $0.session == id })?.label ?? "Agent",
                    cwd: nil,
                    source: nil,
                    working: agentState(id)?.isBusy ?? false,
                    pose: agentState(id)?.wire.pose,
                    waitingOnYou: agentState(id) == .asking,
                    pin: target,
                    pinOrder: newOrder,
                    pinFolded: false,
                    updated: Date().timeIntervalSince1970,
                    preview: "",
                    shape: p?.shape,
                    color: p?.color
                )
                next.append(row)
                fallbackRow = row
            }
            if details.peek(id) != nil {
                details[id]?.state.pin = target
                details[id]?.state.pinOrder = newOrder
                if target != "toplevel" { details[id]?.state.pinFolded = false }
            }
        }

        sessions = next
        syncBadge(force: true)
        return (committedOrder, promotedChildren, fallbackRow)
    }

    func setFolded(_ hostID: String, folded: Bool) async {
        let generation = serverGeneration
        let prevSessions = sessions
        let prevDetailState = details.peek(hostID)?.state
        let token = optimistic.begin(.setFolded(hostID: hostID, folded: folded))
        if let idx = sessions.firstIndex(where: { $0.id == hostID }) {
            sessions[idx].pinFolded = folded
        }
        if details.peek(hostID) != nil {
            details[hostID]?.state.pinFolded = folded
        }
        syncBadge(force: true)
        do {
            try await api.organize(hostID, ["pin_folded": folded])
            guard generation == serverGeneration else { return }
            optimistic.commit(token, now: Date().timeIntervalSince1970)
        } catch {
            guard generation == serverGeneration else { return }
            optimistic.fail(token)
            let now = Date().timeIntervalSince1970
            rollbackList(fallback: prevSessions, now: now)
            restoreDetailState(hostID, previous: prevDetailState, now: now)
            try? await refreshList()
            guard generation == serverGeneration else { return }
            reportActionError(title: "Fold Failed", error: error)
        }
    }

    func toggleFold(_ hostID: String) async {
        await setFolded(hostID, folded: !isFolded(hostID))
    }

    /// Preserve the server's cascade when demoting a host. Send the new pin and its
    /// exact position together so other devices never see a temporary append.
    @discardableResult
    func movePin(_ drop: SidebarFolds.Drop, in tree: SidebarFolds.Tree) async -> Bool {
        let generation = serverGeneration
        func stillCurrent() -> Bool {
            generation == serverGeneration && tree.top == topLevelPins.map(\.id) && tree.children == childrenByHostID.mapValues { $0.map(\.id) }
        }
        guard stillCurrent(), let index = drop.order.firstIndex(of: drop.source) else { return false }
        let host = drop.hostID.map { hostKey(for: $0) } ?? "toplevel"
        if hostSessionID(of: drop.source) == drop.hostID {
            guard await reorderPins(host: host, order: drop.order) else { return false }
        } else {
            let siblings = drop.hostID.map { pinnedChildren(of: $0) } ?? topLevelPins
            let positions = siblings.map { $0.pinOrder ?? 0 }
            var position = SidebarFolds.position(in: positions, at: index)
            if position == nil {
                // Normalize tied or exhausted ranks before moving, while every ID is
                // still a sibling in the server's tree.
                guard await reorderPins(host: host, order: siblings.map(\.id)), stillCurrent() else { return false }
                position = Double(index) * 1000 + 500
            }
            guard await setPin(drop.source, to: host, order: position) else { return false }
        }
        if generation == serverGeneration, let id = drop.hostID, isFolded(id) {
            await setFolded(id, folded: false)
        }
        return generation == serverGeneration
    }

    /// Reorders siblings within one pin level (`host == "toplevel"` or `"<host_agent_name>"`).
    private func reorderPins(host: String, order: [String]) async -> Bool {
        let generation = serverGeneration
        guard !order.isEmpty else { return false }
        let prevSessions = sessions
        var prevDetails: [String: SessionState] = [:]
        for sid in order {
            if let st = details.peek(sid)?.state { prevDetails[sid] = st }
        }
        let token = optimistic.begin(.reorder(order: order))
        var next = sessions
        for (i, sid) in order.enumerated() {
            let newOrder = Double((i + 1) * 1000)
            if let idx = next.firstIndex(where: { $0.id == sid }) {
                next[idx].pinOrder = newOrder
            }
            if details.peek(sid) != nil {
                details[sid]?.state.pinOrder = newOrder
            }
        }
        sessions = next
        do {
            try await api.reorderPins(host: host, order: order)
            guard generation == serverGeneration else { return false }
            optimistic.commit(token, now: Date().timeIntervalSince1970)
            return true
        } catch {
            guard generation == serverGeneration else { return false }
            optimistic.fail(token)
            let now = Date().timeIntervalSince1970
            rollbackList(fallback: prevSessions, now: now)
            for (sid, prev) in prevDetails {
                restoreDetailState(sid, previous: prev, now: now)
            }
            try? await refreshList()
            guard generation == serverGeneration else { return false }
            reportActionError(title: "Reorder Failed", error: error)
            return false
        }
    }

    func rollbackList(fallback: [SessionSummary], now: Double) {
        let baseline = loadedOnce ? serverSessions : fallback
        let restored = optimistic.projectList(baseline, now: now).map(applyingOptimisticRead)
        if sessions != restored { sessions = restored }
        syncBadge(force: true)
    }

    func restoreDetailState(_ id: String, previous: SessionState?, now: Double) {
        guard let previous, details.peek(id) != nil else { return }
        var restored = optimistic.applyToSSEState(previous, now: now)
        restored.readAt = applyingOptimisticRead(restored.summary).readAt
        details[id]?.state = restored
    }

    func reportActionError(title: String, error: Error) {
        let msg = UserFacingError.describe(error)
        lastError = msg
        actionError = ActionError(title: title, message: msg)
    }

}
