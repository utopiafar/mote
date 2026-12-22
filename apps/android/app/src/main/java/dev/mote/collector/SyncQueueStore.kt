package dev.mote.collector

import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import android.os.Build
import androidx.annotation.VisibleForTesting
import okio.utf8Size
import org.json.JSONObject
import java.io.Closeable
import java.io.InputStream
import java.util.concurrent.atomic.AtomicBoolean

/** id is the local idempotency key. File/source revisions need distinct keys even for the same external id. */
data class SyncQueueItem(
    val id: String,
    val kind: String,
    val payloadJson: String,
    val createdAtMs: Long = System.currentTimeMillis(),
    val blobSha256: String? = null,
    val blobSize: Long = 0,
    val hasMedia: Boolean = requiresMedia(kind, blobSha256, payloadJson),
) {
    val payloadBytes = payloadJson.utf8Size().toInt()

    init {
        require(id.isNotEmpty() && kind in syncKinds)
        require(payloadJson.isNotBlank() && '\n' !in payloadJson && '\r' !in payloadJson)
        require(blobSha256 == null || blobSha256.matches(syncBlobHash))
        require(blobSize >= 0 && (blobSha256 != null || blobSize == 0L))
        require(hasMedia || !requiresMedia(kind, blobSha256, payloadJson))
    }
}

private fun requiresMedia(kind: String, hash: String?, payload: String) = kind == "file" || hash != null ||
    (kind == "capture" && "\"imageBase64\"" in payload && JSONObject(payload).has("imageBase64"))

internal val syncKinds = setOf("capture", "file", "source_item")

data class SyncItemFailure(val id: String, val kind: String, val code: Int, val error: String, val retryable: Boolean)

data class QuarantinedSyncItem(
    val id: String, val kind: String, val failCount: Int, val lastErrorCode: Int,
    val lastErrorKind: String, val quarantinedServerVersion: String?, val createdAtMs: Long,
)

private class QueueDatabase(context: Context, name: String) : SQLiteOpenHelper(
    context, name, 1, SQLiteDatabase.OpenParams.Builder().setSynchronousMode("NORMAL").build(),
) {
    // Let Android set journal_mode=WAL so its connection pool also enables concurrent readers.
    init { setWriteAheadLoggingEnabled(true) }

    override fun onConfigure(db: SQLiteDatabase) {
        if (Build.VERSION.SDK_INT >= 30) {
            db.execPerConnectionSQL("PRAGMA temp_store=MEMORY", null)
            db.execPerConnectionSQL("PRAGMA busy_timeout=5000", null)
            db.execPerConnectionSQL("PRAGMA secure_delete=OFF", null)
        } else {
            // API 29 has no per-connection initializer. Configure the primary before the first write.
            db.execSQL("PRAGMA temp_store=MEMORY")
            db.compileStatement("PRAGMA busy_timeout=5000").use { it.simpleQueryForLong() }
            db.compileStatement("PRAGMA secure_delete=OFF").use { it.simpleQueryForLong() }
        }
    }

    override fun onCreate(db: SQLiteDatabase) {
        db.execSQL("""
            CREATE TABLE sync_items(
                id TEXT PRIMARY KEY NOT NULL,
                kind TEXT NOT NULL CHECK(kind IN ('capture','file','source_item')),
                has_media INTEGER NOT NULL DEFAULT 0 CHECK(has_media IN (0,1)),
                blob_sha256 TEXT,
                blob_size INTEGER NOT NULL DEFAULT 0,
                payload_json TEXT NOT NULL,
                payload_bytes INTEGER NOT NULL,
                created_at_ms INTEGER NOT NULL,
                status TEXT NOT NULL CHECK(status IN ('pending','acked','quarantined')),
                fail_count INTEGER NOT NULL DEFAULT 0,
                last_error_code INTEGER,
                last_error_kind TEXT,
                quarantined_server_version TEXT,
                acked_at_ms INTEGER
            )
        """.trimIndent())
        db.execSQL("CREATE INDEX idx_sync_items_drain ON sync_items(status, has_media, created_at_ms)")
        db.execSQL("CREATE INDEX idx_sync_items_quarantine ON sync_items(status, quarantined_server_version)")
        db.execSQL("CREATE INDEX idx_sync_items_blob ON sync_items(blob_sha256) WHERE blob_sha256 IS NOT NULL")
        // The media column in the lane index cannot provide global FIFO order across both lanes.
        db.execSQL("CREATE INDEX idx_sync_items_pending ON sync_items(created_at_ms) WHERE status='pending'")
        db.execSQL("CREATE INDEX idx_sync_items_retention ON sync_items(status, acked_at_ms) WHERE status='acked'")
    }

    override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) =
        error("Unknown sync queue schema $oldVersion -> $newVersion")
}

