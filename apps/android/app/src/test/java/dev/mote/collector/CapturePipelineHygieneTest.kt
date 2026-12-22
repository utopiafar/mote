package dev.mote.collector

import android.app.AppOpsManager
import android.graphics.Bitmap
import android.graphics.Color
import android.os.Process
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import java.time.Instant
import java.util.concurrent.atomic.AtomicInteger

@RunWith(RobolectricTestRunner::class)
@Config(application = MoteApplication::class, sdk = [35],
    shadows = [AssistantHostApplicationShadow::class, AssistantHostSecretBoxShadow::class])
class CapturePipelineHygieneTest {
    private val context get() = RuntimeEnvironment.getApplication()
    private lateinit var settings: Settings
    private lateinit var pipeline: CapturePipeline
    private lateinit var config: CollectorConfig
    private val uploads = AtomicInteger()
    private val windows = WindowSnapshot(setOf("fixture.reader"), "fixture.reader", true)
    private val base = Instant.parse("2026-10-05T00:00:00Z")
    private fun at(ms: Long) = base.plusMillis(ms).toString()

    @Before fun start() {
        settings = Settings(context)
        settings.save(settings.read().copy(server = "", token = "", deviceName = "Generated phone", syncMode = "manual",
            appCollectionRules = AppCollectionRules.CONTENT_DEFAULT, uploadGate = UploadGateConfig(false),
            diagnosticsEnabled = true, imageDedupeMode = "exact", metadataEnabled = false))
        settings.enabled = true
        config = settings.read()
        shadowOf(context.getSystemService(AppOpsManager::class.java)).setMode(
            AppOpsManager.OPSTR_GET_USAGE_STATS, Process.myUid(), context.packageName, AppOpsManager.MODE_IGNORED)
        assertFalse(ForegroundApps.usageAllowed(context))
        assertTrue(CapturePipeline.unlocked(context))
        pipeline = CapturePipeline(context) { uploads.incrementAndGet() }
    }

    private fun awaitIdle() {
        val until = System.nanoTime() + 10_000_000_000L
        while ((pipeline.isBusy() || ConnectionGuard.processing.get() != 0) && System.nanoTime() < until) Thread.sleep(5)
        assertFalse(pipeline.isBusy())
        assertEquals(0, ConnectionGuard.processing.get())
    }

    @After fun stop() {
        if (::pipeline.isInitialized) {
            pipeline.close()
            awaitIdle()
            SyncQueueStore.get(context).close()
        }
    }

    @Test fun screenshotsOnlyIncludeObservationAndRawMetadataWhenEnabled() {
        fun screenshot(ms: Long, enabled: Boolean): JSONObject {
            settings.save(config.copy(metadataEnabled = enabled))
            val sample = CaptureObservation(at = at(ms), elapsed = ms, rawMetadata = JSONObject()
                .put("activityName", "GeneratedReader").put("rawUiTree", JSONObject().put("text", "Generated page")))
            val bitmap = Bitmap.createBitmap(120, 60, Bitmap.Config.ARGB_8888).apply { eraseColor(Color.WHITE) }
            pipeline.submit(bitmap, windows, settings.read(), sample.at, ms, sample)
            awaitIdle()
            val event = context.queue().peekBatch().single { it.getString("capturedAt") == sample.at }
            assertEquals("screen", event.getString("source"))
            assertNotNull(context.queue().image(event.getString("id")))
            if (enabled) {
                val metadata = event.getJSONObject("metadata")
                assertEquals("accessibility", metadata.getJSONObject("collector").getString("method"))
                assertEquals(120, metadata.getJSONObject("capture").getInt("width"))
                assertEquals("GeneratedReader", metadata.getString("activityName"))
                assertEquals("Generated page", metadata.getJSONObject("rawUiTree").getString("text"))
                val observation = metadata.getJSONObject("captureObservation")
                assertEquals(sample.id, observation.getString("id"))
                val selected = observation.getJSONObject("selected")
                assertTrue(selected.getBoolean("screenshots"))
                assertTrue(selected.getBoolean("duration"))
                assertTrue(selected.getBoolean("structured"))
            }
            return event
        }
        assertFalse(screenshot(0, false).has("metadata"))
        screenshot(5_000, true)
    }

