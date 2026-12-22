package dev.mote.collector

import android.content.Context
import android.os.CancellationSignal
import android.os.Looper
import androidx.work.*
import dev.mote.collector.plugins.SourceWorkNames
import java.time.Instant
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

class SourceScanWorker(context: Context, params: WorkerParameters) : Worker(context, params) {
    private val cancellation = CancellationSignal()
    override fun onStopped() { cancellation.cancel(); super.onStopped() }
    override fun doWork(): Result = ConnectionGuard.sync { work() } ?: Result.retry()
    private fun work(): Result {
        val store = applicationContext.localSources(); val settings = Settings(applicationContext)
        return try {
            for (source in store.sources().filter { it.enabled && (inputData.getString("sourceId") == null || it.id == inputData.getString("sourceId")) }) {
                if (isStopped) return Result.retry()
                val lease = store.lease(source) ?: continue
                val adapter = SourceAdapters.default.forKind(source.kind)
                if (source.binaryFiles() && source.retention == "snapshot") {
                    store.status(source.id,"consent",lease=lease)
                    continue
                }
                if (!SourceWork.runnable(applicationContext, source)) { store.status(source.id, "permission", lease = lease); SourceWork.cancel(applicationContext, source.id); Operations.record(applicationContext, OperationKind.SOURCE_FAILED, OperationReason.CONFIGURATION); continue }
                val last = adapter.lastScan(applicationContext, source)
                if (!inputData.getBoolean("manual", false) && last.isNotEmpty() && Instant.parse(last).plusSeconds(source.intervalMinutes * 60L).isAfter(Instant.now())) continue
                try {
                    when (val emission = SourceAdapters.default.scan(applicationContext, source, cancellation)) {
                        is SourceEmission.Archived -> {
                            store.status(source.id, if (emission.complete) "scanned" else "partial", lease = lease)
                            val files = applicationContext.fileArchives()
                            val album = source.kind == MediaAlbumSources.KIND
                            val started = System.nanoTime()
                            while (!isStopped && store.current(lease) && System.nanoTime() - started < 120_000_000_000L) {
                                val saved = if (album) MediaAlbumSources(applicationContext,cancellation).prepare(source)
                                    else FileSources(applicationContext,cancellation).prepare(source)
                                if (saved == null) break
                            }
                            if (emission.complete && !source.syncContinuously && !files.needsPreparation(source.id)) files.captured(source, lease)
                            if (!emission.complete || files.needsPreparation(source.id))
                                SourceWork.continueScan(applicationContext, source.id, inputData.getBoolean("syncExplicit", false),
                                    if (!emission.complete) 1 else if (album) 5 else 60)
                        }
                        is SourceEmission.Indexed -> store.scan(source, emission.scan, lease)
                    }
                    SupportEvents.record(applicationContext, EventStage.SOURCE, EventCode.OK, sourceId = source.id)
                } catch (_: SecurityException) { store.status(source.id, "permission", lease = lease); SourceWork.cancel(applicationContext, source.id); SupportEvents.record(applicationContext, EventStage.SOURCE, EventCode.PERMISSION, sourceId = source.id) }
                catch (_: SafScanIncomplete) { store.status(source.id, "partial", lease = lease); SourceWork.continueScan(applicationContext, source.id, inputData.getBoolean("syncExplicit", false), 30) }
                catch (_: android.os.OperationCanceledException) { return Result.retry() }
                catch (e: Exception) { store.status(source.id, "provider", lease = lease); Operations.record(applicationContext, OperationKind.SOURCE_FAILED, OperationReason.STORAGE); SupportEvents.record(applicationContext, EventStage.SOURCE, EventCode.STORAGE, errorName = EventJournal.errorName(e), sourceId = source.id) }
            }
            SourceWork.upload(applicationContext, inputData.getBoolean("syncExplicit", false))
            Result.success()
        } catch (e: Exception) { SupportEvents.record(applicationContext, EventStage.SOURCE, EventCode.STORAGE, errorName = EventJournal.errorName(e)); Result.retry() }
    }
}

