package dev.mote.collector

import org.json.JSONObject

/** Source-view offsets are in decoded UTF-16 text within a block. Never feed
 * them into the raw material reader, even when the block starts at offset 0. */
internal data class MaterialViewCursor(val block: Int = 0, val offset: Int = 0) {
    fun read(api: CentralClient, path: String, item: JSONObject): JSONObject? {
        val version = item.optInt("schemaVersion")
        val supported = when (item.optString("kind")) {
            "mote.capture-event", "mote.screen-segment", "mote.ui-page-object", "mote.state-series" -> version == 1
            "mote.notification" -> version == 2
            "mote.calendar", "mote.file", "mote.event", "mote.message", "mote.metric", "mote.memory" -> version in 1..2
            else -> false
        }
        if (!supported) return null
        val revision = CentralScreens.encode(item.getString("revision"))
        return api.get("$path/source-view?revision=$revision&block=$block&offset=$offset")
            .also { check(it.getJSONObject("material").getString("ref") == item.getString("ref")) }
    }

    companion object {
        fun next(view: JSONObject): MaterialViewCursor? = view.optJSONObject("next")?.let {
            MaterialViewCursor(it.getInt("block"), it.getInt("offset"))
        }
    }
}
