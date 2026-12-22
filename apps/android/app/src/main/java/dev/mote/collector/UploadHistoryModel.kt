package dev.mote.collector

import android.content.Context
import java.time.Instant
import java.time.ZoneId

internal data class HistoryItem(val key: String, val captureId: String, val kind: String, val origin: String)
internal data class HistoryBatch(val id: String, val at: Long, val items: List<HistoryItem>) {
    val received get() = items.size
    fun date(zone: ZoneId) = Instant.ofEpochMilli(at).atZone(zone).toLocalDate().toString()
}

/** A batch is a committed SQLite ACK. Pending and quarantined content is never presented as a receipt. */
internal object UploadHistoryModel {
    fun read(context: Context): List<HistoryBatch> {
        val server = Settings(context).read().server.trimEnd('/')
        if (server.isBlank()) return emptyList()
        val cutoff = System.currentTimeMillis() - UploadHistoryRetention.read(context) * 86_400_000L
        return batches(SyncQueueStore.get(context),server,cutoff)
    }
    internal fun batches(queue: SyncQueueStore, server: String, cutoff: Long) = queue.db.rawQuery("""
        SELECT batch_id,acked_at_ms,id,coalesce(ack_id,id),kind FROM sync_items
        WHERE status='acked' AND origin=? AND shelved=0 AND batch_id IS NOT NULL AND acked_at_ms>?
        ORDER BY acked_at_ms DESC,batch_id,rowid
    """.trimIndent(),arrayOf(server,cutoff.toString())).use { rows ->
        val batches = mutableListOf<HistoryBatch>()
        var group = mutableListOf<HistoryItem>()
        while (rows.moveToNext()) {
            val id = rows.getString(0)
            if (id != batches.lastOrNull()?.id) {
                group = mutableListOf()
                batches.add(HistoryBatch(id,rows.getLong(1),group))
            }
            group.add(HistoryItem(rows.getString(2),rows.getString(3),rows.getString(4),server))
        }
        batches
    }
}

internal object UploadHistoryRetention {
    const val DEFAULT_DAYS = 30
    val choices = listOf(7, 30, 90, 365)
    fun validate(days: Int) { require(days in choices) }
    fun read(context: Context): Int = context.getSharedPreferences("upload-history", Context.MODE_PRIVATE).getInt("days", DEFAULT_DAYS).also(::validate)
    fun prune(context: Context, days: Int) {
        validate(days)
        SyncQueueStore.get(context).db.execSQL("UPDATE sync_items SET batch_id=NULL WHERE status='acked' AND batch_id IS NOT NULL AND acked_at_ms<=?",
            arrayOf(System.currentTimeMillis() - days * 86_400_000L))
    }
    fun save(context: Context, days: Int) {
        validate(days)
        check(context.getSharedPreferences("upload-history", Context.MODE_PRIVATE).edit().putInt("days", days).commit())
        prune(context, days)
    }
}
