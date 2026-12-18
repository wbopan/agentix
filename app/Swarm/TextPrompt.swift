import SwiftUI

extension View {
    /// Asks for one line of text (new section, rename). On iPhone and iPad this is the system alert
    /// with a text field. On the Mac it is AppKit's own `NSAlert` as a sheet on the key window:
    /// Catalyst bridges a SwiftUI alert to `NSAlert` only when it has no text field; with one it
    /// draws the iOS alert (stacked full-width pill buttons), which looks foreign on the Mac.
    func textPrompt(_ title: String, isPresented: Binding<Bool>, text: Binding<String>,
                    placeholder: String, onOK: @escaping () -> Void) -> some View {
        modifier(TextPrompt(title: title, isPresented: isPresented, text: text, placeholder: placeholder, onOK: onOK))
    }
}

private struct TextPrompt: ViewModifier {
    let title: String
    @Binding var isPresented: Bool
    @Binding var text: String
    let placeholder: String
    let onOK: () -> Void

    func body(content: Content) -> some View {
#if targetEnvironment(macCatalyst)
        content.onChange(of: isPresented) { _, shown in
            guard shown else { return }
            // A later main-actor turn, so a caller that fills `text` in its own onChange is seen.
            Task {
                MacTextPrompt.show(title: title, text: text, placeholder: placeholder) { value in
                    if let value {
                        text = value
                        onOK()
                    }
                    isPresented = false
                }
            }
        }
#else
        content.alert(title, isPresented: $isPresented) {
            TextField(placeholder, text: $text)
            Button("Cancel", role: .cancel) {}
            Button("OK", action: onOK)
        }
#endif
    }
}

#if targetEnvironment(macCatalyst)
/// `NSAlert` with an `NSTextField` accessory, reached through the Objective-C runtime because a
/// Catalyst target cannot import AppKit. Return presses OK, Escape presses Cancel.
@MainActor
enum MacTextPrompt {
    static func show(title: String, text: String, placeholder: String, completion: @escaping (String?) -> Void) {
        guard let alertClass = NSClassFromString("NSAlert") as? NSObject.Type,
              let fieldClass = NSClassFromString("NSTextField") as? NSObject.Type,
              let app = MacApp.shared
        else { return completion(nil) }

        let alert = alertClass.init()
        alert.setValue(title, forKey: "messageText")
        alert.perform(NSSelectorFromString("addButtonWithTitle:"), with: "OK")
        alert.perform(NSSelectorFromString("addButtonWithTitle:"), with: "Cancel")

        let field = fieldClass.init()
        field.setValue(NSValue(cgRect: CGRect(x: 0, y: 0, width: 228, height: 22)), forKey: "frame")
        field.setValue(text, forKey: "stringValue")
        field.setValue(placeholder, forKey: "placeholderString")
        alert.setValue(field, forKey: "accessoryView")
        (alert.value(forKey: "window") as? NSObject)?.setValue(field, forKey: "initialFirstResponder")

        let finish: (Int) -> Void = { response in
            // NSAlertFirstButtonReturn
            completion(response == 1000 ? (field.value(forKey: "stringValue") as? String ?? "") : nil)
        }
        if let window = (app.value(forKey: "keyWindow") ?? app.value(forKey: "mainWindow")) as? NSObject {
            typealias BeginSheet = @convention(c) (NSObject, Selector, NSObject, @escaping @convention(block) (Int) -> Void) -> Void
            let sel = NSSelectorFromString("beginSheetModalForWindow:completionHandler:")
            let begin = unsafeBitCast(alert.method(for: sel), to: BeginSheet.self)
            begin(alert, sel, window) { response in MainActor.assumeIsolated { finish(response) } }
        } else {
            typealias RunModal = @convention(c) (NSObject, Selector) -> Int
            let sel = NSSelectorFromString("runModal")
            finish(unsafeBitCast(alert.method(for: sel), to: RunModal.self)(alert, sel))
        }
    }
}
#endif
