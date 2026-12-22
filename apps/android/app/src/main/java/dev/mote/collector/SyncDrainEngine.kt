package dev.mote.collector

import org.json.JSONException
import org.json.JSONObject
import java.io.IOException
import java.io.InterruptedIOException
import java.util.concurrent.TimeUnit

/** Drained means no more eligible work on this network. Only AuthRequired warrants reconnecting. */
enum class DrainOutcome { Drained, RetryLater, AuthRequired, Cancelled }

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
        maxBatches: Int = 1000, maxDurationMs: Long = 5 * 60_000L,
    ): DrainOutcome {
        if (!queueStore.draining.compareAndSet(false, true)) return DrainOutcome.RetryLater
        val cancelled = { isCancelled() || Thread.currentThread().isInterrupted }
        return try {
            val deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(maxDurationMs)
            Run(server, token, policy, cancelled, deadline, maxBatches).drain()
        } catch (e: SyncHttpFailure) {
            if (credentialRejected(e.status, e.code)) DrainOutcome.AuthRequired else DrainOutcome.RetryLater
        } catch (_: IOException) {
            if (cancelled()) DrainOutcome.Cancelled else DrainOutcome.RetryLater
        } finally {
            queueStore.draining.set(false)
        }
    }

    private inner class Run(
        val server: String, val token: String, val policy: SyncNetworkPolicy,
        val cancelled: () -> Boolean, val deadline: Long, var batchesLeft: Int,
    ) {
        val client = SyncBatchClient(deadline)
        val knownBlobs = mutableSetOf<String>()
        var version: String? = null

        private fun checkActive() {
            if (cancelled() || System.nanoTime() - deadline >= 0) throw InterruptedIOException()
        }

        private fun <T> transfer(media: Boolean, action: () -> T): T = TransferRequestGuard.within({
            checkActive()
            if (!policy.allows(network(), media)) throw InterruptedIOException()
        }, action)

        private fun observe(router: EndpointRouter?, wifi: Long?, endpoints: EndpointRouter.Endpoints) {
            router?.learn(server, wifi, endpoints)
            // Failures in this run are stamped with the observed version. Avoid rescanning
            // unchanged quarantined rows between every pair of healthy batches.
            if (version != endpoints.serverVersion) {
                version = endpoints.serverVersion
                queueStore.replayQuarantinedOnServerUpgrade(endpoints.serverVersion)
            }
        }

        fun drain(): DrainOutcome {
            val unavailable = mutableSetOf<String>()
            var first = true
            while (true) {
                checkActive()
                val current = network()
                val text = policy.canUploadText(current)
                val items = queueStore.peekBatch(text, policy.canUploadMediaOrFile(current), excludedSources = unavailable, origin = server.trimEnd('/'))
                if (items.isEmpty()) {
                    // With only quarantined rows there is no batch reply to reveal an upgrade.
                    if (first && text && queueStore.metrics.snapshot().quarantinedCount > 0) {
                        first = false
                        val router = EndpointRouter.instance
                        val wifi = router?.currentWifi()
                        observe(router, wifi, transfer(false) { client.endpoints(server, token) })
                        continue
                    }
                    return if (unavailable.isEmpty()) DrainOutcome.Drained else DrainOutcome.RetryLater
                }
                first = false
                val blocked = unavailableSources(items)
                if (blocked.isNotEmpty()) {
                    if (!unavailable.addAll(blocked)) return DrainOutcome.RetryLater
                    continue
                }
                queueStore.sendingFiles = items.filter { it.kind == "file" }.mapTo(mutableSetOf()) { it.id }
                try { send(items) } finally { queueStore.sendingFiles = emptySet() }
            }
        }

        private fun ensureBlob(hash: String, force: Boolean) {
            if (!force && hash in knownBlobs) return
            transfer(true) {
                if (force || !client.headBlob(server, token, hash)) {
                    val file = blobStore.fileFor(hash)
                    if (!file.isFile) throw SyncHttpFailure(410, "local_blob_missing")
                    client.putBlob(server, token, hash, file)
                }
            }
            knownBlobs += hash
        }

        private fun prepare(items: List<SyncQueueItem>, repair: Boolean): List<SyncQueueItem> {
            val rejected = mutableMapOf<String, SyncHttpFailure>()
            for (hash in items.mapNotNull { it.blobSha256 }.distinct()) {
                try {
                    ensureBlob(hash, repair)
                } catch (e: SyncHttpFailure) {
                    if (e.status !in itemErrors) throw e
                    rejected[hash] = e
                }
            }
            if (rejected.isEmpty()) return items
            queueStore.recordBatchFailures(items.mapNotNull { item ->
                rejected[item.blobSha256]?.let { it.forItem(item) }
            }, version)
            return items.filter { it.blobSha256 !in rejected }
        }

        private fun send(batch: List<SyncQueueItem>, repair: Boolean = false) {
            checkActive()
            if (batchesLeft-- <= 0) throw InterruptedIOException()
            val items = prepare(batch, repair)
            if (items.isEmpty()) return
            val router = EndpointRouter.instance
            val wifi = router?.currentWifi()
            val response = try {
                transfer(items.any { it.hasMedia }) { client.postBatch(server, token, items) }
            } catch (e: SyncHttpFailure) {
                if (e.status !in itemErrors) throw e
                // Structural validation can reject a whole NDJSON request before any item settles.
                // Bisect to isolate the bad envelope without condemning its healthy siblings.
                if (items.size == 1) queueStore.recordBatchFailures(listOf(e.forItem(items.single())), version)
                else {
                    val half = items.size / 2
                    send(items.subList(0, half))
                    send(items.subList(half, items.size))
                }
                return
            }
            val settled = reconcile(items, response)
            observe(router, wifi, EndpointRouter.Endpoints(response.serverVersion, response.lanUrls))
            queueStore.acknowledgeBatch(settled.acked, origin = server.trimEnd('/'),
                receipts = settled.acked.zip(response.acked).filter { it.second.kind != "capture" }.associate { it.first to it.second.id })
            val (auth, failures) = settled.failed.partition { credentialRejected(it.code, it.error) }
            queueStore.recordBatchFailures(failures, response.serverVersion)
            onCursors(response.cursors)
            if (auth.isNotEmpty()) throw SyncHttpFailure(auth.first().code, auth.first().error)
            if (settled.missing.isEmpty()) return

            // Central pairs missingBlobs with non-retryable 409 missing_blob entries.
            // Bypass stale HEAD results and resend only those entries. Bound repeated GC races.
            if (!repair) send(settled.missing, repair = true)
            else {
                knownBlobs.removeAll(response.missingBlobs.toSet())
                queueStore.recordBatchFailures(settled.missing.map {
                    SyncItemFailure(it.id, it.kind, 409, "missing_blob", true)
                }, version)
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
            if (failure.error == "missing_blob" && item.blobSha256 in missingHashes) missing += item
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
