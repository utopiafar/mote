package dev.mote.collector

import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import java.nio.file.Files

class CalibrationSamplingTest {
    @Test fun independentCadenceUsesShortSettleAndNeverRequestsFasterThanTwoSeconds() {
        val cadence = CalibrationCadence()
        cadence.changed(1000)
        assertEquals(700L, cadence.delay(1000))
        assertEquals(0L, cadence.delay(1700))
        cadence.started(1700)
        cadence.changed(2100)
        assertEquals(1600L, cadence.delay(2100))
        assertEquals(1600L, cadence.delay(2100, manual = true))
        assertEquals(0L, cadence.delay(3700))
        cadence.changed(3700)
        assertEquals(700L, cadence.delay(3700))
        assertEquals(0L, cadence.delay(3700, manual = true))
        assertFalse(ScreenshotEnginePolicy.canRequest(999, 0))
        assertTrue(ScreenshotEnginePolicy.canRequest(1000, 0))
    }
    @Test fun sameForegroundAllowsDynamicContentButNeverPasswordSecureOrPrivateWindows() {
        val expected = WindowSnapshot(setOf("com.example.fixture"), "com.example.fixture", true)
        val current = expected.copy(imePackages = setOf("com.example.keyboard"))
        fun allowed(snapshot: WindowSnapshot = current, password: Boolean = false, secure: Boolean = false,
                    excluded: Set<String> = emptySet()) = CalibrationWindowPolicy.sameSafeWindow(expected, snapshot, excluded, password, secure)
        assertTrue(allowed())
        assertFalse(allowed(password = true))
        assertFalse(allowed(secure = true))
        assertFalse(allowed(excluded = setOf("com.example.keyboard")))
        assertFalse(allowed(snapshot = expected.copy(foreground = "com.example.other")))
        assertFalse(allowed(snapshot = expected.copy(trustworthy = false)))
        assertFalse(allowed(snapshot = expected.copy(packages = expected.packages + SuggestedPrivacyExclusions.packages.first())))
    }
    @Test fun publicTextChangesDoNotAbortButMovingPrivateInputsRemainBlocked() {
        val before = JSONObject().put("ocrViewport", JSONObject().put("width", 100))
            .put("ocrMasks", org.json.JSONArray().put(JSONObject().put("x", 30)))
            .put("nodes", org.json.JSONArray().put(JSONObject().put("text", "countdown 9")))
        val after = JSONObject(before.toString()).put("nodes", org.json.JSONArray().put(JSONObject().put("text", "countdown 8")))
        assertTrue(CalibrationWindowPolicy.samePrivateRegions(before, after))
        after.getJSONArray("ocrMasks").getJSONObject(0).put("x", 40)
        assertFalse(CalibrationWindowPolicy.samePrivateRegions(before, after))
    }
    @Test fun countsDistinguishDurableFramesReceiptsAndSkippedAttemptsAcrossStopAndRestart() {
        val controller = CalibrationController { 1000L }
        val session = controller.start()
        assertFalse(controller.record(session) { false })
        assertTrue(controller.record(session) { true })
        assertTrue(controller.record(session) { true })
        controller.skip(session)
        controller.uploaded(session)
        with(controller.status()) { assertEquals(2, frames); assertEquals(1, uploaded); assertEquals(1, pending); assertEquals(1, skipped) }
        controller.stop()
        controller.uploaded(session)
        assertEquals(2, controller.status().uploaded)
        assertEquals(0, controller.status().pending)
        val next = controller.start()
        controller.uploaded(session); controller.skip(session)
        assertEquals(0, controller.status().uploaded)
        assertEquals(0, controller.status().skipped)
        assertFalse(controller.record(session) { fail("stale frame accepted"); true })
        assertTrue(controller.current(next))
    }
    @Test fun optionalVersionFieldsCannotSerializeJsonNullOrInvalidTypes() {
        val details = JSONObject().put("rawUiTree", JSONObject()).put("screenWidth", 1).put("screenHeight", 2).put("densityDpi", 3)
            .put("activityName", JSONObject.NULL).put("appVersionName", 123).put("appVersionCode", JSONObject.NULL)
        val json = CalibrationSample("device", "com.example.fixture", details).json()
        assertFalse(json.has("activityName")); assertFalse(json.has("appVersionName")); assertFalse(json.has("appVersionCode"))
        for (value in listOf(2.5, Long.MAX_VALUE)) {
            details.put("appVersionCode", value)
            assertFalse(CalibrationSample("device", "com.example.fixture", details).json().has("appVersionCode"))
        }
        details.put("activityName", "a".repeat(1001)).put("appVersionName", "v".repeat(201))
        val bounded = CalibrationSample("device", "com.example.fixture", details).json()
        assertFalse(bounded.has("activityName")); assertFalse(bounded.has("appVersionName"))
        details.put("screenWidth", 32769)
        assertThrows(IllegalArgumentException::class.java) { CalibrationSample("device", "com.example.fixture", details).json() }
        details.put("screenWidth", 1).put("densityDpi", 2001)
        assertThrows(IllegalArgumentException::class.java) { CalibrationSample("device", "com.example.fixture", details).json() }
    }
}

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], application = android.app.Application::class)
class CalibrationDrainTest : GeneratedSyncStores() {
    @Test fun manualNotificationActionIsVisibleAndOnlyOfferedDuringAnActiveSession() {
        val app = org.robolectric.RuntimeEnvironment.getApplication()
        val notifications = Notifications(app) { dev.mote.collector.plugins.SystemEntriesPlugin.Availability(true) }
        val status = CaptureNotificationStatus(CaptureStatusMapping.row(CaptureStatusId.CAPTURING), "Generated", "", true, false, true, true)
        val build = Notifications::class.java.getDeclaredMethod("build", CaptureNotificationStatus::class.java).apply { isAccessible = true }
        CalibrationMode.start()
        try {
            val active = build.invoke(notifications, status) as android.app.Notification
            assertEquals(app.getString(R.string.stage0_calibration_manual), active.actions.first().title.toString())
            val intent = org.robolectric.Shadows.shadowOf(active.actions.first().actionIntent).savedIntent
            assertEquals(CalibrationFrameReceiver::class.java.name, intent.component?.className)
            assertFalse(app.packageManager.getReceiverInfo(checkNotNull(intent.component), 0).exported)
            CalibrationMode.stop()
            val inactive = build.invoke(notifications, status) as android.app.Notification
            assertFalse(inactive.actions.any { it.title.toString() == app.getString(R.string.stage0_calibration_manual) })
        } finally { CalibrationMode.stop(); notifications.close() }
    }
    @Test fun clearsContinuouslyIncludingFramesAddedDuringUploadAndCountsOnlyAcknowledgedFrames() {
        val directory = Files.createTempDirectory("calibration-drain").toFile()
        try {
            val store = CalibrationSampleStore(testSync(directory), SyncBlobStore(directory.resolve("blobs")))
            store.enqueue("owner", JSONObject().put("sampleId", "first"), 9)
            val posted = mutableListOf<String>()
            val uploaded = mutableListOf<Long>()
            assertTrue(CalibrationDrainer.clear(store, "owner", { true }, { body ->
                posted += body.getString("sampleId")
                if (posted.size == 1) store.enqueue("owner", JSONObject().put("sampleId", "second"), 9)
            }, uploaded::add))
            assertEquals(listOf("first", "second"), posted)
            assertEquals(listOf(9L, 9L), uploaded)
            assertTrue(store.pending().isEmpty())
        } finally { directory.deleteRecursively() }
    }
    @Test fun failedUploadRemainsDurableAndPausedDrainCannotSend() {
        val directory = Files.createTempDirectory("calibration-retry").toFile()
        try {
            val store = CalibrationSampleStore(testSync(directory), SyncBlobStore(directory.resolve("blobs")))
            store.enqueue("owner", JSONObject().put("sampleId", "first"), 9)
            var count = 0
            try {
                CalibrationDrainer.clear(store, "owner", { true }, { throw java.io.IOException("fixture") }, { count++ })
                fail("failure was hidden")
            } catch (_: java.io.IOException) { }
            assertEquals(1, store.pending().size)
            assertEquals(0, count)
            assertFalse(CalibrationDrainer.clear(store, "owner", { false }, { fail("paused upload") }, { count++ }))
            assertTrue(CalibrationDrainer.clear(store, "owner", { true }, { }, { count++ }))
            assertEquals(1, count)
        } finally { directory.deleteRecursively() }
    }
}
