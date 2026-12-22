package dev.mote.collector

import android.content.Context
import androidx.work.*
import org.json.JSONObject
import java.util.concurrent.TimeUnit
import java.util.concurrent.locks.ReentrantLock

object HttpJson {
    fun cancelActive() = SyncHttpClient.cancelActive()
    internal fun cancelSending() = SyncHttpClient.cancelSending()
    @Volatile var onRequest: (() -> Unit)? = null
    @Volatile var onUnauthorized: ((String, String) -> Unit)? = null
    @Volatile var onComplete: ((Long) -> Unit)? = null
    internal fun rejectUnauthorized(status: Int, url: String, token: String?, error: String?) {
        if (!token.isNullOrBlank() && credentialRejected(status, error.orEmpty()))
            runCatching { onUnauthorized?.invoke(url, token) }
    }
    fun post(url: String, body: JSONObject, token: String? = null): Pair<Int, JSONObject?> = request("POST", url, body, token)
    fun postBytes(url: String, body: ByteArray, token: String? = null, contentType: String): Pair<Int, JSONObject?> =
        requestBytes("POST", url, body, token, contentType)
    fun get(url: String, token: String? = null, headers: Map<String, String> = emptyMap()): Pair<Int, JSONObject?> = request("GET", url, null, token, headers = headers)
    fun request(method: String, url: String, body: JSONObject?, token: String? = null, maxResponseBytes: Int = 256 * 1024, headers: Map<String, String> = emptyMap()): Pair<Int, JSONObject?> =
        requestBytes(method, url, body?.toString()?.toByteArray(Charsets.UTF_8), token, "application/json", maxResponseBytes, headers)
    fun requestBytes(method: String, url: String, body: ByteArray?, token: String? = null, contentType: String = "application/json", maxResponseBytes: Int = 256 * 1024, headers: Map<String, String> = emptyMap(), sendingContext: Context? = null, media: Boolean = false): Pair<Int, JSONObject?> {
        val request = { performRequest(method, url, body, token, contentType, maxResponseBytes, headers, sendingContext, media) }
        return if (sendingContext != null) UploadBudget.background(request) else request()
    }
    private fun performRequest(method: String, url: String, body: ByteArray?, token: String?, contentType: String, maxResponseBytes: Int, headers: Map<String, String>, sendingContext: Context?, media: Boolean): Pair<Int, JSONObject?> {
        val started = System.nanoTime()
        runCatching { onRequest?.invoke() }
        TransferRequestGuard.check()
        val meter = url.substringAfter("/api/", "").substringBefore('/') in setOf("captures", "capture-browser", "file-sync", "sources")
        val requestHeaders = buildMap {
            put("Accept-Language", MoteI18n.language())
            putAll(headers)
            if (IngressV2Protocol.uploadWrite(method, url)) put(IngressV2Protocol.HEADER, IngressV2Protocol.VERSION)
            token?.let { put("Authorization", "Bearer $it") }
        }
        try {
            val call = SyncHttpClient.newCall(method, url, requestHeaders, body, contentType, meterUpload = meter,
                collectorSending = sendingContext != null, maxResponseBytes = maxResponseBytes)
            return TransferRequestGuard.within({
                sendingContext?.let { SyncSchedule.requireConditions(it, Settings(it).read(), media) }
                if (ConnectionGuard.reconfiguring() && !ConnectionGuard.ownsConfiguration()) throw java.io.InterruptedIOException("Configuration changed")
            }) {
                call.execute().use { response ->
                    val bytes = response.body?.let { SyncHttpClient.readAllBounded(it.byteStream(), maxResponseBytes) }
                    val value = bytes?.let { runCatching { JSONObject(String(it, Charsets.UTF_8)) }.getOrNull() }
                    TransferRequestGuard.check()
                    response.code to value
                }
            }
        } finally { runCatching { onComplete?.invoke(TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - started)) } }
    }
}

private class RecordedHeartbeatFailure : IllegalStateException()

