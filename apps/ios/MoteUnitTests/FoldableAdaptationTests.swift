import MoteCentral
import MoteCore
import MoteDesign
import MoteStorage
import Network
import SwiftUI
import UIKit
import WebKit
import XCTest
@testable import Mote

@MainActor
final class FoldableAdaptationTests: XCTestCase {
    // MARK: - Healthy control (passes on base compact iPhone)

    func testHealthyControlCompactPhoneHomeAndConversationRenderWithinBounds() throws {
        let homeHost = HostedView(
            rootView: HomeView(presentation: sampleHomePresentation()) { _ in },
            size: CGSize(width: 402, height: 874),
            horizontalSizeClass: .compact,
            verticalSizeClass: .regular
        )
        defer { homeHost.tearDown() }

        XCTAssertTrue(homeHost.containsContainerScrollView(), "Compact home must keep its scrollable timeline")

        let model = makeStubConversationModel()
        let askHost = HostedView(
            rootView: ConversationView(model: model, now: Date(), calendar: .current, onBack: {}, onAddImage: {}),
            size: CGSize(width: 402, height: 874),
            horizontalSizeClass: .compact,
            verticalSizeClass: .regular
        )
        defer { askHost.tearDown() }

        let composer = try XCTUnwrap(askHost.firstDescendant(ofType: UITextField.self), "Compact conversation must mount composer UITextField")
        let composerFrame = askHost.frameInWindow(composer)
        XCTAssertGreaterThan(composerFrame.width, 200, "Compact conversation composer should fill compact bar")
        XCTAssertLessThanOrEqual(composerFrame.maxX, 402)
        XCTAssertLessThanOrEqual(composerFrame.maxY, 874)
    }

    // MARK: - TDD Failure 1: Native scene sizing & orientations metadata

    func testBundleDeclaresNativeSceneSizingAndLandscapeOrientations() throws {
        let info = try XCTUnwrap(Bundle.main.infoDictionary)
        XCTAssertNotNil(info["UILaunchScreen"], "iOS 27 requires UILaunchScreen for dynamic scene sizing")
        XCTAssertNotEqual(info["UIRequiresFullScreen"] as? Bool, true, "UIRequiresFullScreen must not opt out of scene sizing")

        let families = info["UIDeviceFamily"] as? [Int] ?? []
        XCTAssertTrue(families.contains(1) && families.contains(2), "App must support iPhone and regular-width families")

        let orientations = info["UISupportedInterfaceOrientations"] as? [String] ?? []
        XCTAssertTrue(
            orientations.contains("UIInterfaceOrientationPortrait")
                && orientations.contains("UIInterfaceOrientationLandscapeLeft")
                && orientations.contains("UIInterfaceOrientationLandscapeRight"),
            "Info.plist must explicitly declare portrait and landscape orientations for foldable & rotation adaptation, got: \(orientations)"
        )
    }

    // MARK: - TDD Failure 2: Editor scrollability on short/landscape & readable width on unfolded

