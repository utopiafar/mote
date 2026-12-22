package dev.mote.collector

import android.app.Application
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import java.io.IOException
import java.util.UUID
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference
import java.util.zip.GZIPInputStream

@RunWith(RobolectricTestRunner::class)
@Config(application = Application::class, sdk = [35])
class SyncDrainEngineTest {
    private val app get() = RuntimeEnvironment.getApplication()
    private val name = "drain-${UUID.randomUUID()}.db"
    private lateinit var queue: SyncQueueStore
    private lateinit var blobs: SyncBlobStore
    private lateinit var server: LoopbackHttpServer
    private val origin get() = "http://127.0.0.1:${server.port}"
    private val token = "generated-sync-token"
    private val originalRouter = EndpointRouter.instance
    private val originalUnauthorized = HttpJson.onUnauthorized
    private val errors = AtomicReference<Throwable>()
    private val requests = CopyOnWriteArrayList<String>()
    private val batches = CopyOnWriteArrayList<List<JSONObject>>()
    private val cursors = mutableListOf<SyncCursors>()
    private val rejected = CopyOnWriteArrayList<String>()
    private val uploaded = CopyOnWriteArrayList<ByteArray>()
    private val unblock = CountDownLatch(1)
    @Volatile private var current = SyncNetwork.WIFI
    private val engine get() = SyncDrainEngine(queue, blobs, { current }, cursors::add)
    @Volatile private var version = "v1"
    @Volatile private var urls = emptyList<String>()
    @Volatile private var status = 200
    @Volatile private var error = "unauthorized"
    @Volatile private var stall = false
    @Volatile private var headFound = false
    @Volatile private var gzip = true
    @Volatile private var respond: (List<JSONObject>) -> JSONObject = { response(it) }

    @Before fun start() {
        queue = SyncQueueStore(app, name)
        blobs = SyncBlobStore(app)
        EndpointRouter.instance = null
        HttpJson.onUnauthorized = { _, value -> rejected.add(value) }
        server = LoopbackHttpServer { exchange ->
            try {
                serve(exchange)
            } catch (e: Throwable) {
                if (!stall || e !is IOException) errors.compareAndSet(null, e)
            }
        }
    }

    @After fun close() {
        unblock.countDown()
        server.close()
        HttpJson.onUnauthorized = originalUnauthorized
        EndpointRouter.instance = originalRouter
        queue.close()
        app.deleteDatabase(name)
        errors.get()?.let { throw it }
    }

    private fun LoopbackHttpServer.Request.reply(code: Int, json: JSONObject) {
        val bytes = json.toString().toByteArray()
        respond(code, bytes)
    }

    private fun serve(exchange: LoopbackHttpServer.Request) = with(exchange) {
        assertEquals("Bearer $token", header("Authorization"))
        requests.add("$requestMethod $path")
        if (stall) unblock.await(5, TimeUnit.SECONDS)
        if (status != 200) {
            requestBody.readBytes()
            reply(status, JSONObject().put("error", error))
        } else if (path == "/api/sync/endpoints") {
            assertEquals("GET", requestMethod)
            reply(200, JSONObject().put("serverVersion", version).put("lanUrls", JSONArray(urls)))
        } else if (path.startsWith("/api/sync/blobs/")) {
            if (requestMethod == "HEAD") respond(if (headFound) 200 else 404, null)
            else {
                assertEquals("PUT", requestMethod)
                assertEquals("application/octet-stream", header("Content-Type"))
                val bytes = requestBody.readBytes()
                uploaded.add(bytes)
                reply(if (headFound) 200 else 201, JSONObject().put("sha256", path.substringAfterLast('/'))
                    .put("size", bytes.size).put("duplicate", headFound))
                headFound = true
            }
        } else {
            assertEquals("POST /api/sync/batch", "$requestMethod $path")
            assertEquals("application/x-ndjson", header("Content-Type"))
            assertEquals(if (gzip) "gzip" else null, header("Content-Encoding"))
            val input = if (gzip) GZIPInputStream(requestBody) else requestBody
            val lines = input.bufferedReader().use { it.readLines() }
            val rows = lines.map(::JSONObject)
            batches.add(rows)
            val body = respond(rows)
            reply(body.optInt("http", 200), body)
        }
    }

