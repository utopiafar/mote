package dev.mote.collector

import android.app.usage.UsageEvents
import android.app.usage.UsageStatsManager
import android.content.Context
import android.os.Build
import android.os.SystemClock
import android.provider.Settings as AndroidSettings
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.Worker
import androidx.work.WorkerParameters
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.time.Instant
import java.util.UUID
import java.util.concurrent.TimeUnit
import kotlin.math.abs

internal data class UsageEventSample(val timestampMs: Long, val eventType: Int, val packageName: String, val className: String = "")

internal data class UsageClockSnapshot(val wallMs: Long, val elapsedMs: Long, val bootId: String)

internal data class UsageDurationSlice(val appId: String, val startMs: Long, val endMs: Long) {
    val durationMs: Long get() = endMs - startMs
}

/** One closed foreground interval chunk (<= 6h span, contiguous <= 5-min samples) mapped 1:1 to a deterministic activity record. */
internal data class UsageDurationRecord(val appId: String, val slices: List<UsageDurationSlice>) {
    val startMs: Long get() = slices.first().startMs
    val endMs: Long get() = slices.last().endMs
    val totalDurationMs: Long get() = slices.sumOf { it.durationMs }
}

internal data class UsageDurationState(
    val checkpointMs: Long = 0L,
    val consentFloorMs: Long = 0L,
    val openAppId: String? = null,
    val openClassName: String? = null,
    val openStartedAtMs: Long? = null,
    val lastBootId: String = "",
    val lastWallMs: Long = 0L,
    val lastElapsedMs: Long = 0L,
    val pausedSinceMs: Long? = null,
    val policyStamp: String = "",
    val recentEventKeys: List<String> = emptyList()
) {
    fun toJson(): JSONObject = JSONObject()
        .put("version", 1)
        .put("checkpointMs", checkpointMs)
        .put("consentFloorMs", consentFloorMs)
        .put("openAppId", openAppId ?: JSONObject.NULL)
        .put("openClassName", openClassName ?: JSONObject.NULL)
        .put("openStartedAtMs", openStartedAtMs ?: JSONObject.NULL)
        .put("lastBootId", lastBootId)
        .put("lastWallMs", lastWallMs)
        .put("lastElapsedMs", lastElapsedMs)
        .put("pausedSinceMs", pausedSinceMs ?: JSONObject.NULL)
        .put("policyStamp", policyStamp)
        .put("recentEventKeys", JSONArray(recentEventKeys))

    companion object {
        fun fromJson(json: JSONObject): UsageDurationState {
            val keys = json.optJSONArray("recentEventKeys")
            val recent = if (keys != null) (0 until keys.length()).mapNotNull { keys.optString(it).takeIf(String::isNotEmpty) } else emptyList()
            val checkpoint = json.optLong("checkpointMs", 0L)
            return UsageDurationState(
                checkpointMs = checkpoint,
                consentFloorMs = json.optLong("consentFloorMs", checkpoint),
                openAppId = if (json.isNull("openAppId")) null else json.optString("openAppId").takeIf(String::isNotBlank),
                openClassName = if (json.isNull("openClassName")) null else json.optString("openClassName").takeIf(String::isNotBlank),
                openStartedAtMs = if (json.isNull("openStartedAtMs")) null else json.optLong("openStartedAtMs", -1L).takeIf { it > 0L },
                lastBootId = json.optString("lastBootId", ""),
                lastWallMs = json.optLong("lastWallMs", 0L),
                lastElapsedMs = json.optLong("lastElapsedMs", 0L),
                pausedSinceMs = if (json.isNull("pausedSinceMs")) null else json.optLong("pausedSinceMs", -1L).takeIf { it > 0L },
                policyStamp = json.optString("policyStamp", ""),
                recentEventKeys = recent
            )
        }
    }
}

internal data class UsageDurationStep(
    val records: List<UsageDurationRecord>,
    val nextState: UsageDurationState,
    val retentionGap: Boolean = false
) {
    val slices: List<UsageDurationSlice> get() = records.flatMap { it.slices }
}

/**
 * Pure durable state machine for UsageStatsManager event pairing.
 * Handles multi-resume (non-overlapping), pause watermark advancement, reboot/clock-jump
 * discontinuity pruning, 24h retention-gap handling, and equal-timestamp idempotency.
 */
