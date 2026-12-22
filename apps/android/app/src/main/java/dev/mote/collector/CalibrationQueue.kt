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

/** Raw UI trees have a separate consent, expiry and Dev endpoint. They must never
 * enter the evidence batch. Their originals have a separate GC domain too. */
internal class CalibrationSampleStore(
    private val queue: SyncQueueStore, private val blobs: SyncBlobStore,
    private val discarded: (Long) -> Unit = {}, private val now: () -> Long = System::currentTimeMillis,
) {
    internal data class Sample(val id: String, val session: Long, val hash: String?, val created: Long)
    private val db get() = queue.db
    private fun discard(sample: Sample) {
        remove(sample)
        discarded(sample.session)
    }

    fun pending(): List<Sample> = synchronized(queue.writer) {
        val rows = db.rawQuery("SELECT id,session,hash,created FROM calibration_samples ORDER BY created,rowid",null).use { c ->
            buildList { while (c.moveToNext()) add(Sample(c.getString(0),c.getLong(1),c.getString(2),c.getLong(3))) }
        }
        rows.filter { sample ->
            val expired = now() - sample.created >= TTL_MS
            if (expired) discard(sample)
            !expired
        }
    }

    fun enqueue(owner: String, body: JSONObject, session: Long = 0, screenshot: ByteArray? = null): Boolean {
        require(!body.has("screenshotBase64"))
        val json = body.toString()
        val size = json.toByteArray().size + 4L * (((screenshot?.size ?: 0) + 2) / 3)
        if (size > MAX_SAMPLE_BYTES) return false
        fun insert(hash: String?, publish: () -> Unit) = synchronized(queue.writer) {
            if (pending().size >= MAX_SAMPLES) return@synchronized false
            val total = db.compileStatement("SELECT coalesce(sum(bytes),0) FROM calibration_samples").use { it.simpleQueryForLong() }
            if (total + size > MAX_TOTAL_BYTES) return@synchronized false
            publish()
            db.execSQL("INSERT INTO calibration_samples VALUES(?,?,?,?,?,?,?)",
                arrayOf<Any?>(UUID.randomUUID().toString(),owner,session,now(),json,hash,size))
            true
        }
        return if (screenshot == null) insert(null) {}
        else blobs.stage(screenshot.inputStream()) { meta,_,publish -> insert(meta.sha256,publish) }
    }

    fun read(sample: Sample, owner: String): JSONObject? {
        val body = db.rawQuery("SELECT body FROM calibration_samples WHERE id=? AND owner=?",arrayOf(sample.id,owner))
            .use { if (it.moveToFirst()) JSONObject(it.getString(0)) else null }
        if (body == null || now() - sample.created >= TTL_MS) { discard(sample); return null }
        sample.hash?.let { hash ->
            if (!blobs.exists(hash)) { discard(sample); return null }
            body.put("screenshotMime", "image/webp").put("screenshotBase64", java.util.Base64.getEncoder().encodeToString(blobs.fileFor(hash).readBytes()))
        }
        return body
    }
    fun remove(sample: Sample) = synchronized(queue.writer) {
        db.delete("calibration_samples","id=?",arrayOf(sample.id))
        sample.hash?.let { hash ->
            db.compileStatement("SELECT count(*) FROM calibration_samples WHERE hash=?").use {
                it.bindString(1,hash)
                if (it.simpleQueryForLong() == 0L) blobs.delete(hash)
            }
        }
    }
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
    internal fun store(context: Context) = CalibrationSampleStore(SyncQueueStore.get(context),
        SyncBlobStore(File(context.noBackupFilesDir, "calibration_blobs")),
        discarded = { session -> drainExecutor.execute { CalibrationMode.discarded(session) } })
    internal fun owner(context: Context, config: CollectorConfig): String =
        SourceRules.hash("${Settings(context).connectionGeneration()}:${config.server}:${config.connectionToken()}")

    fun submit(context: Context, bitmap: Bitmap, windows: WindowSnapshot, config: CollectorConfig,
               sample: CaptureObservation, current: () -> Boolean) {
        val session = sample.calibrationSession ?: return
        if (android.os.Build.VERSION.SDK_INT < 30 || !CalibrationMode.current(session) || !sample.calibrationCurrent()) { CalibrationMode.skip(session); return }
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
                val body = CalibrationSample(Settings(context).deviceId, windows.foreground ?: return@execute, details, sample.at).json()
                accepted = CalibrationMode.record(session) {
                    if ((!sample.calibrationCurrent() || !current()) || !Settings(context).read().sameCaptureConfiguration(config)) false
                    else store(context).enqueue(owner(context, config), body, session, bytes)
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
                run {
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
                val session = file.session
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
