import AgentixCore
import SwiftUI

// An agent named on screen is one component everywhere (DESIGN.md "Agent span"):
// its mark inline, then its name in the link color, with no background fill. The page draws the same span
// (`.member-ref` in Web/tokens.css). Only the size changes with the place; `design-lint.js` fails on a
// mark and name drawn in any other container.

/// A standalone agent span: a progress step's agents, the command center's target.
/// `size`: the name's font size (`Font.ui`); `height`: the capsule's. The mark and the padding
/// follow from the height so every span has the same proportions.
struct AgentSpan: View {
    let look: Look
    let name: String
    var size: CGFloat = 14
    var height: CGFloat = 30
    var state: AgentState? = nil

    var body: some View {
        let mark = (height * 0.68).rounded()
        HStack(spacing: (height * 0.2).rounded()) {
            AgentIcon(look: look, size: mark, state: state)
            Text(name)
                .font(.ui(size: size))
                .foregroundStyle(Color.accentColor)
                .lineLimit(1)
        }
        .frame(height: height)
        .hitArea(Rectangle())
    }
}

/// Marks the runs of an inline agent span inside a `Text` (`AppModel.agentText`).
struct AgentSpanRun: TextAttribute {}

/// Draws the text of a view that shows `model.agentText(...)`: apply `.agentSpans` to it. The spans
/// carry their own color and draw no fill; the renderer stays the one place that would draw one.
struct AgentSpanRenderer: TextRenderer {
    func draw(layout: Text.Layout, in ctx: inout GraphicsContext) {
        for line in layout { ctx.draw(line) }
    }
}

extension View {
    /// The agent spans of `model.agentText(...)` in this view.
    func agentSpans() -> some View { textRenderer(AgentSpanRenderer()) }
}

extension AppModel {
    /// `text` with every agent's @id as an inline agent span: its mark and name, one run that never
    /// breaks, in the capsule `.agentSpans` draws. `size`: the text's font size as given to
    /// `Font.ui(size:)` (the mark takes the same scale).
    func agentText(_ text: String, size: CGFloat, all: Bool = false) -> Text {
        var out = Text(verbatim: "")
        let side = ui(size)
        for run in agentRuns(text, all: all) {
            if let a = run.agent {
                let mark = Text(Image(platformImage: AgentMarkImage.image(a.look, size: side))).baselineOffset(-side * 0.16)
                let name = Text(verbatim: AgentRef.unbroken(a.name))
                    .foregroundStyle(a.known ? Color.accentColor : Color.ink2)
                let span = Text("\(mark)\u{2060}\u{00A0}\u{2060}\(name)")
                    .customAttribute(AgentSpanRun())
                out = Text("\(out)\(span)")
            } else {
                out = Text("\(out)\(Text(verbatim: run.text))")
            }
        }
        return out
    }
}
