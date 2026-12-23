package dev.mote.collector

import dev.mote.collector.plugins.LibraryReader
import dev.mote.collector.plugins.NativeLibraryPlugin
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class AndroidPresentationAuditTest {
    private val id = "mat_" + "a".repeat(64)
    private val revision = "b".repeat(64)
    private val ref = "material:$id@$revision"
    private val capture = "e95d214b-4f41-490f-9448-b4aa9ae00a84"

    private fun context(): JSONObject {
        val uri = "$ref#context:$capture"
        val content = JSONObject().put("captureId", capture).put("capturedAt", "2026-01-01T00:00:00Z")
            .put("source", "ui_page").put("text", "First\n{literal} 😀")
        return JSONObject().put("source", "message").put("appId", "mote.material")
            .put("ocrText", content.toString()).put("libraryVersion", uri)
            .put("provenance", JSONObject().put("layer", "snapshot").put("externalId", id)
                .put("revision", revision).put("uri", uri))
    }

    @Test fun onlyPinnedScreenAndUiContextCanDisplayTheirText() {
        val row = context()
        val raw = row.getString("ocrText")
        assertEquals("First\n{literal} 😀", ActivityWindowPresentation.text(row))
        assertEquals(raw, row.getString("ocrText"))
        assertEquals("First\n{literal} 😀", ActivityWindowPresentation.text(row.put("ocrText", raw.replace("ui_page", "screen"))))
        assertNull(ActivityWindowPresentation.text(context().put("appId", "example")))
        assertNull(ActivityWindowPresentation.text(context().put("source", "note")))
        assertNull(ActivityWindowPresentation.text(context().put("libraryVersion", "stale")))
        assertNull(ActivityWindowPresentation.text(context().apply { getJSONObject("provenance").put("revision", "0".repeat(64)) }))
        for (invalid in listOf(raw + " trailing", raw.replace(capture, "other"), raw.replace("ui_page", "notification"),
            JSONObject(raw).put("other", "preserve this").toString())) {
            assertNull(ActivityWindowPresentation.text(context().put("ocrText", invalid)))
        }
    }

    @Test fun projectedBlockCursorDoesNotReplaceRawOffsetsAndChecksRevision() {
        val origin = "http://127.0.0.1:12345"
        val item = JSONObject().put("ref", ref).put("revision", revision).put("kind", "mote.file").put("schemaVersion", 2)
        val raw = JSONObject().put("material", item).put("text", "raw")
            .put("textRange", JSONObject().put("offset", 0).put("total", 12).put("nextOffset", 3))
        val view = JSONObject().put("material", JSONObject().put("ref", ref))
            .put("items", JSONArray().put(JSONObject().put("text", "decoded")))
            .put("next", JSONObject().put("block", 2).put("offset", 0))
        val paths = mutableListOf<String>()
        val api = CentralClient(origin, "test", transport = { _, url, _, _, _ ->
            paths += url
            200 to when {
                "/source-view?" in url -> view
                "/read?" in url -> raw
                "/members?" in url -> JSONObject()
                else -> error("Unexpected read")
            }
        })
        val reader = NativeLibraryPlugin.reader { LibraryReader.Access(origin, 1, api) }
        val request = LibraryReader.Request(origin = origin, type = "material", source = id, revision = revision)
        val literal = (reader.open(request) as LibraryReader.Available).page
        assertNull(literal.sourceView)
        assertEquals(2, paths.size)
        val page = (reader.open(request, cursor = MaterialViewCursor(1, 7)) as LibraryReader.Available).page
        assertEquals(3, page.nextOffset)
        assertEquals("raw", page.text)
        assertTrue(paths.any { it.endsWith("/read?revision=$revision&offset=0&length=4000") })
        assertTrue(paths.last().endsWith("/source-view?revision=$revision&block=1&offset=7"))
        assertEquals(MaterialViewCursor(2, 0), MaterialViewCursor.next(page.sourceView!!))
        view.getJSONObject("material").put("ref", "wrong")
        assertTrue(reader.open(request, cursor = MaterialViewCursor()) is LibraryReader.Failed)
        item.put("schemaVersion", 99)
        assertNull((reader.open(request, cursor = MaterialViewCursor()) as LibraryReader.Available).page.sourceView)
    }

    @Test fun pendingChangesAndSameCountReplacementsInvalidateRowsButClockTicksDoNot() {
        val inventory = QueueInventory(1, 0, 0, 1, 0, 0, 1, 0)
        val old = LocalStateSnapshot(active = inventory, sourcePending = 0, captureMessage = "", syncMessage = "")
        assertTrue(old.copy(active = inventory.copy(pending = 0)).queueChangedSince(old))
        assertTrue(old.copy(revision = LocalRevision(records = 1)).queueChangedSince(old))
        assertTrue(old.copy(sourcePending = 1).queueChangedSince(old))
        assertFalse(old.copy(checkedAt = 100L, syncMessage = "progress").queueChangedSince(old))
    }

    @Test fun materialLabelsUseProtocolKindsWithoutRewritingUnrecognizedNames() {
        assertEquals(MoteI18n.text("文件"), NativeOriginalDetail.materialKind("mote.file"))
        assertEquals(MoteI18n.text("设备状态"), NativeOriginalDetail.materialKind("mote.state-series"))
        assertEquals("sample.file", NativeOriginalDetail.materialKind("sample.file"))
        assertEquals("fallback", NativeOriginalDetail.materialKind("sample.file", "fallback"))
    }

    @Test fun embedThemeTargetsMatchingPackAndDoesNotNavigate() {
        val pack = NativeThemeSnapshot(NativeUiIdentity("test.pack", "1"), emptyMap(), mapOf(
            "light" to mapOf("background" to "#ffffff"),
            "dark" to mapOf("background" to "#202020", "font-body" to "16px")))
        val script = CentralNativeBridgeContract.embedThemeScript(true, pack)
        assertTrue("mote.embed.theme" in script && "'dark'" in script && "test.pack" in script)
        assertTrue("#202020" in script && "#ffffff" !in script && "font-body" !in script)
        assertFalse("reload" in script || "location" in script)
        assertTrue("#ffffff" in CentralNativeBridgeContract.embedThemeScript(false, pack))
    }
}
