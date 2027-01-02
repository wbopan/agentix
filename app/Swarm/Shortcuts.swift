import AgentixCore
import GameController
import SwiftUI
#if os(macOS)
import AppKit
#else
import UIKit
#endif

// Commands: one table of everything the app can do. It feeds the command center (⌘P, ⇧⌘P, ⌘O), the
// Mac and iPad menu bar and the iPad's ⌘ overlay, the way VS Code's commands carry its keybindings.
// A command acts on the window's `Nav`, and on an agent: the one the command center points at, or
// the conversation the keyboard is in.

/// What a command runs against.
@MainActor
struct CommandContext {
    let nav: Nav
    let model: AppModel
    let openWindow: SettingsOpener?
    /// The agent the command acts on.
    let target: String?

    var agent: AgentFacts? { target.map { AgentFacts(id: $0, model: model) } }
    /// Interacted peers of the target agent.
    var peers: [PeerAgent] { target.map { model.peers(for: $0) } ?? [] }
    /// Interacted peers of the active main conversation.
    var activePeers: [PeerAgent] { nav.active.map { model.peers(for: $0) } ?? [] }
    /// The right pane can show pages: iPad or Mac, with a conversation open.
    var paneChat: Bool { nav.split && nav.active != nil }
}

/// One row of a command's own list (a model, a section, a machine).
struct Choice: Identifiable {
    let id: String
    let title: String
    var detail: String?
    var symbol: String?
    var look: Look?
    var state: AgentState?
    var checked = false
    let run: @MainActor () -> CommandStep?
}

/// What the command center shows after a command ran, when the command needs more from him.
enum CommandStep {
    /// Pick one row.
    case pick(String, [Choice])
    /// Type a value: title, placeholder, the starting text, and what to do with it.
    case input(String, String, String, @MainActor (String) -> Void)
}

struct AppCommand: Identifiable {
    enum Group: String, CaseIterable {
        case general = "General", chats = "Chats", swarm = "Swarm", message = "Message", conversation = "Conversation"
    }

    let id: String
    let title: String
    /// Other names that find the command: the English title, and Chinese ones for pinyin.
    let zh: [String]
    let symbol: String
    let group: Group
    var key: KeyEquivalent?
    var modifiers: EventModifiers = .command
    /// Shown in place of the keys, for a range (⌘1…9).
    var label: String?
    /// False for commands that only make sense as keys (⌘1…9, the command center itself).
    var listed = true
    /// The title for this target ("Unpin" for a pinned agent).
    var name: (@MainActor (CommandContext) -> String)?
    var needs: @MainActor (CommandContext) -> Bool = { _ in true }
    let run: @MainActor (CommandContext) -> CommandStep?

    @MainActor func title(_ ctx: CommandContext) -> String { name?(ctx).localized ?? title }

    var glyphs: String? {
        if let label { return label }
        guard let key else { return nil }
        var s = ""
        if modifiers.contains(.control) { s += "⌃" }
        if modifiers.contains(.option) { s += "⌥" }
        if modifiers.contains(.shift) { s += "⇧" }
        if modifiers.contains(.command) { s += "⌘" }
        return s + Self.glyph(key)
    }

    private static func glyph(_ key: KeyEquivalent) -> String {
        switch key {
        case .return: "⏎"
        case .escape: "esc"
        case .upArrow: "↑"
        case .downArrow: "↓"
        case .leftArrow: "←"
        case .rightArrow: "→"
        case .tab: "⇥"
        default: String(key.character).uppercased()
        }
    }
}

@MainActor
enum Cmd {
    private static func make(_ id: String, _ title: String, _ zh: [String], _ symbol: String, _ group: AppCommand.Group,
                             _ key: KeyEquivalent? = nil, _ modifiers: EventModifiers = .command, label: String? = nil,
                             listed: Bool = true, name: (@MainActor (CommandContext) -> String)? = nil,
                             needs: @escaping @MainActor (CommandContext) -> Bool = { _ in true },
                             run: @escaping @MainActor (CommandContext) -> CommandStep?) -> AppCommand {
        AppCommand(id: id, title: title.localized, zh: [title] + zh, symbol: symbol, group: group, key: key, modifiers: modifiers,
                   label: label, listed: listed, name: name, needs: needs, run: run)
    }

    private static let chat: @MainActor (CommandContext) -> Bool = { $0.nav.active != nil }
    private static let agent: @MainActor (CommandContext) -> Bool = { $0.target != nil }
    private static let movableAgent: @MainActor (CommandContext) -> Bool = { liveAgent($0) && $0.target != $0.model.homeSessionID }
    private static let liveAgent: @MainActor (CommandContext) -> Bool = { $0.agent.map { !$0.isSubagent } ?? false }
    private static let hasPeers: @MainActor (CommandContext) -> Bool = { ctx in
        ctx.nav.keys.memberCycle != nil || ctx.activePeers.contains { !$0.isSubagent && $0.session != nil }
    }

    // MARK: General

    static let goToEverything = make("goToEverything", "Go to Everything", ["全局对话", "主页"], "house", .general, "n") { ctx in
        if let dismiss = ctx.nav.keys.dismissPreview {
            ctx.nav.keys.homeAfterPreview = true
            dismiss()
        } else {
            ctx.nav.openEverything(ctx.model)
        }
        return nil
    }
    static let searchMessages = make("searchMessages", "Search Messages", [], "magnifyingglass", .general, "k", listed: false) {
        $0.nav.keys.openPalette(messagesOnly: true)
        return nil
    }
    static let commandCenter = make("commandCenter", "Command Center", ["命令中心"], "command", .general, "p", listed: false) {
        $0.nav.keys.openPalette()
        return nil
    }
    static let showCommands = make("showCommands", "Show All Commands", ["所有命令"], "command", .general, "p", [.command, .shift], listed: false) {
        $0.nav.keys.openPalette(">")
        return nil
    }
    static let goToAgent = make("goToAgent", "Go to Agent", ["打开 Agent", "切换 Agent", "跳转"], "at", .general, "o", listed: false) {
        $0.nav.keys.openPalette("@")
        return nil
    }
    static let memory = make("memory", "Open Wiki", ["维基", "记忆", "Memory", "指令", "Instructions", "AGENTS.md", "CLAUDE.md"], Page.memory.symbol, .general) {
        $0.nav.openPage(.memory)
        return nil
    }
    static let environment = make("environment", "Open Runtime", ["运行", "用量", "进程", "内存", "环境", "插件", "Usage", "Processes", "Environment", "Plugins"], Page.environment.symbol, .general) {
        $0.nav.openPage(.environment)
        return nil
    }
    static let channels = make("channels", "Open Channels", ["频道"], Page.channels.symbol, .general) {
        $0.nav.openPage(.channels)
        return nil
    }
    static let settings = make("settings", "Settings", ["设置"], "gearshape", .general, ",") { ctx in
#if os(macOS)
        if let open = ctx.openWindow { ctx.model.openSettings(open) }
#else
        ctx.model.openSettings(SettingsOpener(sceneID: ctx.nav.sceneID))
#endif
        return nil
    }
    static let appearance = make("appearance", "Change Appearance", ["外观", "深色模式", "浅色模式"], "circle.lefthalf.filled", .general) { _ in
        let now = UserDefaults.standard.string(forKey: Prefs.appearance) ?? "system"
        let rows = [("system", "System"), ("light", "Light"), ("dark", "Dark")].map { value, title in
            Choice(id: value, title: title, checked: value == now) {
                UserDefaults.standard.set(value, forKey: Prefs.appearance)
                return nil
            }
        }
        return .pick("Appearance", rows)
    }
    static let voice = make("voice", "Voice Input", ["语音输入", "听写"], "mic", .general, "d") {
        $0.nav.toggleVoiceShortcut(model: $0.model)
        return nil
    }
    static let chatList = make("chatList", "Toggle Chat List", ["侧边栏", "对话列表"], "sidebar.left", .general, "b") { ctx in
        let nav = ctx.nav
        if nav.hasDrawer {
            nav.toggle()
        } else {
            let hide = nav.keys.columns == .all || (nav.keys.columns == .automatic && nav.keys.sidebarVisible)
            withAnimation(Motion.slow) { nav.keys.columns = hide ? .detailOnly : .all }
        }
        return nil
    }
    static let shortcuts = make("shortcuts", "Keyboard Shortcuts", [], "keyboard", .general, "/") {
        $0.nav.keys.showShortcuts = true
        return nil
    }
    static let refresh = make("refresh", "Refresh", [], "arrow.clockwise", .general, "r") { ctx in
        let generation = ctx.model.serverGeneration
        let session = ctx.nav.focusedSessionID
        Task {
            do { try await ctx.model.refreshList() }
            catch {
                if generation == ctx.model.serverGeneration { ctx.nav.keys.feedback.show("Couldn’t refresh chats") }
            }
            if let session, generation == ctx.model.serverGeneration { await ctx.model.load(session, force: true) }
        }
        return nil
    }
    static let newWindow = make("newWindow", "New Window", [], "macwindow.badge.plus", .general, "n", [.command, .shift],
                                needs: { $0.nav.keys.openWindow != nil }) {
        $0.nav.keys.openWindow?(WindowLaunch())
        return nil
    }
    static let detach = make("detach", "Open Side Pane in New Window", [], "rectangle.on.rectangle", .swarm,
                             "o", [.command, .option, .shift], needs: { $0.nav.keys.openWindow != nil && $0.nav.detachablePane != nil }) {
        if let target = $0.nav.detachablePane { $0.nav.keys.openWindow?(target) }
        return nil
    }
    static let find = make("find", "Find…", [], "magnifyingglass", .general, "f", [.command, .shift], needs: { $0.nav.activeFinder != nil }) {
        $0.nav.activeFinder?.show()
        return nil
    }
    static let findNext = make("findNext", "Find Next", [], "chevron.down", .general, "g",
                               needs: { $0.nav.activeFinder?.visible == true }) {
        $0.nav.activeFinder?.step(1)
        return nil
    }
    static let findPrevious = make("findPrevious", "Find Previous", [], "chevron.up", .general, "g", [.command, .shift],
                                   needs: { $0.nav.activeFinder?.visible == true }) {
        $0.nav.activeFinder?.step(-1)
        return nil
    }
    static let findSelection = make("findSelection", "Use Selection for Find", [], "text.magnifyingglass", .general, "e",
                                    needs: { $0.nav.activeFinder != nil }) {
        $0.nav.activeFinder?.show(selection: true)
        return nil
    }
    static let findJump = make("findJump", "Jump to Match", [], "scope", .general, "j",
                               needs: { $0.nav.activeFinder?.visible == true }) {
        $0.nav.activeFinder?.run("findJump")
        return nil
    }
    static let toggleUnread = make("toggleUnread", "Mark as Unread", [], "envelope.badge", .chats, "u", [.command, .shift],
                                   name: { $0.model.hasUnread($0.target ?? "") ? "Mark as Read" : "Mark as Unread" },
                                   needs: { liveAgent($0) && !$0.model.archivedSessions.contains($0.target ?? "") }) {
        if let id = $0.target { $0.model.toggleUnread(id) }
        return nil
    }
    static let nextUnread = make("nextUnread", "Next Unread", [], "envelope", .chats, "u", [.command, .option],
                                 needs: { $0.nav.nextAttention($0.model, waiting: false) != nil }) {
        if let id = $0.nav.nextAttention($0.model, waiting: false) { $0.nav.open(id) }
        return nil
    }
    static let nextWaiting = make("nextWaiting", "Next Waiting for You", [], "questionmark.bubble", .chats, "j", [.command, .option],
                                  needs: { $0.nav.nextAttention($0.model, waiting: true) != nil }) {
        if let id = $0.nav.nextAttention($0.model, waiting: true) { $0.nav.openWaiting(id) }
        return nil
    }
    static let searchChats = make("searchChats", "Search Chats", ["搜索对话"], "magnifyingglass", .general, "f") { ctx in
        let nav = ctx.nav
        if nav.hasDrawer, !nav.showThreads { nav.toggle() }
        if nav.keys.columns == .detailOnly { nav.keys.columns = .all }
        nav.keys.searchFocus += 1
        return nil
    }
    static let members = make("members", "Toggle Members", ["成员", "右栏"], "person.2", .general, "i", needs: chat) {
        $0.nav.keys.send(.members)
        return nil
    }
    static let reportBug = make("reportBug", "Report a Bug", ["报 bug", "反馈", "问题", "截图"], "ladybug", .general, "b", [.command, .shift]) {
        BugReport.begin(model: $0.model, nav: $0.nav)
        return nil
    }
    static let messageBox = make("messageBox", "Focus Message Box", ["输入框"], "text.cursor", .general, "l") {
        $0.nav.keys.send(.focus)
        return nil
    }
    static let zoomIn = make("zoomIn", "Larger Text", ["放大文字", "放大字号", "缩放"], "plus.magnifyingglass", .general, "=", label: "⌘+") { ctx in
        if ctx.nav.keys.dismissPreview != nil {
            if !ctx.nav.keys.previewCapturingRegion { ctx.nav.keys.previewViewport?.zoomIn?() }
            return nil
        }
        applyTextScale(TextScalePolicy.step(from: UserDefaults.standard.double(forKey: Prefs.textScale), delta: 1), isReset: false)
        return nil
    }
    static let zoomOut = make("zoomOut", "Smaller Text", ["缩小文字", "缩小字号", "缩放"], "minus.magnifyingglass", .general, "-") { ctx in
        if ctx.nav.keys.dismissPreview != nil {
            if !ctx.nav.keys.previewCapturingRegion { ctx.nav.keys.previewViewport?.zoomOut?() }
            return nil
        }
        applyTextScale(TextScalePolicy.step(from: UserDefaults.standard.double(forKey: Prefs.textScale), delta: -1), isReset: false)
        return nil
    }
    static let zoomReset = make("zoomReset", "Actual Size", ["重置字号", "默认大小", "缩放"], "textformat.size", .general, "0") { ctx in
        if ctx.nav.keys.dismissPreview != nil {
            if !ctx.nav.keys.previewCapturingRegion { ctx.nav.keys.previewViewport?.resetZoom?() }
            return nil
        }
        applyTextScale(TextScalePolicy.reset(from: UserDefaults.standard.double(forKey: Prefs.textScale)), isReset: true)
        return nil
    }

