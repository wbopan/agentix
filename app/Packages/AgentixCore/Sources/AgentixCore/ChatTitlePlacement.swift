import CoreGraphics

/// Centers the main chat's title in its column of the Mac window toolbar. `center` and `available` are
/// measured from the leading edge of the title's toolbar item.
public struct ChatTitlePlacement: Equatable, Sendable {
    /// Middle of the chat column.
    public let center: CGFloat
    /// Room up to the controls at the column's trailing edge.
    public let available: CGFloat

    /// The `…` button with its margins, and the right pane's toggle, which sits in the chat column while the pane is closed.
    static let moreButtonRoom: CGFloat = 60
    static let paneToggleRoom: CGFloat = 60

    /// - Parameters:
    ///   - detailWidth: everything right of the sidebar, nil before layout.
    ///   - chatWidth: the chat's column beside an open right pane, nil when the pane is closed.
    ///   - windowWidth: zero until the item is measured, like `itemMinX`, its leading edge in the window.
    public init(
        detailWidth: CGFloat?, chatWidth: CGFloat?, windowWidth: CGFloat, itemMinX: CGFloat,
        sidebarHidden: Bool, hasMoreButton: Bool
    ) {
        let detail = detailWidth ?? chatWidth ?? 520
        let column = chatWidth ?? detail
        // Before the first measurement: past the window buttons and the sidebar toggle, or past the sidebar.
        let inset = windowWidth > 0 ? max(0, itemMinX - (windowWidth - detail)) : (sidebarHidden ? 160 : 8)
        let trailing = (hasMoreButton ? Self.moreButtonRoom : 12) + (chatWidth == nil ? Self.paneToggleRoom : 0)
        center = column / 2 - inset
        available = max(80, column - inset - trailing)
    }

    /// The title's leading inset: centered, or as close as the controls on either side allow.
    public static func leading(titleWidth: CGFloat, center: CGFloat, available: CGFloat) -> CGFloat {
        max(0, min(center - titleWidth / 2, available - titleWidth)).rounded(.down)
    }
}
