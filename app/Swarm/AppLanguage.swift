import SwiftUI
import AgentixCore

/// The app speaks the system's language, or the one set for it in the system's settings (`Localizable.xcstrings`).
/// Codes are the Hub's (`protocol/src/lang.ts`), which writes Simplified Chinese as `zh`.
enum AppLanguage {
    static let current = code(Bundle.main.preferredLocalizations.first ?? "en")

    /// Every language the app is translated into, English first.
    static let all: [String] = ["en"] + Bundle.main.localizations.filter { $0 != "Base" && $0 != "en" }.map(code).sorted()

    /// A language by its own name: `日本語`.
    static func name(_ code: String) -> String {
        let tag = code == "zh" ? "zh-Hans" : code
        let locale = Locale(identifier: tag)
        return locale.localizedString(forIdentifier: tag)?.capitalized(with: locale) ?? code
    }

    /// The system's page where the person picks the app's language.
    @MainActor static func openSettings() {
#if os(macOS)
        let page = "x-apple.systempreferences:com.apple.Localization-Settings.extension"
#else
        let page = UIApplication.openSettingsURLString
#endif
        if let url = URL(string: page) { PlatformApp.open(url) }
    }

    private static func code(_ localization: String) -> String { localization == "zh-Hans" ? "zh" : localization }
}

extension String {
    /// English text kept in a `String`, in the app's language. Literals in SwiftUI views look themselves up.
    var localized: String { Bundle.main.localizedString(forKey: self, value: self, table: nil) }
}
