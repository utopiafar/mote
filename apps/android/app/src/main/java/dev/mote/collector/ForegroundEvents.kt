package dev.mote.collector

import android.os.Handler
import android.os.Looper
import okio.BufferedSource
import org.json.JSONObject
import java.util.concurrent.Executors

/** The stream carries hints only. Reads still go through the current CentralClient. */
internal data class ProjectionUpdate(
    val online: Boolean,
    val domains: Set<String> = emptySet(),
    val reconnect: Boolean = false,
) {
    fun affects(vararg names: String) = reconnect || names.any(domains::contains)
}

/** Each HTTP connection must establish a fresh baseline. Bound individual
 * lines and events so a broken proxy cannot grow the reader indefinitely. */
internal fun readProjectionStream(source: BufferedSource, receive: (Set<String>) -> Unit) {
    val revisions = mutableMapOf<String, Long>()
    var ready = false
    var type = ""
    val data = StringBuilder()
    while (!source.exhausted()) {
        val line = source.readUtf8LineStrict(64 * 1024L)
        when {
            line.startsWith("event:") -> type = line.substringAfter(':').trim()
            line.startsWith("data:") -> {
                data.appendLine(line.substringAfter(':'))
                require(data.length <= 64 * 1024)
            }
            line.isEmpty() -> {
                if (type == "ready" || type == "revision") {
                    val next = JSONObject(data.toString()).getJSONObject("revisions")
                    val changed = next.keys().asSequence().filter { key ->
                        val value = next.getLong(key)
                        revisions.put(key, value) != value
                    }.toSet()
                    if (type == "ready") {
                        check(!ready)
                        ready = true
                        receive(emptySet())
                    } else {
                        check(ready)
                        if (changed.isNotEmpty()) receive(changed)
                    }
                }
                type = ""
                data.clear()
            }
        }
    }
}

/** Main-thread subscriptions share one authenticated foreground connection per
 * session. Cancel only its own blocking OkHttp call when the last view leaves. */
internal class ForegroundEvents(private val receive: (ProjectionUpdate) -> Unit) {
    private var stream: Stream? = null
    val online get() = stream?.online == true

    fun observe(selection: CentralAccess.Selection?) {
        if (selection?.client == null) return close()
        val key = selection.server to selection.generation
        if (stream?.key == key) return
        close()
        val shared = streams.getOrPut(key) { Stream(key, selection.client) }
        stream = shared
        shared.listeners.add(this)
        if (shared.listeners.size == 1) shared.connect()
    }

    fun close() {
        val current = stream ?: return
        stream = null
        current.listeners.remove(this)
        if (current.listeners.isEmpty()) {
            streams.remove(current.key)
            current.close()
        }
    }

    private class Stream(val key: Pair<String, Long>, private val client: CentralClient) {
        val listeners = mutableSetOf<ForegroundEvents>()
        private val main = Handler(Looper.getMainLooper())
        private val executor = Executors.newSingleThreadExecutor()
        private val scope = SyncHttpClient.CallScope()
        private var failures = 0
        private val retry = Runnable { connect() }
        var online = false
            private set

        fun connect() {
            executor.execute {
                try {
                    scope.within {
                        client.streamProjections { domains ->
                            main.post {
                                if (scope.stopped) return@post
                                val update = ProjectionUpdate(true, domains, reconnect = failures > 0)
                                failures = 0
                                online = true
                                notifyViews(update)
                            }
                        }
                    }
                } catch (_: Exception) {
                    // An EOF, failed handshake or idle timeout follows the same backoff.
                } finally {
                    main.post {
                        if (scope.stopped) return@post
                        val wasOnline = online
                        online = false
                        main.postDelayed(retry, retryDelays[minOf(failures++, retryDelays.lastIndex)])
                        if (wasOnline) notifyViews(ProjectionUpdate(false))
                    }
                }
            }
        }

        private fun notifyViews(update: ProjectionUpdate) {
            for (listener in listeners.toList()) if (listener.stream === this) listener.receive(update)
        }

        fun close() {
            main.removeCallbacks(retry)
            scope.cancel()
            executor.shutdownNow()
        }
    }

    companion object {
        private val streams = mutableMapOf<Pair<String, Long>, Stream>()
        private val retryDelays = longArrayOf(1_000, 2_000, 5_000, 15_000, 30_000)
    }
}
