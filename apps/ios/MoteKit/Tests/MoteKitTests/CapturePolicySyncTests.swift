import Foundation
import XCTest
@testable import MoteCentral
import MoteCore

final class CapturePolicySyncTests: XCTestCase {
    private func makeTempDir() throws -> URL {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("mote-policy-test-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: dir) }
        return dir
    }

    private func sampleEnvelopeData(revision: Int = 3, etag: String = "\"rev-3\"", iosExcluded: [String] = ["com.example.vault", "com.example.bank"]) -> Data {
        let payload: [String: Any] = [
            "revision": revision,
            "etag": etag,
            "policy": [
                "version": 1,
                "excludedApps": [
                    "android": ["com.android.only"],
                    "macos": ["com.macos.only"],
                    "ios": iosExcluded,
                ],
                "dualCaptureApps": [
                    "ios": ["com.example.visual"],
                ],
                "notificationFilter": [
                    "excludedAppIds": ["com.example.noisy"],
                    "blockedPatterns": ["verification code", "/^OTP:\\s*\\d+/"],
                ],
                "captureCadence": [
                    "screenshotMinIntervalMs": 20_000,
                    "defaultImageDedupeMode": "strict",
                ],
            ],
        ]
        return try! JSONSerialization.data(withJSONObject: payload)
    }

    func testParsePersistAndReloadAcrossStoreInstances() async throws {
        let dir = try makeTempDir()
        let store = CapturePolicyStore(directoryURL: dir)
        let data = sampleEnvelopeData()
        let sync = CapturePolicySync(store: store, minIntervalMs: 60_000) { etag in
            XCTAssertNil(etag)
            return .updated(data: data, etag: "\"header-ignored\"")
        }

        let refreshed = await sync.syncIfDue(nowMs: 1_000_000)
        XCTAssertTrue(refreshed)

        let reloaded = CapturePolicyStore(directoryURL: dir).read()
        XCTAssertEqual(reloaded.revision, 3)
        XCTAssertEqual(reloaded.etag, "\"rev-3\"")
        XCTAssertEqual(reloaded.fetchedAtMs, 1_000_000)
        XCTAssertEqual(reloaded.excludedApps, ["com.example.vault", "com.example.bank"])
        XCTAssertFalse(reloaded.excludedApps.contains("com.android.only"))
        XCTAssertEqual(reloaded.dualCaptureApps, ["com.example.visual"])
        XCTAssertEqual(reloaded.notificationExcludedAppIds, ["com.example.noisy"])
        XCTAssertEqual(reloaded.notificationBlockedPatterns, ["verification code", "/^OTP:\\s*\\d+/"])
        XCTAssertEqual(reloaded.screenshotMinIntervalMs, 20_000)
        XCTAssertEqual(reloaded.defaultImageDedupeMode, "strict")
    }

    func testIntervalThrottlingETag304AndForceRefresh() async throws {
        let dir = try makeTempDir()
        let store = CapturePolicyStore(directoryURL: dir)
        let data = sampleEnvelopeData()
        actor Counter {
            var seenETags: [String?] = []
            func record(_ etag: String?) { seenETags.append(etag) }
            func count() -> Int { seenETags.count }
        }
        let counter = Counter()
        let sync = CapturePolicySync(store: store, minIntervalMs: 60_000) { etag in
            await counter.record(etag)
            if etag == "\"rev-3\"" { return .notModified }
            return .updated(data: data, etag: nil)
        }

        let first = await sync.syncIfDue(nowMs: 1_000_000)
        XCTAssertTrue(first)
        // Within minIntervalMs -> skipped
        let skipped = await sync.syncIfDue(nowMs: 1_030_000)
        XCTAssertFalse(skipped)
        let countAfterSkip = await counter.count()
        XCTAssertEqual(countAfterSkip, 1)

        // Forced before interval -> sends If-None-Match and updates fetchedAtMs on 304
        let forced = await sync.syncIfDue(force: true, nowMs: 1_040_000)
        XCTAssertTrue(forced)
        let seen = await counter.seenETags
        XCTAssertEqual(seen, [nil, "\"rev-3\""])
        let current = await sync.current()
        XCTAssertEqual(current.fetchedAtMs, 1_040_000)
        XCTAssertEqual(current.excludedApps, ["com.example.vault", "com.example.bank"])
    }

    func testNetworkFailureRetainsLastCachedPolicy() async throws {
        let dir = try makeTempDir()
        let store = CapturePolicyStore(directoryURL: dir)
        try store.save(try CapturePolicyParser.parseEnvelope(data: sampleEnvelopeData(), fetchedAtMs: 100))

        let failing = CapturePolicySync(store: store, minIntervalMs: 1_000) { _ in
            throw CentralError.http(status: 503, code: "unavailable")
        }
        let failed = await failing.syncIfDue(force: true, nowMs: 2_000)
        XCTAssertFalse(failed)
        let retained = await failing.current()
        XCTAssertEqual(retained.excludedApps, ["com.example.vault", "com.example.bank"])
        XCTAssertEqual(retained.fetchedAtMs, 100)
    }

    func testExclusionUnionNeverWeakensLocalAndFiltersNotificationsAndScreenshots() throws {
        let policy = try CapturePolicyParser.parseEnvelope(data: sampleEnvelopeData(), fetchedAtMs: 1)
        let merged = CapturePolicyEvaluator.mergeExcludedApps(local: ["com.example.local-secret"], central: policy)
        XCTAssertEqual(merged, ["com.example.local-secret", "com.example.vault", "com.example.bank"])
        XCTAssertTrue(CapturePolicyEvaluator.isAppExcluded("COM.EXAMPLE.VAULT", policy: policy))
        XCTAssertFalse(CapturePolicyEvaluator.isAppExcluded("com.example.notes", policy: policy))

        let enabled = ShortcutSourceSettings(setupPhase: .enabled)
        let excludedNotif = IOSNotificationContent(appId: "com.example.bank", appName: "Bank", title: "Balance", text: "Hello")
        XCTAssertNil(ShortcutSourceFilter.notification(excludedNotif, settings: enabled, centralPolicy: policy))

        let noisyNotif = IOSNotificationContent(appId: "com.example.noisy", appName: "Noisy", title: "Ping", text: "Hi")
        XCTAssertNil(ShortcutSourceFilter.notification(noisyNotif, settings: enabled, centralPolicy: policy))

        let otpNotif = IOSNotificationContent(appId: "com.example.msg", appName: "Msg", title: "Login", text: "OTP: 123456")
        XCTAssertNil(ShortcutSourceFilter.notification(otpNotif, settings: enabled, centralPolicy: policy))

        let codeNotif = IOSNotificationContent(appId: "com.example.msg", appName: "Msg", title: "Your Verification Code", text: "999")
        XCTAssertNil(ShortcutSourceFilter.notification(codeNotif, settings: enabled, centralPolicy: policy))

        let allowedNotif = IOSNotificationContent(appId: "com.example.msg", appName: "Msg", title: "Lunch", text: "Noon at cafe")
        XCTAssertNotNil(ShortcutSourceFilter.notification(allowedNotif, settings: enabled, centralPolicy: policy))

        XCTAssertFalse(ShortcutSourceFilter.acceptsScreenshot(recognizedText: "OTP: 445566", settings: enabled, centralPolicy: policy))
        XCTAssertFalse(ShortcutSourceFilter.acceptsScreenshot(recognizedText: "Notes", settings: enabled, appId: "com.example.vault", centralPolicy: policy))
        XCTAssertTrue(ShortcutSourceFilter.acceptsScreenshot(recognizedText: "Roadmap review", settings: enabled, appId: "com.example.notes", centralPolicy: policy))

        let blockedCapture = CaptureUpload(
            deviceId: "dev-1",
            deviceName: "iPhone",
            capturedAt: "2026-12-17T00:00:00Z",
            source: .screen,
            appId: "com.example.vault",
            ocrText: "secret"
        )
        XCTAssertTrue(CapturePolicyEvaluator.shouldExclude(capture: blockedCapture, policy: policy))

        let allowedCapture = CaptureUpload(
            deviceId: "dev-1",
            deviceName: "iPhone",
            capturedAt: "2026-12-17T00:00:00Z",
            source: .note,
            appId: "com.example.notes",
            ocrText: "meeting notes"
        )
        XCTAssertFalse(CapturePolicyEvaluator.shouldExclude(capture: allowedCapture, policy: policy))
    }
}
