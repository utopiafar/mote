package dev.mote.collector

import org.json.JSONObject
import java.net.URL
import java.util.UUID

/** Version header for interactive Central writes and receipt validation for multipart archives. */
object IngressV2Protocol {
    const val HEADER = "X-Mote-Ingress-Version"
    const val VERSION = "2"
    private val uuid = Regex("[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}")

    fun uploadWrite(method: String, url: String): Boolean {
        if (method !in setOf("POST", "PUT", "PATCH")) return false
        val path = URL(url).path
        return path == "/api/notes" || path == "/api/captures" || path.startsWith("/api/captures/") ||
            path.startsWith("/api/capture-browser/") || path == "/api/sources" || path.startsWith("/api/sources/") ||
            path.startsWith("/api/file-sync/v1/")
    }

    fun validFile(sourceId: String, item: JSONObject, envelope: JSONObject?): Boolean {
        val externalId = item.optString("externalId")
        val revision = item.optString("revision")
        if (envelope == null) return false
        val value = envelope.optJSONObject("receipt") ?: return false
        if (value.opt("version") !is Int || value.optInt("version") != 2 || value.optString("kind") != "file-revision" ||
            value.optString("state") != "received" || value.opt("duplicate") !is Boolean) return false
        val actualId = value.optString("id")
        if (!uuid.matches(actualId) || runCatching { UUID.fromString(actualId) }.isFailure || envelope.optString("id") != actualId) return false
        if (envelope.has("duplicate") && (envelope.opt("duplicate") !is Boolean || envelope.optBoolean("duplicate") != value.optBoolean("duplicate"))) return false
        if (sourceId.isEmpty() || externalId.isEmpty() || revision.isEmpty()) return false
        return listOf(value, envelope).all {
            it.optString("sourceId") == sourceId && it.optString("externalId") == externalId && it.optString("revision") == revision
        }
    }
}
