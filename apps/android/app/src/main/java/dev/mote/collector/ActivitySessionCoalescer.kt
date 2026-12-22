package dev.mote.collector

/**
 * One foreground episode, confined to the pipeline worker. Only intervals measured between
 * authorized observations count. A checkpoint retains its endpoint as the next baseline.
 * The sink must return after durable enqueue, before we forget the accumulated duration.
 */
internal class ActivitySessionCoalescer<T>(private val emit: (Session<T>) -> Unit) {
    data class Session<T>(
        val appId: String,
        val firstAt: String,
        val lastAt: String,
        val lastElapsedMs: Long,
        val durationMs: Long,
        val mode: AppCollectionMode,
        val lastObservation: T
    )

    private val clock = ForegroundObservationClock()
    private var pending: Session<T>? = null
    val hasDuration get() = (pending?.durationMs ?: 0) > 0

    fun observe(appId: String, at: String, elapsedMs: Long, intervalMs: Long, mode: AppCollectionMode, observation: T) {
        val previous = pending
        if (previous != null) {
            if (elapsedMs < previous.lastElapsedMs) return
            if (appId != previous.appId || mode != previous.mode) flush()
            else flushIfIdle(elapsedMs)
        }
        val delta = clock.interval(elapsedMs, appId, mode, intervalMs)
        val session = Session(appId, pending?.firstAt ?: at, at, elapsedMs,
            (pending?.durationMs ?: 0L) + delta, mode, observation)
        pending = session
        clock.accept(elapsedMs, appId, mode)
        if (session.durationMs >= CHECKPOINT_MS) {
            emit(session)
            pending = session.copy(firstAt = at, durationMs = 0L)
        }
    }

    fun foregroundChanged(appId: String?) {
        if (pending?.appId != appId) flush()
    }

    fun flushIfIdle(elapsedMs: Long) {
        val last = pending ?: return
        if (elapsedMs - last.lastElapsedMs > IDLE_MS) finish(MIN_DURATION_MS)
    }

    fun flush() = finish(1L)

    private fun finish(minimumMs: Long) {
        pending?.takeIf { it.durationMs >= minimumMs }?.let(emit)
        pending = null
        clock.reset()
    }

    companion object {
        const val IDLE_MS = 60_000L
        private const val CHECKPOINT_MS = 60_000L
        private const val MIN_DURATION_MS = 2_000L
    }
}
