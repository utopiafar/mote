import XCTest

/// End-to-end UI tests for foldable, wide-screen, short-phone, and live orientation/hinge transitions.
@MainActor
final class MoteFoldableUITests: XCTestCase {
    override func setUp() async throws {
        try await super.setUp()
        continueAfterFailure = false
        XCUIDevice.shared.orientation = .portrait
    }

    override func tearDown() async throws {
        XCUIDevice.shared.orientation = .portrait
        setHingeIfAvailable(angle: 0)
        try await super.tearDown()
    }

    func testEditorDraftPreservedAcrossRotationHingeAndColdReopen() {
        resetDraft()
        defer { resetDraft() }

        let service = "dev.mote.ios.fold-ui.\(UUID().uuidString)"
        let app = XCUIApplication()
        app.launchArguments = ["-MoteAppearance", "light"]
        app.launchEnvironment = [
            "MOTE_TEST_CONNECTION_SERVICE": service,
            "MOTE_TEST_RESET_SEND_QUEUE": "1",
        ]
        app.launch()

        XCTAssertTrue(app.buttons["记录"].waitForExistence(timeout: 15))
        assertInWindowAndTappable(app.buttons["记录"], in: app, name: "Home 记录 (portrait)")
        attach("fold-home-portrait")

        app.buttons["记录"].tap()
        let textField = app.textFields["mote-editor-text"]
        XCTAssertTrue(textField.waitForExistence(timeout: 10))
        textField.tap()
        let draftText = "折叠屏实时草稿保留验证"
        textField.typeText(draftText)

        app.buttons["资料说明"].tap()
        let descriptionField = app.textFields["mote-source-description"]
        XCTAssertTrue(descriptionField.waitForExistence(timeout: 5))
        descriptionField.tap()
        let sourceNote = "现场记录背景"
        descriptionField.typeText(sourceNote)

        assertInWindowAndTappable(app.buttons["保存"], in: app, name: "Editor 保存 (portrait)")
        assertInWindowAndTappable(app.buttons["返回"], in: app, name: "Editor 返回 (portrait)")
        attach("fold-editor-before-transition")

        // Live transition 1: unfold hinge (on iPhone Duo) and rotate to landscape.
        setHingeIfAvailable(angle: .pi)
        XCUIDevice.shared.orientation = .landscapeLeft
        waitForLayoutSettle()

        XCTAssertTrue(textField.waitForExistence(timeout: 5), "Editor text field disappeared after live expand/rotate")
        XCTAssertEqual(textField.value as? String, draftText, "Unsaved draft text must survive live expand/rotate")
        XCTAssertEqual(descriptionField.value as? String, sourceNote, "Source description must survive live expand/rotate")
        assertInWindowAndTappable(app.buttons["保存"], in: app, name: "Editor 保存 (landscape/unfolded)")
        assertInWindowAndTappable(app.buttons["返回"], in: app, name: "Editor 返回 (landscape/unfolded)")

        let expandedWindow = app.windows.firstMatch.frame
        if expandedWindow.width >= 600 {
            XCTAssertLessThanOrEqual(
                textField.frame.width, 720,
                "Wide editor text field should cap readable width instead of \(textField.frame.width)pt"
            )
        }
        attach("fold-editor-after-expand")

        // Live transition 2: refold hinge (on iPhone Duo) and rotate back to portrait.
        setHingeIfAvailable(angle: 0)
        XCUIDevice.shared.orientation = .portrait
        waitForLayoutSettle()

        XCTAssertTrue(textField.waitForExistence(timeout: 5), "Editor text field disappeared after refold")
        XCTAssertEqual(textField.value as? String, draftText, "Unsaved draft text must survive refold")
        XCTAssertEqual(descriptionField.value as? String, sourceNote, "Source description must survive refold")
        assertInWindowAndTappable(app.buttons["保存"], in: app, name: "Editor 保存 (refolded)")
        attach("fold-editor-after-refold")

        app.buttons["返回"].tap()
        XCTAssertTrue(app.buttons["继续草稿"].waitForExistence(timeout: 10), "Home should show 继续草稿 after leaving editor")

        // Cold reopen: draft must persist from disk.
        app.terminate()
        app.launch()
        XCTAssertTrue(app.buttons["继续草稿"].waitForExistence(timeout: 15), "继续草稿 must persist across cold reopen")
        app.buttons["继续草稿"].tap()
        XCTAssertTrue(textField.waitForExistence(timeout: 10))
        XCTAssertEqual(textField.value as? String, draftText, "Draft text must survive cold reopen")
        if !descriptionField.exists {
            app.buttons["资料说明"].tap()
        }
        XCTAssertTrue(descriptionField.waitForExistence(timeout: 5))
        XCTAssertEqual(descriptionField.value as? String, sourceNote, "Source description must survive cold reopen")
    }

