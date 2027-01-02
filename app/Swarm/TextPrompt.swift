import SwiftUI

extension View {
    /// Asks for one line of text (new section, rename): the system alert with a text field, which
    /// the Mac shows as an `NSAlert` sheet with a field. Return presses OK, Escape presses Cancel.
    func textPrompt(_ title: String, isPresented: Binding<Bool>, text: Binding<String>,
                    placeholder: String, onOK: @escaping () -> Void) -> some View {
        alert(title, isPresented: isPresented) {
            TextField(placeholder.localized, text: text)
            Button("Cancel", role: .cancel) {}
            Button("OK", action: onOK)
        }
    }
}
