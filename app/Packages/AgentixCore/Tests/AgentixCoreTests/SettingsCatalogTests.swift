import XCTest
@testable import AgentixCore

final class SettingsCatalogTests: XCTestCase {
    func testFourSymmetricGroupsWithTwelvePanes() {
        XCTAssertEqual(SettingsGroup.allCases.count, 4)
        XCTAssertEqual(SettingsPane.allCases.count, 12)
        for group in SettingsGroup.allCases {
            XCTAssertEqual(group.panes.count, 3, "Expected 3 panes in \(group.title)")
        }
        XCTAssertEqual(SettingsGroup.engines.panes, [.antigravity, .claude, .codex])
    }

    func testLegacyPaneAliasesResolveCleanly() {
        XCTAssertEqual(SettingsPane.resolve(rawValue: "general"), .antigravity)
        XCTAssertEqual(SettingsPane.resolve(rawValue: "agy"), .antigravity)
        XCTAssertEqual(SettingsPane.resolve(rawValue: "claude-code"), .claude)
        XCTAssertEqual(SettingsPane.resolve(rawValue: "connection"), .network)
        XCTAssertEqual(SettingsPane.resolve(rawValue: "about"), .mechanismsMap)
        XCTAssertEqual(SettingsPane.resolve(rawValue: "mechanisms_map"), .mechanismsMap)
        XCTAssertEqual(SettingsPane.resolve(rawValue: "codex"), .codex)
        XCTAssertNil(SettingsPane.resolve(rawValue: "nonexistent"))
    }

    func testAll52MechanismsAreUniqueSequentialAndClean() {
        let list = SettingsCatalog.mechanisms
        XCTAssertEqual(list.count, 52)
        XCTAssertEqual(list.map(\.number), Array(1...52))
        XCTAssertEqual(Set(list.map(\.id)).count, 52)

        for item in list {
            XCTAssertFalse(item.title.isEmpty)
            XCTAssertFalse(item.summary.isEmpty)
            XCTAssertFalse(item.defaultSummary.isEmpty)
            XCTAssertNotEqual(item.pane, .mechanismsMap, "Mechanism \(item.id) should link to a concrete settings pane")
            XCTAssertFalse(item.title.contains("·"), "UI copy must not use middle dot: \(item.title)")
            XCTAssertFalse(item.summary.contains("·"), "UI copy must not use middle dot: \(item.summary)")
            XCTAssertFalse(item.defaultSummary.contains("·"), "UI copy must not use middle dot: \(item.defaultSummary)")
        }

        // Verify domain counts match the 52-item inventory (8 + 9 + 7 + 7 + 7 + 7 + 7 = 52)
        XCTAssertEqual(SettingsCatalog.mechanisms(in: .contextLifecycle).count, 8)
        XCTAssertEqual(SettingsCatalog.mechanisms(in: .coordinationGuards).count, 9)
        XCTAssertEqual(SettingsCatalog.mechanisms(in: .memoryMaintenance).count, 7)
        XCTAssertEqual(SettingsCatalog.mechanisms(in: .enginesQuota).count, 7)
        XCTAssertEqual(SettingsCatalog.mechanisms(in: .sandboxNetwork).count, 7)
        XCTAssertEqual(SettingsCatalog.mechanisms(in: .voiceInput).count, 7)
        XCTAssertEqual(SettingsCatalog.mechanisms(in: .notificationsDiagnostics).count, 7)
    }

