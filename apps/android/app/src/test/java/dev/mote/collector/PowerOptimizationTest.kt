package dev.mote.collector

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import java.io.ByteArrayInputStream
import java.util.zip.GZIPInputStream

class PowerOptimizationTest {
    @Test fun ocrDefaultsToOneEngineAndOnlyExplicitOverridesRunTwo() {
        assertEquals(listOf("chinese"), OcrPolicy.engines("chinese", "{}", "fixture.app"))
        assertEquals(listOf("latin"), OcrPolicy.engines("chinese", "{\"fixture.app\":\"latin\"}", "fixture.app"))
        assertEquals(listOf("chinese", "latin"), OcrPolicy.engines("dual", "{}", null))
        assertThrows(IllegalArgumentException::class.java) { OcrPolicy.validate("auto", "{}") }
        assertThrows(IllegalArgumentException::class.java) { OcrPolicy.validate("chinese", "{\"fixture.app\":\"unknown\"}") }
    }
    @Test fun newInstallUsesActivityWhileLegacyDefaultRemainsContent() {
        assertEquals(AppCollectionMode.ACTIVITY, AppCollectionRules.parse(AppCollectionRules.DEFAULT).defaultMode)
        assertEquals(AppCollectionMode.CONTENT, AppCollectionRules.parse(AppCollectionRules.CONTENT_DEFAULT).defaultMode)
    }
}
