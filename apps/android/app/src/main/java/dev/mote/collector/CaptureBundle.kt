package dev.mote.collector

import org.json.JSONObject
import java.io.BufferedWriter
import java.io.ByteArrayOutputStream
import java.io.OutputStreamWriter
import java.util.zip.GZIPOutputStream

/**
 * The upload wire format is one gzip-compressed JSONL stream. Keeping one JSON
 * object per line lets the server validate and acknowledge records individually
 * while avoiding hundreds of tiny HTTP requests.
 */
internal object CaptureBundle {
    const val CONTENT_TYPE = "application/x-ndjson+gzip"
    const val MAX_BYTES = 2 * 1024 * 1024

    /** Prefix selection is local: no request or upload attempt is spent on size probing. */
    fun fit(events: List<JSONObject>, maxBytes: Int = MAX_BYTES): Pair<List<JSONObject>, ByteArray> {
        require(events.isNotEmpty() && maxBytes in 1..MAX_BYTES)
        var rawBytes = 0L
        val prefix = events.takeWhile { event ->
            val size = CaptureMetadata.event(event).toString().toByteArray(Charsets.UTF_8).size + 1L
            if (rawBytes + size > MAX_BYTES) false else { rawBytes += size; true }
        }
        if (prefix.isEmpty()) throw CapturePayloadTooLarge(events.first().getString("id"))
        var selected = prefix
        while (true) {
            try { return selected to encode(selected, maxBytes) }
            catch (error: CapturePayloadTooLarge) {
                if (selected.size == 1) throw error
                selected = selected.take((selected.size + 1) / 2)
            }
        }
    }

    fun encode(events: List<JSONObject>, maxBytes: Int = MAX_BYTES): ByteArray {
        require(events.isNotEmpty() && maxBytes in 1..MAX_BYTES)
        // Stop gzip as soon as its wire output crosses the bound, including footer bytes.
        val output = object : ByteArrayOutputStream() {
            override fun write(value: Int) {
                if (size() >= maxBytes) throw CapturePayloadTooLarge(events.first().getString("id"))
                super.write(value)
            }
            override fun write(bytes: ByteArray, offset: Int, length: Int) {
                if (size().toLong() + length > maxBytes) throw CapturePayloadTooLarge(events.first().getString("id"))
                super.write(bytes, offset, length)
            }
        }
        GZIPOutputStream(output).use { gzip ->
            BufferedWriter(OutputStreamWriter(gzip, Charsets.UTF_8)).use { writer ->
                events.forEach { event ->
                    writer.write(CaptureMetadata.event(event).toString())
                    writer.newLine()
                }
            }
        }
        return output.toByteArray()
    }
}

/** The outbox owner persists a visible conflict; this is never an ACK or deletion. */
internal class CapturePayloadTooLarge(val recordId: String) : IllegalArgumentException("Capture payload exceeds local 2 MiB budget: $recordId")

/** Stage0 optional metadata must preserve JSON types, not coerce null/strings to values. */
internal object CaptureMetadata {
    fun event(original: JSONObject): JSONObject = JSONObject(original.toString()).apply {
        val metadata = optJSONObject("metadata")
        if (metadata == null) remove("metadata") else clean(metadata)
    }
    fun clean(metadata: JSONObject): JSONObject {
        for ((key, maxLength) in listOf("appVersionName" to 200, "activityName" to 1000)) {
            val value = metadata.opt(key)
            if (value !is String || value.isBlank() || value.length > maxLength) metadata.remove(key)
        }
        val tree = metadata.opt("rawUiTree")
        if (tree !is JSONObject || tree.length() == 0) metadata.remove("rawUiTree")
        val code = integer(metadata.opt("appVersionCode"), 0, 9_007_199_254_740_991L)
        if (code == null) metadata.remove("appVersionCode") else metadata.put("appVersionCode", code)
        for ((key, max) in listOf("screenWidth" to 32768L, "screenHeight" to 32768L, "densityDpi" to 2000L)) {
            val value = integer(metadata.opt(key), 1, max)
            if (value == null) metadata.remove(key) else metadata.put(key, value.toInt())
        }
        return metadata
    }
    private fun integer(value: Any?, min: Long, max: Long): Long? {
        if (value !is Number) return null
        return runCatching { value.toString().toBigDecimal().longValueExact() }.getOrNull()?.takeIf { it in min..max }
    }
}
