import CoreGraphics
import Testing
@testable import AgentixCore

@Suite("DrawerDetentPolicy")
struct DrawerDetentPolicyTests {
    @Test("arms and fires once when crossing threshold, holds inside hysteresis band, disarms below")
    func thresholdAndHysteresis() {
        let s1 = DrawerDetentPolicy.step(progress: 0.15, wasArmed: false)
        #expect(!s1.armed && !s1.fireHaptic)

        let s2 = DrawerDetentPolicy.step(progress: 0.22, wasArmed: false)
        #expect(s2.armed && s2.fireHaptic)

        // Small wobble inside hysteresis band stays armed without firing again.
        let s3 = DrawerDetentPolicy.step(progress: 0.19, wasArmed: s2.armed)
        #expect(s3.armed && !s3.fireHaptic)

        let s4 = DrawerDetentPolicy.step(progress: 0.25, wasArmed: s3.armed)
        #expect(s4.armed && !s4.fireHaptic)

        // Retreating past hysteresis disarms quietly.
        let s5 = DrawerDetentPolicy.step(progress: 0.17, wasArmed: s4.armed)
        #expect(!s5.armed && !s5.fireHaptic)

        // Crossing again fires once more.
        let s6 = DrawerDetentPolicy.step(progress: 0.23, wasArmed: s5.armed)
        #expect(s6.armed && s6.fireHaptic)
    }

    @Test("phone peel uses 0.30 threshold and flick commit fires only when not yet armed")
    func phonePopAndFlickCommit() {
        let mid = DrawerDetentPolicy.step(
            progress: 0.25,
            wasArmed: false,
            threshold: DrawerDetentPolicy.phonePopThreshold
        )
        #expect(!mid.armed && !mid.fireHaptic)

        let armed = DrawerDetentPolicy.step(
            progress: 0.30,
            wasArmed: mid.armed,
            threshold: DrawerDetentPolicy.phonePopThreshold
        )
        #expect(armed.armed && armed.fireHaptic)

        #expect(DrawerDetentPolicy.shouldFireOnCommit(committed: true, wasArmed: false))
        #expect(!DrawerDetentPolicy.shouldFireOnCommit(committed: true, wasArmed: true))
        #expect(!DrawerDetentPolicy.shouldFireOnCommit(committed: false, wasArmed: false))
    }

    @Test("directionalProgress ignores wrong-way drags and non-finite inputs")
    func directionalProgressGuards() {
        #expect(DrawerDetentPolicy.directionalProgress(translationX: -80, activeWidth: 320, expectsPositive: true) == 0)
        #expect(DrawerDetentPolicy.directionalProgress(translationX: 80, activeWidth: 320, expectsPositive: true) == 0.25)
        #expect(DrawerDetentPolicy.directionalProgress(translationX: -160, activeWidth: 320, expectsPositive: false) == 0.5)
        #expect(DrawerDetentPolicy.directionalProgress(translationX: .nan, activeWidth: 320, expectsPositive: true) == 0)
        #expect(DrawerDetentPolicy.directionalProgress(translationX: 40, activeWidth: 0, expectsPositive: true) == 0)
    }

    @Test("split clamp edge fires once on wall hit and resists boundary jitter")
    func splitClampDetent() {
        let free = DrawerDetentPolicy.clampEdge(rawWidth: 400, clampedWidth: 400, minWidth: 300, maxWidth: 600, previous: nil)
        #expect(free.edge == nil && !free.fireHaptic)

        let hitMin = DrawerDetentPolicy.clampEdge(rawWidth: 298, clampedWidth: 300, minWidth: 300, maxWidth: 600, previous: free.edge)
        #expect(hitMin.edge == .min && hitMin.fireHaptic)

        let jitter = DrawerDetentPolicy.clampEdge(rawWidth: 302, clampedWidth: 302, minWidth: 300, maxWidth: 600, previous: hitMin.edge)
        #expect(jitter.edge == .min && !jitter.fireHaptic)

        let released = DrawerDetentPolicy.clampEdge(rawWidth: 310, clampedWidth: 310, minWidth: 300, maxWidth: 600, previous: jitter.edge)
        #expect(released.edge == nil && !released.fireHaptic)

        let hitMax = DrawerDetentPolicy.clampEdge(rawWidth: 605, clampedWidth: 600, minWidth: 300, maxWidth: 600, previous: released.edge)
        #expect(hitMax.edge == .max && hitMax.fireHaptic)
    }
}
