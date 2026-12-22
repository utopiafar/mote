package dev.mote.collector

import org.json.JSONArray
import org.json.JSONObject

/** JSON array keys preserve boundaries even for opaque SAF IDs containing ':' or '/'. */
internal object SyncEnvelopes {
    fun key(kind: String, source: String, external: String, revision: String) =
        JSONArray(listOf(kind, source, external, revision)).toString()

    fun source(source: LocalSource, deviceId: String, item: JSONObject, proof: JSONObject): SyncQueueItem {
        SourcePrivacyGate.validate(source, item)
        val registration = source.registration(deviceId)
        listOf("id", "initialSync", "enabled", "retention").forEach(registration::remove)
        val body = JSONObject().put("kind", "source_item").put("sourceId", source.id)
            .put("source", registration).put("item", item)
        return SyncQueueItem(key("source_item", source.id, item.getString("externalId"), item.getString("revision")),
            "source_item", body.toString(), hasMedia = item.optString("kind") == "file",
            local = SyncLocal(source.id, proof.toString(), externalId = item.getString("externalId")))
    }

    fun file(sourceId: String, item: JSONObject, previous: String?, path: String, blob: BlobMeta,
             proof: JSONObject? = null, inline: ByteArray? = null): SyncQueueItem {
        val external = item.getString("externalId")
        val revision = item.getString("revision")
        val body = JSONObject().put("kind","file").put("sourceId",sourceId).put("id",external)
            .put("revision",revision).put("previousRevision",previous).put("relativePath",path)
            .put("title",item.optString("title")).put("mime",item.optString("mimeType","application/octet-stream"))
            .put("size",blob.size).put("modifiedAt",item.optString("modifiedAt",item.getString("observedAt")))
        if (inline == null) body.put("blobSha256",blob.sha256) else {
            require(inline.isNotEmpty() && inline.size <= 2 * 1024 * 1024 && inline.size.toLong() == blob.size)
            body.put("inlineBase64", java.util.Base64.getEncoder().encodeToString(inline))
        }
        return SyncQueueItem(key("file",sourceId,external,revision), "file",body.toString(),
            blobSha256 = if (inline == null) blob.sha256 else null, blobSize = if (inline == null) blob.size else 0,
            local = SyncLocal(sourceId,proof?.toString(), externalId = external))
    }
}

internal data class SyncReceipt(val status: String, val captureId: String?, val at: Long, val origin: String?, val hold: String?, val failure: Int)
internal fun SyncQueueStore.receipt(id: String): SyncReceipt? = db.rawQuery(
    "SELECT status,ack_id,acked_at_ms,origin,hold,last_error_code FROM sync_items WHERE id=?", arrayOf(id)
).use { c -> if (!c.moveToFirst()) null else SyncReceipt(c.getString(0),c.getString(1),c.getLong(2),c.getString(3),c.getString(4),c.getInt(5)) }

internal fun SyncQueueStore.sourcePending(id: String) = db.compileStatement(
    "SELECT count(*) FROM sync_items WHERE source_id=? AND status='pending'"
).use { it.bindString(1,id); it.simpleQueryForLong().toInt() }

internal fun SyncQueueStore.lastReceiptAt(id: String): String? = db.rawQuery(
    "SELECT max(acked_at_ms) FROM sync_items WHERE source_id=?",arrayOf(id)
).use { if (it.moveToFirst() && !it.isNull(0)) java.time.Instant.ofEpochMilli(it.getLong(0)).toString() else null }

/** The source settings lock fences scans. Never resume a permanently withdrawn grant. */
internal fun SyncQueueStore.restrictSource(id: String, source: LocalSource?) {
    val changes = mutableMapOf<String,String?>()
    db.rawQuery("""SELECT id,kind,local_json,payload_json,hold FROM sync_items
        WHERE source_id=? AND (hold IS NULL OR hold='paused')""",arrayOf(id)).use { c ->
        while (c.moveToNext()) {
            val payload = JSONObject(c.getString(3))
            val item = if (c.getString(1) == "file") payload.put("layer","original")
                .put("_relativePath",payload.optString("relativePath")) else payload.getJSONObject("item")
            val next = when {
                source == null || !SourceAdmission.permits(source,item,c.getString(2)?.let(::JSONObject)) -> "revoked"
                !source.enabled -> "paused"
                else -> null
            }
            if (next != c.getString(4)) changes[c.getString(0)] = next
        }
    }
    if (changes.isNotEmpty()) edit { db ->
        for ((key,hold) in changes) db.execSQL("UPDATE sync_items SET hold=? WHERE id=?",arrayOf<Any?>(hold,key))
    }
}
