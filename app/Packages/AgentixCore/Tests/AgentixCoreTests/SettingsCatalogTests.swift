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

        let nudgeHits = SettingsCatalog.search("进度提醒")
        XCTAssertTrue(nudgeHits.contains(where: { $0.pane == .coordination && $0.id == "mech:explicit-reply-gate" }))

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
          "agyReviewPermissions": true,
          "agyCompactTokens": 350000,
          "claudeMode": "acceptEdits",
          "claudeThinkingDisplay": "omitted",
          "claudeCompactTokens": 300000,
          "codexMode": "workspace-write",
          "codexProjectDocBytes": 262144,
          "progressNudge": "relaxed",
          "notifyChildren": false,
          "timeSensitiveQuestions": false,
          "asrDynamic": false,
          "overviewExpiryHours": 48,
          "uploadDays": 14,
          "autoResumeMax": 0,
          "maxBubbles": 1,
          "asrHotwords": ["Agentix", "Swarm"],
          "claudeGateways": {
            "claude-fast": { "model": "claude-sonnet-4", "context": 200000 }
          }
        }
        """
        let deploymentDefaults = SettingsPolicies(worktreeDays: 14)
        policies = try JSONDecoder().decode(SettingsPolicies.self, from: Data(wireJSON.utf8))
        XCTAssertEqual(policies.modifiedOverrideCount, 19)
        XCTAssertEqual(policies.effectiveRecycleIdleMinutes(defaults: deploymentDefaults), 120)
        XCTAssertEqual(policies.effectiveRecycleTokenThresholdK(defaults: deploymentDefaults), 250)
        XCTAssertEqual(policies.effectiveCleanWorktreeDays(defaults: deploymentDefaults), 14)
        XCTAssertTrue(policies.effectiveAgyReviewPermissions(defaults: deploymentDefaults))
        XCTAssertEqual(policies.effectiveAgyCompactThresholdK(defaults: deploymentDefaults), 350)
        XCTAssertEqual(SettingsPolicies.formatClaudeMode(policies.effectiveClaudeMode(defaults: deploymentDefaults)), "Accept Edits")
        XCTAssertEqual(SettingsPolicies.formatClaudeThinkingDisplay(policies.effectiveClaudeThinkingDisplay(defaults: deploymentDefaults)), "Omitted")
        XCTAssertEqual(policies.effectiveClaudeCompactThresholdK(defaults: deploymentDefaults), 300)
        XCTAssertEqual(SettingsPolicies.formatCodexMode(policies.effectiveCodexMode(defaults: deploymentDefaults)), "Workspace Write")
        XCTAssertEqual(SettingsPolicies.formatBytesKB(policies.effectiveCodexProjectDocBytes(defaults: deploymentDefaults)), "256 KB")
        XCTAssertEqual(SettingsPolicies.formatProgressNudge(policies.effectiveProgressNudge(defaults: deploymentDefaults)), "Relaxed")
        XCTAssertFalse(policies.effectiveNotifyChildren(defaults: deploymentDefaults))
        XCTAssertFalse(policies.effectiveTimeSensitiveQuestions(defaults: deploymentDefaults))
        XCTAssertFalse(policies.effectiveAsrDynamic(defaults: deploymentDefaults))
        XCTAssertEqual(policies.effectiveOverviewSignalExpiryHours(defaults: deploymentDefaults), 48)
        XCTAssertEqual(policies.effectiveUploadDays(defaults: deploymentDefaults), 14)
        XCTAssertFalse(policies.effectiveRestartAutoResumeEnabled(defaults: deploymentDefaults))
        XCTAssertFalse(policies.effectiveBubbleSplittingEnabled(defaults: deploymentDefaults))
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

    func testPolicyUpdatePayloadOmitsResetKeysAndNormalizesInvariants() throws {
        var policies = SettingsPolicies(
            recycleIdleMinutes: 120,
            holdingQuietMinutes: 20,
            holdingMaxMinutes: 10,
            asrHotwords: ["  Agentix  ", "Agentix", "", "Swarm", String(repeating: "x", count: 80)]
        )
        let normalized = policies.normalizedForWire()
        XCTAssertEqual(normalized.holdingQuietMinutes, 10)
        XCTAssertEqual(normalized.holdingMaxMinutes, 10)
        XCTAssertEqual(normalized.asrHotwords, ["Agentix", "Swarm"])

        // Deleting a key (`nil`) omits it from PUT /v1/configs/policies payload so the Hub inherits defaults.
        policies.recycleIdleMinutes = nil
        policies.holdingQuietMinutes = nil
        policies.holdingMaxMinutes = nil
        policies.asrHotwords = []
        let cleared = policies.normalizedForWire()
        let payload = SettingsPoliciesUpdatePayload(version: 4, body: cleared)
        let data = try JSONEncoder().encode(payload)
        let obj = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        XCTAssertEqual(obj["version"] as? Int, 4)
        let body = try XCTUnwrap(obj["body"] as? [String: Any])
        XCTAssertTrue(body.isEmpty)

        // Envelope decoding handles version + body + defaults cleanly.
        let envelopeJSON = """
        {"version":7,"memoryWatcherState":"unavailable","body":{"progressNudge":"active","claudeGateways":{"claude-my_gw":{"model":"kimi-k2.5","context":1000000}}},"defaults":{"worktreeDays":14,"overviewExpiryHours":24}}
        """
        let env = try JSONDecoder().decode(SettingsPoliciesEnvelope.self, from: Data(envelopeJSON.utf8))
        XCTAssertEqual(env.version, 7)
        XCTAssertEqual(env.memoryWatcherState, "unavailable")
        XCTAssertEqual(env.body.progressNudge, "active")
        XCTAssertEqual(env.body.effectiveCleanWorktreeDays(defaults: env.defaults), 14)
        XCTAssertEqual(env.body.claudeGateways?["claude-my_gw"]?.model, "kimi-k2.5")

        // Malformed body must throw instead of silently decoding as empty (prevents full-PUT wipe).
        let malformedJSON = #"{"version":3,"body":{"recycleIdleMinutes":"bad"}}"#
        XCTAssertThrowsError(try JSONDecoder().decode(SettingsPoliciesEnvelope.self, from: Data(malformedJSON.utf8)))

        // Resetting holdingMaxMinutes clamps holdingQuietMinutes down to default maxWait cleanly.
        var holdPol = SettingsPolicies(holdingQuietMinutes: 15)
        holdPol = holdPol.normalizedForWire()
        XCTAssertEqual(holdPol.holdingMaxMinutes, 15)
        holdPol.holdingMaxMinutes = nil
        if let q = holdPol.holdingQuietMinutes, q > SettingsDefaults.holdingMaxMinutes {
            holdPol.holdingQuietMinutes = SettingsDefaults.holdingMaxMinutes
        }
        let resetHold = holdPol.normalizedForWire()
        XCTAssertNil(resetHold.holdingMaxMinutes)
        XCTAssertEqual(resetHold.holdingQuietMinutes, SettingsDefaults.holdingMaxMinutes)

        // Claude default model validator matches protocol/src/policies.ts rules.
        XCTAssertTrue(SettingsPolicies.isValidClaudeDefaultModel("opus@medium"))
        XCTAssertTrue(SettingsPolicies.isValidClaudeDefaultModel("sonnet@high"))
        XCTAssertTrue(SettingsPolicies.isValidClaudeDefaultModel("haiku"))
        XCTAssertFalse(SettingsPolicies.isValidClaudeDefaultModel("default"))
        XCTAssertFalse(SettingsPolicies.isValidClaudeDefaultModel("default@high"))
        XCTAssertFalse(SettingsPolicies.isValidClaudeDefaultModel("opus@max"))
        XCTAssertFalse(SettingsPolicies.isValidClaudeDefaultModel("opus@ultra"))
        XCTAssertFalse(SettingsPolicies.isValidClaudeDefaultModel("opus@persistent"))
        XCTAssertFalse(SettingsPolicies.isValidClaudeDefaultModel("haiku@high"))
        XCTAssertFalse(SettingsPolicies.isValidClaudeDefaultModel("claude-opus-5@high"))
    }

    func testAgyConfigRuntimeAndMetaModelCatalogDecoding() throws {
        let settingsJSON = """
        {
          "version": "1.19.4",
          "trusted": ["/home/ada/workspace"],
          "settings": [],
          "runtime": {
            "claudeVersion": "2.1.14",
            "codexVersion": "0.48.2",
            "gatewayPlugins": ["agentix", "web-fetch"],
            "claudeGateways": [{"slot": "claude-kimi", "model": "kimi-k2.5", "context": 1000000}],
            "sandbox": {"configured": "auto", "effective": "bwrap", "available": ["bwrap", "direct"]},
            "egress_guard": {"available": true, "locked": true},
            "services": [{"name": "memory-watcher", "running": true}],
            "drive": {"mounted": true}
          }
        }
        """
        let cfg = try JSONDecoder().decode(AgyConfig.self, from: Data(settingsJSON.utf8))
        let rt = try XCTUnwrap(cfg.runtime)
        XCTAssertEqual(rt.claudeVersion, "2.1.14")
        XCTAssertEqual(rt.codexVersion, "0.48.2")
        XCTAssertEqual(rt.gatewayPlugins, ["agentix", "web-fetch"])
        XCTAssertEqual(rt.claudeGateways?.first?.slot, "claude-kimi")
        XCTAssertEqual(rt.sandbox?.configured, "auto")
        XCTAssertEqual(rt.sandbox?.effective, "bwrap")
        XCTAssertEqual(rt.sandbox?.selectableChoices, ["auto", "bwrap", "direct"])
        XCTAssertEqual(rt.egressGuard?.available, true)
        XCTAssertEqual(rt.egressGuard?.locked, true)
        XCTAssertEqual(rt.services?.first?.name, "memory-watcher")
        XCTAssertEqual(rt.services?.first?.running, true)
        XCTAssertEqual(rt.drive?.mounted, true)

        // Verify decoding also succeeds with .convertFromSnakeCase (used by API.makeDecoder).
        let snakeDecoder = JSONDecoder()
        snakeDecoder.keyDecodingStrategy = .convertFromSnakeCase
        let snakeCfg = try snakeDecoder.decode(AgyConfig.self, from: Data(settingsJSON.utf8))
        XCTAssertEqual(snakeCfg.runtime?.egressGuard?.available, true)
        XCTAssertEqual(snakeCfg.runtime?.egressGuard?.locked, true)
        XCTAssertEqual(snakeCfg.runtime?.sandbox?.effective, "bwrap")
        XCTAssertEqual(snakeCfg.runtime?.drive?.mounted, true)

        // Legacy Hub without `runtime` decodes cleanly with runtime == nil.
        let legacyJSON = #"{"version":"1.18.0","trusted":[],"settings":[]}"#
        let legacy = try JSONDecoder().decode(AgyConfig.self, from: Data(legacyJSON.utf8))
        XCTAssertNil(legacy.runtime)

        // Meta decodes curated claudeModels & codexModels catalogs directly (wire field is `name`).
        let metaJSON = """
        {
          "models": [{"id": "gemini-4-neon-high", "name": "Gemini Neon (High)"}],
          "claudeModels": [{"id": "opus@high", "name": "Opus (High)"}, {"id": "sonnet@medium", "name": "Sonnet (Medium)"}],
          "codexModels": [{"id": "gpt-6.3-astra@high", "name": "Astra (High)"}]
        }
        """
        let meta = try JSONDecoder().decode(Meta.self, from: Data(metaJSON.utf8))
        XCTAssertEqual(meta.resolvedClaudeModelCatalog.map(\.id), ["opus@high", "sonnet@medium"])
        XCTAssertEqual(meta.resolvedClaudeModelCatalog.first?.label, "Opus (High)")
        XCTAssertEqual(meta.resolvedCodexModelCatalog.map(\.id), ["gpt-6.3-astra@high"])
        XCTAssertEqual(meta.resolvedCodexModelCatalog.first?.label, "Astra (High)")
    }

    func testMechanismsBehindAdvancedAreConfigurable() {
        let advanced = SettingsCatalog.mechanisms.filter { $0.opensAdvanced() }
        XCTAssertEqual(advanced.count, 7)
        XCTAssertTrue(advanced.allSatisfy { $0.kind == .configurable })
        XCTAssertEqual(Set(advanced.map(\.pane)), [.coordination, .environment, .voice])
        XCTAssertEqual(SettingsPane.mechanismsMap.title, "Advanced")
    }

    /// A mechanism with settings in both the pane and its Advanced sheet opens the one the query names.
    func testSearchOpensTheSideHoldingTheSetting() throws {
        let cases: [(query: String, id: String, pane: SettingsPane, advanced: Bool)] = [
            ("credits", "antigravity-policies", .antigravity, true),
            ("trusted", "antigravity-policies", .antigravity, true),
            ("tool permission", "antigravity-policies", .antigravity, true),
            ("Tool Permission", "antigravity-policies", .antigravity, true),
            ("agy permission", "antigravity-policies", .antigravity, false),
            ("gateway plugin", "custom-gateway-slots", .claude, true),
            ("gateway allowlist", "custom-gateway-slots", .claude, true),
            ("kimi", "custom-gateway-slots", .claude, false),
            ("淡入", "haptics-shortcuts", .voice, true),
            ("voice fade", "haptics-shortcuts", .voice, true),
            ("haptics", "haptics-shortcuts", .voice, false),
            ("进度提醒", "explicit-reply-gate", .coordination, false),
            ("progress nudge", "explicit-reply-gate", .coordination, false),
            ("弹回", "explicit-reply-gate", .coordination, true),
            ("听写", "streaming-asr-fallback", .voice, false),
            ("听写 兜底", "streaming-asr-fallback", .voice, true),
            ("voice fallback", "streaming-asr-fallback", .voice, true),
            ("cancelled draft", "streaming-asr-fallback", .voice, true),
            ("清理", "worktree-disk-cleanup", .environment, true),
        ]
        for c in cases {
            let hit = try XCTUnwrap(SettingsCatalog.search(c.query).first { $0.id == "mech:\(c.id)" }, c.query)
            XCTAssertEqual(hit.pane, c.pane, c.query)
            XCTAssertEqual(hit.opensAdvanced, c.advanced, c.query)
        }
    }
}