    func testHomeAndProfileSplitPaneAdaptAcrossOrientationsAndPreserveRoute() {
        resetDraft()
        defer { resetDraft() }

        let service = "dev.mote.ios.fold-profile.\(UUID().uuidString)"
        let app = XCUIApplication()
        app.launchArguments = ["-MoteAppearance", "light"]
        app.launchEnvironment = [
            "MOTE_TEST_CONNECTION_SERVICE": service,
            "MOTE_TEST_RESET_SEND_QUEUE": "1",
        ]
        app.launch()

        XCTAssertTrue(app.buttons["我的 Mote"].waitForExistence(timeout: 15))
        for label in ["我的 Mote", "搜索", "问一问", "记录", "拍照", "录音", "连接"] {
            assertInWindowAndTappable(app.buttons[label], in: app, name: "Home \(label) portrait")
        }

        // Rotate Home to landscape and verify all primary controls remain visible and >=44pt.
        setHingeIfAvailable(angle: .pi)
        XCUIDevice.shared.orientation = .landscapeLeft
        waitForLayoutSettle()

        let landscapeWindow = app.windows.firstMatch.frame
        for label in ["我的 Mote", "搜索", "问一问", "记录", "拍照", "录音"] {
            assertInWindowAndTappable(app.buttons[label], in: app, name: "Home \(label) landscape")
        }
        if landscapeWindow.width >= 600 && landscapeWindow.height >= 500 {
            let recordFrame = app.buttons["记录"].frame
            XCTAssertLessThan(
                recordFrame.maxX, landscapeWindow.width * 0.55,
                "Wide Home should place quick actions in the leading rail instead of stretching across the window"
            )
        }
        attach("fold-home-landscape")

        // Open Profile -> Settings -> Connection & Device, then rotate and verify route retention.
        app.buttons["我的 Mote"].tap()
        XCTAssertTrue(app.buttons["设置"].waitForExistence(timeout: 10))
        app.buttons["设置"].tap()
        XCTAssertTrue(app.buttons["settings-connection-card"].waitForExistence(timeout: 10))

        if landscapeWindow.width >= 600 && landscapeWindow.height >= 500 {
            let sidebarItem = app.buttons["menu-library"]
            let detailCard = app.buttons["settings-connection-card"]
            XCTAssertTrue(sidebarItem.exists, "Wide ProfileMenu should keep sidebar visible alongside Settings")
            XCTAssertLessThanOrEqual(
                sidebarItem.frame.maxX, detailCard.frame.minX + 8,
                "Profile sidebar must sit to the left of Settings detail pane"
            )
            XCTAssertTrue(app.buttons["profile-sidebar-back"].exists, "Wide sidebar should expose dedicated home return button")
        }
        attach("fold-profile-settings-landscape")

        app.buttons["settings-connection-card"].tap()
        XCTAssertTrue(app.staticTexts["连接与设备"].waitForExistence(timeout: 10))

        // Rotate back to portrait and verify subpage route is preserved without popping.
        setHingeIfAvailable(angle: 0)
        XCUIDevice.shared.orientation = .portrait
        waitForLayoutSettle()
        XCTAssertTrue(app.staticTexts["连接与设备"].waitForExistence(timeout: 5), "Subpage route 连接与设备 must survive live rotation")

        app.buttons["返回"].tap()
        XCTAssertTrue(app.staticTexts["设置"].waitForExistence(timeout: 5))
        app.buttons["返回"].tap()
        XCTAssertTrue(app.buttons["menu-library"].waitForExistence(timeout: 5))
        app.buttons["profile-sidebar-back"].tap()
        XCTAssertTrue(app.buttons["我的 Mote"].waitForExistence(timeout: 10))
    }