    func testEditorViewScrollsOnShortScreensAndUsesReadableWidthWhenUnfolded() throws {
        let tempDir = FileManager.default.temporaryDirectory.appendingPathComponent("MoteFoldEditor-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tempDir) }

        let store = EditorDraftStore(directoryURL: tempDir)
        let longText = (1...18).map { "第 \($0) 行草稿内容，用来验证短屏横屏和展开折叠屏下的滚动与可读行宽。" }.joined(separator: "\n")
        try store.save(EditorDraft(text: longText, sourceDescription: "测试背景说明"))

        let host = HostedView(
            rootView: EditorFlowView(store: store, arguments: [], intent: .record),
            size: CGSize(width: 667, height: 375),
            horizontalSizeClass: .compact,
            verticalSizeClass: .compact
        )
        defer { host.tearDown() }

        XCTAssertTrue(
            host.containsContainerScrollView(),
            "Editor content must sit inside a ScrollView so long drafts and attachments do not clip on short/landscape heights"
        )

        let textBefore = try XCTUnwrap(host.firstDescendant(ofType: UITextView.self), "Editor must mount UITextView")
        let initialTextID = ObjectIdentifier(textBefore)
        XCTAssertEqual(textBefore.text, longText)

        // Expand live to iPhone Duo unfolded inner landscape (951x669)
        host.resize(
            to: CGSize(width: 951, height: 669),
            horizontalSizeClass: .regular,
            verticalSizeClass: .regular
        )

        let textAfterUnfold = try XCTUnwrap(host.firstDescendant(ofType: UITextView.self), "Editor UITextView must stay mounted on unfold")
        XCTAssertEqual(ObjectIdentifier(textAfterUnfold), initialTextID, "Unfolding must preserve the exact UITextView instance and cursor/focus")
        XCTAssertEqual(textAfterUnfold.text, longText, "Unfolding must preserve unsaved draft text")
        let textFrame = host.frameInWindow(textAfterUnfold)
        XCTAssertLessThanOrEqual(
            textFrame.width, 720,
            "Unfolded editor text column should stay within readable measure instead of stretching to \(textFrame.width)pt"
        )

        // Refold live back to iPhone Duo outer display (466x678)
        host.resize(
            to: CGSize(width: 466, height: 678),
            horizontalSizeClass: .compact,
            verticalSizeClass: .regular
        )
        let textAfterRefold = try XCTUnwrap(host.firstDescendant(ofType: UITextView.self))
        XCTAssertEqual(ObjectIdentifier(textAfterRefold), initialTextID, "Refolding must keep the same UITextView instance")
        XCTAssertEqual(textAfterRefold.text, longText, "Refolding must keep draft text intact")
    }

    // MARK: - TDD Failure 3: Connection onboarding scrolls on short landscape & caps wide width

    func testConnectionViewScrollsOnShortLandscapeAndCapsWideFormWidth() throws {
        let startHost = HostedView(
            rootView: ConnectionView(),
            size: CGSize(width: 667, height: 375),
            horizontalSizeClass: .compact,
            verticalSizeClass: .compact
        )
        defer { startHost.tearDown() }

        XCTAssertTrue(
            startHost.containsContainerScrollView(),
            "Connection start screen must scroll on short/landscape heights so primary actions never clip"
        )

        setenv("MOTE_TEST_STATE", "confirm", 1)
        setenv("MOTE_TEST_PENDING", "2", 1)
        setenv("MOTE_TEST_INVITATION", Self.validInvitationJSON(), 1)
        defer {
            unsetenv("MOTE_TEST_STATE")
            unsetenv("MOTE_TEST_PENDING")
            unsetenv("MOTE_TEST_INVITATION")
        }

        let confirmHost = HostedView(
            rootView: ConnectionView(),
            size: CGSize(width: 466, height: 678),
            horizontalSizeClass: .compact,
            verticalSizeClass: .regular
        )
        defer { confirmHost.tearDown() }

        let nameField = try XCTUnwrap(confirmHost.firstDescendant(ofType: UITextField.self), "Confirmation screen must mount device name field")
        let initialFieldID = ObjectIdentifier(nameField)

        // Expand live to iPhone Duo unfolded inner (951x669)
        confirmHost.resize(
            to: CGSize(width: 951, height: 669),
            horizontalSizeClass: .regular,
            verticalSizeClass: .regular
        )

        let expandedField = try XCTUnwrap(confirmHost.firstDescendant(ofType: UITextField.self))
        XCTAssertEqual(ObjectIdentifier(expandedField), initialFieldID, "Live unfold must preserve ConnectionView TextField identity")
        let expandedFrame = confirmHost.frameInWindow(expandedField)
        XCTAssertLessThanOrEqual(
            expandedFrame.width, 580,
            "Unfolded connection form field should stay within a readable width instead of \(expandedFrame.width)pt"
        )
    }

    // MARK: - TDD Failure 4: Library honors zero safe area on short landscape instead of 54pt top hack

    func testLibraryHonorsSafeAreaAndReadableWidthAcrossFoldTransitions() throws {
        let host = HostedView(
            rootView: LibraryMemoriesView(onBack: {}),
            size: CGSize(width: 667, height: 375),
            horizontalSizeClass: .compact,
            verticalSizeClass: .compact
        )
        defer { host.tearDown() }

        let searchField = try XCTUnwrap(host.firstDescendant(ofType: UITextField.self), "Library screen must mount search UITextField")
        let landscapeFrame = host.frameInWindow(searchField)
        XCTAssertLessThan(
            landscapeFrame.minY, 145,
            "With zero top safe area, Library search bar must not be pushed down by a hardcoded 54pt spacer (actual minY=\(landscapeFrame.minY))"
        )

        let fieldID = ObjectIdentifier(searchField)
        host.resize(
            to: CGSize(width: 951, height: 669),
            horizontalSizeClass: .regular,
            verticalSizeClass: .regular
        )

        let unfoldedField = try XCTUnwrap(host.firstDescendant(ofType: UITextField.self))
        XCTAssertEqual(ObjectIdentifier(unfoldedField), fieldID, "Library search UITextField identity must survive live unfold")
        let unfoldedFrame = host.frameInWindow(unfoldedField)
        XCTAssertLessThanOrEqual(
            unfoldedFrame.width, 700,
            "Unfolded Library search field should sit within readable width instead of \(unfoldedFrame.width)pt"
        )
    }

    // MARK: - TDD Failure 5: Conversation composer caps width on unfolded Duo

    func testConversationComposerUsesReadableWidthOnUnfoldedDuo() throws {
        let model = makeStubConversationModel()
        let host = HostedView(
            rootView: ConversationView(model: model, now: Date(), calendar: .current, onBack: {}, onAddImage: {}),
            size: CGSize(width: 466, height: 678),
            horizontalSizeClass: .compact,
            verticalSizeClass: .regular
        )
        defer { host.tearDown() }

        let initialField = try XCTUnwrap(host.firstDescendant(ofType: UITextField.self))
        let initialID = ObjectIdentifier(initialField)

        host.resize(
            to: CGSize(width: 951, height: 669),
            horizontalSizeClass: .regular,
            verticalSizeClass: .regular
        )

        let unfoldedField = try XCTUnwrap(host.firstDescendant(ofType: UITextField.self))
        XCTAssertEqual(ObjectIdentifier(unfoldedField), initialID, "Conversation composer UITextField must survive live unfold")
        let frame = host.frameInWindow(unfoldedField)
        XCTAssertLessThanOrEqual(
            frame.width, 720,
            "Unfolded conversation composer should sit inside a readable centered column instead of \(frame.width)pt"
        )
    }

    // MARK: - TDD Failure 6: Profile hub split-pane renders two scroll panes on unfolded & preserves WKWebView

    func testProfileMenuRendersSplitScrollPanesOnUnfoldedAndPreservesWebViewAcrossLiveResize() throws {
        let host = HostedView(
            rootView: ProfileMenuView(
                model: ProfileMenuModel(previewStatus: nil),
                settingsModel: SettingsModel(previewConnection: nil),
                screen: .settings
            ),
            size: CGSize(width: 466, height: 678),
            horizontalSizeClass: .compact,
            verticalSizeClass: .regular
        )
        defer { host.tearDown() }

        // Folded outer: single-pane (only 1 container scroll view: settings list)
        XCTAssertEqual(host.containerScrollViews().count, 1, "Folded outer ProfileMenuView(.settings) should show a single pane")

        // Unfold live to iPhone Duo inner landscape (951x669): sidebar + detail side by side (2 scroll views!)
        host.resize(
            to: CGSize(width: 951, height: 669),
            horizontalSizeClass: .regular,
            verticalSizeClass: .regular
        )
        let unfoldedScrolls = host.containerScrollViews().map { host.frameInWindow($0) }.sorted { $0.minX < $1.minX }
        XCTAssertGreaterThanOrEqual(
            unfoldedScrolls.count, 2,
            "Unfolded ProfileMenuView(.settings) should show sidebar and settings detail side by side, got \(unfoldedScrolls.count) scroll view(s)"
        )
        if unfoldedScrolls.count >= 2 {
            XCTAssertLessThanOrEqual(unfoldedScrolls[0].width, 340, "Leading sidebar width should stay compact")
            XCTAssertGreaterThanOrEqual(unfoldedScrolls[1].minX, unfoldedScrolls[0].maxX - 2, "Detail pane must sit beside sidebar")
        }

        // Now verify CentralWebShellView preserves exact WKWebView identity across 466x678 -> 951x669 -> 466x678
        let service = "dev.mote.ios.foldtest.\(UUID().uuidString)"
        setenv("MOTE_TEST_CONNECTION_SERVICE", service, 1)
        defer { unsetenv("MOTE_TEST_CONNECTION_SERVICE") }

        let store = try MoteStorage.connectionStore()
        try store.save(StoredConnection(
            serverUrl: "http://127.0.0.1:18499",
            token: "fold-test-token",
            credentialId: "fold-cred",
            scope: "owner",
            deviceId: "fold-dev",
            deviceName: "Fold Test",
            connectedAt: Date()
        ))
        defer { try? store.clear() }

        let webHost = HostedView(
            rootView: ProfileMenuView(
                model: ProfileMenuModel(previewStatus: nil),
                settingsModel: SettingsModel(previewConnection: nil),
                screen: .centralWeb(route: "#/chat", title: "中央工作台", embedMode: "mobile")
            ),
            size: CGSize(width: 466, height: 678),
            horizontalSizeClass: .compact,
            verticalSizeClass: .regular
        )
        defer { webHost.tearDown() }

        let initialWebView = try XCTUnwrap(webHost.firstDescendant(ofType: WKWebView.self))
        let webViewID = ObjectIdentifier(initialWebView)

        webHost.resize(
            to: CGSize(width: 951, height: 669),
            horizontalSizeClass: .regular,
            verticalSizeClass: .regular
        )
        let expandedWebView = try XCTUnwrap(webHost.firstDescendant(ofType: WKWebView.self))
        XCTAssertEqual(ObjectIdentifier(expandedWebView), webViewID, "Unfolding must keep the same WKWebView instance without reloading")

        webHost.resize(
            to: CGSize(width: 466, height: 678),
            horizontalSizeClass: .compact,
            verticalSizeClass: .regular
        )
        let refoldedWebView = try XCTUnwrap(webHost.firstDescendant(ofType: WKWebView.self))
        XCTAssertEqual(ObjectIdentifier(refoldedWebView), webViewID, "Refolding must keep the same WKWebView instance without reloading")
    }

    // MARK: - TDD Failure 7: Home wide layout separates leading pane & timeline scroll pane

    func testHomeViewUsesTwoPaneLayoutOnUnfoldedDuoAndSinglePaneWhenFolded() throws {
        let host = HostedView(
            rootView: HomeView(presentation: sampleHomePresentation()) { _ in },
            size: CGSize(width: 466, height: 678),
            horizontalSizeClass: .compact,
            verticalSizeClass: .regular
        )
        defer { host.tearDown() }

        let foldedScroll = try XCTUnwrap(host.containerScrollViews().first)
        XCTAssertGreaterThan(host.frameInWindow(foldedScroll).width, 400, "Folded outer Home timeline should use full width")

        host.resize(
            to: CGSize(width: 951, height: 669),
            horizontalSizeClass: .regular,
            verticalSizeClass: .regular
        )
        let unfoldedScrolls = host.containerScrollViews().map { host.frameInWindow($0) }.sorted { $0.minX < $1.minX }
        let mainTimeline = try XCTUnwrap(unfoldedScrolls.last)
        XCTAssertGreaterThanOrEqual(
            mainTimeline.minX, 240,
            "Unfolded Home should place the timeline beside a leading action rail (timeline.minX=\(mainTimeline.minX))"
        )
    }

    // MARK: - Review Finding 4: Switching CentralWeb route in wide split-pane reloads WKWebView URL

    func testReviewFinding4SwitchingCentralWebRouteInSplitPaneReloadsWebViewURL() throws {
        let server = try LoopbackHTMLServer()
        defer { server.stop() }

        let service = "dev.mote.ios.review4.\(UUID().uuidString)"
        setenv("MOTE_TEST_CONNECTION_SERVICE", service, 1)
        defer { unsetenv("MOTE_TEST_CONNECTION_SERVICE") }

        let store = try MoteStorage.connectionStore()
        try store.save(StoredConnection(
            serverUrl: server.origin,
            token: "review4-token",
            credentialId: "review4-cred",
            scope: "owner",
            deviceId: "review4-dev",
            deviceName: "Review4 Test",
            connectedAt: Date()
        ))
        defer { try? store.clear() }

        let box = CentralWebRouteBox(route: "#/plugins/climate", title: "气候地图", embedMode: "mobile")
        let host = HostedView(
            rootView: CentralWebRouteHarness(box: box),
            size: CGSize(width: 951, height: 669),
            horizontalSizeClass: .regular,
            verticalSizeClass: .regular
        )
        defer { host.tearDown() }

        let webView = try XCTUnwrap(host.firstDescendant(ofType: WKWebView.self))
        let initialID = ObjectIdentifier(webView)
        XCTAssertTrue(
            host.waitUntil { webView.url?.absoluteString.contains("#/plugins/climate") == true },
            "Initial WKWebView URL should point to climate plugin, got: \(webView.url?.absoluteString ?? "nil")"
        )

        // Direct split-pane switch from Plugin A -> Plugin B (without tearing down CentralWebShellView)
        box.route = "#/plugins/ledger"
        box.title = "消费账本"
        box.embedMode = "mobile"
        host.pump()

        let afterSwitchB = try XCTUnwrap(host.firstDescendant(ofType: WKWebView.self))
        XCTAssertEqual(ObjectIdentifier(afterSwitchB), initialID, "Switching plugin route should reuse the WKWebView")
        XCTAssertTrue(
            host.waitUntil { afterSwitchB.url?.absoluteString.contains("#/plugins/ledger") == true },
            "Switching plugin page in split-pane must load the new URL instead of staying on \(afterSwitchB.url?.absoluteString ?? "nil")"
        )

        // Direct switch from Plugin B (mobile) -> 中央工作台 (shell)
        box.route = "#/chat"
        box.title = "中央工作台"
        box.embedMode = "shell"
        host.pump()

        let afterSwitchShell = try XCTUnwrap(host.firstDescendant(ofType: WKWebView.self))
        XCTAssertEqual(ObjectIdentifier(afterSwitchShell), initialID, "Switching mobile -> shell should reuse the WKWebView")
        XCTAssertTrue(
            host.waitUntil {
                afterSwitchShell.url?.absoluteString.contains("embed=shell") == true
                    && afterSwitchShell.url?.absoluteString.contains("#/chat") == true
            },
            "Switching to shell workbench must reload with embed=shell#/chat, got: \(afterSwitchShell.url?.absoluteString ?? "nil")"
        )
    }

    // MARK: - Review Finding 6: Bottom sheets extend surfaceRaised through Face-ID bottom safe area

    func testReviewFinding6BottomSheetBackgroundExtendsThroughFaceIDBottomSafeArea() throws {
        let safeInsets = UIEdgeInsets(top: 59, left: 0, bottom: 34, right: 0)
        let sheetRoot = ZStack(alignment: .bottom) {
            Color.black.opacity(0.6).ignoresSafeArea()
            MoteBottomSheet {
                Text("筛选条件")
                    .frame(maxWidth: .infinity)
                    .frame(height: 180)
            }
        }
        .environment(\.colorScheme, .light)

        let sheetHost = HostedView(
            rootView: sheetRoot,
            size: CGSize(width: 402, height: 874),
            horizontalSizeClass: .compact,
            verticalSizeClass: .regular,
            safeAreaInsets: safeInsets
        )
        defer { sheetHost.tearDown() }

        let sheetImage = sheetHost.snapshot()
        let scrimColor = try XCTUnwrap(sheetImage.pixelRGBA(at: CGPoint(x: 201, y: 120)))
        let bodyColor = try XCTUnwrap(sheetImage.pixelRGBA(at: CGPoint(x: 201, y: 760)))
        let bottomSafeColor = try XCTUnwrap(sheetImage.pixelRGBA(at: CGPoint(x: 201, y: 860)))

        XCTAssertGreaterThan(bodyColor.distance(to: scrimColor), 0.15, "Sanity: sheet body must contrast with dark scrim")
        XCTAssertLessThan(
            bottomSafeColor.distance(to: bodyColor), 0.05,
            "MoteBottomSheet must bleed its surfaceRaised background into the 34pt Face-ID bottom safe area (body=\(bodyColor), bottomSafe=\(bottomSafeColor), scrim=\(scrimColor))"
        )

        // Also check SharePanelView under Face-ID bottom safe area
        let shareRoot = ZStack(alignment: .bottom) {
            Color.black.opacity(0.6).ignoresSafeArea()
            SharePanelView(
                content: SharePanelContent(quote: "测试引用"),
                note: .constant(""),
                descriptionText: .constant(""),
                isDescriptionExpanded: .constant(false),
                saved: false,
                errorMessage: nil,
                saveEnabled: true,
                onCancel: {},
                onSave: {}
            )
        }
        .environment(\.colorScheme, .light)

        let shareHost = HostedView(
            rootView: shareRoot,
            size: CGSize(width: 402, height: 874),
            horizontalSizeClass: .compact,
            verticalSizeClass: .regular,
            safeAreaInsets: safeInsets
        )
        defer { shareHost.tearDown() }

        let shareImage = shareHost.snapshot()
        let shareBody = try XCTUnwrap(shareImage.pixelRGBA(at: CGPoint(x: 201, y: 740)))
        let shareBottomSafe = try XCTUnwrap(shareImage.pixelRGBA(at: CGPoint(x: 201, y: 860)))
        XCTAssertLessThan(
            shareBottomSafe.distance(to: shareBody), 0.05,
            "SharePanelView must bleed surfaceRaised through Face-ID bottom safe area (body=\(shareBody), bottomSafe=\(shareBottomSafe))"
        )
    }

    // MARK: - Connected QA Gate: CentralWebShell native back must not overlap WKWebView or steal landscape IME height

    func testConnectedGateCentralWebShellBackButtonDoesNotOverlapWebViewAcrossOrientations() throws {
        let service = "dev.mote.ios.webshell-gate.\(UUID().uuidString)"
        setenv("MOTE_TEST_CONNECTION_SERVICE", service, 1)
        defer { unsetenv("MOTE_TEST_CONNECTION_SERVICE") }

        let store = try MoteStorage.connectionStore()
        try store.save(StoredConnection(
            serverUrl: "http://127.0.0.1:18499",
            token: "gate-token",
            credentialId: "gate-cred",
            scope: "owner",
            deviceId: "gate-dev",
            deviceName: "Gate Test",
            connectedAt: Date()
        ))
        defer { try? store.clear() }

        let portraitSafe = UIEdgeInsets(top: 59, left: 0, bottom: 34, right: 0)
        let host = HostedView(
            rootView: CentralWebShellView(route: "#/chat", title: "中央工作台", embedMode: "shell", onBack: {}),
            size: CGSize(width: 402, height: 874),
            horizontalSizeClass: .compact,
            verticalSizeClass: .regular,
            safeAreaInsets: portraitSafe
        )
        defer { host.tearDown() }

        let webViewPortrait = try XCTUnwrap(host.firstDescendant(ofType: WKWebView.self))
        let initialID = ObjectIdentifier(webViewPortrait)
        let portraitFrame = host.frameInWindow(webViewPortrait)
        let effectivePortraitSafeTop = host.effectiveSafeAreaInsets.top
        XCTAssertGreaterThanOrEqual(
            portraitFrame.minY, effectivePortraitSafeTop + 43,
            "In portrait shell mode, WKWebView must start below a non-overlapping 44pt native bar so '<' never overlaps WebView nav (minY=\(portraitFrame.minY), effectiveSafeTop=\(effectivePortraitSafeTop))"
        )

        // Transition live to compact phone landscape (874x402): native back must sit in a leading rail so ZERO vertical height is stolen!
        let landscapeSafe = UIEdgeInsets(top: 0, left: 59, bottom: 21, right: 59)
        host.resize(
            to: CGSize(width: 874, height: 402),
            horizontalSizeClass: .compact,
            verticalSizeClass: .compact,
            safeAreaInsets: landscapeSafe
        )
        let webViewLand = try XCTUnwrap(host.firstDescendant(ofType: WKWebView.self))
        XCTAssertEqual(ObjectIdentifier(webViewLand), initialID, "Rotating CentralWebShellView to landscape must preserve exact WKWebView instance")
        let landFrame = host.frameInWindow(webViewLand)
        let effectiveLandSafe = host.effectiveSafeAreaInsets
        XCTAssertGreaterThanOrEqual(
            landFrame.minX, effectiveLandSafe.left + 44,
            "In compact landscape shell mode, WKWebView must sit beside a leading native rail so '<' does not overlap WebView nav (minX=\(landFrame.minX), effectiveSafeLeft=\(effectiveLandSafe.left))"
        )
        XCTAssertLessThanOrEqual(
            landFrame.minY, effectiveLandSafe.top + 2,
            "In compact landscape shell mode, native chrome must NOT stack a top bar that steals scarce vertical height for landscape IME (minY=\(landFrame.minY), effectiveSafeTop=\(effectiveLandSafe.top))"
        )

        // Transition live to unfolded wide landscape (951x669) and back to portrait: repeat transition continuity!
        host.resize(
            to: CGSize(width: 951, height: 669),
            horizontalSizeClass: .regular,
            verticalSizeClass: .regular,
            safeAreaInsets: UIEdgeInsets(top: 24, left: 0, bottom: 20, right: 0)
        )
        let webViewWide = try XCTUnwrap(host.firstDescendant(ofType: WKWebView.self))
        XCTAssertEqual(ObjectIdentifier(webViewWide), initialID, "Unfolding CentralWebShellView must preserve WKWebView instance")
        let wideFrame = host.frameInWindow(webViewWide)
        let effectiveWideSafeTop = host.effectiveSafeAreaInsets.top
        XCTAssertGreaterThanOrEqual(
            wideFrame.minY, effectiveWideSafeTop + 43,
            "In wide unfolded shell mode, WKWebView must sit below native top bar so '<' never overlaps sidebar 'm.' (minY=\(wideFrame.minY), effectiveSafeTop=\(effectiveWideSafeTop))"
        )

        host.resize(
            to: CGSize(width: 402, height: 874),
            horizontalSizeClass: .compact,
            verticalSizeClass: .regular,
            safeAreaInsets: portraitSafe
        )
        let webViewRefold = try XCTUnwrap(host.firstDescendant(ofType: WKWebView.self))
        XCTAssertEqual(ObjectIdentifier(webViewRefold), initialID, "Repeat refold must preserve WKWebView instance")
    }

    // MARK: - iOS Medium 1: QR Scanner cutout mask aligns with stroke border under asymmetric safe areas

    func testMedium1ScanViewfinderMaskAlignsWithStrokeBorderUnderAsymmetricSafeArea() throws {
        setenv("MOTE_TEST_STATE", "scan", 1)
        defer { unsetenv("MOTE_TEST_STATE") }

        let asymmetricSafe = UIEdgeInsets(top: 80, left: 0, bottom: 10, right: 0)
        let host = HostedView(
            rootView: ConnectionView(),
            size: CGSize(width: 402, height: 874),
            horizontalSizeClass: .compact,
            verticalSizeClass: .regular,
            safeAreaInsets: asymmetricSafe
        )
        defer { host.tearDown() }

        let image = host.snapshot()
        // Scan vertical midline x=201 to locate the top and bottom white border lines (brightness > 0.75)
        var whiteRows: [Int] = []
        for y in 120..<760 {
            if let px = image.pixelRGBA(at: CGPoint(x: 201, y: CGFloat(y))),
               px.r > 0.75 && px.g > 0.75 && px.b > 0.75 {
                whiteRows.append(y)
            }
        }
        let topBorderY = try XCTUnwrap(whiteRows.first, "Could not locate white viewfinder top border")
        let bottomBorderY = try XCTUnwrap(whiteRows.last, "Could not locate white viewfinder bottom border")

        // Pixel 8pt INSIDE the white top border must be un-dimmed (brighter than pixel 8pt OUTSIDE above top border),
        // AND pixel 8pt INSIDE the white bottom border must be un-dimmed (brighter than pixel 8pt OUTSIDE below bottom border).
        let outsideTop = try XCTUnwrap(image.pixelRGBA(at: CGPoint(x: 201, y: CGFloat(topBorderY - 8))))
        let insideTop = try XCTUnwrap(image.pixelRGBA(at: CGPoint(x: 201, y: CGFloat(topBorderY + 8))))
        let insideBottom = try XCTUnwrap(image.pixelRGBA(at: CGPoint(x: 201, y: CGFloat(bottomBorderY - 8))))
        let outsideBottom = try XCTUnwrap(image.pixelRGBA(at: CGPoint(x: 201, y: CGFloat(bottomBorderY + 8))))

        XCTAssertGreaterThan(
            insideTop.r - outsideTop.r, 0.01,
            "Scan mask top cutout is misaligned with white border at y=\(topBorderY) (insideTop=\(insideTop), outsideTop=\(outsideTop))"
        )
        XCTAssertGreaterThan(
            insideBottom.r - outsideBottom.r, 0.01,
            "Scan mask bottom cutout is misaligned with white border at y=\(bottomBorderY) (insideBottom=\(insideBottom), outsideBottom=\(outsideBottom))"
        )

        // Verify landscape & portrait QR scanner preview rotation angles
        XCTAssertEqual(QRScanner.Preview.rotationAngle(for: .portrait), 90)
        XCTAssertEqual(QRScanner.Preview.rotationAngle(for: .portraitUpsideDown), 270)
        XCTAssertEqual(QRScanner.Preview.rotationAngle(for: .landscapeLeft), 180)
        XCTAssertEqual(QRScanner.Preview.rotationAngle(for: .landscapeRight), 0)
    }

    // MARK: - Helpers

    private func sampleHomePresentation() -> HomePresentation {
        let calendar = Calendar.current
        let today = calendar.startOfDay(for: Date())
        let facts = CaptureStatusFacts(connection: .connected, captureEnabled: true, captureLive: true, syncState: .idle)
        let highlights = [
            HomeHighlight(id: "h-1", kind: .schedule, title: "生成的日程", detail: "待补充"),
        ]
        let originals = [
            HomeOriginal(id: "o-1", capturedAt: today.addingTimeInterval(36000), title: "白板：第三季度路线图", detail: "10:00 · 照片"),
            HomeOriginal(id: "o-2", capturedAt: today.addingTimeInterval(32400), title: "暖气费按实际用量分摊", detail: "09:00 · 记录"),
        ]
        return HomePresentation(facts: facts, hasDraft: false, highlights: highlights, originals: originals, calendar: calendar)
    }

    private func makeStubConversationModel() -> ConversationModel {
        let model = ConversationModel(
            conversationId: nil,
            scope: nil,
            transport: .init(
                conversation: { _ in throw CancellationError() },
                runs: { [] },
                startRun: { _ in throw CancellationError() },
                pollRun: { _ in throw CancellationError() },
                cancelRun: { _ in throw CancellationError() },
                materialTitle: { _ in nil },
                referenceAvailable: { _, _ in false }
            ),
            onOpenOriginal: { _ in }
        )
        model.applyFixture(conversation: nil, session: ConversationSession())
        return model
    }

    private static func validInvitationJSON() -> String {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        let payload: [String: Any] = [
            "format": "mote.connection",
            "version": 1,
            "serverUrl": "https://mote.example.net",
            "code": String(repeating: "a", count: 43),
            "expiresAt": formatter.string(from: Date().addingTimeInterval(600)),
            "platforms": ["android", "ios", "macos"],
        ]
        let data = try! JSONSerialization.data(withJSONObject: payload, options: [.sortedKeys])
        return String(decoding: data, as: UTF8.self)
    }
}

private final class LoopbackHTMLServer: @unchecked Sendable {
    private let listener: NWListener
    private let queue = DispatchQueue(label: "dev.mote.ios.loopback-html")
    let port: UInt16
    var origin: String { "http://127.0.0.1:\(port)" }

