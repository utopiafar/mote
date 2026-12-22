package dev.mote.collector

import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import java.io.File
import java.nio.file.Files
import java.util.UUID

@org.junit.runner.RunWith(org.robolectric.RobolectricTestRunner::class)
@org.robolectric.annotation.Config(application = android.app.Application::class, sdk = [35])
class CaptureAlbumsTest : GeneratedSyncStores() {
    private class CountingCipher : ByteCipher {
        var opens = 0
        var records = 0
        override fun seal(bytes: ByteArray) = bytes.map { (it.toInt() xor 90).toByte() }.toByteArray()
        override fun open(bytes: ByteArray): ByteArray {
            opens++
            return seal(bytes).also { if (String(it).contains("GENERATED_OCR")) records++ }
        }
    }
    private val after = "2026-09-14T00:00:00Z"
    private val before = "2026-09-15T00:00:00Z"
    private fun event(at: String, app: String = "fixture.app") = JSONObject()
        .put("id", UUID.randomUUID().toString()).put("source", "screen").put("capturedAt", at)
        .put("appId", app).put("appName", "Generated App").put("imageMime", "image/jpeg")
        .put("ocrText", "GENERATED_OCR".repeat(1000)).put("ocr", JSONObject().put("status", "completed"))
        .put("privacy", JSONObject().put("excluded", false))
    private fun fixture(test: (File, CountingCipher) -> Unit) {
        val root = Files.createTempDirectory("mote-albums").toFile()
        try { test(root, CountingCipher()) } finally { root.deleteRecursively() }
    }
    private fun copy(source: File, target: File) {
        target.mkdirs()
        source.listFiles()!!.forEach { file -> file.copyTo(File(target, file.name)).setLastModified(file.lastModified()) }
    }

    @Test fun coldAlbumAndGridReadOnlySqlProjectionAndStayPaginated() = fixture { root, cipher ->
        val source = File(root, "source"); val queue = testCaptures(source)
        repeat(1000) { i -> queue.enqueue(event(java.time.Instant.parse("2026-09-14T12:00:00Z").plusMillis(i.toLong()).toString()).put("ocr", JSONObject().put("status", "completed")), byteArrayOf(1, 2, 3)) }
        queue.queue.close(); val target = source
        cipher.opens = 0; cipher.records = 0
        val restarted = testCaptures(target)
        val started = System.nanoTime()
        val albums = restarted.albumPage(after, before)
        assertEquals(1, albums.getInt("albumCount")); assertEquals(1000, albums.getInt("totalCount"))
        val album = albums.getJSONArray("items").getJSONObject(0)
        val first = restarted.albumImages(album.getString("after"), album.getString("before"), "fixture.app")
        val second = restarted.albumImages(album.getString("after"), album.getString("before"), "fixture.app", first.getString("nextCursor"))
        assertEquals(20, first.getJSONArray("items").length()); assertEquals(20, second.getJSONArray("items").length())
        assertEquals(0, cipher.records); assertEquals(0, cipher.opens)
        assertFalse(first.toString().contains("ocr")); assertFalse(first.toString().contains("blob"))
        println("Generated fixture: cold albums + two grid pages = ${(System.nanoTime() - started) / 1_000_000} ms; decryptions=${cipher.opens}; full records=${cipher.records}")
    }
    @Test fun clockWindowsAppsDatesAndMetadataOnlyRowsStaySeparate() = fixture { root, cipher ->
        val queue = testCaptures(root)
        for ((at, app) in listOf("2026-09-14T12:14:59Z" to "a", "2026-09-14T12:15:00Z" to "a", "2026-09-14T12:15:01Z" to "b", "2026-09-15T00:00:00Z" to "a")) {
            queue.enqueue(event(at, app), byteArrayOf(1))
        }
        assertEquals(3, queue.albumPage(after, before).getInt("albumCount"))
        assertEquals(1, queue.albumImages("2026-09-14T12:15:00Z", "2026-09-14T12:30:00Z", "a").getInt("totalCount"))
    }

    @Test fun incomingCapturesDoNotShiftGridPagination() = fixture { root, cipher ->
        val queue = testCaptures(root)
        repeat(3) { i -> queue.enqueue(event("2026-09-14T12:00:0${i}Z"), byteArrayOf(1)) }
        val first = queue.albumImages(after, before, "fixture.app", limit = 2)
        queue.enqueue(event("2026-09-14T12:00:05Z"), byteArrayOf(1))
        val second = queue.albumImages(after, before, "fixture.app", first.getString("nextCursor"), 2)
        assertEquals(1, second.getJSONArray("items").length())
        assertEquals("2026-09-14T12:00:00Z", second.getJSONArray("items").getJSONObject(0).getString("capturedAt"))
    }
}
