import XCTest
@testable import AgentixCore

final class ChatTitlePlacementTests: XCTestCase {
    /// Middle of the title in window coordinates.
    private func midX(_ p: ChatTitlePlacement, itemMinX: CGFloat, title: CGFloat) -> CGFloat {
        itemMinX + ChatTitlePlacement.leading(titleWidth: title, center: p.center, available: p.available) + title / 2
    }

    func testTitleCentersInTheChatColumn() {
        // 1360 pt window, 260 pt sidebar, 640 pt chat beside the right pane.
        let split = ChatTitlePlacement(
            detailWidth: 1100, chatWidth: 640, windowWidth: 1360, itemMinX: 264, sidebarHidden: false, hasMoreButton: true
        )
        for title in stride(from: CGFloat(60), through: 480, by: 7.5) {
            XCTAssertEqual(midX(split, itemMinX: 264, title: title), 260 + 320, accuracy: 1)
        }
        // Right pane closed: the middle of everything beside the sidebar.
        let closed = ChatTitlePlacement(
            detailWidth: 1100, chatWidth: nil, windowWidth: 1360, itemMinX: 264, sidebarHidden: false, hasMoreButton: true
        )
        XCTAssertEqual(midX(closed, itemMinX: 264, title: 200), 260 + 550, accuracy: 1)
        // Sidebar hidden: the window buttons share the column and do not move its middle.
        let wide = ChatTitlePlacement(
            detailWidth: 1360, chatWidth: 800, windowWidth: 1360, itemMinX: 150, sidebarHidden: true, hasMoreButton: true
        )
        XCTAssertEqual(midX(wide, itemMinX: 150, title: 200), 400, accuracy: 1)
    }

    func testLongTitleStaysBetweenTheControls() {
        let p = ChatTitlePlacement(
            detailWidth: 900, chatWidth: 420, windowWidth: 900, itemMinX: 150, sidebarHidden: true, hasMoreButton: true
        )
        XCTAssertEqual(p.available, 420 - 150 - ChatTitlePlacement.moreButtonRoom)
        // Too wide to center: it moves right of the window buttons, and never under the `…` button.
        XCTAssertEqual(ChatTitlePlacement.leading(titleWidth: 180, center: p.center, available: p.available), 0)
        XCTAssertEqual(ChatTitlePlacement.leading(titleWidth: p.available, center: p.center, available: p.available), 0)
        // With no leading controls the trailing ones decide.
        XCTAssertEqual(ChatTitlePlacement.leading(titleWidth: 350, center: 210, available: 360), 10)
    }

    func testUnmeasuredTitleStillFits() {
        let p = ChatTitlePlacement(
            detailWidth: nil, chatWidth: nil, windowWidth: 0, itemMinX: 0, sidebarHidden: false, hasMoreButton: false
        )
        XCTAssertGreaterThanOrEqual(p.available, 80)
        XCTAssertGreaterThanOrEqual(ChatTitlePlacement.leading(titleWidth: 100, center: p.center, available: p.available), 0)
    }
}
