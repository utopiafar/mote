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
                if ((source.kind == "local-files" || source.kind == MediaAlbumSources.KIND) && source.retention == "snapshot" && !source.centralProcessingConsent) { store.status(source.id, "consent", lease = lease); continue }
                if (!SourceWork.runnable(applicationContext, source)) { store.status(source.id, "permission", lease = lease); SourceWork.cancel(applicationContext, source.id); Operations.record(applicationContext, OperationKind.SOURCE_FAILED, OperationReason.CONFIGURATION); continue }
                val last = adapter.lastScan(applicationContext, source)
                if (!inputData.getBoolean("manual", false) && last.isNotEmpty() && Instant.parse(last).plusSeconds(source.intervalMinutes * 60L).isAfter(Instant.now())) continue
                try {
                    when (val emission = SourceAdapters.default.scan(applicationContext, source, cancellation)) {
                        is SourceEmission.Archived -> {
                            store.status(source.id, if (emission.complete) "scanned" else "partial", lease = lease)
                            if (emission.complete && !source.syncContinuously && !source.tree) {
                                FileSources(applicationContext, cancellation).prepare(source)
                                val files = applicationContext.fileArchives()
                                if (files.pendingCount(source.id) == 0) files.captured(source, lease)
                            }
                            if (!emission.complete) SourceWork.continueScan(applicationContext, source.id, inputData.getBoolean("syncExplicit", false))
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

class SourceUploadWorker(context: Context, params: WorkerParameters) : Worker(context, params) {
    override fun doWork(): Result = ConnectionGuard.sync { work() } ?: Result.retry()
    private fun work(): Result {
        val store = applicationContext.localSources(); val settings = Settings(applicationContext)
        var failed = false; var blocked = false; var more = false; var readyMore = false
        var mediaWait: String? = null
        val manualOnly = settings.read().syncMode == "manual" && inputData.getBoolean("manual", false)
        fun failure(): Result {
            settings.syncStatus("error", MoteI18n.text("部分来源尚未同步，记录保留在本机；{0}", if (manualOnly) MoteI18n.text("再次点击立即同步") else MoteI18n.text("稍后自动重试")))
            return if (manualOnly) Result.failure() else Result.retry()
        }
        return try {
            val config = settings.read(); val explicit = inputData.getBoolean("manual", false)
            val connectionLease = ConnectionLease(applicationContext, config)
            if (!config.hasSyncConnection() || config.syncPaused || (config.syncMode == "manual" && !explicit)) return Result.success()
            if (inputData.getString("syncStamp") != SyncSchedule.stamp(config)) return Result.success()
            config.validate(); config.validateConnection(); val target = SourceRules.target(config.server, config.token)
            if (UploadHistoryRecovery.unavailable && !UploadHistoryRecovery.restore(applicationContext, applicationContext.queue(), settings)) return Result.retry()
            SyncSchedule.waitingReason(applicationContext, config)?.let { settings.syncStatus("waiting", it); return Result.retry() }
            settings.syncStatus("uploading", MoteI18n.text("正在同步来源记录"))
            val itemHistory = dev.mote.collector.plugins.DurableTransportPlugin.get(applicationContext)
                .uploadSession(config, lane = "source").also { it.restore() }
            val rotation = applicationContext.getSharedPreferences("source-upload-turns", Context.MODE_PRIVATE)
            val after = if (rotation.getString("target", null) == target) rotation.getString("after", null) else null
            val dispatch = UploadSlice(maxBytes = 8L * 1024 * 1024, maxRequests = 128)
            for (selectedSource in rotateUploadSources(store.sources().filter { it.enabled }, after) { it.id }) {
                var source = selectedSource
                var sourceLease = store.lease(source)
                if (dispatch.exhausted) { more = true; readyMore = true; break }
                val slice = UploadSlice(); var submitted = 0
                rotation.edit().putString("target", target).putString("after", source.id).apply()
                if (isStopped) return Result.retry()
                SyncSchedule.waitingReason(applicationContext, config)?.let { settings.syncStatus("waiting", it); return Result.retry() }
                if ((source.kind == "local-files" || source.kind == MediaAlbumSources.KIND) && source.retention == "snapshot" && !source.centralProcessingConsent) { store.status(source.id, "consent"); blocked = true; continue }
                if (!SourceWork.runnable(applicationContext, source)) { store.status(source.id, "permission"); SourceWork.cancel(applicationContext, source.id); Operations.record(applicationContext, OperationKind.SOURCE_FAILED, OperationReason.CONFIGURATION); continue }
                fun stillSelected(): Boolean = !isStopped && connectionLease.current() && sourceLease?.let(store::current) == true && SourceWork.runnable(applicationContext, source)
                fun http() = CollectorHttp(applicationContext) { check(stillSelected()); connectionLease.requireCurrent() }
                try {
                    if (!stillSelected()) return Result.retry()
                    store.selectTarget(source.id, target)
                    if (!store.state(source.id).optBoolean("registered")) {
                        val registrationBody = source.registration(settings.deviceId)
                        slice.record(registrationBody.toString().toByteArray(Charsets.UTF_8).size.toLong())
                        SyncSchedule.requireConditions(applicationContext, config)
                        val (code, registration) = http().post("${config.server}/api/sources", registrationBody, config.connectionToken())
                        if (code !in 200..299 || registration?.optString("id") != source.id) { Operations.record(applicationContext, OperationKind.SOURCE_FAILED, Operations.httpReason(code), httpStatus = code); store.status(source.id, "http"); failed = true; continue }
                        if (!registration.optBoolean("enabled", true)) { store.status(source.id, "paused"); continue }
                        if (!stillSelected()) return Result.retry()
                        val patch = org.json.JSONObject().put("name", source.name).put("initialSync", source.initialSync).put("retention", source.retention)
                        slice.record(patch.toString().toByteArray(Charsets.UTF_8).size.toLong())
                        SyncSchedule.requireConditions(applicationContext, config)
                        val (patchCode, updated) = http().request("PATCH", "${config.server}/api/sources/${source.id}", patch, config.connectionToken())
                        if (patchCode !in 200..299 || updated?.optString("id") != source.id) { Operations.record(applicationContext, OperationKind.SOURCE_FAILED, Operations.httpReason(patchCode), httpStatus = patchCode); store.status(source.id, "http"); failed = true; continue }
                        store.registered(source.id, target)
                    }
                    val confirmed = TransferRequestGuard.within({ check(stillSelected()); connectionLease.requireCurrent() }) { SourceContextSync.sync(applicationContext, store, source, config, target, slice, ::stillSelected) }
                    if (confirmed == null) {
                        if (store.state(source.id).optString("status") == "context-conflict") blocked = true else failed = true
                        continue
                    }
                    source = confirmed
                    sourceLease = store.lease(source)
                    if (SourceAdapters.default.forKind(source.kind).queueKind == SourceQueueKind.FILE_ARCHIVE) {
                        val wait = SyncSchedule.waitingReason(applicationContext, config, media = true)
                        if (wait != null) {
                            if (applicationContext.fileArchives().pendingCount(source.id) > 0 ||
                                (explicit && source.retention == "snapshot" && source.syncContinuously)) mediaWait = wait
                            continue
                        }
                        if (explicit && source.retention == "snapshot" && source.syncContinuously) {
                            SyncSchedule.requireConditions(applicationContext, config)
                            val (recoveryCode, recovery) = http().get("${config.server}/api/file-sync/v1/recovery?sourceId=${android.net.Uri.encode(source.id)}", config.connectionToken())
                            slice.record(0)
                            if (recoveryCode == 200 && recovery?.optJSONArray("items") != null) {
                                if (!stillSelected()) return Result.retry()
                                applicationContext.fileArchives().requestSnapshotRecovery(source, recovery.getJSONArray("items"))
                            }
                        }
                        val stabilityMs = if (source.kind == MediaAlbumSources.KIND) MediaAlbumSources.STABILITY_MS else 60000L
                        var finished = false
                        while (submitted < 20 && !slice.exhausted) {
                            finished = FileUpload.sync(applicationContext, source, config, slice, ::stillSelected, itemHistory); submitted++
                            if (finished || !applicationContext.fileArchives().transportReady(source.id, stabilityMs = stabilityMs)) break
                        }
                        if (!finished) { more = true; if (applicationContext.fileArchives().transportReady(source.id, stabilityMs = stabilityMs)) readyMore = true }
                        val scanComplete = applicationContext.fileArchives().state(source.id).optBoolean("scanComplete")
                        store.status(source.id, if (!scanComplete) "partial" else if (finished) "synced" else "scanned")
                        continue
                    }
                    while (submitted < 20 && !slice.exhausted) {
                        if (isStopped || !stillSelected()) return Result.retry()
                        SyncSchedule.waitingReason(applicationContext, config)?.let { settings.syncStatus("waiting", it); return Result.retry() }
                        val body = store.next(source.id, target) ?: break
                        if (!slice.admit(body.toString().toByteArray(Charsets.UTF_8).size)) break
                        SyncSchedule.requireConditions(applicationContext, config)
                        val identity = itemHistory.identity("source-item", source.id, body)
                        val (code, ack) = itemHistory.send(identity, "item", body.toString().toByteArray(Charsets.UTF_8).size.toLong(), { code, ack -> if (code in 200..299 && SourceRules.validAck(source.id, body, ack)) "received" else "unknown" }) {
                            http().request("PUT", "${config.server}/api/sources/${source.id}/items", body, config.connectionToken())
                        }
                        if (code == 409 || code == 410) {
                            Operations.record(applicationContext, OperationKind.SOURCE_FAILED, OperationReason.HTTP, httpStatus = code)
                            val paused = code == 409 && runCatching {
                                SyncSchedule.requireConditions(applicationContext, config)
                                val (lookupCode, listing) = http().get("${config.server}/api/sources", config.connectionToken())
                                lookupCode == 200 && IngressV2Protocol.sourcePaused(source.id, listing)
                            }.getOrElse { if (it is SyncConditionsUnavailable) throw it else false }
                            store.status(source.id, if (paused) "paused" else "ack")
                            if (!paused) blocked = true
                            break
                        }
                        if (code !in 200..299 || !SourceRules.validAck(source.id, body, ack)) {
                            store.status(source.id, "ack"); Operations.record(applicationContext, OperationKind.SOURCE_FAILED, Operations.httpReason(code), httpStatus = code); SupportEvents.record(applicationContext, EventStage.SOURCE, EventJournal.httpFailure(code), httpStatus = code); failed = true; break
                        }
                        check(stillSelected())
                        itemHistory.received(identity, ack!!.getString("id")); submitted++
                        Operations.record(applicationContext, OperationKind.SOURCE_ACK, httpStatus = code)
                        SupportEvents.record(applicationContext, EventStage.SOURCE, EventCode.OK, httpStatus = code, sourceId = source.id)
                    }
                    if (store.next(source.id, target) == null) store.status(source.id, "synced")
                    else if (submitted >= 20 || slice.exhausted) { more = true; readyMore = true }
                } catch (_: SecurityException) { store.status(source.id, "permission"); SourceWork.cancel(applicationContext, source.id); blocked = true
                } catch (error: SyncConditionsUnavailable) {
                    throw error
                } catch (error: FileIngressRejection) {
                    Operations.record(applicationContext, OperationKind.SOURCE_FAILED, OperationReason.HTTP, httpStatus = error.httpStatus)
                    val paused = error.httpStatus == 409 && runCatching {
                        SyncSchedule.requireConditions(applicationContext, config)
                        val (lookupCode, listing) = http().get("${config.server}/api/sources", config.connectionToken())
                        lookupCode == 200 && IngressV2Protocol.sourcePaused(source.id, listing)
                    }.getOrElse { if (it is SyncConditionsUnavailable) throw it else false }
                    store.status(source.id, if (paused) "paused" else "ack")
                    if (!paused) blocked = true
                } catch (e: UploadHistoryUnavailable) { UploadHistoryRecovery.report(applicationContext); failed = true
                } catch (e: Exception) {
                    if (source.binaryFiles() && !SourceWork.runnable(applicationContext, source)) {
                        store.status(source.id, "permission"); SourceWork.cancel(applicationContext, source.id); blocked = true
                    } else { store.status(source.id, "offline"); Operations.record(applicationContext, OperationKind.SOURCE_FAILED, OperationReason.NETWORK); SupportEvents.record(applicationContext, EventStage.SOURCE, EventCode.NETWORK, errorName = EventJournal.errorName(e), sourceId = source.id); failed = true }
                }
                finally { dispatch.record(slice.bytes, slice.requests) }
            }
            if (mediaWait != null) SyncSchedule.waitForMedia(applicationContext, config, explicit)
            if (blocked) {
                settings.syncStatus("error", MoteI18n.text("部分来源尚未同步，记录保留在本机；{0}", MoteI18n.text("再次点击立即同步")))
                Result.failure()
            } else if (failed) failure()
            else if (more) { SourceWork.enqueueUpload(applicationContext, settings.read(), inputData.getBoolean("manual", false), continuation = true, delaySeconds = if (readyMore) 0 else 60); Result.success() }
            else if (mediaWait != null) {
                settings.syncStatus("waiting", mediaWait)
                Result.success()
            } else {
                SyncHealth.finish(applicationContext)
                // Explicit source sync has its own final report because manual mode sends no later automatic heartbeat.
                SyncHeartbeat.send(applicationContext, settings, config, applicationContext.queue())
                Result.success()
            }
        } catch (error: SyncConditionsUnavailable) {
            settings.syncStatus("waiting", error.waitingReason)
            Result.retry()
        } catch (e: UploadHistoryUnavailable) { UploadHistoryRecovery.report(applicationContext); Result.retry()
        } catch (e: Exception) { SupportEvents.record(applicationContext, EventStage.SOURCE, EventCode.CONFIG_INVALID, errorName = EventJournal.errorName(e)); failure() }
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
        listOf(SourceWorkNames.SCAN, SourceWorkNames.PERIODIC, SourceWorkNames.UPLOAD).forEach { manager.cancelUniqueWork(it) }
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
    internal fun enqueueUpload(context: Context, config: CollectorConfig, explicit: Boolean, continuation: Boolean = false, delaySeconds: Long = 0) {
        if (context.localSources().sources().none { it.enabled }) return
        val request = OneTimeWorkRequestBuilder<SourceUploadWorker>().setInitialDelay(delaySeconds, TimeUnit.SECONDS).setConstraints(SyncSchedule.constraints(config, explicit))
            .setInputData(workDataOf("manual" to explicit, "syncStamp" to SyncSchedule.stamp(config)))
            .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30, TimeUnit.SECONDS).build()
        WorkManager.getInstance(context).enqueueUniqueWork(SourceWorkNames.UPLOAD, if (continuation) ExistingWorkPolicy.APPEND_OR_REPLACE else if (explicit) ExistingWorkPolicy.REPLACE else ExistingWorkPolicy.KEEP, request)
    }
}
