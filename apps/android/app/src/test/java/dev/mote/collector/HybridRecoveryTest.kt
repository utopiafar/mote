package dev.mote.collector

import android.content.Intent
import android.os.Looper
import android.widget.EditText
import android.widget.TextView
import dev.mote.collector.AndroidUxFixture.Companion.FEED
import dev.mote.collector.AndroidUxFixture.Companion.ID
import dev.mote.collector.AndroidUxFixture.Companion.LIBRARY
import dev.mote.collector.AndroidUxFixture.Companion.TIME
import dev.mote.collector.plugins.SyncPlugin
import dev.mote.collector.plugins.SystemEntriesPlugin
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response
import okhttp3.ResponseBody.Companion.asResponseBody
import okhttp3.ResponseBody.Companion.toResponseBody
import okio.Buffer
import okio.Pipe
import okio.buffer
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.android.controller.ActivityController
import org.robolectric.annotation.Config
import org.robolectric.annotation.LooperMode
import java.io.IOException
import java.time.Duration
import java.util.concurrent.CopyOnWriteArrayList

@RunWith(RobolectricTestRunner::class)
@Config(application = MoteApplication::class, sdk = [35],
    shadows = [AssistantHostApplicationShadow::class, AssistantHostSecretBoxShadow::class])
@LooperMode(LooperMode.Mode.PAUSED)
class HybridRecoveryTest {
    private val app get() = RuntimeEnvironment.getApplication() as MoteApplication
    private val main get() = shadowOf(Looper.getMainLooper())
    private val origin = "https://generated.invalid"
    private val original = SyncHttpClient.client
    private var host: ActivityController<*>? = null
    private val f = AssistantFixtures
    private val reads = CopyOnWriteArrayList<String>()
    private val feedback = CopyOnWriteArrayList<Pair<String, Long>>()
    private var update: ProjectionUpdate? = null
    private val events = ForegroundEvents { update = it }
    @Volatile private var stream: Pipe? = null
    @Volatile private var badge = 1
    @Volatile private var cardRevision = 1L

    @Before fun setUp() {
        SyncHttpClient.client = original.newBuilder().addInterceptor { chain ->
            val request = chain.request()
            val response = Response.Builder().request(request).protocol(Protocol.HTTP_1_1).code(200).message("Generated")
            if (request.url.encodedPath == "/api/events") {
                val pipe = stream ?: throw IOException("Generated disconnect")
                response.header("Content-Type", "text/event-stream").body(pipe.source.buffer().asResponseBody()).build()
            } else response.body(reply(request).toString().toResponseBody("application/json".toMediaType())).build()
        }.build()
        SyncPlugin.start(app, app.pluginHost)
        val settings = Settings(app)
        settings.save(settings.read().copy(server = origin, token = "generated-owner-" + "a".repeat(32),
            deviceName = "Generated phone", syncPaused = true), confirmCentralEndpoint = true)
    }

    @After fun tearDown() {
        try {
            events.close()
            host?.pause()?.stop()?.destroy()
            main.idle()
            assertTrue(app.pluginHost.quit().isEmpty())
        } finally {
            SyncHttpClient.client = original
            stream?.sink?.close()
        }
    }

    private fun reply(request: Request): JSONObject {
        fun capture() = JSONObject().put("id", ID).put("deviceId", ID).put("source", "note")
            .put("capturedAt", TIME).put("windowTitle", "Generated archive").put("libraryVersion", "v1")
        fun card() = f.card(ID, cardRevision).put("body", "Generated message $cardRevision")
        return when ("${request.method} ${request.url.encodedPath}") {
            "GET /api/nav-state" -> JSONObject("""{"badges":{"ideas":$badge},"revisions":{"library":"7","sources":"1","plugins":"1"}}""")
            "GET /api/ui/plugin-pages" -> JSONObject("""{"schemaVersion":1,"revision":1,"pages":[]}""")
            "GET /api/connections/self" -> JSONObject("""{"credential":{"scope":"owner"}}""")
            "POST /api/library/source-view" -> f.page().put("matches", JSONArray())
            "POST $LIBRARY", "GET /api/context/search" -> {
                val recent = request.url.encodedPath == LIBRARY
                reads += if (recent) "recent" else "search:${request.url.queryParameter("query")}"
                if (stream == null) throw IOException("Generated outage")
                if (recent) f.page(capture()).put("matches", JSONArray()) else f.page(JSONObject().put("id", ID))
            }
            "GET /api/capture-browser/$ID" -> capture()
            "GET $FEED" -> f.page().put("revision", "1").put("categories", JSONArray())
            "GET $FEED/$ID" -> card()
            "POST $FEED/$ID/feedback" -> {
                val buffer = Buffer()
                requireNotNull(request.body).writeTo(buffer)
                val body = JSONObject(buffer.readUtf8())
                feedback += body.getString("action") to body.getLong("expectedRevision")
                if (feedback.size == 1) throw IOException("Generated lost reply")
                card().put("readAt", f.time)
            }
            else -> f.page()
        }
    }

