package dev.mote.collector

import android.content.Context
import androidx.work.Configuration
import androidx.work.ListenableWorker
import androidx.work.ListenableWorker.Result
import androidx.work.NetworkType
import androidx.work.WorkInfo
import androidx.work.Worker
import androidx.work.WorkerFactory
import androidx.work.WorkerParameters
import androidx.work.impl.StartStopToken
import androidx.work.impl.TestWorkManagerImpl
import androidx.work.impl.WorkManagerImpl
import androidx.work.impl.close
import androidx.work.impl.model.WorkGenerationalId
import androidx.work.impl.utils.taskexecutor.WorkManagerTaskExecutor
import androidx.work.workDataOf
import kotlinx.coroutines.Dispatchers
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
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.zip.GZIPInputStream

/** Real worker, Settings, WorkManager database and loopback HTTP in a generated Robolectric profile. */
@RunWith(RobolectricTestRunner::class)
@Config(application = MoteApplication::class, shadows = [AssistantHostApplicationShadow::class, AssistantHostSecretBoxShadow::class], sdk = [35])
class UploadWorkerTest {
    private val app get() = RuntimeEnvironment.getApplication() as MoteApplication
    private val settings get() = Settings(app)
    private val store get() = SyncQueueStore.get(app)
    private val executor = Executors.newFixedThreadPool(3)
    private var testManager: WorkManagerImpl? = null
    private val paths = CopyOnWriteArrayList<String>()
    private val bodies = CopyOnWriteArrayList<List<JSONObject>>()
    private val sizes = CopyOnWriteArrayList<Int>()
    private val received = CountDownLatch(1)
    private val release = CountDownLatch(1)
    @Volatile private var stall = false
    private val token = "generated-test-credential-" + UUID.randomUUID()
    private lateinit var server: LoopbackHttpServer
    private val origin get() = "http://127.0.0.1:" + server.port
    @Volatile private var code = 200

    @Before fun setUp() {
        LocalDataFormat.requireCurrent(app)
        server = LoopbackHttpServer { exchange -> with(exchange) {
            paths.add(path)
            val compressed = requestBody.readBytes()
            sizes.add(compressed.size)
            val items = GZIPInputStream(compressed.inputStream()).bufferedReader().use { it.readLines().map(::JSONObject) }
            bodies.add(items)
            received.countDown()
            if (stall) release.await(10, TimeUnit.SECONDS)
            val reply = if (code != 200) JSONObject().put("error", if (code == 403) "connection_scope_denied" else "unauthorized")
            else JSONObject().put("serverVersion","v1").put("lanUrls",JSONArray())
                .put("acked",JSONArray(items.map { JSONObject().put("kind","capture").put("id",it.getString("id")).put("duplicate",false) }))
                .put("duplicates",JSONArray()).put("missingBlobs",JSONArray()).put("failed",JSONArray())
                .put("cursors",JSONObject().put("perception",0).put("notifications",0))
            respond(code,reply.toString().toByteArray())
        } }
        settings.save(settings.read().copy(server=origin,token=token,debugHttp=true,networkPolicy=SyncNetworkPolicy.ANY_NETWORK,
            syncMode="manual",syncPaused=false,diagnosticsEnabled=true),confirmCentralEndpoint=true)
        SyncSchedule.invalidate()
    }

