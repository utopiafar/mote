import MoteCentral
import MoteCore
import MoteDesign
import MoteStorage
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

@MainActor
private final class HostedView {
    private let window: UIWindow
    private let container: UIViewController
    private let controller: UIViewController

    init<V: View>(
        rootView: V,
        size: CGSize,
        horizontalSizeClass: UserInterfaceSizeClass,
        verticalSizeClass: UserInterfaceSizeClass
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
        hosting.safeAreaRegions = []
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
        verticalSizeClass: UserInterfaceSizeClass
    ) {
        window.frame = CGRect(origin: .zero, size: size)
        container.view.frame = CGRect(origin: .zero, size: size)
        controller.view.frame = CGRect(origin: .zero, size: size)
        applyTraits(horizontalSizeClass: horizontalSizeClass, verticalSizeClass: verticalSizeClass)
        pumpLayout()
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
