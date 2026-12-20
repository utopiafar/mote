package dev.mote.collector

import android.content.Context
import android.net.Uri
import android.os.CancellationSignal
import org.json.JSONObject
import java.io.File
import java.net.HttpURLConnection
import java.net.URL

fun Context.fileArchives(): FileArchiveQueue {

    LocalDataFormat.requireCurrent(this)
    return FileArchiveQueue(File(noBackupFilesDir, "file-archives"), localContentCipher(), localSources())
}
fun LocalSource.binaryFiles() = SourceAdapters.default.forKind(kind).queueKind == SourceQueueKind.FILE_ARCHIVE

/** Persistent traversal checkpoints; every directory is eventually reached within bounded slices. */
class FileSources(private val context: Context, private val cancel: CancellationSignal = CancellationSignal()) {
    private val resolver = context.contentResolver
    fun metadata(uri: Uri, source: LocalSource): JSONObject? = AndroidSafProvider.readDocument(resolver, uri, cancel)?.takeUnless { it.directory }
        ?.let { it.item(source, context.fileArchives().externalId(source, it.uri)) }
    fun scan(source: LocalSource): Boolean = measured(EventStage.FILE_SCAN) {
        if (!source.syncContinuously && context.fileArchives().configure(source).optBoolean("importCaptured")) true else scanSlice(source)
    }
    private fun <T> measured(stage: EventStage, work: () -> T): T {
        val started = android.os.SystemClock.elapsedRealtime()
        SupportEvents.record(context, stage, EventCode.STARTED)
        try { return work().also { SupportEvents.record(context, stage, EventCode.OK, android.os.SystemClock.elapsedRealtime() - started) } }
        catch (error: Exception) { SupportEvents.failure(context, stage, error, android.os.SystemClock.elapsedRealtime() - started); throw error }
    }
    private fun scanSlice(source: LocalSource): Boolean {
        val queue = context.fileArchives(); val lease = context.localSources().lease(source) ?: throw SourceLeaseRevoked()
        val provider = AndroidSafProvider(context, source, lease, cancel)
        return SafFileScanner(queue, provider, lease).scan(source)
    }
    fun prepare(source: LocalSource, onSelected: ((JSONObject) -> Unit)? = null, anchor: ((String) -> String?)? = null) = measured(EventStage.FILE_PREPARE) {
        val version = SafChanges.version(context, source)
        fun available(): Boolean {
            if (!SourceAccess.available(context, source)) throw SecurityException("Persisted document access was revoked")
            return SafChanges.version(context, source) == version
        }
        context.fileArchives().prepare(source, captureImmediately = !source.syncContinuously && !source.tree, anchor = anchor, onSelected = onSelected, lease = context.localSources().lease(source),
            cancelled = { cancel.isCanceled || SafChanges.version(context, source) != version },
            open = { check(available()); resolver.openInputStream(Uri.parse(it.getString("uri"))) ?: throw IllegalStateException(MoteI18n.text("文件无法打开")) },
            unchanged = { old -> available() && (metadata(Uri.parse(old.getString("uri")), source)?.let { context.fileArchives().signature(it) == context.fileArchives().signature(JSONObject(old.toString()).apply { remove("_relativePath") }) } ?: false) })
    }
}

/** A current v2 file revision was rejected. Retrying the same immutable
 * manifest immediately cannot resolve a conflict, deletion, or protocol gap. */
internal class FileIngressRejection(val httpStatus: Int) : IllegalStateException("File ingress rejected: HTTP $httpStatus")

internal class FileTransportFailure(val httpStatus: Int, message: String) : IllegalStateException(message)

object FileUpload {
    // SourceWorkers can call sync repeatedly within one shared source slice.
    private val slices = java.util.WeakHashMap<UploadSlice, FileUploadSlice>()
    internal fun requestSlice(slice: UploadSlice): FileUploadSlice = synchronized(slices) {
        slices.getOrPut(slice) { FileUploadSlice() }
    }
    internal fun requireAccepted(status: Int) {
        if (status in setOf(409, 410, 426)) throw FileIngressRejection(status)
        if (status !in 200..299) throw FileTransportFailure(status, if (status == 404) MoteI18n.text("中央未支持文件同步，先升级") else MoteI18n.text("中央未确认文件（HTTP {0}）", status))
    }
    internal fun requireCurrentHead(head: JSONObject) {
        if (head.optBoolean("forgotten")) throw FileIngressRejection(410)
    }
    /** Bounded response decoding also works on Android 10–12 (no readNBytes API). */
    internal fun readResponse(input: java.io.InputStream): ByteArray {
        val limit = 1024 * 1024
        val output = java.io.ByteArrayOutputStream()
        val buffer = ByteArray(8192)
        while (true) {
            TransferRequestGuard.check()
            val count = input.read(buffer, 0, minOf(buffer.size, limit - output.size() + 1))
            TransferRequestGuard.check()
            if (count < 0) break
            check(output.size() + count <= limit) { MoteI18n.text("中央响应超过 1 MiB") }
            output.write(buffer, 0, count)
        }
        return output.toByteArray()
    }

