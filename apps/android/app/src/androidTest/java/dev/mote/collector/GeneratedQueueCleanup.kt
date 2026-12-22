package dev.mote.collector

import org.json.JSONObject
/** Fixture-only cleanup for an exact record created by that fixture. Upload ACK
 * now retains the original; cleanup uses the existing explicit local deletion. */
internal fun CaptureStore.removeGeneratedRecord(id: String) {
    val row = dedupeRow(id) ?: return
    check(resolveDedupe(id, row.optString("blob"), null, null, null))
}

private val generatedContext get() = androidx.test.platform.app.InstrumentationRegistry.getInstrumentation().targetContext
internal fun <T> withQueueWriter(block: () -> T) = synchronized(SyncQueueStore.get(generatedContext).writer,block)
internal fun generatedCaptures(dir: java.io.File): CaptureStore {
    dir.mkdirs()
    return CaptureStore(SyncQueueStore(generatedContext,dir.resolve("wal.db").absolutePath),SyncBlobStore(dir.resolve("blobs")))
}
internal fun generatedSources(dir: java.io.File, cipher: ByteCipher): LocalSourceStore {
    dir.mkdirs()
    return LocalSourceStore(dir,cipher,SyncQueueStore(generatedContext,dir.resolve("wal.db").absolutePath), Settings(generatedContext).deviceId)
}
internal fun CaptureStore.acknowledge(id: String) =
    queue.acknowledgeBatch(listOf(id), origin = archiveOrigin.ifEmpty { null })
internal fun CaptureStore.peekBatch() = queue.peekBatch(true, true).filter { it.kind == "capture" }.map { JSONObject(it.payloadJson) }
internal fun CaptureStore.verifyIntegrity() = check(queue.db.isDatabaseIntegrityOk)
internal fun FileArchiveQueue.next(id: String) = rows(id).firstOrNull { it.has("pending") && !it.has("quarantine") }
internal fun LocalSourceStore.next(id: String): JSONObject? = sync.peekBatch(true,true).map { JSONObject(it.payloadJson) }
    .firstOrNull { it.optString("sourceId") == id }?.getJSONObject("item")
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
internal fun FileArchiveQueue.pendingCount() = sync.metrics.snapshot().sourcePending
internal fun CaptureStore.generatedSnapshot(): Map<String,ByteArray> =
    dedupeIds().associateWith { id ->
        val (body,image) = checkNotNull(archiveRecord(id))
        body.toString().toByteArray() + (image ?: byteArrayOf())
    }
