package dev.mote.collector

import android.accessibilityservice.AccessibilityService
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Rect
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.view.Display
import android.view.accessibility.AccessibilityEvent
import dev.mote.collector.plugins.CapturePlugin
import org.json.JSONObject
import java.util.concurrent.Executors

internal class CalibrationCadence {
    private var settledAt = 0L
    private var lastFrame: Long? = null
    fun reset() { settledAt = 0; lastFrame = null }
    fun changed(now: Long) { settledAt = now + SETTLE_MS }
    fun delay(now: Long, manual: Boolean = false): Long = maxOf(0L,
        (lastFrame?.plus(INTERVAL_MS) ?: now) - now, if (manual) 0L else settledAt - now)
    fun started(now: Long) { lastFrame = now }
    companion object { const val SETTLE_MS = 700L; const val INTERVAL_MS = 2_000L }
}

internal object CalibrationWindowPolicy {
    fun samePrivateRegions(before: JSONObject, after: JSONObject): Boolean =
        before.optJSONArray("ocrMasks")?.toString() == after.optJSONArray("ocrMasks")?.toString() &&
            before.optJSONObject("ocrViewport")?.toString() == after.optJSONObject("ocrViewport")?.toString()
    fun sameSafeWindow(expected: WindowSnapshot, current: WindowSnapshot, excluded: Set<String>,
                       password: Boolean, secure: Boolean): Boolean =
        !expected.foreground.isNullOrBlank() && expected.foreground == current.foreground &&
            PrivacyRules.calibrationAllowed(current.packages + current.imePackages, excluded, current.trustworthy, password, secure)
}

