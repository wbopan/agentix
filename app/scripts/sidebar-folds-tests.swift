// Unit tests for SidebarFolds, the pure 2-level pin tree folding, sorting and drag targets.
// Run by scripts/agent-state-check.js, compiled with Swarm/SidebarFolds.swift.
import Foundation

var failures = 0
func check(_ cond: Bool, _ what: String, line: Int = #line) {
    if !cond { failures += 1; print("FAIL line \(line): \(what)") }
}

typealias F = SidebarFolds

// Default Pin uses the hub's host and rank, including a fractional insertion after a sibling.
let decoder = JSONDecoder()
decoder.keyDecodingStrategy = .convertFromSnakeCase
for (target, rank) in [("host", 1000.0), ("host", 1500.5), ("toplevel", 250.0)] {
    let data = Data(#"{"ok":true,"pin":"\#(target)","pin_order":\#(rank)}"#.utf8)
    let placement = try decoder.decode(F.Placement.self, from: data)
    check(placement.pin == target && placement.pinOrder == rank, "preserve resolved host and rank")
}
check((try? decoder.decode(F.Placement.self, from: Data(#"{"ok":true}"#.utf8))) == nil,
      "a missing placement must not invent a top-level row")

// 1. Fold expansion rules: search opens everything; server pin_folded drives normal view.
check(F.isExpanded(folded: false, searching: false), "unfolded host is expanded")
check(!F.isExpanded(folded: true, searching: false), "folded host is collapsed")
check(F.isExpanded(folded: true, searching: true), "search expands folded host")
check(F.isExpanded(folded: false, searching: true), "search keeps unfolded host expanded")

// 2. Folded hides every child; expanded shows all in order.
let kids = ["k1", "k2", "k3"]
check(F.shownChildren(kids, expanded: true) == kids, "expanded shows every child")
check(F.shownChildren(kids, expanded: false).isEmpty, "folded hides every child")

// 3. Selection highlight falls back to host when selected child is folded away.
check(F.selectsParent("h1", selection: "h1", hostOfSelection: nil, shownChildren: kids), "host itself")
check(!F.selectsParent("h1", selection: "k1", hostOfSelection: "h1", shownChildren: kids), "visible child lights its own row")
check(F.selectsParent("h1", selection: "k1", hostOfSelection: "h1", shownChildren: []), "folded-away child lights its host")
check(!F.selectsParent("h1", selection: "k1", hostOfSelection: "h2", shownChildren: []), "another host's child does not")
check(!F.selectsParent("h1", selection: nil, hostOfSelection: nil, shownChildren: []), "nothing selected")

// 4. Same-level drag-to-reorder on the flattened 2-level tree.
let topIDs = ["h1", "h2", "h3"]
let childrenByHost: [String: [String]] = ["h1": ["c1", "c2"], "h2": ["c3"]]
let rows: [F.TreeRow] = [
    .top("h1"),
    .child(id: "c1", hostID: "h1"),
    .child(id: "c2", hostID: "h1"),
    .top("h2"),
    .child(id: "c3", hostID: "h2"),
    .top("h3"),
]

// Reorder two children inside h1: move c2 (index 2) before c1 (index 1).
if let res = F.sameLevelReorder(rows: rows, topLevelIDs: topIDs, childrenByHost: childrenByHost, from: 2, to: 1) {
    check(res.hostID == "h1", "child reorder targets h1, got \(res.hostID ?? "nil")")
    check(res.order == ["c2", "c1"], "child order swapped, got \(res.order)")
} else {
    check(false, "child same-level reorder should succeed")
}

// Reorder top-level hosts: move h3 (index 5) before h1 (index 0).
if let res = F.sameLevelReorder(rows: rows, topLevelIDs: topIDs, childrenByHost: childrenByHost, from: 5, to: 0) {
    check(res.hostID == nil, "host reorder targets toplevel (nil hostID), got \(res.hostID ?? "nil")")
    check(res.order == ["h3", "h1", "h2"], "top-level order updated, got \(res.order)")
} else {
    check(false, "top-level host reorder should succeed")
}

// Reorder top-level host h1 (index 0) past h2 and its child c3 (index 5, before h3).
if let res = F.sameLevelReorder(rows: rows, topLevelIDs: topIDs, childrenByHost: childrenByHost, from: 0, to: 5) {
    check(res.hostID == nil, "host move down targets toplevel (nil hostID)")
    check(res.order == ["h2", "h1", "h3"], "h1 moved after h2, got \(res.order)")
} else {
    check(false, "top-level host move down should succeed")
}

// Cross-level drag clamps strictly inside the child's own host (never reparents to h2).
if let res = F.sameLevelReorder(rows: rows, topLevelIDs: topIDs, childrenByHost: childrenByHost, from: 1, to: 4) {
    check(res.hostID == "h1", "child drag stays under its own host h1, got \(res.hostID ?? "nil")")
    check(res.order == ["c2", "c1"], "clamped to end of h1's children, got \(res.order)")
} else {
    check(false, "dragging c1 past c2 clamps to end of h1")
}

// Reject no-op reorder.
check(F.sameLevelReorder(rows: rows, topLevelIDs: topIDs, childrenByHost: childrenByHost, from: 1, to: 1) == nil,
      "no-op reorder returns nil")
check(F.sameLevelReorder(rows: rows, topLevelIDs: topIDs, childrenByHost: childrenByHost, from: 1, to: 2) == nil,
      "dropping child immediately after itself returns nil")

// Drag top-level host h1 (index 0) all the way to the very end (to == rows.count == 6).
if let res = F.sameLevelReorder(rows: rows, topLevelIDs: topIDs, childrenByHost: childrenByHost, from: 0, to: rows.count) {
    check(res.hostID == nil, "move host to very end targets toplevel")
    check(res.order == ["h2", "h3", "h1"], "h1 moved to very end, got \(res.order)")
} else {
    check(false, "moving h1 to very end must succeed")
}

// Drag top-level host h2 (index 3) to the very end when the last host h3 also has expanded children.
let tailRows: [F.TreeRow] = [
    .top("h1"),
    .top("h2"),
    .top("h3"),
    .child(id: "c4", hostID: "h3"),
    .child(id: "c5", hostID: "h3"),
]
let tailChildren: [String: [String]] = ["h3": ["c4", "c5"]]
if let res = F.sameLevelReorder(rows: tailRows, topLevelIDs: topIDs, childrenByHost: tailChildren, from: 1, to: tailRows.count) {
    check(res.hostID == nil, "move host past last host's children targets toplevel")
    check(res.order == ["h1", "h3", "h2"], "h2 moved after h3, got \(res.order)")
} else {
    check(false, "moving h2 past last host's children must succeed")
}

// Drag first child c4 (index 3) to the very end of the list (to == tailRows.count == 5).
if let res = F.sameLevelReorder(rows: tailRows, topLevelIDs: topIDs, childrenByHost: tailChildren, from: 3, to: tailRows.count) {
    check(res.hostID == "h3", "child drag to list end targets h3")
    check(res.order == ["c5", "c4"], "c4 moved to end of h3's children, got \(res.order)")
} else {
    check(false, "moving first child to very end of list must succeed")
}

// Drag last child c5 (index 4) all the way to index 0 (above its host): clamps cleanly to first child of h3.
if let res = F.sameLevelReorder(rows: tailRows, topLevelIDs: topIDs, childrenByHost: tailChildren, from: 4, to: 0) {
    check(res.hostID == "h3", "child drag to list top clamps to h3")
    check(res.order == ["c5", "c4"], "c5 moved to first child of h3, got \(res.order)")
} else {
    check(false, "moving last child to top of list must clamp to first child")
}

// 5. The same drop plan paints the marker and drives the write.
let tree = F.Tree(rows: rows, top: topIDs, children: childrenByHost)
for y: CGFloat in [0.2, 0.5, 0.8] {
    let nested = tree.drop(source: "h3", over: "h1", fraction: y, dx: 0)
    check(nested == F.Drop(source: "h3", hostID: "h1", order: ["c1", "c2", "h3"], marker: .highlight("h1")),
          "whole central band highlights h1 and appends after both children")
}
let nextGroup = tree.drop(source: "c2", over: "c3", fraction: 0.2, dx: 0)
check(nextGroup?.order == ["c2", "c3"] && nextGroup?.hostID == "h2" && nextGroup?.marker == .before("c3"),
      "move across groups at the indicated child slot")
let indent = tree.drop(source: "h3", over: "h2", fraction: 0.1, dx: 24)
check(indent?.hostID == "h1" && indent?.marker == .after("c2"), "right at boundary follows preceding group")
let flat = tree.drop(source: "h3", over: "h2", fraction: 0.1, dx: 0)
check(flat?.hostID == nil && flat?.order == ["h1", "h3", "h2"] && flat?.marker == .before("h2"),
      "vertical drag at top edge reorders hosts")
let promote = tree.drop(source: "c1", over: "c2", fraction: 0.1, dx: -24)
check(promote?.hostID == nil && promote?.order == ["h1", "c1", "h2", "h3"] && promote?.marker == .before("h2"),
      "left snaps to the real boundary after the remaining children")
let folded = F.Tree(rows: [.top("h1"), .top("h2"), .top("h3")], top: topIDs, children: childrenByHost)
check(folded.drop(source: "h3", over: "h1", fraction: 0.5, dx: 0) ==
      tree.drop(source: "h3", over: "h1", fraction: 0.5, dx: 0), "opening a host preserves the center drop")
check(tree.drop(source: "h1", over: "c2", fraction: 0.5, dx: 30) == nil, "cannot nest under own child")
check(tree.drop(source: "h1", over: "h1", fraction: 0.5, dx: 0) == nil, "no self drop")
check(tree.drop(source: "c2", over: "h1", fraction: 0.5, dx: 0) == nil, "already last child")
check(tree.drop(source: "gone", over: "h1", fraction: 0.5, dx: 0) == nil, "stale source")
check(tree.drop(source: "c1", over: "page", fraction: 0.5, dx: 0) == nil, "fixed page")
check(tree.drop(source: "c1", over: "h2", fraction: -0.1, dx: 0) == nil, "outside row")
check(F.position(in: [1000, 2000], at: 1) == 1500, "exact middle rank")
check(F.position(in: [1000, 1000], at: 1) == nil, "duplicate ranks need normalization")
check(F.position(in: [1, Double(1).nextUp], at: 1) == nil, "exhausted ranks need normalization")
check(F.position(in: [0], at: 0) == -1000, "insert before a zero rank")
check(F.position(in: [], at: 0) == 1000, "first child")

if failures > 0 { print("sidebar folds tests: \(failures) FAILED"); exit(1) }
print("sidebar folds tests: PASSED")
