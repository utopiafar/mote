import Foundation
import XCTest
@testable import MoteCentral

final class CentralWebBridgeTests: XCTestCase {
    func testSafeHashRouteAndOriginGuard() {
        XCTAssertTrue(CentralWebRouteGuard.isSafeHashRoute("#/chat"))
        XCTAssertTrue(CentralWebRouteGuard.isSafeHashRoute("#/climate-map"))
        XCTAssertTrue(CentralWebRouteGuard.isSafeHashRoute("#/spending-ledger?tab=month"))
        XCTAssertFalse(CentralWebRouteGuard.isSafeHashRoute(""))
        XCTAssertFalse(CentralWebRouteGuard.isSafeHashRoute("https://evil.example"))
        XCTAssertFalse(CentralWebRouteGuard.isSafeHashRoute("#/../secret"))
        XCTAssertFalse(CentralWebRouteGuard.isSafeHashRoute("#/chat?loginTicket=abc"))
        XCTAssertFalse(CentralWebRouteGuard.isSafeHashRoute("javascript:alert(1)"))

        XCTAssertTrue(CentralWebRouteGuard.isAllowedOrigin(url: URL(string: "mote-app://local/index.html")!, serverUrl: "https://mote.example"))
        XCTAssertTrue(CentralWebRouteGuard.isAllowedOrigin(url: URL(string: "https://mote.example:443/#/chat")!, serverUrl: "https://mote.example"))
        XCTAssertFalse(CentralWebRouteGuard.isAllowedOrigin(url: URL(string: "https://evil.example/#/chat")!, serverUrl: "https://mote.example"))
        XCTAssertFalse(CentralWebRouteGuard.isAllowedOrigin(url: URL(string: "file:///etc/passwd")!, serverUrl: "https://mote.example"))

        XCTAssertEqual(CentralWebRouteGuard.resolveBundledRelativePath(for: URL(string: "mote-app://local/")!), "index.html")
        XCTAssertEqual(CentralWebRouteGuard.resolveBundledRelativePath(for: URL(string: "mote-app://local/assets/app.js")!), "assets/app.js")
        XCTAssertNil(CentralWebRouteGuard.resolveBundledRelativePath(for: URL(string: "mote-app://local/assets/..%2Fsecret")!))
        XCTAssertNil(CentralWebRouteGuard.resolveBundledRelativePath(for: URL(string: "https://mote.example/assets/app.js")!))
        XCTAssertEqual(CentralWebRouteGuard.mimeType(forPath: "assets/app.mjs"), "text/javascript")
        XCTAssertEqual(CentralWebRouteGuard.mimeType(forPath: "styles.css"), "text/css")
    }

    func testBuildShellURLSupportsBundledAndLiveModes() {
        let bundled = CentralWebRouteGuard.buildShellURL(
            serverUrl: "https://mote.example/",
            route: "#/climate-map",
            dark: true,
            lang: "en-US",
            embedMode: "mobile",
            useBundled: true
        )
        XCTAssertEqual(bundled?.absoluteString, "mote-app://local/?embed=mobile&theme=dark&lang=en#/climate-map")

        let live = CentralWebRouteGuard.buildShellURL(
            serverUrl: "http://127.0.0.1:47832/",
            route: "#/invalid/../../x",
            dark: false,
            lang: "zh-Hans",
            embedMode: "shell",
            useBundled: false
        )
        XCTAssertEqual(live?.absoluteString, "http://127.0.0.1:47832/?embed=shell&theme=light&lang=zh-CN#/chat")
    }

    func testBootstrapScriptEscapesClosingTagAndParsesMessages() {
        let auth = CentralWebAuthPayload(baseUrl: "https://mote.example/", token: "tok</script>123")
        let status = CentralWebCaptureStatusPayload(capturing: true, paused: false, pendingUploads: 3, policyRevision: 7)
        let js = CentralWebBridgeScript.makeBootstrapJS(auth: auth, captureStatus: status)
        XCTAssertTrue(js.contains("platform: 'ios'"))
        XCTAssertFalse(js.contains("</script>"))
        XCTAssertTrue(js.contains(#"tok<\/script>123"#))
        XCTAssertTrue(js.contains(#""baseUrl":"https:\/\/mote.example""#) || js.contains(#""baseUrl":"https://mote.example""#))

        XCTAssertEqual(CentralWebBridgeScript.parseIncomingMessage(["action": "goBack"]), .goBack)
        XCTAssertEqual(CentralWebBridgeScript.parseIncomingMessage(["action": "themeChange", "theme": "dark"]), .themeChange("dark"))
        XCTAssertNil(CentralWebBridgeScript.parseIncomingMessage(["action": "themeChange", "theme": "neon"]))
        XCTAssertEqual(CentralWebBridgeScript.parseIncomingMessage(["action": "startRecording"]), .startRecording)
        XCTAssertEqual(CentralWebBridgeScript.parseIncomingMessage(["action": "share", "title": "Hi", "url": "https://mote.example"]), .share(title: "Hi", text: nil, url: "https://mote.example"))
        XCTAssertEqual(CentralWebBridgeScript.parseIncomingMessage(["action": "haptic", "style": "medium"]), .haptic("medium"))
        XCTAssertNil(CentralWebBridgeScript.parseIncomingMessage(["action": "eval"]))
    }

    func testPluginPagesSnapshotFiltersEnabledAndSafeRoutes() throws {
        let json = """
        {
          "schemaVersion": 1,
          "revision": 4,
          "pinnedPages": ["spending-ledger", "missing"],
          "pages": [
            { "pageId": "climate-map", "packageId": "mote.climate-map", "label": "情绪气候图", "route": "#/climate-map", "group": "insight", "enabled": true },
            { "pageId": "spending-ledger", "packageId": "mote.spending-ledger", "label": "消费账本", "route": "#/spending-ledger", "group": "insight", "enabled": true },
            { "pageId": "disabled-one", "packageId": "ext.off", "label": "Off", "route": "#/off", "enabled": false },
            { "pageId": "unsafe", "packageId": "ext.bad", "label": "Bad", "route": "https://evil.example", "enabled": true }
          ]
        }
        """
        let snapshot = try JSONDecoder().decode(CentralPluginPagesSnapshot.self, from: Data(json.utf8))
        XCTAssertEqual(snapshot.enabledPages.map(\.pageId), ["climate-map", "spending-ledger"])
        XCTAssertEqual(snapshot.quickAccessPages.map(\.pageId), ["spending-ledger"])
    }
}