internal class CalibrationCapture(private val service: CaptureAccessibilityService,
                                  private val reserveScreenshot: (Long) -> Boolean,
                                  private val activityName: (String) -> String) {
    private val handler = Handler(Looper.getMainLooper())
    private val worker = Executors.newSingleThreadExecutor()
    private val cadence = CalibrationCadence()
    @Volatile private var closed = false
    @Volatile private var boundary = 0L
    private var busy = false
    private var manual = false
    private val tick = Runnable { collect() }
    private data class Frame(val windows: WindowSnapshot, val config: CollectorConfig, val observation: CaptureObservation,
                             val windowId: Int, val width: Int, val height: Int)

    fun refresh() = handler.post {
        handler.removeCallbacks(tick)
        cadence.reset()
        if (!closed && CalibrationMode.status().active) handler.post(tick)
        service.systemEntries().show(LocalStatusProducer.get(service).state.value.captureLabel)
    }
    fun event(event: AccessibilityEvent) {
        if (event.eventType in setOf(AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED, AccessibilityEvent.TYPE_WINDOWS_CHANGED,
                AccessibilityEvent.TYPE_VIEW_FOCUSED, AccessibilityEvent.TYPE_VIEW_TEXT_SELECTION_CHANGED)) boundary++
        if (event.eventType == AccessibilityEvent.TYPE_VIEW_SCROLLED || event.eventType == AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED) {
            cadence.changed(SystemClock.elapsedRealtime())
            schedule()
        }
    }
    fun manual() = handler.post {
        if (!closed && CalibrationMode.status().active) { manual = true; schedule(CalibrationCadence.SETTLE_MS) }
    }
    private fun schedule(delay: Long = cadence.delay(SystemClock.elapsedRealtime(), manual)) {
        handler.removeCallbacks(tick)
        if (!closed && CalibrationMode.status().active) handler.postDelayed(tick, delay)
    }
    private fun allowed(config: CollectorConfig): Boolean = !closed && CalibrationMode.status().active &&
        Build.VERSION.SDK_INT >= 30 && CapturePlugin.controllers()?.active == true && !ConnectionGuard.changing() &&
        Settings(service).enabled && config.screenCollectionEnabled && config.effectiveMode() == "accessibility" &&
        CapturePipeline.unlocked(service) && service.getSystemService(android.app.NotificationManager::class.java).areNotificationsEnabled()
    private fun read(config: CollectorConfig, session: Long): Frame? {
        if (Build.VERSION.SDK_INT < 30 || !allowed(config)) return null
        val snapshot = service.windowSnapshot()
        val app = snapshot.foreground ?: return null
        val excluded = CapturePolicySync.mergeExcludedPackages(PrivacyRules.exclusions(config.excludedPackages), CapturePolicySync.current(service))
        if (!CalibrationWindowPolicy.sameSafeWindow(snapshot, snapshot, excluded, false, CapturePipeline.protectedWindow(snapshot)) ||
            !CapturePipeline.allows(config, snapshot, AppCollectionChannel.SCREENSHOT)) return null
        val bounds = service.getSystemService(android.view.WindowManager::class.java).maximumWindowMetrics.bounds
        val width = bounds.width(); val height = bounds.height()
        if (width <= 0 || height <= 0) return null
        val info = runCatching { service.packageManager.getPackageInfo(app, 0) }.getOrNull()
        val activity = activityName(app)
        val root = service.rootInActiveWindow ?: return null
        val windowId = root.windowId
        val tree = try {
            if (root.packageName?.toString() != app) return null
            val viewport = Rect().also(root::getBoundsInScreen)
            if (!viewport.intersect(0, 0, width, height)) return null
            val windows = service.windows
            val target = windows.firstOrNull { it.id == windowId } ?: return null
            val occlusions = windows.filter { it.layer > target.layer }.map { Rect().also(it::getBoundsInScreen) }
            val masks = Mask.parse(config.masks).map { Rect((it.left * width).toInt(), (it.top * height).toInt(),
                kotlin.math.ceil(it.right * width.toDouble()).toInt(), kotlin.math.ceil(it.bottom * height.toDouble()).toInt()) }
            UiPageReader.readTree(root, app, info?.versionName.orEmpty(), activity, viewport, masks, occlusions)
        } finally { @Suppress("DEPRECATION") root.recycle() }
        if (!tree.snapshot.optBoolean("ocrSafe") || !CalibrationWindowPolicy.sameSafeWindow(snapshot, service.windowSnapshot(), excluded,
                tree.hasPassword, CapturePipeline.protectedWindow(snapshot))) return null
        val raw = RawUiTree.serialize(tree.root, app, excluded) ?: return null
        val details = JSONObject().put("rawUiTree", raw).put("screenWidth", width).put("screenHeight", height)
            .put("densityDpi", service.resources.displayMetrics.densityDpi)
        if (activity.isNotBlank()) details.put("activityName", activity)
        info?.versionName?.takeIf(String::isNotBlank)?.let { details.put("appVersionName", it) }
        info?.longVersionCode?.takeIf { it >= 0 }?.let { details.put("appVersionCode", it) }
        return Frame(snapshot, config, CaptureObservation(nodes = tree.snapshot, rawMetadata = details, calibrationSession = session), windowId, width, height)
    }
    private fun current(frame: Frame, session: Long, generation: Long): Boolean {
        if (closed || boundary != generation || !CalibrationMode.current(session)) return false
        val config = Settings(service).read()
        if (!config.sameCaptureConfiguration(frame.config)) return false
        val fresh = read(config, session) ?: return false
        val excluded = CapturePolicySync.mergeExcludedPackages(PrivacyRules.exclusions(config.excludedPackages), CapturePolicySync.current(service))
        return fresh.windowId == frame.windowId && fresh.width == frame.width && fresh.height == frame.height &&
            CalibrationWindowPolicy.samePrivateRegions(checkNotNull(frame.observation.nodes), checkNotNull(fresh.observation.nodes)) &&
            CalibrationWindowPolicy.sameSafeWindow(frame.windows, fresh.windows, excluded, false, CapturePipeline.protectedWindow(fresh.windows))
    }
    private fun collect() {
        if (closed || !CalibrationMode.status().active) return
        val delay = cadence.delay(SystemClock.elapsedRealtime(), manual)
        if (busy || delay > 0) { schedule(maxOf(200L, delay)); return }
        busy = true; manual = false
        val session = CalibrationMode.status().sessionId
        val generation = boundary
        cadence.started(SystemClock.elapsedRealtime())
        worker.execute {
            val frame = runCatching { read(Settings(service).read(), session) }.getOrNull()
            handler.post {
                if (Build.VERSION.SDK_INT < 30 || frame == null || closed || boundary != generation || !CalibrationMode.current(session) ||
                    !reserveScreenshot(SystemClock.elapsedRealtime())) {
                    CalibrationMode.skip(session); busy = false; schedule(); return@post
                }
                try { service.takeScreenshot(Display.DEFAULT_DISPLAY, service.mainExecutor, object : AccessibilityService.TakeScreenshotCallback {
                    override fun onFailure(errorCode: Int) {
                        CalibrationMode.skip(session); busy = false; schedule()
                    }
                    override fun onSuccess(result: AccessibilityService.ScreenshotResult) {
                        try { worker.execute {
                            try {
                                if (!current(frame, session, generation)) { CalibrationMode.skip(session); return@execute }
                                val hardware = Bitmap.wrapHardwareBuffer(result.hardwareBuffer, result.colorSpace)
                                val bitmap = try { hardware?.copy(Bitmap.Config.ARGB_8888, false) } finally { hardware?.recycle() }
                                if (bitmap == null) CalibrationMode.skip(session)
                                else try {
                                    CalibrationQueue.submit(service, bitmap, frame.windows, frame.config,
                                        frame.observation.copy(calibrationCurrent = { current(frame, session, generation) })) {
                                        current(frame, session, generation)
                                    }
                                } finally { bitmap.recycle() }
                            } catch (_: Exception) { CalibrationMode.skip(session) }
                            finally { result.hardwareBuffer.close(); handler.post { busy = false; schedule() } }
                        } } catch (_: java.util.concurrent.RejectedExecutionException) {
                            result.hardwareBuffer.close(); busy = false; CalibrationMode.skip(session)
                        }
                    }
                }) } catch (_: Exception) { CalibrationMode.skip(session); busy = false; schedule() }
            }
        }
    }
    fun close() { closed = true; boundary++; handler.removeCallbacks(tick); worker.shutdown() }
}

class CalibrationFrameReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (CalibrationMode.status().active) CaptureAccessibilityService.instance?.captureCalibrationFrame()
    }
}
