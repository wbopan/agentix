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

extension Notification.Name {
    static let agentixDecisionChanged = Notification.Name("agentixDecisionChanged")
}

extension AppModel {
    // MARK: SSE Events

    func applyBatch(_ events: [ServerEvent], replaying: Bool = false, requestedSince: Int? = nil) -> Bool {
        var needsListRefresh = false
        var badgeDirty = false
        var badgeForce = false
        let changed = events.applyInOrder { event in
            NotificationManager.shared.consumeFeedEvent(event, model: self)
        } update: { e in
            Perf.time("event." + (e.type ?? "")) {
                applyEvent(
                    e, replaying: replaying, requestedSince: requestedSince,
                    needsListRefresh: &needsListRefresh,
                    badgeDirty: &badgeDirty,
                    badgeForce: &badgeForce
                )
            }
        }
        if badgeDirty { syncBadge(force: badgeForce) }
        // Advancing the cursor consumes the event even if the stream ends before
        // caught-up. Queue the refresh now. The replay gate defers the actual GET.
        if needsListRefresh { syncSidebar() }
        return changed
    }

    private func reloadAfterReset() {
        resetReload?.cancel()
        resetReload = Task { [weak self] in
            try? await Task.sleep(for: .seconds(2 + Double.random(in: 0...2)))
            guard !Task.isCancelled, let self else { return }
            Task {
                try? await self.refreshList()
                await self.refreshActiveAfterReconnect()
                await self.warmDetails()
            }
        }
    }