    private fun capture(i: Int, blob: BlobMeta? = null): SyncQueueItem {
        val id = UUID(0, i.toLong()).toString()
        val json = JSONObject().put("kind", "capture").put("id", id).put("ocrText", "生成记录 $i")
        if (blob != null) json.put("blobSha256", blob.sha256).put("imageMime", "image/png")
        return SyncQueueItem(id, "capture", json.toString(), i * 660_000L, blob?.sha256, blob?.size ?: 0)
    }

    private fun ack(row: JSONObject) = JSONObject().put("kind", "capture").put("id", row.getString("id")).put("duplicate", false)
    private fun fail(row: JSONObject, code: Int, error: String) = JSONObject().put("kind", row.getString("kind"))
        .put("id", row.getString("id")).put("code", code).put("error", error).put("retryable", code >= 500)
    private fun response(
        accepted: List<JSONObject>, failed: List<JSONObject> = emptyList(), missing: List<String> = emptyList(),
    ) = JSONObject().put("serverVersion", version).put("lanUrls", JSONArray(urls))
        .put("acked", JSONArray(accepted.map(::ack))).put("duplicates", JSONArray())
        .put("failed", JSONArray(failed)).put("missingBlobs", JSONArray(missing))
        .put("cursors", JSONObject().put("perception", 4_000_000_000L + batches.size).put("notifications", batches.size))

    @Test fun withheldSourceAndForeignOriginLeaveHealthyCapturesRunnable() {
        val blocked = capture(1).copy(kind = "source_item", local = SyncLocal("unavailable"))
        val foreign = capture(2).copy(local = SyncLocal(origin = "https://other.example"))
        val eligible = capture(3)
        queue.enqueueBatch(listOf(blocked,foreign,eligible))
        val run = engine
        run.unavailableSources = { rows ->
            if (rows.any { it.id == blocked.id }) setOf("unavailable") else emptySet()
        }
        respond = { response(it) }
        assertEquals(DrainOutcome.RetryLater,run.drain(origin,token))
        assertEquals(listOf(eligible.id),batches.single().map { it.getString("id") })
        assertEquals(listOf(blocked.id,foreign.id),queue.peekBatch(true,true).map { it.id })
    }

    @Test fun oneThousandTextRowsDrainInExactlyFourGzipRequestsAndLearnRoutes() {
        val router = EndpointRouter({ 1L }, probe = { true }, discover = { _, _ -> error("Unexpected discovery") })
        EndpointRouter.instance = router
        val items = (1..1000).map { capture(it) }
        queue.enqueueBatch(items)
        respond = {
            if (batches.size == 4) urls = listOf("http://127.0.0.1:22", "http://192.168.2.3:4555/")
            response(it)
        }
        assertEquals(DrainOutcome.Drained, engine.drain(origin, token))
        assertEquals(List(4) { "POST /api/sync/batch" }, requests)
        assertEquals(List(4) { 250 }, batches.map { it.size })
        assertEquals(items.map { it.id }, batches.flatten().map { it.getString("id") })
        assertEquals(SyncQueueSnapshot(ackedCount = 1000, lastAckOrigin=origin, active=QueueInventory(1000,0,0,0,0,0,items.sumOf { it.payloadBytes.toLong() },0), lastAckedAtMs = queue.metrics.snapshot().lastAckedAtMs),
            queue.metrics.snapshot())
        assertEquals((1L..4L).map { SyncCursors(4_000_000_000L + it, it) }, cursors)
        assertEquals("v1", router.serverVersion)
        router.refresh(origin, token)
        assertEquals("http://192.168.2.3:4555/api/sync/batch", router.resolve("$origin/api/sync/batch"))
    }