class UploadWorker(context: Context, params: WorkerParameters) : Worker(context, params) {
    override fun doWork(): Result {
        if (isStopped) return Result.success()
        // Immediate, timer and periodic workers share one capture outbox. Acquire
        // its gate before the connection read lock, so a waiting upload cannot
        // delay reconfiguration. Contention retains WorkManager's retry/backoff
        // without occupying its executor for the active worker's network wait.
        val acquired = try { captureUploadGate.tryLock(250, TimeUnit.MILLISECONDS) }
        catch (_: InterruptedException) { Thread.currentThread().interrupt(); return if (isStopped) Result.success() else Result.retry() }
        if (!acquired) return if (isStopped) Result.success() else Result.retry()
        return try {
            if (isStopped) Result.success()
            else ConnectionGuard.sync { if (isStopped) Result.success() else work() } ?: Result.retry()
        } finally { captureUploadGate.unlock() }
    }
    private fun work(): Result {
        val settings = Settings(applicationContext)
        var stage = EventStage.CONFIG
        var pendingRecordId: String? = null
        val manualOnly = settings.read().syncMode == "manual" && inputData.getBoolean("manual", false)
        fun failed(message: String, retryable: Boolean = true): Result {
            settings.syncStatus("error", MoteI18n.text("{0}；记录保留在本机，{1}", message, if (manualOnly || !retryable) MoteI18n.text("处理后点击立即同步") else MoteI18n.text("稍后自动重试")))
            return if (manualOnly || !retryable) Result.failure() else Result.retry()
        }
        return try {
            val config = settings.read()
            val connectionLease = ConnectionLease(applicationContext, config)
            val explicit = inputData.getBoolean("manual", false)
            if (UploadHistoryRecovery.unavailable && !UploadHistoryRecovery.restore(applicationContext, applicationContext.queue(), settings))
                return if (config.syncMode == "manual") Result.failure() else Result.retry()
            if (config.syncPaused) { settings.syncStatus("paused", MoteI18n.text("已暂停全部发送 · 本机继续保存")); return Result.success() }
            if (!config.hasSyncConnection()) { settings.syncStatus("unconfigured", MoteI18n.text("仅保存在本机 · 尚未配置完整连接")); return Result.success() }
            if (config.syncMode == "manual" && !explicit) { settings.syncStatus("manual", MoteI18n.text("手动同步 · 记录持续保存在本机")); return Result.success() }
            val requestedStamp = inputData.getString("syncStamp")
            if (requestedStamp != null && requestedStamp != SyncSchedule.stamp(config)) { SyncSchedule.schedule(applicationContext, config); return Result.success() }
            config.validate(); config.validateConnection()
            val mediaWake = inputData.getBoolean("mediaWake", false)
            val newDispatch = runAttemptCount == 0 && !mediaWake && !inputData.getBoolean("continuation", false)
            if (newDispatch && (SyncSchedule.delay(applicationContext, config, explicit) ?: Long.MAX_VALUE) > 0) {
                SyncSchedule.schedule(applicationContext, config); return Result.success()
            }
            if (newDispatch) settings.syncDispatched(System.currentTimeMillis())
            SyncSchedule.waitingReason(applicationContext, config, media = mediaWake)?.let {
                settings.syncStatus("waiting", it); return Result.retry()
            }
            stage = EventStage.QUEUE
            val transportPlugin = dev.mote.collector.plugins.DurableTransportPlugin.get(applicationContext)
            val queue = transportPlugin.openQueue()
            val contexts = applicationContext.captureContexts().pending(config.server.trimEnd('/'), settings.deviceId, includeUnbound = settings.dataOrigin() == config.server.trimEnd('/'))
            if (contexts.isNotEmpty()) {
                SyncHeartbeat.send(applicationContext, settings, config, queue)
                runCatching { CapturePolicySync.syncIfDue(applicationContext, config) }
                if (!CaptureContextSync.syncPending(applicationContext, config)) return failed(MoteI18n.text("采集来源说明有版本冲突，保留或更新说明后重试"), retryable = false)
            }
            // Each actual worker execution has its own batch identity, including a WorkManager retry.
            val batchId = java.util.UUID.randomUUID().toString()
            val itemHistory = transportPlugin.uploadSession(config, batchId, "capture").also { it.restore() }
            val transport = transportPlugin.captureTransport(queue, config, batchId)
            settings.syncStatus("uploading", MoteI18n.text("正在同步本机记录"))
            if (!inputData.getBoolean("continuation", false)) dev.mote.collector.plugins.SourceProviderPlugin.owner(applicationContext).enqueueUpload(config, explicit)
            Diagnostics(applicationContext).add("uploadSessions")
            // Both configured and actual turns are capped, including legacy preferences.
            var remaining = config.syncBatchSize.coerceIn(1, 50)
            val slice = UploadSlice()
            val turns = applicationContext.getSharedPreferences("capture-upload-turns", Context.MODE_PRIVATE)
            val stamp = SyncSchedule.stamp(config)
            val continuing = inputData.getBoolean("continuation", false) && turns.getString("stamp", null) == stamp
            val preferSince = if (continuing) turns.getLong("since", System.currentTimeMillis()) else System.currentTimeMillis()
            var liveBytes = if (continuing) turns.getLong("liveBytes", 0) else 0L
            fun retainTurn() { turns.edit().putString("stamp", stamp).putLong("since", preferSince).putLong("liveBytes", liveBytes).apply() }
            while (remaining > 0 && !slice.exhausted) {
                if (isStopped || ConnectionGuard.reconfiguring()) return Result.retry()
                SyncSchedule.waitingReason(applicationContext, config)?.let {
                    settings.syncStatus("waiting", it); return Result.retry()
                }
                stage = EventStage.QUEUE
                val preferNew = liveBytes < 16L * 1024 * 1024
                val textOnly = !config.networkPolicy.canUploadMediaOrFile(SyncSchedule.network(applicationContext, config))
                val events = queue.peekUploadBatch(remaining, config.packedUpload, config.jsonlWindowMinutes,
                    if (preferNew) preferSince else null, if (textOnly) applicationContext.recordDraftStore().recordsWithAttachments() else null)
                if (events.isEmpty()) {
                    if (textOnly && queue.pendingSync().hasWork) {
                        settings.syncStatus("waiting", MoteI18n.text("媒体和文件等待 Wi-Fi"))
                        if (mediaWake) return Result.retry()
                        SyncSchedule.waitForMedia(applicationContext, config, explicit)
                        return Result.success()
                    }
                    finishStatus()
                    runCatching { PerceptionSync.pull(applicationContext, settings, config, queue) }
                    runCatching { SyncHeartbeat.send(applicationContext, settings, config, queue) }
                    return Result.success()
                }
                stage = EventStage.UPLOAD
                val prepared = mutableListOf<JSONObject>()
                var attachmentRetry = false
                var skippedAttachments = 0
                for (event in events) {
                    pendingRecordId = event.getString("id")
                    try {
                        val payload = CaptureMetadata.event(RecordAttachmentSync.prepare(applicationContext, config, event, itemHistory))
                        if (payload.toString().toByteArray(Charsets.UTF_8).size + 1L > CaptureBundle.MAX_BYTES) {
                            queue.uploadConflict(pendingRecordId!!)
                            Operations.record(applicationContext, OperationKind.UPLOAD_RETRY, Operations.httpReason(413), httpStatus = 413, recordId = pendingRecordId)
                            skippedAttachments++
                            continue
                        }
                        prepared.add(payload)
                        if (!config.packedUpload) break
                    } catch (error: SyncConditionsUnavailable) { throw error
                    } catch (error: java.io.InterruptedIOException) { throw error
                    } catch (error: UploadHistoryUnavailable) { throw error
                    } catch (error: Exception) {
                        skippedAttachments++
                        Operations.record(applicationContext, OperationKind.UPLOAD_RETRY, Operations.failure(error, stage), recordId = pendingRecordId)
                        if (error is CentralFailure && credentialRejected(error.status, error.code)) return failed(error.message ?: MoteI18n.text("访问凭据已失效，重新连接"), false)
                        if (error is java.io.FileNotFoundException || error is IllegalArgumentException || error is org.json.JSONException || error is CentralFailure && error.status in setOf(400, 403, 409, 410, 413, 426)) queue.uploadConflict(pendingRecordId!!)
                        else attachmentRetry = true
                    }
                }
                if (prepared.isEmpty()) {
                    remaining -= skippedAttachments
                    if (attachmentRetry) return failed(MoteI18n.text("部分记录未确认"))
                    continue
                }
                var sent: List<JSONObject> = prepared
                pendingRecordId = sent.first().getString("id")
                var wireBytes = 0L
                val individual = !config.packedUpload
                fun hasMedia(batch: List<JSONObject>) = batch.any { it.has("imageBase64") || it.optJSONObject("metadata")?.has("attachments") == true }
                val outcome: dev.mote.collector.plugins.CaptureSendOutcome
                try {
                    outcome = if (individual) {
                        wireBytes = sent.first().toString().toByteArray(Charsets.UTF_8).size.toLong()
                        SyncSchedule.requireConditions(applicationContext, config)
                        transport.send(sent, events, individual = true, bytes = wireBytes) {
                            CollectorHttp(applicationContext).post("${config.server}/api/captures", sent.first(), config.connectionToken(), media = hasMedia(sent))
                        }
                    } else {
                        var last: dev.mote.collector.plugins.CaptureSendOutcome? = null
                        val fitted = CaptureBundle.fit(sent)
                        val result = UploadNegotiation.sendShrinking(fitted.first) { batch ->
                            val bundle = if (batch === fitted.first) fitted.second else CaptureBundle.encode(batch)
                            wireBytes += bundle.size
                            SyncSchedule.requireConditions(applicationContext, config)
                            transport.send(batch, events, individual = false, bytes = bundle.size.toLong()) {
                                CollectorHttp(applicationContext).postBytes("${config.server}/api/captures/bundle", bundle, config.connectionToken(), CaptureBundle.CONTENT_TYPE, media = hasMedia(batch))
                            }.also { last = it }.response
                        }
                        sent = result.first
                        requireNotNull(last)
                    }
                } catch (error: CapturePayloadTooLarge) {
                    queue.uploadConflict(error.recordId)
                    Operations.record(applicationContext, OperationKind.UPLOAD_RETRY, Operations.httpReason(413), httpStatus = 413, recordId = error.recordId)
                    remaining--
                    continue
                } catch (error: IllegalArgumentException) {
                    if (individual) return failed(MoteI18n.text("上传确认 ID 不匹配"))
                    throw error
                }
                val response = outcome.response
                slice.record(wireBytes)
                liveBytes = if (preferNew) liveBytes + wireBytes else 0L
                retainTurn()
                Diagnostics(applicationContext).add("uploadBytes", wireBytes)
                val receipts = outcome.receipts
                if (response.first == 413 && sent.size == 1) queue.uploadConflict(sent.single().getString("id"))
                if (!individual && response.first != 200) return failed(MoteI18n.text("批量上传未确认（HTTP {0}）", response.first), response.first !in setOf(400, 401, 403, 413))
                var retry = false
                var permanent = false
                for (event in sent) {
                    val id = event.getString("id")
                    val code = receipts[id]
                    when (code) {
                        200, 201 -> {
                            if (individual) SupportEvents.record(applicationContext, EventStage.UPLOAD, EventCode.OK, httpStatus = code)
                            settings.syncStatus("uploading", MoteI18n.text("已收到上传确认"), uploaded = true, acknowledgedOrigin = config.server, ackGeneration = connectionLease.generation)
                        }
                        409 -> queue.uploadConflict(id)
                        410 -> queue.archiveMissing(id)
                        413 -> { queue.uploadConflict(id); retry = true; permanent = true }
                        else -> { retry = true; if (code in setOf(400, 401, 403, 413, 426)) permanent = true }
                    }
                }
                if (!individual && outcome.acknowledged > 0) SupportEvents.record(applicationContext, EventStage.UPLOAD, EventCode.OK, httpStatus = response.first)
                pendingRecordId = null
                remaining -= sent.size + skippedAttachments
                if (attachmentRetry) return failed(MoteI18n.text("部分记录未确认"))
                if (retry) return failed(MoteI18n.text("部分记录未确认"), !permanent)

            }
            retainTurn()
            stage = EventStage.HEARTBEAT
            runCatching { PerceptionSync.pull(applicationContext, settings, config, queue) }
            if (!queue.pendingSync().hasWork) finishStatus()
            runCatching { SyncHeartbeat.send(applicationContext, settings, config, queue) }
            // A successful chunk may continue the same explicit operation; failures never retry in manual mode.
            if (queue.pendingSync().hasWork) SyncSchedule.continueUpload(applicationContext, config, explicit)
            Result.success()
        } catch (error: SyncConditionsUnavailable) {
            settings.syncStatus("waiting", error.waitingReason)
            Result.retry()
        } catch (error: Exception) {
            SupportEvents.failure(applicationContext, stage, error)
            if (error !is RecordedHeartbeatFailure) Operations.record(applicationContext, OperationKind.UPLOAD_RETRY, Operations.failure(error, stage), recordId = pendingRecordId)
            if (error is UploadHistoryUnavailable) {
                UploadHistoryRecovery.report(applicationContext)
                if (manualOnly) Result.failure() else Result.retry()
            } else failed(MoteI18n.text("等待网络或服务恢复"))
        }
    }
    private fun finishStatus() = SyncHealth.finish(applicationContext)
    companion object {
        private val captureUploadGate = ReentrantLock()
        fun heartbeat(context: Context, config: CollectorConfig) = dev.mote.collector.plugins.DurableTransportPlugin.get(context).heartbeat()
        fun schedule(context: Context, config: CollectorConfig, manual: Boolean = false) =
            dev.mote.collector.plugins.DurableTransportPlugin.get(context).scheduleUpload(config, manual)
    }
}