    private static func applyTextScale(_ next: (scale: Double, changed: Bool), isReset: Bool) {
        if next.changed {
            UserDefaults.standard.set(next.scale, forKey: Prefs.textScale)
            if isReset { Haptics.detent() } else { Haptics.selection() }
        } else {
            Haptics.detent()
        }
    }

    // MARK: Chats

    static let nextChat = make("nextChat", "Next Chat", ["下一个对话"], "chevron.down", .chats, "]", [.command, .shift]) {
        $0.nav.stepChat(1, $0.model)
        return nil
    }
    static let previousChat = make("previousChat", "Previous Chat", ["上一个对话"], "chevron.up", .chats, "[", [.command, .shift]) {
        $0.nav.stepChat(-1, $0.model)
        return nil
    }
    static let chatN = make("chatN", "Chat 1…9", [], "number", .chats, "1", label: "⌘1…9", listed: false) { _ in nil }
    static let back = make("back", "Back", ["后退", "返回"], "chevron.left", .chats, "[",
                           needs: { ctx in ctx.nav.canGoBack }) {
        $0.nav.goBack(model: $0.model)
        return nil
    }
    static let forward = make("forward", "Forward", ["前进"], "chevron.right", .chats, "]",
                              needs: { ctx in ctx.nav.canGoForward }) {
        $0.nav.goForward(model: $0.model)
        return nil
    }
    static let pin = make("pin", "Pin", ["置顶", "取消置顶", "固定"], "pin", .chats, "p", [.command, .option],
                          name: { ctx in
                              let isArchived = ctx.target.map { ctx.model.archivedSessions.contains($0) } ?? false
                              return (!isArchived && ctx.agent?.pinned == true) ? "Unpin" : "Pin"
                          },
                          needs: movableAgent) { ctx in
        guard let id = ctx.target, let agent = ctx.agent, !agent.isSubagent else { return nil }
        let isArchived = ctx.model.archivedSessions.contains(id)
        let pinned = !isArchived && agent.pinned
        if !pinned { ctx.nav.keys.invalidateArchiveUndo(sessionID: id) }
        Task { await ctx.model.togglePin(id, pinned: pinned) }
        return nil
    }
    static let pinUnder = make("pinUnder", "Pin Under…", ["挂到下面", "归属", "移到顶层"], "arrow.turn.down.right", .chats,
                               needs: { ctx in
                                   guard let id = ctx.target, let agent = ctx.agent, !agent.isSubagent, id != ctx.model.homeSessionID else { return false }
                                   let isArchived = ctx.model.archivedSessions.contains(id)
                                   if !isArchived && agent.pinState != "none" && agent.pinState != "toplevel" { return true }
                                   return ctx.model.topLevelPins.contains { $0.id != id }
                               }) { ctx in
        guard let id = ctx.target, let agent = ctx.agent else { return nil }
        let model = ctx.model
        let nav = ctx.nav
        let isArchived = model.archivedSessions.contains(id)
        var rows: [Choice] = []
        if isArchived || agent.pinState != "toplevel" {
            rows.append(Choice(id: "toplevel", title: "Move to Top Level", symbol: "arrow.up.left") {
                nav.keys.invalidateArchiveUndo(sessionID: id)
                Task { await model.setPin(id, to: "toplevel") }
                return nil
            })
        }
        for host in model.topLevelPins where host.id != id {
            let hostKey = model.hostKey(for: host.id)
            let title = plain(host.title).isEmpty ? "Agent" : plain(host.title)
            rows.append(Choice(id: "host:" + host.id, title: title, look: model.look(of: host.id),
                               state: model.agentState(host.id),
                               checked: !isArchived && (agent.pinState == hostKey || agent.pinState == host.id)) {
                nav.keys.invalidateArchiveUndo(sessionID: id)
                Task { await model.setPin(id, to: hostKey) }
                return nil
            })
        }
        return .pick("Pin Under", rows)
    }
    static let rename = make("rename", "Rename", ["重命名", "改名"], "pencil", .chats, "r", [.command, .shift], needs: liveAgent) { ctx in
        guard let id = ctx.target, let agent = ctx.agent else { return nil }
        let model = ctx.model
        return .input("Rename", "Name", agent.name) { text in
            let title = text.trimmingCharacters(in: .whitespaces)
            if !title.isEmpty { Task { await model.organize(id, ["title": title]) } }
        }
    }
    static let avatar = make("avatar", "Change Avatar", ["更换头像", "图标", "颜色"], "paintpalette", .chats, needs: liveAgent) {
        $0.nav.keys.picking = $0.agent?.pickerTarget
        return nil
    }
    static let changeModel = make("changeModel", "Change Model", ["切换模型", "换模型"], "cpu", .chats,
                                  needs: { !$0.models.isEmpty }) { ctx in
        guard let id = ctx.target else { return nil }
        let model = ctx.model
        let models = ctx.models
        let current = ctx.currentModel(in: models)
        let rows = models.map { m in
            Choice(id: m.id, title: m.label, checked: m.id == current) {
                Task { await model.setModel(id, model: m.id) }
                return nil
            }
        }
        return .pick("Model", rows)
    }
    static let recycle = make("recycle", "Recycle Context", ["回收上下文", "重置上下文", "Recycle"], "arrow.clockwise", .chats,
                              needs: { liveAgent($0) && !$0.model.archivedSessions.contains($0.target ?? "") }) { ctx in
        guard let id = ctx.target else { return nil }
        Task { await ctx.model.recycle(id) }
        return nil
    }
    static let stop = make("stop", "Stop", ["停止", "中断"], "stop.circle", .chats, ".",
                           needs: { ctx in ctx.target.map { ctx.model.isInTurn($0) } ?? false }) { ctx in
        guard let id = ctx.target else { return nil }
        if id == ctx.nav.focusedSessionID {
            ctx.nav.keys.send(.stop)
        } else {
            Task { await ctx.model.cancel(id) }
        }
        return nil
    }
    static let archiveHint = "Stop the agent and remove it from the sidebar.".localized
    static let unarchiveHint = "Reopen this archived agent.".localized
    static let archive = make("archive", "Archive", ["归档", "取消归档", "恢复", "撤销归档", "终止", "Kill"], "archivebox", .chats, "a", [.command, .shift],
                              name: { $0.model.archivedSessions.contains($0.target ?? "") ? "Unarchive" : "Archive" },
                              needs: movableAgent) { ctx in
        guard let id = ctx.target else { return nil }
        if ctx.model.archivedSessions.contains(id) {
            ctx.nav.unarchive(id, model: ctx.model)
        } else {
            ctx.nav.archive(id, model: ctx.model)
        }
        return nil
    }
    static let archivedAgentsTitle = "Archived Agents"

    @MainActor
    static func archivedAgentChoices(model: AppModel, nav: Nav) -> [Choice] {
        let bySession = Dictionary(Mentions.cachedAgents.compactMap { a in a.session.map { ($0, a) } },
                                   uniquingKeysWith: { a, _ in a })
        let entries: [ArchiveUndo.Entry] = model.archivedSessions.map { sid in
            let board = bySession[sid]
            let label = board?.label ?? AgentFacts(id: sid, model: model).name
            let archivedAt = max(board?.archivedAt ?? 0, model.localArchivedAt[sid] ?? 0)
            return ArchiveUndo.Entry(
                id: sid,
                label: label,
                archivedAt: archivedAt,
                lastWork: board?.lastWork ?? 0
            )
        }
        return ArchiveUndo.sortEntries(entries).map { entry in
            let board = bySession[entry.id]
            let detail = board.flatMap { $0.briefTitle.isEmpty ? nil : plain($0.briefTitle) }
            return Choice(
                id: entry.id,
                title: entry.label,
                detail: detail,
                look: model.look(of: entry.id),
                state: .idle
            ) {
                nav.open(entry.id)
                return nil
            }
        }
    }