/** One helper and one committed metrics stream per application. No legacy queue reads. */
class SyncQueueStore @VisibleForTesting internal constructor(context: Context, name: String) : Closeable {
    companion object {
        private const val ID_SLICE = 900
        @Volatile private var instance: SyncQueueStore? = null

        fun get(context: Context): SyncQueueStore = instance ?: synchronized(this) {
            instance ?: SyncQueueStore(context.applicationContext, "sync_queue.db").also { instance = it }
        }
    }

    private val helper = QueueDatabase(context, name)
    @VisibleForTesting internal val db: SQLiteDatabase = helper.writableDatabase
    private val writer = Any()
    internal val draining = AtomicBoolean()
    val metrics = SyncQueueMetrics(initialSnapshot())

    override fun close() = synchronized(Companion) {
        synchronized(writer) { helper.close() }
        if (instance === this) instance = null
    }

    private fun initialSnapshot(): SyncQueueSnapshot {
        val totals = SyncQueueMetrics.Delta()
        db.rawQuery("""
            SELECT status,has_media,count(*),sum(payload_bytes+blob_size),max(acked_at_ms)
            FROM sync_items GROUP BY status,has_media
        """.trimIndent(), null).use { rows ->
            while (rows.moveToNext()) {
                val count = rows.getInt(2)
                when (rows.getString(0)) {
                    "pending" -> totals.pending(rows.getInt(1) != 0, count, rows.getLong(3))
                    "quarantined" -> totals.quarantined += count
                    "acked" -> {
                        totals.acked += count
                        totals.ackedAt = maxOf(totals.ackedAt ?: Long.MIN_VALUE, rows.getLong(4))
                    }
                }
            }
        }
        return totals.applyTo(SyncQueueSnapshot())
    }

    // BEGIN IMMEDIATE. Keep publication ordered with commit, even for concurrent producers.
    private inline fun <T> write(block: (SyncQueueMetrics.Delta) -> T): T = synchronized(writer) {
        val delta = SyncQueueMetrics.Delta()
        db.beginTransactionNonExclusive()
        val result = try {
            block(delta).also { db.setTransactionSuccessful() }
        } finally {
            db.endTransaction()
        }
        metrics.publish(delta)
        result
    }

    fun enqueue(item: SyncQueueItem): Boolean = enqueueBatch(listOf(item)) == 1

    /** Use this for new originals when retention cleanup can run concurrently. */
    fun enqueueWithBlob(
        blobStore: SyncBlobStore, stream: InputStream, buildItem: (BlobMeta) -> SyncQueueItem,
    ): Boolean = blobStore.stage(stream) { meta, publish ->
        val item = buildItem(meta)
        require(item.blobSha256 == meta.sha256 && item.blobSize == meta.size)
        synchronized(writer) {
            publish()
            enqueue(item)
        }
    }