    init() throws {
        let params = NWParameters.tcp
        params.requiredLocalEndpoint = NWEndpoint.hostPort(host: .ipv4(.loopback), port: .any)
        let nwListener = try NWListener(using: params)
        listener = nwListener
        let ready = DispatchSemaphore(value: 0)
        nwListener.stateUpdateHandler = { state in
            if case .ready = state { ready.signal() }
            if case .failed = state { ready.signal() }
        }
        nwListener.newConnectionHandler = { connection in
            Self.handle(connection, queue: DispatchQueue(label: "dev.mote.ios.loopback-html.conn"))
        }
        nwListener.start(queue: queue)
        _ = ready.wait(timeout: .now() + 5)
        guard let boundPort = nwListener.port?.rawValue else {
            nwListener.cancel()
            throw NSError(domain: "LoopbackHTMLServer", code: 1)
        }
        port = boundPort
    }

    func stop() {
        listener.cancel()
    }

    private static func handle(_ connection: NWConnection, queue: DispatchQueue) {
        connection.start(queue: queue)
        connection.receive(minimumIncompleteLength: 1, maximumLength: 8192) { _, _, _, _ in
            let body = "<!doctype html><html><body>Mote Loopback Stub</body></html>"
            let response = "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: \(body.utf8.count)\r\nConnection: close\r\n\r\n\(body)"
            connection.send(content: Data(response.utf8), completion: .contentProcessed { _ in
                connection.cancel()
            })
        }
    }
}

@MainActor
@Observable
private final class CentralWebRouteBox {
    var route: String
    var title: String
    var embedMode: String

