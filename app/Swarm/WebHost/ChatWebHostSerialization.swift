import AgentixCore
import Foundation
import SwiftUI
import WebKit
#if os(macOS)
import AppKit
#else
import UIKit
#endif

extension ChatWebHost {
    // MARK: Serialization

    static func rewriteMediaURL(_ raw: String) -> String {
        if raw.hasPrefix("swarm://") || raw.hasPrefix("data:") { return raw }
        if raw.hasPrefix("/") { return "swarm://api" + raw }
        return "swarm://api/" + raw
    }

    static func serializeQuestion(_ q: Question) -> [String: Any] {
        func option(_ o: QuestionOption) -> [String: Any] {
            ["id": o.id ?? "", "name": o.name ?? "Option", "recommended": o.recommended ?? false]
        }
        return [
            "id": q.id,
            "title": q.title,
            "options": q.options.map(option),
            "questions": (q.questions ?? []).map { item -> [String: Any] in
                ["key": item.key, "title": item.title, "multi": item.multi ?? false,
                 "options": item.options.map(option), "other": item.other ?? NSNull()]
            },
        ]
    }

    /// Placeholder look for a newly created chat before `POST /v1/sessions` returns the adopted agent id.
    static var pendingLook: [String: Any] { ["pending": true] }

    /// The conversation's own avatar for the live area, with its state and pose in the members' terms
    /// (`badge.js` stateOf).
    static func serializeLook(_ look: Look, state: AgentState?) -> [String: Any] {
        let wire = (state ?? .idle).wire
        return ["shape": look.shape, "color": look.hex, "state": wire.state, "pose": wire.pose]
    }

    /// Interacted peers for a page. Their state comes from `states` (`AppModel.agentState`) and
    /// their marks come from `lookFor` (`AppModel.looks(of:)`) so page marks match native ones.
    static func serializePeers(_ peers: [PeerAgent], lookFor: (PeerAgent) -> Look, unread: (PeerAgent) -> Bool = { _ in false }, states: (PeerAgent) -> AgentState) -> [[String: Any]] {
        peers.map { serializePeer($0, look: lookFor($0), state: states($0), unread: unread($0)) }
    }

    static func serializePeer(_ p: PeerAgent, look: Look, state: AgentState, unread: Bool = false) -> [String: Any] {
        var out: [String: Any] = [
            "id": p.id,
            "name": p.name,
            "label": p.label,
            "state": state.wire.state,
            "pose": state.wire.pose,
            "shape": look.shape,
            "color": look.hex,
            "unread": unread,
        ]
        if p.isSubagent {
            out["kind"] = "subagent"
            if let parent = p.parent { out["parent"] = parent }
        }
        if look.hollow { out["hollow"] = true }
        if let brief = p.subtitle { out["brief"] = brief }
        if let conv = p.session { out["conversation"] = conv }
        if let activity = p.activity { out["activity"] = activity }
        if p.effectiveTs > 0 { out["updated"] = p.effectiveTs }
        return out
    }

    static func serializeArtifacts(_ artifacts: [ArtifactSummary]) -> [[String: Any]] {
        artifacts.map { a in
            var out: [String: Any] = [
                "id": a.id,
                "name": a.name,
                "relPath": a.relPath,
                "kind": a.kind,
                "userFacing": a.userFacing ?? true,
                "requestFeedback": a.requestFeedback ?? false,
                "approved": a.approved ?? false,
            ]
            if let s = a.summary { out["summary"] = s }
            if let u = a.updatedAt { out["updatedAt"] = u }
            if let m = a.mtime { out["mtime"] = m }
            if let url = a.versionedURL ?? a.url { out["url"] = Self.rewriteMediaURL(url) }
            return out
        }
    }

    static func serializeBackgroundTasks(_ tasks: [BackgroundTask]) -> [[String: Any]] {
        tasks.map { t in
            var out: [String: Any] = ["id": t.id, "title": t.title]
            if let k = t.kind { out["kind"] = k }
            if let s = t.since { out["since"] = s }
            if let sid = t.stepId { out["stepId"] = sid }
            if let c = t.conversation { out["conversation"] = c }
            return out
        }
    }

