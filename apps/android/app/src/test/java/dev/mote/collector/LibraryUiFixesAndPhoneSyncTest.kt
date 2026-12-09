package dev.mote.collector

import android.content.Intent
import android.os.Looper
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.widget.LinearLayout
import android.widget.TextView
import dev.mote.collector.plugins.ConnectionServicesProjection
import dev.mote.collector.plugins.DurableTransportPlugin
import dev.mote.collector.plugins.LibrarySourceBar
import dev.mote.collector.plugins.LibrarySourceFilter
import dev.mote.collector.ui.MoteComponents
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.LooperMode
import java.io.File
import java.time.Duration
import java.time.Instant
import java.time.ZoneId

/** Verifies all 6 Android Library & Variant A Phone Sync fixes. */
@RunWith(RobolectricTestRunner::class)
@Config(application = MoteApplication::class, shadows = [AssistantHostApplicationShadow::class, AssistantHostSecretBoxShadow::class], sdk = [35])
@LooperMode(LooperMode.Mode.PAUSED)
class LibraryUiFixesAndPhoneSyncTest {
    private lateinit var app: MoteApplication
    private lateinit var transport: DurableTransportPlugin

    @Before fun setUp() {
        app = RuntimeEnvironment.getApplication() as MoteApplication
        MoteI18n.initialize(app)
        if (runCatching { NativeUiPacks.registry.theme() }.isFailure) NativeUiPacks.initialize(app)
        QueueLocationStore(app.noBackupFilesDir, File(app.noBackupFilesDir, "queue"), app.localContentCipher()).current()
        transport = DurableTransportPlugin.start(app, app.pluginHost)
    }

    @After fun tearDown() {
        if (::transport.isInitialized) transport.close()
        if (::app.isInitialized) app.pluginHost.quit()
    }

    @Test fun loadingLineClampsHeightToTwoDpEvenWithoutCallerLayoutParams() {
        val activity = Robolectric.buildActivity(MoteActivity::class.java).setup().get()
        val host = LinearLayout(activity).apply { orientation = LinearLayout.VERTICAL }
        val line = MoteComponents.loadingLine(activity, MoteI18n.text("正在读取…")) as LinearLayout
        host.addView(line)
        val expectedHeight = activity.moteDp(2).coerceAtLeast(2)
        assertEquals(expectedHeight, line.layoutParams.height)
        assertEquals(expectedHeight, line.getChildAt(0).layoutParams.height)
    }

    @Test fun librarySourceBarAlignsAllChipsToUniformSingleLineHeight() {
        val activity = Robolectric.buildActivity(MoteActivity::class.java).setup().get()
        val settings = Settings(activity)
        settings.enabled = true
        settings.status("permission_required", "Generated permission")
        val bar = LibrarySourceBar(activity, LibrarySourceFilter.All, {})
        try {
            val row = requireNotNull(bar.findViewWithTag<LinearLayout>("library-source-bar"))
            assertFalse("Horizontal source bar must disable baseline alignment", row.isBaselineAligned)
            assertEquals(Gravity.CENTER_VERTICAL, row.gravity and Gravity.VERTICAL_GRAVITY_MASK)
            val expectedHeight = activity.moteDp(38)
            assertTrue("Expected at least 2 chips (All + Phone)", row.childCount >= 2)
            for (i in 0 until row.childCount) {
                val child = row.getChildAt(i)
                assertEquals("Every source chip container must have identical height", expectedHeight, child.layoutParams.height)
            }
            val allChip = requireNotNull(bar.findViewWithTag<TextView>("library-source:all"))
            val phoneChip = requireNotNull(bar.findViewWithTag<TextView>("library-source:phone"))
            assertEquals(1, allChip.maxLines)
            assertEquals(1, phoneChip.maxLines)
            assertEquals(expectedHeight, allChip.minimumHeight)
            assertEquals(expectedHeight, phoneChip.minimumHeight)
            assertNotNull("Phone attention dot remains inline", bar.findViewWithTag<View>("library-source-dot:phone"))
        } finally {
            bar.close()
        }
    }