internal object SyncHeartbeat {
    @Synchronized fun send(context: Context, settings: Settings, config: CollectorConfig, queue: DurableQueue): Boolean {
        val prefs = context.getSharedPreferences("sync-heartbeat", Context.MODE_PRIVATE)
        val now = System.currentTimeMillis()
        val state = "${SyncSchedule.stamp(config)}:${settings.enabled}:${settings.state()}"
        val last = prefs.getLong("at", 0)
        if (now >= last && now - last < 15 * 60_000 && prefs.getString("state", null) == state) return true
        if (now >= last && now - last < 60_000 && prefs.getString("stamp", null) == SyncSchedule.stamp(config)) return false
        if (SyncSchedule.waitingReason(context, config) != null) return false
        val runtimeAlive = (config.screenCollectionEnabled && (CaptureAccessibilityService.connected || ProjectionService.running)) || (config.observesSystem() && MediaCollectionService.connected)
        val status = if (!settings.enabled) "paused" else if (!runtimeAlive) "permission_required" else settings.state()
        val inventory = queue.syncInventory()
        val current = settings.read(); val syncStatus = settings.storedSyncStatus(); val pending = SyncSchedule.pending(context)
        if (current != config || !current.hasSyncConnection()) return false
        val syncState = runCatching {
            val translations = if (syncStatus.state in setOf("unconfigured", "paused")) MoteI18n.translations(SyncReadiness.obsoleteMessages) else emptyMap()
            val sourceIssues = SyncHealth.sourceAttentionCount(context)
            SyncReadiness.heartbeatState(current, syncStatus, inventory.getInt("blocked"), pending, sourceIssues) { source, value ->
                source == value || translations[source]?.contains(value) == true
            }
        }.getOrDefault("error")
        val body = JSONObject().put("deviceId", settings.deviceId).put("deviceName", config.deviceName).put("platform", "android")
            .put("status", status).put("queueDepth", queue.depth()).put("lastCaptureAt", settings.lastCapture())
            .put("sync", JSONObject().put("mode", config.syncMode).put("state", syncState)
                .put("intervalMinutes", config.syncIntervalMinutes).put("batchSize", config.syncBatchSize)
                .put("pendingRecords", pending.count.coerceAtMost(1_000_000))
                .put("blockedRecords", inventory.getInt("blocked")).put("awaitingOcrRecords", inventory.getInt("awaitingOcr")).put("retainedRecords", inventory.getInt("retained"))
                .apply { settings.lastUploadAt()?.let { put("lastUploadAt", it) }
                    SyncSchedule.delay(context, config)?.takeIf { it > 0 }?.let { put("nextUploadAt", java.time.Instant.ofEpochMilli(System.currentTimeMillis() + it).toString()) } })
            .apply { if (config.metadataEnabled) put("metadata", CollectorMetadata.snapshot(context, if (!config.screenCollectionEnabled) "media_session" else if (config.effectiveMode() == "projection") "media_projection" else "accessibility")) }
        if (status == "permission_required") body.put("error", if (!runtimeAlive && settings.enabled)
            MoteI18n.text("采集服务未连接，打开手机应用恢复权限") else settings.message())
        else if (status == "error") body.put("error", settings.message())
        SyncSchedule.requireConditions(context, config)
        val beforeSend = settings.read()
        if (beforeSend != config || !beforeSend.hasSyncConnection()) return false
        Diagnostics(context).add("heartbeatRequests")
        val (code, response) = CollectorHttp(context).post("${config.server}/api/devices/heartbeat", body, config.connectionToken())
        if (code !in 200..299 || response?.optBoolean("ok") != true) SupportEvents.record(context, EventStage.HEARTBEAT, EventJournal.httpFailure(code), httpStatus = code)
        if (code !in 200..299 || response?.optBoolean("ok") != true) {
            Operations.record(context, OperationKind.HEARTBEAT_FAILED, Operations.httpReason(code), httpStatus = code)
            throw RecordedHeartbeatFailure()
        }
        prefs.edit().putLong("at", now).putString("state", state).putString("stamp", SyncSchedule.stamp(config)).apply()
        EndpointRouter.refreshAsync(context)
        dev.mote.collector.plugins.SystemEntriesPlugin.onHeartbeat()
        return true
    }
}
