import Foundation
import XCTest
import MoteCentral
import MoteCore
import MoteStorage
@testable import Mote

@MainActor
final class HomeAccessTests: XCTestCase {
    private func connection(_ id: String) -> StoredConnection {
        StoredConnection(serverUrl: "https://generated.invalid", token: "generated-\(id)",
                         credentialId: id, scope: "owner")
    }

    func testSameEndpointWithNewCredentialCannotReuseOfflineHighlights() async {
        let first = connection("first")
        var current = first
        let model = HomeModel(
            localState: { HomeLocalState(connection: current, hasDraft: true, pendingCount: 0) },
            insightLoader: { _ in [] },
            originalsLoader: { _ in [] },
            calendarNeedsLoader: { selected in
                guard selected == first else { throw URLError(.notConnectedToInternet) }
                return [HomeHighlight(id: "generated", kind: .schedule, title: "Generated event", detail: "")]
            }
        )
        await model.refresh()
        XCTAssertEqual(model.presentation.highlights.map(\.id), ["generated"])
        current = connection("second")
        await model.refresh()
        XCTAssertTrue(model.presentation.highlights.isEmpty)
        XCTAssertTrue(model.presentation.hasDraft)
    }

    func testSignOutDuringOriginalsReadDiscardsLateRowsAndStopsDependentReads() async throws {
        var current: StoredConnection? = connection("first")
        let preview = try JSONDecoder().decode(CapturePreview.self, from: Data("""
            {"id":"10000000-0000-4000-8000-000000000001","capturedAt":"\(ISO8601DateFormatter().string(from: Date()))",
             "deviceId":"generated","deviceName":"Generated phone","platform":"ios","source":"note","appName":"",
             "windowTitle":"","durationMs":0,"hasImage":false,"ocr":{"status":"skipped"},"textPreview":"Generated note"}
            """.utf8))
        var readsAfterSignOut: [String] = []
        let model = HomeModel(
            localState: { HomeLocalState(connection: current, hasDraft: false, pendingCount: 0) },
            insightLoader: { _ in
                if current == nil { readsAfterSignOut.append("insights") }
                return []
            },
            originalsLoader: { _ in
                current = nil
                return [preview]
            },
            calendarNeedsLoader: { _ in
                if current == nil { readsAfterSignOut.append("calendar") }
                return []
            }
        )
        await model.refresh()
        XCTAssertNil(current)
        XCTAssertTrue(model.presentation.days.isEmpty)
        XCTAssertEqual(readsAfterSignOut, [])
    }

    func testOfflineHomeExpiresCentralOriginalsAndCalendarNeedsButKeepsDraft() async throws {
        let local = HomeLocalState(connection: connection("first"), hasDraft: true, pendingCount: 1)
        let preview = try JSONDecoder().decode(CapturePreview.self, from: Data("""
            {"id":"10000000-0000-4000-8000-000000000001","capturedAt":"2026-11-05T08:00:00Z",
             "deviceId":"generated","deviceName":"Generated phone","platform":"ios","source":"note","appName":"",
             "windowTitle":"","durationMs":0,"hasImage":false,"ocr":{"status":"skipped"},"textPreview":"Generated note"}
            """.utf8))
        let actions = try JSONDecoder().decode([CalendarAction].self, from: Data(ScheduleModel.actionJSON.utf8))
        let need = try XCTUnwrap(CalendarActionPolicy.homeHighlights(actions).first)

        let loadedAt = try XCTUnwrap(CentralTimestamp.parse("2026-11-07T12:00:00Z"))
        let nextDay = loadedAt.addingTimeInterval(25 * 3600)
        var now = loadedAt
        func read<T>(_ rows: [T]) throws -> [T] {
            guard now == loadedAt else { throw URLError(.notConnectedToInternet) }
            return rows
        }

        weak var home: HomeModel?
        var beforeRetry: HomePresentation?
        let model = HomeModel(
            now: { now },
            localState: { local },
            insightLoader: { _ in try read([]) },
            originalsLoader: { _ in
                XCTAssertEqual(home?.refreshStartedAt, now)
                if now == nextDay { beforeRetry = home?.presentation }
                return try read([preview])
            },
            calendarNeedsLoader: { _ in try read([need]) }
        )
        home = model
        await model.refresh()
        let fresh = model.presentation
        XCTAssertEqual(fresh.days.flatMap(\.originals).map(\.id), [preview.id])
        XCTAssertEqual(fresh.highlights, [need])

        now = loadedAt.addingTimeInterval(60)
        await model.refresh()
        XCTAssertEqual(model.presentation.days, fresh.days)
        XCTAssertEqual(model.presentation.highlights, fresh.highlights)

        now = nextDay
        await model.refresh()
        let loading = try XCTUnwrap(beforeRetry)
        for (phase, snapshot) in [("during retry", loading), ("after failure", model.presentation)] {
            XCTAssertFalse(snapshot.days.flatMap(\.originals).contains { $0.id == preview.id }, phase)
            XCTAssertFalse(snapshot.highlights.contains { $0.id == need.id }, phase)
            XCTAssertTrue(snapshot.hasDraft, phase)
        }
    }
}