    func testConnectionOnboardingActionsVisibleAndConfirmationPreservesInputAcrossRotation() {
        let app = XCUIApplication()
        app.launchArguments = ["-MoteConnectPreview", "-MoteAppearance", "light"]
        app.launch()

        XCTAssertTrue(app.staticTexts["连接你的 Mote"].waitForExistence(timeout: 15))
        for orientation in [UIDeviceOrientation.portrait, .landscapeLeft] {
            XCUIDevice.shared.orientation = orientation
            waitForLayoutSettle()
            let scan = app.buttons["扫描二维码"]
            let paste = app.buttons["粘贴邀请"]
            let file = app.buttons["选择邀请文件"]
            XCTAssertTrue(scan.waitForExistence(timeout: 5))
            assertInWindowAndTappable(scan, in: app, name: "Connection 扫描二维码 (\(orientation.rawValue))")
            if !paste.isHittable {
                app.swipeUp()
                waitForLayoutSettle()
            }
            assertInWindowAndTappable(paste, in: app, name: "Connection 粘贴邀请 (\(orientation.rawValue))")
            if !file.isHittable {
                app.swipeUp()
                waitForLayoutSettle()
            }
            assertInWindowAndTappable(file, in: app, name: "Connection 选择邀请文件 (\(orientation.rawValue))")
            if orientation == .landscapeLeft {
                attach("fold-connection-landscape")
            }
        }
        app.terminate()

        // Confirmation state: verify typed device name survives rotation and respects readable form width.
        let confirmApp = XCUIApplication()
        confirmApp.launchArguments = ["-MoteConnectPreview", "-MoteAppearance", "light"]
        confirmApp.launchEnvironment = [
            "MOTE_TEST_STATE": "confirm",
            "MOTE_TEST_PENDING": "2",
            "MOTE_TEST_INVITATION": Self.validInvitationJSON(),
        ]
        confirmApp.launch()

        let nameField = confirmApp.textFields["设备名称"]
        XCTAssertTrue(nameField.waitForExistence(timeout: 15))
        nameField.tap()
        nameField.typeText(" Duo")

        let editedValue = nameField.value as? String ?? ""
        XCTAssertTrue(editedValue.contains("Duo"), "Device name field should reflect typed suffix, got: \(editedValue)")

        XCUIDevice.shared.orientation = .landscapeLeft
        waitForLayoutSettle()
        XCTAssertEqual(nameField.value as? String, editedValue, "Typed device name must survive rotation")
        if confirmApp.windows.firstMatch.frame.width >= 600 {
            XCTAssertLessThanOrEqual(
                nameField.frame.width, 600,
                "Wide confirmation form field should remain readable width instead of \(nameField.frame.width)pt"
            )
        }
        confirmApp.terminate()
    }

    func testLibraryAndConversationPreserveInputAndBoundsAcrossRotation() {
        // 1. Library search + filter sheet in landscape
        let libraryApp = XCUIApplication()
        libraryApp.launchArguments = ["-MoteLibraryPreview", "-MoteLibraryState", "library", "-MoteAppearance", "light"]
        libraryApp.launch()

        let searchField = libraryApp.textFields["library-search"]
        XCTAssertTrue(searchField.waitForExistence(timeout: 15))
        searchField.tap()
        searchField.typeText("暖气")

        XCUIDevice.shared.orientation = .landscapeLeft
        waitForLayoutSettle()
        XCTAssertEqual(searchField.value as? String, "暖气", "Library search text must survive rotation")
        XCTAssertLessThan(searchField.frame.minY, 180, "Library search field must not be pushed down by hardcoded top inset in landscape")
        let libWindow = libraryApp.windows.firstMatch.frame
        if libWindow.width >= 600 {
            XCTAssertLessThanOrEqual(searchField.frame.width, 700, "Library search field should stay within readable column")
        }

        libraryApp.buttons["library-filter"].tap()
        let closeFilter = libraryApp.buttons["关闭"]
        XCTAssertTrue(closeFilter.waitForExistence(timeout: 5), "Library filter sheet close button must be accessible in landscape")
        assertInWindowAndTappable(closeFilter, in: libraryApp, name: "Library filter 关闭 (landscape)")
        attach("fold-library-filter-landscape")
        closeFilter.tap()
        libraryApp.terminate()

        // 2. Conversation composer preserves unsent question text & readable width across rotation
        XCUIDevice.shared.orientation = .portrait
        let askApp = XCUIApplication()
        askApp.launchArguments = ["-MoteConversationPreview", "-MoteConversationState", "answered", "-MoteAppearance", "light"]
        askApp.launch()

        let composer = askApp.textFields["你的问题"]
        XCTAssertTrue(composer.waitForExistence(timeout: 15))
        composer.tap()
        composer.typeText("帮我总结下周安排")

        XCUIDevice.shared.orientation = .landscapeLeft
        waitForLayoutSettle()
        XCTAssertEqual(composer.value as? String, "帮我总结下周安排", "Unsent conversation question must survive rotation")
        let askWindow = askApp.windows.firstMatch.frame
        if askWindow.width >= 600 {
            XCTAssertLessThanOrEqual(composer.frame.width, 720, "Conversation composer should stay within readable width")
        }
        assertInWindowAndTappable(askApp.buttons["conversation-back"], in: askApp, name: "Conversation back (landscape)")
        attach("fold-conversation-landscape")
        askApp.terminate()
    }

