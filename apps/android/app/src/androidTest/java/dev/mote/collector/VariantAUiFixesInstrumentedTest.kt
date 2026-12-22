package dev.mote.collector

import android.app.Activity
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.os.SystemClock
import android.view.View
import android.view.ViewGroup
import android.view.inspector.WindowInspector
import android.widget.LinearLayout
import android.widget.TextView
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.time.Instant
import java.util.UUID

/**
 * End-to-end emulator verification for the 6 Android Library & Variant A Sync fixes
 * against a private local Central instance.
 */
@RunWith(AndroidJUnit4::class)
class VariantAUiFixesInstrumentedTest {
    private val instrumentation get() = InstrumentationRegistry.getInstrumentation()
    private val context get() = instrumentation.targetContext

    private fun views(root: View): List<View> =
        listOf(root) + if (root is ViewGroup) (0 until root.childCount).flatMap { views(root.getChildAt(it)) } else emptyList()

    private fun allWindowViews(): List<View> {
        if (android.os.Looper.myLooper() == android.os.Looper.getMainLooper()) {
            return WindowInspector.getGlobalWindowViews().filter { it.isShown }.flatMap(::views)
        }
        var out = emptyList<View>()
        instrumentation.runOnMainSync {
            out = WindowInspector.getGlobalWindowViews().filter { it.isShown }.flatMap(::views)
        }
        return out
    }

    private fun waitFor(label: String, timeoutMs: Long = 20_000L, condition: () -> Boolean) {
        val deadline = SystemClock.elapsedRealtime() + timeoutMs
        while (SystemClock.elapsedRealtime() < deadline) {
            if (condition()) return
            Thread.sleep(80)
        }
        val texts = allWindowViews().filter { it.isShown }.filterIsInstance<TextView>()
            .map { "${it.tag ?: ""}:${it.text}" }.take(40)
        fail("Timed out waiting for [$label]. Visible texts=$texts")
    }

