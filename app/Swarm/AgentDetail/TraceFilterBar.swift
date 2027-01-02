import AgentixCore
import SwiftUI

struct TraceFilterBar: View {
    @Binding var filter: TraceFilter
    @Binding var query: String
    @Binding var searching: Bool
    var focused: FocusState<Bool>.Binding
    let errors: Int

    var body: some View {
        HStack(spacing: 6) {
            if searching {
                Image(systemName: "magnifyingglass").foregroundStyle(Color.ink2)
                TextField("Search loaded steps", text: $query)
                    .textFieldStyle(.plain)
                    .focused(focused)
                    .onAppear { focused.wrappedValue = true }
                if filter != .all {
                    Button(filter.rawValue.localized) { filter = .all }
                        .buttonStyle(.borderless)
                        .accessibilityLabel("Clear \(filter.rawValue) filter")
                }
            } else {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 3) {
                        ForEach(TraceFilter.allCases, id: \.self) { option in
                            let selected = filter == option
                            let hasErrors = option == .errors && errors > 0
                            Button {
                                Haptics.selection()
                                filter = option
                            } label: {
                                Text(hasErrors ? "\(option.rawValue.localized) \(errors)" : option.rawValue.localized)
                                    .font(.ui(size: 11.5, weight: selected ? .semibold : .medium))
                                    .foregroundStyle(hasErrors ? Color.red : selected ? Color.primary : Color.ink2)
                                    .padding(.horizontal, 7)
                                    .frame(height: 26)
                                    .background(selected ? Color.pillFill : Color.clear, in: Capsule())
                                    .hitArea(.capsule)
                            }
                            .buttonStyle(.plain)
                            .accessibilityAddTraits(selected ? .isSelected : [])
                        }
                    }
                }
            }
            Button {
                if searching { query = "" }
                searching.toggle()
            } label: {
                Image(systemName: searching ? "xmark.circle.fill" : "magnifyingglass")
                    .foregroundStyle(Color.ink2)
                    .frame(width: 28, height: 30)
                    .hitArea(.circle)
            }
            .buttonStyle(.plain)
            .accessibilityLabel(searching ? "Close Search" : "Find in Steps")
            .keyboardShortcut("f", modifiers: .command)
        }
        .font(.ui(size: 13))
        .padding(.horizontal, 10)
        .padding(.bottom, 4)
        .background(Color.paper)
    }
}
