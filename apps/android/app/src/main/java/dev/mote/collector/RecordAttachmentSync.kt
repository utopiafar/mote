package dev.mote.collector

import android.content.Context
import android.database.sqlite.SQLiteDatabase
import org.json.JSONArray
import org.json.JSONObject

/** Notes reference canonical file capture UUIDs, which are known only after Central accepts the files. */
internal object RecordAttachmentSync {
    fun enqueue(context: Context, event: JSONObject) {
        val drafts = context.recordDraftStore()
        val id = event.getString("id")
        val record = drafts.record(id)
        val queue = SyncQueueStore.get(context)
        val files = mutableListOf<String>()
        if (record != null) {
            val bound = record.getString("server")
            require(bound == Settings(context).dataOrigin() || bound.isBlank()) { MoteI18n.text("目标节点已变化，确认本机记录归属") }
            val attachments = record.getJSONArray("attachments")
            repeat(attachments.length()) { index ->
                val info = attachments.getJSONObject(index)
                drafts.bytes(info.getString("id")).inputStream().use { input ->
                    queue.enqueueWithBlob(SyncBlobStore(context), input) { meta ->
                        val name = info.getString("name")
                        val identity = SourceRules.hash(JSONArray(listOf(meta.sha256, name, id)).toString())
                        val item = JSONObject().put("externalId", "attachment:$identity").put("revision", meta.sha256)
                            .put("title", name).put("mimeType", info.getString("mime")).put("observedAt", event.getString("capturedAt"))
                        SyncEnvelopes.file("notes-" + event.getString("deviceId"),item,null,name,meta).also { files.add(it.id) }
                    }
                }
            }
        }
        context.queue().enqueue(event, null, dependencies = files)
    }
}

/** Runs inside the file ACK transaction, or during note insertion if a file won the race. */
internal fun resolveAttachments(db: SQLiteDatabase, delta: SyncQueueMetrics.Delta) {
    db.rawQuery("SELECT id,local_json,payload_json,payload_bytes FROM sync_items WHERE hold='attachments'",null).use { notes ->
        while (notes.moveToNext()) {
            val keys = JSONObject(notes.getString(1)).getJSONArray("dependencies")
            val ids = JSONArray()
            for (index in 0 until keys.length()) {
                db.rawQuery("SELECT ack_id FROM sync_items WHERE id=? AND status='acked'",arrayOf(keys.getString(index))).use {
                    if (it.moveToFirst() && !it.isNull(0)) ids.put(it.getString(0))
                }
            }
            if (ids.length() != keys.length()) continue
            val event = JSONObject(notes.getString(2))
            event.put("metadata",(event.optJSONObject("metadata") ?: JSONObject()).put("attachments",ids))
            val payload = event.toString()
            val size = payload.toByteArray().size.toLong()
            db.execSQL("UPDATE sync_items SET payload_json=?,payload_bytes=?,hold=NULL WHERE id=?",arrayOf(payload,size,notes.getString(0)))
            delta.resolveNote(size, notes.getLong(3))
        }
    }
}
