package dev.mote.collector

import android.content.Context
import androidx.work.Worker
import androidx.work.ListenableWorker.Result
import androidx.work.WorkerParameters
import org.json.JSONObject
import java.util.concurrent.Executors

class UploadWorker(context: Context, params: WorkerParameters) : Worker(context, params) {
    private val calls = SyncHttpClient.CallScope()

    override fun doWork(): Result = calls.within {
        UploadRun(applicationContext, inputData, runAttemptCount) { isStopped || calls.stopped }.execute()
    }

    override fun onStopped() {
        calls.cancel()
        super.onStopped()
    }

    companion object {
        fun heartbeat(context: Context, config: CollectorConfig) = HeartbeatWorker.stateChanged(context, config)
        fun schedule(context: Context, config: CollectorConfig, manual: Boolean = false) = SyncSchedule.schedule(context,config,manual)
    }
}

internal class UploadRun(
    private val app: Context, private val inputData: androidx.work.Data, private val runAttemptCount: Int,
    private val maxBatches: Int = 1000,
    private val stopped: () -> Boolean,
) {
    private val isStopped get() = stopped()
    fun execute(): Result = try {
        if (isStopped) Result.success() else ConnectionGuard.sync { work(Settings(app)) } ?: Result.retry()
    } catch (e: Exception) {
        if (isStopped) Result.success() else {
            SupportEvents.failure(app, EventStage.UPLOAD, e)
            Settings(app).syncStatus("waiting", MoteI18n.text("等待网络或服务恢复"))
            Result.retry()
        }
    }

    private fun work(settings: Settings): Result {
        val config = settings.read()
        val explicit = inputData.getBoolean(SyncSchedule.MANUAL, false)
        if (config.syncPaused || !config.hasSyncConnection() || config.syncMode == "manual" && !explicit) return Result.success()
        if (inputData.getString("syncStamp")?.let { it != SyncSchedule.stamp(config) } == true) {
            SyncSchedule.schedule(app, config)
            return Result.success()
        }
        config.validate()
        config.validateConnection()
        val queue = SyncQueueStore.get(app)
        if (queue.requestRescan()) return Result.success()
        if (runAttemptCount == 0 && !inputData.getBoolean(SyncSchedule.RESUME, false)) {
            val wait = SyncSchedule.delay(app, config, explicit)
            if (wait == null && queue.metrics.snapshot().quarantinedCount == 0) return Result.success()
            if (wait != null && wait > 0) {
                SyncSchedule.schedule(app, config)
                return Result.success()
            }
            settings.syncDispatched(System.currentTimeMillis())
        }
        SyncSchedule.waitingReason(app, config)?.let {
            settings.syncStatus("waiting", it)
            return Result.retry()
        }
        val lease = ConnectionLease(app, config)
        lease.requireCurrent()
        val token = config.connectionToken()
        val sources = SourceRegistration(app, config)
        var latest: SyncCursors? = null
        val engine = SyncDrainEngine(queue, SyncBlobStore(app), { SyncSchedule.network(app,config) }) { latest = it }
        engine.unavailableSources = sources::prepare
        settings.syncStatus("uploading", MoteI18n.text("正在同步本机记录"))
        val outcome = TransferRequestGuard.within({
            if (isStopped || ConnectionGuard.reconfiguring()) throw java.io.InterruptedIOException()
            lease.requireTransfer()
            sources.requireCurrent()
        }) {
            engine.drain(config.server, token, config.networkPolicy, isCancelled = { isStopped },
                maxBatches = maxBatches, maxItems = config.syncBatchSize)
        }
        if (isStopped) return Result.success()
        latest?.let { refresh.submit(Refresh(app, config, it)) }
        return when (outcome) {
            DrainOutcome.Cancelled, DrainOutcome.Coalesced -> Result.success()
            DrainOutcome.MorePending -> {
                SyncSchedule.resume(app, config, explicit)
                Result.success()
            }
            DrainOutcome.AuthRequired -> {
                settings.rejectCredential(config.server.trimEnd('/') + "/api/sync/batch", token)
                settings.syncStatus("unconfigured", MoteI18n.text("访问凭据已失效，重新连接"))
                Result.success()
            }
            DrainOutcome.RetryLater -> {
                settings.syncStatus("waiting", MoteI18n.text("等待网络或服务恢复"))
                Result.retry()
            }
            DrainOutcome.Drained -> {
                lease.requireCurrent()
                if (!sources.syncDescriptions() || !CaptureContextSync.syncPending(app, config)) {
                    settings.syncStatus("error", MoteI18n.text("采集来源说明有版本冲突，保留或更新说明后重试"))
                    return Result.retry()
                }
                if (queue.metrics.snapshot().pendingMediaCount > 0 &&
                    !config.networkPolicy.canUploadMediaOrFile(SyncSchedule.network(app, config))) {
                    settings.syncStatus("waiting", MoteI18n.text("媒体和文件等待 Wi-Fi"))
                    // WorkManager may classify a cellular network as unmetered. Avoid a hot loop.
                    val delay = if (inputData.getBoolean(SyncSchedule.MEDIA_WAIT, false)) 15 * 60_000L else 0L
                    SyncSchedule.resume(app, config, explicit, mediaOnly = true, delayMs = delay)
                } else SyncHealth.finish(app)
                Result.success()
            }
        }
    }

    companion object {
        private data class Refresh(val app: Context, val config: CollectorConfig, val cursors: SyncCursors)
        private val refresh = CoalescingDispatcher<Refresh>(Executors.newSingleThreadExecutor(), { _, next -> next }) { request ->
            val (app, config, cursors) = request
            runCatching {
                if (!ConnectionLease(app,config).current()) return@runCatching
                if (cursors.perception > 0) PerceptionSync.pull(app, Settings(app), config, app.queue())
                if (cursors.notifications > 0) dev.mote.collector.plugins.SystemEntriesPlugin.onHeartbeat()
            }
        }
    }
}