    @Test fun sharedBlobUploadsOnceThenMissingBlobForcesPutAndRetriesOnlyAffectedRows() {
        val bytes = ByteArray(150_000) { it.toByte() }
        val blob = blobs.put(bytes)
        val items = listOf(capture(1, blob), capture(2), capture(3, blob))
        queue.enqueueBatch(items)
        respond = { rows ->
            if (batches.size == 1) {
                headFound = false
                response(listOf(rows[1]), listOf(rows[0], rows[2]).map { fail(it, 409, "missing_blob") }, listOf(blob.sha256))
            } else response(rows)
        }
        assertEquals(DrainOutcome.Drained, engine.drain(origin, token))
        val path = "/api/sync/blobs/${blob.sha256}"
        assertEquals(listOf("HEAD $path", "PUT $path", "POST /api/sync/batch", "PUT $path", "POST /api/sync/batch"), requests)
        assertEquals(listOf(items[0].id, items[2].id), batches.last().map { it.getString("id") })
        assertEquals(2, uploaded.size)
        uploaded.forEach { assertArrayEquals(bytes, it) }
        assertEquals(3, queue.metrics.snapshot().ackedCount)
        assertTrue(queue.listQuarantined().isEmpty())
    }

    @Test fun uncompressedNdjsonAndIdempotentBytePutUseExactWireContract() {
        val bytes = "generated".toByteArray()
        val hash = blobs.put(bytes).sha256
        val client = SyncBatchClient()
        assertFalse(client.headBlob(origin, token, hash))
        assertEquals(BlobUploadResult(hash, bytes.size.toLong(), false), client.putBlob(origin, token, hash, bytes))
        assertTrue(client.headBlob(origin, token, hash))
        assertTrue(client.putBlob(origin, token, hash, bytes).duplicate)
        gzip = false
        val item = capture(1)
        assertEquals(item.id, client.postBatch(origin, token, listOf(item), gzip = false).acked.single().id)
    }

    @Test fun repeatedMissingAfterRepairIsBoundedAndDoesNotResendHealthyRows() {
        val blob = blobs.put("generated".toByteArray())
        val media = capture(1, blob)
        val healthy = capture(2)
        headFound = true
        queue.enqueueBatch(listOf(media, healthy))
        respond = { rows ->
            response(rows.drop(1), listOf(fail(rows.first(), 409, "missing_blob")), listOf(blob.sha256))
        }
        assertEquals(DrainOutcome.Drained, engine.drain(origin, token))
        assertEquals(listOf(2, 1, 1, 1, 1, 1), batches.map { it.size })
        assertEquals(3, uploaded.size)
        assertEquals(1, queue.metrics.snapshot().ackedCount)
        val quarantined = queue.listQuarantined().single()
        assertEquals(media.id, quarantined.id)
        assertEquals(3, quarantined.failCount)
        assertEquals("missing_blob", quarantined.lastErrorKind)
    }

    @Test fun mixedFailuresNeverBlockHealthyRowsAndUpgradeReplaysBoth() {
        val items = (1..300).map { capture(it) }
        queue.enqueueBatch(items)
        respond = { rows ->
            val bad = if (version == "v1") rows.filter { it.getString("id") in listOf(items[0].id, items[1].id) } else emptyList()
            response(rows - bad.toSet(), bad.map {
                if (it.getString("id") == items[0].id) fail(it, 422, "invalid_data") else fail(it, 500, "internal")
            })
        }
        assertEquals(DrainOutcome.Drained, engine.drain(origin, token))
        assertEquals(listOf(250, 51, 1), batches.map { it.size })
        assertEquals(298, queue.metrics.snapshot().ackedCount)
        assertEquals(listOf(1, 3), queue.listQuarantined().map { it.failCount })
        assertTrue(queue.listQuarantined().all { it.quarantinedServerVersion == "v1" })
        assertEquals(DrainOutcome.Drained, engine.drain(origin, token))
        assertEquals("GET /api/sync/endpoints", requests.last())
        assertEquals(3, batches.size)
        version = "v2"
        queue.enqueue(capture(301))
        assertEquals(DrainOutcome.Drained, engine.drain(origin, token))
        assertEquals(listOf(1, 2), batches.takeLast(2).map { it.size })
        assertEquals(301, queue.metrics.snapshot().ackedCount)
        assertTrue(queue.listQuarantined().isEmpty())
        assertTrue(rejected.isEmpty())
    }

