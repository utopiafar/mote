package dev.mote.collector

import android.Manifest
import android.app.usage.UsageEvents
import android.app.usage.UsageStatsManager
import android.content.ContentUris
import android.content.Context
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.net.Uri
import android.os.Build
import android.os.CancellationSignal
import android.provider.MediaStore
import androidx.work.*
import org.json.JSONObject
import java.io.InputStream
import java.security.MessageDigest
import java.time.Instant
import java.util.UUID
import java.util.concurrent.TimeUnit

internal enum class MediaAccessLevel { FULL, PARTIAL_USER_SELECTED, DENIED }

/** API 29-36 photo library permission helper distinguishing full vs API 34+ partial access. */
internal object MediaAlbumPermissions {
    fun evaluate(
        sdkInt: Int,
        readExternalGranted: Boolean,
        readMediaImagesGranted: Boolean,
        readVisualUserSelectedGranted: Boolean
    ): MediaAccessLevel = when {
        sdkInt >= 34 -> when {
            readMediaImagesGranted -> MediaAccessLevel.FULL
            readVisualUserSelectedGranted -> MediaAccessLevel.PARTIAL_USER_SELECTED
            else -> MediaAccessLevel.DENIED
        }
        sdkInt == 33 -> if (readMediaImagesGranted) MediaAccessLevel.FULL else MediaAccessLevel.DENIED
        else -> if (readExternalGranted) MediaAccessLevel.FULL else MediaAccessLevel.DENIED
    }

    fun accessLevel(context: Context): MediaAccessLevel = evaluate(
        sdkInt = Build.VERSION.SDK_INT,
        readExternalGranted = context.checkSelfPermission(Manifest.permission.READ_EXTERNAL_STORAGE) == PackageManager.PERMISSION_GRANTED,
        readMediaImagesGranted = Build.VERSION.SDK_INT >= 33 && context.checkSelfPermission(Manifest.permission.READ_MEDIA_IMAGES) == PackageManager.PERMISSION_GRANTED,
        readVisualUserSelectedGranted = Build.VERSION.SDK_INT >= 34 && context.checkSelfPermission(Manifest.permission.READ_MEDIA_VISUAL_USER_SELECTED) == PackageManager.PERMISSION_GRANTED
    )

    fun hasAnyAccess(context: Context): Boolean = accessLevel(context) != MediaAccessLevel.DENIED

    fun requiredPermissions(sdkInt: Int = Build.VERSION.SDK_INT): Array<String> = when {
        sdkInt >= 34 -> arrayOf(Manifest.permission.READ_MEDIA_IMAGES, Manifest.permission.READ_MEDIA_VISUAL_USER_SELECTED)
        sdkInt == 33 -> arrayOf(Manifest.permission.READ_MEDIA_IMAGES)
        else -> arrayOf(Manifest.permission.READ_EXTERNAL_STORAGE)
    }
}

/**
 * Opaque MediaStore bucket URI contract:
 * - Preferred concrete-volume form: `mote-media://volume/<volumeName>/bucket/<bucketId>`
 * - Legacy aggregate form (scans each concrete active volume with its own cursor): `mote-media://bucket/<bucketId>`
 */
internal object MediaAlbumUri {
    private val volumeNameRegex = Regex("^[a-z0-9_.-]{1,64}$")
    private val bucketIdRegex = Regex("^-?[0-9]{1,20}$")
    private val concretePattern = Regex("^mote-media://volume/([a-z0-9_.-]{1,64})/bucket/(-?[0-9]{1,20})$")
    private val legacyPattern = Regex("^mote-media://bucket/(-?[0-9]{1,20})$")

    fun forBucket(volumeName: String, bucketId: String): String {
        val vol = volumeName.trim().lowercase()
        val id = bucketId.trim()
        require(volumeNameRegex.matches(vol)) { "Invalid MediaStore volumeName" }
        require(bucketIdRegex.matches(id)) { "Invalid MediaStore bucketId" }
        return "mote-media://volume/$vol/bucket/$id"
    }

    fun forBucket(bucketId: String): String {
        val trimmed = bucketId.trim()
        require(bucketIdRegex.matches(trimmed)) { "Invalid MediaStore bucketId" }
        return "mote-media://bucket/$trimmed"
    }

    fun isValid(uri: String?): Boolean = uri != null && (concretePattern.matches(uri) || legacyPattern.matches(uri))

    fun volumeName(uri: String?): String? = uri?.let { concretePattern.matchEntire(it)?.groupValues?.get(1) }

    fun bucketId(uri: String?): String? = uri?.let {
        concretePattern.matchEntire(it)?.groupValues?.get(2)
            ?: legacyPattern.matchEntire(it)?.groupValues?.get(1)
    }

    /** Deterministic Android canonical Screenshots folder check (pins Screenshots first in picker). */
    fun isScreenshotBucket(bucketDisplayName: String?, relativePath: String?): Boolean {
        val name = bucketDisplayName?.trim().orEmpty()
        if (name.equals("Screenshots", ignoreCase = true) || name == "截屏" || name == "屏幕截图") return true
        val segments = relativePath.orEmpty().replace('\\', '/').split('/').map(String::trim).filter(String::isNotEmpty)
        return segments.any { it.equals("Screenshots", ignoreCase = true) }
    }
}

internal data class MediaAlbumBucket(
    val bucketId: String,
    val displayName: String,
    val relativePath: String,
    val itemCount: Int,
    val latestAddedMs: Long,
    val isScreenshotAlbum: Boolean,
    val volumeName: String = MediaStore.VOLUME_EXTERNAL_PRIMARY
)

internal data class EstimatedForegroundApp(
    val packageName: String,
    val appName: String
)

internal data class MediaAlbumItem(
    val mediaId: Long,
    val volumeName: String,
    val bucketId: String,
    val bucketDisplayName: String,
    val relativePath: String,
    val displayName: String,
    val mimeType: String,
    val sizeBytes: Long,
    val dateAddedSec: Long,
    val dateModifiedSec: Long,
    val dateTakenMs: Long,
    val generationModified: Long,
    val width: Int,
    val height: Int,
    val isPending: Boolean,
    val isTrashed: Boolean,
    val contentUri: String
) {
    val effectiveTimestampMs: Long
        get() = when {
            dateTakenMs > 0L -> dateTakenMs
            dateAddedSec > 0L -> dateAddedSec * 1000L
            dateModifiedSec > 0L -> dateModifiedSec * 1000L
            else -> 0L
        }

    fun fingerprintJson(volumeVersion: String, normalizedRelativePath: String): JSONObject = JSONObject()
        .put("volumeName", volumeName)
        .put("volumeVersion", volumeVersion)
        .put("mediaId", mediaId)
        .put("bucketId", bucketId)
        .put("relativePath", normalizedRelativePath)
        .put("sizeBytes", sizeBytes)
        .put("dateModifiedSec", dateModifiedSec)
        .put("dateTakenMs", dateTakenMs)
        .put("generationModified", generationModified)
}

/** Lightweight magic-header inspector to quarantine animated/motion images before single-frame OCR UploadGate review. */
internal object AnimatedImageDetector {
    enum class Result { STATIC, ANIMATED, MALFORMED }

    private val animatedIsoBrands = setOf("msf1", "hevc", "hevx", "avis", "hevs")
    private val motionPhotoMarkers = listOf("GCamera:MotionPhoto", "GCamera:MicroVideo", "MotionPhoto_Data")