    private fun drawWindow(activity: Activity, name: String) {
        val dir = File(context.getExternalFilesDir(null) ?: context.filesDir, "variant-a-screens").apply { mkdirs() }
        var bitmap: Bitmap? = null
        instrumentation.runOnMainSync {
            val decor = activity.window.decorView
            val w = decor.width.coerceAtLeast(1)
            val h = decor.height.coerceAtLeast(1)
            val bmp = Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888)
            val canvas = Canvas(bmp)
            decor.draw(canvas)
            val decorLoc = IntArray(2)
            decor.getLocationOnScreen(decorLoc)
            val overlays = WindowInspector.getGlobalWindowViews().filter { it !== decor && it.isShown }
            if (overlays.isNotEmpty()) {
                canvas.drawColor(Color.argb(if (MoteAppearance.dark()) 135 else 82, 0, 0, 0))
                overlays.forEach { overlay ->
                    val loc = IntArray(2)
                    overlay.getLocationOnScreen(loc)
                    canvas.save()
                    canvas.translate((loc[0] - decorLoc[0]).toFloat(), (loc[1] - decorLoc[1]).toFloat())
                    overlay.draw(canvas)
                    canvas.restore()
                }
            }
            bitmap = bmp
        }
        val out = requireNotNull(bitmap)
        try {
            File(dir, "$name.png").outputStream().use { out.compress(Bitmap.CompressFormat.PNG, 100, it) }
        } finally {
            out.recycle()
        }
    }

    private fun settle(activity: Activity) {
        val latch = java.util.concurrent.CountDownLatch(1)
        instrumentation.runOnMainSync {
            activity.window.decorView.postOnAnimation {
                activity.window.decorView.postOnAnimation { latch.countDown() }
            }
        }
        latch.await(3, java.util.concurrent.TimeUnit.SECONDS)
        instrumentation.waitForIdleSync()
    }

    @Test
    fun verifyAllSixFixesAndVariantAOnEmulator() {
        val args = InstrumentationRegistry.getArguments()
        assumeTrue(args.getString("variantAFixture") == "true")
        val server = requireNotNull(args.getString("uiJourneyServer"))
        val token = requireNotNull(args.getString("uiJourneyToken"))
        val macId = args.getString("macDeviceId") ?: "generated-mac-pro"
        val macRecordId = requireNotNull(args.getString("macRecordId"))
        val settings = Settings(context)
        val previousConfig = settings.read()
        val previousAppearance = MoteAppearance.preference()
        val previousLang = MoteI18n.preference()

        try {
            MoteI18n.select(context, "zh-CN")
            MoteAppearance.select(context, AppearancePreference.DARK)
            settings.save(
                previousConfig.copy(
                    server = server,
                    token = token,
                    debugHttp = true,
                    syncPaused = false,
                    networkPolicy = SyncNetworkPolicy.ANY_NETWORK,
                    syncMode = "realtime",
                    screenCollectionEnabled = true,
                ),
                confirmCentralEndpoint = true,
            )
            settings.signIn(server, token, 86_400_000L)
            settings.enabled = false
            settings.status("paused", MoteI18n.text("采集已暂停"))

            ActivityScenario.launch<MainActivity>(Intent(context, MainActivity::class.java).putExtra("page", "LIBRARY")).awaitMainUi().use { scenario ->
                var mainActivity: MainActivity? = null
                scenario.onActivity { mainActivity = it }
                val activity = requireNotNull(mainActivity)

                // 1 & 2 & 3: Wait for All tab to show MacBook Pro's remote record AND source bar chips.
                waitFor("All tab loads MacBook Pro Central record and source chips") {
                    var ok = false
                    scenario.onActivity { a ->
                        val v = views(a.window.decorView)
                        val hasMacRecord = v.any { it.isShown && it.tag == "library-record:$macRecordId" }
                        val hasMacChip = v.any { it.isShown && it.tag == "library-source:device:$macId" }
                        val hasPill = v.any { it.isShown && it.tag == "library-sync-pill" }
                        ok = hasMacRecord && hasMacChip && hasPill
                    }
                    ok
                }
                settle(activity)

                // Verify Fix #1 (no giant purple bar) and Fix #2 (identical chip height & top alignment)
                scenario.onActivity { a ->
                    val bar = views(a.window.decorView).single { it.tag == "library-source-bar" } as LinearLayout
                    assertTrue("Expected at least 3 source chips (All, Phone, Mac)", bar.childCount >= 3)
                    val tops = mutableListOf<Int>()
                    val heights = mutableListOf<Int>()
                    for (i in 0 until bar.childCount) {
                        val child = bar.getChildAt(i)
                        val loc = IntArray(2)
                        child.getLocationOnScreen(loc)
                        tops += loc[1]
                        heights += child.height
                    }
                    assertEquals("All top source tabs must share identical height: $heights", 1, heights.toSet().size)
                    assertEquals("All top source tabs must align on the exact same vertical top: $tops", 1, tops.toSet().size)
                    assertTrue("Chip height must be compact (<= 48dp), actual=${heights[0]}px", heights[0] <= a.moteDp(48))

                    // Verify provenance on Mac record
                    val macRow = views(a.window.decorView).single { it.tag == "library-record:$macRecordId" }
                    val rowTexts = views(macRow).filterIsInstance<TextView>().map { it.text.toString() }
                    assertTrue("Row metadata must display device provenance: $rowTexts", rowTexts.any { it.contains("MacBook Pro") })

                    // Verify Load More is hidden when all items fit on page 1
                    val loadMoreShown = views(a.window.decorView).filterIsInstance<TextView>()
                        .any { it.isShown && it.text.toString() == MoteI18n.text("加载更多") }
                    assertFalse("Load more must stay hidden when no next page exists", loadMoreShown)
                }
                drawWindow(activity, "01-library-all-dark")

                // Verify Fix #4: Switch to Phone chip (0 local records) -> clean empty state, ZERO Load More!
                scenario.onActivity { a ->
                    views(a.window.decorView).single { it.tag == "library-source:phone" }.performClick()
                }
                waitFor("Phone tab shows empty state and capture-sync row") {
                    var ok = false
                    scenario.onActivity { a ->
                        val v = views(a.window.decorView)
                        val hasRow = v.any { it.isShown && it.tag == "library-capture-sync" }
                        val hasEmpty = v.filterIsInstance<TextView>().any { it.isShown && it.text.toString().contains("暂无记录") }
                        val loadMore = v.filterIsInstance<TextView>().any { it.isShown && it.text.toString() == MoteI18n.text("加载更多") }
                        ok = hasRow && hasEmpty && !loadMore
                    }
                    ok
                }
                settle(activity)
                drawWindow(activity, "02-library-phone-empty-dark")

                // Switch back to All, open Filter sheet -> verify All locations ("") is default selected, then pick empty category "images"
                scenario.onActivity { a ->
                    views(a.window.decorView).single { it.tag == "library-source:all" }.performClick()
                }
                waitFor("All tab restored") {
                    var ok = false
                    scenario.onActivity { a -> ok = views(a.window.decorView).any { it.isShown && it.tag == "library-record:$macRecordId" } }
                    ok
                }
                scenario.onActivity { a -> views(a.window.decorView).single { it.tag == "library-filter" }.performClick() }
                waitFor("Filter sheet shows All locations selected") {
                    allWindowViews().any { it.isShown && it.tag == "library-location:" && it.isSelected }
                }
                instrumentation.runOnMainSync {
                    allWindowViews().single { it.isShown && it.tag == "library-filter:images" }.performClick()
                }
                waitFor("Filtered empty state without Load More and with Clear Filters action") {
                    var ok = false
                    scenario.onActivity { a ->
                        val v = views(a.window.decorView)
                        val hasEmpty = v.any { it.isShown && it.tag == "library-empty-state" }
                        val hasClear = v.any { it.isShown && it.tag == "library-clear-filters" }
                        val loadMore = v.filterIsInstance<TextView>().any { it.isShown && it.text.toString() == MoteI18n.text("加载更多") }
                        ok = hasEmpty && hasClear && !loadMore
                    }
                    ok
                }
                settle(activity)
                drawWindow(activity, "03-library-filtered-empty-dark")

                // Tap Clear Filters -> MacBook Pro record comes right back
                scenario.onActivity { a ->
                    views(a.window.decorView).single { it.isShown && it.tag == "library-clear-filters" }.performClick()
                }
                waitFor("Clear filters restores records") {
                    var ok = false
                    scenario.onActivity { a -> ok = views(a.window.decorView).any { it.isShown && it.tag == "library-record:$macRecordId" } }
                    ok
                }

                // Enqueue 2 local phone notes so pending == 2, verify Sync Pill updates and opens Sync Sheet!
                settings.save(settings.read().copy(syncMode = "manual"), confirmCentralEndpoint = true)
                repeat(2) { idx ->
                    val noteId = UUID.randomUUID().toString()
                    context.queue().enqueue(
                        JSONObject().put("id", noteId).put("deviceId", settings.deviceId)
                            .put("deviceName", "Pixel 7 Emulator").put("platform", "android")
                            .put("source", "note").put("capturedAt", Instant.now().minusSeconds(idx.toLong() + 1).toString())
                            .put("durationMs", 0).put("ocrText", "随手记：本地待同步测试记录 ${idx + 1}")
                            .put("privacy", JSONObject().put("excluded", false)),
                        null,
                    )
                }
                LocalStatusProducer.get(context).refresh()
                waitFor("Library sync pill reflects 2 pending records") {
                    var ok = false
                    scenario.onActivity { a ->
                        val label = views(a.window.decorView).firstOrNull { it.tag == "library-sync-pill-label" } as? TextView
                        ok = label != null && label.isShown && label.text.toString().contains("2")
                    }
                    ok
                }
                settle(activity)
                drawWindow(activity, "04-library-pending-pill-dark")

                // Tap Sync Pill -> verify half-screen Sync Sheet opens with 4-stage pipeline and actions!
                scenario.onActivity { a ->
                    views(a.window.decorView).single { it.tag == "library-sync-pill" }.performClick()
                }
                waitFor("Phone sync bottom sheet opens with 4 stages and actions") {
                    val v = allWindowViews()
                    v.any { it.isShown && it.tag == "phone-sync-sheet" } &&
                        v.any { it.isShown && it.tag == "phone-sync-stages" } &&
                        v.any { it.isShown && it.tag == "sync-card-sync-now" } &&
                        v.any { it.isShown && it.tag == "sync-card-queue" } &&
                        v.any { it.isShown && it.tag == "sync-card-sources" }
                }
                settle(activity)
                drawWindow(activity, "05-phone-sync-sheet-dark")

                // Tap Sync Now inside the sheet -> verify real upload to Central clears pending count!
                instrumentation.runOnMainSync {
                    allWindowViews().single { it.isShown && it.tag == "sync-card-sync-now" }.performClick()
                }
                waitFor("Real upload to Central drains local pending queue", timeoutMs = 25_000L) {
                    context.queue().pendingSync().count == 0
                }
                // Dismiss sheet
                instrumentation.runOnMainSync {
                    allWindowViews().filterIsInstance<android.widget.ImageButton>()
                        .firstOrNull { it.isShown && it.contentDescription == MoteI18n.text("关闭") }?.performClick()
                }
                waitFor("Phone sync sheet dismissed") {
                    allWindowViews().none { it.isShown && it.tag == "phone-sync-sheet" }
                }

                // Light mode Library screenshot
                instrumentation.runOnMainSync { MoteAppearance.select(context, AppearancePreference.LIGHT) }
                settle(activity)
                drawWindow(activity, "06-library-all-light")
                instrumentation.runOnMainSync { MoteAppearance.select(context, AppearancePreference.DARK) }
                settle(activity)

                // Verify Variant A Entry #2: m -> 连接 (shows This Phone card + MacBook Pro under Other Devices!)
                scenario.onActivity { a ->
                    views(a.window.decorView).single { it.tag == "home-m-action" }.performClick()
                }
                waitFor("Manage menu opens") {
                    allWindowViews().any { it.isShown && it.tag == "mote-manage-menu" }
                }
                settle(activity)
                drawWindow(activity, "07-manage-menu-dark")

                instrumentation.runOnMainSync {
                    allWindowViews().single { it.isShown && it.tag == "menu:连接" }.performClick()
                }
                waitFor("Connections page shows This Phone sync card and MacBook Pro remote device") {
                    var ok = false
                    scenario.onActivity { a ->
                        val v = views(a.window.decorView)
                        val hasPhone = v.any { it.isShown && it.tag == "connections-this-phone" }
                        val hasMac = v.any { it.isShown && it.tag == "connection-device:$macId" }
                        ok = hasPhone && hasMac
                    }
                    ok
                }
                settle(activity)
                drawWindow(activity, "08-connections-hub-dark")

                instrumentation.runOnMainSync { MoteAppearance.select(context, AppearancePreference.LIGHT) }
                settle(activity)
                drawWindow(activity, "09-connections-hub-light")
                instrumentation.runOnMainSync { MoteAppearance.select(context, AppearancePreference.DARK) }
                settle(activity)

                // Open SourcesActivity from Connections This Phone card -> verify top sources-sync-card & Queue navigation!
                val sourcesMonitor = instrumentation.addMonitor(SourcesActivity::class.java.name, null, false)
                try {
                    scenario.onActivity { a ->
                        val phoneCard = views(a.window.decorView).single { it.tag == "connections-this-phone" }
                        views(phoneCard).single { it.tag == "sync-card-sources" }.performClick()
                    }
                    val sourcesActivity = instrumentation.waitForMonitorWithTimeout(sourcesMonitor, 15_000L) as SourcesActivity
                    waitFor("SourcesActivity shows top sync overview card above switches") {
                        var ok = false
                        instrumentation.runOnMainSync {
                            val v = views(sourcesActivity.window.decorView)
                            val card = v.firstOrNull { it.isShown && it.tag == "sources-sync-card" }
                            val screen = v.firstOrNull { it.isShown && it.tag == "sources-screen" }
                            if (card != null && screen != null) {
                                val cLoc = IntArray(2); val sLoc = IntArray(2)
                                card.getLocationOnScreen(cLoc); screen.getLocationOnScreen(sLoc)
                                ok = cLoc[1] < sLoc[1]
                            }
                        }
                        ok
                    }
                    settle(sourcesActivity)
                    drawWindow(sourcesActivity, "10-sources-overview-dark")

                    // 1-tap jump to SyncQueueActivity
                    val queueMonitor = instrumentation.addMonitor(SyncQueueActivity::class.java.name, null, false)
                    try {
                        instrumentation.runOnMainSync {
                            val card = views(sourcesActivity.window.decorView).single { it.tag == "sources-sync-card" }
                            views(card).single { it.tag == "sync-card-queue" }.performClick()
                        }
                        val queueActivity = instrumentation.waitForMonitorWithTimeout(queueMonitor, 15_000L) as SyncQueueActivity
                        waitFor("SyncQueueActivity renders") {
                            var ok = false
                            instrumentation.runOnMainSync {
                                ok = views(queueActivity.window.decorView).any { it.isShown && it.tag == "sync-send-now" }
                            }
                            ok
                        }
                        settle(queueActivity)
                        drawWindow(queueActivity, "11-sync-queue-dark")
                        instrumentation.runOnMainSync { queueActivity.finish() }
                    } finally {
                        instrumentation.removeMonitor(queueMonitor)
                    }
                    instrumentation.runOnMainSync { sourcesActivity.finish() }
                } finally {
                    instrumentation.removeMonitor(sourcesMonitor)
                }
            }
        } finally {
            MoteAppearance.select(context, previousAppearance)
            MoteI18n.select(context, previousLang)
            settings.save(previousConfig, confirmCentralEndpoint = true)
        }
    }
}