    static let archivedAgents = make("archivedAgents", archivedAgentsTitle, ["已归档", "归档列表", "找回归档", "恢复归档"], "archivebox", .chats,
                                     needs: { !$0.model.archivedSessions.isEmpty }) { ctx in
        .pick(archivedAgentsTitle, archivedAgentChoices(model: ctx.model, nav: ctx.nav))
    }
    static let copyID = make("copyID", "Copy ID", ["复制 ID"], "doc.on.doc", .chats, "c", [.command, .shift],
                             needs: { $0.agent?.copyableBoardID($0.model) != nil }) {
        if let value = $0.agent?.copyableBoardID($0.model) {
            Pasteboard.string = value
            Haptics.copied()
        }
        return nil
    }

    // MARK: Swarm

    static let memberN = make("memberN", "Member 1…9", [], "number", .swarm, "1", [.command, .option], label: "⌥⌘1…9", listed: false) { _ in nil }
    static let goToMember = make("goToMember", "Go to Member", ["切换成员", "成员", "交流过的 Agent"], "person.2", .swarm,
                                 needs: { ctx in ctx.peers.contains { !$0.isSubagent && $0.session != nil } }) { ctx in
        guard let target = ctx.target else { return nil }
        let nav = ctx.nav
        let peers = ctx.peers
        let looks = ctx.model.looks(of: peers, parentID: target)
        let rows = peers.compactMap { p -> Choice? in
            guard let conv = p.session, !p.isSubagent else { return nil }
            return Choice(id: conv, title: p.label, detail: p.subtitle.map { ctx.model.agentNames(plain($0)) },
                          look: looks[p.name] ?? ctx.model.look(of: conv),
                          state: ctx.model.agentState(p), checked: conv == nav.focusedSessionID) {
                nav.open(conv)
                return nil
            }
        }
        return .pick("Go to Member", rows)
    }
    static let nextMember = make("nextMember", "Next Member", ["下一个成员"], "chevron.down", .swarm, .downArrow, [.command, .option], needs: hasPeers) {
        $0.nav.stepMember(1, $0.model)
        return nil
    }
    static let previousMember = make("previousMember", "Previous Member", ["上一个成员"], "chevron.up", .swarm, .upArrow, [.command, .option], needs: hasPeers) {
        $0.nav.stepMember(-1, $0.model)
        return nil
    }
    static let overview = make("overview", "Show Overview", ["概览"], "square.grid.2x2", .swarm, needs: chat) { ctx in
        let nav = ctx.nav
        if nav.split {
            nav.showAgent(.members)
        } else {
            nav.pane = .members
            withAnimation(Nav.slide) { nav.drawer = .swarm }
        }
        return nil
    }
    static let artifact = make("artifact", "Open File", ["打开文件", "产物"], "doc.text", .swarm,
                               needs: { ctx in ctx.target.map { !ctx.model.artifacts(for: $0).isEmpty } ?? false }) { ctx in
        guard let id = ctx.target else { return nil }
        let nav = ctx.nav
        let scope = nav.active ?? id
        let rows = ctx.model.artifacts(for: id).map { a in
            Choice(id: a.relPath, title: a.name, detail: a.summary, symbol: a.symbolName) {
                if a.opensAsFile, let path = a.path {
                    nav.openFile(FileRef(path: path, machine: a.machine), in: scope)
                } else {
                    nav.openArtifact(a.relPath, in: id)
                }
                return nil
            }
        }
        return .pick("Open File", rows)
    }
    static let newTab = make("newTab", "New Web Page", ["新网页", "浏览器"], "safari", .swarm, "t", needs: { $0.paneChat }) {
        $0.nav.openWeb(nil, in: $0.nav.active)
        return nil
    }
    static let editWebAddress = make("editWebAddress", "Edit Webpage Address", ["编辑网址", "地址栏"], "globe", .swarm, "l", [.command, .shift],
                                     needs: { ctx in
                                         guard case .web = ctx.nav.pane else { return false }
                                         return ctx.nav.split ? ctx.nav.showPane : ctx.nav.drawer == .swarm
                                     }) {
        $0.nav.keys.focusWebAddress &+= 1
        return nil
    }
    static let desktop = make("desktop", "Open Remote Desktop", ["远程桌面"], "desktopcomputer", .swarm,
                              needs: { $0.paneChat && !$0.nav.machines.isEmpty }) { ctx in
        guard let scope = ctx.nav.active else { return nil }
        let nav = ctx.nav
        let rows = nav.machines.map { machine in
            Choice(id: machine.id, title: machine.name, symbol: "desktopcomputer") {
                nav.openDesktop(machine.id, in: scope)
                return nil
            }
        }
        return .pick("Remote Desktop", rows)
    }
    static let closeTab = make("closeTab", "Close Subpage", ["关闭子页"], "xmark.square", .swarm, "w",
                               needs: { $0.paneChat && $0.nav.showPane && $0.nav.pane != .members }) { ctx in
        let nav = ctx.nav
        guard let scope = nav.active else { return nil }
        if case .web(let id) = nav.pane {
            nav.closeTab(.web(id), in: scope)
        } else if case .desktop(let node) = nav.pane {
            nav.closeDesktop(node, in: scope)
        } else if nav.pane.isAgent {
            nav.pane = .members
        } else {
            nav.closeContent()
        }
        return nil
    }

    // MARK: Message

    static let queue = make("queue", "Queue Message", ["排队发送"], "text.append", .message, .return,
                            needs: { $0.nav.page == nil }) {
        $0.nav.keys.send(.queue)
        return nil
    }
    static let attach = make("attach", "Add Photos or Files", ["添加附件", "上传文件", "图片"], "paperclip", .message, "u") {
        $0.nav.keys.send(.attach)
        return nil
    }

    /// In the command center's order.
    static let all: [AppCommand] = [
        goToEverything, commandCenter, searchMessages, showCommands, goToAgent, memory, environment, channels, settings, appearance, voice, chatList, searchChats, members, messageBox, zoomIn, zoomOut, zoomReset, reportBug,
        newWindow, detach, shortcuts, refresh, find, findNext, findPrevious, findSelection, findJump,
        toggleUnread, nextUnread, nextWaiting, nextChat, previousChat, chatN, back, forward, pin, pinUnder, rename, avatar, changeModel, recycle, stop, archive, archivedAgents, copyID,
        memberN, goToMember, nextMember, previousMember, overview, artifact, newTab, editWebAddress, desktop, closeTab,
        queue, attach,
    ]
}

extension CommandContext {
    /// The models the target can switch to.
    var models: [ModelInfo] {
        guard let id = target else { return [] }
        if let own = model.details[id]?.state.models, !own.isEmpty { return own }
        let source = model.details[id]?.state.source ?? model.summary(id)?.source
        let account = model.details[id]?.state.account ?? model.summary(id)?.account
        return model.meta?.fallbackModels(for: source, account: account) ?? model.meta?.models ?? []
    }

    func currentModel(in models: [ModelInfo]) -> String? {
        guard let id = target else { return nil }
        for raw in [model.details[id]?.state.model, model.summary(id)?.model] {
            if let id = model.canonicalModelID(raw, in: models) { return id }
        }
        return nil
    }
}

/// A one-off request for whichever view should act on it; a new id makes the same request again.
struct Signal<Value: Hashable>: Equatable {
    var value: Value
    var id = UUID()
}

/// What the open conversation does when a shortcut reaches it.
enum ChatCommand: Hashable {
    case members, focus, attach, queue, stop, voice
}

/// The command center on screen: which list it starts in, and the agent it acts on.
struct PaletteRequest: Identifiable {
    var id = UUID()
    /// "" for agents and commands, ">" for commands, "@" for agents.
    var prefix = ""
    var messagesOnly = false
}

/// The keyboard's share of a window's state.
@Observable @MainActor
final class Keys {
    var showShortcuts = false
    var pdfFind: (file: FileRef, finder: DocumentFind)?
    var draftReview: DraftReview?
    var pendingLink: UUID?
    @ObservationIgnored weak var wikiHost: PageWebHost?
    var pageLink: DeepLink?
    var waitingSession: String?
    var messageTarget: MessageTarget? {
        didSet {
            waitingSession = nil
            feedback.dismissNavigation()
        }
    }
    let feedback = ToastCenter()
    var openWindow: ((WindowLaunch) -> Void)?
    var signal: Signal<ChatCommand>?
    @ObservationIgnored var dismissPreview: DismissAction?
    @ObservationIgnored var homeAfterPreview = false
    /// Active `MediaPreviewSheet` viewport tracker so `⌘+`/`⌘-`/`⌘0` zoom the open image instead of changing `Prefs.textScale`.
    @ObservationIgnored weak var previewViewport: ImageViewportTracker?
    @ObservationIgnored var previewCapturingRegion = false
    /// Non-zero while any SwiftUI `InlineReplyAnchor`, `RegionCaptureOverlay`, or `FloatingRegionNoteBar` is mounted in this window.
    @ObservationIgnored var inlineReplyOpenCount = 0
    /// Live voice handles registered by mounted SwiftUI inline `Reply` capsules (`InlineReplyAnchor` / `FloatingRegionNoteBar`).
    @ObservationIgnored var inlineReplyHandles: [InlineReplyVoiceHandle] = []
    var searchFocus = 0
    /// Incremented by `⌘L` when a web tab is active in the right pane to focus its inline URL field.
    var focusWebAddress = 0
    /// The sidebar column: shown (`.all`) or hidden (`.detailOnly`), remembered across launches.
    /// Never `.automatic`, which came back hidden whenever iPadOS resized the scene for a snapshot.
    var columns: NavigationSplitViewVisibility = UserDefaults.standard.bool(forKey: "sidebarHidden") ? .detailOnly : .all {
        didSet { UserDefaults.standard.set(columns == .detailOnly, forKey: "sidebarHidden") }
    }
    /// Whether the split sidebar column is currently mounted on screen (for accurate ⌘B in `.automatic`).
    var sidebarVisible = false
    /// A keyboard selection should keep the pin list focused through the chat swap.
    @ObservationIgnored var sidebarKeyTarget: String?
    /// Whether the iOS/iPadOS sidebar pin list is currently in native drag-to-reorder edit mode.
    var reorderingSidebar = false
    var palette: PaletteRequest?
    /// A step for the command center to open in, when a key ran a command that needs more (⇧⌘R).
    @ObservationIgnored var paletteStep: CommandStep?
    /// Screenshots: what the command center starts with typed (`-paletteQuery`).
    @ObservationIgnored var paletteQuery: String?
    var renaming: String?
    /// An agent's Change Avatar picker, opened from its menu (`AgentMenu`).
    var picking: IconPickerTarget?
    struct ArchiveUndoNotice: Equatable, Identifiable {
        let token: UUID
        let snapshot: ArchiveUndoSnapshot
        var id: UUID { token }
    }

