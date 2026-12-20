package dev.mote.collector

import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import java.io.ByteArrayInputStream
import java.util.Base64
import java.util.Random
import java.util.zip.GZIPInputStream

class CaptureBundleTest {
    private fun event(id: String, text: String) = JSONObject().put("id", id).put("source", "note").put("ocrText", text)
    private fun noise(size: Int, seed: Long): String = Base64.getEncoder().encodeToString(ByteArray(size).also { Random(seed).nextBytes(it) })
    private fun unpack(bytes: ByteArray) = GZIPInputStream(ByteArrayInputStream(bytes)).bufferedReader(Charsets.UTF_8).use { it.readLines() }.map(::JSONObject)

    @Test fun rawByteBudgetSelectsPrefixWithoutAcknowledgingOrMutatingInput() {
        val events = (1..3).map { event("generated-$it", noise(600_000, it.toLong())) }
        val originals = events.map { it.toString() }
        val (selected, wire) = CaptureBundle.fit(events)
        assertEquals(2, selected.size)
        assertTrue(selected.sumOf { it.toString().toByteArray(Charsets.UTF_8).size + 1L } <= CaptureBundle.MAX_BYTES)
        assertTrue(wire.size <= CaptureBundle.MAX_BYTES)
        assertEquals(selected.map { it.toString() }, unpack(wire).map { it.toString() })
        assertEquals(originals, events.map { it.toString() })
    }

    @Test fun compressedSizeIsProbedBeforeSendingAndShrinksWithoutChangingPayload() {
        val events = (1..4).map { event("generated-$it", noise(20_000, it.toLong())) }
        val limit = CaptureBundle.encode(events.take(1)).size + 100
        assertTrue(CaptureBundle.encode(events).size > limit)
        val (selected, wire) = CaptureBundle.fit(events, limit)
        assertEquals(1, selected.size); assertTrue(wire.size <= limit)
        assertEquals(events.first().toString(), unpack(wire).single().toString())
        val exactBytes = CaptureBundle.encode(selected).size
        assertEquals(exactBytes, CaptureBundle.encode(selected, exactBytes).size)
        assertThrows(CapturePayloadTooLarge::class.java) { CaptureBundle.encode(selected, exactBytes - 1) }
        assertThrows(CapturePayloadTooLarge::class.java) { CaptureBundle.encode(events, limit) }
        assertThrows(CapturePayloadTooLarge::class.java) { CaptureBundle.fit(events.take(1), 10) }
    }

    @Test fun oversizedSingleIsALocalBlockingErrorNotASilentDropOrNetworkProbe() {
        val oversized = event("generated-oversized", "x".repeat(CaptureBundle.MAX_BYTES))
        val before = oversized.toString()
        val error = assertThrows(CapturePayloadTooLarge::class.java) { CaptureBundle.fit(listOf(oversized)) }
        assertEquals("generated-oversized", error.recordId); assertEquals(before, oversized.toString())
        // Highly compressible data still cannot bypass the raw per-turn limit.
        assertTrue(CaptureBundle.encode(listOf(oversized)).size < CaptureBundle.MAX_BYTES)
        val random = event("generated-random", noise(CaptureBundle.MAX_BYTES + 100_000, 6))
        assertThrows(CapturePayloadTooLarge::class.java) { CaptureBundle.encode(listOf(random)) }
    }

    @Test fun stage0MetadataPreservesNonemptyStringsObjectsAndExactLongIntegers() {
        val metadata = JSONObject().put("appVersionName", "1.2.3").put("appVersionCode", 9_007_199_254_740_991L)
            .put("activityName", "generated.Main").put("rawUiTree", JSONObject().put("version", 1))
            .put("screenWidth", 1080L).put("screenHeight", 1920).put("densityDpi", 420)
            .put("captureObservation", JSONObject().put("id", "generated"))
        val original = event("generated", "text").put("metadata", metadata)
        val clean = unpack(CaptureBundle.encode(listOf(original))).single().getJSONObject("metadata")
        assertEquals("1.2.3", clean.getString("appVersionName")); assertEquals(9_007_199_254_740_991L, clean.getLong("appVersionCode"))
        assertEquals("generated.Main", clean.getString("activityName")); assertEquals(1, clean.getJSONObject("rawUiTree").getInt("version"))
        assertEquals(1080, clean.getInt("screenWidth")); assertEquals(1920, clean.getInt("screenHeight")); assertEquals(420, clean.getInt("densityDpi"))
        assertEquals("generated", clean.getJSONObject("captureObservation").getString("id"))
        val zero = CaptureMetadata.clean(JSONObject().put("appVersionCode", 0L)); assertEquals(0L, zero.getLong("appVersionCode"))
    }

    @Test fun nullAndWrongTypesAreOmittedAtBothEnrichAndWireBoundaries() {
        val fields = listOf("appVersionName", "appVersionCode", "activityName", "rawUiTree", "screenWidth", "screenHeight", "densityDpi")
        val raw = JSONObject().apply { fields.forEach { put(it, JSONObject.NULL) } }.put("unrelated", "keep")
        val sample = CaptureObservation(elapsed = 0, rawMetadata = raw)
        val enriched = sample.enrich(JSONObject().put("version", 1))
        fields.forEach { assertFalse("Null $it must be absent", enriched.has(it)) }
        assertEquals("keep", enriched.getString("unrelated")); assertEquals(1, enriched.getInt("version"))
        // The wire cleaner also covers events already persisted by older clients.
        val clean = unpack(CaptureBundle.encode(listOf(event("generated", "text").put("metadata", raw)))).single().getJSONObject("metadata")
        fields.forEach { assertFalse(clean.has(it)) }; fields.forEach { assertTrue("Original is not rewritten", raw.isNull(it)) }
        for (value in listOf(JSONObject.NULL, "12", true, -1, 1.5, java.math.BigInteger("9223372036854775808"))) {
            val result = CaptureMetadata.clean(JSONObject().put("appVersionCode", value))
            assertFalse("Invalid appVersionCode: $value", result.has("appVersionCode"))
        }
        for (field in listOf("screenWidth", "screenHeight", "densityDpi")) for (value in listOf(JSONObject.NULL, "12", true, 0, -1, 1.5, Int.MAX_VALUE.toLong() + 1)) {
            assertFalse(CaptureMetadata.clean(JSONObject().put(field, value)).has(field))
        }
        for (field in listOf("appVersionName", "activityName")) for (value in listOf(JSONObject.NULL, 12, false, "", "  ", JSONObject())) {
            assertFalse(CaptureMetadata.clean(JSONObject().put(field, value)).has(field))
        }
        for (value in listOf(JSONObject.NULL, "tree", org.json.JSONArray(), JSONObject(), true)) {
            assertFalse(CaptureMetadata.clean(JSONObject().put("rawUiTree", value)).has("rawUiTree"))
        }
        for (value in listOf(JSONObject.NULL, "invalid")) {
            assertFalse(CaptureMetadata.event(event("generated", "text").put("metadata", value)).has("metadata"))
        }
    }
}