    @Test fun upgradeWithOnlyQuarantinedRowsNeedsNoNewCapture() {
        val item = capture(1)
        queue.enqueue(item)
        queue.recordBatchFailures(listOf(SyncItemFailure(item.id, item.kind, 422, "validation", false)), "old")
        assertEquals(DrainOutcome.Drained, engine.drain(origin, token))
        assertEquals(listOf("GET /api/sync/endpoints", "POST /api/sync/batch"), requests)
        assertEquals(1, queue.metrics.snapshot().ackedCount)
    }

    @Test fun cellularBypassesMediaThenWifiDrainsItAndUsesExistingBlob() {
        current = SyncNetwork.CELLULAR
        headFound = true
        val media = capture(1, blobs.put(byteArrayOf(3)))
        val text = capture(2)
        queue.enqueueBatch(listOf(media, text))
        assertEquals(DrainOutcome.Drained, engine.drain(origin, token, SyncNetworkPolicy.WIFI_ONLY))
        assertTrue(requests.isEmpty())
        assertEquals(DrainOutcome.Drained, engine.drain(origin, token))
        assertEquals(listOf("POST /api/sync/batch"), requests)
        assertEquals(text.id, batches.single().single().getString("id"))
        assertEquals(listOf(media), queue.peekBatch(true, true))
        current = SyncNetwork.WIFI
        assertEquals(DrainOutcome.Drained, engine.drain(origin, token))
        assertEquals(2, queue.metrics.snapshot().ackedCount)
        assertEquals("HEAD /api/sync/blobs/${media.blobSha256}", requests[1])
        assertTrue(uploaded.isEmpty())
    }

    @Test fun httpFailuresUseSync2CredentialEvidenceAndLeavePendingRowsAlone() {
        queue.enqueue(capture(1))
        status = 401
        assertEquals(DrainOutcome.AuthRequired, engine.drain(origin, token))
        status = 403
        error = "connection_revoked"
        assertEquals(DrainOutcome.AuthRequired, engine.drain(origin, token))
        error = "connection_scope_denied"
        assertEquals(DrainOutcome.RetryLater, engine.drain(origin, token))
        status = 503
        error = "unauthorized"
        assertEquals(DrainOutcome.RetryLater, engine.drain(origin, token))
        status = 200
        stall = true
        assertEquals(DrainOutcome.RetryLater, engine.drain(origin, token, maxDurationMs = 150))
        assertEquals(listOf(token, token), rejected)
        assertEquals(listOf(capture(1)), queue.peekBatch(true, true))
        assertTrue(queue.listQuarantined().isEmpty())
    }

    @Test fun cancellationAndBatchLimitPreserveSubsequentWork() {
        queue.enqueueBatch((1..501).map { capture(it) })
        assertEquals(DrainOutcome.Cancelled, engine.drain(origin, token, isCancelled = { cursors.isNotEmpty() }))
        assertEquals(250, queue.metrics.snapshot().ackedCount)
        assertEquals(DrainOutcome.RetryLater, engine.drain(origin, token, maxBatches = 1))
        assertEquals(500, queue.metrics.snapshot().ackedCount)
        assertEquals(DrainOutcome.Drained, engine.drain(origin, token))
        assertEquals(501, queue.metrics.snapshot().ackedCount)
    }