    private fun request(context: Context, stage: EventStage, config: CollectorConfig, path: String, method: String, body: ByteArray? = null, binary: Boolean = false): Pair<Int, JSONObject> = UploadBudget.background {
        val started = android.os.SystemClock.elapsedRealtime()
        SupportEvents.record(context, stage, EventCode.STARTED)
        val connection = URL(config.server.trimEnd('/') + path).openConnection() as HttpURLConnection
        var status: Int? = null
        HttpJson.track(connection, collectorSending = true)
        try {
            SyncSchedule.requireConditions(context, config)
            TransferRequestGuard.check()
            connection.instanceFollowRedirects = false; connection.requestMethod = method; connection.connectTimeout = 15000; connection.readTimeout = 30000
            connection.setRequestProperty("Accept-Language", MoteI18n.language())
            connection.setRequestProperty("Authorization", "Bearer ${config.connectionToken()}")
            if (IngressV2Protocol.uploadWrite(method, config.server.trimEnd('/') + path)) connection.setRequestProperty(IngressV2Protocol.HEADER, IngressV2Protocol.VERSION)
            if (body != null) { connection.doOutput = true; connection.setRequestProperty("Content-Type", if (binary) "application/octet-stream" else "application/json"); connection.setFixedLengthStreamingMode(body.size); connection.outputStream.use { out -> var offset = 0; while (offset < body.size) { TransferRequestGuard.check(); val count = minOf(64 * 1024, body.size - offset); out.write(body, offset, count); offset += count; UploadMeter.add(count.toLong()) } } }
            TransferRequestGuard.check()
            status = connection.responseCode
            requireAccepted(status)
            val bytes = connection.inputStream.use { readResponse(it) }
            status to JSONObject(String(bytes, Charsets.UTF_8)).also { SupportEvents.record(context, stage, EventCode.OK, android.os.SystemClock.elapsedRealtime() - started, status) }
        } catch (error: Exception) { SupportEvents.record(context, stage, status?.takeIf { it !in 200..299 }?.let { EventJournal.httpFailure(it) } ?: EventJournal.failure(error, stage), android.os.SystemClock.elapsedRealtime() - started, status, errorName = EventJournal.errorName(error)); throw error } finally { HttpJson.untrack(connection); connection.disconnect() }
    }
    /** Originals yield between acknowledged parts; a yield never spends a failure attempt. */
    fun sync(context: Context, source: LocalSource, config: CollectorConfig, stillSelected: () -> Boolean): Boolean = sync(context, source, config, UploadSlice(), stillSelected)
    internal fun sync(context: Context, source: LocalSource, config: CollectorConfig, slice: UploadSlice, stillSelected: () -> Boolean,
                      history: ItemUploadSession = dev.mote.collector.plugins.DurableTransportPlugin.get(context).uploadSession(config, lane = "source")): Boolean = try { syncSlice(context, source, config, slice, stillSelected, history) } catch (_: SliceYield) { false }
    private class SliceYield : RuntimeException()
    private fun syncSlice(context: Context, source: LocalSource, config: CollectorConfig, slice: UploadSlice, stillSelected: () -> Boolean, history: ItemUploadSession): Boolean {
        require(source.retention != "snapshot" || source.centralProcessingConsent) { MoteI18n.text("编辑来源并确认完整文件上传到中央处理，处理后不保留中央原件。") }
        val queue = context.fileArchives()
        val connectionLease = ConnectionLease(context, config)
        val sourceLease = queue.sourceLease(source)
        val owner = Any(); val transferKey = queue.transferKey(source.id)
        val fileSlice = requestSlice(slice)
        var observedRow: JSONObject? = null
        var selectedRow: JSONObject? = null
        var phase = FileSyncPhase.PREPARING
        fun current() {
            connectionLease.requireCurrent(); check(stillSelected())
            selectedRow?.let { queue.assertCurrent(source, it, sourceLease) }
        }
        fun observe(row: JSONObject, nextPhase: FileSyncPhase) {
            observedRow = row; phase = nextPhase
            FileSyncTransfers.set(transferKey, owner, FileSyncTransfer(SourceRules.hash(row.getJSONObject("candidate").getString("externalId")), nextPhase))
            LocalStateChanges.changed(records = true, storage = false)
        }
        try {
            fun send(stage: EventStage, path: String, method: String, body: ByteArray? = null, binary: Boolean = false): JSONObject = UploadBudget.background {
                SyncSchedule.requireConditions(context, config)
                if (!fileSlice.admit(body?.size ?: 0) || !slice.admit(body?.size ?: 0)) throw SliceYield()
                current()
                observedRow?.let { queue.clearFailure(source.id, it) }
                val manifest = selectedRow?.optJSONObject("pending")?.optJSONObject("manifest")
                if (manifest == null || method == "GET") return@background TransferRequestGuard.within(::current) { request(context, stage, config, path, method, body, binary).second }
                val identity = history.identity("file", source.id, manifest.getJSONObject("item"), manifest)
                val phase = if (binary) "part" else if (path.endsWith("/commit")) "commit" else "manifest"
                history.send(identity, phase, (body?.size ?: 0).toLong(), { _, ack ->
                    if (binary) FileUploadConfirmation.part(checkNotNull(ack), path.substringAfterLast('/').toInt(), checkNotNull(body))
                    val final = ack?.optJSONObject("ack") ?: ack?.takeIf { it.has("receipt") }
                    if (final != null) { FileUploadConfirmation.canonicalId(source.id, manifest, final); "received" } else "transferred"
                }) { TransferRequestGuard.within(::current) { request(context, stage, config, path, method, body, binary) } }.second!!
            }
            queue.configure(source); val row = queue.next(source.id) ?: run {
                val anchor: (String) -> String? = { external ->
                    check(stillSelected())
                    val q = "sourceId=" + java.net.URLEncoder.encode(source.id, "UTF-8") + "&externalId=" + java.net.URLEncoder.encode(external, "UTF-8")
                    val head = send(EventStage.FILE_UPLOAD, "/api/file-sync/v1/head?$q", "GET")
                    requireCurrentHead(head)
                    check(stillSelected())
                    head.optString("revision").takeIf { head.has("revision") && !head.isNull("revision") && it.isNotEmpty() }
                }
                if (source.kind == MediaAlbumSources.KIND) MediaAlbumSources(context).prepare(source, onSelected = { observe(it, FileSyncPhase.PREPARING) }, anchor = anchor)
                else FileSources(context).prepare(source, onSelected = { observe(it, FileSyncPhase.PREPARING) }, anchor = anchor)
            } ?: return queue.pendingCount(source.id) == 0
            selectedRow = row
            observe(row, FileSyncPhase.UPLOADING)
            fun checkSelection() { current() }
            checkSelection()
            val pending = row.getJSONObject("pending"); val manifest = pending.getJSONObject("manifest"); val item = manifest.getJSONObject("item")
            if (!manifest.has("sha256")) {
                val ack = send(EventStage.FILE_UPLOAD, "/api/file-sync/v1/revisions", "PUT", manifest.toString().toByteArray(Charsets.UTF_8)); checkSelection(); history.received(history.identity("file", source.id, item, manifest), FileUploadConfirmation.canonicalId(source.id, manifest, ack)); return queue.pendingCount(source.id) == 0
            }
            val recoveryCaptureId = row.getJSONObject("pending").optString("recoveryCaptureId")
            val begun = send(EventStage.FILE_UPLOAD, if (recoveryCaptureId.isNotBlank()) "/api/file-sync/v1/recovery/$recoveryCaptureId/uploads" else "/api/file-sync/v1/uploads", "POST", (if (recoveryCaptureId.isNotBlank()) "{}" else manifest.toString()).toByteArray(Charsets.UTF_8))

            begun.optJSONObject("ack")?.let { ack -> checkSelection(); history.received(history.identity("file", source.id, item, manifest), FileUploadConfirmation.canonicalId(source.id, manifest, ack)); return queue.pendingCount(source.id) == 0 }
            val uploadId = begun.getString("uploadId"); check(uploadId.matches(Regex("[a-fA-F0-9-]{36}"))); check(begun.getInt("partBytes") == FileArchiveQueue.PART_BYTES)
            val size = FileTransfer.number(manifest, "sizeBytes"); val total = FileTransfer.count(size)
            // A tighter slice must not replay ever more receipt pages from part zero.
            // Only locally verified parts of this exact immutable server upload are skipped.
            val progress = context.getSharedPreferences("file-upload-progress", Context.MODE_PRIVATE)
            val progressKey = SourceRules.hash(config.server.trimEnd('/') + "\u0000" + source.id)
            val cursor = FileUploadCursor(uploadId, total, progress.getString("$progressKey.upload", null), progress.getLong("$progressKey.next", 0))
            var part = cursor.next
            val statusPage = if (part == 0L) begun else send(EventStage.FILE_UPLOAD, "/api/file-sync/v1/uploads/$uploadId?afterPart=${part - 1}", "GET")
            val received = FilePartReceipts(statusPage, size, "uploadId", uploadId) { after -> checkSelection(); send(EventStage.FILE_UPLOAD, "/api/file-sync/v1/uploads/$uploadId?afterPart=$after", "GET") }
            while (part < total) {
                val prior = received.receipt(part)
                if (prior == null && slice.exhausted) return false
                checkSelection(); val bytes = queue.part(source.id, FileTransfer.index(part))
                val ack = prior ?: send(EventStage.FILE_PART, "/api/file-sync/v1/uploads/$uploadId/parts/$part", "PUT", bytes, true)
                FileUploadConfirmation.part(ack, FileTransfer.index(part), bytes); checkSelection()
                cursor.confirmed(part)
                check(progress.edit().putString("$progressKey.upload", uploadId).putLong("$progressKey.next", cursor.next).commit()) { "Cannot persist verified file part cursor" }
                part = cursor.next
            }
            received.finish()
            checkSelection(); val ack = send(EventStage.FILE_COMMIT, "/api/file-sync/v1/uploads/$uploadId/commit", "POST", "{}".toByteArray()); checkSelection(); history.received(history.identity("file", source.id, item, manifest), FileUploadConfirmation.canonicalId(source.id, manifest, ack))
            progress.edit().remove("$progressKey.upload").remove("$progressKey.next").apply()
            return queue.pendingCount(source.id) == 0
        } catch (error: Exception) {
            if (error !is SliceYield && error !is SyncConditionsUnavailable && stillSelected()) observedRow?.let {
                if (error is FileIngressRejection && error.httpStatus == 410) {
                    queue.markForgotten(source, it)
                } else {
                    queue.recordFailure(source, it, if (phase == FileSyncPhase.PREPARING) "prepare" else "upload",
                        when (error) { is FileTransportFailure -> error.httpStatus; is FileIngressRejection -> error.httpStatus; else -> null }, error is FileIngressRejection)
                }
            }
            throw error
        } finally {
            FileSyncTransfers.clear(transferKey, owner)
            LocalStateChanges.changed(records = true, storage = false)
        }
    }
}
/** A cursor is only written after hash/length receipt validation and current-source checks.
 * A recreated/expired server upload has a different ID and always starts at zero.
 */
