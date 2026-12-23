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
import java.util.Base64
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
    private val wireBytes = CopyOnWriteArrayList<Int>()
    private val ndjsonBytes = CopyOnWriteArrayList<Int>()
    @Volatile private var putStatus: (String) -> Int = { 201 }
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
            assertEquals("PUT", requestMethod)
            assertEquals("application/octet-stream", header("Content-Type"))
            val bytes = requestBody.readBytes()
            uploaded.add(bytes)
            wireBytes.add(bytes.size)
            val hash = path.substringAfterLast('/')
            val code = putStatus(hash)
            val result = if (code in 200..201) JSONObject().put("sha256", hash)
                .put("size", bytes.size).put("duplicate", code == 200)
            else JSONObject().put("error", "failed_upload")
            reply(code, result)
        } else {
            assertEquals("POST /api/sync/batch", "$requestMethod $path")
            assertEquals("application/x-ndjson", header("Content-Type"))
            assertEquals(if (gzip) "gzip" else null, header("Content-Encoding"))
            val bodyBytes = requestBody.readBytes()
            wireBytes.add(bodyBytes.size)
            val ndjson = if (gzip) GZIPInputStream(bodyBytes.inputStream()).use { it.readBytes() } else bodyBytes
            ndjsonBytes.add(ndjson.size)
            val lines = ndjson.decodeToString().lines()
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

    @Test fun oneThousandTextRowsCheckpointEveryFiftyAndLearnRoutes() {
        val router = EndpointRouter({ 1L }, probe = { true }, discover = { _, _ -> error("Unexpected discovery") })
        EndpointRouter.instance = router
        val items = (1..1000).map { capture(it) }
        queue.enqueueBatch(items)
        respond = {
            if (batches.size == 20) urls = listOf("http://127.0.0.1:22", "http://192.168.2.3:4555/")
            response(it)
        }
        assertEquals(DrainOutcome.Drained, engine.drain(origin, token))
        assertEquals(List(20) { "POST /api/sync/batch" }, requests)
        assertEquals(List(20) { 50 }, batches.map { it.size })
        assertEquals(items.map { it.id }, batches.flatten().map { it.getString("id") })
        assertEquals(SyncQueueSnapshot(ackedCount = 1000, lastAckOrigin=origin, active=QueueInventory(1000,0,0,0,0,0,items.sumOf { it.payloadBytes.toLong() },0), lastAckedAtMs = queue.metrics.snapshot().lastAckedAtMs),
            queue.metrics.snapshot())
        assertEquals((1L..20L).map { SyncCursors(4_000_000_000L + it, it) }, cursors)
        assertEquals("v1", router.serverVersion)
        router.refresh(origin, token)
        assertEquals("http://192.168.2.3:4555/api/sync/batch", router.resolve("$origin/api/sync/batch"))
    }

    @Test fun smallScreensAndFilesInlineOnlyOnTheWireAndSplitAtTwoMiB() {
        val max = ByteArray(256 * 1024) { it.toByte() }
        val small = ByteArray(48 * 1024) { (it + 17).toByte() }
        val image = blobs.put(max)
        val inline = blobs.put(small)
        val file = SyncEnvelopes.file("files", JSONObject().put("externalId","example")
            .put("revision","1").put("observedAt","2025-10-01T12:00:00Z"), null, "example", inline)
        val screens = (1..6).map { capture(it, image) } + capture(7, inline)
        queue.enqueueBatch(screens + file)
        val receipt = UUID.randomUUID().toString()
        respond = { rows ->
            val acked = rows.map {
                if (it.getString("kind") == "file") JSONObject().put("kind","file").put("sourceId","files")
                    .put("id",receipt).put("externalId","example").put("revision","1").put("duplicate",false)
                else ack(it)
            }
            response(emptyList()).put("acked", JSONArray(acked))
        }
        assertEquals(DrainOutcome.Drained, engine.drain(origin, token))
        assertEquals(listOf(5, 3), batches.map { it.size })
        assertTrue(ndjsonBytes.all { it <= 2 * 1024 * 1024 })
        assertEquals(List(2) { "POST /api/sync/batch" }, requests)
        assertTrue(uploaded.isEmpty())
        val rows = batches.flatten()
        assertTrue(rows.none { it.has("blobSha256") })
        for ((i, row) in rows.take(7).withIndex()) {
            assertEquals("image/png", row.getString("imageMime"))
            assertEquals(Base64.getEncoder().encodeToString(if (i == 6) small else max), row.getString("imageBase64"))
        }
        assertEquals(Base64.getEncoder().encodeToString(small), rows.last().getString("inlineBase64"))
        assertEquals(receipt, queue.receipt(file.id)?.captureId)
        assertEquals(8, queue.metrics.snapshot().ackedCount)
        queue.db.rawQuery("SELECT payload_json FROM sync_items WHERE id=?", arrayOf(screens.first().id)).use {
            assertTrue(it.moveToFirst())
            assertEquals(screens.first().payloadJson, it.getString(0))
        }
    }

    @Test fun screenshotBacklogCannotStarveTextAndOversizedSettingsStillCapAtFifty() {
        val image = blobs.put(ByteArray(48 * 1024))
        val images = (1..80).map { capture(it, image) }
        val text = (81..241).map { capture(it) }
        queue.enqueueBatch(images + text)
        assertEquals(DrainOutcome.MorePending, engine.drain(origin, token, maxBatches = 1, maxItems = 500))
        assertEquals(text.take(50).map { it.id }, batches.single().map { it.getString("id") })
        assertEquals(80, queue.metrics.snapshot().pendingMediaCount)
        assertEquals(111, queue.metrics.snapshot().pendingTextCount)
        assertEquals(DrainOutcome.Drained, engine.drain(origin, token, maxItems = 500))
        assertTrue(batches.all { it.size <= 50 })
        assertTrue(ndjsonBytes.all { it <= 2 * 1024 * 1024 })
        assertEquals(List(batches.size) { "POST /api/sync/batch" }, requests)
        assertEquals(241, batches.flatten().map { it.getString("id") }.distinct().size)
        assertEquals(241, queue.metrics.snapshot().ackedCount)
    }

    @Test fun postSettlesTextInlineAndExistingBlobsBeforeRepairingOnlyTheSharedMissingHash() {
        app.getSharedPreferences("mote", 0).edit().putBoolean("diagnosticsEnabled", true).commit()
        val bytes = ByteArray(256 * 1024 + 1) { it.toByte() }
        val missing = blobs.put(bytes)
        val existing = blobs.put(ByteArray(300_000))
        val small = blobs.put(ByteArray(48_000))
        val ui = capture(2).let { it.copy(payloadJson = JSONObject(it.payloadJson).put("source","ui_page").toString()) }
        val items = listOf(capture(1, missing), ui, capture(3), capture(4, small), capture(5, existing),
            capture(6, missing), capture(7))
        queue.enqueueBatch(items)
        respond = { rows ->
            if (batches.size == 1) {
                val duplicate = ack(rows[2]).put("duplicate", true)
                val accepted = listOf(ack(rows[1]), duplicate, ack(rows[3]), ack(rows[4]))
                val failed = listOf(fail(rows[0], 409, "missing_blob"), fail(rows[5], 409, "missing_blob"),
                    fail(rows[6], 410, "forgotten"))
                response(emptyList(), failed, listOf(missing.sha256))
                    .put("acked", JSONArray(accepted)).put("duplicates", JSONArray().put(duplicate))
            } else response(rows)
        }
        putStatus = { hash ->
            assertEquals(missing.sha256, hash)
            for (i in 1..4) assertEquals("acked", queue.receipt(items[i].id)?.status)
            assertEquals("quarantined", queue.receipt(items.last().id)?.status)
            assertEquals(4, queue.metrics.snapshot().ackedCount)
            Thread.sleep(25)
            201
        }
        assertEquals(DrainOutcome.Drained, engine.drain(origin, token))
        assertEquals(listOf("POST /api/sync/batch", "PUT /api/sync/blobs/${missing.sha256}", "POST /api/sync/batch"), requests)
        assertEquals(missing.sha256, batches.first()[0].getString("blobSha256"))
        assertFalse(batches.first()[0].has("imageBase64"))
        assertTrue(batches.first()[3].has("imageBase64"))
        assertFalse(batches.first()[3].has("blobSha256"))
        assertEquals(listOf(items[0].id, items[5].id), batches.last().map { it.getString("id") })
        assertArrayEquals(bytes, uploaded.single())
        assertEquals(6, queue.metrics.snapshot().ackedCount)
        val totals = JSONObject(Diagnostics(app).export()).getJSONObject("totals")
        assertEquals(1, totals.getInt("uploadSessions"))
        assertEquals(3, totals.getInt("httpRequests"))
        assertEquals(3, totals.getInt("httpMsCount"))
        assertTrue(totals.getLong("httpMsMax") >= 20)
        assertTrue(totals.getLong("httpMsTotal") >= totals.getLong("httpMsMax"))
        assertEquals(wireBytes.sum(), totals.getInt("uploadBytes"))
    }

    @Test fun failedPutDoesNotBlockTextArrivingDuringRepairOrResendTheOtherRows() {
        val failed = blobs.put(ByteArray(300_000) { 1 })
        val repaired = blobs.put(ByteArray(300_000) { 2 })
        val media = capture(1, failed)
        val good = capture(2, repaired)
        val later = capture(3)
        queue.enqueueBatch(listOf(media, good))
        respond = { rows ->
            if (batches.size == 1) response(emptyList(), rows.map { fail(it, 409, "missing_blob") },
                listOf(failed.sha256, repaired.sha256)) else response(rows)
        }
        putStatus = { if (it == failed.sha256) { queue.enqueue(later); 503 } else 201 }
        assertEquals(DrainOutcome.RetryLater, engine.drain(origin, token))
        assertEquals(listOf(listOf(media.id, good.id), listOf(good.id), listOf(later.id)),
            batches.map { batch -> batch.map { it.getString("id") } })
        assertEquals(listOf(media), queue.peekBatch(true, true))
        assertEquals(2, queue.metrics.snapshot().ackedCount)
        assertTrue(queue.listQuarantined().isEmpty())
        assertEquals(DrainOutcome.Drained, engine.drain(origin, token))
        assertEquals(media.id, batches.last().single().getString("id"))
    }

    @Test fun cancellationBeforeRepairKeepsTheCheckpointAndNeverStartsThePut() {
        val blob = blobs.put(ByteArray(300_000))
        val media = capture(1, blob)
        val text = capture(2)
        queue.enqueueBatch(listOf(media, text))
        respond = { rows -> response(rows.drop(1), listOf(fail(rows.first(), 409, "missing_blob")), listOf(blob.sha256)) }
        assertEquals(DrainOutcome.Cancelled, engine.drain(origin, token, isCancelled = { cursors.isNotEmpty() }))
        assertEquals(listOf("POST /api/sync/batch"), requests)
        queue.close()
        queue = SyncQueueStore(app, name)
        assertEquals("acked", queue.receipt(text.id)?.status)
        assertEquals(listOf(media), queue.peekBatch(true, true))
        respond = { response(it) }
        assertEquals(DrainOutcome.Drained, engine.drain(origin, token))
        assertEquals(media.id, batches.last().single().getString("id"))
    }

    @Test fun anUnrelatedMissingHashCannotAuthorizeAnUploadOrSettleThisBatch() {
        val blob = blobs.put(ByteArray(300_000))
        val unrelated = blobs.put(ByteArray(300_000) { 1 })
        val media = capture(1, blob)
        queue.enqueue(media)
        respond = { rows -> response(emptyList(), listOf(fail(rows.single(), 409, "missing_blob")), listOf(unrelated.sha256)) }
        assertEquals(DrainOutcome.RetryLater, engine.drain(origin, token))
        assertEquals(listOf("POST /api/sync/batch"), requests)
        assertEquals(listOf(media), queue.peekBatch(true, true))
    }

    @Test fun uncompressedNdjsonAndIdempotentBytePutUseExactWireContract() {
        val bytes = "generated".toByteArray()
        val hash = blobs.put(bytes).sha256
        val client = SyncBatchClient()
        assertEquals(BlobUploadResult(hash, bytes.size.toLong(), false), client.putBlob(origin, token, hash, bytes))
        putStatus = { 200 }
        assertTrue(client.putBlob(origin, token, hash, bytes).duplicate)
        gzip = false
        val item = capture(1)
        assertEquals(item.id, client.postBatch(origin, token, listOf(item), gzip = false).acked.single().id)
    }

    @Test fun repeatedMissingAfterRepairIsBoundedAndDoesNotResendHealthyRows() {
        val blob = blobs.put(ByteArray(300_000))
        val media = capture(1, blob)
        val healthy = capture(2)
        queue.enqueueBatch(listOf(media, healthy))
        respond = { rows ->
            response(rows.drop(1), listOf(fail(rows.first(), 409, "missing_blob")), listOf(blob.sha256))
        }
        assertEquals(DrainOutcome.RetryLater, engine.drain(origin, token))
        assertEquals(listOf(2, 1), batches.map { it.size })
        assertEquals(DrainOutcome.RetryLater, engine.drain(origin, token))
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
        assertEquals(List(6) { 50 } + 2, batches.map { it.size })
        assertEquals(298, queue.metrics.snapshot().ackedCount)
        assertEquals(listOf(1, 3), queue.listQuarantined().map { it.failCount })
        assertTrue(queue.listQuarantined().all { it.quarantinedServerVersion == "v1" })
        assertEquals(DrainOutcome.Drained, engine.drain(origin, token))
        assertEquals("GET /api/sync/endpoints", requests.last())
        assertEquals(7, batches.size)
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
        val media = capture(1, blobs.put(ByteArray(300_000)))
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
        assertEquals(List(2) { "POST /api/sync/batch" }, requests)
        assertEquals(media.blobSha256, batches.last().single().getString("blobSha256"))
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

    @Test fun cancellationAndProductiveBudgetResumeFromOnDiskCheckpoints() {
        val items = (1..75).map { capture(it) }
        queue.enqueueBatch(items)
        assertEquals(DrainOutcome.Cancelled,
            engine.drain(origin, token, isCancelled = { cursors.isNotEmpty() }, maxItems = 25))
        queue.close()
        queue = SyncQueueStore(app, name)
        assertEquals(25, queue.metrics.snapshot().ackedCount)
        assertEquals(DrainOutcome.MorePending, engine.drain(origin, token, maxBatches = 1, maxItems = 25))
        queue.close()
        queue = SyncQueueStore(app, name)
        assertEquals(50, queue.metrics.snapshot().ackedCount)
        assertEquals(DrainOutcome.Drained, engine.drain(origin, token, maxBatches = 1, maxItems = 25))
        assertEquals(75, queue.metrics.snapshot().ackedCount)
        assertEquals(listOf(25, 25, 25), batches.map { it.size })
        assertEquals(items.map { it.id }, batches.flatten().map { it.getString("id") })
    }

    @Test fun elapsedTimeAfterAnAckOnlyContinuesWhenMoreWorkIsEligible() {
        queue.enqueueBatch(listOf(capture(1), capture(2)))
        val limited = SyncDrainEngine(queue, blobs, { current }) { Thread.sleep(1_010) }
        assertEquals(DrainOutcome.MorePending, limited.drain(origin, token, maxDurationMs = 1_000, maxItems = 1))
        assertEquals(1, queue.metrics.snapshot().ackedCount)
        assertEquals(DrainOutcome.Drained, engine.drain(origin, token))
        assertEquals(listOf(capture(1).id, capture(2).id), batches.flatten().map { it.getString("id") })
    }

    @Test fun lossOfWifiDuringAMixedRequestRechecksTheTextLaneWithoutSendingMoreMedia() {
        val media = capture(1, blobs.put(ByteArray(50_000)))
        val text = capture(2)
        queue.enqueueBatch(listOf(media, text))
        respond = { rows ->
            current = SyncNetwork.CELLULAR
            response(rows)
        }
        assertEquals(DrainOutcome.Drained, engine.drain(origin, token))
        assertEquals(listOf(listOf(media.id, text.id), listOf(text.id)),
            batches.map { batch -> batch.map { it.getString("id") } })
        assertEquals(listOf(media), queue.peekBatch(true, true))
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
        queue.enqueueBatch((1..50).map { capture(it) } + capture(51, blobs.put(byteArrayOf(1))))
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
