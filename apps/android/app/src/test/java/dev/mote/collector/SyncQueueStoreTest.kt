@file:Suppress("DEPRECATION") // Explicit native SQLite on Robolectric 4.17.

package dev.mote.collector

import android.app.Application
import android.database.sqlite.SQLiteException
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.annotation.SQLiteMode
import java.util.Locale
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import kotlin.system.measureNanoTime

@RunWith(RobolectricTestRunner::class)
@Config(application = Application::class, sdk = [35])
@SQLiteMode(SQLiteMode.Mode.NATIVE)
class SyncQueueStoreTest {
    private val context get() = RuntimeEnvironment.getApplication()
    private val name = "generated-${UUID.randomUUID()}.db"
    private lateinit var store: SyncQueueStore

    @Before fun open() { store = SyncQueueStore(context, name) }
    @After fun close() {
        if (::store.isInitialized) store.close()
        context.deleteDatabase(name)
    }

    private fun item(i: Int, blob: BlobMeta? = null) = SyncQueueItem("id$i", "capture",
        """{"kind":"capture","id":"id$i","ocrText":"生成文本 $i"}""",
        i * 660_000L, blob?.sha256, blob?.size ?: 0L)
    private fun failure(i: Int, retry: Boolean) = SyncItemFailure("id$i", "capture",
        if (retry) 500 else 422, if (retry) "internal" else "invalid_data", retry)

    private fun assertMetrics() {
        val inventory = store.db.rawQuery("""
            SELECT count(*),count(blob_sha256),count(DISTINCT blob_sha256),
                count(CASE WHEN status='pending' THEN 1 END),sum(length(cast(payload_json AS BLOB))),
                (SELECT sum(n) FROM (SELECT max(blob_size) n FROM sync_items WHERE kind='capture' GROUP BY blob_sha256))
            FROM sync_items WHERE kind='capture'
        """.trimIndent(),null).use {
            check(it.moveToFirst())
            QueueInventory(it.getInt(0),it.getInt(1),it.getInt(2),it.getInt(3),0,0,it.getLong(4)+it.getLong(5),0)
        }
        val expected = store.db.rawQuery("""
            SELECT count(CASE WHEN status='pending' AND has_media=0 THEN 1 END),
                   count(CASE WHEN status='pending' AND has_media=1 THEN 1 END),
                   sum(CASE WHEN status='pending' THEN length(CAST(payload_json AS BLOB))+blob_size ELSE 0 END),
                   count(CASE WHEN status='quarantined' THEN 1 END),
                   count(CASE WHEN status='acked' THEN 1 END),max(acked_at_ms),min(CASE WHEN status='pending' THEN created_at_ms END)
            FROM sync_items
        """.trimIndent(), null).use {
            assertTrue(it.moveToFirst())
            SyncQueueSnapshot(it.getInt(0), it.getInt(1), it.getLong(2), it.getInt(3), it.getInt(4),
                if (it.isNull(5)) null else it.getLong(5), if(it.isNull(6)) null else it.getLong(6), active=inventory)
        }
        assertEquals(expected, store.metrics.snapshot())
        assertEquals(expected, store.metrics.state.value)
    }

    @Test @Config(sdk = [29, 34, 35]) fun walPragmasAndPlaintext() {
        val db = store.db
        assertTrue(db.isWriteAheadLoggingEnabled)
        db.beginTransactionNonExclusive()
        try {
            fun pragma(key: String) = db.rawQuery("PRAGMA $key", null).use { it.moveToFirst(); it.getString(0) }
            assertEquals("wal", pragma("journal_mode"))
            assertEquals("1", pragma("synchronous"))
            assertEquals("2", pragma("temp_store"))
            assertEquals("5000", pragma("busy_timeout"))
            assertEquals("0", pragma("secure_delete"))
        } finally { db.endTransaction() }
        assertTrue(store.enqueue(item(1)))
        assertFalse(store.enqueue(item(1)))
        assertEquals(item(1).payloadJson, db.compileStatement("SELECT payload_json FROM sync_items").use { it.simpleQueryForString() })
        assertMetrics()
    }