    // Only advance virtual time for the specific debounce, reconnect or poll under test.
    private fun await(label: String, ready: () -> Boolean) {
        val deadline = System.nanoTime() + Duration.ofSeconds(10).toNanos()
        do {
            main.idle()
            if (ready()) return
            Thread.yield()
        } while (System.nanoTime() < deadline)
        fail("$label, reads=$reads, feedback=$feedback")
    }

    private fun readyStream() = Pipe(1024L).apply {
        sink.buffer().writeUtf8("event: ready\ndata: {\"revisions\":{\"library\":7}}\n\n").flush()
    }

    @Test fun reconnectRestoresRecentRowsAtTheSameRevision() = recoverLibrary(search = false)
    @Test fun reconnectRestoresTheVisibleQueryAtTheSameRevision() = recoverLibrary(search = true)
    @Test fun hiddenSearchDefersRecoveryUntilItsTabReturns() = recoverLibrary(search = true, hidden = true)

    private fun recoverLibrary(search: Boolean, hidden: Boolean = false) {
        stream = readyStream()
        val intent = Intent(app, MainActivity::class.java).putExtra("page", Page.LIBRARY.name)
        val screen = Robolectric.buildActivity(MainActivity::class.java, intent).setup().also { host = it }.get()
        // An unrelated badge proves MainActivity applied each nav response with unchanged library revisions.
        fun applied(n: Int) = screen.window.decorView.findViewWithTag<TextView>("local-tab-badge:ideas")?.text?.toString() == n.toString()
        fun row() = screen.uxText("Generated archive")
        await("Initial library") { applied(1) && row() != null }
        events.observe(CentralAccess.resolve(app))
        await("Shared stream ready") { events.online }
        val pull = screen.uxPull()
        fun offline() = pull.uxViews().filterIsInstance<TextView>().any {
            it.isShown && (it.text.contains(LibraryReadState.OFFLINE) || it.text.toString() == "已离线")
        }
        val filter = if (search) "search:archive" else "recent"
        if (search) {
            pull.findViewWithTag<EditText>("library-search").setText("archive")
            main.idleFor(Duration.ofMillis(300))
            await("Filtered central row") { reads.last() == filter && row() != null }
        }
        val initial = reads.toList()
        requireNotNull(stream).sink.close()
        stream = null
        await("Stream disconnected") { update?.online == false }
        badge = 2
        pull.triggerRefresh()
        await("Offline refresh delivered") { applied(2) && !pull.isRefreshing && offline() }
        assertEquals(initial + filter, reads)
        assertNull("The failed read withdrew the central row", row())
        if (hidden) screen.uxTab("Feed")

        stream = readyStream()
        badge = 3
        main.idleFor(Duration.ofSeconds(1))
        await("Reconnect reconciled navigation") { update?.reconnect == true && applied(3) }
        if (hidden) {
            assertFalse(pull.isShown)
            assertEquals("No hidden reads", initial + filter, reads)
            screen.uxTab("Library")
        }
        await("Reconnect must reread $filter and restore its row") { reads.size > initial.size + 1 && row() != null }
        assertEquals(initial + filter + filter, reads)
        assertFalse("Recovered content must clear the offline notice", offline())
    }

    @Test fun retryShowsTheChangedNotificationBeforeMarkingThatRevisionRead() {
        requireNotNull(SystemEntriesPlugin.start(app, app.pluginHost))
        val intent = Intent(app, AssistantInboxActivity::class.java).putExtra("origin", origin).putExtra("cardId", ID)
        val inbox = Robolectric.buildActivity(AssistantInboxActivity::class.java, intent).setup().also { host = it }.get()
        fun shown(label: String) = inbox.window.decorView.uxViews().filterIsInstance<TextView>()
            .firstOrNull { it.isShown && it.text.toString() == label }
        fun retry() = shown("重试同一请求")
        await("First feedback lost") { shown("已离线") != null }
        assertEquals(listOf("read" to 1L), feedback)
        cardRevision = 2
        main.idleFor(Duration.ofSeconds(30))
        await("Poll displayed revision 2") { shown("Generated message 2") != null && retry() != null }
        assertEquals(listOf("read" to 1L), feedback)

        cardRevision = 3
        assertTrue(requireNotNull(retry()).performClick())
        await("Retry displayed revision 3") { shown("Generated message 3") != null }
        assertEquals("The click on revision 2 cannot acknowledge revision 3", listOf("read" to 1L), feedback)
        assertTrue(requireNotNull(retry()).performClick())
        await("Explicit confirmation settled") { retry() == null && shown("Generated message 3") != null }
        assertEquals(listOf("read" to 1L, "read" to 3L), feedback)
    }
}