    func testBilingualKeywordSearchMatchesPanesAndMechanisms() {
        let recycleHits = SettingsCatalog.search("回收")
        XCTAssertTrue(recycleHits.contains(where: { $0.pane == .context && $0.id == "mech:idle-recycle" }))

        let hotwordHits = SettingsCatalog.search("热词")
        XCTAssertTrue(hotwordHits.contains(where: { $0.pane == .voice && $0.id == "mech:dynamic-asr-hotwords" }))

        let egressHits = SettingsCatalog.search("熔断")
        XCTAssertTrue(egressHits.contains(where: { $0.pane == .network && $0.id == "mech:egress-circuit-breaker" }))
        XCTAssertTrue(egressHits.contains(where: { $0.pane == .coordination && $0.id == "mech:subscription-loop-breaker" }))

        let spaceHits = SettingsCatalog.search("spacebar")
        XCTAssertTrue(spaceHits.contains(where: { $0.pane == .voice && $0.id == "mech:hold-space-dictate" }))

        let sandboxHits = SettingsCatalog.search("sandbox")
        XCTAssertTrue(sandboxHits.contains(where: { $0.pane == .environment && $0.id == "mech:host-process-sandbox" }))

        let shakeHits = SettingsCatalog.search("摇一摇")
        XCTAssertTrue(shakeHits.contains(where: { $0.pane == .notifications && $0.id == "mech:blackbox-bug-report" }))

        let claudePanes = SettingsCatalog.matchingPanes(for: "Claude")
        XCTAssertTrue(claudePanes.contains(.claude))

        let codexPanes = SettingsCatalog.matchingPanes(for: "Codex")
        XCTAssertTrue(codexPanes.contains(.codex))

        XCTAssertTrue(SettingsCatalog.search("   ").isEmpty)
        XCTAssertEqual(SettingsCatalog.matchingPanes(for: "").count, 12)
    }

    func testPoliciesOverridesAndReset() throws {
        var policies = SettingsPolicies.empty
        XCTAssertEqual(policies.modifiedOverrideCount, 0)
        XCTAssertEqual(policies.effectiveRecycleIdleMinutes, 60)
        XCTAssertEqual(policies.effectiveRecycleTokenThresholdK, 180)
        XCTAssertEqual(policies.effectiveAutoCompactThresholdK, 500)
        XCTAssertEqual(policies.effectiveCleanWorktreeDays, 7)
        XCTAssertTrue(policies.effectiveRestartAutoResumeEnabled)
        XCTAssertTrue(policies.effectiveBubbleSplittingEnabled)

        let wireJSON = """
        {
          "recycleIdleMinutes": 120,
          "recycleTokens": 250000,
          "worktreeDays": 14,
          "autoResumeMax": 0,
          "maxBubbles": 1,
          "asrHotwords": ["Agentix", "Swarm"],
          "claudeGateways": {
            "claude-fast": { "model": "claude-sonnet-4", "context": 200000 }
          }
        }
        """
        policies = try JSONDecoder().decode(SettingsPolicies.self, from: Data(wireJSON.utf8))
        XCTAssertEqual(policies.modifiedOverrideCount, 7)
        XCTAssertEqual(policies.effectiveRecycleIdleMinutes, 120)
        XCTAssertEqual(policies.effectiveRecycleTokenThresholdK, 250)
        XCTAssertEqual(policies.effectiveCleanWorktreeDays, 14)
        XCTAssertFalse(policies.effectiveRestartAutoResumeEnabled)
        XCTAssertFalse(policies.effectiveBubbleSplittingEnabled)
        XCTAssertEqual(policies.asrHotwords, ["Agentix", "Swarm"])
        XCTAssertEqual(policies.claudeGateways?["claude-fast"]?.context, 200_000)

        let encoded = try JSONEncoder().encode(policies)
        let roundTripped = try JSONDecoder().decode(SettingsPolicies.self, from: encoded)
        XCTAssertEqual(roundTripped, policies)

        policies.resetAll()
        XCTAssertEqual(policies.modifiedOverrideCount, 0)
        XCTAssertEqual(policies, .empty)
    }

    func testSpaceHoldMachineHonorsCustomHoldDuration() {
        var machine = SpaceHoldVoiceMachine()
        let effect = machine.handleSpaceKeyDown(
            isRepeat: false,
            hasEditingModifiers: false,
            voiceAlreadyActive: false,
            responder: .passive,
            target: .mainComposer,
            holdDuration: 0.40
        )
        XCTAssertEqual(effect, .consumeAndArm(target: .mainComposer, delay: 0.40))
    }
}
