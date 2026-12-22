package dev.mote.collector

import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.util.UUID

/** Generated records and synthetic image bytes exercise the shared library without capture or model calls. */
@org.junit.runner.RunWith(org.robolectric.RobolectricTestRunner::class)
@org.robolectric.annotation.Config(application = android.app.Application::class, sdk = [35])
class LibraryBrowseTest : GeneratedSyncStores() {
    @get:Rule val directory = TemporaryFolder()
    private val cipher = object : ByteCipher {
        override fun seal(bytes: ByteArray) = bytes
        override fun open(bytes: ByteArray) = bytes
    }
    private fun fixture(source: String, hour: Int) = JSONObject().put("id", UUID.randomUUID().toString())
        .put("source", source).put("capturedAt", "2026-10-01T${hour.toString().padStart(2, '0')}:00:00Z")
        .put("ocrText", "Generated $source fixture").put("privacy", JSONObject().put("excluded", false))

    @Test fun allTypesShareOnePagedLibraryWithoutLosingSourceFilters() {
        var queue = testCaptures(directory.newFolder())
        val records = listOf(fixture("screen", 8), fixture("note", 9), fixture("screen", 10), fixture("note", 11))
        records.forEach { record ->
            val image = if (record.getString("source") == "screen") byteArrayOf(1, 2, 3) else null
            if (image != null) record.put("imageMime", "image/png")
            queue.enqueue(record, image)
        }
        val after = "2026-10-01T00:00:00Z"; val before = "2026-10-02T00:00:00Z"
        val first = queue.capturePage(after, before, limit = 2, source = "")
        assertEquals(4, first.getInt("totalCount"))
        assertEquals(records[3].getString("id"), first.getJSONArray("items").getJSONObject(0).getString("id"))
        val second = queue.capturePage(after, before, first.getString("nextCursor"), limit = 2, source = "")
        val ids = listOf(first, second).flatMap { page -> (0 until page.getJSONArray("items").length()).map { page.getJSONArray("items").getJSONObject(it).getString("id") } }
        assertEquals(records.map { it.getString("id") }.toSet(), ids.toSet()); assertEquals(4, ids.size)
        assertTrue(second.isNull("nextCursor"))
        val notes = queue.capturePage(after, before, source = "note")
        assertEquals(2, notes.getInt("totalCount"))
        assertEquals(2, queue.capturePage(after, before).getInt("totalCount")) // Existing screen-only callers keep their default.
        assertEquals(0, queue.capturePage(after, before, source = "media").getJSONArray("items").length())
        assertEquals(4, queue.depth()) // Browsing has no retention or acknowledgement side effects.
    }

    @Test fun libraryBindingSidecarPreservesOriginsWithoutChangingCapturedBodies() {
        var queue = testCaptures(directory.newFolder())
        val old = fixture("note", 8); queue = queue.at("https://old.invalid"); queue.enqueue(old, null)
        val unbound = fixture("note", 9); queue = queue.at(""); queue.enqueue(unbound, null)
        val page = queue.capturePage("2026-10-01T00:00:00Z", "2026-10-02T00:00:00Z", source = "", libraryBindings = true)
        assertEquals("https://old.invalid", page.getJSONObject("bindings").getString(old.getString("id")))
        assertEquals("", page.getJSONObject("bindings").getString(unbound.getString("id")))
        assertEquals(2, queue.depth()); assertEquals(2, queue.pendingSync().count)
        repeat(2) { assertFalse(page.getJSONArray("items").getJSONObject(it).has("_archiveOrigin")) }
        assertFalse(queue.capturePage("2026-10-01T00:00:00Z", "2026-10-02T00:00:00Z", source = "").has("bindings"))
    }
    @Test fun stickyOriginJoinsRecordAfterQueueReopenWithoutRepinningEvidence() {
        val folder = directory.newFolder()
        var queue = testCaptures(folder)
        val note = fixture("note", 8).put("deviceId", "phone")
        queue.enqueue(note, null)
        val reopened = testCaptures(folder, "https://central.invalid/")
        val page = reopened.capturePage("2026-10-01T00:00:00Z", "2026-10-02T00:00:00Z", source = "", libraryBindings = true)
        val id = note.getString("id")
        val item = page.getJSONArray("items").getJSONObject(0).put("libraryVersion", page.getJSONObject("versions").getString(id))
        val projection = LibraryCaptureProjection()
        projection.local(item, page.getJSONObject("bindings").getString(id), "phone")
        projection.central(JSONObject(item.toString()), "https://central.invalid")
        assertEquals(LibraryCaptureProjection.Remote.READABLE, projection.visible("").single().remote)
        assertEquals("https://central.invalid", page.getJSONObject("bindings").getString(id))
        assertEquals(1, reopened.pendingSync().count)
        val unbound = testCaptures(folder).capturePage("2026-10-01T00:00:00Z", "2026-10-02T00:00:00Z", source = "", libraryBindings = true)
        assertEquals("", unbound.getJSONObject("bindings").getString(id))
    }

}
