package dev.mote.collector

import java.util.concurrent.TimeUnit
import java.util.concurrent.locks.ReentrantLock

object UploadBudget {
    const val QUIET_MILLIS = 200L
    private val admission = UploadRequestBudget(QUIET_MILLIS)
    fun <T> background(request: () -> T): T = admission.background(request)
    fun <T> foreground(request: () -> T): T = admission.foreground(request)
    fun foregroundHint() = admission.foregroundHint()
}

internal class UploadRequestBudget(
    private val quietMillis: Long,
    private val now: () -> Long = { System.nanoTime() / 1_000_000 },
) {
    private val lock = ReentrantLock(true)
    private val changed = lock.newCondition()
    private val lane = ThreadLocal<Boolean>()
    private var backgroundActive = false
    private var foregroundActive = 0
    private var foregroundWaiting = 0
    private var quietUntil = 0L

    fun foregroundHint() = lock.withLock { quietUntil = maxOf(quietUntil, now() + quietMillis); changed.signalAll() }
    fun <T> background(request: () -> T): T = run(false, request)
    fun <T> foreground(request: () -> T): T = run(true, request)

    private fun checkCurrent() {
        if (Thread.currentThread().isInterrupted) throw InterruptedException("Upload request interrupted")
        TransferRequestGuard.check()
    }
    private fun <T> run(foreground: Boolean, request: () -> T): T {
        checkCurrent()
        if (lane.get() != null) {
            if (foreground) foregroundHint()
            return request()
        }
        var waiting = false
        var admitted = false
        try {
            if (foreground) lock.withLock { foregroundWaiting++; waiting = true; changed.signalAll() }
            while (!admitted) {
                // Guards may acquire connection/source locks: never run them under our lock.
                checkCurrent()
                lock.lockInterruptibly()
                try {
                    if (!backgroundActive && (foreground || foregroundWaiting == 0 && foregroundActive == 0 && now() >= quietUntil)) {
                        if (foreground) { foregroundWaiting--; waiting = false; foregroundActive++ }
                        else backgroundActive = true
                        admitted = true
                    } else changed.await(50, TimeUnit.MILLISECONDS)
                } finally { lock.unlock() }
            }
            lane.set(foreground)
            checkCurrent() // Recheck cancellation/lease after waiting, before actual I/O.
            return request()
        } finally {
            lane.remove()
            lock.withLock {
                if (waiting) foregroundWaiting--
                if (admitted) {
                    if (foreground) foregroundActive-- else backgroundActive = false
                    quietUntil = maxOf(quietUntil, now() + quietMillis)
                }
                changed.signalAll()
            }
        }
    }
    private inline fun <T> ReentrantLock.withLock(action: () -> T): T {
        lock(); try { return action() } finally { unlock() }
    }
}
