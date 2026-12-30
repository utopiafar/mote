package dev.mote.collector

import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteDoneException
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
    val local: SyncLocal? = null,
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

/** Local-only facts never serialized by SyncBatchClient. Holds are owner policy,
 * independent of server-version quarantine and therefore never auto-replayed. */
data class SyncLocal(
    val sourceId: String? = null, val summary: String? = null, val hold: String? = null,
    val origin: String? = null, val capturedAt: Long? = null,
    val channel: String? = null, val externalId: String? = null, val lastCapturedAt: Long? = null,
)

private fun requiresMedia(kind: String, hash: String?, payload: String) = kind == "file" || hash != null ||
    (kind == "capture" && "\"imageBase64\"" in payload && JSONObject(payload).has("imageBase64"))

internal val syncKinds = setOf("capture", "file", "source_item")

data class SyncItemFailure(val id: String, val kind: String, val code: Int, val error: String, val retryable: Boolean)

data class QuarantinedSyncItem(
    val id: String, val kind: String, val failCount: Int, val lastErrorCode: Int,
    val lastErrorKind: String, val quarantinedServerVersion: String?, val createdAtMs: Long,
)

private class QueueDatabase(context: Context, name: String) : SQLiteOpenHelper(
    context, name, 2, SQLiteDatabase.OpenParams.Builder().setSynchronousMode("NORMAL").build(),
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
        addLocalColumns(db)
    }

    override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) {
        check(oldVersion == 1 && newVersion == 2)
        addLocalColumns(db)
    }

    private fun addLocalColumns(db: SQLiteDatabase) {
        listOf("source_id TEXT", "local_json TEXT", "hold TEXT", "origin TEXT", "captured_at INTEGER",
            "channel TEXT", "external_id TEXT", "last_captured_at INTEGER",
            "ack_id TEXT", "batch_id TEXT", "derived TEXT", "thumbnail BLOB", "shelved INTEGER NOT NULL DEFAULT 0")
            .forEach { db.execSQL("ALTER TABLE sync_items ADD COLUMN $it") }
        db.execSQL("""CREATE TABLE file_catalog(source TEXT NOT NULL,external TEXT NOT NULL,
            facts TEXT NOT NULL,dirty INTEGER NOT NULL,sync_id TEXT,next_prepare INTEGER NOT NULL,
            stable_since INTEGER NOT NULL,deleted INTEGER NOT NULL,held INTEGER NOT NULL,PRIMARY KEY(source,external))""")
        db.execSQL("CREATE INDEX file_by_sync ON file_catalog(sync_id) WHERE sync_id IS NOT NULL")
        db.execSQL("CREATE TABLE sync_totals(key TEXT PRIMARY KEY NOT NULL, n INTEGER NOT NULL)")
        db.execSQL("CREATE INDEX file_scan ON file_catalog(source,dirty)")
        db.execSQL("CREATE TABLE file_scans(source TEXT PRIMARY KEY NOT NULL,facts TEXT NOT NULL)")
        db.execSQL("""CREATE TABLE calibration_samples(id TEXT PRIMARY KEY NOT NULL,owner TEXT NOT NULL,
            session INTEGER NOT NULL,created INTEGER NOT NULL,body TEXT NOT NULL,hash TEXT,bytes INTEGER NOT NULL)""")
        db.execSQL("CREATE INDEX sync_browse ON sync_items(shelved,captured_at DESC,id DESC) WHERE kind='capture'")
        db.execSQL("CREATE INDEX sync_sources ON sync_items(source_id,status)")
        db.execSQL("CREATE INDEX sync_ready ON sync_items(created_at_ms) WHERE status='pending' AND hold IS NULL AND shelved=0")
        db.execSQL("CREATE INDEX sync_dependencies ON sync_items(hold) WHERE hold IS NOT NULL")
    }
}

