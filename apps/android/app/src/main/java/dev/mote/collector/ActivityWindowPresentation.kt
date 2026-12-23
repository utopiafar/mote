package dev.mote.collector

import org.json.JSONObject
import org.json.JSONTokener

/** Only display the text inside a pinned activity-window context block.
 * A user-authored JSON message, note or unmatched revision stays literal. */
internal object ActivityWindowPresentation {
    private val pin = Regex("material:(mat_[a-f0-9]{64})@([a-f0-9]{64})#context:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})")
    private val fields = setOf("captureId", "capturedAt", "source", "appId", "appName", "windowTitle", "browserUrl", "pageKind", "text")

    fun text(record: JSONObject): String? {
        if (record.optString("source") != "message" || record.optString("appId") != "mote.material") return null
        val provenance = record.optJSONObject("provenance") ?: return null
        val uri = provenance.optString("uri")
        if (provenance.optString("layer") != "snapshot" || record.optString("libraryVersion") != uri) return null
        val (id, revision, capture) = pin.matchEntire(uri)?.destructured ?: return null
        if (provenance.optString("externalId") != id || provenance.optString("revision") != revision) return null
        val raw = record.optString("ocrText")
        if (raw.length !in 2..32768 || raw.first() != '{') return null
        return runCatching {
            val parser = JSONTokener(raw)
            val value = parser.nextValue() as? JSONObject ?: return null
            if (parser.nextClean() != '\u0000' || value.keys().asSequence().any { it !in fields || value.opt(it) !is String }) return null
            if (value.optString("captureId") != capture || value.optString("source") !in setOf("ui_page", "screen")) return null
            if (value.optString("capturedAt").isBlank()) return null
            value.optString("text").takeIf { it.isNotBlank() && it.length <= 2000 }
        }.getOrNull()
    }
}