    @Test fun duplicateFramesNeitherEnqueuePlaceholdersNorScheduleUploadsEvenWithLocalDiagnostics() {
        fun frame(ms: Long) {
            val bitmap = Bitmap.createBitmap(120, 60, Bitmap.Config.ARGB_8888).apply { eraseColor(Color.WHITE) }
            pipeline.submit(bitmap, windows, config, at(ms), ms)
            awaitIdle()
            assertTrue(bitmap.isRecycled)
        }
        for (diagnose in listOf(false, true)) {
            settings.save(config.copy(imageDedupeDiagnosticsEnabled = diagnose))
            config = settings.read()
            val start = if (diagnose) 30_000L else 0L
            frame(start)
            val expected = if (diagnose) 2 else 1
            assertEquals(settings.message(), expected, context.queue().depth())
            frame(start + 3_000)
            frame(start + 6_000)
            assertEquals(expected, context.queue().depth())
            assertEquals(expected, uploads.get())
            assertEquals("已跳过重复画面，未入队", settings.message())
            assertEquals(if (diagnose) 2 else 0, context.imageDedupeDiagnostics().list().size)
        }
        val totals = JSONObject(Diagnostics(context).export()).getJSONObject("totals")
        assertEquals(2, totals.getInt("earlySkippedFrames"))
        assertEquals(2, totals.getInt("capturedCount"))
        assertEquals(0, totals.getInt("failedCount"))
        assertEquals(0, totals.getInt("ocrCalls"))
        assertEquals(0, context.queue().summary().getInt("activities"))
    }

    @Test fun onlyAcceptedIntervalsReachWalAtBoundariesWithLastObservationCorrelation() {
        fun tick(ms: Long, valid: Boolean = true): CaptureObservation {
            val sample = CaptureObservation(at = at(ms), elapsed = ms, rawMetadata = JSONObject().put("secret", "never"))
            pipeline.recordDuration(windows, config, sample) { valid }
            return sample
        }
        tick(0)
        val last = tick(3_000)
        tick(5_000, valid = false)
        awaitIdle()
        assertEquals(0, context.queue().depth())
        assertEquals(0, uploads.get())
        pipeline.foregroundChanged("fixture.excluded")
        awaitIdle()
        val first = context.queue().peek()!!
        assertEquals("activity", first.getString("source"))
        assertEquals(3000L, first.getLong("durationMs"))
        assertEquals(last.at, first.getString("capturedAt"))
        assertEquals(last.id, first.getJSONObject("metadata").getJSONObject("captureObservation").getString("id"))
        assertFalse(first.toString().contains("secret"))
        assertFalse(first.has("ocrText"))
        tick(10_000)
        tick(10_500)
        pipeline.pause("generated")
        awaitIdle()
        assertEquals(2, uploads.get())
        tick(20_000)
        tick(50_000)
        tick(80_000)
        tick(83_000)
        awaitIdle()
        assertEquals(3, uploads.get())
        settings.enabled = false
        pipeline.close()
        awaitIdle()
        assertEquals(4, uploads.get())
        assertEquals(listOf(500L, 3000L, 3000L, 60_000L),
            context.queue().peekBatch().map { it.getLong("durationMs") }.sorted())
    }

    @Test fun projectionPageAndActivitySamplesFoldWithoutDoubleCountingUsageStats() {
        settings.save(config.copy(mode = "projection", metadataEnabled = true, appCollectionRules =
            AppCollectionRules.fromLines(AppCollectionMode.OFF, "fixture.reader=duration_screenshot\nfixture.timer=activity").json()))
        config = settings.read()
        val timer = WindowSnapshot(setOf("fixture.timer"), "fixture.timer", true)
        assertEquals("projection", config.effectiveMode())
        for (time in listOf(0L, 5_000L)) {
            pipeline.submitPageActivity(windows, config, at(time), time)
            awaitIdle()
        }
        assertEquals(0, context.queue().depth())
        for (time in listOf(6_000L, 9_000L)) {
            pipeline.submitActivity(timer, config, at(time), time)
            awaitIdle()
        }
        assertEquals(1, context.queue().depth())
        val event = context.queue().peek()!!
        assertEquals("fixture.reader", event.getString("appId"))
        assertEquals(5_000L, event.getLong("durationMs"))
        val metadata = event.getJSONObject("metadata")
        assertEquals(at(5_000), metadata.getString("observedAt"))
        assertEquals("media_projection", metadata.getJSONObject("collector").getString("method"))
        assertEquals(setOf("intervalMs"), metadata.getJSONObject("capture").keys().asSequence().toSet())
        shadowOf(context.getSystemService(AppOpsManager::class.java)).setMode(
            AppOpsManager.OPSTR_GET_USAGE_STATS, Process.myUid(), context.packageName, AppOpsManager.MODE_ALLOWED)
        assertTrue(ForegroundApps.usageAllowed(context))
        for (time in listOf(12_000L, 15_000L)) {
            pipeline.submitActivity(timer, config, at(time), time)
            awaitIdle()
        }
        pipeline.close()
        awaitIdle()
        assertEquals(2, uploads.get())
        assertEquals(listOf(3_000L, 5_000L), context.queue().peekBatch().map { it.getLong("durationMs") }.sorted())
        assertEquals(0, context.queue().inventory().images)
    }

