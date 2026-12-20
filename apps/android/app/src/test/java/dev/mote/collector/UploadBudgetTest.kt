package dev.mote.collector

import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import java.util.concurrent.Callable
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong

class UploadBudgetTest {
    private fun CountDownLatch.awaitReady() = assertTrue("Timed out waiting for generated request", await(3, TimeUnit.SECONDS))

    @Test fun captureFileAndCalibrationShareOneBackgroundPermitAndNestWithoutDeadlock() {
        val pool = Executors.newFixedThreadPool(3)
        val ready = CountDownLatch(3); val start = CountDownLatch(1)
        val entered = CountDownLatch(1); val release = CountDownLatch(1)
        val active = AtomicInteger(); val maximum = AtomicInteger()
        try {
            val jobs = listOf("capture", "file", "calibration").map { kind -> pool.submit(Callable {
                ready.countDown(); start.awaitReady()
                UploadBudget.background {
                    val count = active.incrementAndGet(); maximum.updateAndGet { maxOf(it, count) }
                    try {
                        entered.countDown(); release.awaitReady()
                        // The collector's inner HttpJson wrapper must not reacquire admission.
                        UploadBudget.background { kind }
                    } finally { active.decrementAndGet() }
                }
            }) }
            ready.awaitReady(); start.countDown(); entered.awaitReady()
            assertEquals(1, active.get()); release.countDown()
            assertEquals(listOf("capture", "file", "calibration"), jobs.map { it.get(3, TimeUnit.SECONDS) })
            assertEquals(1, maximum.get()); assertEquals(0, active.get())
        } finally { release.countDown(); pool.shutdownNow() }
    }

    @Test fun exceptionsReleaseBothLanesAndCrossLaneNestingInheritsOuterAdmission() {
        val budget = UploadRequestBudget(0)
        for (foreground in listOf(false, true)) {
            val failure = IllegalStateException("generated")
            try {
                if (foreground) budget.foreground<Unit> { throw failure } else budget.background<Unit> { throw failure }
                fail("Expected generated exception")
            } catch (error: IllegalStateException) { assertSame(failure, error) }
            assertEquals(7, budget.background { budget.foreground { budget.background { 7 } } })
            assertEquals(9, budget.foreground { budget.background { budget.foreground { 9 } } })
        }
    }

    @Test fun foregroundWaitingWinsThenQuietPeriodAndHintExcludeBackground() {
        val clock = AtomicLong(0); val budget = UploadRequestBudget(200) { clock.get() }
        val pool = Executors.newFixedThreadPool(3)
        val firstEntered = CountDownLatch(1); val releaseFirst = CountDownLatch(1)
        val foregroundQueued = CountDownLatch(1); val foregroundEntered = CountDownLatch(1); val releaseForeground = CountDownLatch(1)
        val backgroundEntered = CountDownLatch(1)
        try {
            val first = pool.submit { budget.background { firstEntered.countDown(); releaseFirst.awaitReady() } }
            firstEntered.awaitReady()
            val checks = AtomicInteger()
            val front = pool.submit {
                TransferRequestGuard.within({ if (checks.incrementAndGet() >= 3) foregroundQueued.countDown() }) {
                    budget.foreground { foregroundEntered.countDown(); releaseForeground.awaitReady() }
                }
            }
            foregroundQueued.awaitReady()
            val back = pool.submit { budget.background { backgroundEntered.countDown() } }
            releaseFirst.countDown(); first.get(3, TimeUnit.SECONDS); foregroundEntered.awaitReady()
            assertFalse(backgroundEntered.await(75, TimeUnit.MILLISECONDS))
            releaseForeground.countDown(); front.get(3, TimeUnit.SECONDS)
            assertFalse("Quiet time excludes a new request", backgroundEntered.await(75, TimeUnit.MILLISECONDS))
            clock.set(199); budget.foregroundHint() // Quiet deadline becomes 399, not 200.
            clock.set(200)
            assertFalse("Visible WebView interaction extends quiet time", backgroundEntered.await(75, TimeUnit.MILLISECONDS))
            clock.set(399); back.get(3, TimeUnit.SECONDS); backgroundEntered.awaitReady()
        } finally { releaseFirst.countDown(); releaseForeground.countDown(); pool.shutdownNow() }
    }

    @Test fun blockedWaitIsInterruptibleAndRechecksTheTransferGuard() {
        val budget = UploadRequestBudget(0)
        val pool = Executors.newFixedThreadPool(2)
        val active = CountDownLatch(1); val release = CountDownLatch(1)
        val checked = CountDownLatch(1); val interrupted = CountDownLatch(1)
        val invoked = AtomicBoolean(false); val revoked = AtomicBoolean(false)
        try {
            val owner = pool.submit { budget.background { active.countDown(); release.awaitReady() } }
            active.awaitReady()
            val waiting = CountDownLatch(1); val waitChecks = AtomicInteger()
            val waiter = Thread {
                try {
                    TransferRequestGuard.within({ if (waitChecks.incrementAndGet() >= 3) waiting.countDown() }) {
                        budget.background { invoked.set(true) }
                    }
                } catch (_: InterruptedException) { interrupted.countDown() }
            }
            waiter.start(); waiting.awaitReady(); waiter.interrupt(); interrupted.awaitReady(); waiter.join(1000)
            assertFalse(waiter.isAlive); assertFalse(invoked.get())
            val guardChecks = AtomicInteger()
            val guarded = pool.submit(Callable {
                try {
                    TransferRequestGuard.within({ if (guardChecks.incrementAndGet() >= 3) checked.countDown(); check(!revoked.get()) { "lease revoked" } }) {
                        budget.background { invoked.set(true) }
                    }
                    false
                } catch (_: IllegalStateException) { true }
            })
            checked.awaitReady(); revoked.set(true)
            assertTrue(guarded.get(3, TimeUnit.SECONDS)); assertFalse(invoked.get())
            release.countDown(); owner.get(3, TimeUnit.SECONDS)
            assertEquals("released", budget.background { "released" })
        } finally { release.countDown(); pool.shutdownNow() }
    }

    @Test fun customCentralTransportIsForegroundAndAttachmentAdapterRemainsBackground() {
        val pool = Executors.newFixedThreadPool(2)
        val entered = CountDownLatch(1); val release = CountDownLatch(1); val backgroundEntered = CountDownLatch(1)
        try {
            val client = CentralClient("http://127.0.0.1", "generated", transport = { _, _, _, _, _ ->
                entered.countDown(); release.awaitReady(); 200 to JSONObject().put("ok", true)
            })
            val read = pool.submit(Callable { client.get("/api/generated") })
            entered.awaitReady()
            val upload = pool.submit { UploadBudget.background { backgroundEntered.countDown() } }
            assertFalse(backgroundEntered.await(75, TimeUnit.MILLISECONDS))
            release.countDown(); assertTrue(read.get(3, TimeUnit.SECONDS).getBoolean("ok"))
            assertFalse(backgroundEntered.await(75, TimeUnit.MILLISECONDS))
            upload.get(3, TimeUnit.SECONDS)
            val attachment = CentralClient("http://127.0.0.1", "generated", backgroundRequests = true,
                transport = { _, _, _, _, _ -> UploadBudget.background { 200 to JSONObject() } })
            assertEquals(0, attachment.post("/api/generated", JSONObject()).length())
        } finally { release.countDown(); pool.shutdownNow() }
    }
}
