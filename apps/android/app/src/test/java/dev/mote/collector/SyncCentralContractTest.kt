package dev.mote.collector

import android.app.Application
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import java.io.File
import java.net.URI
import java.time.Instant
import java.util.Base64
import java.util.UUID

/** Run with test-fixtures/sync-batch-contract.ts. Central checks receipts and stored originals independently. */
@RunWith(RobolectricTestRunner::class)
@Config(application = Application::class, sdk = [35])
class SyncCentralContractTest {
    @Test fun realCentralPersistsAllKindsAndAcknowledgesTheSameFiveRevisionsTwice() {
        val server = System.getenv("MOTE_SYNC_CONTRACT_ORIGIN").orEmpty()
        assumeTrue("Use sync-batch-contract.ts", server.isNotBlank())
        assertEquals("127.0.0.1", URI(server).host)
        val token = checkNotNull(System.getenv("MOTE_SYNC_CONTRACT_TOKEN"))
        val input = File(checkNotNull(System.getenv("MOTE_SYNC_CONTRACT_INPUT")))
        val app = RuntimeEnvironment.getApplication()
        val blobs = SyncBlobStore(app)
        val screen = input.resolve("screen.png").inputStream().use(blobs::put)
        val large = input.resolve("large.bin").inputStream().use(blobs::put)
        assertTrue(large.size > 2 * 1024 * 1024)
        val small = input.resolve("small.txt").readBytes()
        val at = Instant.now().toString()
        val textId = UUID.randomUUID().toString()
        val imageId = UUID.randomUUID().toString()
        fun capture(id: String, source: String) = JSONObject().put("kind", "capture").put("id", id)
            .put("source", source).put("deviceId", "generated-sync-phone").put("deviceName", "Generated phone")
            .put("platform", "android").put("capturedAt", at).put("durationMs", 0)
        fun file(path: String, size: Long) = JSONObject().put("kind", "file").put("sourceId", "generated-sync-files")
            .put("id", path).put("revision", "1").put("title", path).put("size", size).put("modifiedAt", at)
        val source = JSONObject().put("kind", "source_item").put("sourceId", "generated-sync-notes")
            .put("source", JSONObject().put("name", "Generated notes").put("kind", "custom")
                .put("deviceId", "generated-sync-phone").put("platform", "android"))
            .put("item", JSONObject().put("externalId", "note-1").put("revision", "1").put("observedAt", at)
                .put("kind", "message").put("layer", "original").put("text", "Generated source body").put("deleted", false))
        val items = listOf(
            SyncQueueItem(textId, "capture", capture(textId, "memory").put("ocrText", "Generated text body").toString(), 1),
            SyncQueueItem(imageId, "capture", capture(imageId, "screen").put("imageMime", "image/png")
                .put("blobSha256", screen.sha256).toString(), 2, screen.sha256, screen.size),
            SyncQueueItem("file-small-1", "file", file("small.txt", small.size.toLong()).put("mime", "text/plain")
                .put("inlineBase64", Base64.getEncoder().encodeToString(small)).toString(), 3),
            SyncQueueItem("file-large-1", "file", file("large.bin", large.size).put("mime", "application/octet-stream")
                .put("blobSha256", large.sha256).toString(), 4, large.sha256, large.size),
            SyncQueueItem("source-note-1", "source_item", source.toString(), 5),
        )
        val cursors = mutableListOf<SyncCursors>()
        // Independent fresh queues simulate losing all local acknowledgements after Central commits.
        repeat(2) { pass ->
            val name = "sync-contract-$pass.db"
            try {
                SyncQueueStore(app, name).use { queue ->
                    assertEquals(5, queue.enqueueBatch(items))
                    val engine = SyncDrainEngine(queue, blobs, { SyncNetwork.WIFI }, cursors::add)
                    assertEquals(DrainOutcome.Drained, engine.drain(server, token))
                    assertEquals(emptyList<QuarantinedSyncItem>(), queue.listQuarantined())
                    assertEquals(5, queue.metrics.snapshot().ackedCount)
                    assertEquals(pass + 1, cursors.size)
                    assertTrue(cursors.last().perception > 0)
                    assertEquals(cursors.last().perception, cursors.last().notifications)
                }
            } finally { app.deleteDatabase(name) }
        }
    }
}