    func testReviewFinding5WideSidebarSurvivesKeyboardOpenAndRepeatTransitionsInLandscape() throws {
        let app = XCUIApplication()
        app.launchArguments = ["-MoteAppearance", "light"]
        app.launchEnvironment = [
            "MOTE_TEST_CONNECTION_SERVICE": "dev.mote.ios.review5.\(UUID().uuidString)",
            "MOTE_TEST_RESET_SEND_QUEUE": "1",
        ]
        app.launch()
        defer { app.terminate() }

        XCTAssertTrue(app.buttons["我的 Mote"].waitForExistence(timeout: 15))
        app.buttons["我的 Mote"].tap()
        XCTAssertTrue(app.buttons["menu-library"].waitForExistence(timeout: 10))
        app.buttons["menu-library"].tap()

        let search = app.textFields["library-search"]
        XCTAssertTrue(search.waitForExistence(timeout: 10))

        let isHingeDevice = hasHingeDevice
        let wideOrientation: UIDeviceOrientation
        let alternateOrientation: UIDeviceOrientation

        if isHingeDevice {
            // Deliberately unfold hinge-enabled devices (e.g. iPhone Duo: natural unfolded portrait is 951x669)
            // and pick the natural wide landscape-aspect orientation instead of rotating the folded outer display.
            setHingeIfAvailable(angle: .pi)
            XCUIDevice.shared.orientation = .portrait
            waitForLayoutSettle()
            let unfoldedPortrait = app.windows.firstMatch.frame
            if unfoldedPortrait.width >= 600 && unfoldedPortrait.height >= 500 && unfoldedPortrait.width >= unfoldedPortrait.height {
                wideOrientation = .portrait
                alternateOrientation = .landscapeLeft
            } else {
                XCUIDevice.shared.orientation = .landscapeLeft
                waitForLayoutSettle()
                wideOrientation = .landscapeLeft
                alternateOrientation = .portrait
            }
        } else {
            XCUIDevice.shared.orientation = .landscapeLeft
            waitForLayoutSettle()
            wideOrientation = .landscapeLeft
            alternateOrientation = .portrait
        }

        let window = app.windows.firstMatch.frame
        NSLog(
            "FINDING5_WIDE_ENTRY: isHinge=%d orientation=%ld window=(%.1fx%.1f)",
            isHingeDevice ? 1 : 0,
            wideOrientation.rawValue,
            window.width,
            window.height
        )
        let isWideTwoPane = window.width >= 600 && window.height >= 500
        if isHingeDevice {
            XCTAssertTrue(
                isWideTwoPane && window.width >= window.height,
                "Hinge-enabled device must enter wide landscape two-pane geometry after unfolding instead of silently skipping Finding 5 (got \(Int(window.width))x\(Int(window.height)))"
            )
        } else if !isWideTwoPane {
            throw XCTSkip("Compact non-hinge device (\(Int(window.width))x\(Int(window.height))) cannot enter wide two-pane layout; Finding 5 wide sidebar check runs on unfolded hinge devices and wide iPads")
        }

        let sidebar = app.buttons["menu-library"]
        XCTAssertTrue(sidebar.exists, "Wide landscape ProfileMenu must show sidebar before keyboard opens")
        let initialSidebarMaxX = sidebar.frame.maxX
        XCTAssertLessThanOrEqual(initialSidebarMaxX, search.frame.minX + 8)

        // Focus search to raise the real iOS software keyboard (~370pt on iPad mini / unfolded Duo)
        search.tap()
        waitForLayoutSettle()
        for label in ["Continue", "继续"] {
            if app.buttons[label].exists {
                app.buttons[label].tap()
                waitForLayoutSettle()
            }
        }
        search.typeText("暖气")
        waitForLayoutSettle()

        XCTAssertTrue(app.keyboards.firstMatch.exists, "Software keyboard should be visible")
        XCTAssertTrue(
            sidebar.exists && sidebar.frame.width > 0,
            "Opening software keyboard in wide landscape must NOT collapse ProfileMenu sidebar"
        )
        XCTAssertLessThanOrEqual(
            sidebar.frame.maxX, search.frame.minX + 8,
            "Sidebar must remain beside library detail pane while keyboard is open (sidebar.maxX=\(sidebar.frame.maxX), search.minX=\(search.frame.minX))"
        )
        XCTAssertEqual(search.value as? String, "暖气", "Typed search text must stay intact while keyboard is open")
        NSLog(
            "FINDING5_WIDE_KB_VERIFIED: isHinge=%d window=(%.1fx%.1f) sidebar=(%.1f,%.1f,%.1f,%.1f) search=(%.1f,%.1f,%.1f,%.1f) kbExists=%d",
            isHingeDevice ? 1 : 0,
            window.width,
            window.height,
            sidebar.frame.minX,
            sidebar.frame.minY,
            sidebar.frame.width,
            sidebar.frame.height,
            search.frame.minX,
            search.frame.minY,
            search.frame.width,
            search.frame.height,
            app.keyboards.firstMatch.exists ? 1 : 0
        )
        attach("review5-wide-sidebar-with-keyboard-landscape")

        // Repeat orientation transition while draft query is present
        XCUIDevice.shared.orientation = alternateOrientation
        waitForLayoutSettle()
        XCTAssertEqual(search.value as? String, "暖气")
        XCUIDevice.shared.orientation = wideOrientation
        waitForLayoutSettle()
        XCTAssertEqual(search.value as? String, "暖气")
        XCTAssertTrue(sidebar.exists && sidebar.frame.width > 0, "Sidebar must stay present after repeat rotation")

        if isHingeDevice {
            // Also verify live hinge refold -> re-unfold preserves query and restores wide sidebar
            setHingeIfAvailable(angle: 0)
            waitForLayoutSettle()
            XCTAssertEqual(search.value as? String, "暖气", "Search query must survive live hinge refold")
            setHingeIfAvailable(angle: .pi)
            waitForLayoutSettle()
            XCTAssertEqual(search.value as? String, "暖气", "Search query must survive live hinge re-unfold")
            XCTAssertTrue(sidebar.exists && sidebar.frame.width > 0, "Sidebar must restore after live hinge re-unfold")
            XCTAssertLessThanOrEqual(sidebar.frame.maxX, search.frame.minX + 8)
            NSLog("FINDING5_HINGE_CYCLE_VERIFIED: query='暖气' sidebarWidth=%.1f", sidebar.frame.width)
        }
    }