    /// Dedicated UndoManager target for archive actions so clearing expired/cross-server archive
    /// undo entries never strips unrelated actions (such as Rename on `Nav`).
    @MainActor
    final class ArchiveUndoTarget {}

    @ObservationIgnored fileprivate var archiving = Set<String>()
    @ObservationIgnored fileprivate var unarchiving = Set<String>()
    @ObservationIgnored fileprivate let archiveUndoTarget = ArchiveUndoTarget()
    @ObservationIgnored fileprivate var archiveUndoGate = ArchiveUndoGate()
    @ObservationIgnored private var archiveUndoDismissTask: Task<Void, Never>?
    var archiveUndo: ArchiveUndoNotice?
    var archiveError: String?

    @discardableResult
    func registerArchiveUndo(_ snapshot: ArchiveUndoSnapshot) -> UUID {
        let token = archiveUndoGate.recordArchive(sessionID: snapshot.id)
        showArchiveUndoToast(token: token, snapshot: snapshot)
        return token
    }

    func showArchiveUndoToast(token: UUID, snapshot: ArchiveUndoSnapshot) {
        archiveUndoDismissTask?.cancel()
        let notice = ArchiveUndoNotice(token: token, snapshot: snapshot)
        archiveUndo = notice
        archiveUndoDismissTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(ArchiveUndo.toastDurationSeconds))
            guard !Task.isCancelled, let self, self.archiveUndo?.token == token else { return }
            self.invalidateArchiveUndo(token: token)
        }
    }

    func consumeArchiveUndo(token: UUID, allowRedo: Bool) -> Bool {
        let ok = archiveUndoGate.consumeUndo(token: token, allowRedo: allowRedo)
        if archiveUndo?.token == token {
            archiveUndoDismissTask?.cancel()
            archiveUndoDismissTask = nil
            archiveUndo = nil
        }
        if archiveUndoGate.isEmpty {
            undo?.removeAllActions(withTarget: archiveUndoTarget)
        }
        return ok
    }

    func consumeArchiveRedo(token: UUID) -> Bool {
        archiveUndoGate.consumeRedo(token: token)
    }

    func invalidateArchiveUndo(token: UUID) {
        archiveUndoGate.invalidate(token: token)
        if archiveUndo?.token == token {
            archiveUndoDismissTask?.cancel()
            archiveUndoDismissTask = nil
            archiveUndo = nil
        }
        if archiveUndoGate.isEmpty {
            undo?.removeAllActions(withTarget: archiveUndoTarget)
        }
    }

    func invalidateArchiveUndo(sessionID: String) {
        archiveUndoGate.invalidate(sessionID: sessionID)
        if archiveUndo?.snapshot.id == sessionID {
            archiveUndoDismissTask?.cancel()
            archiveUndoDismissTask = nil
            archiveUndo = nil
        }
        if archiveUndoGate.isEmpty {
            undo?.removeAllActions(withTarget: archiveUndoTarget)
        }
    }

    func invalidateAllArchiveUndo() {
        archiveUndoGate.invalidateAll()
        archiveUndoDismissTask?.cancel()
        archiveUndoDismissTask = nil
        archiveUndo = nil
        undo?.removeAllActions(withTarget: archiveUndoTarget)
    }

    /// True when the user last interacted with (or currently focuses) the right-hand pane.
    var paneFocused = false
    /// A member may land in either column, so the main chat alone cannot identify the cursor.
    var memberCycle: (ids: [String], index: Int)?
    @ObservationIgnored var undo: UndoManager?

    func send(_ command: ChatCommand) { signal = Signal(value: command) }

    /// Opens the command center, or closes it when it is open in the same list.
    func openPalette(_ prefix: String = "", step: CommandStep? = nil, messagesOnly: Bool = false) {
        if step == nil, let open = palette, open.prefix == prefix, open.messagesOnly == messagesOnly {
            palette = nil
            return
        }
        paletteStep = step
        palette = PaletteRequest(prefix: prefix, messagesOnly: messagesOnly)
    }
}

// MARK: Actions

extension Nav {
    func openEverything(_ model: AppModel) {
        keys.palette = nil
        keys.paletteStep = nil
        if hasPhoneCover { dismissPhoneCover(in: active) }
        guard let home = model.homeSessionID else {
            home() // Detail follows the home session when the list arrives.
            return
        }
        let alreadyOpen = current == home
        openInMain(home)
        // A new ChatView session focuses itself. Re-selecting it must also take focus
        // back from the sidebar or a member pane, regardless of shortcut routing.
        if alreadyOpen { rootHost.sendCommand("focus") }
    }

    /// The conversation on screen: the one picked from the list.
    var active: String? { current }

    /// True when keyboard shortcuts should target the right-hand member pane instead of the main column.
    /// Live keyboard focus (`containsFirstResponder`) takes priority over the last-interacted fallback so
    /// returning to the main column never keeps routing shortcuts (e.g. ⌘D) to the right pane.
    var isPaneActive: Bool {
        SwarmRouting.isPaneActive(
            hasPaneMember: paneMember != nil,
            split: split,
            drawerIsSwarm: drawer == .swarm,
            showPane: showPane,
            rootFirstResponder: rootHost.webView.containsFirstResponder,
            paneFirstResponder: loadedPaneHost?.webView.containsFirstResponder == true,
            paneFocused: keys.paneFocused
        )
    }

    /// The conversation currently targeted by keyboard shortcuts (main column or active right member pane).
    var focusedSessionID: String? {
        isPaneActive ? paneMember : active
    }

    /// True while any floating selection Reply capsule or region-capture overlay is active in this window.
    var hasActiveInlineReply: Bool {
        keys.inlineReplyOpenCount > 0
            || !keys.inlineReplyHandles.isEmpty
            || keys.previewCapturingRegion
            || rootHost.selectionAnchor.current != nil
            || loadedPaneHost?.selectionAnchor.current != nil
            || loadedArtifactHost?.inner.selectionAnchor.current != nil
    }

    /// Routes `⌘D` (`Cmd.voice`) to the foreground inline `Reply` capsule whenever one is visible,
    /// falling back to the active main or right-pane composer otherwise. Never starts background
    /// composer recording when a modal, popover, palette, overlay, or full-width pane blocks input.
    func toggleVoiceShortcut(model: AppModel) {
        let resolution = resolveVoiceShortcutResolution(model: model, allowActiveRecording: true)
        if let target = resolution.target {
            switch target {
            case .inlineReply:
                (activeRecordingInlineReplyHandle ?? activeInlineReplyHandle(forModal: resolution.isModal))?.toggleVoice()
            case .mainComposer:
                rootHost.sendCommand("toggleVoice")
            case .paneComposer:
                loadedPaneHost?.sendCommand("toggleVoice")
            }
            return
        }
        // Only stop an already-active recording when foreground routing is blocked; never broadcast
        // `.voice` to start a new recording under a modal sheet, popover, palette, or overlay.
        if isVoiceRecording {
            if let inline = activeRecordingInlineReplyHandle, inline.isRecording() {
                inline.stopVoice(false)
            } else if let pane = loadedPaneHost, pane.isVoiceRecording {
                pane.sendCommand("voiceEnter")
            } else if rootHost.isVoiceRecording {
                rootHost.sendCommand("voiceEnter")
            }
        }
    }

    func resolveVoiceShortcutTarget(
        model: AppModel,
        allowActiveRecording: Bool = false
    ) -> VoiceShortcutTarget? {
        resolveVoiceShortcutResolution(model: model, allowActiveRecording: allowActiveRecording).target
    }

    private func resolveVoiceShortcutResolution(
        model: AppModel,
        allowActiveRecording: Bool
    ) -> (target: VoiceShortcutTarget?, isModal: Bool) {
#if os(macOS)
        return resolveMacVoiceShortcutResolution(
            model: model,
            window: rootHost.webView.window ?? loadedPaneHost?.webView.window,
            allowActiveRecording: allowActiveRecording
        )
#else
        let hasModalOrSheet = keys.dismissPreview != nil || Self.activeIOSPresentedViewController(in: self) != nil
        let mainCanVoice = (rootHost.composer?.canStartVoice == true)
            || (allowActiveRecording && rootHost.composer?.isRecording == true)
        let paneCanVoice = (loadedPaneHost?.composer?.canStartVoice == true)
            || (allowActiveRecording && loadedPaneHost?.composer?.isRecording == true)
        let target = SwarmRouting.voiceShortcutTarget(
            hasModalInlineReply: modalInlineReplyHandle != nil,
            hasMainInlineReply: mainInlineReplyHandle != nil,
            hasPaneInlineReply: paneInlineReplyHandle != nil,
            hasActiveChat: active != nil,
            hasPage: page != nil,
            isWindowKey: true,
            hasModalOrSheet: hasModalOrSheet,
            hasPopover: false,
            hasPalette: keys.palette != nil,
            hasOverlay: hasOverlayOpen(model: model),
            inDefaultRunLoopMode: true,
            isPaneActive: isPaneActive,
            paneVisible: isRightPaneVisible,
            paneCoversMain: !split || paneCoversMain,
            hasPaneMember: paneMember != nil,
            mainCanVoice: mainCanVoice,
            paneCanVoice: paneCanVoice
        )
        return (target, hasModalOrSheet)
#endif
    }

#if os(macOS)
    func resolveMacVoiceShortcutTarget(
        model: AppModel,
        window: NSWindow?,
        allowActiveRecording: Bool
    ) -> VoiceShortcutTarget? {
        resolveMacVoiceShortcutResolution(
            model: model,
            window: window,
            allowActiveRecording: allowActiveRecording
        ).target
    }

    private func resolveMacVoiceShortcutResolution(
        model: AppModel,
        window: NSWindow?,
        allowActiveRecording: Bool
    ) -> (target: VoiceShortcutTarget?, isModal: Bool) {
        let isWindowKey: Bool
        let hasModalOrSheet: Bool
        let hasPopover: Bool
        if let window {
            isWindowKey = window.isKeyWindow || window.attachedSheet?.isKeyWindow == true
            hasModalOrSheet = window.attachedSheet != nil
                || NSApp.modalWindow != nil
                || MacWindows.frontmostModal(for: window) != nil
                || keys.dismissPreview != nil
            hasPopover = ModelPickerPresenter.hasShownPopover(in: window)
        } else {
            isWindowKey = true
            hasModalOrSheet = keys.dismissPreview != nil
            hasPopover = false
        }
        let mainCanVoice = (rootHost.composer?.canStartVoice == true)
            || (allowActiveRecording && rootHost.composer?.isRecording == true)
        let paneCanVoice = (loadedPaneHost?.composer?.canStartVoice == true)
            || (allowActiveRecording && loadedPaneHost?.composer?.isRecording == true)
        let target = SwarmRouting.voiceShortcutTarget(
            hasModalInlineReply: modalInlineReplyHandle != nil,
            hasMainInlineReply: mainInlineReplyHandle != nil,
            hasPaneInlineReply: paneInlineReplyHandle != nil,
            hasActiveChat: active != nil,
            hasPage: page != nil,
            isWindowKey: isWindowKey,
            hasModalOrSheet: hasModalOrSheet,
            hasPopover: hasPopover,
            hasPalette: keys.palette != nil,
            hasOverlay: hasOverlayOpen(model: model),
            inDefaultRunLoopMode: SwarmRouting.allowsVoiceShortcutRunLoop(
                mode: RunLoop.current.currentMode,
                isMenuTracking: MacKeyMonitor.isMenuTracking
            ),
            isPaneActive: isPaneActive,
            paneVisible: isRightPaneVisible,
            paneCoversMain: !split || paneCoversMain,
            hasPaneMember: paneMember != nil,
            mainCanVoice: mainCanVoice,
            paneCanVoice: paneCanVoice
        )
        return (target, hasModalOrSheet)
    }

