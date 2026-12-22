package dev.mote.collector

import java.io.File
import org.json.JSONObject
import org.robolectric.RuntimeEnvironment

/** Every helper belongs to one JUnit case, including reopened stores and rollback fixtures. */
abstract class GeneratedSyncStores {
    private val opened = java.util.concurrent.ConcurrentLinkedQueue<SyncQueueStore>()

    @org.junit.After fun closeGeneratedStores() {
        while (true) (opened.poll() ?: break).close()
    }

    internal fun testSync(root: File): SyncQueueStore {
        root.mkdirs()
        return SyncQueueStore(RuntimeEnvironment.getApplication(), root.resolve("wal.db").absolutePath).also { opened.add(it) }
    }

    internal fun testCaptures(root: File, origin: String = "") =
        CaptureStore(testSync(root), SyncBlobStore(root.resolve("blobs")), origin.trimEnd('/'))

    internal fun testSources(root: File, cipher: ByteCipher, storage: File = root, device: String = "generated-device") =
        LocalSourceStore(root, cipher, testSync(storage), device)

    internal fun testFiles(root: File, sources: LocalSourceStore? = null) =
        FileArchiveQueue(sources?.sync ?: testSync(root), SyncBlobStore(root.resolve("blobs")), sources, "generated-device")
}

internal fun CaptureStore.acknowledge(id: String) =
    queue.acknowledgeBatch(listOf(id), origin = archiveOrigin.ifEmpty { null })
internal fun CaptureStore.peekBatch() = queue.peekBatch(true, true).filter { it.kind == "capture" }.map { JSONObject(it.payloadJson) }
internal fun CaptureStore.verifyIntegrity() = check(queue.db.isDatabaseIntegrityOk)
internal fun FileArchiveQueue.next(id: String) = rows(id).firstOrNull { it.has("pending") && !it.has("quarantine") }
internal fun LocalSourceStore.next(id: String): JSONObject? = sync.peekBatch(true,true).map { JSONObject(it.payloadJson) }
    .firstOrNull { it.optString("sourceId") == id }?.getJSONObject("item")
internal fun CaptureStore.at(origin: String) = CaptureStore(queue, SyncBlobStore(File(queue.db.path).parentFile!!.resolve("blobs")), origin)
internal fun CaptureStore.peek() = peekBatch().firstOrNull()?.apply { remove("kind") }
internal fun CaptureStore.pendingSync() = PendingSync(inventory().pending, queue.metrics.snapshot().oldestAt)
internal fun FileArchiveQueue.pendingSync() = PendingSync(sync.metrics.snapshot().sourcePending, sync.metrics.snapshot().oldestAt)
internal fun FileArchiveQueue.queuedOriginal(id: String): ByteArray {
    val hash = next(id)!!.getJSONObject("pending").getJSONObject("manifest").getString("sha256")
    return blobs.fileFor(hash).readBytes()
}
internal fun FileArchiveQueue.acknowledge(id: String, row: JSONObject, ack: JSONObject, origin: String = "https://generated.invalid") {
    val key = row.getString("syncId")
    val item = row.getJSONObject("pending").getJSONObject("manifest").getJSONObject("item")
    check(ack.getString("sourceId") == id && ack.getString("revision") == item.getString("revision"))
    check(sync.acknowledgeBatch(listOf(key), origin=origin, receipts=mapOf(key to ack.getString("id"))) == 1)
}