internal class FileUploadCursor(uploadId: String, private val total: Long, savedUploadId: String?, savedNext: Long) {
    var next: Long = if (uploadId == savedUploadId && savedNext in 0..total) savedNext else 0
        private set
    fun confirmed(part: Long) { check(part == next && part < total); next++ }
}

/** Hard per-source-slice byte/count ceiling with a cooperative time ceiling. The v1
 * handshake still requires 4 MiB parts; neither this nor global admission splits them.
 * A started request can exceed 5 s: connect/read timeouts are unchanged and there
 * is no hard wall-clock or socket-write deadline.
 */
internal class FileUploadSlice(private val now: () -> Long = { System.nanoTime() / 1_000_000 }) {
    companion object {
        const val MAX_REQUESTS = 8
        const val MAX_BYTES = 4L * 1024 * 1024 + 64 * 1024
        const val MAX_MILLIS = 5_000L
    }
    private val started = now()
    private var bytes = 0L
    private var requests = 0
    fun admit(size: Int): Boolean {
        require(size >= 0)
        if (requests >= MAX_REQUESTS || bytes + size > MAX_BYTES || requests > 0 && now() - started >= MAX_MILLIS) return false
        bytes += size; requests++
        return true
    }
}
private object MessageDigestCompat { fun hash(bytes: ByteArray) = java.security.MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) } }
