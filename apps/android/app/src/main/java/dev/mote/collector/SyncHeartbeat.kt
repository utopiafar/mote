package dev.mote.collector

import android.content.Context
import org.json.JSONObject

private class RecordedHeartbeatFailure : IllegalStateException()

internal object SyncHeartbeat {
    @Synchronized fun send(context: Context, settings: Settings, config: CollectorConfig, queue: CaptureStore): Boolean {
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
                .apply { settings.lastAcknowledgedAt()?.let { put("lastUploadAt", it) }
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
