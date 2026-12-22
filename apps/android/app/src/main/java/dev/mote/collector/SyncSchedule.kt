package dev.mote.collector

import android.content.Context
import android.os.Looper
import androidx.work.*
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/** One scheduling gate for screenshots, notes, source revisions and device heartbeats. */
object SyncSchedule {
    private data class Request(val context: Context, val intent: ScheduleIntent)
    private val executor = Executors.newSingleThreadExecutor()
    private val dispatcher = CoalescingDispatcher<Request>(executor,
        merge = { old, next -> next.copy(intent = old.intent.merge(next.intent)) }, action = ::dispatch)
    private fun dispatch(request: Request) {
            val app = request.context
            runCatching {
                val ran = ConnectionGuard.sync {
                    scheduleNow(app, request.intent.stamp, request.intent.explicit)
                }
                if (ran == null && request.intent.explicit) reportBusy(app)
            }.onFailure { error -> handleDispatchFailure(app, error) }
    }
    internal fun handleDispatchFailure(context: Context, error: Throwable) {
        // The rejection was recorded before SettingsChangedFailure was thrown.
        // Repeating it here can resurrect an older notice after a later request succeeds.
        if (error is SettingsChangedFailure) return
        SupportEvents.record(context, EventStage.UPLOAD, EventCode.SCHEDULER)
        Settings(context).syncStatus("error", MoteI18n.text("同步调度暂不可用，记录保留在本机，稍后重试"))
    }
    internal fun reportChanged(context: Context) {
        Settings(context).syncRequestRejected(true)
    }
    internal fun reportBusy(context: Context) {
        Settings(context).syncStatus("waiting", MoteI18n.text("正在应用设置，完成后重试本次扫描或立即同步"))
    }
    internal fun inventory(context: Context) = TransportInventory(
        context.queue().pendingSync(), context.localSources().pendingSync(), context.fileArchives().pendingSync(),
    )
    fun pending(context: Context): PendingSync {
        val pending = inventory(context).pending
        val settings = Settings(context); val origin = settings.read().server.trimEnd('/')
        val contexts = context.captureContexts().pending(origin, settings.deviceId, includeUnbound = settings.dataOrigin() == origin)
        return pending.copy(pendingUpdates = pending.pendingUpdates + contexts.size,
            oldestAt = listOfNotNull(pending.oldestAt, contexts.minOfOrNull { it.updatedAt }).minOrNull())
    }
    // Scheduling identity binds current ingress, connection and dispatch policy.
    fun stamp(config: CollectorConfig) = SourceRules.hash(listOf(IngressV2Protocol.VERSION, config.server, config.connectionToken(), config.syncPaused, config.syncMode, config.syncIntervalMinutes, config.syncBatchSize, config.networkPolicy.wire, config.syncChargingOnly, config.syncBatteryNotLow).joinToString("\u0000"))
    fun delay(context: Context, config: CollectorConfig, explicit: Boolean = false): Long? {
        if (!config.hasSyncConnection() || config.syncPaused) return null
        val pending = pending(context)
        return config.syncPolicy().delayMillis(System.currentTimeMillis(), pending.count, pending.oldestAt, Settings(context).lastSyncDispatch(), explicit, pending.pendingUpdates)
    }
    fun constraints(config: CollectorConfig, explicit: Boolean = false, media: Boolean = false) = Constraints.Builder()
        .setRequiredNetworkType(config.networkPolicy.requiredNetworkType(config.server, explicit, media))
        .setRequiresCharging(config.syncChargingOnly).setRequiresBatteryNotLow(config.syncBatteryNotLow).build()
    fun waitingReason(context: Context, config: CollectorConfig, media: Boolean = false, network: SyncNetwork = network(context, config)): String? {
        if (config.syncPaused || Settings(context).read().syncPaused) return MoteI18n.text("已暂停全部发送 · 本机继续保存")
        val battery = if (config.syncChargingOnly || config.syncBatteryNotLow)
            context.registerReceiver(null, android.content.IntentFilter(android.content.Intent.ACTION_BATTERY_CHANGED)) else null
        val status = battery?.getIntExtra(android.os.BatteryManager.EXTRA_STATUS, -1)
        val charging = status == android.os.BatteryManager.BATTERY_STATUS_CHARGING || status == android.os.BatteryManager.BATTERY_STATUS_FULL
        val low = battery?.getBooleanExtra(android.os.BatteryManager.EXTRA_BATTERY_LOW, false)
        return SyncConditions(config.syncChargingOnly, config.syncBatteryNotLow, config.networkPolicy)
            .waitingReason(charging, low, network, media)
    }
    internal fun network(context: Context, config: CollectorConfig): SyncNetwork {
        val active = SyncNetworkPolicy.currentNetwork(context)
        // A local development server is reachable over adb reverse even with no default network.
        return if (active == SyncNetwork.NONE && config.networkPolicy.isLiteralLoopback(config.server)) SyncNetwork.CELLULAR else active
    }
    /** Recheck user restrictions before each HTTP attempt, including fallback and file-part requests. */
    internal fun requireConditions(context: Context, config: CollectorConfig, media: Boolean = false) {
        waitingReason(context, config, media)?.let { throw SyncConditionsUnavailable(it) }
    }