    @After fun close() {
        release.countDown()
        SyncSchedule.invalidate()
        testManager?.let {
            WorkManagerImpl.setDelegate(null)
            it.close()
        }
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

    private fun worker(): UploadWorker {
        val params = WorkerParameters(UUID.randomUUID(), workDataOf("manual" to true), emptySet(),
            WorkerParameters.RuntimeExtras(), 0, 0, executor, Dispatchers.IO, WorkManagerTaskExecutor(executor),
            Configuration.Builder().build().workerFactory, { _, _, _ -> error("Unexpected progress") },
            { _, _, _ -> error("Unexpected foreground request") })
        return UploadWorker(app, params)
    }

    private fun manager(config: Configuration = Configuration.Builder().build()) =
        TestWorkManagerImpl(app, config, WorkManagerTaskExecutor(executor))
        .also { testManager = it; WorkManagerImpl.setDelegate(it) }

    private fun WorkManagerImpl.chain(name: String = SyncSchedule.WORK) =
        getWorkInfosForUniqueWork(name).get(5, TimeUnit.SECONDS)

    // Drive the real WorkManager processor in place of the device JobScheduler.
    private fun WorkManagerImpl.runWorker(work: WorkInfo) {
        executor.submit {
            processor.startWork(StartStopToken(WorkGenerationalId(work.id.toString(), work.generation)))
        }.get(5, TimeUnit.SECONDS)
    }

    private fun schedule(manual: Boolean) {
        executor.submit { UploadWorker.schedule(app, settings.read(), manual) }.get(5, TimeUnit.SECONDS)
    }

    private fun awaitState(condition: () -> Boolean) {
        val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(8)
        while (!condition()) {
            assertTrue("Timed out waiting for WorkManager", System.nanoTime() < deadline)
            shadowOf(android.os.Looper.getMainLooper()).idle()
            Thread.sleep(10)
        }
    }

    @Test fun manualSyncAndOverlappingWorkerWakeTheOwnerWithoutReplacingWorkOrBackingOff() {
        val manager = manager()
        app.queue().enqueue(note(), null)
        stall = true
        fun work() = manager.chain().single()
        schedule(manual = true)
        manager.runWorker(work())
        awaitState { received.count == 0L }
        val owner = work()
        assertEquals(WorkInfo.State.RUNNING, owner.state)
        app.queue().enqueue(note(), null)
        schedule(manual = false)
        assertTrue(store.pendingRescan.get())
        schedule(manual = true)
        assertTrue(store.pendingRescan.get())
        assertEquals(Result.success(), execute())
        assertEquals(1, paths.size)
        assertEquals(owner, work())
        release.countDown()
        awaitState { work().state.isFinished }
        assertEquals(WorkInfo.State.SUCCEEDED, work().state)
        assertEquals(listOf(1, 1), bodies.map { it.size })
        assertEquals(2, store.metrics.snapshot().ackedCount)
        assertFalse(store.pendingRescan.get())
    }

    @Test fun onStoppedCancelsOnlyThisWorkersBlockedCallAndReleasesTheQueue() {
        app.queue().enqueue(note(), null)
        stall = true
        val worker = worker()
        val run = executor.submit<Result> { worker.doWork() }
        assertTrue(received.await(5, TimeUnit.SECONDS))
        val otherReceived = CountDownLatch(1)
        LoopbackHttpServer { request ->
            otherReceived.countDown()
            release.await(10, TimeUnit.SECONDS)
            request.respond(200, byteArrayOf(1))
        }.use { other ->
            val call = SyncHttpClient.newCall("GET", "http://127.0.0.1:${other.port}/independent", collectorSending = true)
            val independent = executor.submit<Int> { call.execute().use { it.code } }
            assertTrue(otherReceived.await(5, TimeUnit.SECONDS))
            worker.stop(WorkInfo.STOP_REASON_CANCELLED_BY_APP)
            assertEquals(Result.success(), run.get(2, TimeUnit.SECONDS))
            assertFalse(call.isCanceled())
            assertEquals(1, store.metrics.snapshot().pendingCount)
            assertFalse(store.requestRescan())
            release.countDown()
            assertEquals(200, independent.get(5, TimeUnit.SECONDS))
        }
        assertEquals(Result.success(), execute())
        assertEquals(1, store.metrics.snapshot().ackedCount)
    }

    @Test fun productiveBatchLimitQueuesImmediateManualContinuationWithNoRetryAttempt() {
        val config = Configuration.Builder().setWorkerFactory(object : WorkerFactory() {
            override fun createWorker(appContext: Context, workerClassName: String, workerParameters: WorkerParameters): ListenableWorker? {
                // Give the first real WorkRequest one POST. Its successor uses the default worker.
                if (workerClassName != UploadWorker::class.java.name || "resume" in workerParameters.tags) return null
                return object : Worker(appContext, workerParameters) {
                    override fun doWork() = UploadRun(appContext, inputData, runAttemptCount, maxBatches = 1) { isStopped }.execute()
                }
            }
        }).build()
        val manager = manager(config)
        settings.save(settings.read().copy(syncBatchSize = 2))
        val ids = List(5) { app.queue().enqueue(note(), null) }
        schedule(manual = true)
        val first = manager.chain().single()
        manager.runWorker(first)
        awaitState { manager.chain().any { it.id == first.id && it.state.isFinished } }
        assertEquals(WorkInfo.State.SUCCEEDED, manager.chain().single { it.id == first.id }.state)
        assertEquals(2, bodies.first().size)
        val next = manager.chain().single { it.id != first.id }
        assertTrue(next.tags.containsAll(listOf("resume", "manual")))
        assertEquals(0L, next.initialDelayMillis)
        if (next.state == WorkInfo.State.ENQUEUED) manager.runWorker(next)
        awaitState { manager.chain().all { it.state.isFinished } }
        assertTrue(manager.chain().all { it.state == WorkInfo.State.SUCCEEDED && it.runAttemptCount == 1 })
        assertEquals(listOf(2, 2, 1), bodies.map { it.size })
        assertEquals(ids, bodies.flatten().map { it.getString("id") })
    }

    @Test fun manualRequestPromotesTheSameTimerAndKeepsOnePeriodicSafetyCheck() {
        val manager = manager()
        settings.save(settings.read().copy(syncMode = "batch", syncIntervalMinutes = 60))
        app.queue().enqueue(note(), null)
        schedule(manual = false)
        val timer = manager.chain().single()
        assertTrue(timer.initialDelayMillis > 0)
        val safety = manager.chain(SyncSchedule.SAFETY_WORK).single()
        assertTrue(UploadSafetyWorker::class.java.name in safety.tags)
        assertTrue(UploadWorker::class.java.name !in safety.tags)
        SyncSchedule.invalidate()
        schedule(manual = true)
        val promoted = manager.chain().single()
        assertEquals(timer.id, promoted.id)
        assertEquals(0L, promoted.initialDelayMillis)
        assertTrue("manual" in promoted.tags)
        assertEquals(safety.id, manager.chain(SyncSchedule.SAFETY_WORK).single().id)
        for (old in listOf("mote-upload-timer", "mote-upload-media", "mote-upload-recovery"))
            assertTrue(manager.chain(old).isEmpty())
    }

    @Test fun newTextLiftsTheMediaConstraintOnTheSameChain() {
        val manager = manager()
        val config = settings.read().copy(syncMode = "realtime", networkPolicy = SyncNetworkPolicy.TEXT_ANY_MEDIA_WIFI)
        settings.save(config)
        app.queue().enqueue(note().put("source","screen").put("imageMime","image/jpeg"), ByteArray(40_000))
        executor.submit { SyncSchedule.resume(app, config, explicit = false, mediaOnly = true) }.get(5, TimeUnit.SECONDS)
        val waiting = manager.chain().single()
        assertEquals(NetworkType.UNMETERED, waiting.constraints.requiredNetworkType)
        app.queue().enqueue(note(), null)
        schedule(manual = false)
        val promoted = manager.chain().single()
        assertEquals(waiting.id, promoted.id)
        assertEquals(NetworkType.NOT_REQUIRED, promoted.constraints.requiredNetworkType)
        assertEquals(0, promoted.runAttemptCount)
    }

    @Test fun walTrafficAndChannelReceiptsCountOnceAndSurviveReopening() {
        val captures = app.queue()
        val at = Instant.now().toString()
        val pkg = "fixture.article"
        fun event(source: String, collection: String) = JSONObject().put("id", UUID.randomUUID().toString())
            .put("deviceId", settings.deviceId).put("platform", "android").put("capturedAt", at)
            .put("source", source).put("appId", pkg).put("appName", "Fixture").put("durationMs", 0)
            .put("privacy", JSONObject().put("excluded", false).put("collection", collection))
        captures.enqueue(event("screen","content").put("imageMime","image/jpeg"), ByteArray(48_000))
        captures.enqueue(event("activity","activity"), null)
        val bounds = AxBounds(0, 0, 400, 800)
        val root = AxNode(pkg, "android.widget.FrameLayout", bounds = bounds, children = listOf(
            AxNode(pkg, "android.widget.TextView", text = "Generated article", bounds = AxBounds(0,20,120,50))))
        val page = SemanticTreeBuilder.buildPage(root, pkg, "1", "Main", at, bounds, emptyList(), emptyList())!!
        captures.enqueue(event("ui_page","content").put("ocrText",UiPageRules.text(page))
            .put("metadata", JSONObject().put("version", 1).put("observedAt",at)
                .put("collector", JSONObject().put("method","accessibility")).put("uiPage",page)), null)
        assertEquals(Result.success(), execute())
        store.close()
        assertEquals(Result.success(), execute())
        assertEquals(listOf("/api/sync/batch"), paths)
        val operations = Operations.snapshot(app)
        for (channel in listOf("SCREEN", "ACTIVITY", "PAGE")) {
            assertEquals(1, operations.getJSONObject("counts").getInt(channel + "_ACK"))
            assertEquals(1, operations.getJSONObject("counts").getInt(channel + "_QUEUED"))
        }
        val wireBytes = bodies.single().sumOf { it.toString().toByteArray().size.toLong() }
        assertEquals(wireBytes, operations.getLong("confirmedUploadBytes"))
        val totals = JSONObject(Diagnostics(app).export()).getJSONObject("totals")
        assertEquals(1, totals.getInt("httpRequests"))
        assertEquals(1, totals.getInt("httpMsCount"))
        assertEquals(sizes.single(), totals.getInt("uploadBytes"))
        assertEquals(1, totals.getInt("uploadSessions"))
    }

    @Test fun legacyPackedFlagIsDiscardedAndDisabledDiagnosticsStayEmpty() {
        val config = settings.read().copy(diagnosticsEnabled = false)
        settings.save(config)
        val prefs = app.getSharedPreferences("mote", Context.MODE_PRIVATE)
        prefs.edit().putBoolean("packedUpload", false).commit()
        assertEquals(config, settings.read())
        assertFalse(prefs.contains("packedUpload"))
        app.queue().enqueue(note(), null)
        assertEquals(Result.success(), execute())
        val totals = JSONObject(Diagnostics(app).export()).getJSONObject("totals")
        for (key in listOf("httpRequests", "httpMsCount", "uploadBytes", "uploadSessions"))
            assertEquals(0, totals.getLong(key))
        assertEquals(1, Operations.snapshot(app).getJSONObject("counts").getInt("NOTE_ACK"))
    }

    @Test fun oneDispatchPassesTheOldFiftyItemBoundaryAndDoesNotInsertPullsOrHeartbeats() {
        repeat(501) { app.queue().enqueue(note(),null) }
        assertEquals(Result.success(),execute(manual=false))
        assertEquals(Result.success(),execute(cancelled=true))
        assertTrue(paths.isEmpty())
        assertEquals(Result.success(),execute())
        assertEquals(List(17) { "/api/sync/batch" },paths)
        val stats = Operations.snapshot(app)
        assertEquals(501,stats.getJSONObject("counts").getInt("NOTE_QUEUED"))
        assertEquals(501,stats.getJSONObject("counts").getInt("NOTE_ACK"))
        assertTrue(stats.getLong("confirmedUploadBytes") > 0)
        Operations.reset(app)
        assertEquals(0,Operations.snapshot(app).getJSONObject("counts").getInt("NOTE_ACK"))
        assertEquals(501,store.metrics.snapshot().ackedCount)
        assertEquals(0,store.metrics.snapshot().pendingCount)
        assertTrue(settings.read().hasSyncConnection())
        assertEquals(listOf(21) + List(16) { 30 },UploadHistoryModel.read(app).map { it.received }.sorted())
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