    fun inspect(openStream: () -> InputStream): Result = runCatching {
        openStream().use { input ->
            val buf = ByteArray(65536)
            var len = 0
            while (len < buf.size) {
                val r = input.read(buf, len, buf.size - len)
                if (r < 0) break
                len += r
            }
            if (len < 4) return Result.MALFORMED
            return when {
                len >= 6 && (matchesAscii(buf, 0, "GIF87a") || matchesAscii(buf, 0, "GIF89a")) ->
                    if (countGifFrames(buf, len) > 1) Result.ANIMATED else Result.STATIC
                len >= 12 && matchesAscii(buf, 0, "RIFF") && matchesAscii(buf, 8, "WEBP") ->
                    if (containsAscii(buf, len, "ANIM") || containsAscii(buf, len, "ANMF") ||
                        (len >= 21 && matchesAscii(buf, 12, "VP8X") && (buf[20].toInt() and 0x02) != 0)
                    ) Result.ANIMATED else Result.STATIC
                len >= 8 && (buf[0].toInt() and 0xFF) == 0x89 && matchesAscii(buf, 1, "PNG") ->
                    if (containsAscii(buf, len, "acTL")) Result.ANIMATED else Result.STATIC
                len >= 12 && matchesAscii(buf, 4, "ftyp") -> {
                    val headerText = String(buf, 8, minOf(len, 64) - 8, Charsets.ISO_8859_1)
                    if (animatedIsoBrands.any { headerText.contains(it) } || containsAscii(buf, len, "moov")) Result.ANIMATED
                    else Result.STATIC
                }
                (buf[0].toInt() and 0xFF) == 0xFF && (buf[1].toInt() and 0xFF) == 0xD8 -> {
                    val head = String(buf, 0, len, Charsets.ISO_8859_1)
                    if (motionPhotoMarkers.any { head.contains(it) }) Result.ANIMATED else Result.STATIC
                }
                matchesAscii(buf, 0, "BM") ||
                    (buf[0] == 0x49.toByte() && buf[1] == 0x49.toByte() && buf[2] == 0x2A.toByte() && buf[3] == 0x00.toByte()) ||
                    (buf[0] == 0x4D.toByte() && buf[1] == 0x4D.toByte() && buf[2] == 0x00.toByte() && buf[3] == 0x2A.toByte()) ->
                    Result.STATIC
                else -> Result.MALFORMED
            }
        }
    }.getOrDefault(Result.MALFORMED)

    private fun matchesAscii(buf: ByteArray, offset: Int, ascii: String): Boolean {
        if (offset + ascii.length > buf.size) return false
        for (i in ascii.indices) if (buf[offset + i].toInt() != ascii[i].code) return false
        return true
    }

    private fun containsAscii(buf: ByteArray, len: Int, ascii: String): Boolean {
        if (ascii.length > len) return false
        outer@ for (i in 0..(len - ascii.length)) {
            for (j in ascii.indices) if (buf[i + j].toInt() != ascii[j].code) continue@outer
            return true
        }
        return false
    }

    private fun countGifFrames(buf: ByteArray, len: Int): Int {
        var i = 13
        if (len < i) return 0
        val packed = buf[10].toInt() and 0xFF
        if ((packed and 0x80) != 0) i += 3 * (1 shl ((packed and 0x07) + 1))
        var frames = 0
        while (i < len) {
            when (buf[i++].toInt() and 0xFF) {
                0x3B -> break
                0x2C -> {
                    frames++
                    if (frames > 1 || i + 9 > len) return frames
                    val imgPacked = buf[i + 8].toInt() and 0xFF
                    i += 9
                    if ((imgPacked and 0x80) != 0) i += 3 * (1 shl ((imgPacked and 0x07) + 1))
                    i++ // LZW minimum code size
                    while (i < len) {
                        val sub = buf[i++].toInt() and 0xFF
                        if (sub == 0) break
                        i += sub
                    }
                }
                0x21 -> {
                    i++ // label
                    while (i < len) {
                        val sub = buf[i++].toInt() and 0xFF
                        if (sub == 0) break
                        i += sub
                    }
                }
                else -> break
            }
        }
        return frames
    }
}

/** Pure read-only MediaStore boundary for deterministic JVM testing. */
internal interface MediaAlbumProvider {
    val supportsGeneration: Boolean
    fun accessLevel(): MediaAccessLevel
    fun activeVolumes(): List<String>
    fun volumeVersion(volumeName: String): String
    fun currentGenerationFence(volumeName: String): Long
    fun listBuckets(): List<MediaAlbumBucket>
    fun queryIncremental(volumeName: String, bucketId: String, afterGeneration: Long, afterMediaId: Long, limit: Int): List<MediaAlbumItem>
    fun queryFull(volumeName: String, bucketId: String, afterMediaId: Long, limit: Int): List<MediaAlbumItem>
    fun currentItem(volumeName: String, mediaId: Long): MediaAlbumItem?
    fun contentSha256(item: MediaAlbumItem): String?
    fun estimateForegroundApp(timestampMs: Long): EstimatedForegroundApp?
}

/**
 * Pure incremental + full-reconciliation MediaStore scanner backed by FileArchiveQueue (file-sync/v1).
 *
 * Invariants:
 * - Queries concrete MediaStore volumes with matching per-volume versions, generation cursors, and identities.
 * - Uses composite (generationModified, mediaId) continuation cursors so generation ties never skip across slices.
 * - Captures a pre-scan generation fence before full reconciliation and replays concurrent modifications from that fence.
 * - Reconciles forgotten & synced asset identities across MediaStore DB rebuilds (ID reassignment & ID reuse)
 *   using retained path/metadata fingerprints and content SHA-256.
 * - Invalidates incremental cursors on permission-scope expansion and reconciles accessible rows while access is partial.
 * - Always skips IS_PENDING=1 and IS_TRASHED=1 rows.
 * - Never deletes phone photos and never emits inferred deletions (safe under API 34+ partial user selection).
 * - Optional UsageStats foreground lookup is stored ONLY under document.originalMetadata with
 *   basis="usage_stats_window_estimate" and NEVER participates in privacy or authorization decisions.
 */
