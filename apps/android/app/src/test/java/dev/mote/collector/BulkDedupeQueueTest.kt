package dev.mote.collector

import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import java.nio.file.Files
import java.util.UUID

@org.junit.runner.RunWith(org.robolectric.RobolectricTestRunner::class)
@org.robolectric.annotation.Config(application = android.app.Application::class, sdk = [35])
class BulkDedupeQueueTest : GeneratedSyncStores() {
    private val cipher = object : ByteCipher {
        override fun seal(bytes: ByteArray) = bytes.map { (it.toInt() xor 91).toByte() }.toByteArray()
        override fun open(bytes: ByteArray) = seal(bytes)
    }

    @Test fun actualBrokenStorageOrInterruptedDestinationNeverRemovesSource() {
        val dir = Files.createTempDirectory("bulk-failure").toFile()
        try {
            val queue = testCaptures(java.io.File(dir, "queue"))
            val pending = queue.decisionShelf()
            val id = UUID.randomUUID().toString()
            val event = JSONObject().put("id", id).put("source", "screen").put("imageMime","image/png").put("capturedAt", "2026-01-01T00:00:00Z")
                .put("privacy", JSONObject().put("excluded", false))
            queue.enqueue(event, byteArrayOf(4, 5))
            val hash = queue.dedupeRow(id)!!.getString("blob")
            queue.queue.db.execSQL("CREATE TRIGGER reject_move BEFORE UPDATE OF shelved ON sync_items BEGIN SELECT RAISE(ABORT, 'test'); END")
            assertThrows(android.database.sqlite.SQLiteException::class.java) {
                queue.resolveDedupe(id, hash, null, null, pending)
            }
            assertEquals(0,pending.depth())
            assertArrayEquals(byteArrayOf(4, 5), queue.image(id))
        } finally { dir.deleteRecursively() }
    }


    @Test fun movesRestoreAndSharedBlobDeletionPreserveReferenceAndOriginalText() {
        val dir = Files.createTempDirectory("bulk-queue").toFile()
        try {
            val queue = testCaptures(java.io.File(dir, "queue"))
            val pending = queue.decisionShelf()
            fun add(): String {
                val id = UUID.randomUUID().toString()
                queue.enqueue(JSONObject().put("id", id).put("source", "screen").put("imageMime","image/png").put("capturedAt", "2026-01-01T00:00:00Z")
                    .put("privacy", JSONObject().put("excluded", false)).put("ocrText", "generated OCR").put("ocr", JSONObject().put("status", "completed")), byteArrayOf(1, 2, 3))
                return id
            }
            val reference = add(); val candidate = add()
            queue.acknowledge(candidate)
            val hash = queue.dedupeRow(candidate)!!.getString("blob")
            assertFalse(queue.resolveDedupe(candidate, "bad", reference, hash, pending))
            assertFalse(queue.resolveDedupe(candidate, hash, UUID.randomUUID().toString(), hash, pending))
            assertTrue(queue.resolveDedupe(candidate, hash, reference, hash, pending))
            assertNull(queue.capture(candidate)); assertArrayEquals(byteArrayOf(1, 2, 3), queue.image(reference))
            assertEquals("generated OCR", pending.capture(candidate)!!.getString("ocrText"))
            assertTrue(pending.capture(candidate)!!.getBoolean("uploaded"))
            assertTrue(pending.resolveDedupe(candidate, hash, null, null, queue))
            assertEquals("generated OCR", queue.capture(candidate)!!.getString("ocrText"))
            assertTrue(queue.resolveDedupe(candidate, hash, reference, hash, null))
            assertArrayEquals(byteArrayOf(1, 2, 3), queue.image(reference))
            assertFalse(queue.resolveDedupe(candidate, hash, reference, hash, null))
        } finally { dir.deleteRecursively() }
    }
}
