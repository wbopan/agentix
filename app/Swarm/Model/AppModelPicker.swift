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
    // MARK: Model picker (ModelPicker.swift)

    var pickerCatalog: PickerCatalog { PickerCatalog(meta: meta, usage: pickerUsage) }

    /// The hub caches usage for a minute; the picker asks at most that often.
    func refreshPickerUsage(force: Bool = false) async {
        if !force, let at = pickerUsageAt, Date().timeIntervalSince(at) < 60 { return }
        pickerUsageAt = Date()
        if let usage = try? await api.usage(), usage != pickerUsage { pickerUsage = usage }
    }

    func chatSelection(_ id: String) -> PickerSelection? {
        let state = details[id]?.state
        let source = state?.source ?? summary(id)?.source
        let kind = EngineKind.of(source: source)
        let slot = state?.account ?? summary(id)?.account ?? pickerCatalog.accounts(kind).first?.id
        guard let m = state?.model ?? summary(id)?.model else { return nil }
        return PickerSelection(kind: kind, slot: slot, model: m)
    }

    func chip(_ sel: PickerSelection?, models: [ModelInfo]) -> ModelChip? {
        guard let sel else { return nil }
        return pickerCatalog.chip(sel, models: models)
    }

    /// Another account of the conversation's engine (kept in place), or another engine: the agent then moves to a
    /// new conversation that picks up from its record, and the app follows it there.
    func switchEngine(_ id: String, slot: String, model m: String) async {
        let agent = boardIDs[id]
        await attempt {
            let moved = try await api.setEngine(id, engine: slot, model: m)
            if moved, let agent {
                followHandoff(from: id, agent: agent)
            } else {
                details[id]?.state.account = slot
                details[id]?.state.model = m
                if let acctModels = pickerCatalog.account(slot)?.models, !acctModels.isEmpty {
                    details[id]?.state.models = acctModels
                }
                if id == homeSessionID, id.hasPrefix("home-") {
                    let kind = EngineKind.of(slot: slot)
                    let source = kind == .agy ? "cli" : kind.rawValue
                    details[id]?.state.source = source
                    if let i = sessions.firstIndex(where: { $0.id == id }) { sessions[i].source = source }
                }
                if let i = sessions.firstIndex(where: { $0.id == id }) {
                    sessions[i].model = m
                    sessions[i].account = slot
                }
            }
        }
    }

    /// Applies a completed session recycle (`oldID` -> `newID`) across sidebar, board mappings, drafts,
    /// and active chat/pane navigation via `createdNew`. Keeps `oldID` (including any optimistic local
    /// send) continuously visible while `load(newID)` fetches the stitched transcript, then promotes
    /// in place atomically without swallowing the user's message or flashing a reload.
    func applyRecycledSession(
        from oldID: String,
        to newID: String,
        agent: String?,
        session: SessionSummary?,
        started: Date? = nil,
        sentItem: Item? = nil,
        localItem: Item? = nil,
        draftKeys: [String] = []
    ) async {
        let now = Date().timeIntervalSince1970
        awaitingReply[oldID] = nil
        let agentName = agent ?? boardIDs[oldID] ?? boardRetired[oldID]
        let oldSummary = sessions.first(where: { $0.id == oldID })
        if let agentName, !agentName.isEmpty {
            if oldID != "home-" + agentName { boardRetired[oldID] = agentName }
            recentCreatedBoardIDs[newID] = (agent: agentName, at: now)
        }
        if peersBySession.peek(newID) == nil, let oldPeers = peersBySession.peek(oldID) {
            peersBySession[newID] = oldPeers
        }
        if let started { awaitingReply[newID] = started }
        let generation = serverGeneration
        await load(newID, force: true)
        guard generation == serverGeneration else { return }
        if details.peek(newID) != nil {
            details[newID]?.carryRecycledSend(serverItem: sentItem, localItem: localItem)
        } else if let oldDetail = details.peek(oldID) {
            details[newID] = SessionDetail.recycledFallback(
                from: oldDetail,
                oldID: oldID,
                newID: newID,
                summary: session,
                serverItem: sentItem,
                localItem: localItem,
                now: Date().timeIntervalSince1970
            )
            stale.insert(newID)
        }
        if let agentName, !agentName.isEmpty {
            boardIDs.removeValue(forKey: oldID)
            boardIDs[newID] = agentName
        }
        recordReplacement(from: oldID, to: newID)
        if var nextSummary = session {
            nextSummary.isHome = nextSummary.isHome ?? oldSummary?.isHome
            let commitNow = Date().timeIntervalSince1970
            nextSummary.sortAt = max(nextSummary.effectiveSortAt, commitNow)
            nextSummary.readAt = max(nextSummary.readAt ?? 0, commitNow)
            if nextSummary.pin == nil { nextSummary.pin = oldSummary?.pin }
            if nextSummary.pinOrder == nil { nextSummary.pinOrder = oldSummary?.pinOrder }
            if nextSummary.pinFolded == nil { nextSummary.pinFolded = oldSummary?.pinFolded }
            if nextSummary.color == nil { nextSummary.color = oldSummary?.color }
            if nextSummary.shape == nil { nextSummary.shape = oldSummary?.shape }
            if nextSummary.title.isEmpty, let oldTitle = oldSummary?.title, !oldTitle.isEmpty {
                nextSummary.title = oldTitle
            }
            sessions.removeAll { $0.id == newID }
            if let idx = sessions.firstIndex(where: { $0.id == oldID }) {
                sessions[idx] = nextSummary
            } else if nextSummary.isPinned {
                sessions.append(nextSummary)
            }
        }
        if localItem != nil || !draftKeys.isEmpty {
            let localKey = localItem?.id
            Task { [weak self] in
                try? await Task.sleep(for: .seconds(2))
                guard self?.serverGeneration == generation else { return }
                if let localKey {
                    self?.details[oldID]?.apply(upsert: [], remove: [localKey])
                }
                if !draftKeys.isEmpty {
                    ChatMediaCache.shared.removeDrafts(draftKeys)
                }
            }
        }
        Task { [weak self] in try? await self?.refreshList() }
    }

    /// Both the session list and the send response can be first to announce a replacement.
    func recordReplacement(from oldID: String, to newID: String) {
        if let carryDraft = drafts.removeValue(forKey: oldID), !carryDraft.isEmpty,
           (drafts[newID] ?? "").isEmpty {
            drafts[newID] = carryDraft
        }
        ChatMediaCache.shared.migrateDraftAnnotations(from: oldID, to: newID)
        createdNew[oldID] = newID
    }

    /// Manually recycles an idle agent's context into a fresh lean session and switches open views to it.
    func recycle(_ id: String) async {
        guard !recyclingSessions.contains(id) else { return }
        recyclingSessions.insert(id)
        defer { recyclingSessions.remove(id) }
        let started = Date()
        let clientMsgID = UUID().uuidString.lowercased()
        do {
            let result = try await api.recycle(id, clientMsgID: clientMsgID)
            if let newID = result.recycledTo, !newID.isEmpty, newID != id {
                Telemetry.log("recycle", session: newID, ms: Date().timeIntervalSince(started) * 1000, ["manual": true])
                await applyRecycledSession(from: id, to: newID, agent: result.agent, session: result.session, started: started)
            }
        } catch {
            Telemetry.log("recycle_error", session: id, ms: Date().timeIntervalSince(started) * 1000,
                          ["error": error.localizedDescription])
            reportActionError(title: "Cannot recycle context", error: error)
        }
    }

    /// The agent's new conversation exists once its runner started it (a few seconds): open it in place of the old.
    private func followHandoff(from id: String, agent: String) {
        Task { [weak self] in
            for _ in 0..<40 {
                try? await Task.sleep(for: .seconds(1.5))
                guard let self else { return }
                try? await self.refreshList()
                if let next = self.boardIDs.first(where: { $0.value == agent && $0.key != id })?.key {
                    self.createdNew[id] = next
                    return
                }
            }
        }
    }
}

enum Cellular {
    private static let monitor: NWPathMonitor = {
        let m = NWPathMonitor()
        m.start(queue: DispatchQueue(label: "cellular"))
        return m
    }()
    static var now: Bool {
        let path = monitor.currentPath
        return path.status != .satisfied || path.isExpensive || path.isConstrained || path.usesInterfaceType(.cellular)
    }
}
