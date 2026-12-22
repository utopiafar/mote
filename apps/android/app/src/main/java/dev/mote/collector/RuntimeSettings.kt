package dev.mote.collector

import android.content.Context
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import androidx.work.WorkManager
import dev.mote.collector.plugins.CapturePlugin
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/** Suspends producers, drains existing work, then applies one configuration without losing capture intent. */
object RuntimeSettings {
    private val executor = Executors.newSingleThreadExecutor()
    private val main = Handler(Looper.getMainLooper())
    private val stopGeneration = java.util.concurrent.atomic.AtomicLong()
    @Volatile var stopping = false; private set
    private val stopCallers = mutableListOf<(kotlin.Result<Unit>) -> Unit>()
    private var configurationObserver: (() -> Unit)? = null
    fun observeConfiguration(observer: (() -> Unit)?) { configurationObserver = observer }
    fun takeProjectionConsentRequest() = CapturePlugin.controllers()?.reconfiguration?.takeConsentRequest() ?: false
    fun observeProjectionConsent(observer: (() -> Unit)?) { CapturePlugin.controllers()?.reconfiguration?.observeConsent(observer) }
    fun cancelProjectionConsentRequest() { CapturePlugin.controllers()?.reconfiguration?.cancelConsent() }
    @Volatile var currentConfiguration: CollectorConfig? = null; private set
    @Volatile private var progressMessage = ""
    @Volatile private var startedAt = 0L
    fun reportProgress(message: String) { progressMessage = message }
    fun progressLabel(): String = MoteI18n.text("{0} · 已用 {1} 秒", progressMessage, (SystemClock.elapsedRealtime() - startedAt) / 1000)
    data class Applied(val projectionConsentRequired: Boolean)
    fun stop(context: Context, finished: (kotlin.Result<Unit>) -> Unit) {
        check(Looper.myLooper() == Looper.getMainLooper())
        // A stop already under way reports to every caller once its work is done.
        if (stopping) { stopCallers += finished; return }
        stopGeneration.incrementAndGet(); stopping = true
        startedAt = SystemClock.elapsedRealtime(); reportProgress(MoteI18n.text("正在停止采集"))
        val app = context.applicationContext
        val ownsHold = ConnectionGuard.beginReconfiguration()
        CaptureAccessibilityService.instance?.stopCapture()
        ProjectionService.instance?.pauseForConfiguration()
        MediaCollectionService.suspendObservation()
        executor.execute {
            val result = runCatching {
                Settings(app).enabled = false
                Operations.record(app, OperationKind.CAPTURE_STOPPED)
                SupportEvents.record(app, EventStage.CAPTURE, EventCode.STOPPED)
            }
            main.post {
                if (ownsHold) ConnectionGuard.endReconfiguration()
                app.stopService(android.content.Intent(app, ProjectionService::class.java))
                app.systemEntries().clear(); app.systemEntries().clearMedia()
                MediaCollection.clear(); MediaCollectionService.refresh()
                stopping = false
                val waiting = stopCallers.toList(); stopCallers.clear()
                finished(result); waiting.forEach { it(result) }
            }
        }
    }
    fun apply(context: Context, next: CollectorConfig, bindLocal: Boolean = false, change: (() -> Unit)? = null,
        nextServer: String = if (next.hasSyncConnection()) next.server else "", expected: CollectorConfig? = null, confirmCentralEndpoint: Boolean = false,
        finished: (kotlin.Result<Applied>) -> Unit) {
        check(Looper.myLooper() == Looper.getMainLooper())
        val app = context.applicationContext
        next.validate()
        if (QueueStorage.recovering || !ConnectionGuard.beginReconfiguration()) { finished(kotlin.Result.failure(ConnectionFailure("busy"))); return }
        startedAt = SystemClock.elapsedRealtime(); reportProgress(MoteI18n.text("正在暂停当前处理"))
        val stopVersion = stopGeneration.get()
        // The capture flag is already cached by SharedPreferences. Validating/decrypting the
        // complete configuration can wait behind a writer and belongs on the executor.
        val wasEnabled = app.getSharedPreferences("mote", Context.MODE_PRIVATE).getBoolean("enabled", false)
        try {
            CaptureAccessibilityService.instance?.stopCapture()
            MediaCollectionService.suspendObservation()
            ProjectionService.instance?.pauseForConfiguration()
        } catch (error: Exception) {
            ConnectionGuard.endReconfiguration(); finished(kotlin.Result.failure(error)); return
        }
        executor.execute {
            val opened = runCatching { Settings(app) }
            if (opened.isFailure) {
                main.post {
                    ConnectionGuard.endReconfiguration()
                    finished(kotlin.Result.failure(opened.exceptionOrNull()!!))
                    configurationObserver?.invoke()
                }
                return@execute
            }
            val settings = opened.getOrThrow()
            val result = runCatching {
                settings.status(if (wasEnabled) "capturing" else "paused", MoteI18n.text("正在保存设置…"))
                HttpJson.cancelActive()
                reportProgress(MoteI18n.text("正在等待后台处理结束"))
                val work = WorkManager.getInstance(app)
                listOf("mote-heartbeat", "mote-heartbeat-now", "mote-sync-recovery", "mote-upload", SyncSchedule.MEDIA_WORK, "mote-upload-timer", "mote-upload-recovery", "mote-source-upload", "mote-source-scan", "mote-source-periodic", "mote-capture-ocr", "mote-capture-ocr-recovery", UsageDurationCollector.UNIQUE_WORK_NAME, MediaAlbumWork.UNIQUE_TRIGGER_WORK)
                    .map { work.cancelUniqueWork(it).result }.forEach { it.get(10, TimeUnit.SECONDS) }
                SyncSchedule.invalidate()
                val deadline = SystemClock.elapsedRealtime() + 120_000
                while (ConnectionGuard.processing.get() > 0) {
                    check(SystemClock.elapsedRealtime() < deadline) { MoteI18n.text("当前处理暂未结束，原设置已保留，稍后重试") }
                    Thread.sleep(25)
                }
                reportProgress(MoteI18n.text("正在保存设置"))
                ConnectionGuard.reconfigure(app, nextServer, bindLocal, expected) {
                    if (change == null) {
                        val previousConfig = settings.read()
                        val discardImageComparisons = previousConfig.imageDedupeDiagnosticsEnabled && !next.imageDedupeDiagnosticsEnabled
                        val durationPolicyChanged = UsageDurationEngine.policyStamp(previousConfig) != UsageDurationEngine.policyStamp(next)
                        settings.save(next, expected, confirmCentralEndpoint)
                        if (durationPolicyChanged) UsageDurationCollector.recordPolicyChange(app, next)
                        if (discardImageComparisons) app.imageDedupeDiagnostics().clear()
                        ImageDedupeDiagnosticsMaintenance.configure(app, next.imageDedupeDiagnosticsEnabled)
                    } else change()
                }
            }
            // Also validate the still-saved configuration after a failed apply. The selected
            // directory can wait behind recovery/migration; keep that wait off the UI thread.
            reportProgress(MoteI18n.text("正在应用设置"))
            val current = runCatching {
                settings.read().also { if (change != null) app.queue().depth() }
            }
            currentConfiguration = current.getOrNull()
            main.post {
                val reconfiguration = CapturePlugin.controllers()?.reconfiguration
                val applied = runCatching {
                    val config = current.getOrThrow()
                    val enabled = settings.enabled && config.hasAnyCaptureSource() && stopVersion == stopGeneration.get()
                    if (!config.hasAnyCaptureSource()) executor.execute { settings.enabled = false }
                    val resume = wasEnabled && enabled
                    var needsConsent = false
                    when (reconfiguration?.resume(wasEnabled, enabled, if (config.screenCollectionEnabled) config.effectiveMode() else "accessibility", ProjectionService.instance != null) ?: CaptureResume.STOPPED) {
                        CaptureResume.EXISTING_PROJECTION -> ProjectionService.instance!!.applyConfiguration(config)
                        CaptureResume.NEW_PROJECTION -> {
                            if (!config.observesSystem() && !config.durationCollectionEnabled) executor.execute { settings.enabled = false }
                            needsConsent = true
                        }
                        CaptureResume.ACCESSIBILITY -> {
                            ProjectionService.instance?.finishForModeChange()
                            CaptureAccessibilityService.instance?.stopCapture()
                        }
                        CaptureResume.STOPPED -> Unit
                    }
                    executor.execute {
                        if (result.isSuccess) settings.status(if (resume && !needsConsent) "capturing" else "paused", if (resume && !needsConsent) MoteI18n.text("设置已保存") else if (needsConsent) MoteI18n.text("设置已生效，授权新的投屏会话") else MoteI18n.text("设置已保存"))
                        else settings.status(if (resume && !needsConsent) "capturing" else "paused", MoteI18n.text("设置未完成，继续使用当前已保存配置"))
                    }
                    Applied(needsConsent)
                }.onFailure { error -> executor.execute {
                    settings.enabled = false
                    settings.status("error", MoteI18n.text("采集恢复失败：{0}", error.message ?: MoteI18n.text("检查权限和所选存储位置")))
                } }
                ConnectionGuard.endReconfiguration()
                CaptureAccessibilityService.instance?.refreshSchedule()
                MediaCollectionService.refresh()
                if (result.isSuccess && applied.getOrNull()?.projectionConsentRequired == true) reconfiguration?.requestConsent()
                finished(if (result.isFailure) kotlin.Result.failure(result.exceptionOrNull()!!) else applied)
                configurationObserver?.invoke()
                executor.execute {
                    runCatching {
                        if (applied.isSuccess) current.getOrNull()?.let { config ->
                            UsageDurationCollector.schedule(app, settings, config)
                            UploadWorker.schedule(app, config)
                            dev.mote.collector.plugins.SourceProviderPlugin.owner(app).schedule()
                        }
                    }.onFailure { settings.uploadStatus(MoteI18n.text("设置已保存，同步调度暂不可用：{0}", it.message ?: MoteI18n.text("稍后重试"))) }
                }
            }
        }
    }
}