internal object UsageDurationEngine {
    const val MAX_QUERY_WINDOW_MS = 24L * 60L * 60L * 1000L
    const val OVERLAP_MS = 2_000L
    const val MAX_SLICE_MS = 300_000L
    const val MAX_SERIES_SPAN_MS = 21_600_000L
    const val MAX_SERIES_SAMPLES = 720
    const val CLOCK_SKEW_TOLERANCE_MS = 5_000L
    const val MAX_RECENT_KEYS = 512

    // Stable Android UsageEvents.Event constants (avoids hard runtime dependency in JVM tests).
    const val EVENT_ACTIVITY_RESUMED = 1
    const val EVENT_ACTIVITY_PAUSED = 2
    const val EVENT_SCREEN_NON_INTERACTIVE = 16
    const val EVENT_KEYGUARD_SHOWN = 17
    const val EVENT_ACTIVITY_STOPPED = 23
    const val EVENT_DEVICE_SHUTDOWN = 26
    const val EVENT_DEVICE_STARTUP = 27

    fun markPaused(state: UsageDurationState, clock: UsageClockSnapshot): UsageDurationState = state.copy(
        openAppId = null,
        openClassName = null,
        openStartedAtMs = null,
        pausedSinceMs = state.pausedSinceMs ?: clock.wallMs,
        lastBootId = clock.bootId,
        lastWallMs = clock.wallMs,
        lastElapsedMs = clock.elapsedMs
    )

    /** Permission revocation establishes a pause boundary so re-granting later never backfills the revoked period. */
    fun markPermissionLost(state: UsageDurationState, clock: UsageClockSnapshot): UsageDurationState = markPaused(state, clock)

    fun policyStamp(config: CollectorConfig): String = SourceRules.hash(
        "${config.durationCollectionEnabled}|${config.durationScopeMode}|${AppScopePolicy.formatPackages(AppScopePolicy.parsePackages(config.durationPackages))}"
    )

    fun queryBounds(state: UsageDurationState, clock: UsageClockSnapshot, currentPolicyStamp: String = state.policyStamp): Pair<Long, Long>? {
        if (state.checkpointMs <= 0L || state.pausedSinceMs != null) return null
        if (state.policyStamp.isNotEmpty() && currentPolicyStamp.isNotEmpty() && state.policyStamp != currentPolicyStamp) return null
        val end = clock.wallMs
        val start = maxOf(state.consentFloorMs, maxOf(0L, maxOf(state.checkpointMs - OVERLAP_MS, end - MAX_QUERY_WINDOW_MS)))
        if (end <= start) return null
        return start to end
    }