    fun enqueueBatch(items: Collection<SyncQueueItem>): Int = write { delta ->
        db.compileStatement("""
            INSERT OR IGNORE INTO sync_items
                (id,kind,has_media,blob_sha256,blob_size,payload_json,payload_bytes,created_at_ms,status)
            VALUES (?,?,?,?,?,?,?,?,'pending')
        """.trimIndent()).use { insert ->
            for (item in items) {
                insert.bindString(1, item.id)
                insert.bindString(2, item.kind)
                insert.bindLong(3, if (item.hasMedia) 1 else 0)
                if (item.blobSha256 == null) insert.bindNull(4) else insert.bindString(4, item.blobSha256)
                insert.bindLong(5, item.blobSize)
                insert.bindString(6, item.payloadJson)
                insert.bindLong(7, item.payloadBytes.toLong())
                insert.bindLong(8, item.createdAtMs)
                if (insert.executeInsert() != -1L) delta.pending(item.hasMedia, 1, item.payloadBytes + item.blobSize)
            }
        }
        delta.text + delta.media
    }

    fun peekBatch(
        allowText: Boolean, allowMedia: Boolean, maxItems: Int = 250, maxPayloadBytes: Int = 2 * 1024 * 1024,
    ): List<SyncQueueItem> {
        if (!allowText && !allowMedia || maxItems <= 0) return emptyList()
        val both = allowText && allowMedia
        val index = if (both) "idx_sync_items_pending" else "idx_sync_items_drain"
        val lane = if (both) "" else if (allowMedia) "AND has_media=1" else "AND has_media=0"
        val items = ArrayList<SyncQueueItem>()
        var bytes = 0L
        // A valid inline file can be larger than Android's CursorWindow. Fetch such rows
        // through a scalar statement only if they actually fit (or are the first item).
        db.rawQuery("""
            SELECT id,kind,has_media,blob_sha256,blob_size,created_at_ms,payload_bytes,
                   CASE WHEN payload_bytes <= 1048576 THEN payload_json END
            FROM sync_items INDEXED BY $index WHERE status='pending' $lane
            ORDER BY created_at_ms,rowid LIMIT ?
        """.trimIndent(), arrayOf(maxItems.toString())).use { rows ->
            while (rows.moveToNext()) {
                bytes += rows.getLong(6) + if (items.isEmpty()) 0 else 1 // NDJSON separator
                if (items.isNotEmpty() && bytes > maxPayloadBytes) break
                val id = rows.getString(0)
                val payload = if (!rows.isNull(7)) rows.getString(7) else
                    db.compileStatement("SELECT payload_json FROM sync_items WHERE id=?").use {
                        it.bindString(1, id)
                        it.simpleQueryForString()
                    }
                items += SyncQueueItem(id, rows.getString(1), payload, rows.getLong(5),
                    rows.getString(3), rows.getLong(4), rows.getInt(2) != 0)
                if (bytes >= maxPayloadBytes) break
            }
        }
        return items
    }

    // Constrain by primary key. Unary + prevents choosing the low-selectivity status index
    // and scanning the entire backlog on every ACK.
    private fun pendingIds(size: Int) = "id IN (${List(size) { "?" }.joinToString()}) AND +status='pending'"

    private fun pendingDelta(where: String, args: Array<String>, delta: SyncQueueMetrics.Delta, sign: Int): Int {
        var count = 0
        db.rawQuery("SELECT has_media,count(*),sum(payload_bytes+blob_size) FROM sync_items WHERE $where GROUP BY has_media", args)
            .use { rows ->
                while (rows.moveToNext()) {
                    count += rows.getInt(1)
                    delta.pending(rows.getInt(0) != 0, sign * rows.getInt(1), sign * rows.getLong(2))
                }
            }
        return count
    }

    fun acknowledgeBatch(ids: Collection<String>, nowMs: Long = System.currentTimeMillis()): Int {
        if (ids.isEmpty()) return 0
        return write { delta ->
            for (slice in ids.chunked(ID_SLICE)) {
                val where = pendingIds(slice.size)
                val count = pendingDelta(where, slice.toTypedArray(), delta, -1)
                if (count == 0) continue
                db.execSQL("UPDATE sync_items SET status='acked',acked_at_ms=? WHERE $where",
                    arrayOf<Any>(nowMs, *slice.toTypedArray()))
                delta.acked += count
                delta.ackedAt = nowMs
            }
            delta.acked
        }
    }