    init(route: String, title: String, embedMode: String) {
        self.route = route
        self.title = title
        self.embedMode = embedMode
    }
}

private struct CentralWebRouteHarness: View {
    var box: CentralWebRouteBox

    var body: some View {
        CentralWebShellView(
            route: box.route,
            title: box.title,
            embedMode: box.embedMode,
            onBack: {}
        )
    }
}

private struct RGBAColor: CustomStringConvertible {
    let r: CGFloat
    let g: CGFloat
    let b: CGFloat
    let a: CGFloat

    var description: String {
        String(format: "rgba(%.3f,%.3f,%.3f,%.3f)", r, g, b, a)
    }

    func distance(to other: RGBAColor) -> CGFloat {
        abs(r - other.r) + abs(g - other.g) + abs(b - other.b)
    }
}

private extension UIImage {
    func pixelRGBA(at point: CGPoint) -> RGBAColor? {
        guard let cgImage else { return nil }
        let px = Int(round(point.x * scale))
        let py = Int(round(point.y * scale))
        guard px >= 0, py >= 0, px < cgImage.width, py < cgImage.height else { return nil }
        var data = [UInt8](repeating: 0, count: 4)
        let colorSpace = CGColorSpaceCreateDeviceRGB()
        guard let ctx = CGContext(
            data: &data,
            width: 1,
            height: 1,
            bitsPerComponent: 8,
            bytesPerRow: 4,
            space: colorSpace,
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        ) else { return nil }
        ctx.draw(cgImage, in: CGRect(x: -px, y: -(cgImage.height - 1 - py), width: cgImage.width, height: cgImage.height))
        return RGBAColor(
            r: CGFloat(data[0]) / 255.0,
            g: CGFloat(data[1]) / 255.0,
            b: CGFloat(data[2]) / 255.0,
            a: CGFloat(data[3]) / 255.0
        )
    }
}

@MainActor
private final class HostedView {
    private let window: UIWindow
    private let container: UIViewController
    private let controller: UIViewController

