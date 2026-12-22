package dev.mote.collector

import org.junit.Assert.*
import org.junit.Test

class ActivitySessionCoalescerTest {
    private val saved = mutableListOf<ActivitySessionCoalescer.Session<Long>>()
    private val buffer = ActivitySessionCoalescer<Long> { saved += it }
    private fun sample(elapsed: Long, app: String = "a", limit: Long = 60_000) =
        buffer.observe(app, "at$elapsed", elapsed, limit, AppCollectionMode.CONTENT, elapsed)

    @Test fun checkpointKeepsBoundaryAndSwitchAndRepeatedStopFlushExactlyOnce() {
        repeat(20) { sample(it * 3000L) }
        assertTrue(saved.isEmpty())
        sample(60_000)
        assertEquals(60_000L, saved.single().durationMs)
        assertEquals("at0", saved.single().firstAt)
        assertEquals("at60000", saved.single().lastAt)
        sample(60_700)
        sample(61_000, "b")
        assertEquals(700L, saved.last().durationMs)
        assertEquals("at60000", saved.last().firstAt)
        assertEquals(60_700L, saved.last().lastObservation)
        sample(61_010, "b")
        buffer.flush()
        buffer.flush()
        assertEquals(listOf("a", "a", "b"), saved.map { it.appId })
        assertEquals(60_710L, saved.sumOf { it.durationMs })
    }

    @Test fun idleIsStrictlyOverOneMinuteAndNeverCreditsTheGap() {
        sample(0)
        sample(60_000)
        sample(62_000)
        buffer.flushIfIdle(122_000)
        assertEquals(1, saved.size)
        buffer.flushIfIdle(122_001)
        assertEquals(listOf(60_000L, 2_000L), saved.map { it.durationMs })
        sample(123_000)
        sample(124_999)
        sample(185_000)
        sample(188_000)
        sample(249_000)
        buffer.flush()
        assertEquals(listOf(60_000L, 2_000L, 3_000L), saved.map { it.durationMs })
        assertEquals("at185000", saved.last().firstAt)
        assertEquals("at188000", saved.last().lastAt)
    }

    @Test fun excludedAppBoundaryClockRegressionAndEmptyTicksCannotBridgeOrInventTime() {
        sample(1_000)
        sample(1_000)
        sample(900)
        buffer.flush()
        assertTrue(saved.isEmpty())
        sample(2_000)
        sample(12_000, limit = 5_000)
        buffer.foregroundChanged("a")
        sample(15_000)
        buffer.foregroundChanged("private")
        sample(19_000)
        buffer.flush()
        assertEquals(8_000L, saved.single().durationMs)
        assertFalse(buffer.hasDuration)
    }

    @Test fun failedWriteKeepsTheMeasuredSessionForRetry() {
        var attempts = 0
        val retry = ActivitySessionCoalescer<Unit> {
            if (attempts++ == 0) throw java.io.IOException("fixture")
            assertEquals(4_000L, it.durationMs)
        }
        for (time in listOf(0L, 4_000L)) retry.observe("a", "at$time", time, 5000, AppCollectionMode.ACTIVITY, Unit)
        assertThrows(java.io.IOException::class.java) { retry.flush() }
        assertTrue(retry.hasDuration)
        retry.flush()
        assertFalse(retry.hasDuration)
        assertEquals(2, attempts)
    }
}