    func resolveMacSpaceHoldContext(model: AppModel, eventWindow: NSWindow) -> MacSpaceHoldMonitor.Context {
        let hostWindow = eventWindow.sheetParent ?? eventWindow
        let paneIsDesktop: Bool = {
            guard isRightPaneVisible else { return false }
            if case .desktop = pane { return true }
            return false
        }()
        let responder = MacKeyMonitor.classifySpaceHoldResponder(
            in: eventWindow,
            paneIsDesktop: paneIsDesktop,
            rootWebView: rootHost.webView,
            paneWebView: loadedPaneHost?.webView,
            artifactWebView: loadedArtifactHost?.inner.webView,
            rootComposer: rootHost.composer,
            paneComposer: loadedPaneHost?.composer
        )
        let resolution = resolveMacVoiceShortcutResolution(model: model, window: hostWindow, allowActiveRecording: false)
        let textView: NSTextView? = (responder == .emptyInlineReply || responder == .emptyComposer)
            ? (eventWindow.firstResponder as? NSTextView)
            : nil
        let webView: SwarmWebView? = {
            guard responder == .passiveSwarmWebView, let view = eventWindow.firstResponder as? NSView else { return nil }
            var cursor: NSView? = view
            while let current = cursor {
                if let swarmWeb = current as? SwarmWebView { return swarmWeb }
                cursor = current.superview
            }
            return nil
        }()
        return MacSpaceHoldMonitor.Context(
            responder: responder,
            target: resolution.target,
            isModal: resolution.isModal,
            voiceAlreadyActive: hasActiveVoiceSession,
            textView: textView,
            webView: webView
        )
    }

    @discardableResult
    func startHoldVoice(target: VoiceShortcutTarget, forModal: Bool) -> Bool {
        switch target {
        case .inlineReply:
            guard let handle = activeInlineReplyHandle(forModal: forModal) else { return false }
            handle.startVoice()
            return handle.isActive()
        case .mainComposer:
            guard rootHost.composer?.canStartVoice == true else { return false }
            rootHost.sendCommand("startHoldVoice")
            return rootHost.composer?.isRecording == true || rootHost.isVoiceRecording
        case .paneComposer:
            guard let pane = loadedPaneHost, pane.composer?.canStartVoice == true else { return false }
            pane.sendCommand("startHoldVoice")
            return pane.composer?.isRecording == true || pane.isVoiceRecording
        }
    }

    func stopHoldVoice(target: VoiceShortcutTarget, forModal: Bool) {
        switch target {
        case .inlineReply:
            (activeRecordingInlineReplyHandle ?? activeInlineReplyHandle(forModal: forModal))?.stopVoice(false)
        case .mainComposer:
            rootHost.sendCommand("stopHoldVoice")
        case .paneComposer:
            loadedPaneHost?.sendCommand("stopHoldVoice")
        }
    }

    func commitHoldVoice(target: VoiceShortcutTarget, forModal: Bool) {
        switch target {
        case .inlineReply:
            (activeRecordingInlineReplyHandle ?? activeInlineReplyHandle(forModal: forModal))?.stopVoice(true)
        case .mainComposer:
            rootHost.sendCommand("voiceEnter")
        case .paneComposer:
            loadedPaneHost?.sendCommand("voiceEnter")
        }
    }

    func cancelHoldVoice(target: VoiceShortcutTarget, forModal: Bool) {
        switch target {
        case .inlineReply:
            (activeRecordingInlineReplyHandle ?? activeInlineReplyHandle(forModal: forModal))?.cancelVoice()
        case .mainComposer:
            rootHost.sendCommand("voiceCancel")
        case .paneComposer:
            loadedPaneHost?.sendCommand("voiceCancel")
        }
    }
#endif

    /// True while a sheet, prompt, alert, or top-level modal overlay managed by `KeyboardHost` is open.
    func hasOverlayOpen(model: AppModel) -> Bool {
        var open = keys.picking != nil
            || keys.renaming != nil
            || keys.archiveError != nil
            || model.actionError != nil
            || model.settingsPresented(in: self)
            || model.bugDraft != nil
#if os(macOS)
        open = open || step != nil
#endif
        return open
    }

    /// Submits the active visible composer when it holds sendable draft content (text, inline Reply
    /// annotations, or attachments) and no other input, modal, or interactive surface owns Return.
    @discardableResult
    func handleUnfocusedEnter(model: AppModel, from sourceView: PlatformView? = nil, checkResponder: Bool = false) -> Bool {
#if os(macOS)
        let window = sourceView?.window ?? rootHost.webView.window ?? loadedPaneHost?.webView.window
        guard let window else { return false }
        return handleMacUnfocusedEnter(model: model, window: window, checkResponder: checkResponder)
#else
        let hasModalOrSheet = keys.dismissPreview != nil || Self.activeIOSPresentedViewController(in: self) != nil
        let target = SwarmRouting.unfocusedEnterTarget(
            hasActiveChat: active != nil,
            hasPage: page != nil,
            isWindowKey: true,
            hasModalOrSheet: hasModalOrSheet,
            hasPalette: keys.palette != nil,
            hasOverlay: hasOverlayOpen(model: model),
            hasInlineReply: hasActiveInlineReply,
            isVoiceRecording: isVoiceRecording,
            inDefaultRunLoopMode: true,
            responder: .passive,
            isPaneActive: isPaneActive,
            paneVisible: isRightPaneVisible,
            paneCoversMain: !split || paneCoversMain,
            hasPaneMember: paneMember != nil,
            mainCanSend: rootHost.composer?.canHandleUnfocusedEnter == true,
            paneCanSend: loadedPaneHost?.composer?.canHandleUnfocusedEnter == true
        )
        switch target {
        case .main: return rootHost.composer?.handleUnfocusedEnter() ?? false
        case .pane: return loadedPaneHost?.composer?.handleUnfocusedEnter() ?? false
        case nil: return false
        }
#endif
    }

#if !os(macOS)
    static func activeIOSPresentedViewController(in nav: Nav?) -> UIViewController? {
        // Several Stage Manager scenes can each have a key window. Never close
        // a sheet in a sibling just because its scene happened to appear first.
        let window = nav?.rootHost.webView.window ?? nav?.loadedPaneHost?.webView.window
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
            .filter { $0.activationState == .foregroundActive }
        let scene = window?.windowScene ?? (scenes.count == 1 ? scenes.first : nil)
        let keyWindow = scene?.windows.first(where: \.isKeyWindow) ?? window
        var top = keyWindow?.rootViewController
        guard top?.presentedViewController != nil else { return nil }
        while let next = top?.presentedViewController { top = next }
        return top
    }
#endif

#if os(macOS)
    @discardableResult
    func handleMacUnfocusedEnter(model: AppModel, window: NSWindow, checkResponder: Bool) -> Bool {
        guard Prefs.bool(Prefs.unfocusedEnterToSend, default: SettingsDefaults.unfocusedEnterToSend) else {
            return false
        }
        let hasModalOrSheet = window.attachedSheet != nil
            || NSApp.modalWindow != nil
            || MacWindows.frontmostModal(for: window) != nil
            || ModelPickerPresenter.hasShownPopover(in: window)
            || keys.dismissPreview != nil
        let paneIsDesktop: Bool = {
            guard isRightPaneVisible else { return false }
            if case .desktop = pane { return true }
            return false
        }()
        let responder: UnfocusedEnterResponder = checkResponder
            ? MacKeyMonitor.classifyUnfocusedEnterResponder(
                in: window,
                paneIsDesktop: paneIsDesktop,
                rootWebView: rootHost.webView,
                rootComposer: rootHost.composer
            )
            : .passive
        let target = SwarmRouting.unfocusedEnterTarget(
            hasActiveChat: active != nil,
            hasPage: page != nil,
            isWindowKey: window.isKeyWindow,
            hasModalOrSheet: hasModalOrSheet,
            hasPalette: keys.palette != nil,
            hasOverlay: hasOverlayOpen(model: model),
            hasInlineReply: hasActiveInlineReply,
            isVoiceRecording: isVoiceRecording,
            inDefaultRunLoopMode: SwarmRouting.allowsUnfocusedEnterRunLoop(
                mode: RunLoop.current.currentMode,
                isMenuTracking: MacKeyMonitor.isMenuTracking
            ),
            responder: responder,
            isPaneActive: isPaneActive,
            paneVisible: isRightPaneVisible,
            paneCoversMain: !split || paneCoversMain,
            hasPaneMember: paneMember != nil,
            mainCanSend: rootHost.composer?.canHandleUnfocusedEnter == true,
            paneCanSend: loadedPaneHost?.composer?.canHandleUnfocusedEnter == true
        )
        switch target {
        case .main: return rootHost.composer?.handleUnfocusedEnter() ?? false
        case .pane: return loadedPaneHost?.composer?.handleUnfocusedEnter() ?? false
        case nil: return false
        }
    }
#endif

    /// Capture the target at invocation and navigate away immediately so archiving an open chat
    /// responds with zero wait; `archiveAgent` rolls back the sidebar row and reports an error on failure.
    func archive(_ id: String, model: AppModel) {
        guard id != model.homeSessionID, !model.archivedSessions.contains(id),
              !AgentFacts(id: id, model: model).isSubagent,
              !keys.unarchiving.contains(id),
              keys.archiving.insert(id).inserted else { return }
        let facts = AgentFacts(id: id, model: model)
        let summary = model.summary(id)
        let detailState = model.details.peek(id)?.state
        let promoted = model.isPinnedTopLevel(id)
            ? (model.childrenByHostID[id] ?? []).map {
                ArchiveUndoSnapshot.PromotedChildState(id: $0.id, previousOrder: $0.pinOrder)
            }
            : []
        let snapshot = ArchiveUndoSnapshot(
            id: id,
            title: facts.name,
            previousPin: facts.pinState,
            previousPinOrder: summary?.pinOrder ?? detailState?.pinOrder,
            previousPinFolded: model.isFolded(id),
            promotedChildren: promoted,
            wasOpenInMain: current == id,
            wasOpenInPane: pane == .member(id) || agentPane == .member(id),
            originScopeID: current,
            archivedAt: Date().timeIntervalSince1970
        )

        Haptics.interrupt()
        pruneArchivedSession(id)
        if current == id {
            home()
        } else if pane == .member(id) {
            pane = .members
        } else if agentPane == .member(id) {
            agentPane = .members
        }

        let token = keys.registerArchiveUndo(snapshot)
        registerArchiveUndoInManager(token: token, snapshot: snapshot, model: model)

        let archiveTask = model.startArchiveAgent(id)
        Task {
            defer { keys.archiving.remove(id) }
            if let error = await archiveTask.value {
                keys.invalidateArchiveUndo(sessionID: id)
                Haptics.error()
                keys.archiveError = error
            }
        }
    }