    init<V: View>(
        rootView: V,
        size: CGSize,
        horizontalSizeClass: UserInterfaceSizeClass,
        verticalSizeClass: UserInterfaceSizeClass,
        safeAreaInsets: UIEdgeInsets? = nil
    ) {
        let scene = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first
        if let scene {
            window = UIWindow(windowScene: scene)
        } else {
            window = UIWindow(frame: CGRect(origin: .zero, size: size))
        }
        window.frame = CGRect(origin: .zero, size: size)
        container = UIViewController()
        container.view.frame = CGRect(origin: .zero, size: size)
        let hosting = UIHostingController(rootView: rootView)
        if let safeAreaInsets {
            // Reset window's inherited simulator safe area by clearing hosting regions? No: keep safeAreaRegions
            // and apply explicit additionalSafeAreaInsets relative to window so Face-ID insets are deterministic.
            hosting.safeAreaRegions = .all
            container.additionalSafeAreaInsets = safeAreaInsets
        } else {
            hosting.safeAreaRegions = []
        }
        controller = hosting
        container.addChild(hosting)
        hosting.view.frame = container.view.bounds
        hosting.view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        container.view.addSubview(hosting.view)
        hosting.didMove(toParent: container)
        window.rootViewController = container
        window.makeKeyAndVisible()
        applyTraits(horizontalSizeClass: horizontalSizeClass, verticalSizeClass: verticalSizeClass)
        pumpLayout()
    }