internal class MediaAlbumSyncEngine(
    private val queue: FileArchiveQueue,
    private val provider: MediaAlbumProvider,
    private val lease: SourceLease? = null,
    private val sliceLimit: Int = 200
) {
    private data class ExistingAsset(
        val externalId: String,
        val volumeName: String,
        val relativePath: String,
        val sizeBytes: Long,
        val dateModifiedSec: Long,
        val dateTakenMs: Long,
        val contentHash: String?,
        val forgotten: Boolean
    )

    fun scan(source: LocalSource, nowMs: Long = System.currentTimeMillis()): Boolean {
        require(source.kind == MediaAlbumSources.KIND)
        val bucketId = requireNotNull(MediaAlbumUri.bucketId(source.uri)) { "Invalid media album URI" }
        val scopedVolume = MediaAlbumUri.volumeName(source.uri)
        val currentAccess = provider.accessLevel()
        if (currentAccess == MediaAccessLevel.DENIED) {
            throw SecurityException("Media library permission not granted")
        }
        val targetVolumes = scopedVolume?.let(::listOf) ?: provider.activeVolumes()
        val state = queue.beginScan(source, "media:${scopedVolume ?: "all"}", lease)
        val generation = state.getString("generation")
        try {
            val mediaState = state.optJSONObject("mediaState")?.let { JSONObject(it.toString()) } ?: JSONObject()
            val storedAccess = mediaState.optString("accessLevel", "")
            val accessChanged = storedAccess.isNotEmpty() && storedAccess != currentAccess.name
            val forceFull = mediaState.optBoolean("forceFullReconcile", false)
            val resumingCycle = mediaState.optBoolean("scanCycleActive", false)
            val volumesObj = mediaState.optJSONObject("volumes") ?: JSONObject().also { mediaState.put("volumes", it) }

            // Phase 1: Initialize or advance per-volume state before scanning any volume so multi-slice scans
            // preserve full-reconciliation schedules and pre-scan generation fences across all target volumes.
            val currentVersions = linkedMapOf<String, String>()
            for (vol in targetVolumes) {
                val ver = provider.volumeVersion(vol)
                currentVersions[vol] = ver
                val volState = volumesObj.optJSONObject(vol) ?: JSONObject().also { volumesObj.put(vol, it) }
                val storedVer = volState.optString("volumeVersion", "")
                val versionChanged = storedVer.isNotEmpty() && storedVer != ver
                val neverScanned = storedVer.isEmpty() || (provider.supportsGeneration && !volState.has("generationModified"))
                if (!resumingCycle || versionChanged || accessChanged || forceFull) {
                    volState.put("doneThisCycle", false)
                }
                val fullActive = volState.optBoolean("fullScanActive", false)
                val replayPending = volState.optBoolean("replayPending", false)
                val conservativeApi29Reset = !resumingCycle && ver.endsWith(":secondary")

                if (versionChanged || conservativeApi29Reset) {
                    // MediaStore DB rebuilt on this concrete volume (or unversioned API 29 secondary volume):
                    // old mediaIds can be reassigned or reused!
                    volState.put("volumeVersion", ver)
                    volState.put("bindings", JSONObject())
                    volState.put("fullScanActive", true)
                    volState.put("fullScanAfterId", 0L)
                    volState.put("fullScanFenceGen", if (provider.supportsGeneration) provider.currentGenerationFence(vol) else -1L)
                    volState.put("replayPending", false)
                    volState.put("generationModified", -1L)
                    volState.put("cursorMediaId", 0L)
                } else {
                    if (storedVer.isEmpty()) volState.put("volumeVersion", ver)
                    if (!volState.has("bindings")) volState.put("bindings", JSONObject())
                    val permissionExpanded = accessChanged || forceFull
                    val partialFreshStart = !resumingCycle && currentAccess == MediaAccessLevel.PARTIAL_USER_SELECTED
                    val mustRestartFull = permissionExpanded || (!fullActive && !replayPending && (
                        !provider.supportsGeneration ||
                            neverScanned ||
                            partialFreshStart ||
                            volState.optLong("generationModified", -1L) < 0L
                        ))
                    if (mustRestartFull) {
                        // Same volumeVersion: MediaStore _IDs remain valid, so keep existing bindings,
                        // while restarting full reconciliation from _ID=0 with a fresh pre-scan fence
                        // (even if pagination or replay was already active when permissions expanded).
                        volState.put("fullScanActive", true)
                        volState.put("fullScanAfterId", 0L)
                        volState.put("fullScanFenceGen", if (provider.supportsGeneration) provider.currentGenerationFence(vol) else -1L)
                        volState.put("replayPending", false)
                    }
                }
            }
            mediaState.put("accessLevel", currentAccess.name)
            mediaState.put("forceFullReconcile", false)
            mediaState.put("scanCycleActive", true)

            // Snapshot existing rows once for reset-safe asset identity reconciliation.
            val existingAssets = loadExistingAssets(source.id)

            var remaining = sliceLimit
            var hasMore = false

            for (vol in targetVolumes) {
                val volState = volumesObj.getJSONObject(vol)
                if (volState.optBoolean("doneThisCycle", false)) continue
                val volVersion = currentVersions.getValue(vol)
                val bindings = volState.getJSONObject("bindings")
                val claimedExternalIds = mutableSetOf<String>().apply {
                    val keys = bindings.keys()
                    while (keys.hasNext()) add(bindings.getString(keys.next()))
                }
                if (remaining <= 0) {
                    hasMore = true
                    break
                }

                val fullActive = volState.optBoolean("fullScanActive", false)
                if (fullActive) {
                    val afterId = volState.optLong("fullScanAfterId", 0L)
                    val rows = provider.queryFull(vol, bucketId, afterId, remaining + 1)
                    val truncated = rows.size > remaining
                    val batch = if (truncated) rows.take(remaining) else rows
                    var lastId = afterId
                    var maxObservedGen = -1L

                    for (item in batch) {
                        lastId = item.mediaId
                        if (item.generationModified > maxObservedGen) maxObservedGen = item.generationModified
                        observeIfEligible(source, item, volVersion, bindings, claimedExternalIds, existingAssets, generation, nowMs)
                    }
                    remaining -= batch.size

                    if (truncated) {
                        volState.put("fullScanAfterId", lastId)
                        hasMore = true
                        break
                    } else {
                        volState.put("fullScanActive", false)
                        volState.put("fullScanAfterId", -1L)
                        if (provider.supportsGeneration) {
                            val fence = volState.optLong("fullScanFenceGen", 0L).coerceAtLeast(0L)
                            val afterFence = provider.currentGenerationFence(vol)
                            // Rewind incremental cursor to replay GENERATION_MODIFIED >= fence so concurrent
                            // modifications on already-scanned IDs are never missed.
                            volState.put("generationModified", if (fence > 0L) fence - 1L else 0L)
                            volState.put("cursorMediaId", if (fence > 0L) Long.MAX_VALUE else 0L)
                            if (afterFence > fence || maxObservedGen > fence) {
                                volState.put("replayPending", true)
                                hasMore = true
                            } else {
                                volState.put("replayPending", false)
                                volState.put("doneThisCycle", true)
                            }
                        } else {
                            volState.put("generationModified", -1L)
                            volState.put("cursorMediaId", 0L)
                            volState.put("replayPending", false)
                            volState.put("doneThisCycle", true)
                        }
                    }
                } else {
                    var curGen = volState.optLong("generationModified", 0L).coerceAtLeast(0L)
                    var curMediaId = volState.optLong("cursorMediaId", 0L)
                    val rows = provider.queryIncremental(vol, bucketId, curGen, curMediaId, remaining + 1)
                    val truncated = rows.size > remaining
                    val batch = if (truncated) rows.take(remaining) else rows

                    for (item in batch) {
                        curGen = item.generationModified
                        curMediaId = item.mediaId
                        observeIfEligible(source, item, volVersion, bindings, claimedExternalIds, existingAssets, generation, nowMs)
                    }
                    remaining -= batch.size
                    volState.put("generationModified", curGen)
                    volState.put("cursorMediaId", curMediaId)
                    if (truncated) {
                        hasMore = true
                        break
                    } else {
                        volState.put("replayPending", false)
                        volState.put("doneThisCycle", true)
                    }
                }
            }

            // If any volume still has unfinished work in this cycle, continue slicing.
            if (!hasMore) {
                for (vol in targetVolumes) {
                    val vs = volumesObj.optJSONObject(vol) ?: continue
                    if (!vs.optBoolean("doneThisCycle", false) || vs.optBoolean("fullScanActive", false) || vs.optBoolean("replayPending", false)) {
                        hasMore = true
                        break
                    }
                }
            }
            if (!hasMore) {
                mediaState.put("scanCycleActive", false)
                for (vol in targetVolumes) {
                    volumesObj.optJSONObject(vol)?.put("doneThisCycle", false)
                }
            }

            queue.updateState(source.id) { current ->
                current.put("mediaState", mediaState)
            }

            if (hasMore) {
                return false
            }
            // Never emit inferred deletions for photo libraries (and especially safe under API 34+ partial access).
            return queue.finish(source, generation, lease) { false }
        } catch (error: Exception) {
            runCatching {
                queue.updateState(source.id) { current ->
                    current.optJSONObject("mediaState")?.put("scanCycleActive", false)
                }
            }
            queue.interruptScan(source, generation, lease)
            throw error
        }
    }

    private fun loadExistingAssets(sourceId: String): List<ExistingAsset> =
        queue.rows(sourceId).mapNotNull { row ->
            val candidate = row.optJSONObject("candidate") ?: return@mapNotNull null
            val externalId = candidate.optString("externalId").takeIf(String::isNotBlank) ?: return@mapNotNull null
            val fp = candidate.optJSONObject("_mediaFingerprint")
            val vol = fp?.optString("volumeName")?.takeIf(String::isNotBlank)
                ?: externalId.removePrefix("media:").substringBefore(':', "")
            val relPath = fp?.optString("relativePath")?.takeIf(String::isNotBlank)
                ?: candidate.optString("_relativePath").takeIf(String::isNotBlank)
                ?: candidate.optString("title")
            val size = fp?.optLong("sizeBytes", -1L)?.takeIf { it >= 0L }
                ?: candidate.optJSONObject("metadata")?.optJSONObject("file")?.optLong("sizeBytes", -1L)
                ?: -1L
            val modSec = fp?.optLong("dateModifiedSec", 0L)
                ?: candidate.optString("modifiedAt").takeIf(String::isNotBlank)?.let {
                    runCatching { Instant.parse(it).epochSecond }.getOrDefault(0L)
                } ?: 0L
            val takenMs = fp?.optLong("dateTakenMs", 0L) ?: 0L
            val hash = row.optString("contentHash").takeIf(String::isNotBlank)
                ?: row.optJSONObject("pending")?.optJSONObject("manifest")?.optString("sha256")?.takeIf(String::isNotBlank)
            ExistingAsset(
                externalId = externalId,
                volumeName = vol,
                relativePath = relPath,
                sizeBytes = size,
                dateModifiedSec = modSec,
                dateTakenMs = takenMs,
                contentHash = hash,
                forgotten = row.optBoolean("forgotten", false)
            )
        }

    private fun resolveExternalId(
        item: MediaAlbumItem,
        relativePath: String,
        bindings: JSONObject,
        claimedExternalIds: MutableSet<String>,
        existingAssets: List<ExistingAsset>
    ): String {
        val key = item.mediaId.toString()
        val bound = bindings.optString(key, "")
        if (bound.isNotBlank()) return bound

        var cachedLiveHash: String? = null
        var computedHash = false
        fun liveHash(): String? {
            if (!computedHash) {
                computedHash = true
                cachedLiveHash = provider.contentSha256(item)
            }
            return cachedLiveHash
        }

        // Step 0: Non-consumable forgotten tombstone suppression check (never excluded by claimedExternalIds!).
        // A duplicate copy encountered earlier during a reset must never consume a forgotten tombstone and allow
        // the original forgotten photo encountered later to receive a fresh externalId.
        val forgottenOnVolume = existingAssets.filter { it.forgotten && it.volumeName == item.volumeName }
        val forgottenPathMatch = forgottenOnVolume.firstOrNull { asset ->
            asset.relativePath == relativePath &&
                asset.sizeBytes == item.sizeBytes &&
                ((asset.dateModifiedSec > 0L && asset.dateModifiedSec == item.dateModifiedSec) ||
                    (asset.dateTakenMs > 0L && asset.dateTakenMs == item.dateTakenMs))
        }
        if (forgottenPathMatch != null) {
            bindings.put(key, forgottenPathMatch.externalId)
            return forgottenPathMatch.externalId
        }
        val forgottenHashCandidates = forgottenOnVolume.filter { it.sizeBytes == item.sizeBytes && !it.contentHash.isNullOrBlank() }
        if (forgottenHashCandidates.isNotEmpty()) {
            val hash = liveHash()
            // Fail closed on hash-read failure: never allocate/bind a fresh externalId when a size-matching
            // forgotten tombstone could not be verified, or a transient read failure could resurrect a forgotten photo.
            if (hash.isNullOrBlank()) {
                throw IllegalStateException("Unable to read content hash while verifying forgotten media tombstones")
            }
            val forgottenHashMatch = forgottenHashCandidates.firstOrNull { it.contentHash == hash }
            if (forgottenHashMatch != null) {
                bindings.put(key, forgottenHashMatch.externalId)
                return forgottenHashMatch.externalId
            }
        }

        // Step 1: One-to-one live (non-forgotten) asset reconciliation against unbound existing rows.
        val unboundLiveOnVolume = existingAssets.filter {
            !it.forgotten && it.volumeName == item.volumeName && it.externalId !in claimedExternalIds
        }
        val pathMatched = unboundLiveOnVolume.firstOrNull { asset ->
            asset.relativePath == relativePath &&
                asset.sizeBytes == item.sizeBytes &&
                ((asset.dateModifiedSec > 0L && asset.dateModifiedSec == item.dateModifiedSec) ||
                    (asset.dateTakenMs > 0L && asset.dateTakenMs == item.dateTakenMs))
        }
        if (pathMatched != null) {
            bindings.put(key, pathMatched.externalId)
            claimedExternalIds += pathMatched.externalId
            return pathMatched.externalId
        }
        val liveHashCandidates = unboundLiveOnVolume.filter { it.sizeBytes == item.sizeBytes && !it.contentHash.isNullOrBlank() }
        if (liveHashCandidates.isNotEmpty()) {
            val hash = liveHash()
            if (!hash.isNullOrBlank()) {
                val hashMatched = liveHashCandidates.firstOrNull { it.contentHash == hash }
                if (hashMatched != null) {
                    bindings.put(key, hashMatched.externalId)
                    claimedExternalIds += hashMatched.externalId
                    return hashMatched.externalId
                }
            }
        }

        // Step 2: Brand-new asset (or unrelated asset reusing an old reassigned mediaId): allocate a fresh unique identity.
        val created = "media:${item.volumeName}:${UUID.randomUUID()}"
        bindings.put(key, created)
        claimedExternalIds += created
        return created
    }

    private fun observeIfEligible(
        source: LocalSource,
        item: MediaAlbumItem,
        volumeVersion: String,
        bindings: JSONObject,
        claimedExternalIds: MutableSet<String>,
        existingAssets: List<ExistingAsset>,
        generation: String,
        nowMs: Long
    ) {
        if (item.isPending || item.isTrashed) return
        if (item.sizeBytes <= 0L) return
        val relativePath = normalizeRelativePath(item)
        if (!isPathPermitted(relativePath, source)) return
        if (source.maxFileMiB > 0 && item.sizeBytes > source.maxFileMiB * 1024L * 1024L) return
        val externalId = resolveExternalId(item, relativePath, bindings, claimedExternalIds, existingAssets)
        val estimatedApp = if (MediaAlbumUri.isScreenshotBucket(item.bucketDisplayName, item.relativePath) && item.effectiveTimestampMs > 0L) {
            provider.estimateForegroundApp(item.effectiveTimestampMs)
        } else null
        val payload = toSourceItem(
            source = source,
            item = item,
            externalId = externalId,
            volumeVersion = volumeVersion,
            relativePath = relativePath,
            estimatedApp = estimatedApp,
            observedAt = Instant.ofEpochMilli(nowMs).toString()
        )
        queue.observe(source, payload, generation, now = nowMs, lease = lease)
    }

    companion object {
        fun normalizeRelativePath(item: MediaAlbumItem): String {
            val prefix = item.relativePath.trim('/').ifBlank { item.bucketDisplayName.trim('/') }
            return if (prefix.isBlank()) item.displayName else "$prefix/${item.displayName}"
        }

        fun isPathPermitted(relativePath: String, source: LocalSource): Boolean {
            if (!SourceRules.include(relativePath, source)) return false
            val parts = relativePath.split('/')
            val excludedPatterns = SourceRules.patterns(source.excluded)
            return parts.indices.none { index ->
                val prefix = parts.take(index + 1).joinToString("/")
                excludedPatterns.any { it.matches(prefix) }
            }
        }

        fun toSourceItem(
            source: LocalSource,
            item: MediaAlbumItem,
            externalId: String,
            volumeVersion: String,
            relativePath: String,
            estimatedApp: EstimatedForegroundApp?,
            observedAt: String
        ): JSONObject {
            val layer = when (source.retention) {
                "archive" -> "original"
                "snapshot" -> "snapshot"
                else -> "reference"
            }
            val originalMeta = JSONObject()
                .put("provider", "android_media_store")
                .put("volumeName", item.volumeName)
                .put("bucketId", item.bucketId)
                .put("bucketDisplayName", item.bucketDisplayName.take(200))
                .put("relativePath", item.relativePath.take(500))
                .put("isScreenshotAlbum", MediaAlbumUri.isScreenshotBucket(item.bucketDisplayName, item.relativePath))
            if (item.width > 0 && item.height > 0) {
                originalMeta.put("width", item.width).put("height", item.height)
            }
            if (estimatedApp != null) {
                originalMeta.put(
                    "estimatedForegroundApp",
                    JSONObject()
                        .put("basis", "usage_stats_window_estimate")
                        .put("packageName", estimatedApp.packageName.take(300))
                        .put("appName", estimatedApp.appName.take(200))
                        .put("authoritative", false)
                )
            }
            val document = JSONObject().put("originalMetadata", originalMeta)
            if (item.dateTakenMs > 0L) {
                document.put("recordedAt", Instant.ofEpochMilli(item.dateTakenMs).toString())
                document.put("timeBasis", "recorded")
            } else {
                document.put("timeBasis", "unknown")
                if (item.dateAddedSec > 0L) {
                    originalMeta.put("mediaStoreDateAddedAt", Instant.ofEpochSecond(item.dateAddedSec).toString())
                }
            }
            return JSONObject()
                .put("externalId", externalId)
                .put("uri", item.contentUri)
                .put("title", item.displayName.take(2000))
                .put("kind", "file")
                .put("layer", layer)
                .put("text", "")
                .put("mimeType", item.mimeType.ifBlank { "image/jpeg" }.take(200))
                .put("observedAt", observedAt)
                .put("_relativePath", relativePath.take(2000))
                .put("_mediaFingerprint", item.fingerprintJson(volumeVersion, relativePath.take(2000)))
                .put("metadata", JSONObject().put("version", 1).put("file", JSONObject().put("sizeBytes", item.sizeBytes)))
                .put("document", document)
                .apply {
                    if (item.dateModifiedSec > 0L) {
                        put("modifiedAt", Instant.ofEpochSecond(item.dateModifiedSec).toString())
                    }
                }
        }
    }
}

