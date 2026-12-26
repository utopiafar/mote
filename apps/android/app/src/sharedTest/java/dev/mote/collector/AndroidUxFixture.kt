package dev.mote.collector

import android.view.View
import android.view.ViewGroup
import android.widget.TextView
import org.json.JSONArray
import org.json.JSONObject
import java.io.DataInputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.SocketException
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

/** Generated loopback responses shared by the real Activity and Robolectric journeys. */
internal class AndroidUxFixture : AutoCloseable {
    private val server = ServerSocket(0, 20, InetAddress.getByName("127.0.0.1"))
    private val workers = Executors.newCachedThreadPool()
    val origin = "http://127.0.0.1:${server.localPort}"
    val token = UUID.randomUUID().toString()
    val requests = CopyOnWriteArrayList<String>()
    val versions = ConcurrentHashMap<String, Int>()
    val failures = ConcurrentHashMap<String, Int>()
    @Volatile var libraryBrowseItems = JSONArray()
    @Volatile var revision = "first"
    @Volatile var hold: Hold? = null
    @Volatile var onEvents: ((Socket) -> Unit)? = null
    @Volatile private var error: Throwable? = null

    class Hold(val path: String) : AutoCloseable {
        val started = CountDownLatch(1)
        val release = CountDownLatch(1)
        override fun close() = release.countDown()
    }

    private val accept = thread(name = "ux-loopback") {
        while (!server.isClosed) {
            try {
                val socket = server.accept()
                workers.execute {
                    try { socket.use(::serve) }
                    catch (failure: Throwable) { if (!server.isClosed) error = failure }
                }
            } catch (closed: SocketException) {
                if (!server.isClosed) throw closed
            }
        }
    }

    private fun serve(socket: Socket) {
        socket.soTimeout = 15_000
        val input = DataInputStream(socket.getInputStream().buffered())
        fun line() = buildString {
            while (true) {
                val byte = input.read()
                if (byte == -1 || byte == 10) break
                if (byte != 13) append(byte.toChar())
            }
        }
        val request = line()
        if (request.isEmpty()) return
        val path = request.split(' ')[1].substringBefore('?')
        var size = 0
        while (true) {
            val header = line()
            if (header.isEmpty()) break
            if (header.substringBefore(':').equals("content-length", true)) size = header.substringAfter(':').trim().toInt()
        }
        input.readFully(ByteArray(size))
        requests += path
        if (path == "/api/events") onEvents?.let { return it(socket) }
        val code = failures[path] ?: 200
        val response = if (code == 200) response(path, versions[path] ?: 1) else JSONObject().put("code", "scope_denied")
        hold?.takeIf { it.path == path }?.let {
            it.started.countDown()
            check(it.release.await(15, TimeUnit.SECONDS)) { "Held request timed out for $path" }
        }
        val bytes = response.toString().toByteArray()
        socket.getOutputStream().apply {
            write("HTTP/1.1 $code Fixture\r\nContent-Type: application/json\r\nContent-Length: ${bytes.size}\r\nConnection: close\r\n\r\n".toByteArray())
            write(bytes)
            flush()
        }
    }