    func resize(
        to size: CGSize,
        horizontalSizeClass: UserInterfaceSizeClass,
        verticalSizeClass: UserInterfaceSizeClass,
        safeAreaInsets: UIEdgeInsets? = nil
    ) {
        window.frame = CGRect(origin: .zero, size: size)
        container.view.frame = CGRect(origin: .zero, size: size)
        controller.view.frame = CGRect(origin: .zero, size: size)
        if let safeAreaInsets {
            container.additionalSafeAreaInsets = safeAreaInsets
        }
        applyTraits(horizontalSizeClass: horizontalSizeClass, verticalSizeClass: verticalSizeClass)
        pumpLayout()
    }

    func pump() {
        pumpLayout()
    }

    func waitUntil(timeout: TimeInterval = 2.0, condition: () -> Bool) -> Bool {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            if condition() { return true }
            RunLoop.main.run(until: Date().addingTimeInterval(0.05))
        }
        return condition()
    }

    var effectiveSafeAreaInsets: UIEdgeInsets {
        controller.view.safeAreaInsets
    }

    func snapshot() -> UIImage {
        pumpLayout()
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        let renderer = UIGraphicsImageRenderer(size: window.bounds.size, format: format)
        return renderer.image { _ in
            window.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
        }
    }

    func tearDown() {
        window.isHidden = true
        window.rootViewController = nil
    }

