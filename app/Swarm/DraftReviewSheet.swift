import SwiftUI

struct DraftReview: Identifiable {
    let session: String
    var id: String { session }
}

/// Delivery may have succeeded before the app closed. Leave recovery entirely in the user's hands.
struct DraftReviewSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    let session: String
    @State private var copied: String?
    @State private var removing: String?

    var body: some View {
        let entries = model.drafts.recoverable(session)
        NavigationStack {
            List {
                Section {
                    ForEach(entries) { entry in
                        VStack(alignment: .leading, spacing: 10) {
                            if !entry.text.isEmpty {
                                Text(entry.text).textSelection(.enabled)
                            }
                            if entry.hasAttachments {
                                Text("Add attachments again before resending.").foregroundStyle(.secondary)
                            }
                            HStack {
                                if !entry.text.isEmpty {
                                    Button(copied == entry.id ? "Copied" : "Copy Text") {
                                        Pasteboard.string = entry.text
                                        copied = entry.id
                                        Haptics.copied()
                                    }
                                }
                                Spacer()
                                Button("Remove Copy", role: .destructive) {
                                    removing = entry.id
                                }
                            }
                            .buttonStyle(.borderless)
                        }
                    }
                } header: {
                    Text("Delivery was interrupted. Check the chat before resending.")
                }
            }
            .navigationTitle("Unconfirmed Messages")
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }.keyboardShortcut(.cancelAction)
                }
            }
        }
        .confirmationDialog("Remove this local copy?", isPresented: Binding(
            get: { removing != nil }, set: { if !$0 { removing = nil } }
        ), titleVisibility: .visible, presenting: removing) { id in
            Button("Remove Copy", role: .destructive) { model.drafts.resolve(id) }
            Button("Cancel", role: .cancel) {}
        } message: { _ in
            Text("This won’t change messages already delivered to the chat.")
        }
        .onChange(of: entries.isEmpty) { _, empty in if empty { dismiss() } }
#if os(macOS)
        .frame(width: 480, height: 420)
#endif
    }
}