    private func registerArchiveUndoInManager(token: UUID, snapshot: ArchiveUndoSnapshot, model: AppModel) {
        guard let manager = keys.undo else { return }
        manager.registerUndo(withTarget: keys.archiveUndoTarget) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self, self.keys.consumeArchiveUndo(token: token, allowRedo: true) else { return }
                // Synchronous registration while `manager.isUndoing == true` places redo on the Redo stack.
                self.registerArchiveRedoInManager(token: token, snapshot: snapshot, model: model)
                self.undoArchive(snapshot, model: model)
            }
        }
        manager.setActionName("Archive".localized)
    }

    private func registerArchiveRedoInManager(token: UUID, snapshot: ArchiveUndoSnapshot, model: AppModel) {
        guard let manager = keys.undo else { return }
        manager.registerUndo(withTarget: keys.archiveUndoTarget) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self, self.keys.consumeArchiveRedo(token: token) else { return }
                // Synchronous registration while `manager.isRedoing == true` restores the Undo stack entry.
                self.registerArchiveUndoInManager(token: token, snapshot: snapshot, model: model)
                self.performRedoArchive(snapshot, token: token, model: model)
            }
        }
        manager.setActionName("Archive".localized)
    }

    private func performRedoArchive(_ snapshot: ArchiveUndoSnapshot, token: UUID, model: AppModel) {
        let id = snapshot.id
        guard id != model.homeSessionID, !model.archivedSessions.contains(id),
              keys.archiving.insert(id).inserted else { return }
        Haptics.interrupt()
        pruneArchivedSession(id)
        if current == id {
            home()
        } else if pane == .member(id) {
            pane = .members
        } else if agentPane == .member(id) {
            agentPane = .members
        }
        keys.showArchiveUndoToast(token: token, snapshot: snapshot)
        let archiveTask = model.startArchiveAgent(id)
        Task {
            defer { keys.archiving.remove(id) }
            if let error = await archiveTask.value {
                keys.invalidateArchiveUndo(sessionID: id)
                Haptics.error()
                keys.archiveError = error
            }
        }
    }

    func triggerToastUndo(_ notice: Keys.ArchiveUndoNotice, model: AppModel) {
        guard keys.consumeArchiveUndo(token: notice.token, allowRedo: false) else { return }
        undoArchive(notice.snapshot, model: model)
    }

    func undoArchive(_ snapshot: ArchiveUndoSnapshot, model: AppModel) {
        let id = snapshot.id
        guard model.archivedSessions.contains(id) || model.archiveTasks[id] != nil else { return }
        guard keys.unarchiving.insert(id).inserted else { return }
        Task {
            defer { keys.unarchiving.remove(id) }
            do {
                let restored = try await model.undoArchive(snapshot)
                guard restored else { return }
                Haptics.success()
                if snapshot.wasOpenInMain {
                    openInMain(id)
                } else if snapshot.wasOpenInPane,
                          current != id,
                          current == snapshot.originScopeID,
                          pane == .members {
                    pane = .member(id)
                }
            } catch {
                keys.invalidateArchiveUndo(sessionID: id)
                Haptics.error()
                model.reportActionError(title: "Unarchive Failed", error: error)
            }
        }
    }

    func unarchive(_ id: String, model: AppModel) {
        keys.invalidateArchiveUndo(sessionID: id)
        guard keys.unarchiving.insert(id).inserted else { return }
        Task {
            defer { keys.unarchiving.remove(id) }
            do {
                try await model.unarchiveAgent(id)
                Haptics.success()
            } catch {
                Haptics.error()
                model.reportActionError(title: "Unarchive Failed", error: error)
            }
        }
    }

    /// The sidebar's pure 2-level pin tree order as `ThreadsView` draws it: each top-level pinned
    /// agent followed by its pinned children (skipped when `skipFolded` and the host is folded).
    func order(_ model: AppModel, skipFolded: Bool = true) -> [String] {
        [model.homeSessionID].compactMap { $0 } + model.sidebarRoots.flatMap { host in
            let kids = (model.sidebarChildren[host.id] ?? []).map(\.id)
            let expanded = !skipFolded || SidebarFolds.isExpanded(folded: model.isFolded(host.id), searching: false)
            return [host.id] + SidebarFolds.shownChildren(kids, expanded: expanded)
        }
    }

    private func openEntry(_ id: String, _ model: AppModel) {
        open(id)
    }

    func openWaiting(_ id: String) {
        open(id)
        keys.waitingSession = resolvedSessionID(id)
    }

    func nextAttention(_ model: AppModel, waiting: Bool) -> String? {
        let ids = order(model)
        let start = focusedSessionID.flatMap { ids.firstIndex(of: $0) }.map { $0 + 1 } ?? 0
        for id in ids.dropFirst(start) + ids.prefix(start) where id != focusedSessionID {
            guard !model.archivedSessions.contains(id) else { continue }
            if waiting ? model.agentState(id) == .asking : model.listed[id].map(model.isUnread) == true { return id }
        }
        guard waiting, let active else { return nil }
        return model.peers(for: active).first {
            !$0.isSubagent && $0.session != nil && $0.session != focusedSessionID
                && !model.archivedSessions.contains($0.session ?? "") && model.agentState($0) == .asking
        }?.session
    }

    func stepChat(_ by: Int, _ model: AppModel) {
        let ids = order(model)
        guard !ids.isEmpty else { return }
        guard let current, let i = ids.firstIndex(of: current) else {
            return openEntry(by > 0 ? ids[0] : ids[ids.count - 1], model)
        }
        openEntry(ids[(i + by + ids.count) % ids.count], model)
    }

    func chat(_ n: Int, _ model: AppModel) {
        let ids = order(model)
        if n < ids.count { openEntry(ids[n], model) }
    }

    /// True when the right pane is visible and holds keyboard/pointer focus for Back/Forward routing.
    var isRightPaneVisible: Bool {
        (split ? (showPane && page == nil && active != nil) : drawer == .swarm)
    }

    var isRightPaneFocused: Bool {
        guard isRightPaneVisible else { return false }
        if !split { return true }
        if paneCoversMain { return true }
        if rootHost.webView.containsFirstResponder { return false }
        if loadedPaneHost?.webView.containsFirstResponder == true { return true }
        if loadedArtifactHost?.inner.webView.containsFirstResponder == true { return true }
        return keys.paneFocused
    }

    var canGoBack: Bool {
        if isRightPaneVisible && (!split || paneCoversMain) {
            return canGoBackActiveWeb || canGoBackPane
        }
        return canGoBackMain || (isRightPaneVisible && (canGoBackActiveWeb || canGoBackPane))
    }

    var canGoForward: Bool {
        if isRightPaneVisible && (!split || paneCoversMain) {
            return canGoForwardActiveWeb || canGoForwardPane
        }
        return canGoForwardMain || (isRightPaneVisible && (canGoForwardActiveWeb || canGoForwardPane))
    }

    func goBack(model: AppModel? = nil) {
        if isRightPaneFocused {
            if goBackActiveWeb() { return }
            if canGoBackPane { goBackPane(); return }
            if split, !paneCoversMain, canGoBackMain { goBackMain(model: model) }
            return
        }
        if canGoBackMain {
            goBackMain(model: model)
            return
        }
        if isRightPaneVisible {
            if goBackActiveWeb() { return }
            if canGoBackPane { goBackPane() }
        }
    }

    func goForward(model: AppModel? = nil) {
        if isRightPaneFocused {
            if goForwardActiveWeb() { return }
            if canGoForwardPane { goForwardPane(); return }
            if split, !paneCoversMain, canGoForwardMain { goForwardMain(model: model) }
            return
        }
        if canGoForwardMain {
            goForwardMain(model: model)
            return
        }
        if isRightPaneVisible {
            if goForwardActiveWeb() { return }
            if canGoForwardPane { goForwardPane() }
        }
    }

    /// Interacted peers of the active conversation, for `⌥⌘1…9` and `⌥⌘↑/↓`.
    func crew(_ model: AppModel) -> [String] {
        guard let id = active else { return [] }
        return model.peers(for: id).filter { !$0.isSubagent }.compactMap(\.session)
    }

    func member(_ n: Int, _ model: AppModel) {
        let crew = crew(model)
        if n < crew.count {
            open(crew[n])
            keys.memberCycle = (crew, n)
        }
    }

    func stepMember(_ by: Int, _ model: AppModel) {
        // Keep cycling through the original peer list as the main conversation changes.
        let crew = keys.memberCycle?.ids ?? crew(model)
        guard !crew.isEmpty else { return }
        let i = keys.memberCycle?.index ?? focusedSessionID.flatMap { crew.firstIndex(of: $0) } ?? -1
        let next = i < 0 ? (by > 0 ? 0 : crew.count - 1) : (i + by + crew.count) % crew.count
        open(crew[next])
        keys.memberCycle = (crew, next)
    }

    func organize(_ id: String, _ change: [String: Any], undo: [String: Any], name: String, _ model: AppModel) {
        let manager = keys.undo
        Task { await model.organize(id, change) }
        manager?.registerUndo(withTarget: self) { nav in
            Task { @MainActor in nav.organize(id, undo, undo: change, name: name, model) }
        }
        manager?.setActionName(name)
    }
}

// MARK: Menu bar

private struct MainHistoryMenu: View {
    let nav: Nav

    var body: some View {
        let history = nav.mainHistory
        Menu("Main History") {
            ForEach(history.entries.indices.reversed(), id: \.self) { index in
                let entry = history.entries[index]
                Button {
                    nav.selectMainHistory(index: index, entry: entry)
                } label: {
                    Label(nav.mainHistoryTitle(entry), systemImage: index == history.index ? "checkmark" :
                            index < history.index ? "arrow.backward" : "arrow.forward")
                }
                .disabled(index == history.index)
            }
        }
        .disabled(history.entries.count < 2)
    }
}

struct SwarmCommands: Commands {
    let model: AppModel
    @FocusedValue(Nav.self) private var nav
    @Environment(\.settingsOpener) private var openWindow
#if os(macOS)
    @Environment(\.openWindow) private var openChatWindow
#endif

