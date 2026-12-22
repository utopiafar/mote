package dev.mote.collector

import android.content.Context
import android.net.Uri
import android.os.CancellationSignal
import org.json.JSONObject
import java.io.File

fun Context.fileArchives(): FileArchiveQueue {

    LocalDataFormat.requireCurrent(this)
    return FileArchiveQueue(SyncQueueStore.get(this), SyncBlobStore(this), localSources())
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
    fun prepare(source: LocalSource, onSelected: ((JSONObject) -> Unit)? = null) = measured(EventStage.FILE_PREPARE) {
        val version = SafChanges.version(context, source)
        fun available(): Boolean {
            if (!SourceAccess.available(context, source)) throw SecurityException("Persisted document access was revoked")
            return SafChanges.version(context, source) == version
        }
        context.fileArchives().prepare(source, captureImmediately = !source.syncContinuously && !source.tree, onSelected = onSelected, lease = context.localSources().lease(source),
            cancelled = { cancel.isCanceled || SafChanges.version(context, source) != version },
            open = { check(available()); resolver.openInputStream(Uri.parse(it.getString("uri"))) ?: throw IllegalStateException(MoteI18n.text("文件无法打开")) },
            unchanged = { old -> available() && (metadata(Uri.parse(old.getString("uri")), source)?.let { context.fileArchives().signature(it) == context.fileArchives().signature(JSONObject(old.toString()).apply { remove("_relativePath") }) } ?: false) })
    }
}