/** One helper and one committed metrics stream per application. No legacy queue reads. */
class SyncQueueStore @VisibleForTesting internal constructor(context: Context, name: String) : Closeable {
    companion object {
        internal const val DATABASE = "sync_queue.db"
        private const val ID_SLICE = 900
        @Volatile private var instance: SyncQueueStore? = null

        internal fun isContiguousRowIdRange(count: Int, minRow: Long, maxRow: Long): Boolean =
            count > 0 && minRow >= 1L && maxRow >= minRow && (maxRow - minRow) == (count - 1).toLong()

        fun get(context: Context): SyncQueueStore {
            val app = context.applicationContext
            return instance?.takeIf { it.app === app } ?: synchronized(this) {
                instance?.takeIf { it.app === app } ?: SyncQueueStore(app, DATABASE).also { instance = it }
            }
        }
    }

    private val app = context.applicationContext
    private val helper = QueueDatabase(app, name)
    @VisibleForTesting internal val db: SQLiteDatabase = helper.writableDatabase
    internal val writer = Any()
    internal val diagnostics = Diagnostics(app)
    private var draining = false
    internal val pendingRescan = AtomicBoolean()

    // A producer either wakes the current owner or schedules work after its release.
    @Synchronized internal fun requestRescan(): Boolean {
        if (draining) pendingRescan.set(true)
        return draining
    }

    @Synchronized internal fun beginDrain(): Boolean {
        if (requestRescan()) return false
        draining = true
        return true
    }

    @Synchronized internal fun endDrain(): Boolean {
        draining = false
        return pendingRescan.getAndSet(false)
    }
    @Volatile internal var sendingFiles: Set<String> = emptySet()
    val metrics = SyncQueueMetrics(initialSnapshot())
    @Volatile internal var totals: Map<String, Long> = db.rawQuery("SELECT key,n FROM sync_totals", null).use {
        buildMap { while (it.moveToNext()) put(it.getString(0),it.getLong(1)) }
    }
        private set

    internal fun resetTotals() = synchronized(writer) {
        db.delete("sync_totals", null, null)
        totals = emptyMap()
    }

    override fun close() = synchronized(Companion) {
        synchronized(writer) { helper.close() }
        if (instance === this) instance = null
    }

