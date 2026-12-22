package dev.mote.collector

import android.content.Context
import android.os.Build
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.work.WorkManager
import androidx.work.WorkInfo
import androidx.work.Worker
import androidx.work.WorkerParameters
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.ExistingWorkPolicy
import androidx.work.BackoffPolicy
import androidx.work.workDataOf
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import java.io.Closeable
import java.io.ByteArrayInputStream
import java.util.zip.GZIPInputStream
import java.io.File
import java.net.InetAddress
import java.net.ServerSocket
import java.time.Instant
import java.util.UUID
import java.util.concurrent.TimeUnit
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicInteger

/** Own loopback HTTP fixture and generated records only. No screen capture or model is started. */
@RunWith(AndroidJUnit4::class)
class OfflineSyncInstrumentedTest {
    private val token = "generated-android-local-sync-token-1234567890"
    private fun <T> changeWhenIdle(context: Context, server: String, bindLocal: Boolean = false, action: () -> T): T {
        val deadline = android.os.SystemClock.elapsedRealtime() + 45000
        while (true) {
            try { return ConnectionGuard.change(context, server, bindLocal, action) }
            catch (error: ConnectionFailure) {
                // Startup/background readers may briefly hold the lock; authorization failures remain exact.
                if (error.category != "busy" || android.os.SystemClock.elapsedRealtime() >= deadline) throw error
                Thread.sleep(50)
            }
        }
    }
    private fun fixture(test: (Context, Settings) -> Unit) {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        require(context.packageName == "dev.mote.collector.dev" && Build.FINGERPRINT.startsWith("google/sdk_gphone64_arm64/emu64a:"))
        val settings = Settings(context)
        require(!settings.enabled && context.queue().depth() == 0 && QuickNotes.draft(context).read().text.isEmpty() && context.localSources().sources().isEmpty())
        val prefs = context.getSharedPreferences("mote", 0); val original = prefs.all.toMap()
        fun cancel() { listOf("mote-heartbeat", "mote-heartbeat-now", "mote-upload", "mote-upload-timer", "mote-upload-recovery", SyncSchedule.MEDIA_WORK, "mote-source-scan", "mote-source-periodic").forEach {
            WorkManager.getInstance(context).cancelUniqueWork(it).result.get(5, TimeUnit.SECONDS)
        } }
        try {
            cancel(); settings.save(settings.read().copy(server = "", token = "", deviceName = "Generated Android fixture", syncMode = "manual"))
            test(context, settings)
        } finally {
            cancel(); waitUntil { !ConnectionGuard.changing() && ConnectionGuard.processing.get() == 0 }
            context.queue().dedupeIds().forEach { context.queue().removeGeneratedRecord(it) }
            context.localSources().sources().forEach { context.localSources().remove(it.id) }
            QuickNotes.draft(context).clear()
            val edit = prefs.edit().clear()
            original.forEach { (key, value) -> when (value) { is String -> edit.putString(key, value); is Boolean -> edit.putBoolean(key, value); is Int -> edit.putInt(key, value); is Long -> edit.putLong(key, value); is Float -> edit.putFloat(key, value) } }; edit.commit()
        }
    }

