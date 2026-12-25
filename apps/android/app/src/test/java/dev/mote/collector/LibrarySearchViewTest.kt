package dev.mote.collector

import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class LibrarySearchViewTest {
    private val server = "https://central.invalid"
    private val version = "a".repeat(64)
    private fun hit(id: String, remote: Boolean = true, v: String = version) = LibrarySearchView.Capture(
        JSONObject().put("source", "note").put("id", id).put("deviceId", "phone").put("libraryVersion", v)
            .put("capturedAt", "2026-01-01T00:00:00Z").put("ocrText", "TwinOrigami19").put("uploaded", true), server, remote)
    private fun material(id: String, v: String = version) = LibrarySearchView.Original(
        JSONObject().put("id", "m-$id").put("title", "TwinOrigami19"), server, true,
        JSONObject().put("id", id).put("deviceId", "phone").put("libraryVersion", v))

    @Test fun independentCursorsJoinOnlyTheProvenOriginalInEitherOrder() {
        val one = hit("one")
        val two = hit("two")
        val first = LibrarySearchView.project(listOf(one), listOf(material("two")))
        assertEquals(1, first.captures.size)
        assertEquals(1, first.originals.size)
        val next = LibrarySearchView.project(listOf(one, two, one), listOf(material("two"), material("one")))
        assertTrue(next.originals.isEmpty())
        assertEquals(listOf("one", "two"), next.captures.map { it.identity.id }.sorted())
        assertTrue(next.captures.all { it.remoteOnly })
    }

    @Test fun uploadedIsUnknownUntilTheExactVersionIsReadableAndDenialRemovesTheClaim() {
        val local = hit("saved", false)
        fun row(captures: List<LibrarySearchView.Capture>, materials: List<LibrarySearchView.Original>) =
            LibrarySearchView.project(listOf(local) + captures, materials).captures.single()
        assertEquals(LibraryCaptureProjection.Remote.UNKNOWN, row(emptyList(), emptyList()).remote)
        val byOriginal = row(listOf(hit("saved")), emptyList())
        assertSame(local.item, byOriginal.local)
        assertEquals(LibraryCaptureProjection.Remote.READABLE, byOriginal.remote)
        val byMaterial = LibrarySearchView.project(listOf(local), listOf(material("saved")))
        assertTrue(byMaterial.originals.isEmpty())
        assertEquals(LibraryCaptureProjection.Remote.READABLE, byMaterial.captures.single().remote)
        val other = row(listOf(hit("saved", v = "b".repeat(64))), emptyList())
        assertEquals(LibraryCaptureProjection.Remote.OTHER_VERSION, other.remote)
        assertEquals("b".repeat(64), other.central!!.getString("libraryVersion"))
        assertEquals(LibraryCaptureProjection.Remote.UNKNOWN, row(emptyList(), emptyList()).remote)
    }

    @Test fun absentProofAndWrongScopeDeviceOrRevisionKeepDistinctReaders() {
        val exact = material("one")
        val different = listOf(exact.copy(noteOriginal = null), exact.copy(scope = "other"), material("one", ""),
            material("one", "b".repeat(64)), material("one").also { it.noteOriginal!!.put("deviceId", "other") })
        val page = LibrarySearchView.project(listOf(hit("one")), different + exact)
        assertEquals(different, page.originals)
        assertEquals(1, page.captures.size)
    }
}
