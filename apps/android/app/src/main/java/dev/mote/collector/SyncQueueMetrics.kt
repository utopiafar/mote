package dev.mote.collector

import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

/** Logical bytes awaiting upload, including the blob size for each referencing item. */
data class SyncQueueSnapshot(
    val pendingTextCount: Int = 0,
    val pendingMediaCount: Int = 0,
    val pendingBytes: Long = 0,
    val quarantinedCount: Int = 0,
    val ackedCount: Int = 0,
    val lastAckedAtMs: Long? = null,
    val oldestAt: Long? = null,
    val lastAckOrigin: String? = null,
    val active: QueueInventory = emptyInventory,
    val shelf: QueueInventory = emptyInventory,
) {
    val pendingCount get() = pendingTextCount + pendingMediaCount
    val sourcePending get() = pendingCount - active.pending
}
private val emptyInventory = QueueInventory(0,0,0,0,0,0,0,0)

/** The queue serializes writers. Readers only load the latest immutable, committed value. */
class SyncQueueMetrics internal constructor(initial: SyncQueueSnapshot) {
    private val current = MutableStateFlow(initial)
    val state: StateFlow<SyncQueueSnapshot> = current.asStateFlow()
    fun snapshot(): SyncQueueSnapshot = current.value

    internal fun publish(snapshot: SyncQueueSnapshot) {
        current.value = snapshot
    }

    internal class Delta {
        val totals = mutableMapOf<String, Long>()
        fun account(channel: String?, ack: Boolean, count: Long = 1, bytes: Long = 0) {
            val name = when (channel) {
                "screen" -> "SCREEN"
                "ui_page" -> "PAGE"
                "activity" -> "ACTIVITY"
                "note" -> "NOTE"
                "media" -> "MEDIA"
                "notification", "device_event" -> "SYSTEM_EVENT"
                "source" -> "SOURCE"
                else -> return
            }
            val key = name + if (ack) "_ACK" else "_QUEUED"
            totals[key] = (totals[key] ?: 0L) + count
            if (ack && channel != "source") totals["confirmedUploadBytes"] = (totals["confirmedUploadBytes"] ?: 0L) + bytes
        }

        var recount = false
        var inserted = 0
        private var records = 0
        private var images = 0
        private var files = 0
        private var stored = 0L
        private var held = 0
        var capturePending = 0
        val capturesChanged get() = records != 0 || capturePending != 0
        fun capture(item: SyncQueueItem, first: Boolean) {
            account(item.local?.channel, false)
            records++
            if (item.blobSha256 != null) images++
            if (first) files++
            stored += item.payloadBytes + if (first) item.blobSize else 0
            if (item.local?.hold == null) capturePending++
            if (item.local?.hold in setOf("review", "missing")) held++
        }

        var text = 0
        var media = 0
        var bytes = 0L
        var quarantined = 0
        var acked = 0
        var ackedAt: Long? = null

        fun resolveNote(size: Long, previous: Long) {
            stored += size - previous
            capturePending++
            pending(true, 1, size)
        }

        fun pending(hasMedia: Boolean, count: Int, size: Long) {
            if (hasMedia) media += count else text += count
            bytes += size
        }

        fun applyTo(old: SyncQueueSnapshot) = SyncQueueSnapshot(
            old.pendingTextCount + text, old.pendingMediaCount + media, old.pendingBytes + bytes,
            old.quarantinedCount + quarantined, old.ackedCount + acked,
            // Pruning removes a time prefix, so the maximum survives until the last ACK goes.
            if (old.ackedCount + acked == 0) null else maxOf(old.lastAckedAtMs ?: Long.MIN_VALUE, ackedAt ?: Long.MIN_VALUE),
            active = old.active.run { copy(records = this.records + this@Delta.records,
                images = this.images + this@Delta.images, imageFiles = imageFiles + files,
                pending = pending + capturePending, blocked = blocked + held, diskBytes = diskBytes + stored) },
            shelf = old.shelf,
        )
    }
}