    private fun response(path: String, version: Int): JSONObject {
        fun page(items: JSONArray = JSONArray()) = JSONObject().put("items", items).put("nextCursor", JSONObject.NULL)
        fun row(title: String, id: String = ID) = JSONObject().put("id", id).put("title", title).put("revision", version)
        fun capture() = row("Library $version").put("windowTitle", "Library $version").put("source", "note")
            .put("deviceId", ID).put("capturedAt", TIME).put("libraryVersion", "v$version")
        return when (path) {
            FEED -> {
                val items = JSONArray()
                repeat(18) { index ->
                    val id = if (index == 0) ID else UUID.nameUUIDFromBytes("row$index".toByteArray()).toString()
                    items.put(row(if (index == 0) "Feed $version" else "Story $index", id)
                        .put("kind", "activity").put("body", "Generated story").put("state", "open")
                        .put("readAt", JSONObject.NULL).put("createdAt", TIME).put("evidence", JSONArray()))
                }
                page(items).put("revision", "f$version").put("categories", JSONArray())
            }
            IDEAS -> JSONObject().put("revision", "i$version").put("watermark", 1).put("yours", JSONArray())
                .put("mine", JSONArray().put(row("Ideas $version").put("source", "card").put("seq", 1)
                    .put("actions", JSONArray().put("later")))).put("started", JSONArray())
            GOALS -> {
                val goal = row("Goals $version").put("kind", "commitment").put("direction", "mine")
                    .put("actions", JSONArray()).put("inferred", false)
                val group = JSONObject().put("key", JSONObject().put("kind", "none"))
                    .put("theirs", JSONArray()).put("mine", JSONArray().put(goal)).put("unconfirmed", JSONArray())
                JSONObject().put("revision", "g$version").put("groups", JSONArray().put(group))
            }
            LIBRARY -> page(JSONArray().put(capture())).put("matches", JSONArray())
            "/api/context/search" -> page(JSONArray().put(JSONObject().put("id", ID)))
            "/api/capture-browser/$ID" -> capture()
            "/api/library/browse" -> page(libraryBrowseItems)
            "/api/library/source-view" -> page().put("matches", JSONArray())
            "/api/connections/self" -> JSONObject().put("credential", JSONObject().put("scope", "owner"))
            "/api/ui/plugin-pages" -> JSONObject().put("schemaVersion", 1).put("revision", version).put("pages", JSONArray())
            "/api/nav-state" -> JSONObject().put("badges", JSONObject().put("ideas", 1))
                .put("revisions", JSONObject().put("cards", revision).put("matters", revision).put("library", revision).put("plugins", "1"))
            "/api/conversations/main" -> JSONObject().put("id", ID)
            CHAT -> JSONObject().put("id", ID).put("turns", JSONArray().put(JSONObject()
                .put("id", ID).put("question", "Chat $version").put("createdAt", TIME).put("status", "completed")))
                .put("revision", version)
            MEMORY -> page(JSONArray().put(row("Memory $version").put("statement", "Generated statement")))
            SERVICES -> JSONObject().put("services", JSONArray().put(JSONObject().put("id", ID).put("name", "Service $version")))
            else -> page()
        }
    }

    override fun close() {
        hold?.close()
        server.close()
        accept.join(5_000)
        workers.shutdown()
        check(workers.awaitTermination(20, TimeUnit.SECONDS))
        error?.let { throw AssertionError("Generated loopback request failed", it) }
    }

    companion object {
        const val ID = "10000000-0000-4000-8000-000000000001"
        const val TIME = "2026-08-21T09:00:00Z"
        const val FEED = "/api/assistant-cards"
        const val IDEAS = "/api/assistant/ideas"
        const val GOALS = "/api/assistant/goals"
        const val LIBRARY = "/api/library/device-view"
        const val MEMORY = "/api/memories"
        const val SERVICES = "/api/connections/services"
        const val CHAT = "/api/conversations/$ID"
        val tabs = linkedMapOf("Feed" to FEED, "Ideas" to IDEAS, "Goals" to GOALS, "Library" to LIBRARY)
    }
}

internal fun View.uxViews(): Sequence<View> = sequence {
    yield(this@uxViews)
    if (this@uxViews is ViewGroup) for (index in 0 until childCount) yieldAll(getChildAt(index).uxViews())
}
internal fun MainActivity.uxText(label: String) = window.decorView.uxViews().filterIsInstance<TextView>()
    .firstOrNull { it.isShown && it.text.toString() == label }
internal fun MainActivity.uxPull() = window.decorView.uxViews().filterIsInstance<MotePullToRefreshLayout>().single { it.isShown }
internal fun MainActivity.uxTab(tab: String) = check(window.decorView.findViewWithTag<View>("local-tab:${tab.lowercase()}").performClick())
