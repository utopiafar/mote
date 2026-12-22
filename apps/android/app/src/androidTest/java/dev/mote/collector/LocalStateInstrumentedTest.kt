package dev.mote.collector

import android.content.Context
import android.content.ContextWrapper
import android.content.SharedPreferences
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

/** Generated status snapshots only; no capture service or personal data. */
@RunWith(AndroidJUnit4::class)
class LocalStateInstrumentedTest {
    /** Every disk/prefs path used by QueueStorage, format checks and its callbacks stays private. */
    private class GeneratedQueueContext(base: Context, private val root: File) : ContextWrapper(base) {
        private val preferences = ConcurrentHashMap.newKeySet<String>()
        private val prefix = "generated-queue-${root.name}-"
        private val backup = File(root, "no-backup").apply { check(mkdir()) }
        private val files = File(root, "files").apply { check(mkdir()) }
        override fun getApplicationContext(): Context = this
        override fun getNoBackupFilesDir(): File = backup
        override fun getFilesDir(): File = files
        override fun getExternalFilesDirs(type: String?): Array<File> = emptyArray()
        override fun getSharedPreferences(name: String, mode: Int): SharedPreferences {
            val generatedName = prefix + name
            preferences.add(generatedName)
            return baseContext.getSharedPreferences(generatedName, mode)
        }
        fun dispose() {
            preferences.forEach { check(baseContext.deleteSharedPreferences(it)) }
            check(root.deleteRecursively())
        }
    }
    @Test fun localStateRefreshNeverHoldsQueueWhileWaitingForConfiguration() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        require(context.packageName == "dev.mote.collector.dev" && android.os.Build.FINGERPRINT.startsWith("google/sdk_gphone64_arm64/emu64a:"))
        require(!Settings(context).enabled && !CaptureAccessibilityService.connected && !ProjectionService.running && context.queue().depth() == 0)
        val repository = LocalStatusProducer.get(context)
        val settingsLocked = CountDownLatch(1); val releaseSettings = CountDownLatch(1); val inspected = CountDownLatch(1)
        val error = AtomicReference<Throwable?>()
        val owner = Thread { synchronized(Settings::class.java) { settingsLocked.countDown(); releaseSettings.await(10, TimeUnit.SECONDS) } }.apply { start() }
        var reader: Thread? = null
        try {
            assertTrue(settingsLocked.await(5, TimeUnit.SECONDS))
            repository.refresh()
            // Let the real repository enter its storage refresh while configuration is pinned.
            Thread.sleep(500)
            reader = Thread {
                try { context.queue().inventory() } catch (failure: Throwable) { error.set(failure) }
                finally { inspected.countDown() }
            }.apply { start() }
            assertTrue("A configuration read must not keep the queue lock held", inspected.await(2, TimeUnit.SECONDS))
            error.get()?.let { throw AssertionError("Generated inventory failed", it) }
        } finally { releaseSettings.countDown(); owner.join(5000); reader?.join(5000) }
        val deadline = android.os.SystemClock.elapsedRealtime() + 5000
        while (repository.state.value.active == null && android.os.SystemClock.elapsedRealtime() < deadline) Thread.sleep(50)
        assertNotNull("Repository refresh must finish after configuration resumes", repository.state.value.active)
    }
    @Test fun attachmentAckAndCapturePageUseTheRealPrivateStoreWithoutLockInversion() {
        val app = InstrumentationRegistry.getInstrumentation().targetContext
        require(app.packageName == "dev.mote.collector.dev" && android.os.Build.FINGERPRINT.startsWith("google/sdk_gphone64_arm64/emu64a:"))
        val root = java.nio.file.Files.createTempDirectory(app.cacheDir.toPath(), "generated-ack-page-").toFile()
        val context = GeneratedQueueContext(app, root)
        val isolated = SyncQueueStore(context, root.resolve("queue.db").absolutePath)
        val versionEntered = CountDownLatch(1)
        val storeLocked = CountDownLatch(1)
        val acknowledged = CountDownLatch(1)
        val failure = AtomicReference<Throwable?>()
        var writer: Thread? = null
        try {
            val origin = "https://generated-ack.invalid"
            val store = context.recordDraftStore()
            val bytes = "Generated attachment original".toByteArray()
            val attachment = store.stage(bytes, "generated.txt", "text/plain")
            store.edit("Generated owner comment", org.json.JSONArray().put(attachment), JSONObject().put("kind", "manual"))
            val event = store.prepare(origin) { draft -> JSONObject()
                .put("id", UUID.randomUUID().toString()).put("source", "note").put("ocrText", draft.getString("text"))
                .put("capturedAt", "2026-10-25T00:00:00Z").put("platform", "android").put("durationMs", 1000)
                .put("privacy", JSONObject().put("excluded", false).put("redacted", false).put("mode", "none")) }
            val id = event.getString("id")
            val beforeVersion = context.captureLibraryVersion(event, null)
            val queue = CaptureStore(isolated,SyncBlobStore(context),origin)
            queue.enqueue(event, null)
            val ack = UUID.randomUUID().toString()
            val hash = java.security.MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }

            writer = Thread {
                try {
                    synchronized(store) {
                        storeLocked.countDown()
                        check(versionEntered.await(5, TimeUnit.SECONDS))
                        store.acknowledge(id,attachment.getString("id"),ack)
                    }
                } catch (error: Throwable) { failure.set(error) }
                finally { acknowledged.countDown() }
            }.apply { isDaemon = true; start() }
            assertTrue("The real ACK owns its store monitor before the page starts", storeLocked.await(5, TimeUnit.SECONDS))
            val page = queue.capturePage("2026-10-25T00:00:00Z", "2026-10-26T00:00:00Z", source = "note", libraryBindings = true,
                libraryVersion = { original, blob ->
                    versionEntered.countDown()
                    assertTrue("A real attachment ACK must finish while page versioning is in progress", acknowledged.await(5, TimeUnit.SECONDS))
                    failure.get()?.let { throw AssertionError("Generated ACK failed", it) }
                    context.captureLibraryVersion(original, blob)
                })
            val expected = JSONObject(event.toString()).put("metadata", JSONObject().put("attachments", org.json.JSONArray().put(ack)))
            val version = page.getJSONObject("versions").getString(id)
            assertEquals(CaptureLibraryVersion.of(expected), version)
            assertNotEquals("The actual consumer incorporated the committed attachment ACK", beforeVersion, version)
            val row = page.getJSONArray("items").getJSONObject(0)
            assertEquals(id, row.getString("id")); assertEquals("Generated owner comment", row.getString("textPreview"))
            assertEquals(origin, page.getJSONObject("bindings").getString(id))
            assertFalse("Versioning cannot add transport metadata to the original", event.has("metadata"))
            assertEquals(ack, store.record(id)!!.getJSONObject("acks").getString(attachment.getString("id")))
            assertArrayEquals(bytes, store.bytes(attachment.getString("id")))
        } finally {
            versionEntered.countDown(); writer?.join(5000)
            try { assertFalse("The generated ACK writer must terminate before cleanup", writer?.isAlive == true) }
            finally { isolated.close(); context.dispose() }
        }
    }
    @Test fun storageStatusReportsPendingAndHeldRecordsWithoutLegacyLocalOcr() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val previous = MoteI18n.preference()
        try {
            MoteI18n.select(context, "zh-CN")
            val active = QueueInventory(5, 3, 2, 2, 0, 1, 1024, 0)
            val quarantine = QueueInventory(1, 1, 1, 0, 0, 0, 512, 0)
            val snapshot = LocalStateSnapshot(active = active, quarantine = quarantine, sourcePending = 1)
            assertEquals(4, snapshot.totalImages); assertEquals(3, snapshot.pending)
            val label = snapshot.storageLabel()
            assertTrue(label.contains("待同步 2 条")); assertTrue(label.contains("需处理 1 条"))
            assertFalse(label.contains("OCR")); assertTrue(label.contains("待决定区"))
        } finally { MoteI18n.select(context, previous) }
    }
    @Test fun unavailableStateNeverTurnsUnknownMeasurementsIntoZero() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val previous = MoteI18n.preference()
        try {
            MoteI18n.select(context, "zh-CN")
            val snapshot = LocalStateSnapshot(error = "generated storage failure")
            assertNull(snapshot.totalImages); assertNull(snapshot.pending)
            assertTrue(snapshot.storageLabel().contains("暂不可读取")); assertFalse(snapshot.storageLabel().contains("0 条"))
        } finally { MoteI18n.select(context, previous) }
    }
}
