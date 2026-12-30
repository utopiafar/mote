import SwiftUI
import XCTest
@testable import MoteDesign

final class MoteAdaptiveLayoutTests: XCTestCase {
    func testRegularAndShortPhonesStayCompactSinglePane() {
        let iphone17 = MoteAdaptiveLayout(
            size: CGSize(width: 402, height: 874),
            horizontalSizeClass: .compact,
            verticalSizeClass: .regular
        )
        XCTAssertEqual(iphone17.widthClass, .compact)
        XCTAssertFalse(iphone17.usesWideColumn)
        XCTAssertFalse(iphone17.usesTwoPaneLayout)
        XCTAssertFalse(iphone17.isCompactHeight)
        XCTAssertFalse(iphone17.isShortPortrait)
        XCTAssertEqual(iphone17.photoGridColumns, 1)

        let iphoneSE = MoteAdaptiveLayout(
            size: CGSize(width: 375, height: 667),
            horizontalSizeClass: .compact,
            verticalSizeClass: .regular
        )
        XCTAssertEqual(iphoneSE.widthClass, .compact)
        XCTAssertFalse(iphoneSE.usesTwoPaneLayout)
        XCTAssertTrue(iphoneSE.isShortPortrait)
        XCTAssertLessThanOrEqual(iphoneSE.scanFrameSize, 236)

        // iPhone Duo folded outer display: 1398x2034 @3x = 466x678 pt
        let duoOuter = MoteAdaptiveLayout(
            size: CGSize(width: 466, height: 678),
            horizontalSizeClass: .compact,
            verticalSizeClass: .regular
        )
        XCTAssertEqual(duoOuter.widthClass, .compact)
        XCTAssertFalse(duoOuter.usesWideColumn)
        XCTAssertFalse(duoOuter.usesTwoPaneLayout)
        XCTAssertTrue(duoOuter.isShortPortrait)
        XCTAssertEqual(duoOuter.pageMargin, MoteMetrics.pageMargin)
    }

    func testLandscapePhoneAvoidsTwoPaneSplitWhileCappingWideColumns() {
        let phoneLandscape = MoteAdaptiveLayout(
            size: CGSize(width: 874, height: 402),
            horizontalSizeClass: .compact,
            verticalSizeClass: .compact
        )
        XCTAssertEqual(phoneLandscape.widthClass, .expanded)
        XCTAssertTrue(phoneLandscape.isCompactHeight)
        XCTAssertTrue(phoneLandscape.usesWideColumn)
        XCTAssertFalse(phoneLandscape.usesTwoPaneLayout)
        XCTAssertLessThan(phoneLandscape.heroMaxHeight, 225)
        XCTAssertLessThanOrEqual(phoneLandscape.scanFrameSize, 212)

        let seLandscape = MoteAdaptiveLayout(
            size: CGSize(width: 667, height: 375),
            horizontalSizeClass: .compact,
            verticalSizeClass: .compact
        )
        XCTAssertTrue(seLandscape.isCompactHeight)
        XCTAssertFalse(seLandscape.usesTwoPaneLayout)
        XCTAssertLessThanOrEqual(seLandscape.scanFrameSize, 185)
    }

    func testUnfoldedDuoAndTabletEnableTwoPaneAndReadableWidths() {
        // iPhone Duo unfolded inner portrait: 2007x2853 @3x = 669x951 pt
        let duoInnerPortrait = MoteAdaptiveLayout(
            size: CGSize(width: 669, height: 951),
            horizontalSizeClass: .regular,
            verticalSizeClass: .regular
        )
        XCTAssertEqual(duoInnerPortrait.widthClass, .medium)
        XCTAssertTrue(duoInnerPortrait.usesWideColumn)
        XCTAssertTrue(duoInnerPortrait.usesTwoPaneLayout)
        XCTAssertEqual(duoInnerPortrait.sidebarWidth, 264)
        XCTAssertEqual(duoInnerPortrait.homeRailWidth, 268)
        XCTAssertGreaterThanOrEqual(duoInnerPortrait.photoGridColumns, 2)

        // iPhone Duo unfolded inner landscape: 2853x2007 @3x = 951x669 pt
        let duoInnerLandscape = MoteAdaptiveLayout(
            size: CGSize(width: 951, height: 669),
            horizontalSizeClass: .regular,
            verticalSizeClass: .regular
        )
        XCTAssertEqual(duoInnerLandscape.widthClass, .expanded)
        XCTAssertTrue(duoInnerLandscape.usesWideColumn)
        XCTAssertTrue(duoInnerLandscape.usesTwoPaneLayout)
        XCTAssertEqual(duoInnerLandscape.sidebarWidth, 304)
        XCTAssertEqual(duoInnerLandscape.homeRailWidth, 316)
        XCTAssertEqual(duoInnerLandscape.readingMaxWidth, 680)
        XCTAssertEqual(duoInnerLandscape.formMaxWidth, 540)
        XCTAssertEqual(duoInnerLandscape.sheetMaxWidth, 560)
        XCTAssertEqual(duoInnerLandscape.pageMargin, 24)
        XCTAssertGreaterThanOrEqual(duoInnerLandscape.photoGridColumns, 3)

        // iPad mini (A17 Pro): 744x1133 portrait and 1133x744 landscape
        let ipadMiniPortrait = MoteAdaptiveLayout(
            size: CGSize(width: 744, height: 1133),
            horizontalSizeClass: .regular,
            verticalSizeClass: .regular
        )
        XCTAssertTrue(ipadMiniPortrait.usesTwoPaneLayout)

        let ipadMiniLandscape = MoteAdaptiveLayout(
            size: CGSize(width: 1133, height: 744),
            horizontalSizeClass: .regular,
            verticalSizeClass: .regular
        )
        XCTAssertEqual(ipadMiniLandscape.widthClass, .expanded)
        XCTAssertTrue(ipadMiniLandscape.usesTwoPaneLayout)
    }

    func testKeyboardIgnoredSceneSizePreservesTwoPaneWhileHonoringWindowResize() {
        // Software keyboard shrinks content height from 669 -> 310 on Duo unfolded landscape (951pt wide)
        let duoWithKeyboard = MoteAdaptiveScreen<EmptyView>.resolveSceneSize(
            contentSize: CGSize(width: 951, height: 310),
            keyboardIgnoredSceneSize: CGSize(width: 951, height: 669)
        )
        XCTAssertEqual(duoWithKeyboard, CGSize(width: 951, height: 669))
        let duoLayout = MoteAdaptiveLayout(size: duoWithKeyboard, horizontalSizeClass: .regular, verticalSizeClass: .regular)
        XCTAssertTrue(duoLayout.usesTwoPaneLayout)

        // Genuine window height reduction (without keyboard) updates both proxies
        let shallowWindow = MoteAdaptiveScreen<EmptyView>.resolveSceneSize(
            contentSize: CGSize(width: 951, height: 420),
            keyboardIgnoredSceneSize: CGSize(width: 951, height: 420)
        )
        XCTAssertEqual(shallowWindow, CGSize(width: 951, height: 420))
        XCTAssertFalse(MoteAdaptiveLayout(size: shallowWindow).usesTwoPaneLayout)

        // Width change during live rotation/fold immediately adopts new content size
        let rotated = MoteAdaptiveScreen<EmptyView>.resolveSceneSize(
            contentSize: CGSize(width: 466, height: 678),
            keyboardIgnoredSceneSize: CGSize(width: 951, height: 669)
        )
        XCTAssertEqual(rotated, CGSize(width: 466, height: 678))
    }
}
