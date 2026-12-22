package dev.mote.collector

import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import java.io.File
import java.nio.file.Files
import java.time.Instant

/** Verifies UsageDurationEngine state machine invariants and crash-replay idempotency against CaptureStore. */
@org.junit.runner.RunWith(org.robolectric.RobolectricTestRunner::class)
@org.robolectric.annotation.Config(application = android.app.Application::class, sdk = [35])
class UsageDurationCollectorTest : GeneratedSyncStores() {
    private val baseWall = Instant.parse("2026-10-12T08:00:00Z").toEpochMilli()
    private val baseElapsed = 100_000L
    private fun clock(offsetMs: Long, bootId: String = "boot:1", wallDelta: Long = 0L) =
        UsageClockSnapshot(baseWall + offsetMs + wallDelta, baseElapsed + offsetMs, bootId)

    @Test fun firstRunInitializesForwardWatermarkWithoutBackfillingHistory() {
        val step = UsageDurationEngine.process(
            previous = UsageDurationState(),
            events = listOf(
                UsageEventSample(baseWall - 60_000, UsageDurationEngine.EVENT_ACTIVITY_RESUMED, "com.example.old"),
                UsageEventSample(baseWall - 10_000, UsageDurationEngine.EVENT_ACTIVITY_PAUSED, "com.example.old")
            ),
            clock = clock(0L),
            allowsApp = { true }
        )
        assertTrue(step.records.isEmpty())
        assertEquals(baseWall, step.nextState.checkpointMs)
    }

    @Test fun multiResumeProducesNonOverlappingIntervalsAndSplitsLongSessionsWithinSchemaLimits() {
        val initialized = UsageDurationEngine.process(UsageDurationState(), emptyList(), clock(0L)) { true }.nextState
        val events = listOf(
            // App A runs for 8 minutes before multi-resume switches to App B without an explicit pause for A
            UsageEventSample(baseWall + 1_000, UsageDurationEngine.EVENT_ACTIVITY_RESUMED, "com.example.a"),
            UsageEventSample(baseWall + 481_000, UsageDurationEngine.EVENT_ACTIVITY_RESUMED, "com.example.b"),
            UsageEventSample(baseWall + 541_000, UsageDurationEngine.EVENT_SCREEN_NON_INTERACTIVE, "android")
        )
        val step = UsageDurationEngine.process(initialized, events, clock(600_000L)) { true }
        assertEquals(2, step.records.size)

        val recordA = step.records[0]
        assertEquals("com.example.a", recordA.appId)
        assertEquals(480_000L, recordA.totalDurationMs)
        assertEquals(listOf(300_000L, 180_000L), recordA.slices.map { it.durationMs })

        val recordB = step.records[1]
        assertEquals("com.example.b", recordB.appId)
        assertEquals(60_000L, recordB.totalDurationMs)
        assertNull(step.nextState.openAppId)

        // Verify generated wire event matches shared captureSchema stateSeries invariants
        val wireA = UsageDurationEngine.buildEvent(recordA, "device-1", "Generated Phone", "App A")
        assertEquals("activity", wireA.getString("source"))
        assertEquals("usage_stats", wireA.getJSONObject("metadata").getJSONObject("collector").getString("method"))
        assertEquals(300_000L, wireA.getLong("durationMs"))
        val samples = wireA.getJSONObject("stateSeries").getJSONArray("samples")
        assertEquals(2, samples.length())
        assertEquals(wireA.getString("capturedAt"), samples.getJSONObject(0).getString("at"))
        assertEquals(wireA.getLong("durationMs"), samples.getJSONObject(0).getLong("durationMs"))
    }

    @Test fun collectionPausePreventsRetroactiveBackfillOfPausedInterval() {
        val active = UsageDurationEngine.process(UsageDurationState(), emptyList(), clock(0L)) { true }.nextState
        val paused = UsageDurationEngine.markPaused(active, clock(10_000L))
        assertNotNull(paused.pausedSinceMs)
        assertNull(UsageDurationEngine.queryBounds(paused, clock(600_000L)))

        // Resuming 10 minutes later advances watermark and never backfills events from the paused interval
        val resumed = UsageDurationEngine.process(
            previous = paused,
            events = listOf(
                UsageEventSample(baseWall + 60_000, UsageDurationEngine.EVENT_ACTIVITY_RESUMED, "com.example.private"),
                UsageEventSample(baseWall + 300_000, UsageDurationEngine.EVENT_ACTIVITY_PAUSED, "com.example.private")
            ),
            clock = clock(600_000L),
            allowsApp = { true }
        )
        assertTrue(resumed.records.isEmpty())
        assertNull(resumed.nextState.pausedSinceMs)
        assertEquals(baseWall + 600_000L, resumed.nextState.checkpointMs)
    }

