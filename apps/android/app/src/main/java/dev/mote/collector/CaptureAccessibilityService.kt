package dev.mote.collector

import android.accessibilityservice.AccessibilityService
import android.app.NotificationManager
import android.graphics.Bitmap
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.view.Display
import android.view.accessibility.AccessibilityEvent
import dev.mote.collector.plugins.CaptureControllers
import dev.mote.collector.plugins.CapturePlugin
import java.time.Instant

/** Passive collection. Page text requires explicit rules; no gestures, actions or hidden grants. */
class CaptureAccessibilityService : AccessibilityService() {
    private val instanceGeneration = instances.incrementAndGet()
    private val handler = Handler(Looper.getMainLooper())
    private val stateWorker = java.util.concurrent.Executors.newSingleThreadExecutor()
    private lateinit var settings: Settings
    private var pipeline: CapturePipeline? = null
    @Volatile private var captureOwner: CaptureControllers? = null
    private data class Prepared(val settings: Settings, val config: CollectorConfig, val owner: CaptureControllers, val pipeline: CapturePipeline?)
    private val pixels = java.util.concurrent.ThreadPoolExecutor(1, 1, 0L, java.util.concurrent.TimeUnit.MILLISECONDS, java.util.concurrent.ArrayBlockingQueue<Runnable>(1))
    @Volatile private var destroyed = false
    private val privacyGeneration = CapturePrivacyGeneration()
    private val calibrationPrivacyGeneration = CapturePrivacyGeneration()
    @Volatile private var pageActivity = ""
    @Volatile private var pagePackage = ""
    private val activityClasses = linkedMapOf<Pair<String,String>, Boolean>()
    private val pageWorker = java.util.concurrent.ThreadPoolExecutor(1, 1, 0L, java.util.concurrent.TimeUnit.MILLISECONDS, java.util.concurrent.ArrayBlockingQueue<Runnable>(1))
    private val pageMerge = UiPageMerge()
    private val semanticDedupe = SemanticTreeDedupe()
    private val scheduler = AccessibilityCaptureScheduler()
    private val lastScreenshotByPage = linkedMapOf<String, Long>()
    private val systemOwnerCache = linkedMapOf<String, Boolean>()
    @Volatile private var fallbackIntervalMs = 30_000L
    private val screenReceiver = object : android.content.BroadcastReceiver() {
        override fun onReceive(context: android.content.Context, intent: android.content.Intent) { refreshSchedule() }
    }
    private var lastScreenshotRequestMs: Long? = null
    private var inFlight = false
    private var preparing = false
    private var windowCounts = Triple(0, 0, 0)
    private var lastDecision = ""
    private var lastDecisionAt = 0L
    @Volatile private var configurationGeneration = 0L
    private val tick = object : Runnable {
        override fun run() { collectIfEnabled() }
    }
    override fun onServiceConnected() {
        super.onServiceConnected()
        instance = this; connected = true
        val filter = android.content.IntentFilter().apply {
            addAction(android.content.Intent.ACTION_SCREEN_OFF); addAction(android.content.Intent.ACTION_SCREEN_ON)
            addAction(android.content.Intent.ACTION_USER_PRESENT)
        }
        if (Build.VERSION.SDK_INT >= 33) registerReceiver(screenReceiver, filter, RECEIVER_NOT_EXPORTED) else registerReceiver(screenReceiver, filter)
        refreshSchedule()
    }
    private fun shouldSchedule(config: CollectorConfig): Boolean = !destroyed && ::settings.isInitialized && settings.enabled &&
        captureOwner?.active == true && CapturePlugin.controllers() === captureOwner &&
        config.screenCollectionEnabled && config.effectiveMode() == "accessibility" && CapturePipeline.unlocked(this)
    fun refreshSchedule() {
        handler.post {
            if (destroyed) return@post
            configurationGeneration++; privacyGeneration.bump(); inFlight = false
            scheduler.onReset(android.os.SystemClock.elapsedRealtime())
            pageMerge.reset()
            semanticDedupe.reset()
            handler.removeCallbacks(tick)
            handler.post(tick)
        }
    }
    override fun onAccessibilityEvent(event: AccessibilityEvent?) {
        if (event != null && CapturePrivacyGeneration.isPrivacyRelevantEvent(event.eventType)) {
            privacyGeneration.bump()
        }
        if (event != null && CapturePrivacyGeneration.isCalibrationRelevantEvent(event.eventType)) calibrationPrivacyGeneration.bump()
        ProjectionService.instance?.onWindowChanged()
        if (event?.eventType == AccessibilityEvent.TYPE_VIEW_SCROLLED) {
            val app = event.packageName?.toString().orEmpty()
            if (app.isNotBlank() && app == pagePackage) {
                val now = android.os.SystemClock.elapsedRealtime()
                scheduler.onScroll(now)
                handler.removeCallbacks(tick)
                handler.postDelayed(tick, scheduler.nextDelayMs(now, fallbackIntervalMs).coerceAtLeast(100L))
            }
            return
        }
        if (event?.eventType == AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED) {
            val app = event.packageName?.toString().orEmpty()
            val className = event.className?.toString().orEmpty()
            // Only a manifest-declared Activity can replace the page identity; dialogs and custom Views cannot.
            val candidate = app to className
            val declared = if (app.isBlank() || !className.contains('.') || className.startsWith("android.widget.") || className.startsWith("android.view.") || className.startsWith("android.webkit.")) false
                else activityClasses.getOrPut(candidate) { runCatching { packageManager.getActivityInfo(android.content.ComponentName(app,className),0);true }.getOrDefault(false) }
            while(activityClasses.size>256)activityClasses.remove(activityClasses.keys.first())
            val activity = className.takeIf { declared }
            val changed = app != pagePackage || activity != null && activity != pageActivity
            if (app != pagePackage) pageActivity = ""
            pagePackage = app
            if (activity != null) pageActivity = activity
            if (changed) {
                configurationGeneration++; privacyGeneration.bump(); inFlight = false
                pageMerge.reset(); semanticDedupe.reset()
                val now = android.os.SystemClock.elapsedRealtime()
                scheduler.onPageChanged(now)
                handler.removeCallbacks(tick)
                handler.postDelayed(tick, scheduler.nextDelayMs(now, fallbackIntervalMs).coerceAtLeast(100L))
            }
        }
    }
    override fun onInterrupt() {
        if (!destroyed) stateWorker.execute { runCatching { Settings(this).status("permission_required", MoteI18n.text("无障碍服务中断，检查系统设置")) } }
    }
    private fun isSystemOwned(packageName: String?): Boolean {
        if (packageName.isNullOrBlank()) return false
        synchronized(systemOwnerCache) {
            systemOwnerCache[packageName]?.let { return it }
        }
        val owned = runCatching {
            @Suppress("DEPRECATION")
            val info = packageManager.getApplicationInfo(packageName, 0)
            info.flags and android.content.pm.ApplicationInfo.FLAG_SYSTEM != 0
        }.getOrDefault(false)
        synchronized(systemOwnerCache) {
            if (systemOwnerCache.size >= 256) systemOwnerCache.remove(systemOwnerCache.keys.first())
            systemOwnerCache[packageName] = owned
        }
        return owned
    }
    fun windowSnapshot(): WindowSnapshot {
        return try {
            val all = windows
            val metrics = if (Build.VERSION.SDK_INT >= 30) runCatching { getSystemService(android.view.WindowManager::class.java).maximumWindowMetrics }.getOrNull() else null
            val barInsets = if (Build.VERSION.SDK_INT >= 30) metrics?.windowInsets?.getInsetsIgnoringVisibility(android.view.WindowInsets.Type.systemBars()) else null
            val navigationBottom = if (Build.VERSION.SDK_INT >= 30) metrics?.windowInsets?.getInsets(android.view.WindowInsets.Type.navigationBars())?.bottom ?: 0 else 0
            val displayBounds = if (Build.VERSION.SDK_INT >= 30) {
                metrics?.bounds?.let { CaptureBounds(it.left, it.top, it.right, it.bottom) }
            } else {
                val dm = resources.displayMetrics
                if (dm.widthPixels > 0 && dm.heightPixels > 0) CaptureBounds(0, 0, dm.widthPixels, dm.heightPixels) else null
            }
            val insetBounds = barInsets?.let { CaptureBounds(it.left, it.top, it.right, it.bottom) }
            val observed = all.map { window ->
                val root = window.root
                val name = root?.packageName?.toString()
                @Suppress("DEPRECATION") root?.recycle()
                val bounds = android.graphics.Rect(); window.getBoundsInScreen(bounds)
                val winBounds = CaptureBounds(bounds.left, bounds.top, bounds.right, bounds.bottom)
                val systemOwner = window.type == 3 && isSystemOwned(name)
                val chrome = if (displayBounds != null && insetBounds != null) {
                    SystemBarRegion.systemChrome(
                        winBounds, displayBounds, insetBounds, navigationBottom, resources.displayMetrics.density,
                        name, systemOwner, window.type, window.isActive, window.isFocused
                    )
                } else {
                    // Android 10 projection mode has no WindowMetrics API.
                    val display = resources.displayMetrics; val limit = (96 * display.density).toInt()
                    window.type == 3 && systemOwner && !window.isActive && !window.isFocused &&
                        window.title?.toString() in setOf("StatusBar", "NavigationBar") &&
                        (bounds.width() >= display.widthPixels * .9 && bounds.height() <= limit && (bounds.top <= 0 || bounds.bottom >= display.heightPixels) ||
                         bounds.height() >= display.heightPixels * .9 && bounds.width() <= limit && (bounds.left <= 0 || bounds.right >= display.widthPixels))
                }
                val imeMask = if (window.type == 2 && !name.isNullOrBlank() && displayBounds != null && !bounds.isEmpty &&
                    displayBounds.right > displayBounds.left && displayBounds.bottom > displayBounds.top) {
                    val w = (displayBounds.right - displayBounds.left).toFloat()
                    val h = (displayBounds.bottom - displayBounds.top).toFloat()
                    val left = ((bounds.left - displayBounds.left) / w).coerceIn(0f, 1f)
                    val top = ((bounds.top - displayBounds.top) / h).coerceIn(0f, 1f)
                    val right = ((bounds.right - displayBounds.left) / w).coerceIn(0f, 1f)
                    val bottom = ((bounds.bottom - displayBounds.top) / h).coerceIn(0f, 1f)
                    if (right > left && bottom > top) Mask(left, top, right, bottom) else null
                } else null
                CollectionWindow(window.type, name, chrome, systemOwner, imeMask)
            }
            windowCounts = Triple(observed.size, observed.count { it.packageName.isNullOrBlank() || it.type !in 1..3 }, observed.count { it.systemBar })
            val root = rootInActiveWindow
            val foreground = root?.packageName?.toString()
            @Suppress("DEPRECATION") root?.recycle()
            // Keyboards with verified bounds are auto-masked (and still honor explicit exclusions/rules);
            // unmasked overlays or unknown surfaces remain fail-closed.
            CollectionWindows.snapshot(observed, foreground)
        } catch (_: Exception) { windowCounts = Triple(0, 0, 0); WindowSnapshot(emptySet(), null, false) }
    }
    private fun collectIfEnabled() {
        if (destroyed || preparing) return
        val owner = CapturePlugin.controllers()
        if (owner == null) {
            if (pipeline != null || captureOwner != null) stopCapture()
            return
        }
        if (ConnectionGuard.changing()) { handler.postDelayed(tick, 1000); return }
        preparing = true
        val generation = configurationGeneration
        val previous = pipeline.takeIf { captureOwner === owner }
        stateWorker.execute {
            val prepared = runCatching {
                val opened = if (::settings.isInitialized) settings else Settings(this)
                val config = opened.read()
                val capture = previous ?: if (owner.active && opened.enabled && config.screenCollectionEnabled && config.effectiveMode() == "accessibility") owner.openPipeline(this) else null
                Prepared(opened, config, owner, capture)
            }
            handler.post {
                preparing = false
                if (destroyed || generation != configurationGeneration || !owner.active || CapturePlugin.controllers() !== owner) {
                    prepared.getOrNull()?.pipeline?.takeIf { it !== previous }?.let(owner::closePipeline)
                    if (!destroyed && CapturePlugin.controllers() != null) handler.post(tick)
                    return@post
                }
                prepared.onSuccess { ready ->
                    settings = ready.settings; pipeline = ready.pipeline; captureOwner = ready.owner
                    runCatching { collectWithConfig(ready.config) }.onFailure { error ->
                        inFlight = false
                        Operations.record(this, OperationKind.CAPTURE_FAILED, Operations.failure(error, EventStage.CAPTURE))
                        stateWorker.execute { settings.status("paused", MoteI18n.text("无障碍采集暂不可用，下一周期重试")) }
                    }
                    if (shouldSchedule(ready.config)) {
                        val intervalMs = ready.config.intervalSeconds * 1000L
                        fallbackIntervalMs = intervalMs
                        val delayMs = scheduler.nextDelayMs(android.os.SystemClock.elapsedRealtime(), intervalMs).coerceIn(250L, 300_000L)
                        handler.postDelayed(tick, delayMs)
                    } else if (settings.enabled && ready.config.screenCollectionEnabled && ready.config.effectiveMode() == "accessibility")
                        pipeline?.pause(MoteI18n.text("锁屏或熄屏，暂停采集"), OperationReason.LOCKED)
                }.onFailure { if (!destroyed && owner.active) handler.postDelayed(tick, 1000) }
            }
        }
    }
    private fun collectWithConfig(config: CollectorConfig) {
        val owner = captureOwner
        if (owner == null || !owner.active || CapturePlugin.controllers() !== owner) { stopCapture(); return }
        if (destroyed || ConnectionGuard.changing()) return
        if (!settings.enabled || !config.screenCollectionEnabled || config.effectiveMode() != "accessibility") { stopCapture(); return }
        stateWorker.execute { if (!destroyed) UploadWorker.heartbeat(this, config) }
        if (!getSystemService(NotificationManager::class.java).areNotificationsEnabled()) {
            stopCapture()
            stateWorker.execute { if (!destroyed && settings.read().sameCaptureConfiguration(config)) {
                settings.enabled = false
                settings.status("permission_required", MoteI18n.text("通知权限已关闭。为保持采集可见已停止，授权通知后重新开始。"))
            } }
            return
        }
        systemEntries().show(LocalStatusProducer.get(this).state.value.captureLabel)
        val now = android.os.SystemClock.elapsedRealtime()
        val centralPolicy = CapturePolicySync.current(this)
        scheduler.updateCadence(
            centralPolicy.captureCadence.textSettleMs,
            centralPolicy.captureCadence.textScrollDebounceMs,
            centralPolicy.captureCadence.textCooldownMs
        )
        val intervalMs = config.intervalSeconds * 1000L
        fallbackIntervalMs = intervalMs
        if (inFlight || !scheduler.canSampleNow(now) || pipeline!!.isBusy()) return
        scheduler.onSampleStarted(now, intervalMs)
        val snapshot = windowSnapshot()
        val effectiveExcluded = CapturePolicySync.mergeExcludedPackages(PrivacyRules.exclusions(config.excludedPackages), centralPolicy)
        val mode = CapturePipeline.policy(config, snapshot)
        val restricted = snapshot.packages.count { it in effectiveExcluded || (config.collectionRules.apps[it] ?: config.collectionRules.defaultMode) != AppCollectionMode.CONTENT }
        val protected = CapturePipeline.protectedWindow(snapshot)
        val decision = "$windowCounts:$restricted:${snapshot.trustworthy}:${snapshot.foreground != null}:$protected:$mode"
        if (decision != lastDecision || now - lastDecisionAt >= 60_000) {
            runCatching { SupportEvents.runtime(this).captureDecision(windowCounts.first, windowCounts.second, windowCounts.third, restricted, snapshot.trustworthy, snapshot.foreground != null, protected, mode) }
            lastDecision = decision; lastDecisionAt = now
        }
        if (snapshot.packages.any { it in effectiveExcluded } || snapshot.imePackages.any { it in effectiveExcluded }) return
        val privacyGen = privacyGeneration.current()
        val sample = CaptureObservation(contentCurrent = { privacyGeneration.isCurrent(privacyGen) })
        val generation = configurationGeneration
        if(CapturePipeline.allows(config,snapshot,AppCollectionChannel.DURATION)) {
            ConnectionGuard.processing.incrementAndGet()
            try {pageWorker.execute {
                try {runCatching {pipeline?.recordDuration(snapshot,config,sample){captureValid(snapshot,config,generation)}}}
                finally {ConnectionGuard.processing.decrementAndGet()}
            }} catch(_:java.util.concurrent.RejectedExecutionException){ConnectionGuard.processing.decrementAndGet()}
        }
        if (mode == AppCollectionMode.ACTIVITY || mode == AppCollectionMode.OFF) return
        if (!pipeline!!.canCapture(config, snapshot)) return
        collectPage(snapshot,config,sample,centralPolicy)
    }
    private fun captureScreen(snapshot: WindowSnapshot, config: CollectorConfig, sample:CaptureObservation=CaptureObservation()) {
        if (captureOwner?.active != true || CapturePlugin.controllers() !== captureOwner || destroyed || ConnectionGuard.changing() || !settings.enabled || windowSnapshot()!=snapshot || !CapturePipeline.unlocked(this)) {
            Operations.record(this, OperationKind.FRAME_BLOCKED, OperationReason.WINDOW_CHANGED)
            return
        }
        val generation = configurationGeneration
        stateWorker.execute {
            val current = runCatching { settings.read().sameCaptureConfiguration(config) && settings.enabled && !ConnectionGuard.changing() }.getOrDefault(false)
            handler.post {
                if (!destroyed && generation == configurationGeneration && current && !ConnectionGuard.changing() && settings.enabled && windowSnapshot() == snapshot && CapturePipeline.unlocked(this))
                    requestScreen(snapshot, config, sample)
            }
        }
    }
    private fun requestScreen(snapshot: WindowSnapshot, config: CollectorConfig, sample:CaptureObservation) {
        if(captureOwner?.active != true || CapturePlugin.controllers() !== captureOwner)return
        if(!CapturePipeline.allows(config,snapshot,AppCollectionChannel.SCREENSHOT))return
        if (Build.VERSION.SDK_INT < 30) { stateWorker.execute { settings.status("permission_required", MoteI18n.text("此系统需投屏模式采集内容；仅应用活动无需截图API")) }; return }
        val now = android.os.SystemClock.elapsedRealtime()
        if (!ScreenshotEnginePolicy.canRequest(now, lastScreenshotRequestMs)) return
        if (sample.calibrationSession != null && !sample.screenshotFallback && !CalibrationMode.current(sample.calibrationSession)) return
        lastScreenshotRequestMs = now
        val capturePipeline = pipeline!!
        val generation = configurationGeneration
        inFlight = true
        val at = sample.at
        val observedAtMs = sample.elapsed
        Operations.record(this, OperationKind.CAPTURE_REQUESTED)
        stateWorker.execute { Diagnostics(this).add("captureRequests") }
        takeScreenshot(Display.DEFAULT_DISPLAY, mainExecutor, object : TakeScreenshotCallback {
            override fun onSuccess(result: ScreenshotResult) {
                try {
                    val current = windowSnapshot()
                    if (generation != configurationGeneration || ConnectionGuard.changing() || !settings.enabled || current != snapshot || CapturePipeline.policy(config, current) != AppCollectionMode.CONTENT || !CapturePipeline.unlocked(this@CaptureAccessibilityService)) {
                        result.hardwareBuffer.close(); if (generation == configurationGeneration) inFlight = false
                        Operations.record(this@CaptureAccessibilityService, OperationKind.FRAME_BLOCKED, OperationReason.WINDOW_CHANGED)
                        return
                    }
                    // Transfer ownership to a worker; no full-size pixel copy on the main looper.
                    pixels.execute {
                        val settingsValid = runCatching { !destroyed && generation == configurationGeneration && !ConnectionGuard.changing() && settings.enabled && settings.read().sameCaptureConfiguration(config) }.getOrDefault(false)
                        val bitmap = try {
                            val hardware = if (settingsValid) Bitmap.wrapHardwareBuffer(result.hardwareBuffer, result.colorSpace) else null
                            try { hardware?.copy(Bitmap.Config.ARGB_8888, false) } finally { hardware?.recycle() }
                        } catch (_: Exception) { null } finally { result.hardwareBuffer.close() }
                        if (bitmap != null && sample.calibrationSession != null && sample.calibrationCurrent() &&
                            sample.contentCurrent() && captureCurrent(snapshot, config, generation) && calibrationFrameCurrent(snapshot, config, sample)) {
                            CalibrationQueue.submit(this@CaptureAccessibilityService, bitmap, snapshot, config, sample) {
                                sample.contentCurrent() && captureCurrent(snapshot, config, generation)
                            }
                        }
                        handler.post {
                            if (generation == configurationGeneration) inFlight = false
                            if (bitmap != null) {
                                if (!destroyed && generation == configurationGeneration && !ConnectionGuard.changing() && settings.enabled && windowSnapshot() == snapshot && CapturePipeline.unlocked(this@CaptureAccessibilityService))
                                {
                                    if (sample.calibrationSession == null || sample.screenshotFallback)
                                        capturePipeline.submit(bitmap, snapshot, config, at, observedAtMs, sample) { sample.contentCurrent() && captureCurrent(snapshot, config, generation) }
                                    else bitmap.recycle()
                                }
                                else { bitmap.recycle(); Operations.record(this@CaptureAccessibilityService, OperationKind.FRAME_BLOCKED, OperationReason.WINDOW_CHANGED) }
                            } else if (settingsValid) Operations.record(this@CaptureAccessibilityService, OperationKind.CAPTURE_FAILED, OperationReason.PIXEL_COPY)
                            else Operations.record(this@CaptureAccessibilityService, OperationKind.FRAME_BLOCKED, OperationReason.STATE_CHANGED)
                        }
                    }
                    return
                } catch (_: java.util.concurrent.RejectedExecutionException) { /* service stopped */ }
                if (generation == configurationGeneration) inFlight = false
                result.hardwareBuffer.close()
            }
            override fun onFailure(errorCode: Int) {
                if (generation != configurationGeneration) return
                inFlight = false
                if (ScreenshotEnginePolicy.silentFailure(errorCode, Build.VERSION.SDK_INT) || sample.calibrationSession != null && !sample.screenshotFallback) return
                Operations.record(this@CaptureAccessibilityService, OperationKind.CAPTURE_FAILED, OperationReason.SYSTEM)
                runCatching { SupportEvents.runtime(this@CaptureAccessibilityService).screenshotFailure(errorCode) }
                pipeline?.pause(MoteI18n.text("系统未提供截图（代码 {0}）。或因安全窗口、权限变化，内容未保存。", errorCode))
            }
        })
    }
    private fun captureValid(snapshot:WindowSnapshot,config:CollectorConfig,generation:Long):Boolean = runCatching { captureOwner?.active == true && CapturePlugin.controllers() === captureOwner && !destroyed && generation==configurationGeneration && !ConnectionGuard.changing() && settings.enabled && settings.read().sameCaptureConfiguration(config) && CapturePipeline.unlocked(this) && windowSnapshot()==snapshot }.getOrDefault(false)
    private fun captureCurrent(snapshot: WindowSnapshot, config: CollectorConfig, generation: Long, collection: AppCollectionMode = AppCollectionMode.CONTENT): Boolean =
        runCatching { captureOwner?.active == true && CapturePlugin.controllers() === captureOwner && !destroyed && generation == configurationGeneration && !ConnectionGuard.changing() && settings.enabled && settings.read().sameCaptureConfiguration(config) &&
            CapturePipeline.unlocked(this) && windowSnapshot() == snapshot && CapturePipeline.policy(config, snapshot) == collection }.getOrDefault(false)
    private fun displayGeometry(): Triple<Int, Int, Int> {
        val wm = getSystemService(android.view.WindowManager::class.java)
        if (Build.VERSION.SDK_INT >= 30) {
            val bounds = wm.maximumWindowMetrics.bounds
            val rotation = runCatching { display?.rotation ?: 0 }.getOrDefault(0)
            return Triple(bounds.width(), bounds.height(), rotation)
        }
        val size = android.util.DisplayMetrics()
        @Suppress("DEPRECATION")
        val defaultDisplay = wm.defaultDisplay
        @Suppress("DEPRECATION")
        defaultDisplay.getRealMetrics(size)
        @Suppress("DEPRECATION")
        val rotation = defaultDisplay.rotation
        return Triple(size.widthPixels, size.heightPixels, rotation)
    }
    private fun calibrationFrameCurrent(snapshot: WindowSnapshot, config: CollectorConfig, sample: CaptureObservation): Boolean {
        return runCatching {
            val details = sample.rawMetadata ?: return false
            val appId = snapshot.foreground ?: return false
            val excluded = CapturePolicySync.mergeExcludedPackages(PrivacyRules.exclusions(config.excludedPackages), CapturePolicySync.current(this))
            if (!PrivacyRules.calibrationAllowed(snapshot.packages + snapshot.imePackages, excluded, snapshot.trustworthy, false,
                    CapturePipeline.protectedWindow(snapshot))) return false
            val root = rootInActiveWindow ?: return false
            val read = try {
                if (root.packageName?.toString() != appId) return false
                val width = details.getInt("screenWidth"); val height = details.getInt("screenHeight")
                val viewport = android.graphics.Rect(); root.getBoundsInScreen(viewport)
                if (!viewport.intersect(0, 0, width, height)) return false
                val all = windows
                val target = all.firstOrNull { it.id == root.windowId } ?: return false
                val occlusions = all.filter { it.layer > target.layer }.map { android.graphics.Rect().also(it::getBoundsInScreen) }
                val masks = Mask.parse(config.masks).map { android.graphics.Rect((it.left * width).toInt(), (it.top * height).toInt(),
                    kotlin.math.ceil(it.right * width.toDouble()).toInt(), kotlin.math.ceil(it.bottom * height.toDouble()).toInt()) }
                UiPageReader.readTree(root, appId, details.optString("appVersionName"), details.optString("activityName"), viewport, masks, occlusions)
            } finally { @Suppress("DEPRECATION") root.recycle() }
            !read.hasPassword && read.snapshot.optBoolean("ocrSafe") && sample.calibrationCurrent() &&
                RawUiTree.serialize(read.root, appId, excluded)?.toString() == details.optJSONObject("rawUiTree")?.toString()
        }.getOrDefault(false)
    }