    private fun initialSnapshot(): SyncQueueSnapshot {
        val totals = SyncQueueMetrics.Delta()
        db.rawQuery("""
            SELECT status,has_media,count(*),sum(payload_bytes+blob_size),max(acked_at_ms)
            FROM sync_items WHERE (status!='pending' OR hold IS NULL AND shelved=0) GROUP BY status,has_media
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
        return totals.applyTo(SyncQueueSnapshot()).copy(active = inventory(0), shelf = inventory(1)).withPositions()
    }

    private fun inventory(shelf: Int): QueueInventory {
        val where = "kind='capture' AND shelved=$shelf"
        return db.rawQuery("""
            SELECT count(*),count(blob_sha256),count(DISTINCT blob_sha256),
              count(CASE WHEN status='pending' AND hold IS NULL AND shelved=0 THEN 1 END),
              count(CASE WHEN hold IN ('review','missing') THEN 1 END),sum(payload_bytes),
              (SELECT sum(size) FROM (SELECT max(blob_size) size FROM sync_items WHERE $where GROUP BY blob_sha256))
            FROM sync_items WHERE $where
        """.trimIndent(), null).use { c ->
            c.moveToFirst()
            QueueInventory(c.getInt(0), c.getInt(1), c.getInt(2), c.getInt(3), 0, c.getInt(4), c.getLong(5)+c.getLong(6), 0)
        }
    }

    private fun SyncQueueSnapshot.withPositions(previous: SyncQueueSnapshot? = null, originChanged: Boolean = true): SyncQueueSnapshot {
        val oldest = if (pendingCount == 0) null else db.compileStatement(
            "SELECT min(created_at_ms) FROM sync_items INDEXED BY sync_ready WHERE status='pending' AND hold IS NULL AND shelved=0"
        ).use { it.simpleQueryForLong() }
        val origin = when {
            ackedCount == 0 -> null
            !originChanged && previous != null -> previous.lastAckOrigin
            else -> db.compileStatement(
                "SELECT origin FROM sync_items INDEXED BY idx_sync_items_retention WHERE status='acked' ORDER BY acked_at_ms DESC,rowid DESC LIMIT 1"
            ).use { try { it.simpleQueryForString() } catch (_: SQLiteDoneException) { null } }
        }
        return copy(oldestAt = oldest, lastAckOrigin = origin)
    }

    /** Rare owner edits can change several lanes at once. Rebuild once after commit. */
    internal fun <T> edit(block: (SQLiteDatabase) -> T): T = write { delta ->
        delta.recount = true
        block(db)
    }

    // BEGIN IMMEDIATE. Keep publication ordered with commit, even for concurrent producers.
    private inline fun <T> write(block: (SyncQueueMetrics.Delta) -> T): T = synchronized(writer) {
        val delta = SyncQueueMetrics.Delta()
        db.beginTransactionNonExclusive()
        var next = totals
        var nextSnapshot: SyncQueueSnapshot? = null
        val result = try {
            block(delta).also {
                // One cumulative update per channel per transaction. Never journal individual receipts.
                if (delta.totals.isNotEmpty()) {
                    val changed = delta.totals.mapValues { (key, n) -> (totals[key] ?: 0L) + n }
                    db.compileStatement("INSERT OR REPLACE INTO sync_totals VALUES(?,?)").use { stmt ->
                        for ((key,n) in changed) {
                            stmt.bindString(1,key)
                            stmt.bindLong(2,n)
                            stmt.executeInsert()
                        }
                    }
                    next = totals + changed
                }
                if (!delta.recount) {
                    val previous = metrics.snapshot()
                    nextSnapshot = delta.applyTo(previous).withPositions(previous, delta.acked > 0)
                }
                db.setTransactionSuccessful()
            }
        } finally {
            db.endTransaction()
        }
        totals = next
        metrics.publish(nextSnapshot ?: initialSnapshot())
        if (delta.capturesChanged || delta.recount) LocalStateChanges.changed(records = true)
        result
    }

    fun enqueue(item: SyncQueueItem): Boolean = enqueueBatch(listOf(item)) == 1

    /** Use this for new originals when retention cleanup can run concurrently. */
    fun enqueueWithBlob(
        blobStore: SyncBlobStore, stream: InputStream, buildItem: (BlobMeta) -> SyncQueueItem,
    ): Boolean = blobStore.stage(stream) { meta, _, publish ->
        val item = buildItem(meta)
        require(item.blobSha256 == meta.sha256 && item.blobSize == meta.size)
        synchronized(writer) {
            publish()
            enqueue(item)
        }
    }

    internal fun publishFile(item: SyncQueueItem, publish: () -> Unit, checkpoint: () -> Unit) = write { delta ->
        publish()
        insertItems(listOf(item), delta)
        checkpoint()
    }

    fun enqueueBatch(items: Collection<SyncQueueItem>): Int = write { delta -> insertItems(items, delta) }

    private fun insertItems(items: Collection<SyncQueueItem>, delta: SyncQueueMetrics.Delta): Int {
        db.compileStatement("""
            INSERT OR IGNORE INTO sync_items
                (id,kind,has_media,blob_sha256,blob_size,payload_json,payload_bytes,created_at_ms,status,source_id,local_json,hold,origin,captured_at,channel,external_id,last_captured_at)
            VALUES (?,?,?,?,?,?,?,?,'pending',?,?,?,?,?,?,?,?)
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
                val local = item.local
                listOf(local?.sourceId, local?.summary, local?.hold, local?.origin).forEachIndexed { i, v ->
                    if (v == null) insert.bindNull(i+9) else insert.bindString(i+9, v)
                }
                if (local?.capturedAt == null) insert.bindNull(13) else insert.bindLong(13, local.capturedAt)
                if (local?.channel == null) insert.bindNull(14) else insert.bindString(14,local.channel)
                if (local?.externalId == null) insert.bindNull(15) else insert.bindString(15,local.externalId)
                if (local?.lastCapturedAt == null) insert.bindNull(16) else insert.bindLong(16,local.lastCapturedAt)
                if (insert.executeInsert() == -1L) continue
                delta.inserted++
                if (local?.hold == null) delta.pending(item.hasMedia, 1, item.payloadBytes + item.blobSize)
                if (item.kind == "capture") {
                    val first = item.blobSha256 != null && db.compileStatement(
                        "SELECT count(*) FROM sync_items WHERE blob_sha256=? AND kind='capture' AND shelved=0"
                    ).use { it.bindString(1, item.blobSha256); it.simpleQueryForLong() == 1L }
                    delta.capture(item, first)
                }
            }
        }
        return delta.inserted
    }

    fun peekBatch(
        allowText: Boolean, allowMedia: Boolean, maxItems: Int = 250, maxPayloadBytes: Int = 2 * 1024 * 1024,
        excludedSources: Set<String> = emptySet(), origin: String? = null,
    ): List<SyncQueueItem> {
        if (!allowText && !allowMedia || maxItems <= 0) return emptyList()
        val both = allowText && allowMedia
        val index = if (both) "sync_ready" else "idx_sync_items_drain"
        val lane = if (both) "" else if (allowMedia) "AND has_media=1" else "AND has_media=0"
        val admitted = if (excludedSources.isEmpty()) "" else
            "AND (source_id IS NULL OR source_id NOT IN (" + excludedSources.joinToString { "?" } + "))"
        val binding = if (origin == null) "" else "AND (origin IS NULL OR origin=?)"
        val items = ArrayList<SyncQueueItem>()
        var bytes = 0L
        // A valid inline file can be larger than Android's CursorWindow. Fetch such rows
        // through a scalar statement only if they actually fit (or are the first item).
        db.rawQuery("""
            SELECT id,kind,has_media,blob_sha256,blob_size,created_at_ms,payload_bytes,
                   CASE WHEN payload_bytes <= 1048576 THEN payload_json END
            FROM sync_items INDEXED BY $index WHERE status='pending' AND hold IS NULL AND shelved=0 $lane $admitted $binding
            ORDER BY created_at_ms,rowid LIMIT ?
        """.trimIndent(), (excludedSources.toList() + listOfNotNull(origin) + maxItems.toString()).toTypedArray()).use { rows ->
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

    private fun placeholders(size: Int) = buildString((size * 2 - 1).coerceAtLeast(0)) {
        repeat(size) { index -> if (index > 0) append(','); append('?') }
    }

    // Constrain by primary key. Unary + prevents choosing the low-selectivity status index
    // and scanning the entire backlog on every ACK.
    private fun pendingIds(size: Int) = "id IN (${placeholders(size)}) AND +status='pending' AND hold IS NULL AND shelved=0"

    private data class PendingMatch(val count: Int, val minRow: Long = Long.MAX_VALUE, val maxRow: Long = Long.MIN_VALUE) {
        val contiguous get() = isContiguousRowIdRange(count, minRow, maxRow)
    }

    private fun pendingDelta(where: String, args: Array<String>, delta: SyncQueueMetrics.Delta, sign: Int,
                             wireBytes: Map<String, Int> = emptyMap()): PendingMatch {
        var count = 0
        var minRow = Long.MAX_VALUE
        var maxRow = Long.MIN_VALUE
        // Inline captures change the confirmed JSON size, never the stored backlog size.
        val sql = if (wireBytes.isEmpty()) """SELECT has_media,count(*),sum(payload_bytes+blob_size),kind,channel,sum(payload_bytes),min(rowid),max(rowid)
            FROM sync_items WHERE $where GROUP BY has_media,kind,channel"""
        else """SELECT has_media,1,payload_bytes+blob_size,kind,channel,payload_bytes,rowid,id
            FROM sync_items WHERE $where"""
        db.rawQuery(sql, args)
            .use { rows ->
                while (rows.moveToNext()) {
                    val n = rows.getInt(1)
                    count += n
                    val rowMin = rows.getLong(6)
                    val rowMax = if (wireBytes.isEmpty()) rows.getLong(7) else rowMin
                    if (rowMin < minRow) minRow = rowMin
                    if (rowMax > maxRow) maxRow = rowMax
                    val capture = rows.getString(3) == "capture"
                    if (capture) delta.capturePending += sign * n
                    if (sign < 0) {
                        val size = if (wireBytes.isEmpty()) rows.getLong(5) else wireBytes[rows.getString(7)]?.toLong() ?: rows.getLong(5)
                        delta.account(if (capture) rows.getString(4) else "source", true, n.toLong(), size)
                    }
                    delta.pending(rows.getInt(0) != 0, sign * n, sign * rows.getLong(2))
                }
            }
        return PendingMatch(count, minRow, maxRow)
    }

    fun acknowledgeBatch(ids: Collection<String>, nowMs: Long = System.currentTimeMillis(),
                         origin: String? = null, receipts: Map<String, String> = emptyMap()): Int =
        settleBatch(ids, origin, receipts, emptyList(), null, emptyMap(), nowMs)

    /** One durable checkpoint per valid response, including tombstones, receipts and ledger totals. */
    internal fun settleBatch(
        ids: Collection<String>, origin: String?, receipts: Map<String, String>,
        failures: List<SyncItemFailure>, serverVersion: String?, wireBytes: Map<String, Int>,
        nowMs: Long = System.currentTimeMillis(),
    ): Int {
        if (ids.isEmpty() && failures.isEmpty()) return 0
        return write { delta ->
            val batch = if (ids.isEmpty()) "" else java.util.UUID.randomUUID().toString()
            for (slice in ids.chunked(ID_SLICE)) {
                val where = pendingIds(slice.size)
                val sliceArgs = slice.toTypedArray()
                val match = pendingDelta(where, sliceArgs, delta, -1, wireBytes)
                if (match.count == 0) continue
                if (match.contiguous) {
                    val sql = if (origin == null)
                        "UPDATE sync_items SET status='acked',acked_at_ms=?,batch_id=? WHERE rowid BETWEEN ? AND ? AND +status='pending' AND hold IS NULL AND shelved=0"
                    else
                        "UPDATE sync_items SET status='acked',acked_at_ms=?,origin=?,batch_id=? WHERE rowid BETWEEN ? AND ? AND +status='pending' AND hold IS NULL AND shelved=0"
                    db.compileStatement(sql).use { update ->
                        update.bindLong(1, nowMs)
                        val base = if (origin == null) 2 else { update.bindString(2, origin); 3 }
                        update.bindString(base, batch)
                        update.bindLong(base + 1, match.minRow)
                        update.bindLong(base + 2, match.maxRow)
                        update.executeUpdateDelete()
                    }
                } else {
                    val sql = if (origin == null)
                        "UPDATE sync_items SET status='acked',acked_at_ms=?,batch_id=? WHERE $where"
                    else
                        "UPDATE sync_items SET status='acked',acked_at_ms=?,origin=?,batch_id=? WHERE $where"
                    db.compileStatement(sql).use { update ->
                        update.bindLong(1, nowMs)
                        val base = if (origin == null) 2 else { update.bindString(2, origin); 3 }
                        update.bindString(base, batch)
                        for (index in sliceArgs.indices) update.bindString(base + 1 + index, sliceArgs[index])
                        update.executeUpdateDelete()
                    }
                }
                delta.acked += match.count
                delta.ackedAt = nowMs
            }
            if (receipts.isNotEmpty()) {
                db.compileStatement("UPDATE sync_items SET ack_id=? WHERE id=? AND batch_id=?").use { update ->
                    for ((id, remote) in receipts) {
                        update.bindString(1, remote); update.bindString(2, id); update.bindString(3, batch)
                        update.executeUpdateDelete()
                    }
                }
                resolveAttachments(db, delta)
            }
            if (failures.isNotEmpty()) recordFailures(delta, failures, serverVersion)
            delta.acked
        }
    }

    internal fun resolveWaitingNotes() = write { delta -> resolveAttachments(db, delta) }

    fun recordBatchFailures(
        failures: List<SyncItemFailure>, serverVersion: String?, maxRetryableFailures: Int = 3,
    ): Int {
        if (failures.isEmpty()) return 0
        return write { delta ->
            recordFailures(delta, failures, serverVersion, maxRetryableFailures)
            delta.quarantined
        }
    }

    private fun recordFailures(delta: SyncQueueMetrics.Delta, failures: List<SyncItemFailure>,
                               serverVersion: String?, maxRetryableFailures: Int = 3) {
        val byId = failures.associateBy { it.id }
        db.compileStatement("""
            UPDATE sync_items SET fail_count=fail_count+1,last_error_code=?,last_error_kind=?,
                status=?,quarantined_server_version=? WHERE id=? AND status='pending'
        """.trimIndent()).use { update ->
            for (ids in byId.keys.chunked(ID_SLICE)) {
                db.rawQuery("SELECT id,has_media,payload_bytes+blob_size,fail_count,kind FROM sync_items WHERE ${pendingIds(ids.size)}",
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
                            // A forgotten media asset remains a tombstone across MediaStore ID reuse.
                            if (failure.code == 410 && rows.getString(4) == "file" && failure.error != "local_blob_missing") {
                                val key = arrayOf(failure.id)
                                db.rawQuery("SELECT facts FROM file_catalog WHERE sync_id=?", key).use { files ->
                                    if (files.moveToFirst()) {
                                        val facts = JSONObject(files.getString(0)).put("forgotten",true)
                                        db.execSQL("UPDATE file_catalog SET dirty=0,facts=? WHERE sync_id=?",arrayOf(facts.toString(),failure.id))
                                    }
                                }
                            }
                            delta.pending(rows.getInt(1) != 0, -1, -rows.getLong(2))
                            delta.quarantined++
                            if (rows.getString(4) == "capture") delta.capturePending--
                        }
                    }
                }
            }
        }
    }

    fun replayQuarantinedOnServerUpgrade(serverVersion: String): Int {
        if (serverVersion.isBlank() || metrics.snapshot().quarantinedCount == 0) return 0
        return write { delta ->
            val where = "status='quarantined' AND hold IS NULL AND shelved=0 AND quarantined_server_version IS NOT ?"
            val args = arrayOf(serverVersion)
            val count = pendingDelta(where, args, delta, 1).count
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

    fun pruneAcked(olderThanMs: Long, blobStore: SyncBlobStore? = null, obsoleteOnly: Boolean = false): Int = synchronized(writer) {
        val hashes = mutableSetOf<String>()
        val deleted = write { delta ->
            // Captures are the local library. Retain current file versions, note dependencies,
            // and the most recent source revision for owner-requested replay.
            val where = "status='acked' AND acked_at_ms < ?" + if (!obsoleteOnly) "" else """
                AND batch_id IS NULL AND hold IS NULL AND source_id IS NOT NULL AND (
                  (kind='file' AND source_id NOT LIKE 'notes-%' AND id NOT IN
                    (SELECT sync_id FROM file_catalog WHERE sync_id IS NOT NULL))
                  OR (kind='source_item' AND external_id IS NOT NULL AND rowid NOT IN
                    (SELECT max(rowid) FROM sync_items WHERE kind='source_item' GROUP BY source_id,external_id)))
            """.trimIndent().let { " $it" }
            val args = arrayOf(olderThanMs.toString())
            if (blobStore != null) {
                db.rawQuery("SELECT blob_sha256 FROM sync_items WHERE $where AND blob_sha256 IS NOT NULL", args)
                    .use { rows -> while (rows.moveToNext()) hashes += rows.getString(0) }
            }
            db.delete("sync_items", where, args).also { delta.recount = it > 0 }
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