    fun recordBatchFailures(
        failures: List<SyncItemFailure>, serverVersion: String?, maxRetryableFailures: Int = 3,
    ): Int {
        if (failures.isEmpty()) return 0
        val byId = failures.associateBy { it.id }
        return write { delta ->
            db.compileStatement("""
                UPDATE sync_items SET fail_count=fail_count+1,last_error_code=?,last_error_kind=?,
                    status=?,quarantined_server_version=? WHERE id=? AND status='pending'
            """.trimIndent()).use { update ->
                for (ids in byId.keys.chunked(ID_SLICE)) {
                    db.rawQuery("SELECT id,has_media,payload_bytes+blob_size,fail_count FROM sync_items WHERE ${pendingIds(ids.size)}",
                        ids.toTypedArray()).use { rows ->
                        while (rows.moveToNext()) {
                            val failure = byId.getValue(rows.getString(0))
                            val isolate = !failure.retryable || rows.getInt(3) + 1 >= maxRetryableFailures
                            update.bindLong(1, failure.code.toLong())
                            update.bindString(2, failure.error)
                            update.bindString(3, if (isolate) "quarantined" else "pending")
                            if (isolate && !serverVersion.isNullOrBlank()) update.bindString(4, serverVersion)
                            else update.bindNull(4)
                            update.bindString(5, failure.id)
                            update.executeUpdateDelete()
                            if (isolate) {
                                delta.pending(rows.getInt(1) != 0, -1, -rows.getLong(2))
                                delta.quarantined++
                            }
                        }
                    }
                }
            }
            delta.quarantined
        }
    }

    fun replayQuarantinedOnServerUpgrade(serverVersion: String): Int {
        if (serverVersion.isBlank() || metrics.snapshot().quarantinedCount == 0) return 0
        return write { delta ->
            val where = "status='quarantined' AND quarantined_server_version IS NOT ?"
            val args = arrayOf(serverVersion)
            val count = pendingDelta(where, args, delta, 1)
            if (count > 0) {
                db.execSQL("""
                    UPDATE sync_items SET status='pending',fail_count=0,quarantined_server_version=NULL,
                        last_error_code=NULL,last_error_kind=NULL WHERE $where
                """.trimIndent(), args)
                delta.quarantined -= count
            }
            count
        }
    }

    fun listQuarantined(limit: Int = 100): List<QuarantinedSyncItem> = buildList {
        db.rawQuery("""
            SELECT id,kind,fail_count,last_error_code,last_error_kind,quarantined_server_version,created_at_ms
            FROM sync_items WHERE status='quarantined' ORDER BY created_at_ms,rowid LIMIT ?
        """.trimIndent(), arrayOf(limit.coerceAtLeast(0).toString())).use { rows ->
            while (rows.moveToNext()) add(QuarantinedSyncItem(rows.getString(0), rows.getString(1),
                rows.getInt(2), rows.getInt(3), rows.getString(4), rows.getString(5), rows.getLong(6)))
        }
    }

    fun pruneAcked(olderThanMs: Long, blobStore: SyncBlobStore? = null): Int = synchronized(writer) {
        val hashes = mutableSetOf<String>()
        val deleted = write { delta ->
            val where = "status='acked' AND acked_at_ms < ?"
            val args = arrayOf(olderThanMs.toString())
            if (blobStore != null) {
                db.rawQuery("SELECT blob_sha256 FROM sync_items WHERE $where AND blob_sha256 IS NOT NULL", args)
                    .use { rows -> while (rows.moveToNext()) hashes += rows.getString(0) }
            }
            db.delete("sync_items", where, args).also { delta.acked -= it }
        }
        // Never unlink before commit. Hold the writer gate through the last-reference check.
        if (blobStore != null && hashes.isNotEmpty()) {
            db.compileStatement("SELECT EXISTS(SELECT 1 FROM sync_items WHERE blob_sha256=?)").use { referenced ->
                for (hash in hashes) {
                    referenced.bindString(1, hash)
                    if (referenced.simpleQueryForLong() == 0L) blobStore.delete(hash)
                }
            }
        }
        deleted
    }
}