    @Test fun generatedActivityCaptureIsLocalWithoutEndpointOrModel() = fixture { context, settings ->
        val config = settings.read().copy(metadataEnabled = false, appCollectionRules = AppCollectionRules.fromLines(AppCollectionMode.ACTIVITY, "").json())
        settings.save(config); settings.enabled = true
        val pipeline = CapturePipeline(context)
        try {
            val windows = WindowSnapshot(setOf("dev.mote.generated"), "dev.mote.generated", true)
            assertTrue(pipeline.canCollect(config, windows, AppCollectionMode.ACTIVITY))
            val start = Instant.parse("2026-10-05T00:00:00Z")
            pipeline.submitActivity(windows, config, start.toString(), 0)
            waitUntil { !pipeline.isBusy() }
            pipeline.submitActivity(windows, config, start.plusSeconds(5).toString(), 5_000)
            waitUntil { !pipeline.isBusy() }
            assertEquals(0, context.queue().depth())
            pipeline.flushActivity()
            waitUntil { context.queue().pendingSync().count == 1 && ConnectionGuard.processing.get() == 0 }
            val record = context.queue().peek()!!
            assertEquals(5_000L, record.getLong("durationMs"))
            assertEquals("activity", record.getString("source")); assertFalse(record.has("imageBase64")); assertFalse(record.has("ocrText"))
            assertEquals("unconfigured", settings.syncState())
        } finally { settings.enabled = false; pipeline.close() }
    }
    @Test fun firstBindingRequiresConfirmationAndDisconnectCannotRedirectBoundRecords() = fixture { context, settings ->
        QuickNotes.save(context, "Generated unbound queue", "")
        val local = settings.read(); val origin = "https://first.generated.invalid"
        QuickNotes.draft(context).update("Generated prepared note", "")
        val prepared = QuickNotes.draft(context).prepare("") { draft -> JSONObject().put("id", UUID.randomUUID().toString()).put("source", "note")
            .put("ocrText", draft.text).put("capturedAt", Instant.now().toString()).put("privacy", JSONObject().put("excluded", false)) }.prepared!!
        val before = context.queue().peek()!!.toString()
        waitUntil { ConnectionGuard.processing.get() == 0 }
        assertEquals("local_confirmation", assertThrows(ConnectionFailure::class.java) { changeWhenIdle(context, origin) { error("No implicit binding") } }.category)
        changeWhenIdle(context, origin, bindLocal = true) { settings.save(local.copy(server = origin, token = token)) }
        assertEquals(origin, settings.dataOrigin()); assertEquals(before, context.queue().peek()!!.toString())
        assertEquals(prepared.getString("id"), QuickNotes.save(context, "Generated prepared note", ""))
        changeWhenIdle(context, "") { settings.save(settings.read().copy(server = "", token = "")) }
        assertEquals(origin, settings.dataOrigin())
        assertEquals("pending", assertThrows(ConnectionFailure::class.java) { changeWhenIdle(context, "https://other.generated.invalid", bindLocal = true) { error("Never redirect") } }.category)
        changeWhenIdle(context, origin) { settings.save(settings.read().copy(server = origin, token = token + "-renewed")) }
        assertEquals(2, context.queue().depth())
    }
    @Test fun unboundSourceRevisionsParticipateInTheSameOriginAndBatchProtection() = fixture { context, settings ->
        val source = LocalSource(name = "Generated offline source", kind = "local-files", retention = "snapshot", uri = "content://generated/source")
        val store = context.localSources(); store.save(source)
        store.scan(source, SourceScan(listOf(JSONObject().put("externalId", "generated.txt").put("title", "generated.txt")
            .put("_relativePath", "generated.txt").put("text", "Generated source body")
            .put("kind", "file").put("layer", "snapshot").put("observedAt", Instant.now().toString())), true, Instant.now().toString()))
        // The queued file and a pending source description are counted independently.
        assertNotNull(SyncSchedule.pending(context).oldestAt)
        store.save(source.copy(description = "Generated offline description", contextDirty = true))
        assertNotNull(store.next(source.id))
        val pending = SyncSchedule.pending(context)
        assertEquals(1, pending.count)
        assertEquals(1, pending.pendingUpdates)
        assertNotNull(pending.oldestAt)
        assertEquals("local_confirmation", assertThrows(ConnectionFailure::class.java) { changeWhenIdle(context, "https://first.generated.invalid") { error("No implicit source binding") } }.category)
        changeWhenIdle(context, "https://first.generated.invalid", true) { settings.save(settings.read().copy(server = "https://first.generated.invalid", token = token)) }
        assertEquals("pending", assertThrows(ConnectionFailure::class.java) { changeWhenIdle(context, "https://other.generated.invalid", true) { error("Never redirect source data") } }.category)
        assertEquals(1, store.pendingSync().count)
    }
    private fun waitUntil(detail: () -> String = { "" }, check: () -> Boolean) { val deadline = System.currentTimeMillis() + 30_000; while (!check()) { require(System.currentTimeMillis() < deadline) { "Generated sync fixture timeout: ${detail()} ${Settings(InstrumentationRegistry.getInstrumentation().targetContext).syncState()} ${InstrumentationRegistry.getInstrumentation().targetContext.getSharedPreferences("mote", 0).getString("uploadStatus", "")}" }; Thread.sleep(50) } }
    @Test fun localNoteWithoutNodeIsReadableAndDoesNotScheduleUploads() = fixture { context, settings ->
        settings.read().validate(); assertFalse(settings.read().hasSyncConnection())
        val text = "Generated local-only note 👩🏽‍💻"
        val id = QuickNotes.save(context, text, "")
        assertEquals(1, context.queue().depth()); assertEquals(text, context.queue().peek()!!.getString("ocrText"))
        assertEquals("", settings.dataOrigin()); assertEquals("unconfigured", settings.syncState())
        assertEquals(text,context.queue().capture(id)!!.getString("ocrText"))
        assertTrue(QuickNotes.draft(context).read().text.isEmpty())
    }

}