    func frameInWindow(_ view: UIView) -> CGRect {
        view.convert(view.bounds, to: window)
    }

    func containsContainerScrollView() -> Bool {
        !containerScrollViews().isEmpty
    }

    func containerScrollViews() -> [UIScrollView] {
        var found: [UIScrollView] = []
        collectViews(in: controller.view) { view in
            if let scroll = view as? UIScrollView, !(scroll is UITextView) {
                found.append(scroll)
            }
        }
        return found
    }

    func firstDescendant<T: UIView>(ofType type: T.Type) -> T? {
        var match: T?
        collectViews(in: controller.view) { view in
            if match == nil, let typed = view as? T {
                match = typed
            }
        }
        return match
    }

    private func applyTraits(
        horizontalSizeClass: UserInterfaceSizeClass,
        verticalSizeClass: UserInterfaceSizeClass
    ) {
        container.traitOverrides.horizontalSizeClass = horizontalSizeClass == .regular ? .regular : .compact
        container.traitOverrides.verticalSizeClass = verticalSizeClass == .regular ? .regular : .compact
    }

    private func pumpLayout() {
        window.setNeedsLayout()
        window.layoutIfNeeded()
        container.view.setNeedsLayout()
        container.view.layoutIfNeeded()
        controller.view.setNeedsLayout()
        controller.view.layoutIfNeeded()
        RunLoop.main.run(until: Date().addingTimeInterval(0.15))
        window.layoutIfNeeded()
        controller.view.layoutIfNeeded()
    }

    private func collectViews(in root: UIView, visit: (UIView) -> Void) {
        visit(root)
        for subview in root.subviews {
            collectViews(in: subview, visit: visit)
        }
    }
}