/** Real Android MediaStore read-only provider operating strictly on concrete volumes. */
internal class AndroidMediaAlbumProvider(
    private val context: Context,
    private val cancel: CancellationSignal = CancellationSignal()
) : MediaAlbumProvider {
    private val resolver = context.contentResolver
    override val supportsGeneration: Boolean = Build.VERSION.SDK_INT >= 30

    override fun accessLevel(): MediaAccessLevel = MediaAlbumPermissions.accessLevel(context)

    override fun activeVolumes(): List<String> = runCatching {
        MediaStore.getExternalVolumeNames(context).sorted()
    }.getOrDefault(emptyList()).ifEmpty { listOf(MediaStore.VOLUME_EXTERNAL_PRIMARY) }

    override fun volumeVersion(volumeName: String): String {
        return if (Build.VERSION.SDK_INT >= 30) {
            MediaStore.getVersion(context, volumeName).takeIf(String::isNotBlank)
                ?: throw IllegalStateException("MediaStore volume version unavailable for $volumeName")
        } else {
            val base = MediaStore.getVersion(context).takeIf(String::isNotBlank)
                ?: throw IllegalStateException("MediaStore version unavailable")
            if (volumeName == MediaStore.VOLUME_EXTERNAL_PRIMARY) "api29:$base" else "api29:$base:secondary"
        }
    }

    override fun currentGenerationFence(volumeName: String): Long {
        if (Build.VERSION.SDK_INT < 30) return 0L
        return runCatching { MediaStore.getGeneration(context, volumeName) }.getOrElse {
            queryMaxGeneration(volumeName)
        }
    }

    private fun queryMaxGeneration(volumeName: String): Long {
        if (Build.VERSION.SDK_INT < 30) return 0L
        val uri = MediaStore.Images.Media.getContentUri(volumeName)
        val cols = arrayOf(MediaStore.Images.Media.GENERATION_MODIFIED)
        return runCatching {
            resolver.query(uri, cols, null, null, "${MediaStore.Images.Media.GENERATION_MODIFIED} DESC", cancel)?.use { c ->
                if (c.moveToFirst()) c.getLong(0) else 0L
            } ?: 0L
        }.getOrDefault(0L)
    }

    private fun projection(): Array<String> = buildList {
        add(MediaStore.Images.Media._ID)
        add(MediaStore.Images.Media.BUCKET_ID)
        add(MediaStore.Images.Media.BUCKET_DISPLAY_NAME)
        add(MediaStore.Images.Media.RELATIVE_PATH)
        add(MediaStore.Images.Media.DISPLAY_NAME)
        add(MediaStore.Images.Media.MIME_TYPE)
        add(MediaStore.Images.Media.SIZE)
        add(MediaStore.Images.Media.DATE_ADDED)
        add(MediaStore.Images.Media.DATE_MODIFIED)
        add(MediaStore.Images.Media.DATE_TAKEN)
        add(MediaStore.Images.Media.WIDTH)
        add(MediaStore.Images.Media.HEIGHT)
        add(MediaStore.Images.Media.IS_PENDING)
        if (Build.VERSION.SDK_INT >= 30) {
            add(MediaStore.Images.Media.GENERATION_MODIFIED)
            add(MediaStore.Images.Media.IS_TRASHED)
        }
    }.toTypedArray()

    private fun readRow(volumeName: String, cursor: android.database.Cursor): MediaAlbumItem {
        val id = cursor.getLong(0)
        val bucketId = cursor.getString(1).orEmpty()
        val bucketName = cursor.getString(2).orEmpty().ifBlank { bucketId }
        val relativePath = cursor.getString(3).orEmpty()
        val displayName = cursor.getString(4).orEmpty().ifBlank { "image_$id.jpg" }
        val mime = cursor.getString(5).orEmpty().ifBlank { "image/jpeg" }
        val size = cursor.getLong(6)
        val dateAdded = cursor.getLong(7)
        val dateModified = cursor.getLong(8)
        val dateTaken = cursor.getLong(9)
        val width = cursor.getInt(10)
        val height = cursor.getInt(11)
        val isPending = cursor.getInt(12) != 0
        val generation = if (Build.VERSION.SDK_INT >= 30) cursor.getLong(13) else 0L
        val isTrashed = if (Build.VERSION.SDK_INT >= 30) cursor.getInt(14) != 0 else false
        val uri = ContentUris.withAppendedId(MediaStore.Images.Media.getContentUri(volumeName), id).toString()
        return MediaAlbumItem(
            mediaId = id,
            volumeName = volumeName,
            bucketId = bucketId,
            bucketDisplayName = bucketName,
            relativePath = relativePath,
            displayName = displayName,
            mimeType = mime,
            sizeBytes = size,
            dateAddedSec = dateAdded,
            dateModifiedSec = dateModified,
            dateTakenMs = dateTaken,
            generationModified = generation,
            width = width,
            height = height,
            isPending = isPending,
            isTrashed = isTrashed,
            contentUri = uri
        )
    }

    override fun listBuckets(): List<MediaAlbumBucket> {
        if (accessLevel() == MediaAccessLevel.DENIED) return emptyList()
        val cols = buildList {
            add(MediaStore.Images.Media.BUCKET_ID)
            add(MediaStore.Images.Media.BUCKET_DISPLAY_NAME)
            add(MediaStore.Images.Media.RELATIVE_PATH)
            add(MediaStore.Images.Media.DATE_ADDED)
            add(MediaStore.Images.Media.IS_PENDING)
            if (Build.VERSION.SDK_INT >= 30) add(MediaStore.Images.Media.IS_TRASHED)
        }.toTypedArray()
        val selection = if (Build.VERSION.SDK_INT >= 30) "${MediaStore.Images.Media.IS_PENDING}=0 AND ${MediaStore.Images.Media.IS_TRASHED}=0" else "${MediaStore.Images.Media.IS_PENDING}=0"
        data class Acc(val volumeName: String, val bucketId: String, var name: String, var rel: String, var count: Int, var latestMs: Long)
        val grouped = linkedMapOf<Pair<String, String>, Acc>()
        for (volume in activeVolumes()) {
            val uri = MediaStore.Images.Media.getContentUri(volume)
            resolver.query(uri, cols, selection, null, "${MediaStore.Images.Media.DATE_ADDED} DESC", cancel)?.use { cursor ->
                while (cursor.moveToNext()) {
                    cancel.throwIfCanceled()
                    if (cursor.getInt(4) != 0) continue
                    if (Build.VERSION.SDK_INT >= 30 && cursor.getInt(5) != 0) continue
                    val bucketId = cursor.getString(0)?.takeIf { it.matches(Regex("-?[0-9]{1,20}")) } ?: continue
                    val name = cursor.getString(1).orEmpty().ifBlank { bucketId }
                    val rel = cursor.getString(2).orEmpty()
                    val addedMs = cursor.getLong(3) * 1000L
                    val acc = grouped.getOrPut(volume to bucketId) { Acc(volume, bucketId, name, rel, 0, addedMs) }
                    acc.count++
                    if (addedMs > acc.latestMs) acc.latestMs = addedMs
                }
            }
        }
        return grouped.values.map { acc ->
            MediaAlbumBucket(
                bucketId = acc.bucketId,
                displayName = acc.name,
                relativePath = acc.rel,
                itemCount = acc.count,
                latestAddedMs = acc.latestMs,
                isScreenshotAlbum = MediaAlbumUri.isScreenshotBucket(acc.name, acc.rel),
                volumeName = acc.volumeName
            )
        }.sortedWith(compareByDescending<MediaAlbumBucket> { it.isScreenshotAlbum }.thenByDescending { it.latestAddedMs }.thenBy { it.displayName })
    }

    override fun queryIncremental(
        volumeName: String,
        bucketId: String,
        afterGeneration: Long,
        afterMediaId: Long,
        limit: Int
    ): List<MediaAlbumItem> {
        if (Build.VERSION.SDK_INT < 30) return queryFull(volumeName, bucketId, 0L, limit)
        val selection = "${MediaStore.Images.Media.BUCKET_ID}=? AND (${MediaStore.Images.Media.GENERATION_MODIFIED}>? OR (${MediaStore.Images.Media.GENERATION_MODIFIED}=? AND ${MediaStore.Images.Media._ID}>?)) AND ${MediaStore.Images.Media.IS_PENDING}=0 AND ${MediaStore.Images.Media.IS_TRASHED}=0"
        val args = arrayOf(bucketId, afterGeneration.toString(), afterGeneration.toString(), afterMediaId.toString())
        val sort = "${MediaStore.Images.Media.GENERATION_MODIFIED} ASC, ${MediaStore.Images.Media._ID} ASC"
        return queryBounded(volumeName, selection, args, sort, limit)
    }

    override fun queryFull(volumeName: String, bucketId: String, afterMediaId: Long, limit: Int): List<MediaAlbumItem> {
        val base = "${MediaStore.Images.Media.BUCKET_ID}=? AND ${MediaStore.Images.Media._ID}>? AND ${MediaStore.Images.Media.IS_PENDING}=0"
        val selection = if (Build.VERSION.SDK_INT >= 30) "$base AND ${MediaStore.Images.Media.IS_TRASHED}=0" else base
        val args = arrayOf(bucketId, afterMediaId.toString())
        val sort = "${MediaStore.Images.Media._ID} ASC"
        return queryBounded(volumeName, selection, args, sort, limit)
    }

    private fun queryBounded(volumeName: String, selection: String, args: Array<String>, sort: String, limit: Int): List<MediaAlbumItem> {
        val out = mutableListOf<MediaAlbumItem>()
        val uri = MediaStore.Images.Media.getContentUri(volumeName)
        resolver.query(uri, projection(), selection, args, sort, cancel)?.use { cursor ->
            while (cursor.moveToNext() && out.size < limit) {
                cancel.throwIfCanceled()
                val item = readRow(volumeName, cursor)
                if (!item.isPending && !item.isTrashed) out += item
            }
        }
        return out
    }

    override fun currentItem(volumeName: String, mediaId: Long): MediaAlbumItem? {
        val uri = MediaStore.Images.Media.getContentUri(volumeName)
        val selection = "${MediaStore.Images.Media._ID}=?"
        val args = arrayOf(mediaId.toString())
        return resolver.query(uri, projection(), selection, args, null, cancel)?.use { cursor ->
            if (cursor.moveToFirst()) readRow(volumeName, cursor) else null
        }
    }

    override fun contentSha256(item: MediaAlbumItem): String? = runCatching {
        resolver.openInputStream(Uri.parse(item.contentUri))?.use { input ->
            val digest = MessageDigest.getInstance("SHA-256")
            val buf = ByteArray(64 * 1024)
            while (true) {
                cancel.throwIfCanceled()
                val n = input.read(buf)
                if (n < 0) break
                if (n > 0) digest.update(buf, 0, n)
            }
            digest.digest().joinToString("") { "%02x".format(it) }
        }
    }.getOrNull()

    /** Optional best-effort UsageStats timestamp lookup strictly for non-authoritative originalMetadata. */
    override fun estimateForegroundApp(timestampMs: Long): EstimatedForegroundApp? {
        if (!ForegroundApps.usageAllowed(context) || timestampMs <= 0L) return null
        return runCatching {
            val manager = context.getSystemService(UsageStatsManager::class.java)
            val windowStart = (timestampMs - 120_000L).coerceAtLeast(0L)
            val windowEnd = timestampMs + 5_000L
            val events = manager.queryEvents(windowStart, windowEnd)
            val ev = UsageEvents.Event()
            var candidatePkg: String? = null
            var candidateTime = 0L
            while (events.hasNextEvent()) {
                events.getNextEvent(ev)
                if (ev.timeStamp > windowEnd) break
                when (ev.eventType) {
                    UsageEvents.Event.ACTIVITY_RESUMED -> {
                        if (ev.timeStamp <= timestampMs + 2_000L && ev.packageName != BuildConfig.APPLICATION_ID) {
                            candidatePkg = ev.packageName
                            candidateTime = ev.timeStamp
                        }
                    }
                    UsageEvents.Event.ACTIVITY_PAUSED -> {
                        if (ev.packageName == candidatePkg && ev.timeStamp < timestampMs - 5_000L) {
                            candidatePkg = null
                        }
                    }
                }
            }
            val pkg = candidatePkg?.takeIf { it.isNotBlank() && candidateTime > 0L } ?: return@runCatching null
            EstimatedForegroundApp(pkg, CollectorMetadata.appName(context, pkg))
        }.getOrNull()
    }
}