    @Test fun libraryPaginationHidesLoadMoreWhenEmptyOrLoadingOrHiddenStreamOnly() {
        assertFalse(LibraryPaginationRules.showLoadMore(entryCount = 0, loadingInitial = false, hasMoreForVisibleScope = true))
        assertFalse(LibraryPaginationRules.showLoadMore(entryCount = 5, loadingInitial = true, hasMoreForVisibleScope = true))
        assertFalse(LibraryPaginationRules.showLoadMore(entryCount = 5, loadingInitial = false, hasMoreForVisibleScope = false))
        assertTrue(LibraryPaginationRules.showLoadMore(entryCount = 5, loadingInitial = false, hasMoreForVisibleScope = true))

        assertFalse(
            "Local scope must ignore remote cursors",
            LibraryPaginationRules.hasMoreForLocation("local", localMore = false, remoteMore = true, sourceLocalMore = false, sourceRemoteMore = true),
        )
        assertFalse(
            "Central scope must ignore local cursors",
            LibraryPaginationRules.hasMoreForLocation("central", localMore = true, remoteMore = false, sourceLocalMore = true, sourceRemoteMore = false),
        )
        assertTrue(
            "All-locations scope honors remote cursors",
            LibraryPaginationRules.hasMoreForLocation("", localMore = false, remoteMore = true, sourceLocalMore = false, sourceRemoteMore = false),
        )
    }

    @Test fun libraryCaptureViewDefaultsToAllLocationsAndHidesLoadMoreWhenEmpty() {
        val controller = Robolectric.buildActivity(MoteActivity::class.java).setup()
        val activity = controller.get()
        val host = LinearLayout(activity).apply { orientation = LinearLayout.VERTICAL }
        activity.setContentView(host)
        val view = LibraryCaptureView(activity, host, null, { _, _, _, _, _ -> }, {})
        try {
            val saved = view.saveState()
            assertEquals("Library 'All' must default to all locations (empty string)", "", saved.getString("location"))
            val moreButton = findByText(host, MoteI18n.text("加载更多"))
            assertNotNull(moreButton)
            assertEquals("Load more must be hidden when no items are displayed", View.GONE, moreButton!!.visibility)
        } finally {
            view.close()
            controller.pause().stop().destroy()
        }
    }

    @Test fun phoneSyncPresentationProjectsAllFourStagesAndKeepsSyncNowAvailable() {
        val now = Instant.parse("2026-12-10T06:20:00Z")
        val zone = ZoneId.of("Asia/Shanghai")

        val localOnly = PhoneSyncPresentation.project(
            PhoneSyncFacts("", false, false, "unconfigured", null, "凑够一批后发送", 0, 0, 0, 0, 0.0, null),
            now, zone,
        )
        assertEquals(PhoneSyncStage.SCAN, localOnly.stage)
        assertTrue(localOnly.needsConnect)
        assertFalse(localOnly.canSyncNow)
        assertEquals("仅本机", localOnly.pillLabel)

        val uploading = PhoneSyncPresentation.project(
            PhoneSyncFacts("https://mote.example.net", true, false, "uploading", null, "仅 Wi-Fi", 8, 0, 0, 2, 1_572_864.0, null),
            now, zone,
        )
        assertEquals(PhoneSyncStage.UPLOADING, uploading.stage)
        assertEquals(PhoneSyncTone.ACCENT, uploading.tone)
        assertEquals("待同步 8", uploading.pillLabel)
        assertEquals("1.5 MiB/s", uploading.speedLabel)
        assertTrue(uploading.canSyncNow)

        val queuedWifi = PhoneSyncPresentation.project(
            PhoneSyncFacts("https://mote.example.net", true, false, "waiting", "等待 Wi-Fi", "仅 Wi-Fi", 12, 0, 0, 0, 0.0, null),
            now, zone,
        )
        assertEquals(PhoneSyncStage.QUEUED, queuedWifi.stage)
        assertEquals(PhoneSyncTone.WARN, queuedWifi.tone)
        assertEquals("待同步 12", queuedWifi.pillLabel)
        assertEquals("等待 Wi-Fi", queuedWifi.detail)
        assertTrue(queuedWifi.canSyncNow)

        val synced = PhoneSyncPresentation.project(
            PhoneSyncFacts("https://mote.example.net", true, false, "idle", null, "仅 Wi-Fi", 0, 0, 0, 0, 0.0, "2026-12-10T06:15:00Z"),
            now, zone,
        )
        assertEquals(PhoneSyncStage.CONFIRMED, synced.stage)
        assertEquals(PhoneSyncTone.OK, synced.tone)
        assertEquals(100, synced.progressPercent)
        assertEquals("已同步", synced.pillLabel)
        assertEquals("已同步 · 14:15", synced.headline)
        assertTrue("Sync now remains actionable even when pending == 0", synced.canSyncNow)
    }

