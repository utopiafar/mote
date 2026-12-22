package dev.mote.collector

/**
 * Pure deterministic event-driven + scroll-stop debounce scheduler for Accessibility capture.
 *
 * Timing contract:
 * - Page/activity switch settles for [settleDelayMs] (default 1.2s) before sampling.
 * - Active scrolling pauses capture and triggers [scrollDebounceMs] (default 1.5s) after scroll stops.
 * - Hard [minCooldownMs] (default 3.0s) floor separates consecutive samples.
 * - Configurable fallback interval guarantees periodic refresh when no UI events arrive.
 */
internal class AccessibilityCaptureScheduler(
    @Volatile private var settleDelayMs: Long = DEFAULT_SETTLE_DELAY_MS,
    @Volatile private var scrollDebounceMs: Long = DEFAULT_SCROLL_DEBOUNCE_MS,
    @Volatile private var minCooldownMs: Long = DEFAULT_MIN_COOLDOWN_MS
) {
    private var lastSampleAtMs: Long = Long.MIN_VALUE
    private var nextDueAtMs: Long = 0L
    private var scrollStopAtMs: Long? = null

    @Synchronized
    fun updateCadence(settleDelayMs: Long, scrollDebounceMs: Long, minCooldownMs: Long) {
        this.settleDelayMs = settleDelayMs.coerceIn(100L, 10_000L)
        this.scrollDebounceMs = scrollDebounceMs.coerceIn(100L, 10_000L)
        this.minCooldownMs = minCooldownMs.coerceIn(200L, 30_000L)
    }

    private fun cooldownFloor(): Long =
        if (lastSampleAtMs == Long.MIN_VALUE) 0L else lastSampleAtMs + minCooldownMs

    @Synchronized
    fun onReset(nowMs: Long) {
        scrollStopAtMs = null
        nextDueAtMs = maxOf(nowMs, cooldownFloor())
    }

    @Synchronized
    fun onPageChanged(nowMs: Long) {
        scrollStopAtMs = null
        nextDueAtMs = maxOf(nowMs + settleDelayMs, cooldownFloor())
    }

    @Synchronized
    fun onScroll(nowMs: Long) {
        val stopAt = nowMs + scrollDebounceMs
        scrollStopAtMs = stopAt
        nextDueAtMs = maxOf(stopAt, cooldownFloor())
    }

    @Synchronized
    fun isScrolling(nowMs: Long): Boolean {
        val stopAt = scrollStopAtMs ?: return false
        return nowMs < stopAt
    }

    @Synchronized
    fun canSampleNow(nowMs: Long): Boolean {
        if (isScrolling(nowMs)) return false
        return nowMs >= maxOf(nextDueAtMs, cooldownFloor())
    }

    @Synchronized
    fun onSampleStarted(nowMs: Long, fallbackIntervalMs: Long) {
        scrollStopAtMs = null
        lastSampleAtMs = nowMs
        nextDueAtMs = nowMs + fallbackIntervalMs.coerceAtLeast(minCooldownMs)
    }

    @Synchronized
    fun nextDelayMs(nowMs: Long, fallbackIntervalMs: Long): Long {
        val floor = cooldownFloor()
        val scrollDue = scrollStopAtMs ?: 0L
        val target = maxOf(nextDueAtMs, floor, scrollDue)
        val remaining = target - nowMs
        if (remaining <= 0L) return 0L
        return remaining.coerceAtMost(maxOf(fallbackIntervalMs, minCooldownMs, scrollDebounceMs, settleDelayMs))
    }

    companion object {
        const val DEFAULT_SETTLE_DELAY_MS = 1_200L
        const val DEFAULT_SCROLL_DEBOUNCE_MS = 1_500L
        const val DEFAULT_MIN_COOLDOWN_MS = 3_000L
    }
}
