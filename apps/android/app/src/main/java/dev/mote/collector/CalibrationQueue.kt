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

internal class CalibrationSampleStore(private val directory: File, private val discarded: (Long) -> Unit = {},
                                      private val now: () -> Long = System::currentTimeMillis) {
    private fun discard(file: File) {
        val session = session(file)
        if (file.delete()) discarded(session)
    }
    @Synchronized fun pending(): List<File> {
        val files = directory.listFiles().orEmpty().filter { it.isFile }
        files.filter { now() - it.lastModified() >= TTL_MS }.forEach(::discard)
        return files.filter { it.exists() && it.extension == "json" }.sortedBy { it.lastModified() }
    }
    @Synchronized fun enqueue(owner: String, body: JSONObject, session: Long = 0): Boolean {
        val bytes = JSONObject().put("owner", owner).put("session", session).put("body", body).toString().toByteArray(Charsets.UTF_8)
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
        if (!file.exists() || file.length() > MAX_SAMPLE_BYTES || now() - file.lastModified() >= TTL_MS) { discard(file); return null }
        val stored = runCatching { JSONObject(file.readText()) }.getOrNull()
        if (stored?.optString("owner") != owner) { discard(file); return null }
        return stored.optJSONObject("body")
    }
    @Synchronized fun session(file: File): Long = runCatching { JSONObject(file.readText()).optLong("session") }.getOrDefault(0L)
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
    private val drainGate = java.util.concurrent.locks.ReentrantLock()
    private val drainExecutor = java.util.concurrent.Executors.newSingleThreadScheduledExecutor()
    private val retryScheduled = java.util.concurrent.atomic.AtomicBoolean()
    private val pump = CoalescingDispatcher<Context>(drainExecutor, { _, next -> next }) { context ->
        if (!drain(context) && store(context).pending().isNotEmpty() && retryScheduled.compareAndSet(false, true)) {
            drainExecutor.schedule({ retryScheduled.set(false); schedule(context) }, 10, TimeUnit.SECONDS)
        }
    }
    internal fun store(context: Context) = CalibrationSampleStore(File(context.noBackupFilesDir, "calibration-samples"),
        discarded = { session -> drainExecutor.execute { CalibrationMode.discarded(session) } })
    internal fun owner(context: Context, config: CollectorConfig): String =
        SourceRules.hash("${Settings(context).connectionGeneration()}:${config.server}:${config.connectionToken()}")

    fun submit(context: Context, bitmap: Bitmap, windows: WindowSnapshot, config: CollectorConfig,
               sample: CaptureObservation, current: () -> Boolean) {
        val session = sample.calibrationSession ?: return
        if (!CalibrationMode.current(session) || !sample.calibrationCurrent()) { CalibrationMode.skip(session); return }
        val copy = bitmap.copy(Bitmap.Config.ARGB_8888, true) ?: run { CalibrationMode.skip(session); return }
        try { io.execute {
            var accepted = false
            try {
                val details = sample.rawMetadata ?: return@execute
                val tree = sample.nodes ?: return@execute
                if (!CalibrationMode.current(session) || (!sample.calibrationCurrent() || !current()) || !Settings(context).read().sameCaptureConfiguration(config)) return@execute
                if (!ImagePrivacy.applyOcrRegions(copy, tree)) return@execute
                ImagePrivacy.applyMasks(copy, Mask.parse(config.masks) + windows.imeMasks)
                if (CapturedFrame.isBlank(copy)) return@execute
                if (UploadGate.review(config.uploadGate) { tree.getJSONArray("nodes").toString() } != "allow") return@execute
                val bytes = ByteArrayOutputStream().use { out ->
                    check(copy.compress(Bitmap.CompressFormat.WEBP_LOSSY, 75, out)); out.toByteArray()
                }
                if ((!sample.calibrationCurrent() || !current()) || !CalibrationMode.current(session)) return@execute
                val body = CalibrationSample(Settings(context).deviceId, windows.foreground ?: return@execute, details, bytes, sample.at).json()
                accepted = CalibrationMode.record(session) {
                    if ((!sample.calibrationCurrent() || !current()) || !Settings(context).read().sameCaptureConfiguration(config)) false
                    else store(context).enqueue(owner(context, config), body, session)
                }
                if (accepted) schedule(context)
            } catch (_: Exception) { }
            finally { if (!accepted) CalibrationMode.skip(session); copy.recycle() }
        } } catch (_: java.util.concurrent.RejectedExecutionException) { CalibrationMode.skip(session); copy.recycle() }
    }
    fun schedule(context: Context) {
        val request = OneTimeWorkRequestBuilder<CalibrationUploadWorker>()
            .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
            .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 10, TimeUnit.SECONDS).build()
        WorkManager.getInstance(context).enqueueUniqueWork("mote-calibration-upload", ExistingWorkPolicy.KEEP, request)
        pump.submit(context.applicationContext)
    }
    internal fun drain(context: Context, stopped: () -> Boolean = { false }): Boolean {
        if (!drainGate.tryLock()) return false
        return try {
            val settings = Settings(context)
            val config = settings.read()
            if (ConnectionGuard.changing() || config.syncPaused || !config.hasSyncConnection()) return false
            val owner = owner(context, config)
            val lease = ConnectionLease(context, config)
            val store = store(context)
            val client = CentralAccess.requireClient(context)
            CalibrationDrainer.clear(store, owner, {
                !stopped() && !ConnectionGuard.changing() && owner(context, settings.read()) == owner && !settings.read().syncPaused
            }, { body ->
                UploadBudget.background {
                    lease.requireCurrent()
                    check(!stopped() && !settings.read().syncPaused)
                    client.post(CalibrationSample.PATH, body)
                }
            }, CalibrationMode::uploaded)
        } catch (_: Exception) { false }
        finally { drainGate.unlock() }
    }
}

internal object CalibrationDrainer {
    fun clear(store: CalibrationSampleStore, owner: String, current: () -> Boolean,
              post: (JSONObject) -> Unit, uploaded: (Long) -> Unit): Boolean {
        while (true) {
            if (!current()) return false
            val files = store.pending()
            if (files.isEmpty()) return true
            for (file in files) {
                if (!current()) return false
                val body = store.read(file, owner) ?: continue
                val session = store.session(file)
                post(body)
                store.remove(file)
                uploaded(session)
            }
        }
    }
}

class CalibrationUploadWorker(context: Context, params: WorkerParameters) : Worker(context, params) {
    override fun doWork(): Result = if (CalibrationQueue.drain(applicationContext) { isStopped }) Result.success() else Result.retry()
}
