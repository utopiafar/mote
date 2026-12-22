package dev.mote.collector

import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.ByteArrayOutputStream
import java.io.File
import java.util.UUID

@org.junit.runner.RunWith(org.robolectric.RobolectricTestRunner::class)
@org.robolectric.annotation.Config(application = android.app.Application::class, sdk = [35])
class LocalContentReleaseTest : GeneratedSyncStores() {
    @get:Rule val folder = TemporaryFolder()
    private val origin = "https://generated-central.invalid"
    private val plain = object : ByteCipher { override fun seal(bytes: ByteArray) = bytes; override fun open(bytes: ByteArray) = bytes }
    private fun queue(root: File = folder.newFolder()) = testCaptures(root, origin)
    private fun event(source: String = "note") = JSONObject().put("id", UUID.randomUUID().toString()).put("deviceId", "generated-device").put("deviceName", "Generated phone")
        .put("platform", "android").put("capturedAt", "2026-11-17T01:00:00Z").put("durationMs", 0).put("source", source).put("appId", "generated.app").put("appName", "Generated app")
        .put("ocrText", "GENERATED_PRIVATE_BODY").put("windowTitle", "GENERATED_PRIVATE_TITLE").put("privacy", JSONObject().put("excluded", false).put("redacted", false).put("mode", "local"))
    private fun release(queue: CaptureStore, id: String, authorized: () -> Unit = {}) {
        val stored = queue.archiveRecord(id)!!.first
        val version = stored.getJSONObject("_archiveAcknowledgment").getString("version")
        val library = stored.optJSONObject(ReleasedCapture.FIELD)?.getString("libraryVersion") ?: CaptureLibraryVersion.of(stored, stored.optString("_blob"))
        queue.releaseContent(id, version, library, authorized)
    }
    private fun export(queue: CaptureStore): ByteArray = ByteArrayOutputStream().also { QueueArchive.export(queue, origin, it) }.toByteArray()
    private fun import(bytes: ByteArray, target: CaptureStore): Int {
        val prepared = QueueArchive.prepare(bytes.inputStream(), File(folder.newFolder(), "stage"))
        try { return QueueArchive.restore(prepared, target, origin) } finally { prepared.close() }
    }

    @Test fun ownerReleaseSurvivesRestartAndBothZipDirectionsWithoutRestoringBodyOrPendingWork() {
        val root = folder.newFolder(); val queue = queue(root); val event = event(); val id = event.getString("id")
        queue.enqueue(event, null); queue.acknowledge(id); val before = export(queue)
        release(queue, id)
        val reopened = queue(root); val light = reopened.capture(id)!!
        assertTrue(light.getBoolean("uploaded")); assertFalse(light.getJSONObject("localContentRelease").getBoolean("pending"))
        assertFalse(light.has("ocrText")); assertFalse(light.has("windowTitle")); assertFalse(light.has("metadata")); assertFalse(light.getBoolean("hasImage"))
        assertTrue(reopened.peekBatch().isEmpty()); assertEquals(0, reopened.requeueRetained()); assertEquals(0, import(before, reopened))
        assertFalse(reopened.capture(id)!!.has("ocrText")); assertTrue(reopened.peekBatch().isEmpty())
        val restored = queue(); assertEquals(1, import(export(reopened), restored)); restored.verifyIntegrity()
        assertFalse(restored.capture(id)!!.has("ocrText")); assertTrue(restored.peekBatch().isEmpty()); assertEquals(0, import(before, restored))
        restored.archiveMissing(id)
        assertEquals("archive_missing", restored.capture(id)!!.getString("syncError")); assertTrue(restored.peekBatch().isEmpty()); assertFalse(restored.hasPendingConnectionWork())
        restored.verifyIntegrity()
    }

    @Test fun sharedImageAndThumbnailRemainUntilTheLastReferenceIsReleased() {
        val root = folder.newFolder(); val queue = queue(root); val bytes = byteArrayOf(1, 2, 3, 4)
        val a = event("screen").put("imageMime", "image/jpeg"); val b = event("screen").put("imageMime", "image/jpeg")
        queue.enqueue(a, bytes); queue.enqueue(b, bytes); val id = a.getString("id"); queue.cacheThumbnail(id, byteArrayOf(5))
        queue.acknowledge(id); release(queue, id)
        assertNull(queue.image(id)); assertNull(queue.thumbnail(id)); assertArrayEquals(bytes, queue.image(b.getString("id")))
        assertEquals(1, root.resolve("blobs").walk().count { it.isFile }); assertEquals(1, queue.peekBatch().size)
        queue.acknowledge(b.getString("id")); release(queue, b.getString("id"))
        assertEquals(0, root.resolve("blobs").walk().count { it.isFile }); queue.verifyIntegrity()
    }

    @Test fun pendingHeldQuarantineUnknownProofAndForeignOriginKeepTheirInputs() {
        for (kind in listOf("pending", "held", "quarantine", "unknown", "foreign")) {
            val root = folder.newFolder(); var queue = queue(root)
            val event = event(); val id = event.getString("id"); queue.enqueue(event, null)
            if (kind != "pending") queue.acknowledge(id)
            if (kind == "held") queue.holdForReview(id)
            if (kind == "unknown") queue.queue.db.execSQL("UPDATE sync_items SET origin=NULL")
            if (kind == "quarantine") {
                queue.queue.edit { it.execSQL("UPDATE sync_items SET shelved=1") }
                queue = queue.decisionShelf()
            }
            if (kind == "foreign") queue = testCaptures(root,"https://another-generated.invalid")
            assertThrows(Exception::class.java) { release(queue, id) }
            assertEquals("GENERATED_PRIVATE_BODY", queue.capture(id)!!.getString("ocrText"))
        }
    }

    @Test fun actualUnlinkFailureKeepsTheIntentIncompleteAcrossRestartAndRetryDoesNotRetransmit() {
        val root = folder.newFolder(); val queue = queue(root); val event = event("screen").put("imageMime", "image/jpeg"); val id = event.getString("id")
        queue.enqueue(event, byteArrayOf(1, 2, 3)); queue.acknowledge(id)
        val blob = root.resolve("blobs").walk().single { it.isFile }; var injected = false
        assertThrows(IllegalStateException::class.java) { release(queue, id) {
            if (!injected && queue.capture(id)!!.has("localContentRelease")) {
                injected = true; check(blob.delete()); check(blob.mkdir()); File(blob, "generated-held-child").writeText("generated")
            }
        } }
        val reopened = queue(root); assertTrue(reopened.capture(id)!!.getJSONObject("localContentRelease").getBoolean("pending"))
        assertFalse(reopened.capture(id)!!.has("ocrText")); assertTrue(reopened.peekBatch().isEmpty()); assertTrue(blob.exists())
        check(blob.deleteRecursively()); release(reopened, id)
        assertFalse(queue(root).capture(id)!!.getJSONObject("localContentRelease").getBoolean("pending")); assertTrue(reopened.peekBatch().isEmpty())
    }

}