    private data class Counts(var samples: Int = 0, var activity: Int = 0, var pages: Int = 0,
                              var requests: Int = 0, var images: Int = 0) {
        val total get() = activity + pages + images
    }

    /** Replay identical 1.6 s scroll stops. The baseline models the old one-hash cache,
     * per-tick duration and early duplicate activity. The new path writes the actual WAL. */
    @Test fun highFrequencySwitchScrollHomeWebAndCanvasReplay() {
        val queue = context.queue()
        val policy = CentralCapturePolicy.DEFAULT
        val viewport = AxBounds(0, 0, 100, 200)
        val rounds = 24
        fun replay(legacy: Boolean): Counts {
            val counts = Counts()
            val scheduler = if (legacy) AccessibilityCaptureScheduler(600, 800, 1000) else AccessibilityCaptureScheduler()
            var now = 0L
            val pages = SemanticTreeDedupe { now }
            val lastShot = mutableMapOf<String, Long>()
            var foreground = ""
            var lastObserved: Long? = null
            var observedMs = 0L
            var lastOutline: String? = null
            var lastFrame: Pair<String, Int>? = null
            repeat(rounds * 100) { index ->
                val round = index / 100
                val app = when (index % 100) {
                    in 0..29, in 46..59 -> "fixture.reader"
                    in 30..45 -> "fixture.chat"
                    in 60..69 -> if (round % 2 == 0) "com.miui.home" else "com.android.systemui"
                    in 70..85 -> "fixture.web"
                    else -> "fixture.canvas"
                }
                val start = index * 1600L
                if (foreground != app) {
                    foreground = app
                    lastOutline = null
                    lastObserved = null
                    if (!legacy) pipeline.foregroundChanged(app)
                    scheduler.onPageChanged(start)
                } else scheduler.onScroll(start)
                val delay = scheduler.nextDelayMs(start, 30_000)
                if (delay >= 1600) return@repeat
                now = start + delay
                assertTrue(scheduler.canSampleNow(now))
                scheduler.onSampleStarted(now, 30_000)
                counts.samples++
                val window = WindowSnapshot(setOf(app), app, true)
                val sample = CaptureObservation(at = at(now), elapsed = now)
                if (legacy) counts.activity++ else {
                    lastObserved?.let { observedMs += now - it }
                    lastObserved = now
                    pipeline.recordDuration(window, config, sample)
                }
                if (!legacy && !CapturePipeline.allows(config, window, AppCollectionChannel.SCREENSHOT)) return@repeat

                val web = app == "fixture.web"
                val named = app == "fixture.chat"
                val blind = app == "fixture.canvas" || !app.startsWith("fixture.")
                val chars = (0 until 160).joinToString("") { (0x4e00 + round * 170 + it).toChar().toString() }
                // Each new page starts fully visible. Later scrolls hide/reveal the same first line.
                val clipped = index % 100 in setOf(2, 8, 20, 36, 48, 72, 80)
                val text = if (blind) "" else chars.drop(if (clipped) 12 else 0) + " badge " + index / 2 % 2
                val root = AxNode(app, if (web) "android.webkit.WebView" else "android.widget.TextView",
                    text = text, bounds = viewport)
                val ratio = if (legacy && web) 1.0 else AdaptiveScreenshotPolicy.largestMediaAreaRatio(root, viewport)
                val length = AdaptiveScreenshotPolicy.effectiveTextChars(text)
                if (!AdaptiveScreenshotPolicy.sufficient(length, false, blind, ratio, policy)) {
                    val input = AdaptiveScreenshotInput(app, true, UiPageOutcome.EMPTY, length, false, blind, ratio,
                        lastShot[app]?.let { now - it })
                    if (!AdaptiveScreenshotPolicy.decide(input, policy).takeScreenshot) return@repeat
                    lastShot[app] = now
                    counts.requests++
                    val color = Color.rgb(round * 10, 100, 150)
                    if (legacy) {
                        if (lastFrame == (app to color)) counts.activity++ else counts.images++
                        lastFrame = app to color
                    } else {
                        val bitmap = Bitmap.createBitmap(32, 32, Bitmap.Config.ARGB_8888).apply { eraseColor(color) }
                        pipeline.submit(bitmap, window, config, sample.at, now, sample.copy(screenshotFallback = true))
                        awaitIdle()
                    }
                    return@repeat
                }
                val page = if (named) NamedPageRules.page(
                    JSONObject().put("activity", "Main").put("appVersion", "1"),
                    JSONObject().put("id", "fixture.chat").put("version", "1").put("kind", "chat_thread"),
                    JSONArray().put(JSONObject().put("name", "messages").put("values",
                        JSONArray().put(JSONObject().put("text", text).put("source", "text")))), sample.at
                ) else SemanticTreeBuilder.buildPage(root, app, "1", "Main", sample.at, viewport, emptyList(), emptyList())!!
                if (legacy) {
                    val outline = UiPageRules.text(page)
                    if (named || lastOutline != outline) counts.pages++
                    lastOutline = outline
                } else if (!pages.isDuplicate("Main", app, page)) {
                    val event = JSONObject().put("id", sample.id).put("source", "ui_page").put("appId", app)
                        .put("deviceId", settings.deviceId).put("deviceName", config.deviceName).put("platform", "android")
                        .put("appName", "Fixture").put("durationMs", 0).put("capturedAt", sample.at)
                        .put("privacy", JSONObject().put("collection", "content")).put("ocrText", UiPageRules.text(page))
                        .put("metadata", JSONObject().put("version", 1).put("observedAt", sample.at).put("uiPage", page)
                            .put("collector", JSONObject().put("method", "accessibility")))
                    queue.enqueue(event, null)
                    pages.accepted("Main", app, page)
                }
            }
            if (!legacy) {
                pipeline.flushActivity()
                awaitIdle()
                val events = queue.syncIds(limit = 1000).map { queue.capture(it)!! }
                val activity = events.filter { it.getString("source") == "activity" }
                counts.activity = activity.size
                counts.pages = events.count { it.getString("source") == "ui_page" }
                counts.images = events.count { it.getString("source") == "screen" }
                assertEquals(queue.depth(), counts.total)
                assertTrue(activity.all { it.getLong("durationMs") > 0 })
                val savedMs = activity.sumOf { it.getLong("durationMs") }
                assertEquals(observedMs, savedMs)
                println("Cap-4 observedMs=$observedMs savedMs=$savedMs")
                assertTrue(events.filter { it.getString("source") != "activity" }.all { it.getString("appId").startsWith("fixture.") })
                assertEquals(counts.images, queue.inventory().images)
                assertEquals(counts.activity + counts.images, uploads.get())
            }
            return counts
        }
        val before = replay(legacy = true)
        val after = replay(legacy = false)
        fun ratio(a: Int, b: Int) = String.format(java.util.Locale.ROOT, "%.2fx", a.toDouble() / b)
        println("Cap-4 generated inputs=${rounds * 100} before=$before after=$after " +
            "queue=${before.total}->${after.total} (${ratio(before.total, after.total)}) " +
            "requests=${ratio(before.requests, after.requests)} images=${ratio(before.images, after.images)} " +
            "activityPerAdmittedSample=${ratio(after.samples, after.activity)}")
        assertEquals(rounds * 100, before.samples)
        assertTrue(after.samples >= 1000)
        assertEquals(rounds * 6, after.activity)
        assertEquals(rounds * 3, after.pages)
        assertEquals(rounds * 2, after.requests)
        assertEquals(rounds, after.images)
        assertTrue(before.total >= 8 * after.total)
        assertTrue(before.requests >= 2 * after.requests)
    }
}
