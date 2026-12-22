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
)

/** The queue serializes writers. Readers only load the latest immutable, committed value. */
class SyncQueueMetrics internal constructor(initial: SyncQueueSnapshot) {
    private val current = MutableStateFlow(initial)
    val state: StateFlow<SyncQueueSnapshot> = current.asStateFlow()
    fun snapshot(): SyncQueueSnapshot = current.value

    internal fun publish(delta: Delta) {
        current.value = delta.applyTo(snapshot())
    }

    internal class Delta {
        var text = 0
        var media = 0
        var bytes = 0L
        var quarantined = 0
        var acked = 0
        var ackedAt: Long? = null

        fun pending(hasMedia: Boolean, count: Int, size: Long) {
            if (hasMedia) media += count else text += count
            bytes += size
        }

        fun applyTo(old: SyncQueueSnapshot) = SyncQueueSnapshot(
            old.pendingTextCount + text, old.pendingMediaCount + media, old.pendingBytes + bytes,
            old.quarantinedCount + quarantined, old.ackedCount + acked,
            // Pruning removes a time prefix, so the maximum survives until the last ACK goes.
            if (old.ackedCount + acked == 0) null else maxOf(old.lastAckedAtMs ?: Long.MIN_VALUE, ackedAt ?: Long.MIN_VALUE),
        )
    }
}
