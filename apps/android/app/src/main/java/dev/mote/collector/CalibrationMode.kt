package dev.mote.collector

import org.json.JSONObject
import java.time.Instant
import java.util.UUID
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit

internal data class CalibrationStatus(val active: Boolean, val frames: Int, val remainingMs: Long, val sessionId: Long)

internal class CalibrationController(private val now: () -> Long) {
    private var deadline = 0L
    private var frames = 0
    private var session = 0L

    @Synchronized fun start(): Long {
        session++
        frames = 0
        deadline = now() + DURATION_MS
        return session
    }
    @Synchronized fun stop() { deadline = 0L; session++ }
    @Synchronized fun status(): CalibrationStatus {
        val remaining = (deadline - now()).coerceAtLeast(0L)
        return CalibrationStatus(deadline != 0L && remaining > 0L, frames, remaining, session)
    }
    @Synchronized fun current(id: Long): Boolean = status().active && session == id
    @Synchronized fun record(id: Long, persist: () -> Boolean): Boolean {
        if (!current(id) || !persist()) return false
        frames++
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
        expiry = timer.schedule({ synchronized(this) { if (controller.status().sessionId == id) controller.stop() } }, CalibrationController.DURATION_MS, TimeUnit.MILLISECONDS)
        CaptureAccessibilityService.instance?.refreshSchedule()
        return id
    }
    @Synchronized fun stop() { expiry?.cancel(false); expiry = null; controller.stop() }
    fun status() = controller.status()
    fun current(id: Long) = controller.current(id)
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
        val json = JSONObject().put("sampleId", sampleId).put("capturedAt", capturedAt).put("deviceId", deviceId)
            .put("platform", "android").put("packageName", packageName)
            .put("screenWidth", details.getInt("screenWidth")).put("screenHeight", details.getInt("screenHeight"))
            .put("densityDpi", details.getInt("densityDpi")).put("rawUiTree", tree)
            .put("notes", "stage1-calibration")
        for (key in listOf("activityName", "appVersionName", "appVersionCode")) {
            if (details.has(key)) json.put(key, details.get(key))
        }
        screenshot?.takeIf { it.isNotEmpty() }?.let {
            json.put("screenshotMime", "image/webp")
            json.put("screenshotBase64", java.util.Base64.getEncoder().encodeToString(it))
        }
        return json
    }
    fun post(client: CentralUploadClient) = client.post(PATH, json())
    companion object { const val PATH = "/api/dev/calibration-samples" }
}
