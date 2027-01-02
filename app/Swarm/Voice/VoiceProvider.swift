import Foundation
import Security

enum VoiceProvider {
    static let cloudKey = "voiceVolcengine"
    static let contextKey = "voiceCloudContext"
    static let languageKey = "voiceDictationLanguage"
    static let runnerKey = "voiceUseRunnerKey"

    static var cloud: Bool { UserDefaults.standard.bool(forKey: cloudKey) }
    static var context: Bool { cloud && UserDefaults.standard.bool(forKey: contextKey) }
    static var language: String {
        let selection = UserDefaults.standard.string(forKey: languageKey) ?? ""
        return selection.isEmpty ? (Locale.preferredLanguages.first ?? Locale.current.identifier) : selection
    }

    private static var query: [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: Bundle.main.bundleIdentifier ?? "Agentix",
            kSecAttrAccount as String: "VolcengineASR",
            kSecUseDataProtectionKeychain as String: true,
        ]
    }

    static func key() -> String? {
        var request = query
        request[kSecReturnData as String] = true
        var item: CFTypeRef?
        guard SecItemCopyMatching(request as CFDictionary, &item) == errSecSuccess,
              let bytes = item as? Data else { return nil }
        return String(data: bytes, encoding: .utf8)
    }

    static func save(_ key: String?) -> Bool {
        guard let key else {
            let status = SecItemDelete(query as CFDictionary)
            return status == errSecSuccess || status == errSecItemNotFound
        }
        let attributes: [String: Any] = [
            kSecValueData as String: Data(key.utf8),
            kSecAttrAccessible as String: kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
        ]
        let status = SecItemUpdate(query as CFDictionary, attributes as CFDictionary)
        if status == errSecItemNotFound {
            return SecItemAdd(query.merging(attributes) { _, new in new } as CFDictionary, nil) == errSecSuccess
        }
        return status == errSecSuccess
    }
}
