package dev.mote.collector

import android.content.Context
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import androidx.work.*
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.TimeUnit
import java.util.concurrent.locks.ReentrantLock

object HttpJson {
    private val active = java.util.concurrent.ConcurrentHashMap.newKeySet<HttpURLConnection>()
    private val sending = java.util.concurrent.ConcurrentHashMap.newKeySet<HttpURLConnection>()
    fun cancelActive() { active.toList().forEach { runCatching { it.disconnect() } } }
    internal fun track(connection: HttpURLConnection, collectorSending: Boolean = false) { active.add(connection); if (collectorSending) sending.add(connection) }
    internal fun cancelSending() { sending.toList().forEach { runCatching { it.disconnect() } } }
    internal fun untrack(connection: HttpURLConnection) { sending.remove(connection); active.remove(connection) }
    @Volatile var onRequest: (() -> Unit)? = null
    @Volatile var onUnauthorized: ((String, String) -> Unit)? = null
    @Volatile var onComplete: ((Long) -> Unit)? = null
    internal fun rejectUnauthorized(status: Int, url: String, token: String?, error: String?) {
        if (status == 401 && !token.isNullOrBlank() && error.orEmpty() in setOf("", "unauthorized", "connection_revoked"))
            runCatching { onUnauthorized?.invoke(url, token) }
    }
    fun post(url: String, body: JSONObject, token: String? = null): Pair<Int, JSONObject?> = request("POST", url, body, token)
    fun postBytes(url: String, body: ByteArray, token: String? = null, contentType: String): Pair<Int, JSONObject?> =
        requestBytes("POST", url, body, token, contentType)
    fun get(url: String, token: String? = null, headers: Map<String, String> = emptyMap()): Pair<Int, JSONObject?> = request("GET", url, null, token, headers = headers)
    fun request(method: String, url: String, body: JSONObject?, token: String? = null, maxResponseBytes: Int = 256 * 1024, headers: Map<String, String> = emptyMap()): Pair<Int, JSONObject?> =
        requestBytes(method, url, body?.toString()?.toByteArray(Charsets.UTF_8), token, "application/json", maxResponseBytes, headers)
    fun requestBytes(method: String, url: String, body: ByteArray?, token: String? = null, contentType: String = "application/json", maxResponseBytes: Int = 256 * 1024, headers: Map<String, String> = emptyMap(), sendingContext: Context? = null): Pair<Int, JSONObject?> {
        val request = { performRequest(method, url, body, token, contentType, maxResponseBytes, headers, sendingContext) }
        return if (sendingContext != null) UploadBudget.background(request) else request()
    }
    private fun performRequest(method: String, url: String, body: ByteArray?, token: String?, contentType: String, maxResponseBytes: Int, headers: Map<String, String>, sendingContext: Context?): Pair<Int, JSONObject?> {
        val started = android.os.SystemClock.elapsedRealtime()
        runCatching { onRequest?.invoke() }
        TransferRequestGuard.check()
        val connection = URL(url).openConnection() as HttpURLConnection
        track(connection, collectorSending = sendingContext != null)
        try {
            sendingContext?.let { SyncSchedule.requireConditions(it, Settings(it).read()) }
            if (ConnectionGuard.reconfiguring() && !ConnectionGuard.ownsConfiguration()) throw java.io.InterruptedIOException("Configuration changed")
            connection.requestMethod = method
            connection.connectTimeout = 15_000
            connection.readTimeout = 30_000
            connection.instanceFollowRedirects = false // Never leak owner tokens through redirects.
            connection.doOutput = body != null
            if (body != null) connection.setRequestProperty("Content-Type", contentType)
            connection.setRequestProperty("Accept-Language", MoteI18n.language())
            headers.forEach { (name, value) -> connection.setRequestProperty(name, value) }
            if (IngressV2Protocol.uploadWrite(method, url)) connection.setRequestProperty(IngressV2Protocol.HEADER, IngressV2Protocol.VERSION)
            token?.let { connection.setRequestProperty("Authorization", "Bearer $it") }
            if (body != null) {
                TransferRequestGuard.check()
                connection.setFixedLengthStreamingMode(body.size)
                connection.outputStream.use { out ->
                    var offset = 0
                    while (offset < body.size) {
                        TransferRequestGuard.check()
                        val count = minOf(64 * 1024, body.size - offset)
                        out.write(body, offset, count); offset += count
                        if (url.substringAfter("/api/", "").substringBefore('/') in setOf("captures", "capture-browser", "file-sync", "sources")) UploadMeter.add(count.toLong())
                    }
                }
            }
            TransferRequestGuard.check()
            val code = connection.responseCode
            TransferRequestGuard.check()
            val stream = if (code in 200..299) connection.inputStream else connection.errorStream
            val response = stream?.use { input ->
                val output = java.io.ByteArrayOutputStream()
                val buffer = ByteArray(8192)
                while (true) {
                    TransferRequestGuard.check()
                    val count = input.read(buffer)
                    TransferRequestGuard.check()
                    if (count < 0) break
                    require(output.size() + count <= maxResponseBytes) { MoteI18n.text("响应超过大小限制") }
                    output.write(buffer, 0, count)
                }
                output.toString("UTF-8")
            }
            val value = response?.let { runCatching { JSONObject(it) }.getOrNull() }
            TransferRequestGuard.check()
            // External connector authorization failures do not invalidate the node login.
            rejectUnauthorized(code, url, token, value?.optString("error"))
            return code to value
        } finally { untrack(connection); connection.disconnect(); runCatching { onComplete?.invoke(android.os.SystemClock.elapsedRealtime() - started) } }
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
            if (runAttemptCount == 0 && !inputData.getBoolean("continuation", false) && (SyncSchedule.delay(applicationContext, config, explicit) ?: Long.MAX_VALUE) > 0) {
                SyncSchedule.schedule(applicationContext, config); return Result.success()
            }
            if (runAttemptCount == 0 && !inputData.getBoolean("continuation", false)) settings.syncDispatched(System.currentTimeMillis())
            SyncSchedule.waitingReason(applicationContext, config)?.let {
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
                val events = queue.peekUploadBatch(remaining, config.packedUpload, config.jsonlWindowMinutes, if (preferNew) preferSince else null)
                if (events.isEmpty()) {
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
                        if (error is CentralFailure && error.status == 401) return failed(error.message ?: MoteI18n.text("访问凭据已失效，重新连接"), false)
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
                val outcome: dev.mote.collector.plugins.CaptureSendOutcome
                try {
                    outcome = if (individual) {
                        wireBytes = sent.first().toString().toByteArray(Charsets.UTF_8).size.toLong()
                        SyncSchedule.requireConditions(applicationContext, config)
                        transport.send(sent, events, individual = true, bytes = wireBytes) {
                            CollectorHttp(applicationContext).post("${config.server}/api/captures", sent.first(), config.connectionToken())
                        }
                    } else {
                        var last: dev.mote.collector.plugins.CaptureSendOutcome? = null
                        val fitted = CaptureBundle.fit(sent)
                        val result = UploadNegotiation.sendShrinking(fitted.first) { batch ->
                            val bundle = if (batch === fitted.first) fitted.second else CaptureBundle.encode(batch)
                            wireBytes += bundle.size
                            SyncSchedule.requireConditions(applicationContext, config)
                            transport.send(batch, events, individual = false, bytes = bundle.size.toLong()) {
                                CollectorHttp(applicationContext).postBytes("${config.server}/api/captures/bundle", bundle, config.connectionToken(), CaptureBundle.CONTENT_TYPE)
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
            } else failed(MoteI18n.text("同步失败，检查连接"))
        }
    }
    private fun finishStatus() = SyncHealth.finish(applicationContext)
    companion object {
        private val captureUploadGate = ReentrantLock()
        fun heartbeat(context: Context, config: CollectorConfig) = dev.mote.collector.plugins.DurableTransportPlugin.get(context).heartbeat()
        fun schedule(context: Context, config: CollectorConfig, manual: Boolean = false) =
            dev.mote.collector.plugins.DurableTransportPlugin.get(context).scheduleUpload(config, manual)
        fun isWifi(context: Context): Boolean {
            val manager = context.getSystemService(ConnectivityManager::class.java)
            val capabilities = manager.getNetworkCapabilities(manager.activeNetwork) ?: return false
            return capabilities.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) && capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED)
        }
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
        return true
    }
}