    @Test fun inlineFilesAndImagesCannotBypassTheMediaLane() {
        val file = SyncQueueItem("file", "file", """{"kind":"file","inlineBase64":"YQ=="}""")
        val image = SyncQueueItem("image", "capture", """{"kind":"capture","imageBase64":"YQ=="}""")
        store.enqueueBatch(listOf(file, image))
        assertTrue(store.peekBatch(true, false).isEmpty())
        assertEquals(2, store.metrics.snapshot().pendingMediaCount)
        assertThrows(IllegalArgumentException::class.java) { file.copy(hasMedia = false) }
        assertThrows(IllegalArgumentException::class.java) { image.copy(hasMedia = false) }
        assertMetrics()
    }

    @Test fun bothIndexedLanesDrainInTimeOrderWithoutWindowsOrHeadOfLineBlocking() {
        val media = item(0, BlobMeta("ab".repeat(32), 2048))
        val mixed = listOf(media, item(1), item(2), item(3), item(4, BlobMeta("cd".repeat(32), 8192)))
        assertEquals(5, store.enqueueBatch(mixed.reversed() + item(1)))
        assertEquals(mixed, store.peekBatch(true, true))
        assertEquals(listOf(item(1), item(2), item(3)), store.peekBatch(true, false))
        assertEquals(listOf(media, mixed.last()), store.peekBatch(false, true))
        assertTrue(store.peekBatch(false, false).isEmpty())
        assertEquals(mixed.take(2), store.peekBatch(true, true, maxItems = 2))
        val limit = media.payloadJson.toByteArray().size + item(1).payloadJson.toByteArray().size
        assertEquals(listOf(media), store.peekBatch(true, true, maxPayloadBytes = limit))
        assertEquals(mixed.take(2), store.peekBatch(true, true, maxPayloadBytes = limit + 1))
        assertMetrics()
    }

    @Test fun oversizedFirstEnvelopeFitsEvenBeyondCursorWindow() {
        val large = SyncQueueItem("large", "file", """{"inlineBase64":"${"a".repeat(2_700_000)}"}""", 0)
        store.enqueueBatch(listOf(large, item(1)))
        assertEquals(listOf(large), store.peekBatch(true, true))
        store.acknowledgeBatch(listOf("large"), 1)
        assertEquals(listOf(item(1)), store.peekBatch(true, true, maxPayloadBytes = 1))
        assertMetrics()
    }

    @Test fun isolatedFailuresSurviveRestartAndReplayOnlyOncePerVersion() {
        store.enqueueBatch(listOf(item(1), item(2, BlobMeta("12".repeat(32), 70)), item(3), item(4)))
        assertEquals(1, store.recordBatchFailures(listOf(failure(1, false), failure(2, true)), "v1"))
        assertEquals(0, store.recordBatchFailures(listOf(failure(2, true)), "v1"))
        assertEquals(listOf("id2", "id3", "id4"), store.peekBatch(true, true).map { it.id })
        assertEquals(1, store.recordBatchFailures(listOf(failure(2, true)), "v1"))
        assertEquals(1, store.recordBatchFailures(listOf(failure(3, false)), null))
        assertEquals(listOf(item(4)), store.peekBatch(true, true))
        assertEquals(listOf(1, 3, 1), store.listQuarantined().map { it.failCount })
        assertEquals(422, store.listQuarantined(1).single().lastErrorCode)
        assertEquals("internal", store.listQuarantined()[1].lastErrorKind)
        assertEquals(1, store.acknowledgeBatch(listOf("id4", "id4", "id1", "absent"), 100))
        assertEquals(0, store.acknowledgeBatch(listOf("id4"), 200))
        assertMetrics()
        store.close()
        open()
        assertMetrics()
        assertEquals(0, store.replayQuarantinedOnServerUpgrade(""))
        assertEquals(1, store.replayQuarantinedOnServerUpgrade("v1"))
        assertEquals(0, store.replayQuarantinedOnServerUpgrade("v1"))
        assertEquals(2, store.replayQuarantinedOnServerUpgrade("v2"))
        assertEquals(0, store.replayQuarantinedOnServerUpgrade("v2"))
        assertEquals(0, store.recordBatchFailures(listOf(failure(2, true)), "v2"))
        assertTrue(store.listQuarantined().isEmpty())
        assertMetrics()
    }