    @Test fun rebootClockJumpAndRetentionGapDiscardAmbiguousOpenSessionWithoutFabricatingTime() {
        val initial = UsageDurationEngine.process(UsageDurationState(), emptyList(), clock(0L)) { true }.nextState
        val withOpen = UsageDurationEngine.process(
            initial,
            listOf(UsageEventSample(baseWall + 5_000, UsageDurationEngine.EVENT_ACTIVITY_RESUMED, "com.example.open")),
            clock(10_000L)
        ) { true }.nextState
        assertEquals("com.example.open", withOpen.openAppId)

        // Reboot invalidates open session: a later pause event does not bridge across reboot
        val afterReboot = UsageDurationEngine.process(
            withOpen,
            listOf(UsageEventSample(baseWall + 120_000, UsageDurationEngine.EVENT_ACTIVITY_PAUSED, "com.example.open")),
            clock(130_000L, bootId = "boot:2")
        ) { true }
        assertTrue(afterReboot.records.isEmpty())
        assertNull(afterReboot.nextState.openAppId)

        // Wall-clock jump (+1 hour) invalidates open session
        val afterJump = UsageDurationEngine.process(
            withOpen,
            listOf(UsageEventSample(baseWall + 3_620_000, UsageDurationEngine.EVENT_ACTIVITY_PAUSED, "com.example.open")),
            clock(20_000L, wallDelta = 3_600_000L)
        ) { true }
        assertTrue(afterJump.records.isEmpty())

        // >24h retention gap marks retentionGap and leaves gap unknown
        val afterGap = UsageDurationEngine.process(
            withOpen,
            listOf(UsageEventSample(baseWall + 90_000_000L, UsageDurationEngine.EVENT_ACTIVITY_PAUSED, "com.example.open")),
            clock(90_010_000L)
        ) { true }
        assertTrue(afterGap.retentionGap)
        assertTrue(afterGap.records.isEmpty())
    }