    static func serializeItem(_ item: Item) -> [String: Any] {
        let role: String
        switch item.kind {
        case "user": role = "user"
        case "agent", "commentary": role = "assistant"
        case "tool", "thought": role = "tool"
        default: role = "system"
        }

        let status: String
        if item.local == "failed" {
            status = "failed"
        } else if item.queued == true {
            status = "queued"
        } else if let local = item.local {
            status = local
        } else if let ts = item.tool?.status, !ts.isEmpty {
            status = ts
        } else if item.live == true {
            status = "sent"
        } else {
            status = "done"
        }

        let bodyText: String
        switch item.kind {
        case "inbox": bodyText = StepText.inbox(item.body)
        case "note": bodyText = StepText.note(item.body)
        default: bodyText = item.body
        }

        var out: [String: Any] = [
            "id": item.id,
            "ord": item.ord,
            "kind": item.kind,
            "role": role,
            "text": bodyText,
            "live": item.live ?? false,
            "queued": item.queued ?? false,
            "status": status,
        ]
        if let ts = item.ts { out["ts"] = ts }
        if let ref = item.messageId { out["messageId"] = ref }
        if let start = item.turnStart { out["turnStart"] = start }
        if let local = item.local { out["local"] = local }
        out.merge(item.sendPhaseFields) { _, new in new }
        if let sender = item.sender { out["sender"] = sender }
        if item.subagent == true { out["subagent"] = true }
        if let v = item.seq { out["seq"] = v }
        if let v = item.channel { out["channel"] = v }
        if let v = item.source { out["source"] = v }
        if item.brief == true { out["brief"] = true }
        if let v = item.cite, !v.isEmpty { out["cite"] = v }
        if let v = item.citeRef, !v.isEmpty { out["citeRef"] = v }
        if item.kind == "inbox", let v = item.title { out["postTitle"] = v }
        if let v = item.event, !v.isEmpty { out["event"] = v }
        if let v = item.meta { out["meta"] = v.anyObject }

        if item.isStep {
            out["title"] = StepText.line(item)
            out["detail"] = StepText.summary(item)
            out["icon"] = StepText.icon(item)
            out["waits"] = StepText.waits(item)
        }
        if let t = item.tool {
            if let m = t.member, !m.isEmpty { out["member"] = m }
            var toolDict: [String: Any] = ["running": t.running]
            if let v = t.name { toolDict["name"] = v }
            if let v = t.status { toolDict["status"] = v }
            if let v = t.verb { toolDict["verb"] = v }
            if let v = t.icon { toolDict["icon"] = v }
            if let v = t.summary { toolDict["summary"] = v }
            if let v = t.doing { toolDict["doing"] = v }
            if let v = t.done { toolDict["done"] = v }
            if let v = t.act { toolDict["act"] = v }
            if let v = t.detail { toolDict["detail"] = v }
            if let v = t.command, !v.isEmpty { toolDict["command"] = String(v.prefix(256)) }
            if let v = t.secs { toolDict["secs"] = v }
            if let v = t.member { toolDict["member"] = v }
            if let v = t.post { toolDict["post"] = v }
            // An answered ask_question renders its questions and answers in the transcript card.
            if t.name == "ask_question" {
                if let v = t.args { toolDict["args"] = v }
                if let v = t.output { toolDict["output"] = v }
            }
            if let posts = t.posts {
                toolDict["posts"] = posts.map { p -> [String: Any] in
                    var d: [String: Any] = ["text": p.text ?? "", "done": p.done ?? false]
                    if let v = p.seq { d["seq"] = v }
                    if let v = p.agent { d["agent"] = v }
                    if let v = p.title, !v.isEmpty { d["title"] = v }
                    return d
                }
            }
            if let art = t.artifact {
                var artDict: [String: Any] = [:]
                if let v = art.name { artDict["name"] = v }
                if let v = art.relPath { artDict["relPath"] = v }
                if let v = art.kind { artDict["kind"] = v }
                if let v = art.summary { artDict["summary"] = v }
                if let v = art.userFacing { artDict["userFacing"] = v }
                if let v = art.requestFeedback { artDict["requestFeedback"] = v }
                if let v = art.url { artDict["url"] = Self.rewriteMediaURL(v) }
                toolDict["artifact"] = artDict
            }
            if let msg = t.msg {
                toolDict["msg"] = msg.anyObject
            }
            out["tool"] = toolDict
        }
        if let atts = item.attachments, !atts.isEmpty {
            out["attachments"] = atts
        }
        if let media = item.media, !media.isEmpty {
            out["media"] = media.map { m -> [String: Any] in
                var md: [String: Any] = [
                    "id": m.id,
                    "name": m.name,
                    "mime": m.mime,
                    "url": Self.rewriteMediaURL(m.url),
                ]
                if let thumb = m.thumbUrl {
                    md["thumbUrl"] = Self.rewriteMediaURL(thumb)
                }
                // A known picture loads from the app's own cache by its hash, the server only once.
                if let key = m.key, !key.isEmpty, m.isImage, !m.url.hasPrefix("swarm://") {
                    let src = m.thumbUrl ?? m.url
                    var allowed = CharacterSet.urlQueryAllowed
                    allowed.remove(charactersIn: "&+=?#/")
                    md["thumbUrl"] = "swarm://media/\(key)?src=" + (src.addingPercentEncoding(withAllowedCharacters: allowed) ?? src)
                }
                if let w = m.w, let h = m.h, w > 0, h > 0 {
                    md["w"] = w
                    md["h"] = h
                }
                return md
            }
        }
        return out
    }

    /// A rect the page sends ({x, y, w, h} in page points), for anchoring a native menu.
    static func rect(_ body: [String: Any]) -> CGRect? {
        guard let r = body["rect"] as? [String: Any],
              let x = (r["x"] as? NSNumber)?.doubleValue, let y = (r["y"] as? NSNumber)?.doubleValue,
              let w = (r["w"] as? NSNumber)?.doubleValue, let h = (r["h"] as? NSNumber)?.doubleValue,
              w > 0, h > 0 else { return nil }
        return CGRect(x: x, y: y, width: w, height: h)
    }

}
