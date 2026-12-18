package dev.mote.collector

import android.app.KeyguardManager
import android.content.Context
import android.graphics.*
import android.os.PowerManager
import android.os.SystemClock
import android.util.Base64
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.time.Instant
import java.util.UUID
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.math.roundToInt

data class WindowSnapshot(
    val packages: Set<String>,
    val foreground: String?,
    val trustworthy: Boolean,
    val imePackages: Set<String> = emptySet(),
    val imeMasks: List<Mask> = emptyList(),
    val accessibilityEnumerated: Boolean = true
)

class CapturePipeline(private val context: Context, private val scheduleUpload: (CollectorConfig) -> Unit = { UploadWorker.schedule(context, it) }) {
    private val settings = Settings(context)
    private val diagnostics = Diagnostics(context)
    private val executor = Executors.newSingleThreadExecutor()
    private val busy = AtomicBoolean(false)
    private val ocrInstance = lazy { CaptureOcr(context) }
    private var dedupeSignature: String? = null
    private var dedupeConfig: CollectorConfig? = null
    private var dedupeSize: Pair<Int, Int>? = null
    private var dedupeApp: String? = null
    private data class DedupeReference(val signature: String, val captureId: String, val capturedAt: String, val image: ByteArray)
    private var dedupeReference: DedupeReference? = null
    private var earlySignature: String? = null
    private var earlyConfig: CollectorConfig? = null
    private var earlyWindows: WindowSnapshot? = null
    private var earlySize: Pair<Int, Int>? = null
    private var featurePixels = IntArray(0)
    private val observationClock = ForegroundObservationClock()
    @Volatile private var closed = false
    fun isBusy(): Boolean = busy.get()
    private var lastPause: OperationReason? = null
    fun pause(reason: String, category: OperationReason = OperationReason.STATE_CHANGED) {
        if (lastPause != category) { Operations.record(context, OperationKind.CAPTURE_PAUSED, category); lastPause = category }
        observationClock.reset(); dedupeSignature = null; dedupeReference = null; earlySignature = null
        settings.screenStatus(reason)
        if (!closed) try { executor.execute { settings.status("paused", reason) } } catch (_: java.util.concurrent.RejectedExecutionException) { }
    }
    fun canCapture(config: CollectorConfig, windows: WindowSnapshot) = canCollect(config, windows, AppCollectionMode.CONTENT)
    fun canCollect(config: CollectorConfig, windows: WindowSnapshot, expected: AppCollectionMode): Boolean {
        if (closed || !config.screenCollectionEnabled || ConnectionGuard.changing() || !settings.enabled || busy.get()) return false
        val selected = policy(config, windows)
        if (selected == AppCollectionMode.OFF) {
            val protected = protectedWindow(windows)
            pause(if (protected) MoteI18n.text("Mote 页面受系统防截屏保护，已跳过；离开后自动恢复") else if (!windows.trustworthy) MoteI18n.text("当前应用规则要求完整窗口信息，暂停本次采样") else MoteI18n.text("当前可见窗口的应用规则不允许本次采样"),
                if (protected) OperationReason.PROTECTED_APP else if (!windows.trustworthy) OperationReason.WINDOW_UNKNOWN else OperationReason.APP_RULE)
            return false
        }
        if (selected != expected) return false
        if (!unlocked(context)) { pause(MoteI18n.text("锁屏或熄屏，暂停采集"), OperationReason.LOCKED); return false }
        val battery = Diagnostics.battery(context)
        if (config.chargingOnly && !battery.second) { pause(MoteI18n.text("用户设置仅充电时采集"), OperationReason.CHARGING); return false }
        if (config.batteryPauseBelowPct > 0 && (battery.first < 0 || battery.first < config.batteryPauseBelowPct)) { pause(MoteI18n.text("达到用户设置的低电量暂停条件"), OperationReason.BATTERY); return false }
        if (!standaloneProjectionAllowed(config, windows)) {
            val reason = PrivacyRules.excludedReason(PrivacyRules.exclusions(config.excludedPackages), windows.packages + windows.imePackages, windows.trustworthy)
            if (reason != null) { pause(reason, if (windows.trustworthy) OperationReason.EXCLUDED else OperationReason.WINDOW_UNKNOWN); return false }
        }
        return true
    }
    private fun checkStorage(config: CollectorConfig) {
        // canCollect runs on service/UI callbacks. Queue accounting and diagnostic sampling
        // may scan the current queue, so run them only on the processing executor.
        runCatching { diagnostics.sample(config) }
    }
    fun submitActivity(windows: WindowSnapshot, config: CollectorConfig, capturedAt: String = Instant.now().toString(), observedAtMs: Long = SystemClock.elapsedRealtime(), isCurrent: () -> Boolean = { true }) =
        submitObservedActivity(windows, config, capturedAt, observedAtMs, AppCollectionMode.ACTIVITY, isCurrent)
    fun submitPageActivity(windows: WindowSnapshot, config: CollectorConfig, capturedAt: String = Instant.now().toString(), observedAtMs: Long = SystemClock.elapsedRealtime(), isCurrent: () -> Boolean = { true }) =
        submitObservedActivity(windows, config, capturedAt, observedAtMs, AppCollectionMode.CONTENT, isCurrent)
    private fun submitObservedActivity(windows: WindowSnapshot, config: CollectorConfig, capturedAt: String, observedAtMs: Long, selected: AppCollectionMode, isCurrent: () -> Boolean = { true }) {
        if (closed || !busy.compareAndSet(false, true)) return
        ConnectionGuard.processing.incrementAndGet()
        try { executor.execute {
            try {
                if (!isCurrent() || !settings.enabled || closed || ConnectionGuard.changing() || !unlocked(context) || !settings.read().sameCaptureConfiguration(config) || policy(config, windows) != selected) return@execute
                val appId = requireNotNull(windows.foreground)
                if (!config.durationCollectionEnabled || !CapturePolicies.allowsDuration(appId, config)) return@execute
                checkStorage(config)
                val now = observedAtMs
                val duration = duration(now, appId, selected, config.intervalSeconds)
                val event = JSONObject().put("id", UUID.randomUUID().toString()).put("deviceId", settings.deviceId)
                    .put("deviceName", config.deviceName).put("platform", "android").put("capturedAt", capturedAt).put("durationMs", duration)
                    .put("appId", appId).put("appName", CollectorMetadata.appName(context, appId)).put("source", "activity")
                    .put("privacy", JSONObject().put("excluded", false).put("redacted", false).put("mode", "none").put("collection", "activity"))
                    .apply { if (config.metadataEnabled) put("metadata", CollectorMetadata.snapshot(context, if (config.effectiveMode() == "projection") "media_projection" else "accessibility", config.intervalSeconds * 1000L, activityOnly = true)) }
                SupportEvents.record(context, EventStage.QUEUE, EventCode.STARTED)
                if (!isCurrent()) return@execute
                context.queue().enqueue(event, null)
                SupportEvents.record(context, EventStage.QUEUE, EventCode.OK)
                dedupeSignature = null; dedupeReference = null
                observationClock.accept(now, appId, selected); lastPause = null
                settings.captured(capturedAt); settings.status("capturing", if (selected == AppCollectionMode.CONTENT) MoteI18n.text("页面采样的应用活动已保存") else MoteI18n.text("仅应用活动已保存；未请求截图、OCR或模型")); settings.screenStatus(settings.message())
                scheduleUpload(config)
            } catch (error: Exception) { Operations.record(context, OperationKind.ACTIVITY_FAILED, Operations.failure(error, EventStage.QUEUE)); pause(MoteI18n.text("应用活动未保存，检查本机队列；未采集内容")) }
            finally { busy.set(false); ConnectionGuard.processing.decrementAndGet() }
        } } catch (_: java.util.concurrent.RejectedExecutionException) { busy.set(false); ConnectionGuard.processing.decrementAndGet() }
    }
    private fun duration(now: Long, appId: String?, mode: AppCollectionMode, intervalSeconds: Int): Long =
        observationClock.interval(now, appId, mode, intervalSeconds * 1000L)
    /** Duration is a separate durable observation, never multiplied by content objects. */
    @Synchronized internal fun recordDuration(windows:WindowSnapshot,config:CollectorConfig,sample:CaptureObservation,isCurrent:()->Boolean={true}) {
        // Respect decoupled duration enablement & scope across both UsageStats and Accessibility paths.
        if (!config.durationCollectionEnabled) return
        if (ForegroundApps.usageAllowed(context)) return
        if(!allows(config,windows,AppCollectionChannel.DURATION)||closed||!isCurrent()||!settings.enabled||!unlocked(context)||!settings.read().sameCaptureConfiguration(config))return
        val battery=Diagnostics.battery(context)
        if(config.chargingOnly&&!battery.second||config.batteryPauseBelowPct>0&&(battery.first<0||battery.first<config.batteryPauseBelowPct))return
        val app=windows.foreground?:return
        if (!CapturePolicies.allowsDuration(app, config)) return
        val event=JSONObject().put("id",java.util.UUID.randomUUID().toString()).put("deviceId",settings.deviceId).put("deviceName",config.deviceName).put("platform","android")
            .put("capturedAt",sample.at).put("durationMs",duration(sample.elapsed,app,AppCollectionMode.CONTENT,config.intervalSeconds)).put("appId",app).put("appName",CollectorMetadata.appName(context,app)).put("source","activity")
            .put("privacy",JSONObject().put("excluded",false).put("redacted",false).put("mode","none").put("collection","activity"))
            .put("metadata",JSONObject().put("version",1).put("observedAt",sample.at).put("collector",JSONObject().put("method",if (config.effectiveMode() == "projection") "media_projection" else "accessibility")).put("captureObservation",sample.metadata(config,windows)))
        if(!isCurrent())return
        context.queue().enqueue(event,null)
        observationClock.accept(sample.elapsed,app,AppCollectionMode.CONTENT);settings.captured(sample.at);scheduleUpload(config)
    }
    fun submit(bitmap: Bitmap, windows: WindowSnapshot, config: CollectorConfig, capturedAt: String = Instant.now().toString(), observedAtMs: Long = SystemClock.elapsedRealtime(), sample: CaptureObservation = CaptureObservation(at=capturedAt,elapsed=observedAtMs), isCurrent: () -> Boolean = { true }) {
        if (closed || !busy.compareAndSet(false, true)) { bitmap.recycle(); Operations.record(context, OperationKind.FRAME_BLOCKED, OperationReason.STATE_CHANGED); return }
        ConnectionGuard.processing.incrementAndGet()
        try { executor.execute {
            val pipelineStart = SystemClock.elapsedRealtime()
            var output: Bitmap? = null
            var stage = EventStage.CAPTURE
            try {
                Operations.record(context, OperationKind.FRAME_RECEIVED)
                diagnostics.add("receivedFrames")
                if (!isCurrent() || !settings.enabled || !unlocked(context) || closed || !settings.read().sameCaptureConfiguration(config) || policy(config, windows) != AppCollectionMode.CONTENT) { Operations.record(context, OperationKind.FRAME_BLOCKED, OperationReason.STATE_CHANGED); return@execute }
                if (!standaloneProjectionAllowed(config, windows)) {
                    val reason = PrivacyRules.excludedReason(PrivacyRules.exclusions(config.excludedPackages), windows.packages + windows.imePackages, windows.trustworthy)
                    if (reason != null) { Operations.record(context, OperationKind.FRAME_BLOCKED, if (windows.trustworthy) OperationReason.EXCLUDED else OperationReason.WINDOW_UNKNOWN); pause(reason); return@execute }
                }
                if (CapturedFrame.isBlank(bitmap)) {
                    if (!sample.screenshotFallback) pause("系统返回空白屏幕帧，已跳过；下一周期重试", OperationReason.SYSTEM)
                    return@execute
                }
                stage = EventStage.QUEUE
                checkStorage(config)
                if(config.effectiveMode()=="projection")recordDuration(windows,config,sample,isCurrent)
                if(!allows(config,windows,AppCollectionChannel.SCREENSHOT))return@execute
                // Approximate matches only discard this frame. They never inherit an approval,
                // image, or OCR result. Diagnostics deliberately retains the reviewed-pair path.
                if (earlyConfig != config || earlyWindows != windows || earlySize != (bitmap.width to bitmap.height)) earlySignature = null
                val earlyFeatures = if (allows(config,windows,AppCollectionChannel.DURATION) && config.imageDedupeMode != "off" && !config.imageDedupeDiagnosticsEnabled && windows.trustworthy && windows.foreground != null)
                    features(bitmap, ScreenshotDedupeHelper.Mode.fromRaw(config.imageDedupeMode)) else null
                if (earlyFeatures != null && ScreenshotDedupeHelper.shouldSkip(earlySignature, earlyFeatures, ScreenshotDedupeHelper.Mode.fromRaw(config.imageDedupeMode)).duplicate) {
                    if (!isCurrent() || !settings.enabled || closed || ConnectionGuard.changing() || !settings.read().sameCaptureConfiguration(config) || !unlocked(context)) return@execute
                    val appId = requireNotNull(windows.foreground)
                    val event = JSONObject().put("id", UUID.randomUUID().toString()).put("deviceId", settings.deviceId)
                        .put("deviceName", config.deviceName).put("platform", "android").put("capturedAt", capturedAt)
                        .put("durationMs", 0L)
                        .put("appId", appId).put("appName", CollectorMetadata.appName(context, appId)).put("source", "activity")
                        .put("privacy", JSONObject().put("excluded", false).put("redacted", false).put("mode", "none").put("collection", "activity"))
                        .apply { if (config.metadataEnabled) put("metadata", CollectorMetadata.snapshot(context,
                            if (config.effectiveMode() == "projection") "media_projection" else "accessibility", config.intervalSeconds * 1000L, activityOnly = true)) }
                    if (!isCurrent()) return@execute
                    val correlation=event.optJSONObject("metadata")?:JSONObject().put("version",1).put("observedAt",capturedAt)
                    event.put("metadata",correlation.put("captureObservation",sample.metadata(config,windows)))
                    context.queue().enqueue(event, null)
                    diagnostics.add("earlySkippedFrames")

                    settings.captured(capturedAt); settings.status("capturing", MoteI18n.text("重复画面已丢弃，仅保存应用活动；未执行审查与 OCR")); settings.screenStatus(settings.message())
                    scheduleUpload(config)
                    return@execute
                }
                output = bitmap.copy(Bitmap.Config.ARGB_8888, true)
                val masks = Mask.parse(config.masks)
                val appliedMasks = masks + windows.imeMasks
                ImagePrivacy.applyMasks(output, appliedMasks)
                if (sample.nodes != null && !ImagePrivacy.applyOcrRegions(output, sample.nodes)) return@execute
                val scale = minOf(1f, config.captureMaxSide.toFloat() / maxOf(output.width, output.height))
                if (scale < 1f) {
                    val resized = Bitmap.createScaledBitmap(output, (output.width * scale).roundToInt(), (output.height * scale).roundToInt(), true)
                    output.recycle(); output = resized
                }
                val gate = UploadGate.review(config.uploadGate) { ocrInstance.value.recognize(requireNotNull(output), config, windows.foreground) }
                if (gate == "drop") { pause(MoteI18n.text("上传审查未通过，本次截图不保存、不上传")); return@execute }
                val text = "" // Gate OCR stays in memory and never leaves the device.
                val reviewed = config.uploadGate.enabled
                val appliedMaskCount = appliedMasks.size
                if (!isCurrent() || !settings.enabled || closed || ConnectionGuard.changing() || !settings.read().sameCaptureConfiguration(config) || !unlocked(context)) { Operations.record(context, OperationKind.FRAME_BLOCKED, OperationReason.STATE_CHANGED); return@execute }
                if (dedupeConfig != config || dedupeApp != windows.foreground || dedupeSize != (output.width to output.height)) { dedupeSignature = null; dedupeReference = null }
                val dedupeMode = ScreenshotDedupeHelper.Mode.fromRaw(config.imageDedupeMode)
                val features = if (config.imageDedupeMode != "off") features(output, dedupeMode) else null
                val previousSignature = dedupeSignature
                val comparison = features?.let { ScreenshotDedupeHelper.shouldSkip(previousSignature, it, dedupeMode) }
                val duplicate = gate != "hold" && comparison?.duplicate == true
                val now = observedAtMs
                val duration = 0L
                val event = JSONObject().put("id", UUID.randomUUID().toString()).put("deviceId", settings.deviceId)
                    .put("deviceName", config.deviceName).put("platform", "android").put("capturedAt", capturedAt)
                    .put("durationMs", duration).put("appId", windows.foreground).put("appName", windows.foreground?.let { CollectorMetadata.appName(context, it) })
                    .put("imageMime", if (sample.screenshotFallback) "image/webp" else "image/jpeg").put("ocrText", text).put("source", "screen")
                    .put("ocr", JSONObject().put("status", "disabled"))
                    .apply { if (config.metadataEnabled) put("metadata", CollectorMetadata.snapshot(context, if (config.effectiveMode() == "projection") "media_projection" else "accessibility", config.intervalSeconds * 1000L).apply {
                        put("captureObservation",sample.metadata(config,windows))
                        getJSONObject("capture").put("width", output.width).put("height", output.height).put("ocrEnabled", false)
                        if (appliedMaskCount <= 200) getJSONObject("capture").put("maskCount", appliedMaskCount)
                    }) }
                    .put("privacy", JSONObject().put("excluded", false).put("redacted", appliedMasks.isNotEmpty()).put("mode", "local").put("collection", "content")
                        .put("reason", if (gate == "hold") "upload review pending" else "explicit app and mask rules; optional text review"))
                if (duplicate) {
                    event.remove("imageMime")
                    event.put("ocrText", "").put("ocr", JSONObject().put("status", "disabled"))
                    val metadata = event.optJSONObject("metadata") ?: JSONObject().put("version", 1).put("observedAt", capturedAt)
                    val capture = metadata.optJSONObject("capture") ?: JSONObject()
                    capture.put("ocrEnabled", false).put("deduplication", JSONObject().put("mode", config.imageDedupeMode).put("duplicate", true))
                    event.put("metadata", metadata.put("capture", capture))
                }
                if (protectedWindow(windows)) { pause("窗口状态已变化，此帧未保存"); return@execute }
                stage = EventStage.QUEUE
                SupportEvents.record(context, EventStage.QUEUE, EventCode.STARTED)
                        // Diagnostic pixels are encoded only after every privacy gate and final state check.
                // The local pair is never included in the upload event or upload queue.
                val encodeStart = SystemClock.elapsedRealtime()
                val encoded = if (duplicate) null else if (sample.screenshotFallback) ByteArrayOutputStream().use { stream ->
                    val format = if (android.os.Build.VERSION.SDK_INT >= 30) Bitmap.CompressFormat.WEBP_LOSSY else {
                        @Suppress("DEPRECATION") Bitmap.CompressFormat.WEBP
                    }
                    check(output.compress(format, 75, stream)); stream.toByteArray()
                } else jpeg(output, config.jpegQuality)
                if (!duplicate) diagnostics.timing("encodeMs", SystemClock.elapsedRealtime() - encodeStart)
                val queueStart = SystemClock.elapsedRealtime()
                if (!isCurrent() || !allows(config,windows,AppCollectionChannel.SCREENSHOT)) return@execute
                val correlation=event.optJSONObject("metadata")?:JSONObject().put("version",1).put("observedAt",capturedAt)
                event.put("metadata",sample.enrich(correlation.put("captureObservation",sample.metadata(config,windows))))
                val committedId = context.queue().enqueue(event, encoded, gate == "hold")
                diagnostics.timing("queueMs", SystemClock.elapsedRealtime() - queueStart)
                if (!duplicate) runCatching {
                    val ratio = minOf(1f, 320f / maxOf(output.width, output.height))
                    val thumb = Bitmap.createScaledBitmap(output, maxOf(1, (output.width * ratio).roundToInt()), maxOf(1, (output.height * ratio).roundToInt()), true)
                    try { context.queue().cacheThumbnail(event.getString("id"), jpeg(thumb, 70)) }
                    finally { if (thumb !== output) thumb.recycle() }
                }
                if (duplicate && config.imageDedupeDiagnosticsEnabled && features != null) {
                    val reference = dedupeReference?.takeIf { it.signature == previousSignature }
                    if (reference != null) runCatching {
                        context.imageDedupeDiagnostics().record(ImageDedupeDiagnosticsDetails.metadata(dedupeMode, comparison!!,
                            reference.captureId, reference.capturedAt, committedId, capturedAt, windows.foreground,
                            output.width, output.height, features.width, features.height), reference.image, jpeg(output, config.jpegQuality))
                    }.onFailure { SupportEvents.record(context, EventStage.QUEUE, EventCode.STORAGE) }
                }
                if (!duplicate) {
                    dedupeSignature = features?.toSignature()
                    // Retain the accepted reference, not the immediately preceding rejected frame.
                    dedupeReference = if (config.imageDedupeDiagnosticsEnabled && dedupeSignature != null && encoded != null)
                        DedupeReference(dedupeSignature!!, event.getString("id"), capturedAt, encoded) else null
                }
                // Reference advances only after durable storage of an accepted new frame.
                if (!duplicate) {
                    earlySignature = earlyFeatures?.toSignature(); earlyConfig = config
                    earlyWindows = windows; earlySize = bitmap.width to bitmap.height
                }
                dedupeConfig = config; dedupeApp = windows.foreground; dedupeSize = output.width to output.height
                SupportEvents.record(context, stage, EventCode.OK)
                diagnostics.add("capturedCount")
                lastPause = null

                settings.captured(capturedAt)
                lastPause = null
                settings.status("capturing", MoteI18n.text("采集中 · {0}", if (duplicate) MoteI18n.text("图片去重命中，仅元数据已保存") else if (gate == "hold") MoteI18n.text("审查未完成，已隔离暂存待复核") else MoteI18n.text("图片已保存，上传后由中央识别")))
                settings.screenStatus(settings.message())
                scheduleUpload(config)
            } catch (error: Exception) { Operations.record(context, OperationKind.CAPTURE_FAILED, Operations.failure(error, stage)); SupportEvents.failure(context, stage, error); diagnostics.add("failedCount"); pause(MoteI18n.text("本机 OCR、隐私审查或存储失败，此帧未入队；下一周期重试")) }
            finally { output?.recycle(); bitmap.recycle(); runCatching { diagnostics.timing("pipelineMs", SystemClock.elapsedRealtime() - pipelineStart) }; busy.set(false); ConnectionGuard.processing.decrementAndGet() }
        } } catch (_: java.util.concurrent.RejectedExecutionException) { ConnectionGuard.processing.decrementAndGet(); busy.set(false); bitmap.recycle(); Operations.record(context, OperationKind.FRAME_BLOCKED, OperationReason.CANCELLED) }
    }
    private fun features(bitmap: Bitmap, mode: ScreenshotDedupeHelper.Mode): ScreenshotDedupeHelper.FrameFeatures {
        val size = ScreenshotDedupeHelper.sampleSizeForMode(bitmap.width, bitmap.height, mode)
        val sample = Bitmap.createScaledBitmap(bitmap, size.width, size.height, true)
        try {
            val count = sample.width * sample.height
            if (featurePixels.size != count) featurePixels = IntArray(count)
            sample.getPixels(featurePixels, 0, sample.width, 0, 0, sample.width, sample.height)
            return ScreenshotDedupeHelper.buildFeatures(sample.width, sample.height, featurePixels)
        } finally { if (sample !== bitmap) sample.recycle() }
    }
    private fun jpeg(bitmap: Bitmap, quality: Int): ByteArray = ByteArrayOutputStream().use { stream ->
        check(bitmap.compress(Bitmap.CompressFormat.JPEG, quality, stream)); stream.toByteArray()
    }
    @Synchronized fun close() { if (closed) return; closed = true; dedupeReference = null; executor.execute { if (ocrInstance.isInitialized()) ocrInstance.value.close() }; executor.shutdown() }
    companion object {
        /**
         * Explicit standalone MediaProjection opt-in when Accessibility is not running.
         * Never claims full multi-window trustworthiness: enforces protectedWindow, best-effort
         * foreground exclusion, strict fail-closed WHITELIST (requires known foreground in whitelist),
         * and screenshot-channel opt-in only.
         */
        fun standaloneProjectionAllowed(config: CollectorConfig, windows: WindowSnapshot): Boolean {
            if (!config.screenCollectionEnabled || !config.projectionAllowStandaloneFullDisplay) return false
            if (config.effectiveMode() != "projection" || windows.trustworthy || windows.accessibilityEnumerated || protectedWindow(windows)) return false
            val excluded = PrivacyRules.exclusions(config.excludedPackages)
            if (windows.packages.any { it in excluded } || windows.imePackages.any { it in excluded }) return false
            val fg = windows.foreground
            if (!fg.isNullOrBlank() && fg in excluded) return false
            val scopeMode = ScopeMode.from(config.screenScopeMode)
            if (scopeMode == ScopeMode.WHITELIST) {
                val whitelist = AppScopePolicy.parsePackages(config.screenWhitelistPackages)
                if (whitelist.isEmpty() || fg.isNullOrBlank() || fg !in whitelist) return false
            }
            val selected = fg?.let { config.collectionRules.apps[it] } ?: config.collectionRules.defaultMode
            return selected.screenshots
        }

        fun allows(config:CollectorConfig,windows:WindowSnapshot,channel:AppCollectionChannel):Boolean {
            if (channel == AppCollectionChannel.OCR) return false
            if (channel == AppCollectionChannel.DURATION) {
                if (!config.durationCollectionEnabled) return false
                val fg = windows.foreground
                if (fg.isNullOrBlank() || !CapturePolicies.allowsDuration(fg, config)) return false
                if (!CapturePolicies.durationScope(config).allowsVisibleWindows(windows)) return false
            }
            val scopeMode = ScopeMode.from(config.screenScopeMode)
            val whitelist = AppScopePolicy.parsePackages(config.screenWhitelistPackages)
            val strict = (channel==AppCollectionChannel.DURATION || !protectedWindow(windows)) && config.screenCollectionEnabled &&
                config.collectionRules.allows(windows,PrivacyRules.exclusions(config.excludedPackages),channel,scopeMode,whitelist)
            if (strict) return true
            return channel == AppCollectionChannel.SCREENSHOT && standaloneProjectionAllowed(config, windows)
        }

        fun protectedWindow(windows: WindowSnapshot) = MoteApplication.visibleActivities > 0 || BuildConfig.APPLICATION_ID in windows.packages || windows.foreground == BuildConfig.APPLICATION_ID
        fun policy(config: CollectorConfig, windows: WindowSnapshot): AppCollectionMode {
            val scopeMode = ScopeMode.from(config.screenScopeMode)
            val whitelist = AppScopePolicy.parsePackages(config.screenWhitelistPackages)
            val selected = config.collectionRules.decide(windows, PrivacyRules.exclusions(config.excludedPackages), scopeMode, whitelist)
            // FLAG_SECURE pages yield black/partial frames. Also detect our visible activity
            // without accessibility permission; retain explicit activity-only accounting.
            val guarded = if (selected == AppCollectionMode.CONTENT && protectedWindow(windows)) AppCollectionMode.OFF else selected
            if (guarded == AppCollectionMode.OFF && standaloneProjectionAllowed(config, windows)) return AppCollectionMode.CONTENT
            return guarded
        }
        fun unlocked(context: Context): Boolean = context.getSystemService(PowerManager::class.java).isInteractive &&
            !context.getSystemService(KeyguardManager::class.java).isKeyguardLocked
    }
}