    fun schedule(context: Context, config: CollectorConfig, explicit: Boolean = false) {
        val requestedStamp = stamp(config)
        if (Looper.myLooper() == Looper.getMainLooper()) {
            val app = context.applicationContext
            // Pending counts can scan a large queue or wait for storage recovery.
            // Service ticks and UI actions must never perform that work on the main looper.
            val request = Request(app, ScheduleIntent(requestedStamp, explicit))
            if (explicit) executor.execute { dispatch(request) } else dispatcher.submit(request)
            return
        }
        scheduleNow(context, requestedStamp, explicit)
    }
    /** A completed scan must stay complete if sending is paused before its derived upload. */
    internal fun scheduleAfterSourceScan(context: Context, config: CollectorConfig, explicit: Boolean) {
        check(Looper.myLooper() != Looper.getMainLooper())
        scheduleNow(context, stamp(config), explicit, afterScan = true)
    }
    fun invalidate() { synchronized(this) { registeredStamp = null }; HeartbeatWorker.invalidate() }
    // A media-only backlog must never put the normal text work chain into backoff.
    internal const val MEDIA_WORK = "mote-upload-media"
    internal fun waitForMedia(context: Context, config: CollectorConfig, explicit: Boolean) {
        val request = OneTimeWorkRequestBuilder<UploadWorker>()
            .setConstraints(constraints(config, media = true))
            .setInputData(workDataOf("manual" to explicit, "syncStamp" to stamp(config), "mediaWake" to true))
            .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30, TimeUnit.SECONDS).build()
        WorkManager.getInstance(context).enqueueUniqueWork(MEDIA_WORK, ExistingWorkPolicy.REPLACE, request)
    }
    internal fun continueUpload(context: Context, config: CollectorConfig, explicit: Boolean) {
        val request = OneTimeWorkRequestBuilder<UploadWorker>().setConstraints(constraints(config, explicit))
            .setInputData(workDataOf("manual" to explicit, "syncStamp" to stamp(config), "continuation" to true))
            .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30, TimeUnit.SECONDS).build()
        enqueueImmediate(context, request, replace = false)
    }
    /** Keep one successor when an upload is already finishing. KEEP alone loses
     * a new record between the worker's final empty check and its terminal state. */
    @Synchronized private fun enqueueImmediate(context: Context, request: OneTimeWorkRequest, replace: Boolean) {
        check(Looper.myLooper() != Looper.getMainLooper())
        val manager = WorkManager.getInstance(context)
        val policy = if (replace) ExistingWorkPolicy.REPLACE else {
            val active = manager.getWorkInfosForUniqueWork("mote-upload").get().filter { !it.state.isFinished }
            // An enqueued retry retains its backoff; an existing successor will
            // read the current queue. Repeated producers must not grow the chain.
            if (active.any { it.state == WorkInfo.State.ENQUEUED || it.state == WorkInfo.State.BLOCKED }) return
            if (active.any { it.state == WorkInfo.State.RUNNING }) ExistingWorkPolicy.APPEND_OR_REPLACE else ExistingWorkPolicy.KEEP
        }
        // Publish before releasing this lock so concurrent producers observe the
        // successor. This helper only runs on background/worker threads.
        manager.enqueueUniqueWork("mote-upload", policy, request).result.get()
    }
    private var registeredStamp: String? = null
    @Synchronized private fun scheduleNow(context: Context, requestedStamp: String, explicit: Boolean, afterScan: Boolean = false) {
        val settings = Settings(context); val config = settings.read()
        if (stamp(config) != requestedStamp || (explicit && (config.syncPaused || !config.hasSyncConnection()))) {
            if (explicit && !afterScan) { reportChanged(context); throw SettingsChangedFailure() }
            if (explicit && afterScan && !config.syncPaused && config.hasSyncConnection()) reportChanged(context)
            return
        }
        val manager = WorkManager.getInstance(context)
        if (config.syncPaused) {
            HeartbeatWorker.configure(context, config)
            listOf("mote-upload", MEDIA_WORK, "mote-upload-timer", "mote-upload-recovery", "mote-source-upload").forEach(manager::cancelUniqueWork)
            registeredStamp = stamp(config)
            settings.syncStatus("paused", MoteI18n.text("已暂停全部发送 · 本机继续保存"))
            return
        }
        if (!config.hasSyncConnection()) {
            HeartbeatWorker.configure(context, config)
            if (registeredStamp != stamp(config)) {
                listOf("mote-upload", MEDIA_WORK, "mote-upload-timer", "mote-upload-recovery", "mote-source-upload").forEach(manager::cancelUniqueWork)
                registeredStamp = stamp(config)
            }
            settings.syncStatus("unconfigured", MoteI18n.text("仅保存在本机 · 连接节点后可同步"))
            return
        }
        HeartbeatWorker.configure(context, config)
        if (config.syncMode == "manual") {
            if (registeredStamp != stamp(config)) {
                manager.cancelUniqueWork("mote-upload-timer"); manager.cancelUniqueWork("mote-upload-recovery")
                registeredStamp = stamp(config)
            }
            if (!explicit) { if (settings.syncState() !in setOf("uploading", "error", "waiting")) settings.syncStatus("manual", MoteI18n.text("手动同步 · 记录持续保存在本机")); return }
        } else if (registeredStamp != stamp(config)) {
            val periodic = PeriodicWorkRequestBuilder<UploadWorker>(15, TimeUnit.MINUTES).setConstraints(constraints(config))
                .setInputData(workDataOf("syncStamp" to stamp(config)))
                .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30, TimeUnit.SECONDS).build()
            manager.enqueueUniquePeriodicWork("mote-upload-recovery", ExistingPeriodicWorkPolicy.UPDATE, periodic)
            registeredStamp = stamp(config)
        }
        val wait = delay(context, config, explicit) ?: return
        val request = OneTimeWorkRequestBuilder<UploadWorker>().setConstraints(constraints(config, explicit))
            .setInputData(workDataOf("manual" to explicit, "syncStamp" to stamp(config)))
            .setInitialDelay(wait, TimeUnit.MILLISECONDS).setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30, TimeUnit.SECONDS).build()
        if (wait == 0L) {
            manager.cancelUniqueWork("mote-upload-timer")
            enqueueImmediate(context, request, replace = explicit)
            if (explicit) settings.syncRequestRejected(false)
        } else {
            if (settings.syncState() != "uploading") settings.syncStatus("waiting", MoteI18n.text("等待约定同步时间 · 系统省电可能推迟后台运行"))
            manager.enqueueUniqueWork("mote-upload-timer", ExistingWorkPolicy.KEEP, request)
        }
    }
}
