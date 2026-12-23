package dev.mote.collector

import okhttp3.Response
import okio.Buffer
import okio.GzipSink
import okio.buffer
import org.json.JSONException
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.util.UUID
import java.util.concurrent.TimeUnit

data class BlobUploadResult(val sha256: String, val size: Long, val duplicate: Boolean)
data class SyncCursors(val perception: Long, val notifications: Long)
data class SyncAck(
    val id: String, val kind: String, val duplicate: Boolean,
    val sourceId: String? = null, val externalId: String? = null, val revision: String? = null,
)
data class SyncBatchResponse(
    val serverVersion: String,
    val acked: List<SyncAck>,
    val duplicates: List<SyncAck>,
    val missingBlobs: List<String>,
    val failed: List<SyncItemFailure>,
    val cursors: SyncCursors,
    val lanUrls: List<String>,
)

internal class SyncHttpFailure(val status: Int, val code: String) : IOException("Sync HTTP $status")

/** Blocking owner transport. SyncHttpClient owns routing, connection reuse and cancellation. */
class SyncBatchClient(private val deadlineNanos: Long? = null, private val diagnostics: Diagnostics? = null) {
    private var firstRequest = true

    private fun <T> request(
        server: String, token: String, method: String, path: String,
        bytes: ByteArray? = null, file: File? = null, contentType: String? = null, gzip: Boolean = false,
        read: (Response) -> T,
    ): T {
        val headers = buildMap {
            put("Authorization", "Bearer $token")
            if (gzip) put("Content-Encoding", "gzip")
        }
        var written = 0L
        val call = SyncHttpClient.newCall(method, "${server.trimEnd('/')}/api/sync/$path", headers, bytes,
            contentType, meterUpload = true, collectorSending = true, maxResponseBytes = RESPONSE_LIMIT,
            bodyFile = file, onUpload = { written += it })
        deadlineNanos?.let { call.timeout().deadlineNanoTime(it) }
        val start = System.nanoTime()
        try {
            return call.execute().use(read)
        } finally {
            val elapsed = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - start)
            runCatching { diagnostics?.syncRequest(firstRequest, written, elapsed) }
            firstRequest = false
        }
    }

    private fun Response.failure() = SyncHttpFailure(code, centralResponseFailureCode(failureBody()))

    fun putBlob(server: String, token: String, sha256: String, file: File, contentType: String = BINARY) =
        upload(server, token, sha256, contentType, file = file)

    fun putBlob(server: String, token: String, sha256: String, bytes: ByteArray, contentType: String = BINARY) =
        upload(server, token, sha256, contentType, bytes = bytes)

    private fun upload(
        server: String, token: String, sha256: String, contentType: String,
        file: File? = null, bytes: ByteArray? = null,
    ): BlobUploadResult {
        require(sha256.matches(syncBlobHash))
        val size = file?.length() ?: checkNotNull(bytes).size.toLong()
        return request(server, token, "PUT", "blobs/$sha256", bytes, file, contentType) { response ->
            if (response.code != 200 && response.code != 201) throw response.failure()
            response.decode { root ->
                val result = BlobUploadResult(root.text("sha256", 64), root.number("size"), root.flag("duplicate"))
                require(root.length() == 3 && result.sha256 == sha256 && result.size == size)
                result
            }
        }
    }

    internal fun endpoints(server: String, token: String): EndpointRouter.Endpoints =
        request(server, token, "GET", "endpoints") { response ->
            if (response.code != 200) throw response.failure()
            response.decode { EndpointRouter.Endpoints(it.text("serverVersion", 100), it.lanUrls()) }
        }

    fun postBatch(server: String, token: String, items: List<SyncQueueItem>, gzip: Boolean = true): SyncBatchResponse {
        require(items.size in 1..500)
        val body = Buffer()
        val sink = if (gzip) GzipSink(body).buffer() else body
        sink.use {
            items.forEachIndexed { index, item ->
                if (index > 0) it.writeByte(10)
                it.writeUtf8(item.payloadJson)
            }
        }
        return request(server, token, "POST", "batch", bytes = body.readByteArray(),
            contentType = "application/x-ndjson", gzip = gzip) { response ->
            if (response.code != 200) throw response.failure()
            response.decode { root ->
                val acked = root.entries("acked", ::ack)
                val duplicates = root.entries("duplicates", ::ack)
                require(duplicates == acked.filter { it.duplicate })
                val missing = root.entries("missingBlobs") { hash ->
                    (hash as? String)?.takeIf(syncBlobHash::matches) ?: invalid()
                }
                val failed = root.entries("failed") { value ->
                    val row = value as? JSONObject ?: invalid()
                    require(row.length() == 5)
                    val code = row.number("code")
                    require(code in 400..599)
                    SyncItemFailure(row.text("id", 1000), row.kind(), code.toInt(), row.text("error", 100), row.flag("retryable"))
                }
                val cursors = root.getJSONObject("cursors")
                require(cursors.length() == 2 && root.length() == 7)
                SyncBatchResponse(root.text("serverVersion", 100), acked, duplicates, missing, failed,
                    SyncCursors(cursors.number("perception"), cursors.number("notifications")), root.lanUrls())
            }
        }
    }

    private fun ack(value: Any): SyncAck {
        val row = value as? JSONObject ?: invalid()
        val kind = row.kind()
        val id = row.text("id", 36)
        require(UUID.fromString(id).toString().equals(id, ignoreCase = true))
        val duplicate = row.flag("duplicate")
        if (kind == "capture") {
            require(row.length() == 3)
            return SyncAck(id, kind, duplicate)
        }
        require(row.length() == 6)
        return SyncAck(id, kind, duplicate, row.text("sourceId", 128), row.text("externalId", 1000), row.text("revision", 200))
    }

    private inline fun <T> Response.decode(parse: (JSONObject) -> T): T {
        try {
            val input = body?.byteStream() ?: invalid()
            val bytes = SyncHttpClient.readAllBounded(input, RESPONSE_LIMIT)
            return parse(JSONObject(String(bytes, Charsets.UTF_8)))
        } catch (_: JSONException) {
            invalid()
        } catch (_: IllegalArgumentException) {
            invalid()
        }
    }

    private inline fun <T> JSONObject.entries(key: String, map: (Any) -> T): List<T> {
        val values = getJSONArray(key)
        require(values.length() <= 500)
        return List(values.length()) { map(values.get(it)) }
    }

    private fun JSONObject.lanUrls() = entries("lanUrls") { url ->
        (url as? String)?.takeIf { it.length <= 500 } ?: invalid()
    }.also { require(it.size <= 16) }

    private fun JSONObject.text(key: String, limit: Int) =
        (get(key) as? String)?.takeIf { it.length in 1..limit } ?: invalid()
    private fun JSONObject.kind() = text("kind", 11).also { require(it in syncKinds) }
    private fun JSONObject.flag(key: String) = get(key) as? Boolean ?: invalid()
    private fun JSONObject.number(key: String): Long {
        val n = get(key) as? Number ?: invalid()
        return n.toLong().also { require(it in 0..9_007_199_254_740_991L && n.toDouble() == it.toDouble()) }
    }

    private fun invalid(): Nothing = throw IOException("Invalid sync response")

    private companion object {
        const val BINARY = "application/octet-stream"
        const val RESPONSE_LIMIT = 16 * 1024 * 1024 // up to 500 extended receipts plus their duplicate subset
    }
}
