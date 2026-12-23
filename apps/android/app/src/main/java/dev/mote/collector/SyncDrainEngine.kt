package dev.mote.collector

import okio.ByteString.Companion.toByteString
import org.json.JSONException
import org.json.JSONObject
import java.io.IOException
import java.io.InterruptedIOException
import java.util.Base64
import java.util.concurrent.TimeUnit

/** Drained means no more eligible work on this network. Only AuthRequired warrants reconnecting. */
enum class DrainOutcome { Drained, MorePending, Coalesced, RetryLater, AuthRequired, Cancelled }

internal const val INLINE_CAPTURE_MAX_BYTES = 256 * 1024
private const val INLINE_FILE_MAX_BYTES = 256 * 1024
private const val MAX_BATCH_BYTES = 2 * 1024 * 1024
private const val MAX_BATCH_ITEMS = 50
private const val MAX_BLOB_REPAIRS = 2

/** One blocking run on a worker/IO thread. No queue transaction spans a network operation. */
class SyncDrainEngine(
    private val queueStore: SyncQueueStore,
    private val blobStore: SyncBlobStore,
    private val network: () -> SyncNetwork,
    private val onCursors: (SyncCursors) -> Unit = {},
) {
    // A permission lost by one scanner must not block captures or unrelated sources.
    internal var unavailableSources: (List<SyncQueueItem>) -> Set<String> = { emptySet() }

    fun drain(
        server: String, token: String,
        policy: SyncNetworkPolicy = SyncNetworkPolicy.TEXT_ANY_MEDIA_WIFI,
        isCancelled: () -> Boolean = { false },
        maxBatches: Int = 1000, maxDurationMs: Long = 5 * 60_000L, maxItems: Int = MAX_BATCH_ITEMS,
    ): DrainOutcome {
        if (!queueStore.beginDrain()) return DrainOutcome.Coalesced
        val rescan: Boolean
        val outcome = try {
            val deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(maxDurationMs)
            Run(server, token, policy, { isCancelled() || Thread.currentThread().isInterrupted },
                deadline, maxBatches, maxItems.coerceIn(1, MAX_BATCH_ITEMS)).drain()
        } finally {
            rescan = queueStore.endDrain()
        }
        // A producer can arrive between the last empty SELECT and releasing ownership.
        return if (rescan && outcome == DrainOutcome.Drained) DrainOutcome.MorePending else outcome
    }

    /** Inline only in the wire copy. The retained library and the WAL keep their original hash. */
    private fun inline(item: SyncQueueItem): SyncQueueItem {
        val hash = item.blobSha256 ?: return item
        val limit = when (item.kind) {
            "capture" -> INLINE_CAPTURE_MAX_BYTES
            "file" -> INLINE_FILE_MAX_BYTES
            else -> return item
        }
        val file = blobStore.fileFor(hash)
        val size = file.length()
        if (size !in 1L..limit.toLong()) return item
        val bytes = try { file.readBytes() } catch (_: IOException) { return item }
        // A corrupt or missing local copy may still be present at Central. Ask by hash.
        if (bytes.size.toLong() != size || bytes.toByteString().sha256().hex() != hash) return item
        val payload = try { JSONObject(item.payloadJson) } catch (_: JSONException) { return item }
        payload.remove("blobSha256")
        payload.put(if (item.kind == "capture") "imageBase64" else "inlineBase64", Base64.getEncoder().encodeToString(bytes))
        return item.copy(payloadJson = payload.toString(), blobSha256 = null, blobSize = 0)
    }

    private inner class Run(
        val server: String, val token: String, val policy: SyncNetworkPolicy,
        val cancelled: () -> Boolean, val deadline: Long, var batchesLeft: Int, val maxItems: Int,
    ) {
        private val client = SyncBatchClient(deadline, queueStore.diagnostics)
        private val origin = server.trimEnd('/')
        private val unavailable = mutableSetOf<String>()
        private var version: String? = null
        private var ackedCount = 0
        private var deferMedia = false
        private val expired get() = System.nanoTime() - deadline >= 0

        private fun checkActive() {
            if (cancelled() || expired) throw InterruptedIOException()
        }

        private fun <T> transfer(media: Boolean, action: () -> T): T = TransferRequestGuard.within({
            checkActive()
            if (!policy.allows(network(), media)) throw InterruptedIOException()
        }, action)

        private fun observe(router: EndpointRouter?, wifi: Long?, endpoints: EndpointRouter.Endpoints) {
            router?.learn(server, wifi, endpoints)
            if (version != endpoints.serverVersion) {
                version = endpoints.serverVersion
                queueStore.replayQuarantinedOnServerUpgrade(endpoints.serverVersion)
            }
        }

        private fun peek(text: Boolean, media: Boolean, limit: Int = maxItems) =
            queueStore.peekBatch(text, media, limit, MAX_BATCH_BYTES, excludedSources = unavailable, origin = origin)

        private fun batch(text: Boolean, media: Boolean): List<SyncQueueItem> {
            val pending = queueStore.metrics.snapshot()
            // The text index can fill an entire POST without reading a backlog of image files.
            if (text && media && pending.pendingMediaCount > 0 && pending.pendingTextCount >= maxItems) {
                val ready = peek(true, false)
                if (ready.isNotEmpty()) return ready
            }
            val items = mutableListOf<SyncQueueItem>()
            val hashes = mutableSetOf<String>()
            var size = 0
            for (row in peek(text, media)) {
                checkActive()
                val item = inline(row)
                size += item.payloadBytes + if (items.isEmpty()) 0 else 1
                // Retain support for a single pre-existing, valid inline envelope larger than the target.
                if (items.isNotEmpty() && size > MAX_BATCH_BYTES) break
                // Even if every reference misses, a repair phase has at most two sequential PUTs.
                if (item.blobSha256 != null && hashes.add(item.blobSha256) && hashes.size > MAX_BLOB_REPAIRS) break
                items += item
            }
            // A long prefix of images or slow originals must not hide the ready text lane.
            if (text && media && (hashes.isNotEmpty() || items.all { it.hasMedia }) &&
                pending.pendingTextCount > items.count { !it.hasMedia }) {
                val ready = peek(true, false)
                if (ready.isNotEmpty()) return ready
            }
            return items
        }

        fun drain(): DrainOutcome = try {
            loop()
        } catch (e: SyncHttpFailure) {
            if (credentialRejected(e.status, e.code)) DrainOutcome.AuthRequired else DrainOutcome.RetryLater
        } catch (_: IOException) {
            when {
                cancelled() -> DrainOutcome.Cancelled
                expired || batchesLeft <= 0 -> budgetOutcome()
                else -> DrainOutcome.RetryLater
            }
        }

        private fun budgetOutcome(): DrainOutcome {
            val current = network()
            if (peek(policy.canUploadText(current), !deferMedia && policy.canUploadMediaOrFile(current), 1).isNotEmpty())
                return if (ackedCount > 0) DrainOutcome.MorePending else DrainOutcome.RetryLater
            return completion()
        }

        private fun completion() = if (deferMedia || unavailable.isNotEmpty()) DrainOutcome.RetryLater else DrainOutcome.Drained

        private fun loop(): DrainOutcome {
            var first = true
            while (true) {
                checkActive()
                if (batchesLeft <= 0) return budgetOutcome()
                val current = network()
                val text = policy.canUploadText(current)
                val items = batch(text, !deferMedia && policy.canUploadMediaOrFile(current))
                if (items.isEmpty()) {
                    // With only quarantined rows there is no batch reply to reveal an upgrade.
                    if (first && text && queueStore.metrics.snapshot().quarantinedCount > 0) {
                        first = false
                        val router = EndpointRouter.instance
                        val wifi = router?.currentWifi()
                        observe(router, wifi, transfer(false) { client.endpoints(server, token) })
                        continue
                    }
                    if (queueStore.pendingRescan.getAndSet(false)) continue
                    return completion()
                }
                first = false
                val blocked = unavailableSources(items)
                if (blocked.isNotEmpty()) {
                    if (!unavailable.addAll(blocked)) return DrainOutcome.RetryLater
                    continue
                }
                queueStore.sendingFiles = items.filter { it.kind == "file" }.mapTo(mutableSetOf()) { it.id }
                try {
                    send(items)
                } catch (e: InterruptedIOException) {
                    // A change to a text-only network can interrupt a mixed request mid-stream.
                    checkActive()
                    if (items.none { it.hasMedia } || policy.canUploadMediaOrFile(network())) throw e
                } finally {
                    queueStore.sendingFiles = emptySet()
                }
            }
        }

        private fun repair(missing: List<SyncQueueItem>) {
            if (batchesLeft <= 0) throw InterruptedIOException()
            val uploaded = mutableSetOf<String>()
            for ((hash, rows) in missing.groupBy { checkNotNull(it.blobSha256) }) {
                checkActive()
                if (!policy.canUploadMediaOrFile(network())) break
                try {
                    val file = blobStore.fileFor(hash)
                    if (!file.isFile) throw SyncHttpFailure(410, "local_blob_missing")
                    transfer(true) { client.putBlob(server, token, hash, file) }
                    uploaded += hash
                } catch (e: IOException) {
                    checkActive()
                    if (e is SyncHttpFailure && credentialRejected(e.status, e.code)) throw e
                    if (!policy.canUploadMediaOrFile(network())) break
                    if (e is SyncHttpFailure && e.status in itemErrors) {
                        queueStore.recordBatchFailures(rows.map { e.forItem(it) }, version)
                    } else {
                        // Keep transport failures pending. Do not keep selecting a stalled blob ahead of text.
                        deferMedia = true
                    }
                }
            }
            val retry = missing.filter { it.blobSha256 in uploaded }
            if (retry.isNotEmpty() && policy.canUploadMediaOrFile(network())) send(retry, repaired = true)
        }

        private fun send(items: List<SyncQueueItem>, repaired: Boolean = false) {
            checkActive()
            if (batchesLeft-- <= 0) throw InterruptedIOException()
            val router = EndpointRouter.instance
            val wifi = router?.currentWifi()
            val response = try {
                transfer(items.any { it.hasMedia }) { client.postBatch(server, token, items) }
            } catch (e: SyncHttpFailure) {
                if (e.status !in itemErrors) throw e
                // Structural rejection happens before any item settles. Isolate the bad envelope.
                if (items.size == 1) queueStore.recordBatchFailures(listOf(e.forItem(items.single())), version)
                else {
                    val half = items.size / 2
                    send(items.subList(0, half), repaired)
                    send(items.subList(half, items.size), repaired)
                }
                return
            }
            val settled = reconcile(items, response)
            // Duplicates are a validated subset of acked. Checkpoint once, before any other I/O.
            val (auth, failures) = settled.failed.partition { credentialRejected(it.code, it.error) }
            val receipts = settled.acked.zip(response.acked).filter { it.second.kind != "capture" }
                .associate { it.first to it.second.id }
            val wireBytes = items.filter { it.kind == "capture" && it.hasMedia && it.blobSha256 == null }
                .associate { it.id to it.payloadBytes }
            ackedCount += queueStore.settleBatch(settled.acked, origin, receipts, failures, response.serverVersion, wireBytes)
            observe(router, wifi, EndpointRouter.Endpoints(response.serverVersion, response.lanUrls))
            onCursors(response.cursors)
            if (auth.isNotEmpty()) throw SyncHttpFailure(auth.first().code, auth.first().error)
            if (settled.missing.isEmpty()) return
            if (!repaired) repair(settled.missing)
            else {
                // One repair per batch. Persist repeated GC races across runs, never spin on one hash.
                val isolated = queueStore.recordBatchFailures(settled.missing.map {
                    SyncItemFailure(it.id, it.kind, 409, "missing_blob", true)
                }, version)
                if (isolated < settled.missing.size) deferMedia = true
            }
        }
    }

    private data class Identity(val kind: String, val externalId: String, val sourceId: String?, val revision: String?)
    private data class Settlement(
        val acked: List<String>, val failed: List<SyncItemFailure>, val missing: List<SyncQueueItem>,
    )

    private fun identity(item: SyncQueueItem): Identity {
        val json = JSONObject(item.payloadJson)
        val kind = json.getString("kind")
        if (kind != item.kind) throw IOException("Invalid queued kind")
        if (kind == "capture") return Identity(kind, json.getString("id"), null, null)
        val body = if (kind == "file") json else json.getJSONObject("item")
        val externalId = body.getString(if (kind == "file") "id" else "externalId")
        return Identity(kind, externalId, json.getString("sourceId"), body.getString("revision"))
    }

    // ACK ids for files and source items are server UUIDs. Failures have only kind and
    // external id, in submission order. Remove exact successes first, then match failures
    // in order so two sources/revisions sharing an external id cannot ACK each other.
    private fun reconcile(items: List<SyncQueueItem>, response: SyncBatchResponse): Settlement {
        val identities = try { items.map(::identity) } catch (_: JSONException) {
            throw IOException("Invalid queued sync identity")
        }
        val pending = mutableMapOf<Identity, String>()
        identities.forEachIndexed { i, key -> pending.putIfAbsent(key, items[i].id) }
        val acked = response.acked.map { ack ->
            val key = Identity(ack.kind, ack.externalId ?: ack.id, ack.sourceId, ack.revision)
            pending.remove(key) ?: throw IOException("Unexpected sync ACK")
        }.toSet()
        val missingHashes = response.missingBlobs.toSet()
        val missing = mutableListOf<SyncQueueItem>()
        val failed = mutableListOf<SyncItemFailure>()
        val failures = response.failed.iterator()
        items.forEachIndexed { i, item ->
            if (item.id in acked) return@forEachIndexed
            if (!failures.hasNext()) throw IOException("Incomplete sync settlement")
            val failure = failures.next()
            if (failure.kind != item.kind || failure.id != identities[i].externalId) throw IOException("Unexpected sync failure")
            if (failure.code == 409 && failure.error == "missing_blob" && item.blobSha256 in missingHashes) missing += item
            else failed += failure.copy(id = item.id)
        }
        if (failures.hasNext() || missing.mapNotNull { it.blobSha256 }.toSet() != missingHashes) {
            throw IOException("Inconsistent sync settlement")
        }
        return Settlement(acked.toList(), failed, missing)
    }

    private fun SyncHttpFailure.forItem(item: SyncQueueItem) =
        SyncItemFailure(item.id, item.kind, status, code.ifEmpty { "http_$status" }, false)

    private companion object {
        val itemErrors = setOf(400, 409, 410, 413, 422)
    }
}