    @Test fun connectionServicesProjectionParsesDevicesAlongsideServices() {
        val view = ConnectionServicesProjection.view(JSONObject("""
            {
              "revision": "rev-1",
              "devices": [
                {"id": "mac-1", "name": "MacBook Pro", "platform": "macos", "state": "online", "lastSeenAt": "2026-12-10T06:00:00Z", "queueDepth": 3},
                {"id": "phone-1", "name": "Pixel 9", "platform": "android", "state": "paused", "lastSeenAt": "2026-12-10T05:00:00Z", "queueDepth": 0}
              ],
              "services": []
            }
        """.trimIndent()))
        assertEquals(2, view.devices.size)
        assertEquals("MacBook Pro", view.devices[0].name)
        assertEquals("macos", view.devices[0].platform)
        assertEquals(3, view.devices[0].queueDepth)
        assertEquals("在线", ConnectionServicesProjection.deviceStateLabel("online"))
        assertEquals("已离线", ConnectionServicesProjection.deviceStateLabel("offline"))
    }

    @Test fun sourcesOverviewExposesTopSyncCardAndQueueNavigation() {
        val controller = Robolectric.buildActivity(SourcesActivity::class.java).setup()
        val activity = controller.get()
        try {
            val root = activity.window.decorView
            val card = awaitView(root, "sources-sync-card")
            assertNotNull(card.findViewWithTag<View>("phone-sync-stages"))
            val queueRow = requireNotNull(card.findViewWithTag<View>("sync-card-queue"))
            queueRow.performClick()
            val intent = shadowOf(activity).nextStartedActivity
            assertEquals(SyncQueueActivity::class.java.name, intent.component?.className)
        } finally {
            controller.pause().stop().destroy()
            shadowOf(Looper.getMainLooper()).idle()
        }
    }

    @Test fun mainActivityShowsSyncPillInLibraryAndThisPhoneCardInConnections() {
        val intent = Intent(app, MainActivity::class.java).putExtra("page", "LIBRARY")
        val controller = Robolectric.buildActivity(MainActivity::class.java, intent).setup()
        val activity = controller.get()
        try {
            val root = activity.window.decorView
            val pill = awaitView(root, "library-sync-pill")
            assertEquals(View.VISIBLE, pill.visibility)
        } finally {
            controller.pause().stop().destroy()
            shadowOf(Looper.getMainLooper()).idle()
        }

        val connIntent = Intent(app, MainActivity::class.java).putExtra("page", "SERVICES")
        val connController = Robolectric.buildActivity(MainActivity::class.java, connIntent).setup()
        val connActivity = connController.get()
        try {
            val root = connActivity.window.decorView
            val card = awaitView(root, "connections-this-phone")
            assertNotNull(card.findViewWithTag<View>("phone-sync-stages"))
            assertNotNull(card.findViewWithTag<View>("sync-card-queue"))
            assertNotNull(card.findViewWithTag<View>("sync-card-sources"))
        } finally {
            connController.pause().stop().destroy()
            shadowOf(Looper.getMainLooper()).idle()
        }
    }

    private fun awaitView(root: View, tag: String): View {
        val deadline = System.currentTimeMillis() + 5_000L
        while (System.currentTimeMillis() < deadline) {
            shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(50))
            root.findViewWithTag<View>(tag)?.let { return it }
            Thread.sleep(20)
        }
        throw AssertionError("Timed out waiting for view tag=$tag")
    }

    private fun findByText(root: View, label: String): View? {
        if (root is TextView && root.text.toString() == label) return root
        if (root is ViewGroup) {
            for (i in 0 until root.childCount) {
                findByText(root.getChildAt(i), label)?.let { return it }
            }
        }
        return null
    }
}