    @Test fun pruningOldHistoryPreservesLatestRevisionsDependenciesAndCumulativeStats() {
        val blobs = SyncBlobStore(context)
        val old = blobs.put("obsolete".toByteArray())
        val current = blobs.put("current".toByteArray())
        fun version(i: Int, source: String, blob: BlobMeta? = null) = item(i,blob).copy(
            kind = if (blob == null) "source_item" else "file", local = SyncLocal(source, externalId = "opaque"))
        val items = listOf(version(1,"files",old),version(2,"files",current),version(3,"notes-test",current),
            version(4,"indexed"),version(5,"indexed"),item(6).copy(local=SyncLocal(channel="note")))
        store.enqueueBatch(items)
        store.db.execSQL("INSERT INTO file_catalog VALUES('files','opaque','{}',0,'id2',0,0,0,0)")
        assertEquals(6,store.acknowledgeBatch(items.map { it.id }, 1))
        assertEquals(0,store.acknowledgeBatch(items.map { it.id }, 1))
        assertEquals(0,store.pruneAcked(2,blobs,obsoleteOnly=true))
        store.db.execSQL("UPDATE sync_items SET batch_id=NULL")
        assertEquals(2,store.pruneAcked(2,blobs,obsoleteOnly=true))
        assertFalse(blobs.fileFor(old.sha256).exists())
        assertTrue(blobs.fileFor(current.sha256).isFile)
        store.close()
        store = SyncQueueStore(context,name)
        assertEquals(listOf("id2","id3","id5","id6"),items.map { it.id }.filter { store.receipt(it) != null })
        assertEquals(5L,store.totals["SOURCE_ACK"])
        assertEquals(1L,store.totals["NOTE_ACK"])
        assertEquals(1L,store.totals["NOTE_QUEUED"])
        assertEquals(4,store.metrics.snapshot().ackedCount)
    }

    @Test fun pruneRetainsPendingQuarantinedAndNewerAckReferences() {
        val blobs = SyncBlobStore(context)
        val shared = blobs.put("shared".toByteArray())
        val other = blobs.put("other".toByteArray())
        store.enqueueBatch((1..4).map { item(it, shared) } + item(5, other))
        store.acknowledgeBatch(listOf("id1", "id5"), 100)
        store.acknowledgeBatch(listOf("id2"), 200)
        store.recordBatchFailures(listOf(failure(3, false)), "v1")
        assertEquals(2, store.pruneAcked(200, blobs))
        assertTrue(blobs.exists(shared.sha256))
        assertFalse(blobs.exists(other.sha256))
        assertMetrics()
        assertEquals(1, store.pruneAcked(201, blobs))
        assertTrue(blobs.exists(shared.sha256))
        assertMetrics()
        store.acknowledgeBatch(listOf("id4"), 300)
        assertEquals(1, store.pruneAcked(301, blobs))
        assertTrue(blobs.exists(shared.sha256))
        store.replayQuarantinedOnServerUpgrade("v2")
        store.acknowledgeBatch(listOf("id3"), 400)
        assertEquals(1, store.pruneAcked(401, blobs))
        assertFalse(blobs.exists(shared.sha256))
        assertMetrics()
    }

    @Test fun laterSliceAbortRollsBackWholeAckAndDoesNotPublishMetrics() {
        val items = (1..1100).map { item(it) }
        store.enqueueBatch(items)
        store.db.execSQL("""CREATE TRIGGER abort_ack BEFORE UPDATE ON sync_items WHEN OLD.id='id1100'
            BEGIN SELECT RAISE(ABORT, 'fixture'); END""")
        assertThrows(SQLiteException::class.java) { store.acknowledgeBatch(items.map { it.id }, 123) }
        assertEquals(1100, store.metrics.snapshot().pendingTextCount)
        assertMetrics()
        store.db.execSQL("DROP TRIGGER abort_ack")
        assertEquals(1100, store.acknowledgeBatch(items.map { it.id }, 124))
        assertMetrics()
    }

