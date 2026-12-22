package dev.mote.collector

import android.content.Context
import androidx.work.*
import java.util.concurrent.TimeUnit

class RetentionWorker(context: Context, parameters: WorkerParameters) : Worker(context, parameters) {
    override fun doWork(): Result = try {
        ConnectionGuard.sync {
            val days = UploadHistoryRetention.read(applicationContext)
            UploadHistoryRetention.prune(applicationContext, days)
            SyncQueueStore.get(applicationContext).pruneAcked(System.currentTimeMillis() - days * 86_400_000L,
                SyncBlobStore(applicationContext), obsoleteOnly = true)
            applicationContext.recordDraftStore().prune { applicationContext.queue().capture(it) != null }
            true
        }?.let { if (it) Result.success() else Result.retry() } ?: Result.retry()
    } catch (_: Exception) {
        SupportEvents.record(applicationContext, EventStage.QUEUE, EventCode.STORAGE)
        Result.retry()
    }
    companion object {
        fun schedule(context: Context) {
            WorkManager.getInstance(context).enqueueUniquePeriodicWork("mote-local-retention", ExistingPeriodicWorkPolicy.KEEP,
                PeriodicWorkRequestBuilder<RetentionWorker>(1, TimeUnit.HOURS).build())
        }
    }
}
