package dev.mote.collector

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class TabLocalSignatureTest {
    @Test fun theDraftFlagFollowsAnyDraftContent() {
        assertFalse(StatusStripPolicy.hasDraft(JSONObject()))
        assertTrue(StatusStripPolicy.hasDraft(JSONObject().put("text", "a note")))
        assertTrue(StatusStripPolicy.hasDraft(JSONObject().put("description", "desc")))
        assertTrue(StatusStripPolicy.hasDraft(JSONObject().put("attachments", JSONArray().put("a.jpg"))))
        assertTrue(StatusStripPolicy.hasDraft(JSONObject().put("origin", JSONObject().put("text", "source"))))
        assertFalse("a draft of empty fields is not a draft", StatusStripPolicy.hasDraft(JSONObject().put("text", "  ").put("description", "")))
    }

    @Test fun anUnsetSourceSignatureNeverMatchesAnEmptyList() {
        // Mirrors the activity's nullable initial signature: an empty first render must still
        // build so the "no folders yet" guidance is not skipped.
        var rendered: String? = null
        val first = TabLocalSignature.sources(emptyList())
        assertTrue("an empty list must still build its guidance row", first != rendered)
        rendered = first
        assertFalse("the same empty list does not rebuild", TabLocalSignature.sources(emptyList()) != rendered)
    }

    @Test fun sourceSignaturesTrackOnlyRenderedContent() {
        val rows = listOf(Triple("s1", "Photos", "已同步"), Triple("s2", "Docs", "扫描中\n12/40"))
        val signature = TabLocalSignature.sources(rows)
        assertEquals(signature, TabLocalSignature.sources(rows))
        assertNotEquals(signature, TabLocalSignature.sources(rows.reversed()))
        assertNotEquals("progress text is part of the row", signature, TabLocalSignature.sources(listOf(Triple("s1", "Photos", "已同步"), Triple("s2", "Docs", "扫描中\n13/40"))))
        assertNotEquals("a removed row changes the list", signature, TabLocalSignature.sources(rows.drop(1)))
        assertNotEquals(
            "separators inside a value cannot collide with boundaries",
            TabLocalSignature.sources(listOf(Triple("a\u0001b", "c", "d"))),
            TabLocalSignature.sources(listOf(Triple("a", "b\u0001c", "d"))),
        )
    }

}