/** File envelopes lack a registration field. Register file roots once per target
 * and definition, while indexed items carry their own registration. */
private class SourceRegistration(private val app: Context, private val config: CollectorConfig) {
    private val settings = Settings(app)
    private val store = app.localSources()
    private val known = app.getSharedPreferences("sync-roots", Context.MODE_PRIVATE)
    private val checked = mutableSetOf<String>()
    private val generation = SourceRuntime.generation.get()
    private val device = settings.deviceId
    private val target = SourceRules.target(config.server, config.token)
    fun requireCurrent() {
        if (generation != SourceRuntime.generation.get()) throw java.io.InterruptedIOException()
    }
    fun prepare(batch: List<SyncQueueItem>): Set<String> {
        val blocked = mutableSetOf<String>()
        requireCurrent()
        batch.filter { it.kind != "capture" }.forEach {
            val sourceId = JSONObject(it.payloadJson).getString("sourceId")
            if (checked.add(sourceId)) try {
                if (sourceId == "notes-$device") {
                    register(JSONObject().put("id",sourceId).put("name",MoteI18n.text("图片与语音附件"))
                        .put("kind","upload").put("platform","android").put("deviceId",device).put("retention","archive"))
                } else {
                    val source = store.sources().singleOrNull { it.id == sourceId && it.enabled }
                    if (source == null || !SourceWork.runnable(app,source)) {
                        blocked.add(sourceId)
                        if (source != null) store.status(source.id, "permission")
                        return@forEach
                    }
                    if (source.binaryFiles()) register(source.registration(device))
                }
            } catch (failure: SyncHttpFailure) {
                if (credentialRejected(failure.status, failure.code)) throw failure
                // A denied or disabled root cannot stall the other sources in this run.
                blocked.add(sourceId)
            }
        }
        return blocked
    }
    private fun register(body: JSONObject) {
        val id = body.getString("id")
        val fingerprint = SourceRules.hash(target + body.toString())
        if (known.getString(id,null) == fingerprint) return
        val client = CollectorHttp(app)
        val url = config.server.trimEnd('/') + "/api/sources"
        val (code, result) = client.post(url,body,config.connectionToken())
        if (code !in 200..299 || result?.optString("id") != id || !result.optBoolean("enabled",true))
            throw SyncHttpFailure(code,centralResponseFailureCode(result))
        val patch = JSONObject()
        for (key in listOf("name","retention","initialSync")) if (body.has(key) && result?.opt(key) != body.opt(key)) patch.put(key,body.get(key))
        if (patch.length() > 0) {
            val (status, updated) = client.request("PATCH","$url/$id",patch,config.connectionToken())
            if (status !in 200..299 || updated?.optString("id") != id)
                throw SyncHttpFailure(status,centralResponseFailureCode(updated))
        }
        known.edit().putString(id,fingerprint).apply()
    }
    fun syncDescriptions(): Boolean {
        var complete = true
        for (source in store.sources().filter { it.enabled && it.contextDirty }) {
            register(source.registration(device))
            val confirmed = SourceContextSync.sync(app,store,source,config,target) { store.lease(source) != null }
            if (confirmed == null) complete = false
        }
        return complete
    }
}
