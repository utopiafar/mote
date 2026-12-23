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
        val screen = input.resolve("screen.png").readBytes()
        val large = input.resolve("large.bin").inputStream().use(blobs::put)
        assertTrue(large.size > 2 * 1024 * 1024)
        val small = input.resolve("small.txt").readBytes()
        val at = Instant.now().toString()
        val textId = UUID.randomUUID().toString()
        val imageId = UUID.randomUUID().toString()
        fun capture(id: String, source: String) = JSONObject().put("id", id)
            .put("source", source).put("deviceId", "generated-sync-phone").put("deviceName", "Generated phone")
            .put("platform", "android").put("capturedAt", at).put("durationMs", 0)
            .put("privacy", JSONObject().put("excluded", false).put("redacted", false).put("mode", "local"))
        fun file(path: String, mime: String, blob: BlobMeta, inline: ByteArray? = null) =
            SyncEnvelopes.file("generated-sync-files", JSONObject().put("externalId",path).put("revision","1")
                .put("title",path).put("observedAt",at).put("mimeType",mime), null, path, blob, inline=inline)
        val source = LocalSource(id="generated-sync-notes",name="Generated notes", kind="custom",retention="archive")
        val item = JSONObject().put("externalId", "note-1").put("revision", "1").put("observedAt", at)
            .put("kind", "message").put("layer", "original").put("text", "Generated source body").put("deleted", false)
        val cursors = mutableListOf<SyncCursors>()
        // Independent fresh queues simulate losing all local acknowledgements after Central commits.
        repeat(2) { pass ->
            val name = "sync-contract-$pass.db"
            try {
                SyncQueueStore(app, name).use { queue ->
                    val captures = CaptureStore(queue, blobs, server)
                    captures.enqueue(capture(textId,"note").put("ocrText","Generated text body"),null)
                    captures.enqueue(capture(imageId,"screen").put("imageMime","image/png"),screen)
                    assertEquals(3, queue.enqueueBatch(listOf(
                        file("small.txt","text/plain",blobs.put(small),small),
                        file("large.bin","application/octet-stream",large),
                        SyncEnvelopes.source(source,"generated-sync-phone",item,JSONObject())
                    )))
                    val engine = SyncDrainEngine(queue, blobs, { SyncNetwork.WIFI }, cursors::add)
                    assertEquals(DrainOutcome.Drained, engine.drain(server, token))
                    assertEquals(emptyList<QuarantinedSyncItem>(), queue.listQuarantined())
                    assertEquals(5, queue.metrics.snapshot().ackedCount)
                    assertEquals(2 + pass, cursors.size) // first drain repairs the missing large file
                    assertTrue(cursors.last().perception > 0)
                    assertEquals(cursors.last().perception, cursors.last().notifications)
                }
            } finally { app.deleteDatabase(name) }
        }
    }
}