/** MediaStore album source facade plugging into FileArchiveQueue & FileUpload (file-sync/v1). */
internal class MediaAlbumSources(
    private val context: Context,
    private val cancel: CancellationSignal = CancellationSignal()
) {
    private val resolver = context.contentResolver
    private val provider = AndroidMediaAlbumProvider(context, cancel)

    fun scan(source: LocalSource): Boolean {
        val queue = context.fileArchives()
        val lease = context.localSources().lease(source) ?: throw SourceLeaseRevoked()
        return MediaAlbumSyncEngine(queue, provider, lease).scan(source)
    }

    fun prepare(
        source: LocalSource,
        onSelected: ((JSONObject) -> Unit)? = null,
        anchor: ((String) -> String?)? = null
    ): JSONObject? {
        val config = Settings(context).read()
        val gateRequired = config.uploadGate.enabled && config.uploadGate.rules().isNotEmpty()
        return prepareWith(
            queue = context.fileArchives(),
            provider = provider,
            source = source,
            lease = context.localSources().lease(source),
            cancelled = { cancel.isCanceled || !MediaAlbumPermissions.hasAnyAccess(context) },
            open = { candidate ->
                if (!MediaAlbumPermissions.hasAnyAccess(context)) throw SecurityException("Media library permission revoked")
                resolver.openInputStream(Uri.parse(candidate.getString("uri")))
                    ?: throw IllegalStateException(MoteI18n.text("文件无法打开"))
            },
            onSelected = onSelected,
            anchor = anchor,
            reviewStaged = if (gateRequired) { _, openStream ->
                reviewImageWithUploadGate(context, config, openStream)
            } else null
        )
    }

    companion object {
        const val KIND = "android.media-album"
        const val DEFAULT_EXTENSIONS = "jpg,jpeg,png,webp,heic,heif,gif"
        const val STABILITY_MS = 5_000L

        /** Device- and volume-scoped source ID so matching album paths on different phones never collide on Central. */
        fun sourceForBucket(
            bucket: MediaAlbumBucket,
            deviceId: String = "",
            retention: String = "archive"
        ): LocalSource {
            val id = if (deviceId.isNotBlank()) {
                "android-album-" + SourceRules.hash("$deviceId\u0000${bucket.volumeName}\u0000${bucket.bucketId}").take(16)
            } else {
                "android-album-${UUID.randomUUID()}"
            }
            return LocalSource(
                id = id,
                name = if (bucket.isScreenshotAlbum) MoteI18n.text("截屏（{0}）", bucket.displayName) else bucket.displayName.take(200),
                kind = KIND,
                retention = retention,
                enabled = true,
                uri = MediaAlbumUri.forBucket(bucket.volumeName, bucket.bucketId),
                tree = true,
                extensions = DEFAULT_EXTENSIONS,
                initialSync = "new_only",
                centralProcessingConsent = retention == "snapshot",
                syncContinuously = true,
                intervalMinutes = 15
            )
        }

        /** Invalidate incremental cursors (preserving valid volume bindings) after photo-permission grant changes. */
        fun requestFullReconciliation(context: Context) {
            val sources = runCatching { context.localSources().sources() }.getOrDefault(emptyList())
            val queue = context.fileArchives()
            sources.filter { it.enabled && it.kind == KIND }.forEach { source ->
                runCatching {
                    queue.updateState(source.id) { state ->
                        val mediaState = state.optJSONObject("mediaState") ?: JSONObject().also { state.put("mediaState", it) }
                        mediaState.put("forceFullReconcile", true)
                    }
                }
            }
        }

        /**
         * Strictly revalidates scan-time album membership, volume version, permitted path, size,
         * modification time, and generation against live MediaStore state (called both before and after reading).
         */
        internal fun verifyLiveUnchanged(
            source: LocalSource,
            candidate: JSONObject,
            provider: MediaAlbumProvider
        ): Boolean {
            if (provider.accessLevel() == MediaAccessLevel.DENIED) {
                throw SecurityException("Media library permission revoked")
            }
            val expected = candidate.optJSONObject("_mediaFingerprint") ?: return false
            val expectedVolume = expected.optString("volumeName").takeIf(String::isNotBlank) ?: return false
            val expectedVersion = expected.optString("volumeVersion").takeIf(String::isNotBlank) ?: return false
            val expectedMediaId = expected.optLong("mediaId", -1L).takeIf { it >= 0L } ?: return false
            val expectedBucketId = expected.optString("bucketId").takeIf(String::isNotBlank) ?: return false
            val expectedRelativePath = expected.optString("relativePath").takeIf(String::isNotBlank) ?: return false
            val expectedSize = expected.optLong("sizeBytes", -1L).takeIf { it > 0L } ?: return false
            val expectedModifiedSec = expected.optLong("dateModifiedSec", -1L)
            val expectedGeneration = expected.optLong("generationModified", -1L)

            val sourceBucket = MediaAlbumUri.bucketId(source.uri) ?: return false
            val sourceVolume = MediaAlbumUri.volumeName(source.uri)
            if (expectedBucketId != sourceBucket) return false
            if (sourceVolume != null && expectedVolume != sourceVolume) return false

            if (provider.volumeVersion(expectedVolume) != expectedVersion) return false
            val live = provider.currentItem(expectedVolume, expectedMediaId) ?: return false
            if (live.isPending || live.isTrashed) return false
            if (live.volumeName != expectedVolume || live.mediaId != expectedMediaId) return false
            if (live.bucketId != sourceBucket || live.bucketId != expectedBucketId) return false
            val liveRelativePath = MediaAlbumSyncEngine.normalizeRelativePath(live)
            if (liveRelativePath != expectedRelativePath) return false
            if (!MediaAlbumSyncEngine.isPathPermitted(liveRelativePath, source)) return false
            if (live.sizeBytes != expectedSize) return false
            if (source.maxFileMiB > 0 && live.sizeBytes > source.maxFileMiB * 1024L * 1024L) return false
            if (live.dateModifiedSec != expectedModifiedSec) return false
            if (live.generationModified != expectedGeneration) return false
            return true
        }

        internal fun prepareWith(
            queue: FileArchiveQueue,
            provider: MediaAlbumProvider,
            source: LocalSource,
            open: (JSONObject) -> InputStream,
            now: Long = System.currentTimeMillis(),
            stabilityMs: Long = STABILITY_MS,
            lease: SourceLease? = queue.sourceLease(source),
            cancelled: () -> Boolean = { false },
            onSelected: ((JSONObject) -> Unit)? = null,
            anchor: ((String) -> String?)? = null,
            reviewStaged: ((JSONObject, () -> InputStream) -> String)? = null
        ): JSONObject? = queue.prepare(
            source = source,
            open = open,
            unchanged = { candidate -> verifyLiveUnchanged(source, candidate, provider) },
            now = now,
            anchor = anchor,
            onSelected = onSelected,
            lease = lease,
            cancelled = cancelled,
            stabilityMs = stabilityMs,
            reviewStaged = reviewStaged
        )

        /**
         * Separates container/decode validation from OCR failure handling:
         * - Animated, motion-photo, multi-image, malformed, or undecodable inputs ALWAYS quarantine ("hold")
         *   whenever UploadGate blocked-text rules are active (even when `failureAction == "allow"`).
         * - Only OCR runtime failures on a valid decoded static image follow `config.uploadGate.failureAction`.
         */
        internal fun <T> reviewImageWithUploadGate(
            config: CollectorConfig,
            openStream: () -> InputStream,
            decodeStatic: (() -> InputStream) -> T?,
            recognizeDecoded: (T) -> String,
            releaseDecoded: (T) -> Unit = {}
        ): String {
            config.uploadGate.validate()
            if (!config.uploadGate.enabled || config.uploadGate.rules().isEmpty()) return "allow"
            when (AnimatedImageDetector.inspect(openStream)) {
                AnimatedImageDetector.Result.ANIMATED,
                AnimatedImageDetector.Result.MALFORMED -> return "hold"
                AnimatedImageDetector.Result.STATIC -> Unit
            }
            val decoded = try {
                decodeStatic(openStream)
            } catch (_: Exception) {
                null
            } ?: return "hold"
            return try {
                UploadGate.review(config.uploadGate) { recognizeDecoded(decoded) }
            } finally {
                runCatching { releaseDecoded(decoded) }
            }
        }

        internal fun reviewImageWithUploadGate(
            context: Context,
            config: CollectorConfig,
            openStream: () -> InputStream
        ): String = reviewImageWithUploadGate(
            config = config,
            openStream = openStream,
            decodeStatic = { streamOpener ->
                val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
                streamOpener().use { BitmapFactory.decodeStream(it, null, bounds) }
                if (bounds.outWidth <= 0 || bounds.outHeight <= 0) {
                    null
                } else {
                    var sampleSize = 1
                    val maxSide = maxOf(bounds.outWidth, bounds.outHeight)
                    while (maxSide / sampleSize > 1280) sampleSize *= 2
                    val decodeOpts = BitmapFactory.Options().apply {
                        inSampleSize = sampleSize
                        inPreferredConfig = Bitmap.Config.ARGB_8888
                    }
                    streamOpener().use { BitmapFactory.decodeStream(it, null, decodeOpts) }
                }
            },
            recognizeDecoded = { bitmap ->
                val ocr = CaptureOcr(context)
                try {
                    ocr.recognize(bitmap, config, null)
                } finally {
                    ocr.close()
                }
            },
            releaseDecoded = { bitmap -> bitmap.recycle() }
        )
    }
}

