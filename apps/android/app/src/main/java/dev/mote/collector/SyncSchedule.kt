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
    fun pending(context: Context): PendingSync {
        val snapshot = SyncQueueStore.get(context).metrics.snapshot()
        val changes = context.localSources().sources().count { it.enabled && it.contextDirty }
        val pending = PendingSync(snapshot.pendingCount, if (changes > 0) 0L else snapshot.oldestAt, changes)
        val settings = Settings(context); val origin = settings.read().server.trimEnd('/')
        val contexts = context.captureContexts().pending(origin, settings.deviceId, includeUnbound = settings.dataOrigin() == origin)
        return pending.copy(pendingUpdates = pending.pendingUpdates + contexts.size,
            oldestAt = listOfNotNull(pending.oldestAt, contexts.minOfOrNull { it.updatedAt }).minOrNull())
    }
    // Scheduling identity binds current ingress, connection and dispatch policy.
    fun stamp(config: CollectorConfig) = SourceRules.hash(listOf("sync-batch", config.server, config.connectionToken(), config.syncPaused, config.syncMode, config.syncIntervalMinutes, config.syncBatchSize, config.networkPolicy.wire, config.syncChargingOnly, config.syncBatteryNotLow).joinToString("\u0000"))
    fun delay(context: Context, config: CollectorConfig, explicit: Boolean = false): Long? {
        if (!config.hasSyncConnection() || config.syncPaused) return null
        if (explicit) return 0L
        val pending = pending(context)
        return config.syncPolicy().delayMillis(System.currentTimeMillis(), pending.count, pending.oldestAt, Settings(context).lastSyncDispatch(), explicit, pending.pendingUpdates)
    }
    fun constraints(config: CollectorConfig, explicit: Boolean = false, media: Boolean = false) = Constraints.Builder()
        .setRequiredNetworkType(config.networkPolicy.requiredNetworkType(config.server, explicit, media))
        .setRequiresCharging(config.syncChargingOnly).setRequiresBatteryNotLow(config.syncBatteryNotLow).build()
    fun waitingReason(context: Context, config: CollectorConfig, media: Boolean = false, network: SyncNetwork = network(context, config)): String? {
        if (config.syncPaused || context.getSharedPreferences("mote", Context.MODE_PRIVATE).getBoolean("syncPaused", false))
            return MoteI18n.text("已暂停全部发送 · 本机继续保存")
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
    /** Recheck user restrictions before each HTTP attempt, including endpoint fallback and blob requests. */
    internal fun requireConditions(context: Context, config: CollectorConfig, media: Boolean = false) {
        waitingReason(context, config, media)?.let { throw SyncConditionsUnavailable(it) }
    }

    fun schedule(context: Context, config: CollectorConfig, explicit: Boolean = false) {
        val requestedStamp = stamp(config)
        if (Looper.myLooper() == Looper.getMainLooper()) {
            val app = context.applicationContext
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
    internal const val WORK = "mote-upload"
    internal const val SAFETY_WORK = "mote-upload-safety"
    private val workNames = listOf(WORK, SAFETY_WORK)
    internal const val MEDIA_WAIT = "wait-for-unmetered"
    internal const val MANUAL = "manual"
    internal const val RESUME = "resume"
    private var registeredStamp: String? = null

    private fun configure(context: Context, config: CollectorConfig, current: String) {
        if (registeredStamp == current) return
        val manager = WorkManager.getInstance(context)
        // Remove independent workers persisted by earlier versions, including the old periodic drain.
        if (registeredStamp == null) {
            listOf("mote-upload-media", "mote-upload-timer", "mote-upload-recovery").forEach(manager::cancelUniqueWork)
        }
        HeartbeatWorker.configure(context, config)
        when {
            config.syncPaused || !config.hasSyncConnection() -> workNames.forEach(manager::cancelUniqueWork)
            config.syncMode == "manual" -> manager.cancelUniqueWork(SAFETY_WORK)
            else -> {
                // The periodic worker only asks the coordinator to check current policy and pending rows.
                val safety = PeriodicWorkRequestBuilder<UploadSafetyWorker>(15, TimeUnit.MINUTES)
                    .setInitialDelay(15, TimeUnit.MINUTES).build()
                manager.enqueueUniquePeriodicWork(SAFETY_WORK, ExistingPeriodicWorkPolicy.KEEP, safety)
            }
        }
        registeredStamp = current
    }

    internal fun safetyCheck(context: Context) {
        val config = Settings(context).read()
        scheduleNow(context, stamp(config), explicit = false, safety = true)
    }

    @Synchronized internal fun resume(context: Context, config: CollectorConfig, explicit: Boolean,
                                      mediaOnly: Boolean = false, delayMs: Long = 0) {
        if (stamp(Settings(context).read()) != stamp(config) || !config.hasSyncConnection() || config.syncPaused) return
        enqueue(context, config, explicit, delayMs, resume = true, mediaOnly = mediaOnly)
    }

    /** One named chain. Update a waiting timer/constraint in place. Only the narrow handoff
     * after the final SELECT (or a productive time slice) needs a successor behind RUNNING. */
    private fun enqueue(context: Context, config: CollectorConfig, explicit: Boolean, wait: Long,
                        resume: Boolean = false, mediaOnly: Boolean = false) {
        check(Looper.myLooper() != Looper.getMainLooper())
        val manager = WorkManager.getInstance(context)
        val active = manager.getWorkInfosForUniqueWork(WORK).get().filterNot { it.state.isFinished }
        val waiting = active.firstOrNull { it.state == WorkInfo.State.ENQUEUED || it.state == WorkInfo.State.BLOCKED }
        val current = stamp(config)
        val tags = waiting?.tags.orEmpty()
        val same = current in tags
        val manual = explicit || (same && MANUAL in tags)
        if (same && waiting != null) {
            val promote = !mediaOnly && (MEDIA_WAIT in tags || explicit && MANUAL !in tags ||
                resume && RESUME !in tags || wait == 0L && waiting.initialDelayMillis > 0 ||
                explicit && waiting.runAttemptCount > 0)
            if (!promote) return
        }
        val request = OneTimeWorkRequestBuilder<UploadWorker>()
            .setConstraints(if (mediaOnly) Constraints.Builder().setRequiredNetworkType(NetworkType.UNMETERED)
                .setRequiresCharging(config.syncChargingOnly).setRequiresBatteryNotLow(config.syncBatteryNotLow).build()
                else constraints(config, manual))
            .setInputData(workDataOf(MANUAL to manual, "syncStamp" to current, RESUME to resume, MEDIA_WAIT to mediaOnly))
            .setInitialDelay(wait, TimeUnit.MILLISECONDS)
            .setBackoffCriteria(BackoffPolicy.LINEAR, 30, TimeUnit.SECONDS)
            .addTag(current)
            .apply {
                if (manual) addTag(MANUAL)
                if (mediaOnly) addTag(MEDIA_WAIT)
                if (resume) addTag(RESUME)
            }
        if (waiting != null) {
            // updateWork cannot interrupt a running worker. If it raced the start or finish,
            // preserve the wake-up with a successor instead of cancelling the owner.
            val updated = manager.updateWork(request.setId(waiting.id).build()).get()
            if (updated == WorkManager.UpdateResult.APPLIED_IMMEDIATELY) return
        }
        val policy = if (active.isEmpty()) ExistingWorkPolicy.KEEP else ExistingWorkPolicy.APPEND_OR_REPLACE
        manager.enqueueUniqueWork(WORK, policy, request.build()).result.get()
    }

    @Synchronized private fun scheduleNow(context: Context, requestedStamp: String, explicit: Boolean,
                                           afterScan: Boolean = false, safety: Boolean = false) {
        val settings = Settings(context)
        val config = settings.read()
        if (stamp(config) != requestedStamp || (explicit && (config.syncPaused || !config.hasSyncConnection()))) {
            if (explicit && !afterScan) { reportChanged(context); throw SettingsChangedFailure() }
            if (explicit && afterScan && !config.syncPaused && config.hasSyncConnection()) reportChanged(context)
            return
        }
        configure(context, config, requestedStamp)
        if (config.syncPaused) {
            settings.syncStatus("paused", MoteI18n.text("已暂停全部发送 · 本机继续保存"))
            return
        }
        if (!config.hasSyncConnection()) {
            settings.syncStatus("unconfigured", MoteI18n.text("仅保存在本机 · 连接节点后可同步"))
            return
        }
        val queue = SyncQueueStore.get(context)
        if (queue.requestRescan()) {
            if (explicit) settings.syncRequestRejected(false)
            return
        }
        if (config.syncMode == "manual" && !explicit) {
            if (settings.syncState() !in setOf("uploading", "error", "waiting"))
                settings.syncStatus("manual", MoteI18n.text("手动同步 · 记录持续保存在本机"))
            return
        }
        val wait = delay(context, config, explicit)
            ?: if (safety && queue.metrics.snapshot().quarantinedCount > 0) 0L else return
        if (wait > 0 && settings.syncState() != "uploading")
            settings.syncStatus("waiting", MoteI18n.text("等待约定同步时间 · 系统省电可能推迟后台运行"))
        enqueue(context, config, explicit, wait)
        if (explicit) settings.syncRequestRejected(false)
    }
}

class UploadSafetyWorker(context: Context, params: WorkerParameters) : Worker(context, params) {
    override fun doWork(): Result {
        try {
            ConnectionGuard.sync { SyncSchedule.safetyCheck(applicationContext) }
        } catch (error: Exception) {
            SyncSchedule.handleDispatchFailure(applicationContext, error)
        }
        return Result.success()
    }
}
