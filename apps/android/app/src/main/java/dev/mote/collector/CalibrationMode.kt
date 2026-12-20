package dev.mote.collector

import org.json.JSONObject
import java.time.Instant
import java.util.UUID
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit

internal data class CalibrationStatus(val active: Boolean, val frames: Int, val remainingMs: Long, val sessionId: Long,
                                      val uploaded: Int = 0, val pending: Int = 0, val skipped: Int = 0)

internal class CalibrationController(private val now: () -> Long) {
    private var deadline = 0L
    private var frames = 0
    private var uploaded = 0
    private var pending = 0
    private var skipped = 0
    private var session = java.util.concurrent.ThreadLocalRandom.current().nextLong(1L, Long.MAX_VALUE / 2)

    @Synchronized fun start(): Long {
        session++
        frames = 0
        uploaded = 0
        pending = 0
        skipped = 0
        deadline = now() + DURATION_MS
        return session
    }
    @Synchronized fun stop() { deadline = 0L }
    @Synchronized fun status(): CalibrationStatus {
        val remaining = (deadline - now()).coerceAtLeast(0L)
        return CalibrationStatus(deadline != 0L && remaining > 0L, frames, remaining, session, uploaded, pending, skipped)
    }
    @Synchronized fun current(id: Long): Boolean = status().active && session == id
    @Synchronized fun skip(id: Long) { if (session == id) skipped++ }
    @Synchronized fun uploaded(id: Long) {
        if (session == id) { uploaded++; pending = (pending - 1).coerceAtLeast(0) }
    }
    @Synchronized fun discarded(id: Long) {
        if (session == id) { skipped++; pending = (pending - 1).coerceAtLeast(0) }
    }
    @Synchronized fun record(id: Long, persist: () -> Boolean): Boolean {
        if (!current(id)) return false
        if (!persist()) return false
        frames++
        pending++
        return true
    }
    companion object { const val DURATION_MS = 5 * 60 * 1000L }
}

internal object CalibrationMode {
    private val controller = CalibrationController { android.os.SystemClock.elapsedRealtime() }
    private val timer = Executors.newSingleThreadScheduledExecutor { task -> Thread(task, "mote-calibration-expiry").apply { isDaemon = true } }
    private var expiry: ScheduledFuture<*>? = null
    @Synchronized fun start(): Long {
        expiry?.cancel(false)
        val id = controller.start()
        expiry = timer.schedule({ synchronized(this) {
            if (controller.status().sessionId == id) {
                controller.stop()
                CaptureAccessibilityService.instance?.refreshCalibrationSchedule()
            }
        } }, CalibrationController.DURATION_MS, TimeUnit.MILLISECONDS)
        CaptureAccessibilityService.instance?.refreshCalibrationSchedule()
        return id
    }
    @Synchronized fun stop() {
        expiry?.cancel(false); expiry = null; controller.stop()
        CaptureAccessibilityService.instance?.refreshCalibrationSchedule()
    }
    fun status() = controller.status()
    fun current(id: Long) = controller.current(id)
    fun skip(id: Long) = controller.skip(id)
    fun uploaded(id: Long) = controller.uploaded(id)
    fun discarded(id: Long) = controller.discarded(id)
    fun record(id: Long, persist: () -> Boolean) = controller.record(id, persist)
}

internal data class CalibrationSample(
    val deviceId: String,
    val packageName: String,
    val details: JSONObject,
    val screenshot: ByteArray?,
    val capturedAt: String = Instant.now().toString(),
    val sampleId: String = UUID.randomUUID().toString()
) {
    fun json(): JSONObject {
        val tree = details.getJSONObject("rawUiTree")
        require(tree.toString().toByteArray(Charsets.UTF_8).size <= RawUiTree.MAX_BYTES)
        require(deviceId.isNotBlank() && packageName.isNotBlank())
        for (key in listOf("screenWidth", "screenHeight", "densityDpi")) {
            val value = details.opt(key)
            val max = if (key == "densityDpi") 2000L else 32768L
            require(value is Int && value.toLong() in 1L..max || value is Long && value in 1L..max)
        }
        val json = JSONObject().put("sampleId", sampleId).put("capturedAt", capturedAt).put("deviceId", deviceId)
            .put("platform", "android").put("packageName", packageName)
            .put("screenWidth", details.getInt("screenWidth")).put("screenHeight", details.getInt("screenHeight"))
            .put("densityDpi", details.getInt("densityDpi")).put("rawUiTree", tree)
            .put("notes", "stage1-calibration")
        for ((key, maxLength) in listOf("activityName" to 1000, "appVersionName" to 200)) {
            (details.opt(key) as? String)?.takeIf { it.isNotBlank() && it.length <= maxLength }?.let { json.put(key, it) }
        }
        val code = details.opt("appVersionCode")
        if (code is Int && code >= 0 || code is Long && code in 0..9_007_199_254_740_991L) json.put("appVersionCode", code)
        screenshot?.takeIf { it.isNotEmpty() }?.let {
            json.put("screenshotMime", "image/webp")
            json.put("screenshotBase64", java.util.Base64.getEncoder().encodeToString(it))
        }
        return json
    }
    fun post(client: CentralUploadClient) = client.post(PATH, json())
    companion object { const val PATH = "/api/dev/calibration-samples" }
}