/**
 * Separate re-armed OneTimeWorkRequest listening to MediaStore content URI changes.
 * (WorkManager forbids ContentUriTriggers on PeriodicWorkRequest; periodic fallback runs in SourceWork.)
 */
class MediaAlbumTriggerWorker(context: Context, params: WorkerParameters) : Worker(context, params) {
    private val cancellation = CancellationSignal()
    override fun onStopped() { cancellation.cancel(); super.onStopped() }

    override fun doWork(): Result {
        val result = ConnectionGuard.sync {
            val store = applicationContext.localSources()
            val albumSources = store.sources().filter { it.enabled && it.kind == MediaAlbumSources.KIND }
            if (albumSources.isEmpty()) return@sync Result.success()
            if (!MediaAlbumPermissions.hasAnyAccess(applicationContext)) {
                albumSources.forEach { source ->
                    store.lease(source)?.let { lease -> store.status(source.id, "permission", lease = lease) }
                }
                return@sync Result.success()
            }
            var scannedAny = false
            for (source in albumSources) {
                if (isStopped) return@sync Result.retry()
                val lease = store.lease(source) ?: continue
                if (source.retention == "snapshot" && !source.centralProcessingConsent) {
                    store.status(source.id, "consent", lease = lease)
                    continue
                }
                try {
                    val complete = MediaAlbumSources(applicationContext, cancellation).scan(source)
                    store.status(source.id, if (complete) "scanned" else "partial", lease = lease)
                    scannedAny = true
                    if (!complete) SourceWork.continueScan(applicationContext, source.id, explicit = false)
                } catch (_: SecurityException) {
                    store.status(source.id, "permission", lease = lease)
                } catch (_: android.os.OperationCanceledException) {
                    return@sync Result.retry()
                } catch (_: Exception) {
                    store.status(source.id, "provider", lease = lease)
                }
            }
            if (scannedAny) SourceWork.upload(applicationContext, explicit = false)
            Result.success()
        } ?: Result.retry()
        // Re-arm content trigger whenever enabled permitted album sources remain.
        runCatching { MediaAlbumWork.arm(applicationContext) }
        return result
    }
}

