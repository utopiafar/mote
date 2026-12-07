package dev.mote.collector

import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.nio.file.Files
import java.security.MessageDigest

class MediaAlbumSyncTest {
    private val plainCipher = object : ByteCipher {
        override fun seal(bytes: ByteArray) = bytes
        override fun open(bytes: ByteArray) = bytes
    }

    private fun sampleItem(
        id: Long,
        gen: Long,
        name: String = "Screenshot_$id.png",
        volume: String = "external_primary",
        bucketId: String = "1001",
        bucketName: String = "Screenshots",
        relPath: String = "Pictures/Screenshots/",
        size: Long = 2048L,
        modifiedSec: Long = 1_760_000_000L + id,
        takenMs: Long = modifiedSec * 1000L,
        pending: Boolean = false,
        trashed: Boolean = false
    ) = MediaAlbumItem(
        mediaId = id,
        volumeName = volume,
        bucketId = bucketId,
        bucketDisplayName = bucketName,
        relativePath = relPath,
        displayName = name,
        mimeType = "image/png",
        sizeBytes = size,
        dateAddedSec = modifiedSec,
        dateModifiedSec = modifiedSec,
        dateTakenMs = takenMs,
        generationModified = gen,
        width = 1080,
        height = 2400,
        isPending = pending,
        isTrashed = trashed,
        contentUri = "content://media/$volume/images/media/$id"
    )

