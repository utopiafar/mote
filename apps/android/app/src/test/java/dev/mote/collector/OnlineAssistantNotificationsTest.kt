package dev.mote.collector

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

class OnlineAssistantNotificationsTest {
    @Test fun backgroundNeverAdmitsAPullEvenAfterDays() {
        var now = 0L
        val gate = AssistantNotificationPoller(now = { now })
        repeat(24 * 60 * 4 * 7) {
            assertFalse(gate.pullIfDue(visible = false))
            now += 15_000
        }
        assertTrue(gate.pullIfDue(visible = true))
        gate.finished()
        now += 60_000
        assertFalse(gate.pullIfDue(visible = false))
        assertTrue(gate.pullIfDue(visible = true))
    }

    @Test fun overlappingForegroundAndHeartbeatSignalsAreCoalescedFromCompletion() {
        var now = 0L
        val gate = AssistantNotificationPoller(now = { now })
        assertTrue(gate.pullIfDue(true))
        now += 120_000
        assertFalse(gate.pullIfDue(true))
        gate.finished()
        now += 59_999
        assertFalse(gate.pullIfDue(true))
        now++
        assertTrue(gate.pullIfDue(true))
        assertFalse(gate.pullIfDue(true))
    }

    @Test fun snapshotAndUploadsDoNotWaitForEachOthersBudget() {
        val executor = Executors.newFixedThreadPool(2)
        val started = CountDownLatch(1)
        val finish = CountDownLatch(1)
        val calls = AtomicInteger()
        val client = CentralClient("https://generated.invalid", "generated", transport = { method, url, body, _, _ ->
            assertEquals("GET", method)
            assertTrue(url.startsWith("https://generated.invalid/api/assistant-notifications?scope="))
            assertNull(body)
            calls.incrementAndGet()
            started.countDown()
            assertTrue(finish.await(5, TimeUnit.SECONDS))
            200 to JSONObject().put("items", JSONArray())
        })
        try {
            val reader = AssistantNotificationReader(client)
            val notice = executor.submit<JSONObject> { reader.snapshot() }
            assertTrue(started.await(2, TimeUnit.SECONDS))
            val upload = executor.submit<Boolean> { SyncQueueMetrics(SyncQueueSnapshot()).snapshot().pendingCount == 0 }
            assertTrue(upload.get(2, TimeUnit.SECONDS))
            finish.countDown()
            assertEquals(0, notice.get(2, TimeUnit.SECONDS).getJSONArray("items").length())
            run {
                assertEquals(0, executor.submit<JSONObject> { reader.snapshot() }.get(2, TimeUnit.SECONDS).getJSONArray("items").length())
            }
            assertEquals(2, calls.get())
        } finally { finish.countDown(); executor.shutdownNow() }
    }
}
