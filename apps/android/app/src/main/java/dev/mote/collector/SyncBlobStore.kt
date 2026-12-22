package dev.mote.collector

import android.content.Context
import okio.ByteString.Companion.toByteString
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.security.DigestInputStream
import java.security.MessageDigest

data class BlobMeta(val sha256: String, val size: Long)

internal val syncBlobHash = Regex("[0-9a-f]{64}")

/** Content-addressed originals in app-private storage. The caller owns input streams. */
class SyncBlobStore(private val root: File) {
    constructor(context: Context) : this(context.noBackupFilesDir.resolve("sync_blobs"))

    fun fileFor(sha256: String): File {
        require(syncBlobHash.matches(sha256))
        return root.resolve(sha256.take(2)).resolve(sha256)
    }

    fun exists(sha256: String): Boolean = fileFor(sha256).isFile
    fun delete(sha256: String): Boolean = fileFor(sha256).delete()
    fun put(bytes: ByteArray): BlobMeta = put(bytes.inputStream())

    fun put(stream: InputStream): BlobMeta = stage(stream) { meta, _, publish ->
        publish()
        meta
    }

    // Stage outside the queue's writer gate. The queue can then serialize the short
    // publish + enqueue step with last-reference GC, even when the hash already exists.
    internal fun <T> stage(stream: InputStream, commit: (BlobMeta, File, publish: () -> Unit) -> T): T {
        root.mkdirs()
        val temp = File.createTempFile("upload-", ".tmp", root)
        try {
            val digest = MessageDigest.getInstance("SHA-256")
            val size = temp.outputStream().use { out ->
                DigestInputStream(stream, digest).copyTo(out, 64 * 1024).also { out.fd.sync() }
            }
            val hash = digest.digest().toByteString().hex()
            val file = fileFor(hash)
            return commit(BlobMeta(hash, size), temp) {
                file.parentFile!!.mkdirs()
                if (!file.isFile && !temp.renameTo(file) && !file.isFile) {
                    throw IOException("Cannot publish sync blob")
                }
            }
        } finally {
            temp.delete()
        }
    }

    /** Explicit maintenance with a stable reference set. Normal pruning only visits affected hashes. */
    fun sweepUnreferenced(referencedHashes: Set<String>): Int {
        var removed = 0
        for (bucket in root.listFiles().orEmpty()) {
            if (!bucket.isDirectory || bucket.name.length != 2) continue
            for (file in bucket.listFiles().orEmpty()) {
                val hash = file.name
                if (hash.startsWith(bucket.name) && hash.matches(syncBlobHash) &&
                    hash !in referencedHashes && file.delete()) removed++
            }
        }
        return removed
    }
}