    @Test fun concurrentRetentionDuringStagingCannotLoseADeduplicatedBlob() {
        val blobs = SyncBlobStore(context)
        val bytes = "shared generated bytes".toByteArray()
        val meta = blobs.put(bytes)
        store.enqueue(item(1, meta))
        store.acknowledgeBatch(listOf("id1"), 1)
        val pool = Executors.newSingleThreadExecutor()
        try {
            assertTrue(store.enqueueWithBlob(blobs, bytes.inputStream()) { staged ->
                assertEquals(meta, staged)
                assertEquals(1, pool.submit<Int> { store.pruneAcked(2, blobs) }.get(3, TimeUnit.SECONDS))
                assertFalse(blobs.exists(meta.sha256))
                item(2, staged)
            })
            assertArrayEquals(bytes, blobs.fileFor(meta.sha256).readBytes())
            assertEquals(listOf(item(2, meta)), store.peekBatch(false, true))
            assertMetrics()
        } finally { pool.shutdownNow() }
    }

    @Test fun snapshotStaysAvailableAndCommittedWhileWriterIsBlocked() {
        val blocked = CountDownLatch(1)
        val release = CountDownLatch(1)
        val pool = Executors.newFixedThreadPool(2)
        val batch = object : AbstractList<SyncQueueItem>() {
            override val size = 2
            override fun get(index: Int): SyncQueueItem {
                if (index == 1) {
                    blocked.countDown()
                    check(release.await(5, TimeUnit.SECONDS))
                }
                return item(index)
            }
        }
        try {
            val write = pool.submit<Int> { store.enqueueBatch(batch) }
            assertTrue(blocked.await(3, TimeUnit.SECONDS))
            val snapshot = pool.submit<SyncQueueSnapshot> { store.metrics.snapshot() }
            assertEquals(SyncQueueSnapshot(), snapshot.get(1, TimeUnit.SECONDS))
            release.countDown()
            assertEquals(2, write.get(3, TimeUnit.SECONDS))
            assertMetrics()
        } finally {
            release.countDown()
            pool.shutdownNow()
        }
    }

    @Test fun concurrentProducersCommitOncePerIdentity() {
        val pool = Executors.newFixedThreadPool(4)
        try {
            val writes = List(4) { pool.submit<Int> { store.enqueueBatch((1..200).map { item(it) }) } }
            assertEquals(200, writes.sumOf { it.get() })
            assertMetrics()
        } finally { pool.shutdownNow() }
    }

    @Test fun fiveThousandRowsInFiveHundredItemTransactions() {
        val items = (1..5000).map { item(it) }
        val insert = measureNanoTime { assertEquals(5000, store.enqueueBatch(items)) }
        assertMetrics()
        val acks = mutableListOf<Long>()
        var peek = 0L
        repeat(10) { index ->
            lateinit var batch: List<SyncQueueItem>
            peek += measureNanoTime { batch = store.peekBatch(true, true, 500) }
            assertEquals(items.subList(index * 500, (index + 1) * 500), batch)
            val ids = batch.map { it.id }
            acks += measureNanoTime { assertEquals(500, store.acknowledgeBatch(ids, index.toLong())) }
            assertMetrics()
        }
        assertTrue(store.peekBatch(true, true).isEmpty())
        assertEquals(5000, store.metrics.snapshot().ackedCount)
        fun ms(nanos: Long) = "%.2f".format(Locale.ROOT, nanos / 1e6)
        println("SyncQueue 5000 enqueue=${ms(insert)}ms peekTotal=${ms(peek)}ms ack500Ms=${acks.map(::ms)} ackTotal=${ms(acks.sum())}ms")
        assertTrue("Every 500-row ACK must be well below 100ms: ${acks.map(::ms)}", acks.max() < 80_000_000L)
    }