    // MARK: - Helpers

    private var hasHingeDevice: Bool {
        #if compiler(>=6.3)
        return XCUIDevice.shared.hinge != nil
        #else
        return false
        #endif
    }

    private func setHingeIfAvailable(angle: CGFloat) {
        #if compiler(>=6.3)
        if let hinge = XCUIDevice.shared.hinge {
            hinge.angle = angle
            waitForLayoutSettle()
        }
        #endif
    }

    private func waitForLayoutSettle() {
        RunLoop.current.run(until: Date().addingTimeInterval(0.6))
    }

    private func resetDraft() {
        let app = XCUIApplication()
        app.launchArguments = ["-MoteEditorPreview", "-MoteEditorFixture", "empty"]
        app.launch()
        XCTAssertTrue(app.textFields["mote-editor-text"].waitForExistence(timeout: 15))
        app.terminate()
    }

    private func assertInWindowAndTappable(
        _ element: XCUIElement,
        in app: XCUIApplication,
        name: String,
        file: StaticString = #filePath,
        line: UInt = #line
    ) {
        XCTAssertTrue(element.exists, "\(name) does not exist", file: file, line: line)
        let window = app.windows.firstMatch.frame
        let frame = element.frame
        XCTAssertGreaterThanOrEqual(frame.width, 44 - 0.01, "\(name) width < 44pt (\(frame.width))", file: file, line: line)
        XCTAssertGreaterThanOrEqual(frame.height, 44 - 0.01, "\(name) height < 44pt (\(frame.height))", file: file, line: line)
        XCTAssertGreaterThanOrEqual(frame.minX, window.minX - 1, "\(name) clipped left (\(frame))", file: file, line: line)
        XCTAssertLessThanOrEqual(frame.maxX, window.maxX + 1, "\(name) clipped right (\(frame) vs \(window))", file: file, line: line)
        XCTAssertGreaterThanOrEqual(frame.minY, window.minY - 1, "\(name) clipped top (\(frame))", file: file, line: line)
        XCTAssertLessThanOrEqual(frame.maxY, window.maxY + 1, "\(name) clipped bottom (\(frame) vs \(window))", file: file, line: line)
        XCTAssertTrue(element.isHittable, "\(name) is not hittable", file: file, line: line)
    }

    private func attach(_ name: String) {
        let attachment = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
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