    @Test fun perItemRevocationRetainsUnsentRowsWhileScopeDenialOnlyIsolatesThatItem() {
        val items = (1..3).map { capture(it) }
        queue.enqueueBatch(items)
        respond = { rows -> response(rows.take(1), listOf(
            fail(rows[1], 401, "connection_revoked"), fail(rows[2], 403, "connection_scope_denied"))) }
        assertEquals(DrainOutcome.AuthRequired, engine.drain(origin, token))
        assertEquals(1, queue.metrics.snapshot().ackedCount)
        assertEquals(items[1], queue.peekBatch(true, true).single())
        assertEquals(items[2].id, queue.listQuarantined().single().id)
    }

    @Test fun wifiChangeBetweenRequestsCannotSendTheMediaOrInstallStaleRoutes() {
        val wifi = AtomicReference<Long?>(3L)
        val router = EndpointRouter(wifi::get, probe = { true })
        EndpointRouter.instance = router
        urls = listOf("http://192.168.2.3:4555")
        queue.enqueueBatch((1..250).map { capture(it) } + capture(251, blobs.put(byteArrayOf(1))))
        respond = {
            wifi.set(null)
            current = SyncNetwork.CELLULAR
            response(it)
        }
        assertEquals(DrainOutcome.Drained, engine.drain(origin, token))
        assertEquals(listOf("POST /api/sync/batch"), requests)
        assertEquals(1, queue.metrics.snapshot().pendingMediaCount)
        assertNull(router.serverVersion)
    }

    @Test fun structuralRejectionBisectsAndForeignOrPartialAcksCannotRemoveRows() {
        val bad = capture(2)
        queue.enqueueBatch(listOf(capture(1), bad, capture(3)))
        respond = { rows ->
            if (rows.any { it.getString("id") == bad.id }) JSONObject().put("http", 400).put("error", "validation")
            else response(rows)
        }
        assertEquals(DrainOutcome.Drained, engine.drain(origin, token))
        assertEquals(2, queue.metrics.snapshot().ackedCount)
        assertEquals(bad.id, queue.listQuarantined().single().id)
        queue.enqueueBatch(listOf(capture(4), capture(5)))
        respond = { response(it.take(1)) }
        assertEquals(DrainOutcome.RetryLater, engine.drain(origin, token))
        respond = { response(it.take(1) + JSONObject(capture(1).payloadJson)) }
        assertEquals(DrainOutcome.RetryLater, engine.drain(origin, token))
        assertEquals(2, queue.metrics.snapshot().pendingTextCount)
    }

    @Test fun sameExternalIdAcrossSourcesMatchesAckByRevisionBeforeFailures() {
        fun file(source: String, revision: Int) = SyncQueueItem("$source-$revision", "file",
            """{"kind":"file","id":"same","sourceId":"$source","revision":"$revision"}""", revision.toLong())
        val items = listOf(file("a", 1), file("a", 2), file("b", 2))
        queue.enqueueBatch(items)
        respond = { rows ->
            val receipt = JSONObject(rows[1].toString()).put("id", UUID.randomUUID().toString())
                .put("duplicate", true).put("externalId", "same")
            response(emptyList(), listOf(fail(rows[0], 409, "conflict"), fail(rows[2], 422, "validation")))
                .put("acked", JSONArray().put(receipt)).put("duplicates", JSONArray().put(receipt))
        }
        assertEquals(DrainOutcome.Drained, engine.drain(origin, token))
        assertEquals(listOf("a-1", "b-2"), queue.listQuarantined().map { it.id })
        assertEquals(listOf(409, 422), queue.listQuarantined().map { it.lastErrorCode })
        assertEquals(1, queue.metrics.snapshot().ackedCount)
    }
}