    @Test fun contiguousRowIdRangeCheckProtectsBoundsAndOverflow() {
        assertFalse(SyncQueueStore.isContiguousRowIdRange(0, 1L, 1L))
        assertFalse(SyncQueueStore.isContiguousRowIdRange(1, 0L, 0L))
        assertFalse(SyncQueueStore.isContiguousRowIdRange(1, -5L, -5L))
        assertFalse(SyncQueueStore.isContiguousRowIdRange(2, 10L, 9L))
        assertFalse(SyncQueueStore.isContiguousRowIdRange(2, Long.MIN_VALUE, Long.MAX_VALUE))
        assertTrue(SyncQueueStore.isContiguousRowIdRange(1, 42L, 42L))
        assertTrue(SyncQueueStore.isContiguousRowIdRange(500, 1L, 500L))
        assertFalse(SyncQueueStore.isContiguousRowIdRange(500, 1L, 501L))
        assertFalse(SyncQueueStore.isContiguousRowIdRange(499, 1L, 500L))
    }

    @Test @Config(sdk = [29, 34, 35]) fun acknowledgeBatchProtectsGapRowsDuplicatesWireBytesOriginsAndRollback() {
        val blob = BlobMeta("ef".repeat(32), 4096)
        val items = listOf(
            item(1).copy(local = SyncLocal(channel = "note", origin = "https://existing.invalid")),
            item(2), // unselected pending gap inside [minRow, maxRow]
            item(3), // quarantined gap
            item(4).copy(local = SyncLocal(hold = "review", channel = "screen")), // held gap
            item(5), // shelved gap
            SyncQueueItem("id6", "capture", """{"kind":"capture","id":"id6","imageBase64":"YQ=="}""", 6 * 660_000L, local = SyncLocal(channel = "screen")),
            item(7, blob).copy(kind = "file", local = SyncLocal(sourceId = "files")),
            item(8).copy(kind = "source_item", local = SyncLocal(sourceId = "calendar", origin = "https://existing.invalid")),
        )
        assertEquals(8, store.enqueueBatch(items))
        assertEquals(1, store.recordBatchFailures(listOf(failure(3, false)), "v1"))
        store.edit { db -> db.execSQL("UPDATE sync_items SET shelved=1 WHERE id='id5'") }

        // Non-contiguous mixed slice with duplicates, absent IDs, held/shelved/quarantined IDs, and unselected gap id2.
        val settled = store.settleBatch(
            ids = listOf("id1", "id1", "id3", "id4", "id5", "id6", "id7", "id8", "absent"),
            origin = null,
            receipts = mapOf("id7" to "remote-file-7", "id8" to "remote-src-8"),
            failures = emptyList(),
            serverVersion = null,
            wireBytes = mapOf("id6" to 777),
            nowMs = 500L,
        )
        assertEquals(4, settled)
        // Unselected pending gap id2 and held/quarantined/shelved gaps must remain untouched.
        assertEquals(listOf("id2"), store.peekBatch(true, true).map { it.id })
        assertEquals("https://existing.invalid", store.metrics.snapshot().lastAckOrigin)
        assertEquals(1L, store.totals["NOTE_ACK"])
        assertEquals(1L, store.totals["SCREEN_ACK"])
        assertEquals(2L, store.totals["SOURCE_ACK"])
        assertEquals(items[0].payloadBytes.toLong() + 777L, store.totals["confirmedUploadBytes"])
        assertEquals("remote-file-7", store.db.compileStatement("SELECT ack_id FROM sync_items WHERE id='id7'").use { it.simpleQueryForString() })
        assertEquals("remote-src-8", store.db.compileStatement("SELECT ack_id FROM sync_items WHERE id='id8'").use { it.simpleQueryForString() })

        // Re-acknowledging the same mixed IDs is idempotent and does not double-count totals.
        assertEquals(0, store.acknowledgeBatch(listOf("id1", "id6", "id7", "id8"), 600L, origin = "https://ignored.invalid"))
        assertEquals("https://existing.invalid", store.metrics.snapshot().lastAckOrigin)
        assertEquals(1L, store.totals["NOTE_ACK"])

        // Out-of-order older nowMs must not replace newer lastAckOrigin; newer empty-string and non-empty origins update accurately.
        assertEquals(1, store.acknowledgeBatch(listOf("id2"), 400L, origin = "https://older.invalid"))
        assertEquals("https://existing.invalid", store.metrics.snapshot().lastAckOrigin)
        store.enqueueBatch(listOf(item(9), item(10), item(11)))
        assertEquals(1, store.acknowledgeBatch(listOf("id9"), 600L, origin = ""))
        assertEquals("", store.metrics.snapshot().lastAckOrigin)
        assertEquals(1, store.acknowledgeBatch(listOf("id10"), 600L, origin = "https://tie-higher-rowid.invalid"))
        assertEquals("https://tie-higher-rowid.invalid", store.metrics.snapshot().lastAckOrigin)
        assertEquals(1, store.acknowledgeBatch(listOf("id11"), 700L, origin = null))
        assertNull(store.metrics.snapshot().lastAckOrigin)

        // Multi-slice (>900) with cross-slice duplicate + rollback on non-contiguous abort.
        val bulk = (100..1199).map { item(it).copy(local = SyncLocal(channel = "note")) }
        assertEquals(1100, store.enqueueBatch(bulk))
        assertEquals(1, store.recordBatchFailures(listOf(failure(550, false)), "v1"))
        val beforeSnapshot = store.metrics.snapshot()
        val beforeTotals = store.totals
        store.db.execSQL("""CREATE TRIGGER abort_noncontig BEFORE UPDATE ON sync_items WHEN OLD.id='id1199'
            BEGIN SELECT RAISE(ABORT, 'fixture'); END""")
        val idsWithCrossSliceDup = bulk.map { it.id } + "id100"
        assertThrows(SQLiteException::class.java) { store.acknowledgeBatch(idsWithCrossSliceDup, 900L, origin = "https://aborted.invalid") }
        assertEquals(beforeSnapshot, store.metrics.snapshot())
        assertEquals(beforeTotals, store.totals)
        store.db.execSQL("DROP TRIGGER abort_noncontig")
        assertEquals(1099, store.acknowledgeBatch(idsWithCrossSliceDup, 901L, origin = "https://committed.invalid"))
        assertEquals("https://committed.invalid", store.metrics.snapshot().lastAckOrigin)
        assertEquals((beforeTotals["NOTE_ACK"] ?: 0L) + 1099L, store.totals["NOTE_ACK"])
    }

