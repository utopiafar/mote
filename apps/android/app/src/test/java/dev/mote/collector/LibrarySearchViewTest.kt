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

    private fun home(sources: LibrarySourceProjection, captures: LibraryCaptureProjection, location: String = "") =
        sources.project(captures, location) { true }
    private fun addMaterial(sources: LibrarySourceProjection, original: LibrarySearchView.Original) {
        val item = original.item.put("type", "material").put("revision", "r1")
            .put("sortAt", "2026-01-01T00:00:00Z").put("noteOriginal", original.noteOriginal)
        sources.central(original.scope, item)
    }

    @Test fun unfilteredPagesAndSearchAgreeWhicheverTwinOrMaterialArrivesFirst() {
        val sources = LibrarySourceProjection()
        val captures = LibraryCaptureProjection()
        val one = hit("one")
        val two = hit("two")
        captures.central(one.item, server)
        addMaterial(sources, material("two"))
        assertEquals("m-two", home(sources, captures).originals.single().item.getString("id"))
        assertEquals("one", home(sources, captures).captures.single().identity.id)
        captures.central(two.item, server)
        repeat(2) { addMaterial(sources, material("one")) }
        val all = home(sources, captures)
        assertTrue(all.originals.isEmpty())
        assertEquals(listOf("one", "two"), all.captures.map { it.identity.id }.sorted())
        assertEquals(LibrarySearchView.project(listOf(one, two), listOf(material("one"), material("two"))).captures, all.captures)
        val materialsOnly = sources.project(captures, "", matchesCapture = { false }) { true }
        assertEquals(2, materialsOnly.originals.size)
        assertTrue(materialsOnly.captures.isEmpty())
        assertTrue(sources.project(captures, "") { false }.originals.isEmpty())
        assertTrue(home(sources, captures, "local").captures.isEmpty())
        captures.clearCentral(server)
        assertEquals(2, home(sources, captures).originals.size)
        sources.clearCentral()
        assertTrue(home(sources, captures).originals.isEmpty())
    }

    @Test fun homeProofIsScopedVersionedAndNeverOutlivesItsPageOrOverridesDenial() {
        val sources = LibrarySourceProjection()
        val captures = LibraryCaptureProjection()
        val local = hit("saved", false)
        captures.local(local.item, server, "phone")
        val other = "b".repeat(64)
        for (candidate in listOf(material("saved").copy(noteOriginal = null), material("saved", ""),
            material("saved", other), material("saved").copy(scope = "other"),
            material("saved").also { it.noteOriginal!!.put("deviceId", "other") })) {
            sources.clearCentral()
            addMaterial(sources, candidate)
            assertEquals(1, home(sources, captures).originals.size)
            assertEquals(LibraryCaptureProjection.Remote.UNKNOWN, home(sources, captures).captures.single().remote)
        }
        sources.clearCentral()
        addMaterial(sources, material("saved"))
        assertTrue(home(sources, captures).originals.isEmpty())
        assertEquals(LibraryCaptureProjection.Remote.READABLE, home(sources, captures).captures.single().remote)
        sources.clearCentral()
        assertEquals(LibraryCaptureProjection.Remote.UNKNOWN, home(sources, captures).captures.single().remote)
        captures.central(hit("saved", v = other).item, server)
        addMaterial(sources, material("saved"))
        assertEquals(1, home(sources, captures).originals.size)
        addMaterial(sources, material("saved", other))
        assertTrue(home(sources, captures).originals.isEmpty())
        val row = home(sources, captures).captures.single()
        assertEquals(LibraryCaptureProjection.Remote.OTHER_VERSION, row.remote)
        assertEquals(other, row.central!!.getString("libraryVersion"))
        assertSame(local.item, row.local)
        captures.availability(server, "phone", "saved", false)
        addMaterial(sources, material("saved"))
        assertEquals(LibraryCaptureProjection.Remote.UNAVAILABLE, home(sources, captures).captures.single().remote)
    }
}
