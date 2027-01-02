import AgentixCore
import SwiftUI

/// Choosing a conversation's or a member's badge: its color and glyph. A popover on iPad and the
/// Mac, a sheet on iPhone. Every change is saved at once; Automatic goes back to the automatic
/// choice for both.
struct IconPicker: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    /// The conversation whose mark this is (a member's own conversation for a member).
    let id: String
    let name: String
    let look: Look
    let custom: Bool
    var showClose = false

    @State private var shape: String?
    @State private var hex: String?

    private var shown: Look { Look(shape: shape ?? look.shape, hex: hex ?? look.hex) }
    private var isCustom: Bool { custom || shape != nil || hex != nil }
    /// The glyph groups, titled.
    private static let groupTitles = ["dev": "Build", "research": "Research", "team": "Team", "life": "Life"]

    var body: some View {
        ScrollView {
            VStack(spacing: 0) {
                row("Color") { colors }
                ForEach(Badge.groups, id: \.name) { g in
                    row(Self.groupTitles[g.name] ?? g.name) { glyphs(g.glyphs) }
                }
            }
            .padding(.top, 4)
            .padding(.bottom, 20)
        }
        .background(Color.paper.ignoresSafeArea())
        .safeAreaBar(edge: .top, spacing: 0) {
            header
        }
        .background {
            if !showClose {
                Button("Close") { dismiss() }
                    .keyboardShortcut(.cancelAction)
                    .hidden()
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .presentationCompactAdaptation(.sheet)
    }

    private var header: some View {
        ModalInspectorHeader {
            HStack(spacing: 10) {
                AgentIcon(look: shown, size: 32)
                    .animatedSwap(shown, animation: Motion.quick)
                Text(name)
                    .font(.ui(size: ModalMetrics.titleFontSize, weight: .semibold))
                    .foregroundStyle(Color.primary)
                    .lineLimit(1)
            }
        } trailing: {
            HStack(spacing: 8) {
                if isCustom {
                    ModalGlassCapsuleButton(title: "Automatic") {
                        withAnimation(Motion.quick) {
                            shape = nil
                            hex = nil
                        }
                        save(["shape": NSNull(), "color": NSNull()])
                        dismiss()
                    }
                    .transition(.spatialPop(scale: 0.88, anchor: .trailing, reduceMotion: reduceMotion))
                }
                if showClose {
                    ModalGlassCloseButton { dismiss() }
                }
            }
        }
        .animatedSwap(isCustom, animation: Motion.quick)
    }

    private func row<Content: View>(_ title: String, @ViewBuilder _ content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(title.localized).font(.ui(size: 13, weight: .semibold)).foregroundStyle(Color.ink2)
                .padding(.horizontal, 20)
            content().padding(.horizontal, 14)
        }
        .padding(.top, 10)
    }

    private var colors: some View {
        let selected = Badge.swatch(shown.hex).name
        return LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 4), count: 5), spacing: 6) {
            ForEach(Badge.palette, id: \.name) { c in
                Button {
                    withAnimation(Motion.quick) { hex = c.ink }
                    save(["color": c.ink])
                } label: {
                    Circle().fill(Badge.colors(c.ink, dark: colorScheme == .dark).ink).frame(width: 26, height: 26)
                        .overlay(Circle().strokeBorder(Color.primary, lineWidth: 2).padding(-4)
                            .opacity(selected == c.name ? 1 : 0))
                        .frame(width: 36, height: 36)
                        .hitArea(.circle)
                }
                .buttonStyle(.plain)
                .accessibilityLabel(c.name.capitalized)
                .accessibilityAddTraits(selected == c.name ? .isSelected : [])
            }
        }
        .animatedSwap(selected, animation: Motion.quick)
    }

    private func glyphs(_ names: [String]) -> some View {
        choices(names, selected: shown.shape) { n in
            AgentIcon(look: Look(shape: n, hex: shown.hex), size: 34)
        } pick: { n in
            shape = n
            save(["shape": n])
        }
    }

    private func choices<Mark: View>(_ names: [String], selected: String, @ViewBuilder mark: @escaping (String) -> Mark,
                                     pick: @escaping (String) -> Void) -> some View {
        LazyVGrid(columns: [GridItem(.adaptive(minimum: 50), spacing: 2)], alignment: .leading, spacing: 2) {
            ForEach(names, id: \.self) { n in
                Button { withAnimation(Motion.quick) { pick(n) } } label: {
                    mark(n)
                        .frame(maxWidth: .infinity, minHeight: 50)
                        .background(n == selected ? Color(.tertiarySystemFill) : .clear, in: .rect(cornerRadius: Corner.tile))
                        .hitArea(.rect)
                }
                .buttonStyle(.plain)
                .accessibilityLabel(Badge.glyph(n)?.label ?? n)
                .accessibilityAddTraits(n == selected ? .isSelected : [])
            }
        }
        .animatedSwap(selected, animation: Motion.quick)
    }

    private func save(_ change: [String: Any]) {
        Task { await model.organize(id, change) }
    }
}

/// Which conversation's mark is being picked.
struct IconPickerTarget: Equatable, Identifiable {
    let id: String
    let name: String
    let look: Look
    /// Any part of the mark was picked by hand.
    let custom: Bool
}

extension View {
    /// The picker as a sheet, for lists: a row can move to another section or place while its picker
    /// is open (a member starts working, a chat gets a message), which would close a popover on it.
    func iconPicker(_ target: Binding<IconPickerTarget?>) -> some View {
        modifier(IconPickerPresenter(target: target, popoverFor: nil))
    }

    /// The picker as a popover on a view that stays put (a pane's header), when `target` names it.
    func iconPicker(_ target: Binding<IconPickerTarget?>, for id: String) -> some View {
        modifier(IconPickerPresenter(target: target, popoverFor: id))
    }
}

/// Presents the picker and hands it the app model and navigation explicitly: on the Mac a popover's content does
/// not always inherit the presenter's environment, and a missing one there crashes the app.
private struct IconPickerPresenter: ViewModifier {
    @Environment(AppModel.self) private var model: AppModel?
    @Environment(Nav.self) private var nav: Nav?
    @Binding var target: IconPickerTarget?
    let popoverFor: String?

    func body(content: Content) -> some View {
        if let id = popoverFor {
            content.popover(isPresented: Binding(get: { target?.id == id }, set: { if !$0 { target = nil } }),
                            arrowEdge: .top) {
                if let t = target {
                    // A popover takes its size from a fixed frame; on iPhone it becomes a sheet and fills it.
                    IconPicker(id: t.id, name: t.name, look: t.look, custom: t.custom)
                        .frame(width: Idiom.isPhone ? nil : 380,
                               height: Idiom.isPhone ? nil : 520)
                        .environment(model)
                        .environment(nav)
                }
            }
        } else {
            content.sheet(item: $target) { t in
                IconPicker(id: t.id, name: t.name, look: t.look, custom: t.custom, showClose: true)
                    .frame(idealWidth: 420, idealHeight: 600)
                    .presentationSizing(.fitted)
                    .environment(model)
                    .environment(nav)
            }
        }
    }
}