internal object MediaAlbumWork {
    const val UNIQUE_TRIGGER_WORK = "mote-media-album-trigger"

    fun arm(context: Context) {
        val sources = runCatching { context.localSources().sources() }.getOrDefault(emptyList())
        val activeAlbums = sources.any { it.enabled && it.kind == MediaAlbumSources.KIND }
        val manager = WorkManager.getInstance(context)
        if (!activeAlbums || !MediaAlbumPermissions.hasAnyAccess(context)) {
            manager.cancelUniqueWork(UNIQUE_TRIGGER_WORK)
            return
        }
        val builder = Constraints.Builder()
            .addContentUriTrigger(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, true)
        runCatching { MediaStore.getExternalVolumeNames(context) }.getOrDefault(emptySet()).sorted().forEach { vol ->
            runCatching { builder.addContentUriTrigger(MediaStore.Images.Media.getContentUri(vol), true) }
        }
        val constraints = builder
            .setTriggerContentUpdateDelay(3, TimeUnit.SECONDS)
            .setTriggerContentMaxDelay(15, TimeUnit.SECONDS)
            .build()
        val request = OneTimeWorkRequestBuilder<MediaAlbumTriggerWorker>()
            .setConstraints(constraints)
            .build()
        manager.enqueueUniqueWork(UNIQUE_TRIGGER_WORK, ExistingWorkPolicy.REPLACE, request)
    }

    fun cancel(context: Context) {
        runCatching { WorkManager.getInstance(context).cancelUniqueWork(UNIQUE_TRIGGER_WORK) }
    }
}
