import Foundation
import Testing
@testable import MoteCentral

struct QueryRunStreamTests {
    @Test func parsesSnapshotResetDeltasAndDone() {
        var parser = QueryRunStreamParser()
        let lines = [
            ": keepalive",
            "",
            "event: snapshot",
            #"data: {"type":"snapshot","status":"running","text":"Interim","events":[]}"#,
            "",
            "event: reset",
            #"data: {"type":"reset"}"#,
            "",
            "event: delta",
            #"data: {"type":"delta","delta":"Hello "}"#,
            "",
            "event: delta",
            #"data: {"type":"delta","delta":"**world**"}"#,
            "",
            "event: done",
            #"data: {"type":"done","run":{"id":"run-1","status":"completed","createdAt":"2026-09-15T00:00:00Z","updatedAt":"2026-09-15T00:00:01Z","events":[]}}"#,
            "",
        ]

        var events: [QueryRunStreamEvent] = []
        for line in lines {
            if let event = parser.consumeLine(line) {
                events.append(event)
            }
        }

        #expect(events.count == 5)
        #expect(events[0] == .snapshot(status: .running, text: "Interim", events: []))
        #expect(events[1] == .reset)
        #expect(events[2] == .delta("Hello "))
        #expect(events[3] == .delta("**world**"))
        if case .done(let run) = events[4] {
            #expect(run.id == "run-1")
            #expect(run.status == .completed)
        } else {
            Issue.record("Expected .done terminal event")
        }
    }
}
