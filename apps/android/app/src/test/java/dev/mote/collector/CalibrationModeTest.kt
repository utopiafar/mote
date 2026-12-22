package dev.mote.collector

import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import java.nio.file.Files

class CalibrationModeTest {
    @Test fun defaultsOffAndAutomaticallyRejectsSamplesAtExactlyFiveMinutes() {
        var now = 1000L
        val mode = CalibrationController { now }
        assertFalse(mode.status().active)
        val id = mode.start()
        assertEquals(300_000L, mode.status().remainingMs)
        assertTrue(mode.record(id) { true })
        assertEquals(1, mode.status().frames)
        now += 299_999L
        assertTrue(mode.current(id))
        now++
        assertFalse(mode.status().active)
        assertEquals(0, mode.status().remainingMs)
        var persisted = false
        assertFalse(mode.record(id) { persisted = true; true })
        assertFalse(persisted)
    }
    @Test fun stopAndRestartRejectOldInFlightFramesAndCountsOnlyDurableSamples() {
        val mode = CalibrationController { 1000L }
        val old = mode.start()
        assertFalse(mode.record(old) { false })
        assertEquals(0, mode.status().frames)
        mode.stop()
        assertFalse(mode.current(old))
        val current = mode.start()
        assertNotEquals(old, current)
        assertFalse(mode.record(old) { fail("old session persisted"); true })
        assertTrue(mode.record(current) { true })
        assertEquals(1, mode.status().frames)
    }
    @Test fun privacyHardFenceCannotBeOverriddenByCalibration() {
        val app = setOf("com.example.fixture")
        fun allowed(packages: Set<String> = app, excluded: Set<String> = emptySet(), trust: Boolean = true, password: Boolean = false, secure: Boolean = false) =
            PrivacyRules.calibrationAllowed(packages, excluded, trust, password, secure)
        assertTrue(allowed())
        assertFalse(allowed(password = true))
        assertFalse(allowed(secure = true))
        assertFalse(allowed(trust = false))
        assertFalse(allowed(packages = emptySet()))
        assertFalse(allowed(packages = setOf("")))
        assertFalse(allowed(excluded = app))
        for (bank in SuggestedPrivacyExclusions.packages) assertFalse(allowed(packages = app + bank))
        assertTrue(PrivacyRules.sensitiveControl("android.widget.EditText", "field", 0x81))
        assertTrue(PrivacyRules.sensitiveControl("android.view.View", "payment_password"))
    }

}

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], application = android.app.Application::class, shadows = [AssistantHostSecretBoxShadow::class])
class CalibrationSampleStoreTest : GeneratedSyncStores() {
    @get:org.junit.Rule val samples = org.junit.rules.TemporaryFolder()
    @Test fun postsExactJsonContractWithOwnerBearerTransportAndOptionalVersions() {
        val tree = JSONObject().put("className", "android.view.View").put("children", org.json.JSONArray())
        val details = JSONObject().put("rawUiTree", tree).put("activityName", "FixtureActivity").put("appVersionName", "8.0.52")
            .put("appVersionCode", 4_000_000_000L).put("screenWidth", 1220).put("screenHeight", 2712).put("densityDpi", 480)
        val sample = CalibrationSample("generated-device", "com.example.fixture", details, "2026-12-19T00:00:00Z", "00000000-0000-4000-8000-000000000001")
        var called = false
        val client = CentralClient("https://central.invalid", "generated-owner-token", transport = { method, url, body, token, mime ->
            called = true
            assertEquals("POST", method); assertEquals("https://central.invalid/api/dev/calibration-samples", url)
            assertEquals("generated-owner-token", token); assertEquals("application/json", mime)
            val json = JSONObject(String(body!!, Charsets.UTF_8))
            assertEquals(setOf("sampleId", "capturedAt", "deviceId", "platform", "packageName", "activityName", "appVersionName", "appVersionCode", "screenWidth", "screenHeight", "densityDpi", "rawUiTree", "screenshotBase64", "screenshotMime", "notes"), json.keys().asSequence().toSet())
            assertEquals(4_000_000_000L, json.getLong("appVersionCode"))
            assertEquals("AQID", json.getString("screenshotBase64"))
            assertEquals("image/webp", json.getString("screenshotMime")); assertEquals("stage1-calibration", json.getString("notes"))
            assertEquals("android", json.getString("platform")); assertEquals(sample.capturedAt, json.getString("capturedAt"))
            assertEquals(1220, json.getInt("screenWidth")); assertEquals(2712, json.getInt("screenHeight")); assertEquals(480, json.getInt("densityDpi"))
            200 to JSONObject()
        })
        val dir = samples.newFolder()
        val queue = testSync(dir)
        val store = CalibrationSampleStore(queue, SyncBlobStore(dir.resolve("blobs")))
        assertTrue(store.enqueue("owner", sample.json(), screenshot = byteArrayOf(1, 2, 3)))
        queue.db.rawQuery("SELECT body,hash FROM calibration_samples",null).use {
            assertTrue(it.moveToFirst())
            assertFalse(JSONObject(it.getString(0)).has("screenshotBase64"))
            assertEquals(64,it.getString(1).length)
        }
        assertTrue(CalibrationDrainer.clear(store,"owner",{ true }, { client.post(CalibrationSample.PATH,it) }, {}))
        assertTrue(store.pending().isEmpty())
        assertTrue(called)
        val optional = sample.copy(details = JSONObject().put("rawUiTree", tree).put("screenWidth", 1).put("screenHeight", 2).put("densityDpi", 3)).json()
        assertFalse(optional.has("activityName")); assertFalse(optional.has("appVersionName")); assertFalse(optional.has("appVersionCode")); assertFalse(optional.has("screenshotBase64")); assertFalse(optional.has("screenshotMime"))
    }
    @Test @Config(sdk = [29]) fun freshAndroid10SettingsSelectCompatibleProjection() {
        val config = Settings(org.robolectric.RuntimeEnvironment.getApplication()).read()
        assertEquals("projection", config.mode)
        assertEquals("balanced", config.imageDedupeMode)
    }
    @Test fun freshModernSettingsSelectSilentAccessibility() {
        val config = Settings(org.robolectric.RuntimeEnvironment.getApplication()).read()
        assertEquals("accessibility", config.mode)
        assertEquals("balanced", config.imageDedupeMode)
    }
    @Test fun temporaryQueueIsBoundedExpiringAndCannotSendToAnotherOwner() {
        val directory = Files.createTempDirectory("mote-calibration-fixture").toFile()
        var now = System.currentTimeMillis()
        try {
            val store = CalibrationSampleStore(testSync(directory), SyncBlobStore(directory.resolve("blobs"))) { now }
            assertTrue(store.enqueue("owner-a", JSONObject().put("sampleId", "fixture")))
            val first = store.pending().single()
            assertEquals("fixture", store.read(first, "owner-a")!!.getString("sampleId"))
            assertNull(store.read(first, "owner-b"))
            assertTrue(store.pending().isEmpty())
            repeat(CalibrationSampleStore.MAX_SAMPLES) { assertTrue(store.enqueue("owner-a", JSONObject().put("sampleId", it))) }
            assertFalse(store.enqueue("owner-a", JSONObject()))
            now += CalibrationSampleStore.TTL_MS
            assertTrue(store.pending().isEmpty())
            assertFalse(store.enqueue("owner-a", JSONObject().put("tooLarge", "x".repeat(CalibrationSampleStore.MAX_SAMPLE_BYTES))))
        } finally { directory.deleteRecursively() }
    }
}
