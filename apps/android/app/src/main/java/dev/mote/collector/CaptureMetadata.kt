package dev.mote.collector

import org.json.JSONObject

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

/** Same fingerprint for a stored event and its upload body, without retaining text/image bytes. */
internal object CaptureUploadVersion {
    fun of(event: JSONObject): String {
        if (event.optJSONObject(ReleasedCapture.FIELD)?.optBoolean("cleared") == true) {
            ReleasedCapture.validate(event)
            return event.getJSONObject(ReleasedCapture.FIELD).getString("version")
        }
        val value = JSONObject(event.toString())
        val blob = value.optString("_blob").takeIf { it.matches(Regex("[a-f0-9]{64}")) }
        listOf("_archiveOrigin", "_archiveAcknowledgment", "_centralDerived", "_reviewHeld", "_uploaded", "_retainedUntil", "_archiveMissing", "_uploadConflict", "_blob", "imageBase64", ReleasedCapture.FIELD).forEach(value::remove)
        blob?.let { value.put("imageSha256", it) }
        return SourceRules.hash(SourceRules.canonical(value))
    }
}