    @Test fun crashBetweenPartialBatchEnqueueAndStateCommitReplaysIdempotentlyEvenAfterAck() {
        val dir = Files.createTempDirectory("mote-usage-crash").toFile()
        val cipher = object : ByteCipher { override fun seal(bytes: ByteArray) = bytes; override fun open(bytes: ByteArray) = bytes }
        try {
            val queue = testCaptures(dir)
            val store = UsageDurationStore(File(dir, "usage-duration-state.json"))
            val initialized = UsageDurationEngine.process(UsageDurationState(), emptyList(), clock(0L)) { true }.nextState
            store.write(initialized)

            val events = listOf(
                UsageEventSample(baseWall + 1_000, UsageDurationEngine.EVENT_ACTIVITY_RESUMED, "com.example.a"),
                UsageEventSample(baseWall + 601_000, UsageDurationEngine.EVENT_ACTIVITY_PAUSED, "com.example.a"),
                UsageEventSample(baseWall + 605_000, UsageDurationEngine.EVENT_ACTIVITY_RESUMED, "com.example.b"),
                UsageEventSample(baseWall + 725_000, UsageDurationEngine.EVENT_ACTIVITY_PAUSED, "com.example.b")
            )

            // Attempt 1: enqueue first record (App A, 10 min = 2 samples), acknowledge it, then crash before App B and before store.write()
            val firstStep = UsageDurationEngine.process(store.read(), events, clock(800_000L)) { true }
            assertEquals(2, firstStep.records.size)
            val eventA = UsageDurationEngine.buildEvent(firstStep.records[0], "dev-1", "Phone", "App A")
            val idA = queue.enqueue(eventA, null)
            queue.acknowledge(idA)
            // Crash happens here: store still holds initialized checkpoint!

            // Attempt 2 after process restart with a LATER clock (+30s): replay both records from uncommitted state
            val restoredQueue = testCaptures(dir)
            val replayStep = UsageDurationEngine.process(store.read(), events, clock(830_000L)) { true }
            assertEquals(2, replayStep.records.size)
            assertEquals(
                UsageDurationEngine.buildEvent(firstStep.records[0], "dev-1", "Phone", "App A").getString("id"),
                UsageDurationEngine.buildEvent(replayStep.records[0], "dev-1", "Phone", "App A").getString("id")
            )
            for (record in replayStep.records) {
                val wire = UsageDurationEngine.buildEvent(record, "dev-1", "Phone", if (record.appId == "com.example.a") "App A" else "App B")
                restoredQueue.enqueue(wire, null)
            }
            store.write(replayStep.nextState)

            // Exact 2 records in queue, zero duplicates, App A remained acknowledged, App B pending
            assertEquals(2, restoredQueue.depth())
            assertEquals(1, restoredQueue.pendingSync().count)
            assertEquals(baseWall + 830_000L, store.read().checkpointMs)

            // Attempt 3: overlapping 2s query replay with identical events produces zero new records
            val overlapStep = UsageDurationEngine.process(store.read(), events, clock(831_000L)) { true }
            assertTrue(overlapStep.records.isEmpty())
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test fun intraAppActivityNavigationDoesNotTruncateForegroundDuration() {
        val initial = UsageDurationEngine.process(UsageDurationState(), emptyList(), clock(0L)) { true }.nextState
        val events = listOf(
            UsageEventSample(baseWall + 1_000, UsageDurationEngine.EVENT_ACTIVITY_RESUMED, "com.example.reader", "com.example.reader.ListActivity"),
            UsageEventSample(baseWall + 30_000, UsageDurationEngine.EVENT_ACTIVITY_PAUSED, "com.example.reader", "com.example.reader.ListActivity"),
            UsageEventSample(baseWall + 30_050, UsageDurationEngine.EVENT_ACTIVITY_RESUMED, "com.example.reader", "com.example.reader.ArticleActivity"),
            // ListActivity stops AFTER ArticleActivity resumed — must NOT close ArticleActivity!
            UsageEventSample(baseWall + 30_500, UsageDurationEngine.EVENT_ACTIVITY_STOPPED, "com.example.reader", "com.example.reader.ListActivity"),
            UsageEventSample(baseWall + 150_050, UsageDurationEngine.EVENT_ACTIVITY_PAUSED, "com.example.reader", "com.example.reader.ArticleActivity")
        )
        val step = UsageDurationEngine.process(initial, events, clock(200_000L)) { true }
        assertEquals(2, step.records.size)
        assertEquals(29_000L, step.records[0].totalDurationMs)
        assertEquals(120_000L, step.records[1].totalDurationMs)
    }

    @Test fun permissionLossAndPolicyChangeNeverBackfillPreConsentHistory() {
        val stampA = "policy-a"
        val stampB = "policy-b"
        val initial = UsageDurationEngine.process(UsageDurationState(), emptyList(), clock(0L), stampA) { true }.nextState

        // Permission loss creates a pause boundary; re-granting 5 min later must NOT backfill revoked period
        val lost = UsageDurationEngine.markPermissionLost(initial, clock(60_000L))
        assertNotNull(lost.pausedSinceMs)
        val regranted = UsageDurationEngine.process(
            previous = lost,
            events = listOf(
                UsageEventSample(baseWall + 90_000, UsageDurationEngine.EVENT_ACTIVITY_RESUMED, "com.example.revoked"),
                UsageEventSample(baseWall + 240_000, UsageDurationEngine.EVENT_ACTIVITY_PAUSED, "com.example.revoked")
            ),
            clock = clock(360_000L),
            currentPolicyStamp = stampA,
            allowsApp = { true }
        )
        assertTrue(regranted.records.isEmpty())
        assertEquals(baseWall + 360_000L, regranted.nextState.checkpointMs)

        // Policy change from stampA -> stampB advances watermark without exposing pre-consent usage of newly allowed app
        val afterPolicyChange = UsageDurationEngine.process(
            previous = regranted.nextState,
            events = listOf(
                UsageEventSample(baseWall + 370_000, UsageDurationEngine.EVENT_ACTIVITY_RESUMED, "com.example.newly_allowed"),
                UsageEventSample(baseWall + 430_000, UsageDurationEngine.EVENT_ACTIVITY_PAUSED, "com.example.newly_allowed")
            ),
            clock = clock(450_000L),
            currentPolicyStamp = stampB,
            allowsApp = { true }
        )
        assertTrue(afterPolicyChange.records.isEmpty())
        assertEquals(stampB, afterPolicyChange.nextState.policyStamp)
        assertEquals(baseWall + 450_000L, afterPolicyChange.nextState.checkpointMs)
        assertEquals(baseWall + 450_000L, afterPolicyChange.nextState.consentFloorMs)

        // Two-second query overlap MUST NEVER cross the newly established consentFloorMs
        // (e.g. app resumed at 449s, authorized at 450s, paused at 451s -> zero pre-consent record)
        val bounds = UsageDurationEngine.queryBounds(afterPolicyChange.nextState, clock(452_000L), stampB)
        assertEquals(baseWall + 450_000L, bounds!!.first)
        val overlapAttempt = UsageDurationEngine.process(
            previous = afterPolicyChange.nextState,
            events = listOf(
                UsageEventSample(baseWall + 449_000L, UsageDurationEngine.EVENT_ACTIVITY_RESUMED, "com.example.newly_allowed"),
                UsageEventSample(baseWall + 451_000L, UsageDurationEngine.EVENT_ACTIVITY_PAUSED, "com.example.newly_allowed")
            ),
            clock = clock(452_000L),
            currentPolicyStamp = stampB,
            allowsApp = { true }
        )
        assertTrue("2s overlap must never include pre-consent 449s resume", overlapAttempt.records.isEmpty())

        // Same strict floor check right after first enablement and after resume from pause
        val firstInit = UsageDurationEngine.process(UsageDurationState(), emptyList(), clock(100_000L), stampA) { true }.nextState
        assertEquals(baseWall + 100_000L, firstInit.consentFloorMs)
        val preEnableEvent = UsageDurationEngine.process(
            firstInit,
            listOf(
                UsageEventSample(baseWall + 99_000L, UsageDurationEngine.EVENT_ACTIVITY_RESUMED, "com.example.pre"),
                UsageEventSample(baseWall + 101_000L, UsageDurationEngine.EVENT_ACTIVITY_PAUSED, "com.example.pre")
            ),
            clock(102_000L),
            stampA
        ) { true }
        assertTrue(preEnableEvent.records.isEmpty())
    }
}