    fun process(
        previous: UsageDurationState,
        events: List<UsageEventSample>,
        clock: UsageClockSnapshot,
        currentPolicyStamp: String = previous.policyStamp,
        allowsApp: (String) -> Boolean
    ): UsageDurationStep {
        val now = clock.wallMs
        val policyChanged = previous.policyStamp.isNotEmpty() && currentPolicyStamp.isNotEmpty() && previous.policyStamp != currentPolicyStamp
        // First run, resuming after pause/permission loss, or after a duration policy change:
        // advance both checkpoint and independent consentFloorMs forward so the 2s overlap query
        // can NEVER reach events prior to authorization.
        if (previous.checkpointMs <= 0L || previous.pausedSinceMs != null || policyChanged) {
            val nextCheckpoint = maxOf(previous.checkpointMs, now)
            val nextConsentFloor = maxOf(previous.consentFloorMs, now)
            return UsageDurationStep(
                records = emptyList(),
                nextState = UsageDurationState(
                    checkpointMs = nextCheckpoint,
                    consentFloorMs = nextConsentFloor,
                    openAppId = null,
                    openClassName = null,
                    openStartedAtMs = null,
                    lastBootId = clock.bootId,
                    lastWallMs = now,
                    lastElapsedMs = clock.elapsedMs,
                    pausedSinceMs = null,
                    policyStamp = currentPolicyStamp,
                    recentEventKeys = emptyList()
                )
            )
        }

        var openApp = previous.openAppId
        var openClass = previous.openClassName
        var openStart = previous.openStartedAtMs
        var retentionGap = false

        val rebooted = previous.lastBootId.isNotEmpty() && clock.bootId.isNotEmpty() && previous.lastBootId != clock.bootId
        val clockDiscontinuous = previous.lastWallMs > 0L && (
            clock.elapsedMs < previous.lastElapsedMs ||
                now < previous.lastWallMs ||
                abs((now - previous.lastWallMs) - (clock.elapsedMs - previous.lastElapsedMs)) > CLOCK_SKEW_TOLERANCE_MS
            )
        if (rebooted || clockDiscontinuous) {
            openApp = null
            openClass = null
            openStart = null
        }

        val windowStart = maxOf(0L, now - MAX_QUERY_WINDOW_MS)
        if (previous.checkpointMs < windowStart) {
            retentionGap = true
            openApp = null
            openClass = null
            openStart = null
        }

        val effectiveConsentFloor = if (clockDiscontinuous && now < previous.consentFloorMs) now else previous.consentFloorMs
        val eventLowerBound = maxOf(windowStart, effectiveConsentFloor)
        val seenKeys = linkedSetOf<String>().apply { addAll(previous.recentEventKeys) }
        val emitted = mutableListOf<UsageDurationRecord>()
        val baselineCheckpoint = if (clockDiscontinuous && now < previous.checkpointMs) now else previous.checkpointMs

        // Keep interval boundaries anchored to original event timestamps (never shifted by sliding windowStart)
        // so crash replay with a slightly later clock generates identical deterministic UUIDs, while
        // strictly refusing any interval starting before effectiveConsentFloor.
        fun emitInterval(appId: String, rawStart: Long, rawEnd: Long) {
            if (rawStart < effectiveConsentFloor) return
            val start = rawStart
            val end = minOf(rawEnd, now)
            if (end <= start || !allowsApp(appId)) return
            var cursor = start
            val currentChunk = mutableListOf<UsageDurationSlice>()
            fun flushChunk() {
                if (currentChunk.isNotEmpty()) {
                    emitted += UsageDurationRecord(appId, currentChunk.toList())
                    currentChunk.clear()
                }
            }
            while (cursor < end) {
                val sliceEnd = minOf(cursor + MAX_SLICE_MS, end)
                val firstEnd = currentChunk.firstOrNull()?.endMs
                if (firstEnd != null && (sliceEnd - firstEnd > MAX_SERIES_SPAN_MS || currentChunk.size >= MAX_SERIES_SAMPLES)) {
                    flushChunk()
                }
                currentChunk += UsageDurationSlice(appId, cursor, sliceEnd)
                cursor = sliceEnd
            }
            flushChunk()
        }

        val sorted = events
            .filter { it.timestampMs in eventLowerBound..now }
            .sortedWith(compareBy<UsageEventSample> { it.timestampMs }.thenBy { it.eventType }.thenBy { it.packageName }.thenBy { it.className })

        for (event in sorted) {
            val key = "${event.timestampMs}|${event.eventType}|${event.packageName}|${event.className}"
            if (!seenKeys.add(key)) continue

            when (event.eventType) {
                EVENT_ACTIVITY_RESUMED -> {
                    val pkg = event.packageName
                    if (pkg.isBlank()) continue
                    if (openApp != null && openStart != null && event.timestampMs > openStart) {
                        // Same-package Activity transition keeps continuous app interval; switch closes prior app.
                        if (openApp == pkg) {
                            openClass = event.className.ifBlank { openClass }
                            continue
                        }
                        emitInterval(openApp, openStart, event.timestampMs)
                    }
                    openApp = pkg
                    openClass = event.className.takeIf(String::isNotBlank)
                    openStart = event.timestampMs
                }
                EVENT_ACTIVITY_PAUSED, EVENT_ACTIVITY_STOPPED -> {
                    val pkg = event.packageName
                    val classMatches = openClass.isNullOrBlank() || event.className.isBlank() || event.className == openClass
                    if (openApp == pkg && classMatches && openStart != null && event.timestampMs > openStart) {
                        emitInterval(openApp, openStart, event.timestampMs)
                        openApp = null
                        openClass = null
                        openStart = null
                    }
                }
                EVENT_SCREEN_NON_INTERACTIVE, EVENT_KEYGUARD_SHOWN, EVENT_DEVICE_SHUTDOWN -> {
                    if (openApp != null && openStart != null && event.timestampMs > openStart) {
                        emitInterval(openApp, openStart, event.timestampMs)
                    }
                    openApp = null
                    openClass = null
                    openStart = null
                }
                EVENT_DEVICE_STARTUP -> {
                    // Never bridge across boot.
                    openApp = null
                    openClass = null
                    openStart = null
                }
            }
        }

        val trimmedKeys = if (seenKeys.size > MAX_RECENT_KEYS) {
            seenKeys.toList().takeLast(MAX_RECENT_KEYS)
        } else {
            seenKeys.toList()
        }

        val nextState = UsageDurationState(
            checkpointMs = maxOf(baselineCheckpoint, now),
            consentFloorMs = effectiveConsentFloor,
            openAppId = openApp,
            openClassName = openClass,
            openStartedAtMs = openStart,
            lastBootId = clock.bootId,
            lastWallMs = now,
            lastElapsedMs = clock.elapsedMs,
            pausedSinceMs = null,
            policyStamp = currentPolicyStamp,
            recentEventKeys = trimmedKeys
        )
        return UsageDurationStep(emitted, nextState, retentionGap)
    }

