package dev.mote.collector

import android.content.Context
import java.io.IOException
import java.nio.file.FileVisitResult
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.SimpleFileVisitor
import java.nio.file.attribute.BasicFileAttributes

data class QueueLocation(val baseId: String, val path: String)

class QueueStorage(private val context: Context) {
    companion object {
        @Volatile internal var recovering = false
        @Volatile internal var maintaining = false
        @Volatile internal var recoveryFailure: String? = null

        /** Only retired, app-private paths. Never follow a user-selected location or a symlink. */
        fun cleanLegacy(context: Context) {
            val prefs = context.getSharedPreferences("sync-maintenance", Context.MODE_PRIVATE)
            if (prefs.getBoolean("wal", false)) return
            androidx.work.WorkManager.getInstance(context).cancelUniqueWork("mote-source-upload")
            removeRetiredData(context.noBackupFilesDir)
            prefs.edit().putBoolean("wal", true).apply()
        }

        internal fun removeRetiredData(directory: java.io.File) {
            val root = directory.canonicalFile
            val visitor = object : SimpleFileVisitor<Path>() {
                override fun visitFile(file: Path, attrs: BasicFileAttributes): FileVisitResult {
                    Files.deleteIfExists(file)
                    return FileVisitResult.CONTINUE
                }
                override fun postVisitDirectory(dir: Path, exc: IOException?): FileVisitResult {
                    if (exc != null) throw exc
                    Files.deleteIfExists(dir)
                    return FileVisitResult.CONTINUE
                }
            }
            for (name in listOf("queue", "upload-history", "bulk-dedupe/pending", "file-archives", "calibration-samples",
                "queue-location.json", "queue-migration.json", "received.sqlite", "received.sqlite-wal", "received.sqlite-shm")) {
                val path = root.resolve(name)
                if (path.canonicalFile == path && path.exists()) Files.walkFileTree(path.toPath(), visitor)
            }
        }
    }

    fun current() = QueueLocation("internal", context.getDatabasePath(SyncQueueStore.DATABASE).absolutePath)
}
