package dev.mote.collector

import dev.mote.collector.meeting.MeetingWaveWriter
import dev.mote.collector.meeting.meetingRecordings
import dev.mote.collector.plugins.SyncPlugin
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.annotation.LooperMode
import java.io.File
import java.time.Instant
import java.util.UUID

/** Real settings, stores and generation fences; only Android's keystore and
 * application startup are replaced in this generated JVM profile. */
@RunWith(RobolectricTestRunner::class)
@Config(application = MoteApplication::class, shadows = [AssistantHostApplicationShadow::class, AssistantHostSecretBoxShadow::class], sdk = [35])
@LooperMode(LooperMode.Mode.PAUSED)
class ConnectionLeaseTest {
    private val app get() = RuntimeEnvironment.getApplication() as MoteApplication
    private lateinit var transport: SyncPlugin
    @Before fun startStores() {
        LocalDataFormat.requireCurrent(app)
        // The production location writer's JDK directory-fsync boundary works
        // on this host; Robolectric's Linux.open cannot open directories.
        transport = SyncPlugin.start(app, app.pluginHost)
    }
    @After fun closeStores() { if (::transport.isInitialized) transport.close(); app.pluginHost.quit() }
    private fun connection(settings: Settings, origin: String) = settings.read().copy(server = origin, token = "generated-${"x".repeat(40)}", networkPolicy = SyncNetworkPolicy.ANY_NETWORK, syncMode = "manual")

    @Test fun queueReadsTheCommittedOriginAfterSettingsSavesAndDirectPreferenceChanges() {
        val settings = Settings(app)
        val prefs = app.getSharedPreferences("mote", 0)
        assertEquals("", app.queue().archiveOrigin)
        val origin = "https://generated-a.invalid"
        settings.save(connection(settings, origin))
        assertEquals(origin, app.queue().archiveOrigin)
        val restored = "https://generated-b.invalid"
        assertTrue(prefs.edit().putString("dataOrigin", restored).commit())
        assertEquals(restored, app.queue().archiveOrigin)
        assertTrue(prefs.edit().putString("dataOrigin", "").commit())
        assertEquals("", app.queue().archiveOrigin)
    }

    @Test fun returningToTheSameNodeDoesNotReviveOldCallbacksAndDelayedSummaryKeepsTheActualAckOrigin() {
        val settings = Settings(app); val a = "https://generated-a.invalid"; val b = "https://generated-b.invalid"
        settings.save(connection(settings, a)); val config = settings.read(); val lease = ConnectionLease(app, config)
        assertTrue(lease.current())
        val event = JSONObject().put("id", UUID.randomUUID().toString()).put("deviceId", settings.deviceId).put("source", "note")
            .put("capturedAt", "2026-11-17T01:00:00Z").put("ocrText", "Generated retained note").put("privacy", JSONObject().put("excluded", false))
        val queue = app.queue(); queue.enqueue(event, null); queue.acknowledge(event.getString("id"))
        settings.save(connection(settings, b))
        assertNull(settings.lastAcknowledgedAt())
        val prefs = app.getSharedPreferences("mote", 0)
        assertFalse(prefs.contains("lastUploadAt")); assertFalse(prefs.contains("lastUploadOrigin"))
        assertEquals(a, queue.archiveRecord(event.getString("id"))!!.first.getJSONObject("_archiveAcknowledgment").getString("origin"))
        settings.save(connection(settings, a)); assertFalse(lease.current())
        assertThrows(IllegalStateException::class.java) { lease.commit { fail("A→B→A must not revive an old completion") } }
        val current = ConnectionLease(app, settings.read()); assertTrue(current.current())
        assertNotNull(settings.lastAcknowledgedAt())
        settings.signOut(); assertFalse(current.current())
    }

    @Test fun meetingRecordingUnconfirmedAudioAndQuarantinePinTheConnection() {
        val settings = Settings(app); val a = "https://generated-a.invalid"; settings.save(connection(settings, a))
        val store = app.meetingRecordings(); val at = Instant.parse("2026-11-17T01:00:00Z")
        val notice = store.acknowledgeNotice(at); val id = UUID.randomUUID().toString(); store.begin(id, at, notice, a)
        assertTrue(settings.hasPendingData())
        val audio = File(app.filesDir, "meeting-recordings/meeting-$id.wav")
        MeetingWaveWriter(audio, 16000, 1).apply { write(ShortArray(160) { 3 }, 160); finish() }
        val completed = store.complete(id, at.plusSeconds(1), 1000, true, false, audio.name, emptyList())
        assertTrue(settings.hasPendingData()); store.quarantine(completed)
        assertTrue(settings.hasPendingData())
        assertThrows(IllegalArgumentException::class.java) { settings.save(connection(settings, "https://generated-b.invalid")) }
        assertEquals(a, settings.read().server); assertTrue(audio.isFile); assertTrue(store.sessions().single().quarantined)
    }

    @Test fun existingProfilesMigrateTheirNetworkChoiceWithoutResettingCredentials() {
        val settings = Settings(app)
        assertEquals(SyncNetworkPolicy.TEXT_ANY_MEDIA_WIFI, settings.read().networkPolicy)
        val existing = connection(settings, "https://generated.invalid")
        settings.save(existing)
        val prefs = app.getSharedPreferences("mote", 0)
        for ((old, expected) in listOf(true to SyncNetworkPolicy.WIFI_ONLY, false to SyncNetworkPolicy.ANY_NETWORK)) {
            assertTrue(prefs.edit().remove("networkPolicy").putBoolean("wifiOnly", old).commit())
            val restored = Settings(app).read()
            assertEquals(expected, restored.networkPolicy)
            assertEquals(existing.token, restored.connectionToken())
            assertFalse(prefs.contains("wifiOnly"))
            assertEquals(expected.wire, prefs.getString("networkPolicy", null))
        }
        assertTrue(prefs.edit().remove("networkPolicy").commit())
        assertThrows(IllegalStateException::class.java) { Settings(app).read() }
    }

    @Test fun obsoletePreferenceQuotasCannotRestoreAutomaticCollectionPermissions() {
        val settings = Settings(app)
        val explicit = settings.read().copy(mediaCollectionEnabled = false, notificationCollectionEnabled = false, deviceEventCollectionEnabled = false,
            appCollectionRules = "{\"default\":\"off\",\"apps\":{}}", uploadGate = UploadGateConfig(true, "Generated private gate", "hold"))
        settings.save(explicit)
        app.getSharedPreferences("mote", 0).edit().putInt("maxQueue", 8).putInt("uploadedRetentionDays", 0).commit()
        assertEquals(explicit, Settings(app).read())
        val portable = JSONObject(ConfigurationArchive.encode(Settings(app).read())).getJSONObject("settings")
        assertFalse(portable.has("maxQueueMiB")); assertFalse(portable.has("uploadedRetentionDays"))
    }
}
