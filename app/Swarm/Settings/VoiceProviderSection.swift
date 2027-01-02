import Speech
import SwiftUI

struct VoiceProviderSection: View {
    @AppStorage(VoiceProvider.cloudKey) private var cloud = false
    @AppStorage(VoiceProvider.contextKey) private var context = false
    @AppStorage(VoiceProvider.languageKey) private var language = ""
    @AppStorage(VoiceProvider.runnerKey) private var runner = false
    @State private var languages: [String] = []
    @State private var key = ""
    @State private var saved = false
    @State private var error = false

    var body: some View {
        Section {
            Picker("Speech recognition", selection: $cloud) {
                Text("Apple (on device)").tag(false)
                Text("Volcengine (cloud)").tag(true)
            }
            .settingsReset(cloud) { cloud = false }
            if cloud {
                SettingsToggleRow("Use the server’s API key", isOn: $runner, defaultValue: false)
                if !runner {
                    SecureField(saved ? "Replace API key" : "Volcengine API key", text: $key)
                    Button("Save to Keychain") { store(key.trimmingCharacters(in: .whitespacesAndNewlines)) }
                        .disabled(key.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    if saved {
                        Button("Remove saved key", role: .destructive) { store(nil) }
                    }
                    if error { Text("Couldn’t update the key. Check Keychain access.") }
                }
                SettingsToggleRow("Share conversation context", isOn: $context, defaultValue: false)
            } else {
                Picker("Dictation language", selection: $language) {
                    Text("System language").tag("")
                    ForEach(languages, id: \.self) { id in
                        Text(Locale.current.localizedString(forIdentifier: id) ?? id).tag(id)
                    }
                }
                .settingsReset(!language.isEmpty) { language = "" }
                .task {
                    languages = await DictationTranscriber.supportedLocales.map(\.identifier).sorted()
                }
            }
        } footer: {
            if cloud {
                SettingsFootnote("Volcengine receives your audio for transcription and may charge for usage. Sharing context also sends recent chat excerpts, the chat title, project and model names, frequent words and custom vocabulary.")
            } else {
                SettingsFootnote("Apple transcribes on this device. First use may download language files. Sending recordings with messages is a separate option.")
            }
        }
        .onChange(of: cloud) { _, enabled in
            if !enabled { context = false }
            key = ""
        }
        .onChange(of: runner) { _, _ in key = "" }
        .onAppear { saved = VoiceProvider.key() != nil }
    }

    private func store(_ value: String?) {
        error = !VoiceProvider.save(value)
        if !error {
            saved = value != nil
            key = ""
        }
    }
}