    private fun collectPage(snapshot: WindowSnapshot, config: CollectorConfig, sample:CaptureObservation, centralPolicy: CentralCapturePolicy = CapturePolicySync.current(this)) {
        inFlight=true
        val generation=configurationGeneration
        val sampledAt=sample.at
        val calibrationGeneration = calibrationPrivacyGeneration.current()
        val activity=if(pagePackage==snapshot.foreground) pageActivity else ""
        ConnectionGuard.processing.incrementAndGet()
        try { pageWorker.execute {
            var outcome = UiPageOutcome.STATE_CHANGED
            var queued = 0
            var localSnapshot:org.json.JSONObject?=null
            var rawMetadata: org.json.JSONObject? = null
            var calibrationSession: Long? = null
            var structuredTextChars = 0
            var pageTruncated = false
            var emptyTree = true
            var largestMediaAreaRatio = 0.0
            try {
                val appId=snapshot.foreground ?: return@execute
                val geometryBefore = displayGeometry()
                fun valid() = sample.contentCurrent() && captureCurrent(snapshot, config, generation) &&
                    (pagePackage != appId || pageActivity == activity) && displayGeometry() == geometryBefore
                if(!valid())return@execute
                outcome = UiPageOutcome.EMPTY
                val packageInfo = runCatching { packageManager.getPackageInfo(appId, 0) }.getOrNull()
                val version = packageInfo?.versionName.orEmpty()
                val details = org.json.JSONObject().put("screenWidth", geometryBefore.first).put("screenHeight", geometryBefore.second)
                    .put("densityDpi", resources.displayMetrics.densityDpi)
                rawMetadata = details
                if (activity.isNotBlank()) details.put("activityName", activity)
                if (version.isNotBlank()) details.put("appVersionName", version)
                packageInfo?.let { details.put("appVersionCode", it.longVersionCode) }

                val root=rootInActiveWindow ?: return@execute
                val windowId=root.windowId
                val read=try {
                    if(root.packageName?.toString()!=appId)return@execute
                    val viewport=android.graphics.Rect(); root.getBoundsInScreen(viewport)
                    val all=windows; val target=all.firstOrNull { it.id==windowId } ?: return@execute
                    val occlusions=all.filter { it.layer>target.layer }.map { android.graphics.Rect().also(it::getBoundsInScreen) }
                    val screenWidth = geometryBefore.first
                    val screenHeight = geometryBefore.second
                    if(!viewport.intersect(0,0,screenWidth,screenHeight))return@execute
                    val masks=Mask.parse(config.masks).map { android.graphics.Rect((it.left*screenWidth).toInt(),(it.top*screenHeight).toInt(),kotlin.math.ceil(it.right*screenWidth.toDouble()).toInt(),kotlin.math.ceil(it.bottom*screenHeight.toDouble()).toInt()) }
                    UiPageReader.readTree(root,appId,version,activity,viewport,masks,occlusions).also { it.snapshot.put("observedAt", sampledAt) }
                } finally { @Suppress("DEPRECATION") root.recycle() }
                localSnapshot=read.snapshot
                val excluded = CapturePolicySync.mergeExcludedPackages(PrivacyRules.exclusions(config.excludedPackages), centralPolicy)
                RawUiTree.serialize(read.root, appId, excluded)?.let { details.put("rawUiTree", it) }
                val calibration = CalibrationMode.status()
                if (calibration.active && details.has("rawUiTree") && read.snapshot.optBoolean("ocrSafe") &&
                    PrivacyRules.calibrationAllowed(snapshot.packages + snapshot.imePackages, excluded, snapshot.trustworthy,
                        read.hasPassword, CapturePipeline.protectedWindow(snapshot))) calibrationSession = calibration.sessionId
                emptyTree = read.root == null || read.snapshot.getJSONArray("nodes").length() == 0
                largestMediaAreaRatio = AdaptiveScreenshotPolicy.largestMediaAreaRatio(read.root, read.viewport)
                pageTruncated = read.truncated
                if(!valid()) { outcome = UiPageOutcome.STATE_CHANGED; return@execute }
                val current=rootInActiveWindow
                val sameWindow=current?.windowId==windowId
                @Suppress("DEPRECATION") current?.recycle()
                if(!sameWindow) { outcome = UiPageOutcome.STATE_CHANGED; return@execute }
                val allText=read.snapshot.getJSONArray("nodes").let{nodes->(0 until nodes.length()).flatMap{i->val n=nodes.getJSONObject(i);listOf(n.optString("text"),n.optString("description"))}.filter { it.isNotBlank() }.joinToString("\n")}
                if (!CapturePipeline.allows(config, snapshot, AppCollectionChannel.STRUCTURED)) return@execute
                val initialGate = UploadGate.review(config.uploadGate) { allText }
                if (initialGate == "drop") {
                    outcome = UiPageOutcome.PRIVACY_REJECTED
                    pipeline?.pause(MoteI18n.text("页面隐私审查未通过，已跳过"))
                    return@execute
                }
                // Route S3 dual-layer: Layer 1 declarative v3 rules (local + synced Central starter packs) first;
                // Layer 2 SemanticTreeBuilder fallback.
                val mergedRules = CapturePolicySync.mergeRulePacks(config.pageRules, centralPolicy)
                val layer1Pages = UiPageRules.extractAll(read.snapshot, mergedRules, sampledAt)
                val isLayer2Fallback = layer1Pages.isEmpty()
                val candidatePages = if (!isLayer2Fallback) {
                    layer1Pages
                } else {
                    listOfNotNull(
                        SemanticTreeBuilder.buildPage(
                            root = read.root,
                            appId = appId,
                            appVersion = version,
                            activity = activity,
                            observedAt = sampledAt,
                            viewport = read.viewport,
                            masks = read.masks,
                            occlusions = read.occlusions,
                            rawTruncated = read.truncated
                        )
                    )
                }
                if (candidatePages.isEmpty()) return@execute
                val context = "$generation:$appId"
                val semanticContext = "$generation:$appId:$activity"
                // Merge Layer-1 fragments BEFORE UploadGate review so cross-fragment text is reviewed
                // and held fragments can never be merged into a later reviewHeld=false record.
                val finalPages = if (isLayer2Fallback) candidatePages else candidatePages.map { pageMerge.merge(it, context) }
                structuredTextChars = minOf(allText.length, finalPages.sumOf { UiPageRules.text(it).length })
                pageTruncated = pageTruncated || finalPages.any { it.optBoolean("truncated") }
                val pageGate = UploadGate.review(config.uploadGate) { finalPages.joinToString("\n") { UiPageRules.text(it) } }
                val effectiveGate = when {
                    pageGate == "drop" -> "drop"
                    initialGate == "hold" || pageGate == "hold" -> "hold"
                    else -> "allow"
                }
                if (effectiveGate == "drop") {
                    outcome = UiPageOutcome.PRIVACY_REJECTED
                    pipeline?.pause(MoteI18n.text("页面隐私审查未通过，已跳过"))
                    return@execute
                }
                val reviewHeld = effectiveGate == "hold"
                if (reviewHeld) calibrationSession = null
                if (read.snapshot.optBoolean("ocrSafe") && CapturePipeline.allows(config, snapshot, AppCollectionChannel.SCREENSHOT) &&
                    !AdaptiveScreenshotPolicy.sufficient(structuredTextChars, pageTruncated, emptyTree, largestMediaAreaRatio, centralPolicy)) {
                    pageMerge.reset()
                    return@execute
                }
                outcome=UiPageOutcome.EXTRACTED
                for (page in finalPages) {
                    if (isLayer2Fallback && !reviewHeld && semanticDedupe.isDuplicate(semanticContext, appId, page)) continue
                    val privacy = org.json.JSONObject().put("excluded",false).put("redacted",true).put("mode","local").put("collection","content")
                        .apply { if (reviewHeld) put("reason", "upload review pending") }
                    val event=org.json.JSONObject().put("id",java.util.UUID.randomUUID().toString()).put("deviceId",settings.deviceId)
                        .put("deviceName",config.deviceName).put("platform","android").put("capturedAt",sampledAt).put("durationMs",0)
                        .put("appId",appId).put("appName",CollectorMetadata.appName(this,appId)).put("source","ui_page").put("ocrText",UiPageRules.text(page))
                        .put("privacy",privacy)
                        .put("metadata", sample.copy(rawMetadata = rawMetadata).enrich(org.json.JSONObject().put("version",1).put("observedAt",sampledAt).put("collector",org.json.JSONObject().put("method","accessibility")).put("captureObservation",sample.metadata(config,snapshot)).put("uiPage",page)))
                    UiPageRules.validateEvent(event)
                    if(!valid()) { outcome=UiPageOutcome.STATE_CHANGED; return@execute }
                    queue().enqueue(event, null, reviewHeld)
                    queued++
                    if (valid() && !reviewHeld) {
                        if (isLayer2Fallback) {
                            semanticDedupe.accepted(semanticContext, appId, page)
                        } else {
                            pageMerge.accepted(page, context)
                        }
                    }
                }
                outcome=UiPageOutcome.CAPTURED
                if (queued > 0 && valid()) {
                    settings.captured(sampledAt)
                    val message = if (reviewHeld) MoteI18n.text("审查未完成，已隔离暂存待复核") else MoteI18n.text("页面内容已保存")
                    settings.status(if (reviewHeld) "paused" else "capturing", message)
                    settings.screenStatus(message)
                }
            } catch (_: Exception) {
                if (outcome in setOf(UiPageOutcome.EXTRACTED,UiPageOutcome.CAPTURED)) outcome=UiPageOutcome.SAVE_FAILED
                else if (outcome != UiPageOutcome.PRIVACY_REJECTED) outcome=UiPageOutcome.FAILED
                if(captureCurrent(snapshot,config,generation))settings.status("paused",MoteI18n.text("页面读取失败，等待下一次采样"))
            }
            finally {
                // Durable records belong to the queue after collection ends; stopping or changing
                // windows must not postpone their existing upload policy. Bind scheduling to the
                // current transport configuration while holding the reconfiguration guard.
                if(queued>0)runCatching { ConnectionGuard.sync {
                    val current=settings.read()
                    if(SyncSchedule.stamp(current)==SyncSchedule.stamp(config))UploadWorker.schedule(this,current)
                } }
                ConnectionGuard.processing.decrementAndGet()
                handler.post { if(generation==configurationGeneration){
                    inFlight=false
                    if (!captureCurrent(snapshot,config,generation)) return@post
                    val selected=CapturePipeline.allows(config,snapshot,AppCollectionChannel.SCREENSHOT)
                    val appId = snapshot.foreground.orEmpty()
                    val pageKey = "$appId:$activity"
                    val nowMs = android.os.SystemClock.elapsedRealtime()
                    val lastAgeMs = lastScreenshotByPage[pageKey]?.let { nowMs - it }
                    val screenshotDecision = AdaptiveScreenshotPolicy.decide(
                        AdaptiveScreenshotInput(
                            appId = appId,
                            screenshotsSelected = selected,
                            outcome = outcome,
                            structuredTextChars = structuredTextChars,
                            truncated = pageTruncated,
                            emptyTree = emptyTree,
                            largestMediaAreaRatio = largestMediaAreaRatio,
                            lastScreenshotAgeMs = lastAgeMs
                        ),
                        centralPolicy
                    )
                    val calibrationId = calibrationSession?.takeIf { CalibrationMode.current(it) && calibrationPrivacyGeneration.isCurrent(calibrationGeneration) && outcome !in setOf(UiPageOutcome.PRIVACY_REJECTED, UiPageOutcome.STATE_CHANGED, UiPageOutcome.FAILED) }
                    if (screenshotDecision.takeScreenshot || calibrationId != null) {
                        if (screenshotDecision.takeScreenshot) {
                            lastScreenshotByPage[pageKey] = nowMs
                            while (lastScreenshotByPage.size > 32) lastScreenshotByPage.remove(lastScreenshotByPage.keys.first())
                        }
                        captureScreen(snapshot, config, sample.copy(nodes = localSnapshot, rawMetadata = rawMetadata,
                            calibrationSession = calibrationId, screenshotFallback = screenshotDecision.takeScreenshot,
                            calibrationCurrent = { calibrationPrivacyGeneration.isCurrent(calibrationGeneration) &&
                                (pagePackage != appId || pageActivity == activity) && displayGeometry().let { it.first == rawMetadata?.optInt("screenWidth") && it.second == rawMetadata?.optInt("screenHeight") } }))
                    }
                } }
            }
        } } catch (_: java.util.concurrent.RejectedExecutionException) { inFlight=false; ConnectionGuard.processing.decrementAndGet() }
    }
    fun stopCapture() {
        handler.removeCallbacks(tick)
        configurationGeneration++; privacyGeneration.bump(); inFlight = false
        scheduler.onReset(android.os.SystemClock.elapsedRealtime())
        pageMerge.reset()
        semanticDedupe.reset()
        captureOwner?.closePipeline(pipeline) ?: pipeline?.close()
        pipeline = null; captureOwner = null
        if (!ProjectionService.running) systemEntries().clear()
    }
    override fun onDestroy() {
        destroyed = true
        if (instance === this) { connected = false; instance = null }
        runCatching { unregisterReceiver(screenReceiver) }; pixels.shutdown(); pageWorker.shutdown()
        handler.removeCallbacks(tick)
        stopCapture()
        stateWorker.execute {
            if (instanceGeneration != instances.get()) return@execute
            if (::settings.isInitialized && settings.enabled) runCatching {
                val c = settings.read()
                val media = c.observesSystem() && MediaCollectionService.connected && MediaCollection.permissionAllowed(this)
                settings.status(if (media) "capturing" else "permission_required", MoteI18n.text("无障碍服务未连接，等待系统恢复或打开设置重新启用") + if (media) MoteI18n.text("；媒体采集继续运行") else "")
                MediaCollectionService.refresh()
            }
            if (::settings.isInitialized) runCatching { UploadWorker.schedule(this, settings.read()) }
        }
        stateWorker.shutdown()
        super.onDestroy()
    }
    companion object {
        private val instances = java.util.concurrent.atomic.AtomicLong()
        @Volatile var connected = false; private set
        @Volatile var instance: CaptureAccessibilityService? = null; private set
    }
}