    /** Deterministic event UUID & pre-grouped stateSeries payload so crash replay between enqueue and state commit is strictly idempotent. */
    fun buildEvent(
        record: UsageDurationRecord,
        deviceId: String,
        deviceName: String,
        appName: String
    ): JSONObject {
        val first = record.slices.first()
        val id = UUID.nameUUIDFromBytes(
            "mote:usage_stats:v1:$deviceId:${record.appId}:${record.startMs}:${record.endMs}".toByteArray(Charsets.UTF_8)
        ).toString()
        val capturedAt = Instant.ofEpochMilli(first.endMs).toString()
        val samples = JSONArray()
        for (slice in record.slices) {
            samples.put(JSONObject().put("at", Instant.ofEpochMilli(slice.endMs).toString()).put("durationMs", slice.durationMs))
        }
        return JSONObject()
            .put("id", id)
            .put("deviceId", deviceId)
            .put("deviceName", deviceName)
            .put("platform", "android")
            .put("capturedAt", capturedAt)
            .put("durationMs", first.durationMs)
            .put("appId", record.appId.take(300))
            .put("appName", appName.ifBlank { record.appId }.take(200))
            .put("source", "activity")
            .put("stateSeries", JSONObject().put("version", 1).put("samples", samples))
            .put("privacy", JSONObject().put("excluded", false).put("redacted", false).put("mode", "none").put("collection", "activity"))
            .put("metadata", JSONObject().put("version", 1).put("observedAt", capturedAt)
                .put("collector", JSONObject().put("method", "usage_stats")))
    }
}

/** Atomic persistence for UsageDurationState (tmp + fsync + atomic rename). */
internal class UsageDurationStore(private val file: File) {
    fun read(): UsageDurationState {
        if (!file.isFile) return UsageDurationState()
        return runCatching { UsageDurationState.fromJson(JSONObject(file.readText(Charsets.UTF_8))) }
            .getOrDefault(UsageDurationState())
    }

    fun write(state: UsageDurationState) {
        val parent = file.parentFile
        if (parent != null && !parent.exists()) parent.mkdirs()
        val tmp = File(file.parentFile, "${file.name}.tmp")
        val bytes = state.toJson().toString().toByteArray(Charsets.UTF_8)
        FileOutputStream(tmp).use { out ->
            out.write(bytes)
            out.fd.sync()
        }
        check(tmp.renameTo(file) || (file.delete() && tmp.renameTo(file))) { "Unable to persist usage duration state" }
    }
}

object UsageDurationCollector {
    const val UNIQUE_WORK_NAME = "mote-usage-duration"
    private val lock = Any()

    internal fun bootId(context: Context): String {
        val bootCount = runCatching {
            AndroidSettings.Global.getInt(context.contentResolver, AndroidSettings.Global.BOOT_COUNT, -1)
        }.getOrDefault(-1)
        return if (bootCount >= 0) "boot:$bootCount" else "boot:${Build.TIME}"
    }

    private fun stateStore(context: Context): UsageDurationStore =
        UsageDurationStore(File(context.applicationContext.noBackupFilesDir, "usage-duration-state.json"))

    fun schedule(context: Context, settings: Settings = Settings(context), config: CollectorConfig = settings.read()) {
        val app = context.applicationContext
        val work = WorkManager.getInstance(app)
        if (!settings.enabled || !config.durationCollectionEnabled) {
            work.cancelUniqueWork(UNIQUE_WORK_NAME)
            recordPause(app)
            return
        }
        val request = PeriodicWorkRequestBuilder<UsageDurationWorker>(30, TimeUnit.MINUTES).build()
        work.enqueueUniquePeriodicWork(UNIQUE_WORK_NAME, ExistingPeriodicWorkPolicy.UPDATE, request)
    }