object SourceWork {
    private data class Request(val context: Context, val intent: ScheduleIntent)
    private val dispatcher = CoalescingDispatcher<Request>(Executors.newSingleThreadExecutor(),
        merge = { old, next -> next.copy(intent = old.intent.merge(next.intent)) }, action = { request ->
            val app = request.context
            runCatching {
                val ran = ConnectionGuard.sync {
                    if (SyncSchedule.stamp(Settings(app).read()) == request.intent.stamp)
                        schedule(app, request.intent.manualScan, request.intent.explicit)
                }
                if (ran == null && (request.intent.explicit || request.intent.manualScan)) SyncSchedule.reportBusy(app)
            }.onFailure { SupportEvents.record(app, EventStage.SOURCE, EventCode.SCHEDULER) }
        })
    fun schedule(context: Context, manual: Boolean = false, syncExplicit: Boolean = false) {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            val app = context.applicationContext
            dispatcher.submit(Request(app, ScheduleIntent(SyncSchedule.stamp(Settings(app).read()), syncExplicit, manual)))
            return
        }
        val manager = WorkManager.getInstance(context)
        val sources = context.localSources().sources()
        val runnable = sources.filter { runnable(context, it) }
        sources.filter { it.enabled && it.binaryFiles() && it !in runnable }.forEach { source ->
            context.localSources().status(source.id, "permission"); SafChanges.stop(context, source.id)
        }
        if (runnable.isEmpty()) { cancelAll(context); return }
        // One unique chain per source: revoking a SAF grant cancels exactly that
        // source instead of silencing its siblings.
        for (source in runnable) {
            val request = OneTimeWorkRequestBuilder<SourceScanWorker>()
                .setInputData(workDataOf("manual" to manual, "syncExplicit" to syncExplicit, "sourceId" to source.id))
                .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30, TimeUnit.SECONDS).build()
            // Appends a manual follow-up so a save near the end of an active scan cannot be lost.
            manager.enqueueUniqueWork(SourceWorkNames.scan(source.id), if (manual) ExistingWorkPolicy.APPEND_OR_REPLACE else ExistingWorkPolicy.KEEP, request)
        }
        val periodic = PeriodicWorkRequestBuilder<SourceScanWorker>(15, TimeUnit.MINUTES).setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30, TimeUnit.SECONDS).build()
        manager.enqueueUniquePeriodicWork(SourceWorkNames.PERIODIC, ExistingPeriodicWorkPolicy.UPDATE, periodic)
        MediaAlbumWork.arm(context)
        if (!syncExplicit) upload(context)
    }
    internal fun continueScan(context: Context, id: String, explicit: Boolean, delaySeconds: Long = 1) {
        val request = OneTimeWorkRequestBuilder<SourceScanWorker>().setInitialDelay(delaySeconds, TimeUnit.SECONDS)
            .setInputData(workDataOf("manual" to true, "syncExplicit" to explicit, "sourceId" to id)).build()
        WorkManager.getInstance(context).enqueueUniqueWork(SourceWorkNames.scan(id), ExistingWorkPolicy.APPEND_OR_REPLACE, request)
    }
    /** A revoked SAF grant stops this source and its scheduled chain. Global
     * scan/upload work is cancelled only when no source remains runnable. */
    internal fun cancel(context: Context, sourceId: String) {
        SafChanges.stop(context, sourceId)
        WorkManager.getInstance(context).cancelUniqueWork(SourceWorkNames.scan(sourceId))
        if (context.localSources().sources().none { it.enabled && runnable(context, it) }) cancelAll(context)
    }
    internal fun cancelAll(context: Context) {
        val manager = WorkManager.getInstance(context)
        listOf(SourceWorkNames.SCAN, SourceWorkNames.PERIODIC).forEach { manager.cancelUniqueWork(it) }
        MediaAlbumWork.cancel(context)
        context.localSources().sources().forEach { SafChanges.stop(context, it.id); manager.cancelUniqueWork(SourceWorkNames.scan(it.id)) }
    }
    /** One-time imports that already captured their immutable bytes do not need
     * the provider grant again; every other source must still be readable. */
    internal fun runnable(context: Context, source: LocalSource): Boolean {
        if (!source.enabled) return false
        val captured = source.binaryFiles() && !source.syncContinuously && context.fileArchives().configure(source).optBoolean("importCaptured")
        return SafUploadGate.runnable(source.enabled, captured) { SourceAccess.available(context, source) }
    }
    fun upload(context: Context, explicit: Boolean = false) = SyncSchedule.scheduleAfterSourceScan(context, Settings(context).read(), explicit)
}
