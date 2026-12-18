package dev.mote.collector

import android.content.Context
import android.graphics.Bitmap
import androidx.work.*
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.File
import java.util.UUID
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit

internal class CalibrationSampleStore(private val directory: File, private val now: () -> Long = System::currentTimeMillis) {
    @Synchronized fun pending(): List<File> {
        val files = directory.listFiles().orEmpty().filter { it.isFile }
        files.filter { now() - it.lastModified() >= TTL_MS }.forEach { it.delete() }
        return files.filter { it.exists() && it.extension == "json" }.sortedBy { it.lastModified() }
    }
    @Synchronized fun enqueue(owner: String, body: JSONObject): Boolean {
        val bytes = JSONObject().put("owner", owner).put("body", body).toString().toByteArray(Charsets.UTF_8)
        if (bytes.size > MAX_SAMPLE_BYTES) return false
        val files = pending()
        if (files.size >= MAX_SAMPLES || files.sumOf { it.length() } + bytes.size > MAX_TOTAL_BYTES) return false
        check(directory.isDirectory || directory.mkdirs())
        val file = android.util.AtomicFile(File(directory, UUID.randomUUID().toString() + ".json"))
        val output = file.startWrite()
        try { output.write(bytes); file.finishWrite(output) }
        catch (error: Exception) { file.failWrite(output); throw error }
        return true
    }
    @Synchronized fun read(file: File, owner: String): JSONObject? {
        if (!file.exists() || file.length() > MAX_SAMPLE_BYTES || now() - file.lastModified() >= TTL_MS) { file.delete(); return null }
        val stored = runCatching { JSONObject(file.readText()) }.getOrNull()
        if (stored?.optString("owner") != owner) { file.delete(); return null }
        return stored.optJSONObject("body")
    }
    @Synchronized fun remove(file: File) { check(!file.exists() || file.delete()) }
    companion object {
        const val MAX_SAMPLE_BYTES = 4 * 1024 * 1024
        const val MAX_TOTAL_BYTES = 32L * 1024 * 1024
        const val MAX_SAMPLES = 32
        const val TTL_MS = 30 * 60 * 1000L
    }
}

internal object CalibrationQueue {
    private val io = ThreadPoolExecutor(1, 1, 0L, TimeUnit.MILLISECONDS, ArrayBlockingQueue<Runnable>(2))
    internal fun store(context: Context) = CalibrationSampleStore(File(context.noBackupFilesDir, "calibration-samples"))
    internal fun owner(context: Context, config: CollectorConfig): String =
        SourceRules.hash("${Settings(context).connectionGeneration()}:${config.server}:${config.connectionToken()}")

    fun submit(context: Context, bitmap: Bitmap, windows: WindowSnapshot, config: CollectorConfig,
               sample: CaptureObservation, current: () -> Boolean) {
        val session = sample.calibrationSession ?: return
        if (!CalibrationMode.current(session) || !sample.calibrationCurrent()) return
        val copy = bitmap.copy(Bitmap.Config.ARGB_8888, true) ?: return
        try { io.execute {
            try {
                val details = sample.rawMetadata ?: return@execute
                val tree = sample.nodes ?: return@execute
                if (!CalibrationMode.current(session) || (!sample.calibrationCurrent() || !current()) || !Settings(context).read().sameCaptureConfiguration(config)) return@execute
                if (!ImagePrivacy.applyOcrRegions(copy, tree)) return@execute
                ImagePrivacy.applyMasks(copy, Mask.parse(config.masks) + windows.imeMasks)
                if (CapturedFrame.isBlank(copy)) return@execute
                if (UploadGate.review(config.uploadGate) { tree.getJSONArray("nodes").toString() } != "allow") return@execute
                if (UploadGate.review(config.uploadGate) {
                        CaptureOcr(context).use { it.recognize(copy, config, windows.foreground) { current() && CalibrationMode.current(session) } }
                    } != "allow") return@execute
                val bytes = ByteArrayOutputStream().use { out ->
                    check(copy.compress(Bitmap.CompressFormat.WEBP_LOSSY, 75, out)); out.toByteArray()
                }
                if ((!sample.calibrationCurrent() || !current()) || !CalibrationMode.current(session)) return@execute
                val body = CalibrationSample(Settings(context).deviceId, windows.foreground ?: return@execute, details, bytes, sample.at).json()
                val accepted = CalibrationMode.record(session) {
                    if ((!sample.calibrationCurrent() || !current()) || !Settings(context).read().sameCaptureConfiguration(config)) false
                    else store(context).enqueue(owner(context, config), body)
                }
                if (accepted) schedule(context)
            } catch (_: Exception) { }
            finally { copy.recycle() }
        } } catch (_: java.util.concurrent.RejectedExecutionException) { copy.recycle() }
    }
    fun schedule(context: Context) {
        val request = OneTimeWorkRequestBuilder<CalibrationUploadWorker>()
            .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
            .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 10, TimeUnit.SECONDS).build()
        WorkManager.getInstance(context).enqueueUniqueWork("mote-calibration-upload", ExistingWorkPolicy.APPEND_OR_REPLACE, request)
    }
}

class CalibrationUploadWorker(context: Context, params: WorkerParameters) : Worker(context, params) {
    override fun doWork(): Result {
        val store = CalibrationQueue.store(applicationContext)
        if (store.pending().isEmpty()) return Result.success()
        val settings = Settings(applicationContext)
        val config = settings.read()
        if (ConnectionGuard.changing() || config.syncPaused || !config.hasSyncConnection()) return Result.retry()
        return try {
            val owner = CalibrationQueue.owner(applicationContext, config)
            val client = CentralAccess.requireClient(applicationContext)
            for (file in store.pending()) {
                if (isStopped || ConnectionGuard.changing() || CalibrationQueue.owner(applicationContext, settings.read()) != owner || settings.read().syncPaused) return Result.retry()
                val body = store.read(file, owner) ?: continue
                client.post(CalibrationSample.PATH, body)
                store.remove(file)
            }
            Result.success()
        } catch (_: Exception) { Result.retry() }
    }
}
