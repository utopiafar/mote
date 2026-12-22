package dev.mote.collector

import androidx.work.ListenableWorker.Result
import androidx.work.workDataOf
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import java.time.Instant
import java.util.UUID
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.zip.GZIPInputStream

/** Production Worker body, real Settings and loopback HTTP. No Android scheduler or external accounts. */
@RunWith(RobolectricTestRunner::class)
@Config(application = MoteApplication::class, shadows = [AssistantHostApplicationShadow::class, AssistantHostSecretBoxShadow::class], sdk = [35])
class UploadWorkerTest {
    private val app get() = RuntimeEnvironment.getApplication() as MoteApplication
    private val settings get() = Settings(app)
    private val store get() = SyncQueueStore.get(app)
    private val executor = Executors.newSingleThreadExecutor()
    private val paths = CopyOnWriteArrayList<String>()
    private val token = "generated-test-credential-" + UUID.randomUUID()
    private lateinit var server: LoopbackHttpServer
    private val origin get() = "http://127.0.0.1:" + server.port
    @Volatile private var code = 200

    @Before fun setUp() {
        LocalDataFormat.requireCurrent(app)
        server = LoopbackHttpServer { exchange -> with(exchange) {
            paths.add(path)
            val items = GZIPInputStream(requestBody).bufferedReader().use { it.readLines().map(::JSONObject) }
            val reply = if (code != 200) JSONObject().put("error", if (code == 403) "connection_scope_denied" else "unauthorized")
            else JSONObject().put("serverVersion","v1").put("lanUrls",JSONArray())
                .put("acked",JSONArray(items.map { JSONObject().put("kind","capture").put("id",it.getString("id")).put("duplicate",false) }))
                .put("duplicates",JSONArray()).put("missingBlobs",JSONArray()).put("failed",JSONArray())
                .put("cursors",JSONObject().put("perception",0).put("notifications",0))
            respond(code,reply.toString().toByteArray())
        } }
        settings.save(settings.read().copy(server=origin,token=token,debugHttp=true,networkPolicy=SyncNetworkPolicy.ANY_NETWORK,
            syncMode="manual",syncPaused=false),confirmCentralEndpoint=true)
    }

    @After fun close() {
        executor.shutdownNow()
        server.close()
        store.close()
        app.pluginHost.quit()
    }

    private fun execute(cancelled: Boolean = false, manual: Boolean = true): Result =
        executor.submit<Result> { UploadRun(app,workDataOf("manual" to manual),0) { cancelled }.execute() }.get(15,TimeUnit.SECONDS)

    private fun note() = JSONObject().put("id",UUID.randomUUID().toString()).put("source","note")
        .put("deviceId",settings.deviceId).put("capturedAt", Instant.now().toString())
        .put("privacy",JSONObject().put("excluded",false)).put("ocrText","SYNTHETIC_PRIVATE_BODY")

    @Test fun oneDispatchPassesTheOldFiftyItemBoundaryAndDoesNotInsertPullsOrHeartbeats() {
        repeat(501) { app.queue().enqueue(note(),null) }
        assertEquals(Result.success(),execute(manual=false))
        assertEquals(Result.success(),execute(cancelled=true))
        assertTrue(paths.isEmpty())
        assertEquals(Result.success(),execute())
        assertEquals(List(3) { "/api/sync/batch" },paths)
        val stats = Operations.snapshot(app)
        assertEquals(501,stats.getJSONObject("counts").getInt("NOTE_QUEUED"))
        assertEquals(501,stats.getJSONObject("counts").getInt("NOTE_ACK"))
        assertTrue(stats.getLong("confirmedUploadBytes") > 0)
        Operations.reset(app)
        assertEquals(0,Operations.snapshot(app).getJSONObject("counts").getInt("NOTE_ACK"))
        assertEquals(501,store.metrics.snapshot().ackedCount)
        assertEquals(0,store.metrics.snapshot().pendingCount)
        assertTrue(settings.read().hasSyncConnection())
        assertEquals(listOf(1,250,250),UploadHistoryModel.read(app).map { it.received }.sorted())
    }

    @Test fun retryScopeDenialAndExpiredCredentialKeepTheUnconfirmedRow() {
        app.queue().enqueue(note(),null)
        for (status in listOf(503,403)) {
            code = status
            assertEquals(Result.retry(),execute())
            assertTrue(settings.read().hasSyncConnection())
            assertEquals(1,store.metrics.snapshot().pendingCount)
        }
        code = 401
        assertEquals(Result.success(),execute())
        assertTrue(settings.read().authSignedOut)
        assertEquals(1,store.metrics.snapshot().pendingCount)
        assertEquals(0,store.metrics.snapshot().quarantinedCount)
    }

    @Test fun localStatusProducerTracksCommitsAndSupportExportsCountsWithoutPrivateFields() {
        val producer = LocalStatusProducer(app)
        fun await(pending: Int) {
            val deadline = System.nanoTime()+TimeUnit.SECONDS.toNanos(4)
            while (producer.state.value.active?.pending != pending && System.nanoTime()<deadline) {
                shadowOf(android.os.Looper.getMainLooper()).idle()
                Thread.sleep(10)
            }
            assertEquals(pending,producer.state.value.active?.pending)
        }
        try {
            producer.start()
            await(0)
            val id = app.queue().enqueue(note(),null)
            await(1)
            store.recordBatchFailures(listOf(SyncItemFailure(id,"capture",422,"SYNTHETIC_PRIVATE_ERROR",false)),"v1")
            await(0)
            assertEquals(0,producer.state.value.active?.blocked)
            assertTrue(settings.read().hasSyncConnection())
            val support = JSONObject(SupportEvents.export(app)).getJSONObject("state")
            assertEquals(1,support.getInt("quarantinedCount"))
            val row = support.getJSONArray("quarantined").getJSONObject(0)
            assertEquals(setOf("kind","http","failures"),row.keys().asSequence().toSet())
            assertEquals(422,row.getInt("http"))
            listOf(id,token,"SYNTHETIC_PRIVATE").forEach { assertFalse(support.toString().contains(it)) }
            assertEquals(1,store.replayQuarantinedOnServerUpgrade("v2"))
            await(1)
        } finally { producer.close() }
    }

    @Test fun fileReceiptAndNoteUnlockShareACommitAndDoNotReleaseReviewHolds() {
        val held = app.queue().enqueue(note(),null,reviewHeld=true)
        val keys = listOf("file-1","file-2")
        val ids = keys.associateWith { UUID.randomUUID().toString() }
        store.enqueueBatch(keys.map { SyncQueueItem(it,"file","{}") })
        val id = app.queue().enqueue(note(),null,dependencies=keys)
        assertEquals(keys,store.peekBatch(true,true).map { it.id })
        store.acknowledgeBatch(keys.take(1),origin=origin,receipts=ids)
        assertEquals(keys.last(),store.peekBatch(true,true).single().id)
        store.close()
        store.acknowledgeBatch(keys.drop(1),origin=origin,receipts=ids)
        val note = store.peekBatch(true,true).single()
        assertEquals(id,note.id)
        assertTrue(note.hasMedia)
        assertEquals(JSONArray(ids.values.toList()).toString(),JSONObject(note.payloadJson).getJSONObject("metadata").getJSONArray("attachments").toString())
        assertEquals("review",store.receipt(held)?.hold)
        assertEquals(1,store.metrics.snapshot().active.blocked)
        assertEquals(1,store.metrics.snapshot().active.pending)
    }
}