    private func applyEvent(
        _ e: ServerEvent, replaying: Bool, requestedSince: Int?,
        needsListRefresh: inout Bool,
        badgeDirty: inout Bool,
        badgeForce: inout Bool
    ) {
        if e.type != "reset", let s = e.seq, s > seq { seq = s }
        switch e.type ?? "" {
        case "decision":
            NotificationCenter.default.post(name: .agentixDecisionChanged, object: e.id)
        case "reset":
            // Even a newer sidebar says nothing about lost detail deltas.
            let action = watermarks.shouldHandleReset(eventBoot: e.boot, currentBoot: boot, seq: e.seq,
                                                      requestedSince: requestedSince, replaying: replaying)
            switch action {
            case .ignore:
                return
            case .reloadKeepingWatermarks:
                if let b = e.boot { boot = b }
                if let s = e.seq, s > seq { seq = s }
            case .reloadAndResetWatermarks:
                if let b = e.boot { boot = b }
                seq = e.seq ?? 0
                watermarks.reset()
                resetManualReadClock()
                agentStates.restartStream()
            }
            removedItems.removeAll()
            listFetchGeneration &+= 1
            appliedListFetchGeneration = listFetchGeneration
            if replaying {
                stale.formUnion(details.keys)
                needsListRefresh = true
            } else {
                reloadAfterReset()
            }
            handleConnectionRecovered()
        case "list", "pins":
            guard watermarks.shouldApplyToList(seq: e.seq) else { return }
            needsListRefresh = true
        case "items":
            guard let id = e.session else { return }
            let hasDetail = details.peek(id) != nil
            if hasDetail && !watermarks.acceptDetail(id, seq: e.seq) { return }
            if let sent = awaitingReply[id], (e.upsert ?? []).contains(where: { $0.kind != "user" }) {
                awaitingReply[id] = nil
                Telemetry.log("first_reply", session: id, ms: Date().timeIntervalSince(sent) * 1000)
            }
            if let gone = e.remove, !gone.isEmpty {
                if removedItems.count > 2000 { removedItems.removeAll() }
                for item in gone { removedItems.insert("\(id)/\(item)") }
            }
            if pendingSSEDuringLoad[id] != nil {
                pendingSSEDuringLoad[id]?.append((seq: e.seq, upsert: e.upsert ?? [], remove: e.remove ?? []))
            }
            if hasDetail {
                details[id]?.apply(upsert: e.upsert ?? [], remove: e.remove ?? [])
                itemsSinceState.insert(id)
            }
        case "state":
            guard var st = e.state else { return }
            let hasDetail = details.peek(st.id) != nil
            let freshForDetail = hasDetail && watermarks.acceptDetail(st.id, seq: e.seq)
            let freshForList = watermarks.shouldApplyToList(seq: e.seq) && (!hasDetail || freshForDetail)
            if pendingSSEDuringLoad[st.id] != nil {
                let prevSeq = pendingStateDuringLoad[st.id]?.seq
                if let s = e.seq {
                    if prevSeq == nil || s >= prevSeq! {
                        pendingStateDuringLoad[st.id] = (seq: s, state: st)
                    }
                } else {
                    pendingStateDuringLoad[st.id] = (seq: nil, state: st)
                }
            }
            guard freshForDetail || freshForList else {
                report(st.summary, seq: e.seq)
                return
            }
            if !replaying, freshForDetail, visibleSessionIDs.contains(st.id),
               let previous = details.peek(st.id)?.state,
               (st.waitingOnYou && !previous.waitingOnYou) || (previous.working && !st.working) {
                Haptics.arrival(in: st.id)
            }
            if st.models == nil {
                let prev = details.peek(st.id)?.state
                let keepPrev = prev?.account == nil || st.account == nil || prev?.account == st.account
                st.models = (keepPrev ? prev?.models : nil) ?? meta?.fallbackModels(for: st.source, account: st.account)
            }
            let prevSubagents = details.peek(st.id)?.state.subagents ?? 0
            if let existing = sessions.first(where: { $0.id == st.id }) {
                if st.sortAt == nil { st.sortAt = existing.sortAt }
                if st.unreadAt == nil { st.unreadAt = existing.unreadAt }
                if st.readAt == nil { st.readAt = existing.readAt }
                if st.pin == nil { st.pin = existing.pin }
                if st.pinOrder == nil { st.pinOrder = existing.pinOrder }
                if st.pinFolded == nil { st.pinFolded = existing.pinFolded }
                if st.hasSubs == nil { st.hasSubs = existing.hasSubs }
            }
            st = optimistic.applyToSSEState(st, now: Date().timeIntervalSince1970)
            var updatedSummary = applyingOptimisticRead(st.summary)
            if let row = listed.peek(st.id), row.pin == updatedSummary.pin {
                updatedSummary.pinHostNotifiable = row.pinHostNotifiable
            }
            st.readAt = updatedSummary.readAt
            if freshForDetail, let detail = details.peek(st.id) {
                if detail.missingUpdate(st, receivedItems: itemsSinceState.remove(st.id) != nil,
                                        progress: progressBySession[st.id]) {
                    markDetailGap(st.id)
                }
                details[st.id]?.state = st
            }
            report(st.summary, seq: e.seq)
            var wasUnreadBefore = false
            var inPinnedList = false
            if freshForList, let i = sessions.firstIndex(where: { $0.id == st.id }) {
                if !updatedSummary.isPinned {
                    sessions.remove(at: i)
                    badgeDirty = true
                    badgeForce = true
                } else {
                    let prev = sessions[i]
                    wasUnreadBefore = isUnread(prev)
                    inPinnedList = true
                    if prev != updatedSummary { sessions[i] = updatedSummary }
                }
            }
            observeManualUnread(st.id, st.manualUnread, seq: e.seq)
            recordReadState(st.id, unreadAt: updatedSummary.unreadAt, readAt: updatedSummary.readAt)
            let isUnreadAfter = isUnread(updatedSummary)
            let hasAnyUnread = hasUnread(st.id)
            let freshForRead = hasDetail ? freshForDetail : freshForList
            if freshForRead, webReadSupport == false, manualUnread.peek(st.id) != true,
               visibleSessionIDs.contains(st.id), NotificationManager.shared.isSessionActivelyVisible(st.id), hasAnyUnread {
                markReadOnDisplay(st.id)
            } else if inPinnedList {
                badgeDirty = true
                if wasUnreadBefore != isUnreadAfter { badgeForce = true }
                if !isUnreadAfter {
                    NotificationManager.shared.clearDelivered(sessionID: st.id)
                }
            }
            // Refresh peers whenever this visible chat has active subagents (or just finished one).
            // Note: `hasSubs` means channel subscriptions, whereas `subagents` is the active subagent count.
            if freshForDetail, visibleSessionIDs.contains(st.id), ((st.subagents ?? 0) > 0 || prevSubagents > 0) {
                Task { await self.loadPeers(st.id) }
                scheduleOverviewRefresh(for: st.id)
            }
        case "peers":
            guard let sid = e.session ?? e.id, let list = e.peers else { return }
            applyPeers(list, for: sid)
            if visibleSessionIDs.contains(sid) {
                scheduleOverviewRefresh(for: sid)
            }
        case "progress":
            guard let sid = e.session ?? e.id else { return }
            if details.peek(sid) != nil && !watermarks.shouldApplyToDetail(sid, seq: e.seq) { return }
            if pendingSSEDuringLoad[sid] != nil {
                pendingProgressDuringLoad[sid] = (seq: e.seq, progress: e.progress)
            }
            if progressBySession[sid] != e.progress {
                progressBySession[sid] = e.progress
                for parentID in visibleOverviewParents(referencing: sid, includeSelf: false) {
                    scheduleOverviewRefresh(for: parentID, debounce: .milliseconds(250))
                }
            }
        case "live_summary":
            guard let sid = e.session ?? e.id, let summary = e.liveSummary else { return }
            if details.peek(sid) != nil && !watermarks.shouldApplyToDetail(sid, seq: e.seq) { return }
            if liveSummaries.peek(sid) != summary { liveSummaries[sid] = summary }
        case "artifacts":
            guard let sid = e.session ?? e.id, let list = e.artifacts else { return }
            if visibleSessionIDs.contains(sid) {
                scheduleOverviewRefresh(for: sid)
            }
            if details.peek(sid) != nil && !watermarks.shouldApplyToDetail(sid, seq: e.seq) { return }
            if artifactsBySession[sid] != list { artifactsBySession[sid] = list }
            details[sid]?.artifacts = list
        default:
            break
        }
    }

    func progress(for sessionID: String) -> WorkProgress? {
        guard let progress = progressBySession[sessionID], !progress.isEmpty else { return nil }
        return progress
    }

    func liveSummary(for sessionID: String) -> LiveSummary? {
        liveSummaries[sessionID]
    }

}