    var body: some Commands {
        // Remove default system groups whose shortcuts collide with Agentix's own:
        // - Format would take ⌘B, ⌘I and ⌘U
        // - Save/Close would take ⌘W (bypassing sheets/subpages) and ⌘S (Wiki editor save)
        // - Print would take ⌘P (Command Center)
        // - Keep Search Chats on ⌘F and expose document search on ⇧⌘F.
        CommandGroup(replacing: .textFormatting) {}
#if os(macOS)
        CommandGroup(replacing: .saveItem) {
            // Not through `item`: ⌘W must stay enabled in Settings, modal sheets, and chats without
            // an open subpage so AppKit never swallows it on a disabled menu item.
            Button(macCloseTitle) {
                MacWindows.performClose(model: model, openSettings: openWindow)
            }
            .keyboardShortcut("w", modifiers: .command)
            Button("Close Window") {
                MacWindows.performCloseWindow()
            }
            .keyboardShortcut("w", modifiers: [.command, .shift])
        }
#else
        CommandGroup(replacing: .saveItem) {
            // Always enabled on iOS/iPadOS so presented sheets, Command Center, archive members,
            // right-pane subpages, and an open split pane respond cleanly to layered ⌘W.
            Button(iosCloseTitle) {
                performIOSClose()
            }
            .keyboardShortcut("w", modifiers: .command)
        }
#endif
        CommandGroup(replacing: .printItem) {}
        CommandGroup(replacing: .textEditing) {
            Menu("Find") {
                item(Cmd.find)
                item(Cmd.findNext)
                item(Cmd.findPrevious)
                item(Cmd.findSelection)
                item(Cmd.findJump)
            }
        }
#if os(iOS)
        // The Mac's Settings scene brings its own Settings… (⌘,).
        CommandGroup(replacing: .appSettings) {
            // Not through `item`: Settings opens with no chat window in front too.
            Button("Settings…") { model.openSettings(SettingsOpener(sceneID: nav?.sceneID)) }
                .keyboardShortcut(",", modifiers: .command)
        }
#endif
        CommandGroup(replacing: .newItem) {
            item(Cmd.goToEverything)
#if os(macOS)
            // File → New Window must also work when Settings is the only window left.
            Button(Cmd.newWindow.title) {
                openChatWindow(id: MacWindows.mainWindowID, value: WindowLaunch())
            }
            .keyboardShortcut(Cmd.newWindow.key.map { KeyboardShortcut($0, modifiers: Cmd.newWindow.modifiers) })
#else
            if Idiom.current == .pad && UIApplication.shared.supportsMultipleScenes {
                item(Cmd.newWindow)
                item(Cmd.detach)
            }
#endif
            item(Cmd.commandCenter)
            item(Cmd.searchMessages)
            item(Cmd.showCommands)
            item(Cmd.goToAgent)
            Divider()
            item(Cmd.attach)
            item(Cmd.voice)
        }
        CommandGroup(replacing: .help) {
            item(Cmd.shortcuts)
            Button("Setup Assistant…") {
                model.onboardingOpenedManually = true
                model.showOnboarding = true
            }
            // Not through `item`: Report a Bug works even from Settings or with no chat window focused.
            Button(Cmd.reportBug.title) {
                BugReport.begin(model: model, nav: nav)
            }
            .keyboardShortcut("b", modifiers: [.command, .shift])
        }
        CommandGroup(replacing: .sidebar) {
            item(Cmd.refresh)
            item(Cmd.chatList)
            item(Cmd.searchChats)
            item(Cmd.members)
            Divider()
            item(Cmd.zoomIn)
            item(Cmd.zoomOut)
            item(Cmd.zoomReset)
            Divider()
            item(Cmd.memory)
            item(Cmd.environment)
            item(Cmd.channels)
        }
        CommandMenu("Chat") {
            item(Cmd.back)
            item(Cmd.forward)
            if let nav { MainHistoryMenu(nav: nav) }
            item(Cmd.nextChat)
            item(Cmd.previousChat)
            Menu("Go to Chat") {
                ForEach(1..<10) { n in
                    Button("Chat \(n)") { nav?.chat(n - 1, model) }
                        .keyboardShortcut(KeyEquivalent(Character("\(n)")), modifiers: .command)
                }
            }
            .disabled(nav == nil)
            Divider()
            item(Cmd.nextUnread)
            item(Cmd.nextWaiting)
            item(Cmd.toggleUnread)
            item(Cmd.pin)
            item(Cmd.pinUnder)
            item(Cmd.rename)
            item(Cmd.changeModel)
            item(Cmd.copyID)
            item(Cmd.recycle)
            Divider()
            item(Cmd.archive).help(archiveMenuHelp)
            item(Cmd.archivedAgents)
        }
        // Named "Agents": on Mac Catalyst a CommandMenu sharing the app's name collides with the
        // application menu and drops both this menu and Settings… (⌘,).
        CommandMenu("Agents") {
            Menu("Go to Member") {
                ForEach(1..<10) { n in
                    Button("Member \(n)") { nav?.member(n - 1, model) }
                        .keyboardShortcut(KeyEquivalent(Character("\(n)")), modifiers: [.command, .option])
                }
            }
            .disabled(nav.map { !Cmd.nextMember.needs(context($0)) } ?? true)
            item(Cmd.nextMember)
            item(Cmd.previousMember)
            Divider()
            item(Cmd.newTab)
            item(Cmd.editWebAddress)
            item(Cmd.desktop)
            item(Cmd.queue)
            item(Cmd.messageBox)
            item(Cmd.stop)
        }
#if os(macOS)
        CommandGroup(after: .windowList) {
            item(Cmd.detach)
            Button("Show Main Window") {
                MacWindows.bringChatWindowToFront()
            }
        }
#endif
    }

#if os(macOS)
    private var macCloseTitle: String {
        if let target = MacWindows.activeCloseTarget,
           !ModelPickerPresenter.hasShownPopover(in: target),
           MacWindows.frontmostModal(for: target) == nil,
           let chatNav = MacWindows.nav(for: target),
           chatNav.keys.palette == nil,
           Cmd.closeTab.needs(context(chatNav)) {
            return Cmd.closeTab.title
        }
        return "Close"
    }
#else
    private func activeIOSPresentedViewController() -> UIViewController? {
        Nav.activeIOSPresentedViewController(in: nav)
    }

    private func iosCloseDecision() -> IOSCloseAction? {
        let hasSwiftUIModal = nav?.keys.dismissPreview != nil
            || model.settingsPresented(in: nav)
            || model.bugDraft != nil
            || nav?.keys.picking != nil
            || nav?.keys.renaming != nil
            || nav?.keys.archiveError != nil
            || model.actionError != nil
        let hasModal = hasSwiftUIModal || activeIOSPresentedViewController() != nil
        let hasPalette = nav?.keys.palette != nil
        let hasSubpage: Bool = {
            guard let nav else { return false }
            let paneVisible = nav.split ? nav.showPane : (nav.drawer == .swarm)
            if paneVisible, nav.activeFileBack != nil { return true }
            if Cmd.closeTab.needs(context(nav)) { return true }
            if !nav.split, nav.drawer == .swarm, nav.pane != .members { return true }
            return false
        }()
        let hasOpenPane: Bool = {
            guard let nav else { return false }
            if nav.split { return nav.showPane && nav.active != nil && nav.page == nil }
            return nav.drawer != .none
        }()
        return SwarmRouting.iosCloseAction(
            hasModal: hasModal,
            hasPalette: hasPalette,
            hasSubpage: hasSubpage,
            hasOpenPane: hasOpenPane
        )
    }

    private var iosCloseTitle: String {
        switch iosCloseDecision() {
        case .closeSubpage: return Cmd.closeTab.title
        case .closePane: return "Close Pane"
        default: return "Close"
        }
    }

    private func performIOSClose() {
        guard let action = iosCloseDecision() else { return }
        switch action {
        case .dismissModal:
            // BugReportPresenter sits in its own overlay window above every sheet.
            if model.bugDraft != nil {
                model.bugDraft = nil
                return
            }
            // Dismiss nested/stacked modals (e.g. ShareLink over MediaPreviewSheet or sub-sheet
            // over AgentCardSheet) top-down before closing the underlying SwiftUI sheet.
            if let topVC = activeIOSPresentedViewController(),
               topVC.presentingViewController?.presentingViewController != nil {
                topVC.dismiss(animated: true)
                return
            }
            if let dismiss = nav?.keys.dismissPreview {
                dismiss()
            } else if model.settingsPresented(in: nav) {
                model.showSettings = false
            } else if nav?.keys.picking != nil {
                nav?.keys.picking = nil
            } else if nav?.keys.renaming != nil {
                nav?.keys.renaming = nil
            } else if nav?.keys.archiveError != nil {
                nav?.keys.archiveError = nil
            } else if model.actionError != nil {
                model.actionError = nil
            } else if let vc = activeIOSPresentedViewController() {
                vc.dismiss(animated: true)
            }
        case .dismissPalette:
            if nav?.keys.palette != nil {
                nav?.keys.palette = nil
                nav?.keys.paletteStep = nil
            }
        case .closeSubpage:
            guard let nav else { return }
            if let back = nav.activeFileBack, back() { return }
            if !nav.split && nav.drawer == .swarm {
                nav.phoneBack()
                return
            }
            _ = Cmd.closeTab.run(context(nav))
        case .closePane:
            guard let nav else { return }
            if nav.split && nav.showPane {
                nav.togglePane()
            } else if !nav.split && nav.drawer != .none {
                withAnimation(Nav.slide) { nav.drawer = .none }
            }
        }
    }
#endif

    private var archiveMenuHelp: String {
        guard let target = nav?.focusedSessionID else { return Cmd.archiveHint }
        return model.archivedSessions.contains(target) ? Cmd.unarchiveHint : Cmd.archiveHint
    }

    /// The menu bar acts on the conversation the keyboard is in.
    private func context(_ nav: Nav) -> CommandContext {
        CommandContext(nav: nav, model: model, openWindow: openWindow, target: nav.focusedSessionID)
    }

    /// A command's menu item. A command that needs more (a name, a model) opens the command center there.
    private func item(_ c: AppCommand) -> some View {
        let title = nav.map { c.title(context($0)) } ?? c.title
        return Button(title) {
            guard let nav else { return }
            if let step = c.run(context(nav)) { nav.keys.openPalette(">", step: step) }
        }
        .keyboardShortcut(c.key.map { KeyboardShortcut($0, modifiers: c.modifiers) })
        .disabled(nav.map { !c.needs(context($0)) } ?? true)
    }
}

// MARK: Window-level pieces

/// Only read-only sheets opt in. Wait until the sheet releases first responder
/// before switching chats, including when the sheet belongs to the other pane.
struct PreviewShortcut: ViewModifier {
    let nav: Nav
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss

    func body(content: Content) -> some View {
        content
            .environment(nav)
            .focusedSceneValue(nav)
            .onAppear { nav.keys.dismissPreview = dismiss }
            .onDisappear {
                nav.keys.dismissPreview = nil
                nav.keys.previewViewport = nil
                nav.keys.previewCapturingRegion = false
                guard nav.keys.homeAfterPreview else { return }
                nav.keys.homeAfterPreview = false
                DispatchQueue.main.async { nav.openEverything(model) }
            }
    }
}