    fun recordPause(context: Context) {
        synchronized(lock) {
            val app = context.applicationContext
            val store = stateStore(app)
            val clock = UsageClockSnapshot(System.currentTimeMillis(), SystemClock.elapsedRealtime(), bootId(app))
            runCatching { store.write(UsageDurationEngine.markPaused(store.read(), clock)) }
        }
    }

    /** Establishes a fresh forward watermark when duration scope/enablement changes so newly allowed apps never backfill pre-consent history. */
    fun recordPolicyChange(context: Context, config: CollectorConfig) {
        synchronized(lock) {
            val app = context.applicationContext
            val store = stateStore(app)
            val clock = UsageClockSnapshot(System.currentTimeMillis(), SystemClock.elapsedRealtime(), bootId(app))
            val current = store.read()
            val stamp = UsageDurationEngine.policyStamp(config)
            if (current.policyStamp != stamp) {
                runCatching {
                    store.write(current.copy(
                        checkpointMs = maxOf(current.checkpointMs, clock.wallMs),
                        consentFloorMs = maxOf(current.consentFloorMs, clock.wallMs),
                        openAppId = null,
                        openClassName = null,
                        openStartedAtMs = null,
                        lastBootId = clock.bootId,
                        lastWallMs = clock.wallMs,
                        lastElapsedMs = clock.elapsedMs,
                        pausedSinceMs = if (config.durationCollectionEnabled) null else clock.wallMs,
                        policyStamp = stamp,
                        recentEventKeys = emptyList()
                    ))
                }
            }
        }
    }

    /** Serialized incremental poll. Enqueues all deterministic slices BEFORE advancing state checkpoint. */
    fun sync(context: Context): Int = synchronized(lock) {
        val app = context.applicationContext
        if (QueueStorage.recovering || ConnectionGuard.changing()) return 0
        var enqueued = 0
        ConnectionGuard.sync {
            val settings = Settings(app)
            val config = settings.read()
            val store = stateStore(app)
            val clock = UsageClockSnapshot(System.currentTimeMillis(), SystemClock.elapsedRealtime(), bootId(app))
            if (!settings.enabled || !config.durationCollectionEnabled) {
                store.write(UsageDurationEngine.markPaused(store.read(), clock))
                return@sync
            }
            if (!ForegroundApps.usageAllowed(app)) {
                store.write(UsageDurationEngine.markPermissionLost(store.read(), clock))
                return@sync
            }
            val current = store.read()
            val stamp = UsageDurationEngine.policyStamp(config)
            val bounds = UsageDurationEngine.queryBounds(current, clock, stamp)
            val samples = if (bounds != null) queryUsageEvents(app, bounds.first, bounds.second) else emptyList()
            val step = UsageDurationEngine.process(current, samples, clock, stamp) { pkg ->
                CapturePolicies.allowsDuration(pkg, config)
            }
            val queue = app.queue()
            val deviceId = settings.deviceId
            for (record in step.records) {
                if (!settings.enabled || ConnectionGuard.changing() || !settings.read().sameCaptureConfiguration(config)) {
                    return@sync
                }
                val event = UsageDurationEngine.buildEvent(
                    record = record,
                    deviceId = deviceId,
                    deviceName = config.deviceName,
                    appName = CollectorMetadata.appName(app, record.appId)
                )
                queue.enqueue(event, null)
                enqueued++
            }
            // Commit checkpoint ONLY AFTER all records are durably enqueued.
            store.write(step.nextState)
            if (enqueued > 0) {
                settings.captured(Instant.ofEpochMilli(step.records.last().endMs).toString())
                UploadWorker.schedule(app, config)
            }
        }
        enqueued
    }

    private fun queryUsageEvents(context: Context, startMs: Long, endMs: Long): List<UsageEventSample> {
        val manager = context.getSystemService(UsageStatsManager::class.java) ?: return emptyList()
        val raw = runCatching { manager.queryEvents(startMs, endMs) }.getOrNull() ?: return emptyList()
        val result = mutableListOf<UsageEventSample>()
        val event = UsageEvents.Event()
        while (raw.hasNextEvent()) {
            raw.getNextEvent(event)
            result += UsageEventSample(event.timeStamp, event.eventType, event.packageName.orEmpty(), event.className.orEmpty())
        }
        return result
    }
}

class UsageDurationWorker(context: Context, params: WorkerParameters) : Worker(context, params) {
    override fun doWork(): Result {
        return runCatching {
            UsageDurationCollector.sync(applicationContext)
            Result.success()
        }.getOrElse { Result.retry() }
    }
}