    @Test fun concurrentAcknowledgeAndEnqueueRemainIdempotentAndConsistent() {
        val initial = (1..1000).map { item(it) }
        assertEquals(1000, store.enqueueBatch(initial))
        val pool = Executors.newFixedThreadPool(4)
        try {
            val allIds = initial.map { it.id }
            val ack1 = pool.submit<Int> { store.acknowledgeBatch(allIds.subList(0, 600), 100L) }
            val ack2 = pool.submit<Int> { store.acknowledgeBatch(allIds.subList(400, 1000), 101L) }
            val enq = pool.submit<Int> { store.enqueueBatch((1001..1200).map { item(it) }) }
            val reader = pool.submit<Boolean> {
                repeat(200) {
                    val s = store.metrics.snapshot()
                    if (s.pendingCount < 0 || s.ackedCount < 0) return@submit false
                }
                true
            }
            assertEquals(1000, ack1.get(10, TimeUnit.SECONDS) + ack2.get(10, TimeUnit.SECONDS))
            assertEquals(200, enq.get(10, TimeUnit.SECONDS))
            assertTrue(reader.get(10, TimeUnit.SECONDS))
            assertEquals(200, store.metrics.snapshot().pendingCount)
            assertEquals(1000, store.metrics.snapshot().ackedCount)
            assertMetrics()
            assertEquals(200, store.acknowledgeBatch((1001..1200).map { "id$it" }, 102L, "https://b.invalid"))
            assertEquals("https://b.invalid", store.metrics.snapshot().lastAckOrigin)
        } finally {
            pool.shutdownNow()
        }
    }
}