/// Hooks a window up to the menu bar, and hosts what the commands open over the whole window.
struct KeyboardHost: ViewModifier {
#if os(macOS)
    @State private var voiceKeys = MacKeyMonitor()
    @State private var unfocusedEnterKeys = MacKeyMonitor()
    @State private var spaceHoldVoice = MacSpaceHoldMonitor()
#endif
    @Environment(AppModel.self) private var model
    @Environment(Nav.self) private var nav
    @Environment(\.undoManager) private var undo
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var name = ""

    func body(content: Content) -> some View {
        let base = overlayAndShortcuts(content)
#if os(macOS)
        let monitored = macMonitors(base)
#else
        let monitored = base
#endif
        return promptsAndFocus(lifecycleObservers(monitored))
    }

    private func overlayAndShortcuts<V: View>(_ content: V) -> some View {
        let keys = nav.keys
        return content
            .focusedSceneValue(nav)
#if os(macOS)
            .sheet(item: Binding(get: { nav.step }, set: { nav.step = $0 })) { step in
                StepSheet(step: step).modifier(PreviewShortcut(nav: nav)).environment(model)
            }
#endif
            .overlay(alignment: nav.showThreads ? .bottom : .top) {
                if let notice = keys.archiveUndo, keys.palette == nil {
                    ArchiveUndoToast(
                        title: notice.snapshot.title,
                        onUndo: { nav.triggerToastUndo(notice, model: model) },
                        onDismiss: { keys.invalidateArchiveUndo(token: notice.token) }
                    )
                    .padding(nav.showThreads ? .bottom : .top, feedbackInset)
                    .transition(.edgeSlide(nav.showThreads ? .bottom : .top, reduceMotion: reduceMotion))
                } else if let notice = keys.feedback.first, keys.palette == nil {
                    ChatToast(center: keys.feedback, notice: notice)
                        .padding(nav.showThreads ? .bottom : .top, feedbackInset)
                        .transition(.edgeSlide(nav.showThreads ? .bottom : .top, reduceMotion: reduceMotion))
                }
            }
            .animation(reduceMotion ? nil : Motion.toast, value: keys.archiveUndo?.id ?? keys.feedback.first?.id)
            .overlay {
                if let request = keys.palette {
                    CommandCenter(request: request, step: keys.paletteStep)
                        .id(request.id)
                        .environment(model)
                        .environment(nav)
                        .transition(reduceMotion
                            ? .opacity
                            : .asymmetric(
                                insertion: .opacity.combined(with: .scale(scale: 0.96, anchor: .top)),
                                removal: .opacity.combined(with: .scale(scale: 0.97, anchor: .top))
                            ))
                }
            }
            .animation(reduceMotion ? nil : Motion.surface, value: keys.palette?.id)
            .background {
                Button("Larger Text (Shift)") {
                    _ = Cmd.zoomIn.run(CommandContext(nav: nav, model: model, openWindow: nil, target: nav.focusedSessionID))
                }
                .keyboardShortcut("+", modifiers: [.command, .shift])
                .hidden()
                if voiceKeysActive {
                    Button("Stop Voice Recording") {
                        nav.finishVoiceWithEnter()
                    }
                    .keyboardShortcut(.return, modifiers: [])
                    .hidden()
                    Button("Cancel Voice Recording") {
                        nav.cancelVoiceWithEscape()
                    }
                    .keyboardShortcut(.escape, modifiers: [])
                    .hidden()
                }
            }
    }

#if os(macOS)
    private func macMonitors<V: View>(_ content: V) -> some View {
        content
            .macWindow { win in
                voiceKeys.window = win
                unfocusedEnterKeys.window = win
                spaceHoldVoice.window = win
                startUnfocusedEnterMonitorIfNeeded()
                startSpaceHoldMonitorIfNeeded()
            }
            .onAppear {
                startUnfocusedEnterMonitorIfNeeded()
                startSpaceHoldMonitorIfNeeded()
            }
            .onChange(of: voiceKeysActive, initial: true) { _, active in
                if active {
                    voiceKeys.startVoice(
                        onReturn: { [weak nav] in nav?.finishVoiceWithEnter() },
                        onEscape: { [weak nav] in nav?.cancelVoiceWithEscape() }
                    )
                } else {
                    voiceKeys.stop()
                }
            }
            .onChange(of: nav.isVoiceRecording) { _, recording in
                if !recording {
                    spaceHoldVoice.notifyExternalVoiceEnded()
                }
            }
            .onChange(of: nav.keys.palette != nil || overlayOpen) { _, covered in
                if covered {
                    spaceHoldVoice.interruptForOverlay()
                }
            }
            .onDisappear {
                voiceKeys.stop()
                unfocusedEnterKeys.stop()
                spaceHoldVoice.stop()
            }
    }
#endif

    private func lifecycleObservers<V: View>(_ content: V) -> some View {
        let keys = nav.keys
        return content
            .onChange(of: undo, initial: true) { _, u in keys.undo = u }
            .onChange(of: model.serverGeneration) { _, _ in
                keys.invalidateAllArchiveUndo()
                keys.feedback.clear()
            }
            .task {
                // Screenshots: `-palette all` (or ">", "@") opens the command center at launch.
                if let prefix = UserDefaults.standard.string(forKey: "palette") {
                    try? await Task.sleep(for: .seconds(1.5))
                    keys.paletteQuery = UserDefaults.standard.string(forKey: "paletteQuery")
                    keys.openPalette(prefix == "all" ? "" : prefix)
                }
            }
            .onChange(of: nav.showPane) { _, shown in
                if !shown { keys.paneFocused = false }
            }
            .onChange(of: nav.pane) { _, pane in
                if case .member = pane {
                    // Keep focus in pane while working inside a member thread.
                } else if !nav.split {
                    keys.paneFocused = false
                }
            }
    }

    private func promptsAndFocus<V: View>(_ content: V) -> some View {
        @Bindable var keys = nav.keys
        return content
            .sheet(isPresented: $keys.showShortcuts) { KeyboardShortcutsSheet() }
            .sheet(item: $keys.draftReview) { request in
                DraftReviewSheet(session: request.session).environment(model)
            }
            .iconPicker($keys.picking)
            .textPrompt("Rename".localized, isPresented: Binding(get: { keys.renaming != nil }, set: { if !$0 { keys.renaming = nil } }),
                        text: $name, placeholder: "Name") {
                let title = name.trimmingCharacters(in: .whitespaces)
                if let id = keys.renaming { Task { await model.organize(id, ["title": title]) } }
            }
            .onChange(of: keys.renaming) { _, id in
                if let id { name = AgentFacts(id: id, model: model).name }
            }
            .alert(activeActionError?.title.localized ?? "Action Failed".localized, isPresented: Binding(
                get: { activeActionError != nil },
                set: {
                    if !$0 {
                        if keys.archiveError != nil { keys.archiveError = nil }
                        else { model.actionError = nil }
                    }
                }
            )) {
                Button("OK") {}
            } message: {
                Text(activeActionError?.message.localized ?? "")
            }
            .onChange(of: keys.palette == nil) { _, closed in
                if closed { returnFocus(unless: paletteSearch) } else { paletteSearch = keys.searchFocus }
            }
            .onChange(of: overlayOpen) { _, open in
                if !open { returnFocus(unless: nil) }
            }
            // An attached keyboard can be reported only after the page asked (at launch, or plugged in
            // later): the cursor goes to the composer then.
            .onReceive(NotificationCenter.default.publisher(for: .GCKeyboardDidConnect)) { _ in
                returnFocus(unless: nil)
            }
    }

    /// Search Chats run from the command center moves the cursor to the list's search field.
    @State private var paletteSearch: Int?

    private var activeActionError: AppModel.ActionError? {
        if let msg = nav.keys.archiveError {
            return AppModel.ActionError(title: "Archive Failed", message: msg)
        }
        return model.actionError
    }

    /// A sheet or prompt over the window (the command center is watched by itself).
    private var overlayOpen: Bool {
        nav.hasOverlayOpen(model: model)
    }

#if os(macOS)
    private func startUnfocusedEnterMonitorIfNeeded() {
        guard unfocusedEnterKeys.window != nil, !unfocusedEnterKeys.isRunning else { return }
        unfocusedEnterKeys.startUnfocusedEnter { [weak nav, weak model] window in
            guard let nav, let model else { return false }
            return nav.handleMacUnfocusedEnter(model: model, window: window, checkResponder: true)
        }
    }

    private func startSpaceHoldMonitorIfNeeded() {
        guard spaceHoldVoice.window != nil, !spaceHoldVoice.isRunning else { return }
        spaceHoldVoice.start(
            resolveContext: { [weak nav, weak model] eventWindow in
                guard let nav, let model else {
                    return MacSpaceHoldMonitor.Context(
                        responder: .blocked,
                        target: nil,
                        isModal: false,
                        voiceAlreadyActive: false,
                        textView: nil,
                        webView: nil
                    )
                }
                return nav.resolveMacSpaceHoldContext(model: model, eventWindow: eventWindow)
            },
            onStartVoice: { [weak nav] target, forModal in
                nav?.startHoldVoice(target: target, forModal: forModal) ?? false
            },
            onStopVoice: { [weak nav] target, forModal in
                nav?.stopHoldVoice(target: target, forModal: forModal)
            },
            onCommitVoice: { [weak nav] target, forModal in
                nav?.commitHoldVoice(target: target, forModal: forModal)
            },
            onCancelVoice: { [weak nav] target, forModal in
                nav?.cancelHoldVoice(target: target, forModal: forModal)
            }
        )
    }
#endif

    private var feedbackInset: CGFloat {
#if os(macOS)
        10
#else
        // Leave the first pinned rows reachable while the phone drawer is open.
        nav.showThreads ? 66 : (nav.split ? 58 : 54)
#endif
    }

    private var voiceKeysActive: Bool {
        nav.isVoiceRecording && nav.keys.palette == nil && !overlayOpen
    }

    /// When the command center, a sheet or a prompt closes, the cursor goes back to the composer
    /// wherever typing needs no on-screen keyboard; its field is still first responder while it fades,
    /// so this goes by what the command did, not by who has the focus now.
    private func returnFocus(unless search: Int?) {
        guard HardwareKeyboard.isConnected else { return }
        DispatchQueue.main.async {
            guard nav.keys.palette == nil, !overlayOpen, nav.activeFinder?.visible != true, search == nil || search == nav.keys.searchFocus else { return }
            nav.keys.send(.focus)
        }
    }
}

#if os(macOS)
/// Catches unmodified Return / numpad Enter and Escape before the focused view while voice
/// recording is active: the composer gave up focus when recording started, so these keys would
/// otherwise go to whatever view has the focus now. Installed only while recording is active.
@MainActor
private extension MacKeyMonitor {
    func startVoice(onReturn: @escaping () -> Void, onEscape: @escaping () -> Void) {
        start { event in
            guard !event.hasEditingModifiers, !event.isARepeat else { return false }
            if event.isReturn {
                onReturn()
                return true
            }
            if event.isEscape {
                onEscape()
                return true
            }
            return false
        }
    }
}
#endif
