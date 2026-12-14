package dev.mote.collector

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.BufferedReader
import java.io.StringReader

class QueryRunStreamTest {
    @Test
    fun parsesSnapshotDeltasResetKeepaliveAndDoneInOrder() {
        val sse = buildString {
            append(": keepalive\n\n")
            append("event: snapshot\n")
            append("data: {\"type\":\"snapshot\",\"status\":\"running\",\"text\":\"Interim \",\"events\":[]}\n\n")
            append("event: reset\n")
            append("data: {\"type\":\"reset\"}\n\n")
            append("event: delta\n")
            append("data: {\"type\":\"delta\",\"delta\":\"Hello \"}\n\n")
            append("event: delta\n")
            append("data: {\"type\":\"delta\",\"delta\":\"**world**!\"}\n\n")
            append("event: done\n")
            append("data: {\"type\":\"done\",\"run\":{\"id\":\"run-1\",\"status\":\"completed\"}}\n\n")
            append("event: delta\n")
            append("data: {\"type\":\"delta\",\"delta\":\"ignored-after-done\"}\n\n")
        }

        val events = mutableListOf<QueryRunStreamEvent>()
        val accumulator = QueryRunStreamAccumulator()
        parseQueryRunSseStream(BufferedReader(StringReader(sse))) { event ->
            events.add(event)
            accumulator.apply(event)
        }

        assertEquals(5, events.size)
        assertTrue(events[0] is QueryRunStreamEvent.Snapshot)
        assertTrue(events[1] is QueryRunStreamEvent.Reset)
        assertTrue(events[4] is QueryRunStreamEvent.Done)
        assertEquals("Hello **world**!", accumulator.text)
        assertEquals("completed", (events[4] as QueryRunStreamEvent.Done).run.getString("status"))
    }

    @Test
    fun stopsImmediatelyWhenCancelled() {
        val sse = buildString {
            append("event: delta\n")
            append("data: {\"type\":\"delta\",\"delta\":\"first\"}\n\n")
            append("event: delta\n")
            append("data: {\"type\":\"delta\",\"delta\":\"second\"}\n\n")
        }
        val received = mutableListOf<String>()
        parseQueryRunSseStream(
            BufferedReader(StringReader(sse)),
            cancelled = { received.isNotEmpty() },
        ) { event ->
            if (event is QueryRunStreamEvent.Delta) received.add(event.delta)
        }
        assertEquals(listOf("first"), received)
    }
}
