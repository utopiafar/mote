package dev.mote.collector

import org.json.JSONObject
import org.json.JSONArray
import java.time.Instant

/** Fixed clock windows are browsing buckets, not inferred activities or tasks. */
internal object CaptureAlbums {
    const val WINDOW_SECONDS = 15 * 60L
    fun start(at: String): Instant = Instant.ofEpochSecond(Math.floorDiv(Instant.parse(at).epochSecond, WINDOW_SECONDS) * WINDOW_SECONDS)
    fun page(rows: List<JSONObject>, cursor: String?, limit: Int = 20): JSONObject {
        val position = cursor?.let { JSONObject(String(java.util.Base64.getUrlDecoder().decode(it), Charsets.UTF_8)) }
        require(limit in 1..60)
        val groups = rows.groupBy { start(it.getString("capturedAt")) to it.optString("appId") }
            .map { (key, items) ->
                val newest = items.maxBy { Instant.parse(it.getString("capturedAt")) }
                JSONObject().put("id", newest.getString("id")).put("capturedAt", newest.getString("capturedAt"))
                    .put("after", key.first.toString()).put("before", key.first.plusSeconds(WINDOW_SECONDS).toString())
                    .put("appId", key.second).put("appName", newest.optString("appName"))
                    .put("firstAt", items.minOf { Instant.parse(it.getString("capturedAt")) }.toString())
                    .put("count", items.size).put("imageCount", items.count { it.optBoolean("hasImage") })
            }.sortedWith(compareByDescending<JSONObject> { Instant.parse(it.getString("after")) }.thenBy { it.optString("appId") })
        val page = groups.filter { position == null || Instant.parse(it.getString("after")) < Instant.parse(position.getString("after")) ||
            it.getString("after") == position.getString("after") && it.getString("appId") > position.getString("appId") }.take(limit + 1)
        val next = if (page.size <= limit) JSONObject.NULL else page[limit - 1].let {
            java.util.Base64.getUrlEncoder().withoutPadding().encodeToString(JSONObject().put("after", it.getString("after")).put("appId", it.getString("appId")).toString().toByteArray())
        }
        return JSONObject().put("items", JSONArray(page.take(limit)))
            .put("totalCount", rows.size).put("albumCount", groups.size)
            .put("nextCursor", next)
    }
}