    private fun sha256(bytes: ByteArray): String =
        MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }

    private fun staticPngBytes(includeIend: Boolean = true, trailingBytes: ByteArray = byteArrayOf()): ByteArray {
        val out = ByteArrayOutputStream()
        out.write(byteArrayOf(0x89.toByte(), 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A))
        out.write(byteArrayOf(0, 0, 0, 13))
        out.write("IHDR".toByteArray(Charsets.US_ASCII))
        out.write(ByteArray(13))
        out.write(ByteArray(4))
        out.write(byteArrayOf(0, 0, 0, 4))
        out.write("IDAT".toByteArray(Charsets.US_ASCII))
        out.write(byteArrayOf(1, 2, 3, 4))
        out.write(ByteArray(4))
        if (includeIend) {
            out.write(byteArrayOf(0, 0, 0, 0))
            out.write("IEND".toByteArray(Charsets.US_ASCII))
            out.write(ByteArray(4))
        }
        if (trailingBytes.isNotEmpty()) out.write(trailingBytes)
        return out.toByteArray()
    }

    private fun jpegBytes(
        xmpApp1: String? = null,
        mpfApp2: Boolean = false,
        progressive: Boolean = false,
        includeEoi: Boolean = true,
        trailingAfterEoi: ByteArray = byteArrayOf()
    ): ByteArray {
        val out = ByteArrayOutputStream()
        out.write(byteArrayOf(0xFF.toByte(), 0xD8.toByte())) // SOI
        if (xmpApp1 != null) {
            val payload = xmpApp1.toByteArray(Charsets.ISO_8859_1)
            val len = payload.size + 2
            out.write(byteArrayOf(0xFF.toByte(), 0xE1.toByte(), ((len ushr 8) and 0xFF).toByte(), (len and 0xFF).toByte()))
            out.write(payload)
        }
        if (mpfApp2) {
            val payload = byteArrayOf('M'.code.toByte(), 'P'.code.toByte(), 'F'.code.toByte(), 0, 0, 0)
            val len = payload.size + 2
            out.write(byteArrayOf(0xFF.toByte(), 0xE2.toByte(), ((len ushr 8) and 0xFF).toByte(), (len and 0xFF).toByte()))
            out.write(payload)
        }
        // SOF0 / SOF2
        out.write(byteArrayOf(0xFF.toByte(), if (progressive) 0xC2.toByte() else 0xC0.toByte(), 0, 8, 8, 0, 1, 0, 1, 1))
        // SOS #1 + entropy data (including byte-stuffed FF 00)
        out.write(byteArrayOf(0xFF.toByte(), 0xDA.toByte(), 0, 4, 1, 0))
        out.write(byteArrayOf(0x11, 0xFF.toByte(), 0x00, 0x22))
        if (progressive) {
            // SOS #2 for progressive single-frame scan
            out.write(byteArrayOf(0xFF.toByte(), 0xDA.toByte(), 0, 4, 1, 0))
            out.write(byteArrayOf(0x33, 0x44))
        }
        if (includeEoi) out.write(byteArrayOf(0xFF.toByte(), 0xD9.toByte()))
        if (trailingAfterEoi.isNotEmpty()) out.write(trailingAfterEoi)
        return out.toByteArray()
    }

    private fun apngBytes(): ByteArray {
        val out = ByteArrayOutputStream()
        out.write(byteArrayOf(0x89.toByte(), 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A))
        out.write(byteArrayOf(0, 0, 0, 13))
        out.write("IHDR".toByteArray(Charsets.US_ASCII))
        out.write(ByteArray(13))
        out.write(ByteArray(4))
        // acTL animation control chunk before IDAT
        out.write(byteArrayOf(0, 0, 0, 8))
        out.write("acTL".toByteArray(Charsets.US_ASCII))
        out.write(byteArrayOf(0, 0, 0, 2, 0, 0, 0, 0))
        out.write(ByteArray(4))
        out.write(byteArrayOf(0, 0, 0, 4))
        out.write("IDAT".toByteArray(Charsets.US_ASCII))
        out.write(byteArrayOf(1, 2, 3, 4))
        out.write(ByteArray(4))
        return out.toByteArray()
    }

    private fun gifBytes(frames: Int, trailingAfterTrailer: ByteArray = byteArrayOf()): ByteArray {
        val out = ByteArrayOutputStream()
        out.write("GIF89a".toByteArray(Charsets.US_ASCII))
        out.write(byteArrayOf(1, 0, 1, 0, 0, 0, 0))
        repeat(frames) {
            out.write(0x2C)
            out.write(byteArrayOf(0, 0, 0, 0, 1, 0, 1, 0, 0))
            out.write(2)
            out.write(2); out.write(byteArrayOf(0x4C, 0x01))
            out.write(0)
        }
        out.write(0x3B)
        if (trailingAfterTrailer.isNotEmpty()) out.write(trailingAfterTrailer)
        return out.toByteArray()
    }

    private fun bmpBytes(trailingAfterDeclaredSize: ByteArray = byteArrayOf()): ByteArray {
        val total = 30
        val out = ByteArrayOutputStream()
        out.write("BM".toByteArray(Charsets.US_ASCII))
        out.write(byteArrayOf(total.toByte(), 0, 0, 0)) // declared size = 30
        out.write(ByteArray(total - 6))
        if (trailingAfterDeclaredSize.isNotEmpty()) out.write(trailingAfterDeclaredSize)
        return out.toByteArray()
    }

    private fun webpBytes(vp8xAnimated: Boolean = false, includeAnimChunk: Boolean = false): ByteArray {
        val body = ByteArrayOutputStream()
        if (vp8xAnimated) {
            body.write("VP8X".toByteArray(Charsets.US_ASCII))
            body.write(byteArrayOf(10, 0, 0, 0)) // len=10 LE
            body.write(byteArrayOf(0x02, 0, 0, 0, 0, 0, 0, 0, 0, 0)) // flags bit 0x02 = ANIMATION
        } else if (includeAnimChunk) {
            body.write("ANIM".toByteArray(Charsets.US_ASCII))
            body.write(byteArrayOf(6, 0, 0, 0))
            body.write(ByteArray(6))
        } else {
            body.write("VP8 ".toByteArray(Charsets.US_ASCII))
            body.write(byteArrayOf(4, 0, 0, 0))
            body.write(byteArrayOf(1, 2, 3, 4))
        }
        val payload = body.toByteArray()
        val riffLen = 4 + payload.size
        val out = ByteArrayOutputStream()
        out.write("RIFF".toByteArray(Charsets.US_ASCII))
        out.write(byteArrayOf((riffLen and 0xFF).toByte(), ((riffLen ushr 8) and 0xFF).toByte(), ((riffLen ushr 16) and 0xFF).toByte(), ((riffLen ushr 24) and 0xFF).toByte()))
        out.write("WEBP".toByteArray(Charsets.US_ASCII))
        out.write(payload)
        return out.toByteArray()
    }

    private fun writeBe32(out: ByteArrayOutputStream, v: Int) {
        out.write((v ushr 24) and 0xFF); out.write((v ushr 16) and 0xFF); out.write((v ushr 8) and 0xFF); out.write(v and 0xFF)
    }

    private fun writeBe16(out: ByteArrayOutputStream, v: Int) {
        out.write((v ushr 8) and 0xFF); out.write(v and 0xFF)
    }

    private fun box(type: String, body: ByteArray): ByteArray {
        val out = ByteArrayOutputStream()
        writeBe32(out, 8 + body.size)
        out.write(type.toByteArray(Charsets.US_ASCII))
        out.write(body)
        return out.toByteArray()
    }

    private fun heifBytes(
        majorBrand: String,
        compatBrand: String,
        includeMetaAndMdat: Boolean = true,
        includeMoov: Boolean = false,
        truncateMdat: Boolean = false,
        items: List<Pair<Int, String>> = listOf(1 to "hvc1", 2 to "Exif"),
        primaryItemId: Int? = 1,
        dimgRefs: List<Pair<Int, List<Int>>> = emptyList()
    ): ByteArray {
        val out = ByteArrayOutputStream()
        val ftypBody = ByteArrayOutputStream().apply {
            write(majorBrand.toByteArray(Charsets.US_ASCII))
            write(ByteArray(4))
            write(compatBrand.toByteArray(Charsets.US_ASCII))
        }.toByteArray()
        out.write(box("ftyp", ftypBody))
        if (includeMetaAndMdat) {
            val metaBody = ByteArrayOutputStream().apply {
                write(ByteArray(4)) // FullBox version+flags
                if (primaryItemId != null) {
                    val pitmBody = ByteArrayOutputStream().apply {
                        write(ByteArray(4)) // version 0 + flags
                        writeBe16(this, primaryItemId)
                    }.toByteArray()
                    write(box("pitm", pitmBody))
                }
                if (items.isNotEmpty()) {
                    val iinfBody = ByteArrayOutputStream().apply {
                        write(ByteArray(4)) // version 0 + flags
                        writeBe16(this, items.size)
                        for ((id, type) in items) {
                            val infeBody = ByteArrayOutputStream().apply {
                                write(byteArrayOf(2, 0, 0, 0)) // version 2 + flags
                                writeBe16(this, id)
                                writeBe16(this, 0) // protection index
                                write(type.toByteArray(Charsets.US_ASCII))
                                write(0) // null-terminated item_name
                            }.toByteArray()
                            write(box("infe", infeBody))
                        }
                    }.toByteArray()
                    write(box("iinf", iinfBody))
                }
                if (dimgRefs.isNotEmpty()) {
                    val irefBody = ByteArrayOutputStream().apply {
                        write(ByteArray(4)) // version 0 + flags
                        for ((from, tos) in dimgRefs) {
                            val refBody = ByteArrayOutputStream().apply {
                                writeBe16(this, from)
                                writeBe16(this, tos.size)
                                tos.forEach { writeBe16(this, it) }
                            }.toByteArray()
                            write(box("dimg", refBody))
                        }
                    }.toByteArray()
                    write(box("iref", irefBody))
                }
            }.toByteArray()
            out.write(box("meta", metaBody))
            writeBe32(out, 16)
            out.write("mdat".toByteArray(Charsets.US_ASCII))
            out.write(ByteArray(if (truncateMdat) 3 else 8))
        }
        if (includeMoov) {
            out.write(box("moov", ByteArray(4)))
        }
        return out.toByteArray()
    }

    private class FakeMediaAlbumProvider(
        override var supportsGeneration: Boolean = true,
        var access: MediaAccessLevel = MediaAccessLevel.FULL,
        var volumes: MutableList<String> = mutableListOf("external_primary"),
        var versions: MutableMap<String, String> = mutableMapOf("external_primary" to "vol-v1"),
        var fenceOverrides: MutableMap<String, Long> = mutableMapOf(),
        var items: MutableList<MediaAlbumItem> = mutableListOf(),
        var hashesByUri: MutableMap<String, String> = mutableMapOf(),
        var estimatedApp: EstimatedForegroundApp? = null
    ) : MediaAlbumProvider {
        var incrementalCalls = 0
        var fullCalls = 0
        var onFullPageFetched: ((volume: String, afterId: Long, result: List<MediaAlbumItem>) -> Unit)? = null

        override fun accessLevel() = access
        override fun activeVolumes(): List<String> = volumes.toList()
        override fun volumeVersion(volumeName: String) = versions[volumeName] ?: "vol-v1"
        override fun currentGenerationFence(volumeName: String): Long =
            fenceOverrides[volumeName] ?: items.filter { it.volumeName == volumeName }.maxOfOrNull { it.generationModified } ?: 0L

        override fun listBuckets(): List<MediaAlbumBucket> = emptyList()

        override fun queryIncremental(
            volumeName: String,
            bucketId: String,
            afterGeneration: Long,
            afterMediaId: Long,
            limit: Int
        ): List<MediaAlbumItem> {
            incrementalCalls++
            return items.filter {
                it.volumeName == volumeName && it.bucketId == bucketId &&
                    (it.generationModified > afterGeneration || (it.generationModified == afterGeneration && it.mediaId > afterMediaId))
            }
                .sortedWith(compareBy<MediaAlbumItem> { it.generationModified }.thenBy { it.mediaId })
                .take(limit)
        }

        override fun queryFull(volumeName: String, bucketId: String, afterMediaId: Long, limit: Int): List<MediaAlbumItem> {
            fullCalls++
            val result = items.filter { it.volumeName == volumeName && it.bucketId == bucketId && it.mediaId > afterMediaId }
                .sortedBy { it.mediaId }
                .take(limit)
            onFullPageFetched?.invoke(volumeName, afterMediaId, result)
            return result
        }

        override fun currentItem(volumeName: String, mediaId: Long): MediaAlbumItem? =
            items.find { it.volumeName == volumeName && it.mediaId == mediaId }

        override fun contentSha256(item: MediaAlbumItem): String? = hashesByUri[item.contentUri]

        override fun estimateForegroundApp(timestampMs: Long): EstimatedForegroundApp? = estimatedApp
    }

    @Test fun permissionMatrixDistinguishesApi29To36FullPartialAndDenied() {
        assertEquals(MediaAccessLevel.FULL, MediaAlbumPermissions.evaluate(29, true, false, false))
        assertEquals(MediaAccessLevel.DENIED, MediaAlbumPermissions.evaluate(32, false, true, true))
        assertArrayEquals(arrayOf("android.permission.READ_EXTERNAL_STORAGE"), MediaAlbumPermissions.requiredPermissions(29))

        assertEquals(MediaAccessLevel.FULL, MediaAlbumPermissions.evaluate(33, false, true, false))
        assertEquals(MediaAccessLevel.DENIED, MediaAlbumPermissions.evaluate(33, true, false, false))
        assertArrayEquals(arrayOf("android.permission.READ_MEDIA_IMAGES"), MediaAlbumPermissions.requiredPermissions(33))

        assertEquals(MediaAccessLevel.FULL, MediaAlbumPermissions.evaluate(34, false, true, true))
        assertEquals(MediaAccessLevel.PARTIAL_USER_SELECTED, MediaAlbumPermissions.evaluate(34, false, false, true))
        assertEquals(MediaAccessLevel.DENIED, MediaAlbumPermissions.evaluate(35, true, false, false))
        assertEquals(2, MediaAlbumPermissions.requiredPermissions(34).size)
    }

    @Test fun uriValidationAndScreenshotBucketPinningWorkDeterministically() {
        assertEquals("mote-media://volume/external_primary/bucket/-123456", MediaAlbumUri.forBucket("external_primary", "-123456"))
        assertEquals("external_primary", MediaAlbumUri.volumeName("mote-media://volume/external_primary/bucket/-123456"))
        assertEquals("-123456", MediaAlbumUri.bucketId("mote-media://volume/external_primary/bucket/-123456"))
        assertTrue(MediaAlbumUri.isValid("mote-media://volume/external_primary/bucket/1001"))

        assertEquals("mote-media://bucket/-123456", MediaAlbumUri.forBucket("-123456"))
        assertNull(MediaAlbumUri.volumeName("mote-media://bucket/-123456"))
        assertEquals("-123456", MediaAlbumUri.bucketId("mote-media://bucket/-123456"))
        assertTrue(MediaAlbumUri.isValid("mote-media://bucket/1001"))

        assertFalse(MediaAlbumUri.isValid("content://media/external/images/media"))
        assertFalse(MediaAlbumUri.isValid("mote-media://bucket/abc"))
        assertFalse(MediaAlbumUri.isValid("mote-media://volume/BAD!/bucket/1001"))

        assertTrue(MediaAlbumUri.isScreenshotBucket("Screenshots", "Pictures/Screenshots/"))
        assertTrue(MediaAlbumUri.isScreenshotBucket("Camera", "DCIM/Screenshots/"))
        assertTrue(MediaAlbumUri.isScreenshotBucket("截屏", "Pictures/"))
        assertFalse(MediaAlbumUri.isScreenshotBucket("Camera", "DCIM/Camera/"))
    }

    @Test fun albumSourceIdsAreScopedByDeviceAndVolume() {
        val bucketPrimary = MediaAlbumBucket("1001", "Screenshots", "Pictures/Screenshots/", 12, 1000L, true, "external_primary")
        val bucketSd = bucketPrimary.copy(volumeName = "1234-5678")
        val phoneA = MediaAlbumSources.sourceForBucket(bucketPrimary, deviceId = "device-phone-a")
        val phoneB = MediaAlbumSources.sourceForBucket(bucketPrimary, deviceId = "device-phone-b")
        val phoneASd = MediaAlbumSources.sourceForBucket(bucketSd, deviceId = "device-phone-a")

        assertNotEquals("Different devices must never share album sourceId", phoneA.id, phoneB.id)
        assertNotEquals("Different volumes on same device must not share album sourceId", phoneA.id, phoneASd.id)
        assertEquals("mote-media://volume/external_primary/bucket/1001", phoneA.uri)
        assertEquals("mote-media://volume/1234-5678/bucket/1001", phoneASd.uri)
        phoneA.validate()
        phoneASd.validate()
    }

    @Test fun incrementalGenerationScanSkipsPendingTrashedAndNeverDeletes() {
        val dir = Files.createTempDirectory("mote-album-sync").toFile()
        try {
            val queue = FileArchiveQueue(dir, plainCipher)
            val source = LocalSource(
                id = "android-album-dev1-1001",
                name = "Screenshots",
                kind = MediaAlbumSources.KIND,
                retention = "archive",
                uri = MediaAlbumUri.forBucket("external_primary", "1001"),
                tree = true,
                extensions = MediaAlbumSources.DEFAULT_EXTENSIONS,
                initialSync = "all"
            )
            val provider = FakeMediaAlbumProvider(
                items = mutableListOf(
                    sampleItem(id = 1, gen = 10),
                    sampleItem(id = 2, gen = 11, pending = true),
                    sampleItem(id = 3, gen = 12, trashed = true)
                ),
                estimatedApp = EstimatedForegroundApp("com.example.reader", "Reader")
            )
            val engine = MediaAlbumSyncEngine(queue, provider)

            assertTrue(engine.scan(source, nowMs = 1_000L))
            assertEquals(1, provider.fullCalls)
            assertEquals(0, provider.incrementalCalls)
            val initialRows = queue.rows(source.id)
            assertEquals(1, initialRows.size)
            val cand = initialRows.single().getJSONObject("candidate")
            assertEquals("content://media/external_primary/images/media/1", cand.getString("uri"))
            val origMeta = cand.getJSONObject("document").getJSONObject("originalMetadata")
            assertEquals("android_media_store", origMeta.getString("provider"))
            assertEquals("external_primary", origMeta.getString("volumeName"))
            assertTrue(origMeta.getBoolean("isScreenshotAlbum"))
            val est = origMeta.getJSONObject("estimatedForegroundApp")
            assertEquals("usage_stats_window_estimate", est.getString("basis"))
            assertEquals("com.example.reader", est.getString("packageName"))
            assertFalse(est.getBoolean("authoritative"))

            // Second scan uses incremental generation cursor and picks up newly finalized item #4.
            provider.items.add(sampleItem(id = 4, gen = 15))
            assertTrue(engine.scan(source, nowMs = 2_000L))
            assertEquals(1, provider.fullCalls)
            assertEquals(1, provider.incrementalCalls)
            assertEquals(2, queue.rows(source.id).size)

            // Missing rows under partial access must NEVER mark existing rows deleted.
            provider.access = MediaAccessLevel.PARTIAL_USER_SELECTED
            provider.items.removeAll { it.mediaId == 1L }
            assertTrue(engine.scan(source, nowMs = 3_000L))
            assertTrue(queue.rows(source.id).none { it.getJSONObject("candidate").optBoolean("deleted") })
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test fun incrementalPaginationPreservesGenerationTiesAcrossSliceBoundary() {
        val dir = Files.createTempDirectory("mote-album-ties").toFile()
        try {
            val queue = FileArchiveQueue(dir, plainCipher)
            val source = LocalSource(
                id = "android-album-ties",
                name = "Screenshots",
                kind = MediaAlbumSources.KIND,
                retention = "archive",
                uri = MediaAlbumUri.forBucket("external_primary", "1001"),
                tree = true,
                extensions = MediaAlbumSources.DEFAULT_EXTENSIONS,
                initialSync = "all"
            )
            val provider = FakeMediaAlbumProvider(
                items = mutableListOf(sampleItem(id = 1, gen = 10))
            )
            val engine = MediaAlbumSyncEngine(queue, provider, sliceLimit = 2)
            assertTrue(engine.scan(source, nowMs = 1_000L))
            assertEquals(1, queue.rows(source.id).size)

            // Batch transaction creates 5 photos sharing the exact same GENERATION_MODIFIED = 42.
            for (id in 2L..6L) provider.items.add(sampleItem(id = id, gen = 42))

            assertFalse("First incremental slice truncates at 2", engine.scan(source, nowMs = 2_000L))
            assertFalse("Second incremental slice resumes within gen=42 tie", engine.scan(source, nowMs = 3_000L))
            assertTrue("Third incremental slice finishes remaining gen=42 item", engine.scan(source, nowMs = 4_000L))

            val titles = queue.rows(source.id).map { it.getJSONObject("candidate").getString("title") }.toSet()
            assertEquals(6, titles.size)
            for (id in 1L..6L) assertTrue("Missing tie item $id", "Screenshot_$id.png" in titles)
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test fun fullReconciliationUsesPreScanGenerationFenceToCatchConcurrentModification() {
        val dir = Files.createTempDirectory("mote-album-fence").toFile()
        try {
            val queue = FileArchiveQueue(dir, plainCipher)
            val source = LocalSource(
                id = "android-album-fence",
                name = "Screenshots",
                kind = MediaAlbumSources.KIND,
                retention = "archive",
                uri = MediaAlbumUri.forBucket("external_primary", "1001"),
                tree = true,
                extensions = MediaAlbumSources.DEFAULT_EXTENSIONS,
                initialSync = "all"
            )
            val provider = FakeMediaAlbumProvider(
                items = mutableListOf(
                    sampleItem(id = 1, gen = 10, size = 1000L),
                    sampleItem(id = 2, gen = 20, size = 2000L)
                )
            )
            val engine = MediaAlbumSyncEngine(queue, provider, sliceLimit = 1)

            // Slice 1: full scan page 1 captures fence=20 and scans item #1 (gen=10, size=1000).
            assertFalse(engine.scan(source, nowMs = 1_000L))
            val beforeEdit = queue.rows(source.id).single().getJSONObject("candidate")
            assertEquals(1000L, beforeEdit.getJSONObject("metadata").getJSONObject("file").getLong("sizeBytes"))

            // Concurrently before page 2: already-scanned item #1 is modified (gen=21, size=1555)
            // AND item #2 gets bumped even higher (gen=30)!
            provider.items[0] = sampleItem(id = 1, gen = 21, size = 1555L)
            provider.items[1] = sampleItem(id = 2, gen = 30, size = 2000L)

            // Slice 2: full scan page 2 finishes _ID ordering, detects fence advance, returns false to replay from fence.
            assertFalse(engine.scan(source, nowMs = 2_000L))
            // Slice 3 (sliceLimit=1): incremental replay from fence=20 catches concurrent edit on item #1 (gen=21), truncates before item #2 (gen=30).
            assertFalse(engine.scan(source, nowMs = 3_000L))
            // Slice 4: incremental replay finishes item #2 (gen=30) and completes scan.
            assertTrue(engine.scan(source, nowMs = 4_000L))

            val item1Row = queue.rows(source.id).single { it.getJSONObject("candidate").getString("title") == "Screenshot_1.png" }
            assertEquals(1555L, item1Row.getJSONObject("candidate").getJSONObject("metadata").getJSONObject("file").getLong("sizeBytes"))
            assertEquals(21L, item1Row.getJSONObject("candidate").getJSONObject("_mediaFingerprint").getLong("generationModified"))
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test fun volumeVersionResetReconcilesForgottenIdReassignmentAndAllowsIdReuse() {
        val dir = Files.createTempDirectory("mote-album-reset-id").toFile()
        try {
            val queue = FileArchiveQueue(dir, plainCipher)
            val source = LocalSource(
                id = "android-album-reset",
                name = "Screenshots",
                kind = MediaAlbumSources.KIND,
                retention = "archive",
                uri = MediaAlbumUri.forBucket("external_primary", "1001"),
                tree = true,
                extensions = MediaAlbumSources.DEFAULT_EXTENSIONS,
                initialSync = "all"
            )
            val photoABytes = staticPngBytes() + "photo-a-payload".toByteArray()
            val photoBBytes = staticPngBytes() + "photo-b-renamed-payload".toByteArray()
            val photoCBytes = staticPngBytes() + "unrelated-photo-c".toByteArray()
            val photoAHash = sha256(photoABytes)
            val photoBHash = sha256(photoBBytes)

            val itemA = sampleItem(id = 101, gen = 10, name = "A.png", size = photoABytes.size.toLong(), modifiedSec = 1_760_000_101L)
            val itemB = sampleItem(id = 102, gen = 11, name = "B.png", size = photoBBytes.size.toLong(), modifiedSec = 1_760_000_102L)
            val provider = FakeMediaAlbumProvider(
                items = mutableListOf(itemA, itemB),
                hashesByUri = mutableMapOf(itemA.contentUri to photoAHash, itemB.contentUri to photoBHash)
            )
            val engine = MediaAlbumSyncEngine(queue, provider)
            assertTrue(engine.scan(source, nowMs = 1_000L))

            // Prepare both items and mark BOTH forgotten (simulating Central 410 tombstone with retained sha256).
            val prepared1 = MediaAlbumSources.prepareWith(queue, provider, source, now = 10_000L, open = { cand ->
                val uri = cand.getString("uri")
                ByteArrayInputStream(if (uri == itemA.contentUri) photoABytes else photoBBytes)
            })
            assertNotNull(prepared1)
            queue.markForgotten(source, prepared1!!)

            val prepared2 = MediaAlbumSources.prepareWith(queue, provider, source, now = 10_000L, open = { cand ->
                val uri = cand.getString("uri")
                ByteArrayInputStream(if (uri == itemA.contentUri) photoABytes else photoBBytes)
            })
            assertNotNull(prepared2)
            queue.markForgotten(source, prepared2!!)
            assertNull("Nothing pending after both forgotten", MediaAlbumSources.prepareWith(queue, provider, source, now = 20_000L, open = { ByteArrayInputStream(byteArrayOf()) }))

            // MediaStore DB rebuilds (vol-v1 -> vol-v2):
            // 1. Forgotten Photo A is reassigned to mediaId=901 (same path & mtime).
            // 2. Forgotten Photo B is reassigned to mediaId=902 AND renamed with new mtime (matched via retained contentHash!).
            // 3. Brand-new unrelated Photo C REUSES old mediaId=101!
            val reassignedA = sampleItem(id = 901, gen = 1, name = "A.png", size = photoABytes.size.toLong(), modifiedSec = 1_760_000_101L)
            val reassignedRenamedB = sampleItem(id = 902, gen = 2, name = "B_renamed.png", size = photoBBytes.size.toLong(), modifiedSec = 1_760_999_999L, takenMs = 0L)
            val reusedIdPhotoC = sampleItem(id = 101, gen = 3, name = "BrandNew_C.png", size = photoCBytes.size.toLong(), modifiedSec = 1_760_000_999L)

            provider.versions["external_primary"] = "vol-v2"
            provider.items = mutableListOf(reusedIdPhotoC, reassignedA, reassignedRenamedB)
            provider.hashesByUri = mutableMapOf(
                reassignedA.contentUri to photoAHash,
                reassignedRenamedB.contentUri to photoBHash,
                reusedIdPhotoC.contentUri to sha256(photoCBytes)
            )

            assertTrue(engine.scan(source, nowMs = 30_000L))

            // Exactly 3 rows exist: A (still forgotten), B (still forgotten), C (new identity, ready to prepare!).
            val rows = queue.rows(source.id)
            assertEquals(3, rows.size)
            assertEquals(2, rows.count { it.optBoolean("forgotten") })

            val nextPrepared = MediaAlbumSources.prepareWith(queue, provider, source, now = 40_000L, open = {
                ByteArrayInputStream(photoCBytes)
            })
            assertNotNull("Unrelated photo reusing old mediaId=101 must sync cleanly", nextPrepared)
            assertEquals("BrandNew_C.png", nextPrepared!!.getJSONObject("candidate").getString("title"))
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test fun concreteMultiVolumeTrackingIsolatesSecondaryVolumeReset() {
        val dir = Files.createTempDirectory("mote-album-multivol").toFile()
        try {
            val queue = FileArchiveQueue(dir, plainCipher)
            // Legacy un-scoped bucket URI scans all active concrete volumes with independent per-volume cursors.
            val source = LocalSource(
                id = "android-album-legacy-multi",
                name = "Screenshots",
                kind = MediaAlbumSources.KIND,
                retention = "archive",
                uri = MediaAlbumUri.forBucket("1001"),
                tree = true,
                extensions = MediaAlbumSources.DEFAULT_EXTENSIONS,
                initialSync = "all"
            )
            val provider = FakeMediaAlbumProvider(
                volumes = mutableListOf("external_primary", "sd_card_1"),
                versions = mutableMapOf("external_primary" to "p-v1", "sd_card_1" to "sd-v1"),
                items = mutableListOf(
                    sampleItem(id = 1, gen = 50, volume = "external_primary", name = "primary_1.png"),
                    sampleItem(id = 10, gen = 90, volume = "sd_card_1", name = "sd_10.png")
                )
            )
            val engine = MediaAlbumSyncEngine(queue, provider)
            assertTrue(engine.scan(source, nowMs = 1_000L))
            assertEquals(2, queue.rows(source.id).size)

            // Secondary SD volume resets (version sd-v1 -> sd-v2) with lower generation numbers (gen=2 < old 90),
            // while external_primary stays at p-v1!
            provider.versions["sd_card_1"] = "sd-v2"
            provider.items.add(sampleItem(id = 11, gen = 2, volume = "sd_card_1", name = "sd_11_after_reset.png"))

            assertTrue(engine.scan(source, nowMs = 2_000L))
            val titles = queue.rows(source.id).map { it.getJSONObject("candidate").getString("title") }.toSet()
            assertTrue("Secondary volume reset must discover new photo with lower generation", "sd_11_after_reset.png" in titles)
            assertEquals(3, titles.size)
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test fun prepareRevalidatesAlbumMembershipPathSizeMtimeGenerationAndVolumeVersion() {
        val dir = Files.createTempDirectory("mote-album-revalidate").toFile()
        try {
            val queue = FileArchiveQueue(dir, plainCipher)
            val source = LocalSource(
                id = "android-album-revalidate",
                name = "Screenshots",
                kind = MediaAlbumSources.KIND,
                retention = "archive",
                uri = MediaAlbumUri.forBucket("external_primary", "1001"),
                tree = true,
                extensions = MediaAlbumSources.DEFAULT_EXTENSIONS,
                excluded = "*secret*",
                initialSync = "all"
            )
            val payload = staticPngBytes()
            val original = sampleItem(id = 7, gen = 25, size = payload.size.toLong(), modifiedSec = 1_760_000_007L)
            val provider = FakeMediaAlbumProvider(items = mutableListOf(original))
            val engine = MediaAlbumSyncEngine(queue, provider)
            assertTrue(engine.scan(source, nowMs = 1_000L))

            val cand = queue.rows(source.id).single().getJSONObject("candidate")
            assertTrue(MediaAlbumSources.verifyLiveUnchanged(source, cand, provider))

            // 1. Moved outside selected album (same size, same mediaId, different bucketId) -> REJECTED!
            provider.items[0] = original.copy(bucketId = "9999", bucketDisplayName = "Private")
            assertFalse(MediaAlbumSources.verifyLiveUnchanged(source, cand, provider))

            // 2. Same-size edit bumping generationModified / dateModifiedSec -> REJECTED!
            provider.items[0] = original.copy(generationModified = 26)
            assertFalse(MediaAlbumSources.verifyLiveUnchanged(source, cand, provider))
            provider.items[0] = original.copy(dateModifiedSec = original.dateModifiedSec + 1)
            assertFalse(MediaAlbumSources.verifyLiveUnchanged(source, cand, provider))

            // 3. Renamed to excluded path -> REJECTED!
            provider.items[0] = original.copy(displayName = "my_secret_shot.png")
            assertFalse(MediaAlbumSources.verifyLiveUnchanged(source, cand, provider))

            // 4. Volume version changed -> REJECTED!
            provider.items[0] = original
            provider.versions["external_primary"] = "vol-v2"
            assertFalse(MediaAlbumSources.verifyLiveUnchanged(source, cand, provider))

            // 5. Restored matching live row succeeds AND strips _mediaFingerprint from wire manifest!
            provider.versions["external_primary"] = "vol-v1"
            val prepared = MediaAlbumSources.prepareWith(queue, provider, source, now = 10_000L, open = { ByteArrayInputStream(payload) })
            assertNotNull(prepared)
            val wireItem = prepared!!.getJSONObject("pending").getJSONObject("manifest").getJSONObject("item")
            assertFalse("Local _mediaFingerprint must never be sent to Central", wireItem.has("_mediaFingerprint"))
            assertFalse("Local _relativePath must never be sent to Central", wireItem.has("_relativePath"))
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test fun animatedMotionAndMalformedImagesAreQuarantinedEvenWhenFailureActionIsAllow() {
        val gateAllowOnFailure = CollectorConfig(
            deviceName = "test-phone",
            uploadGate = UploadGateConfig(enabled = true, blockedText = "SECRET_TOKEN", failureAction = "allow")
        )
        var decodeCalls = 0
        var ocrCalls = 0
        fun review(
            bytes: ByteArray,
            decodeSucceeds: Boolean = true,
            ocrResult: String = "benign text",
            ocrThrows: Boolean = false
        ): String = MediaAlbumSources.reviewImageWithUploadGate(
            config = gateAllowOnFailure,
            openStream = { ByteArrayInputStream(bytes) },
            decodeStatic = {
                decodeCalls++
                if (decodeSucceeds) "decoded-frame" else null
            },
            recognizeDecoded = {
                ocrCalls++
                if (ocrThrows) throw IllegalStateException("transient OCR engine failure")
                ocrResult
            }
        )

        // 1. Animated, Motion Photo, MPF, multi-image HEIF collections, and trailing payloads MUST quarantine ("hold")!
        assertEquals("hold", review(gifBytes(frames = 2)))
        assertEquals("hold", review(gifBytes(frames = 1, trailingAfterTrailer = jpegBytes()))) // GIF + appended payload
        assertEquals("hold", review(bmpBytes(trailingAfterDeclaredSize = jpegBytes()))) // BMP + appended payload
        assertEquals("hold", review(webpBytes(vp8xAnimated = true)))
        assertEquals("hold", review(webpBytes(includeAnimChunk = true)))
        assertEquals("hold", review(apngBytes()))
        assertEquals("hold", review(heifBytes("msf1", "heic")))
        assertEquals("hold", review(heifBytes("mif1", "avis")))
        assertEquals("hold", review(heifBytes("heic", "mif1", includeMoov = true)))
        // Multi-image HEIF collection with two independent hvc1 images (no sequence brands, no moov) -> HOLD!
        assertEquals("hold", review(heifBytes("heic", "mif1", items = listOf(1 to "hvc1", 2 to "hvc1"), primaryItemId = 1)))
        // HEIF with secondary thumbnail/aux image not part of primary grid -> HOLD!
        assertEquals("hold", review(heifBytes("heic", "mif1", items = listOf(1 to "hvc1", 2 to "jpeg"), primaryItemId = 1)))
        // HEIF missing pitm/iinf cannot prove single image -> HOLD!
        assertEquals("hold", review(heifBytes("heic", "mif1", items = emptyList(), primaryItemId = null)))
        assertEquals("hold", review(jpegBytes(xmpApp1 = "http://ns.adobe.com/xap/1.0/\u0000<x GCamera:MotionPhoto=\"1\"/>")))
        assertEquals("hold", review(jpegBytes(mpfApp2 = true)))
        assertEquals("hold", review(jpegBytes(trailingAfterEoi = "MotionPhoto_Data\u0000\u0000\u0000\u0014ftypmp42".toByteArray(Charsets.ISO_8859_1))))
        assertEquals("hold", review(jpegBytes(trailingAfterEoi = jpegBytes()))) // second embedded JPEG after EOI

        // 2. Truncated / malformed recognized containers MUST quarantine ("hold") even with failureAction="allow"!
        assertEquals("hold", review(staticPngBytes(includeIend = false))) // truncated PNG missing IEND
        assertEquals("hold", review(jpegBytes(includeEoi = false))) // truncated JPEG missing EOI
        assertEquals("hold", review(heifBytes("heic", "mif1", includeMetaAndMdat = false))) // ftyp-only truncated HEIF
        assertEquals("hold", review(heifBytes("heic", "mif1", truncateMdat = true))) // truncated HEIF mdat
        assertEquals("hold", review(webpBytes(vp8xAnimated = false).copyOf(16))) // truncated WebP
        assertEquals("hold", review(byteArrayOf(0x00, 0x01, 0x02))) // unknown header
        assertEquals("Animated/motion/multi-image/malformed containers must never reach single-frame decode or OCR", 0, decodeCalls)
        assertEquals(0, ocrCalls)

        // 3. Undecodable static container MUST hold even when failureAction="allow"!
        assertEquals("hold", review(staticPngBytes(), decodeSucceeds = false))
        assertEquals(1, decodeCalls)
        assertEquals(0, ocrCalls)

        // 4. Valid single-image static containers (including tiled single-image grid HEIC, BMP, and baseline/progressive JPEG) undergo OCR review!
        assertEquals("allow", review(gifBytes(frames = 1), ocrResult = "safe static gif"))
        assertEquals("allow", review(bmpBytes(), ocrResult = "safe bmp"))
        assertEquals("drop", review(webpBytes(vp8xAnimated = false), ocrResult = "contains SECRET_TOKEN"))
        assertEquals("allow", review(staticPngBytes(), ocrResult = "safe png"))
        assertEquals("allow", review(heifBytes("heic", "mif1"), ocrResult = "safe single heic"))
        assertEquals("allow", review(heifBytes("heic", "mif1", items = listOf(1 to "grid", 2 to "hvc1", 3 to "hvc1", 4 to "Exif"), primaryItemId = 1, dimgRefs = listOf(1 to listOf(2, 3))), ocrResult = "safe tiled grid heic"))
        assertEquals("allow", review(jpegBytes(progressive = false), ocrResult = "safe jpeg"))
        assertEquals("allow", review(jpegBytes(progressive = true), ocrResult = "safe progressive jpeg"))
        assertEquals(8, ocrCalls)

        // 5. Runtime OCR failure on a valid decoded static image follows configured failureAction.
        assertEquals("allow", review(staticPngBytes(), ocrThrows = true))

        // 6. Disabled UploadGate allows animated images without blocking.
        val gateOff = CollectorConfig(deviceName = "test-phone", uploadGate = UploadGateConfig(enabled = false, blockedText = "SECRET_TOKEN"))
        assertEquals("allow", MediaAlbumSources.reviewImageWithUploadGate(gateOff, { ByteArrayInputStream(gifBytes(2)) }, { error("should not run") }, { error("should not run") }))
    }

    @Test fun duplicateEncounteredBeforeOriginalDuringResetNeverResurrectsForgottenPhoto() {
        val dir = Files.createTempDirectory("mote-album-dup-forgotten").toFile()
        try {
            val queue = FileArchiveQueue(dir, plainCipher)
            val source = LocalSource(
                id = "android-album-dup",
                name = "Screenshots",
                kind = MediaAlbumSources.KIND,
                retention = "archive",
                uri = MediaAlbumUri.forBucket("external_primary", "1001"),
                tree = true,
                extensions = MediaAlbumSources.DEFAULT_EXTENSIONS,
                initialSync = "all"
            )
            val secretBytes = staticPngBytes()
            val secretHash = sha256(secretBytes)
            val orig = sampleItem(id = 101, gen = 10, name = "Original.png", size = secretBytes.size.toLong(), modifiedSec = 1_760_000_101L)
            val provider = FakeMediaAlbumProvider(
                items = mutableListOf(orig),
                hashesByUri = mutableMapOf(orig.contentUri to secretHash)
            )
            val engine = MediaAlbumSyncEngine(queue, provider)
            assertTrue(engine.scan(source, nowMs = 1_000L))
            val prepared = MediaAlbumSources.prepareWith(queue, provider, source, now = 10_000L, open = { ByteArrayInputStream(secretBytes) })
            assertNotNull(prepared)
            queue.markForgotten(source, prepared!!)

            // Reset occurs: a duplicate copy gets LOWER mediaId (500) so it is encountered FIRST by _ID ASC,
            // while the original photo is reassigned to HIGHER mediaId (900) and encountered SECOND!
            val duplicateFirst = sampleItem(id = 500, gen = 1, name = "Original_copy.png", size = secretBytes.size.toLong(), modifiedSec = 1_760_999_500L, takenMs = 0L)
            val originalSecond = sampleItem(id = 900, gen = 2, name = "Original.png", size = secretBytes.size.toLong(), modifiedSec = 1_760_000_101L)
            provider.versions["external_primary"] = "vol-v2"
            provider.items = mutableListOf(duplicateFirst, originalSecond)
            provider.hashesByUri = mutableMapOf(
                duplicateFirst.contentUri to secretHash,
                originalSecond.contentUri to secretHash
            )

            assertTrue(engine.scan(source, nowMs = 20_000L))
            // Neither the duplicate nor the original may resurrect into a new live row!
            assertEquals(1, queue.rows(source.id).size)
            assertTrue(queue.rows(source.id).single().optBoolean("forgotten"))
            assertNull(MediaAlbumSources.prepareWith(queue, provider, source, now = 30_000L, open = { ByteArrayInputStream(secretBytes) }))
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test fun hashReadFailureOnResetFailsClosedInsteadOfResurrectingForgottenPhoto() {
        val dir = Files.createTempDirectory("mote-album-hash-fail").toFile()
        try {
            val queue = FileArchiveQueue(dir, plainCipher)
            val source = LocalSource(
                id = "android-album-hashfail",
                name = "Screenshots",
                kind = MediaAlbumSources.KIND,
                retention = "archive",
                uri = MediaAlbumUri.forBucket("external_primary", "1001"),
                tree = true,
                extensions = MediaAlbumSources.DEFAULT_EXTENSIONS,
                initialSync = "all"
            )
            val secretBytes = staticPngBytes()
            val secretHash = sha256(secretBytes)
            val orig = sampleItem(id = 101, gen = 10, name = "Original.png", size = secretBytes.size.toLong(), modifiedSec = 1_760_000_101L)
            val provider = FakeMediaAlbumProvider(
                items = mutableListOf(orig),
                hashesByUri = mutableMapOf(orig.contentUri to secretHash)
            )
            val engine = MediaAlbumSyncEngine(queue, provider)
            assertTrue(engine.scan(source, nowMs = 1_000L))
            val prepared = MediaAlbumSources.prepareWith(queue, provider, source, now = 10_000L, open = { ByteArrayInputStream(secretBytes) })
            assertNotNull(prepared)
            queue.markForgotten(source, prepared!!)

            // Reset + rename, AND transient contentSha256 read failure (returns null)!
            val renamed = sampleItem(id = 777, gen = 1, name = "RenamedAfterRebuild.png", size = secretBytes.size.toLong(), modifiedSec = 1_760_999_777L, takenMs = 0L)
            provider.versions["external_primary"] = "vol-v2"
            provider.items = mutableListOf(renamed)
            provider.hashesByUri.clear() // simulates unreadable stream / transient I/O error

            try {
                engine.scan(source, nowMs = 20_000L)
                fail("Hash-read failure against size-matching forgotten tombstone must fail closed")
            } catch (_: IllegalStateException) {
                // Expected retryable error
            }
            // No new row or bogus binding may have been created!
            assertEquals(1, queue.rows(source.id).size)
            assertTrue(queue.rows(source.id).single().optBoolean("forgotten"))

            // Once provider becomes readable again, retry matches forgotten tombstone and stays suppressed!
            provider.hashesByUri[renamed.contentUri] = secretHash
            assertTrue(engine.scan(source, nowMs = 30_000L))
            assertEquals(1, queue.rows(source.id).size)
            assertTrue(queue.rows(source.id).single().optBoolean("forgotten"))
            assertNull(MediaAlbumSources.prepareWith(queue, provider, source, now = 40_000L, open = { ByteArrayInputStream(secretBytes) }))
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test fun api29ResetAndSecondaryVolumeInvalidateStaleBindingsConservatively() {
        val dir = Files.createTempDirectory("mote-album-api29").toFile()
        try {
            val queue = FileArchiveQueue(dir, plainCipher)
            val source = LocalSource(
                id = "android-album-api29",
                name = "Screenshots",
                kind = MediaAlbumSources.KIND,
                retention = "archive",
                uri = MediaAlbumUri.forBucket("1001"),
                tree = true,
                extensions = MediaAlbumSources.DEFAULT_EXTENSIONS,
                initialSync = "all"
            )
            val bytesA = staticPngBytes()
            val bytesNew = staticPngBytes() + byteArrayOf(0) // distinct size
            val hashA = sha256(bytesA)
            val itemSec = sampleItem(id = 40, gen = 0, volume = "sd_card_1", name = "OldSd.png", size = bytesA.size.toLong(), modifiedSec = 1_760_000_040L)
            val provider = FakeMediaAlbumProvider(
                supportsGeneration = false,
                volumes = mutableListOf("sd_card_1"),
                versions = mutableMapOf("sd_card_1" to "api29:global-v1:secondary"),
                items = mutableListOf(itemSec),
                hashesByUri = mutableMapOf(itemSec.contentUri to hashA)
            )
            val engine = MediaAlbumSyncEngine(queue, provider)
            assertTrue(engine.scan(source, nowMs = 1_000L))
            val prepared = MediaAlbumSources.prepareWith(queue, provider, source, now = 10_000L, open = { ByteArrayInputStream(bytesA) })
            assertNotNull(prepared)
            queue.markForgotten(source, prepared!!)

            // Even if global API 29 version string didn't change, secondary volume rebuilds:
            // OldSd.png moves to id=88, unrelated NewSd.png reuses id=40!
            val movedForgotten = sampleItem(id = 88, gen = 0, volume = "sd_card_1", name = "OldSd.png", size = bytesA.size.toLong(), modifiedSec = 1_760_000_040L)
            val reusedIdNew = sampleItem(id = 40, gen = 0, volume = "sd_card_1", name = "NewSd.png", size = bytesNew.size.toLong(), modifiedSec = 1_760_000_500L)
            provider.items = mutableListOf(reusedIdNew, movedForgotten)
            provider.hashesByUri = mutableMapOf(movedForgotten.contentUri to hashA, reusedIdNew.contentUri to sha256(bytesNew))

            assertTrue(engine.scan(source, nowMs = 20_000L))
            assertEquals(2, queue.rows(source.id).size)
            assertEquals(1, queue.rows(source.id).count { it.optBoolean("forgotten") })
            val next = MediaAlbumSources.prepareWith(queue, provider, source, now = 30_000L, open = { ByteArrayInputStream(bytesNew) })
            assertNotNull(next)
            assertEquals("NewSd.png", next!!.getJSONObject("candidate").getString("title"))
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test fun permissionExpansionMidPaginationAndMidReplayRestartsReconciliationForOlderPhotos() {
        val dir = Files.createTempDirectory("mote-album-midscan-grant").toFile()
        try {
            val queue = FileArchiveQueue(dir, plainCipher)
            val source = LocalSource(
                id = "android-album-midscan",
                name = "Screenshots",
                kind = MediaAlbumSources.KIND,
                retention = "archive",
                uri = MediaAlbumUri.forBucket("external_primary", "1001"),
                tree = true,
                extensions = MediaAlbumSources.DEFAULT_EXTENSIONS,
                initialSync = "all"
            )

            // Part A: Permission upgrades PARTIAL -> FULL in the middle of active fullScan pagination!
            val provider = FakeMediaAlbumProvider(
                access = MediaAccessLevel.PARTIAL_USER_SELECTED,
                items = mutableListOf(
                    sampleItem(id = 50, gen = 500, name = "mid_50.png"),
                    sampleItem(id = 60, gen = 510, name = "mid_60.png")
                )
            )
            val engine = MediaAlbumSyncEngine(queue, provider, sliceLimit = 1)
            assertFalse("Slice 1 scans id=50 and pauses pagination at fullScanAfterId=50", engine.scan(source, nowMs = 1_000L))

            // Upgrade PARTIAL -> FULL between pages, revealing older photo id=10 (below fullScanAfterId=50!).
            provider.access = MediaAccessLevel.FULL
            provider.items.add(0, sampleItem(id = 10, gen = 5, name = "older_10.png"))

            var done = false
            var steps = 0
            while (!done && steps++ < 10) {
                done = engine.scan(source, nowMs = 2_000L + steps * 1_000L)
            }
            assertTrue(done)
            val afterPartA = queue.rows(source.id).map { it.getJSONObject("candidate").getString("title") }.toSet()
            assertEquals(setOf("older_10.png", "mid_50.png", "mid_60.png"), afterPartA)

            // Part B: Permission expansion / forceFullReconcile arrives while replayPending=true!
            // Trigger a full scan with concurrent modification so replayPending=true is persisted.
            queue.updateState(source.id) { st -> st.getJSONObject("mediaState").put("forceFullReconcile", true) }
            assertFalse(engine.scan(source, nowMs = 20_000L)) // id=10 (fence=510)
            assertFalse(engine.scan(source, nowMs = 21_000L)) // id=50
            // Concurrent edit bumps gen > 510 before final page finishes -> sets replayPending=true!
            provider.items[1] = sampleItem(id = 50, gen = 600, name = "mid_50.png", size = 3000L)
            assertFalse("Final full page detects fence advance and enters replayPending", engine.scan(source, nowMs = 22_000L))

            // Before replay slice executes, a new older photo (id=2, gen=1 < fence=510) becomes accessible via grant expansion!
            provider.items.add(0, sampleItem(id = 2, gen = 1, name = "oldest_replay_2.png"))
            queue.updateState(source.id) { st -> st.getJSONObject("mediaState").put("forceFullReconcile", true) }

            done = false
            steps = 0
            while (!done && steps++ < 10) {
                done = engine.scan(source, nowMs = 30_000L + steps * 1_000L)
            }
            assertTrue(done)
            val afterPartB = queue.rows(source.id).map { it.getJSONObject("candidate").getString("title") }.toSet()
            assertEquals(setOf("oldest_replay_2.png", "older_10.png", "mid_50.png", "mid_60.png"), afterPartB)
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test fun expandedPhotoGrantsAndPartialAccessReconcileOlderAccessiblePhotos() {
        val dir = Files.createTempDirectory("mote-album-grants").toFile()
        try {
            val queue = FileArchiveQueue(dir, plainCipher)
            val source = LocalSource(
                id = "android-album-grants",
                name = "Screenshots",
                kind = MediaAlbumSources.KIND,
                retention = "archive",
                uri = MediaAlbumUri.forBucket("external_primary", "1001"),
                tree = true,
                extensions = MediaAlbumSources.DEFAULT_EXTENSIONS,
                initialSync = "all"
            )
            // Initial PARTIAL_USER_SELECTED grant only exposes a recent photo (gen=500).
            val provider = FakeMediaAlbumProvider(
                access = MediaAccessLevel.PARTIAL_USER_SELECTED,
                items = mutableListOf(sampleItem(id = 50, gen = 500, name = "recent_50.png"))
            )
            val engine = MediaAlbumSyncEngine(queue, provider)
            assertTrue(engine.scan(source, nowMs = 1_000L))
            assertEquals(1, queue.rows(source.id).size)

            // User picks an OLDER existing photo (gen=100 < 500) while still under PARTIAL_USER_SELECTED.
            provider.items.add(0, sampleItem(id = 10, gen = 100, name = "older_partial_10.png"))
            assertTrue(engine.scan(source, nowMs = 2_000L))
            val afterPartialExpand = queue.rows(source.id).map { it.getJSONObject("candidate").getString("title") }.toSet()
            assertTrue("Partial-access reconciliation must discover newly granted older photo", "older_partial_10.png" in afterPartialExpand)

            // User upgrades permission from PARTIAL_USER_SELECTED -> FULL, revealing even older photo (gen=5 < 500).
            provider.access = MediaAccessLevel.FULL
            provider.items.add(0, sampleItem(id = 1, gen = 5, name = "oldest_full_1.png"))
            assertTrue(engine.scan(source, nowMs = 3_000L))
            val afterFullUpgrade = queue.rows(source.id).map { it.getJSONObject("candidate").getString("title") }.toSet()
            assertEquals(setOf("oldest_full_1.png", "older_partial_10.png", "recent_50.png"), afterFullUpgrade)

            // Subsequent scan under FULL with unchanged access uses incremental mode cleanly.
            val fullCallsBefore = provider.fullCalls
            provider.items.add(sampleItem(id = 60, gen = 600, name = "newest_60.png"))
            assertTrue(engine.scan(source, nowMs = 4_000L))
            assertEquals(fullCallsBefore, provider.fullCalls)
            assertEquals(4, queue.rows(source.id).size)
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test fun uploadGateDropAndHoldAreEnforcedBeforeCommittingPendingManifest() {
        val dir = Files.createTempDirectory("mote-album-gate").toFile()
        try {
            val queue = FileArchiveQueue(dir, plainCipher)
            val source = LocalSource(
                id = "android-album-gate",
                name = "Screenshots",
                kind = MediaAlbumSources.KIND,
                retention = "archive",
                uri = MediaAlbumUri.forBucket("external_primary", "1001"),
                tree = true,
                extensions = MediaAlbumSources.DEFAULT_EXTENSIONS,
                initialSync = "all"
            )
            val bytesDrop = staticPngBytes() + "drop".toByteArray()
            val bytesHold = staticPngBytes() + "hold".toByteArray()
            val provider = FakeMediaAlbumProvider(
                items = mutableListOf(
                    sampleItem(id = 1, gen = 10, name = "secret_drop.png", size = bytesDrop.size.toLong()),
                    sampleItem(id = 2, gen = 11, name = "uncertain_hold.png", size = bytesHold.size.toLong())
                )
            )
            val engine = MediaAlbumSyncEngine(queue, provider)
            assertTrue(engine.scan(source, nowMs = 1_000L))

            var droppedReviewed = false
            val first = MediaAlbumSources.prepareWith(
                queue = queue, provider = provider, source = source, now = 10_000L,
                open = { cand -> ByteArrayInputStream(if (cand.getString("title") == "secret_drop.png") bytesDrop else bytesHold) },
                reviewStaged = { cand, _ ->
                    if (cand.getString("title") == "secret_drop.png") { droppedReviewed = true; "drop" } else "hold"
                }
            )
            assertNull("Dropped/held item must not commit a pending upload manifest", first)
            val second = MediaAlbumSources.prepareWith(
                queue = queue, provider = provider, source = source, now = 10_000L,
                open = { cand -> ByteArrayInputStream(if (cand.getString("title") == "secret_drop.png") bytesDrop else bytesHold) },
                reviewStaged = { cand, _ ->
                    if (cand.getString("title") == "secret_drop.png") { droppedReviewed = true; "drop" } else "hold"
                }
            )
            assertNull(second)
            assertTrue(droppedReviewed)

            val rowsByTitle = queue.rows(source.id).associateBy { it.getJSONObject("candidate").getString("title") }
            assertTrue(rowsByTitle.getValue("secret_drop.png").optString("gateRejectedSignature").isNotBlank())
            assertFalse(rowsByTitle.getValue("secret_drop.png").has("pending"))
            assertTrue(rowsByTitle.getValue("uncertain_hold.png").has("quarantine"))
            assertFalse(rowsByTitle.getValue("uncertain_hold.png").has("pending"))
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test fun localSourceRegistrationEmitsLocalFilesWireKindForCentralCompatibility() {
        val bucket = MediaAlbumBucket("1001", "Screenshots", "Pictures/Screenshots/", 3, 1_760_000_000_000L, true, "external_primary")
        val source = MediaAlbumSources.sourceForBucket(bucket, deviceId = "device-1")
        val reg = source.registration("device-1")
        assertEquals("local-files", reg.getString("kind"))
        assertEquals(source.id, reg.getString("id"))
        assertEquals("archive", reg.getString("retention"))
    }
}
