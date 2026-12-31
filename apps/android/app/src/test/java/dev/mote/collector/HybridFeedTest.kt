package dev.mote.collector

import android.content.Intent
import android.os.Looper
import android.view.View
import android.widget.TextView
import dev.mote.collector.AndroidUxFixture.Companion.FEED
import dev.mote.collector.AndroidUxFixture.Companion.GOALS
import dev.mote.collector.AndroidUxFixture.Companion.ID
import dev.mote.collector.AndroidUxFixture.Companion.IDEAS
import dev.mote.collector.plugins.AssistantPlugin
import dev.mote.collector.plugins.SyncPlugin
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.Protocol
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
import org.robolectric.shadows.ShadowSystemClock
import java.io.IOException
import java.time.Duration
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.TimeUnit

@RunWith(RobolectricTestRunner::class)
@Config(application = MoteApplication::class, sdk = [35],
    shadows = [AssistantHostApplicationShadow::class, AssistantHostSecretBoxShadow::class])
@LooperMode(LooperMode.Mode.PAUSED)
class HybridFeedTest {
    private val f = AssistantFixtures
    private val app get() = RuntimeEnvironment.getApplication() as MoteApplication
    private val main get() = shadowOf(Looper.getMainLooper())
    private val hosts = mutableListOf<ActivityController<CentralActivity>>()
    private val original = SyncHttpClient.client
    private val calls = CopyOnWriteArrayList<String>()
    private val posts = CopyOnWriteArrayList<JSONObject>()
    private val replies = ConcurrentHashMap<String, () -> Pair<Int, JSONObject>>()
    private val offline = { throw IOException("Generated outage") }

    @Before fun setUp() {
        SyncHttpClient.client = original.newBuilder().addInterceptor { chain ->
            val request = chain.request()
            val path = request.url.encodedPath
            val response = Response.Builder().request(request).protocol(Protocol.HTTP_1_1).message("Generated")
            if (path == "/api/events" && !replies.containsKey(path)) {
                // Keep the real foreground subscription online until pause interrupts its reader.
                val stream = Pipe(1024)
                val ready = Buffer().writeUtf8("event: ready\ndata: {\"revisions\":{}}\n\n")
                stream.sink.write(ready, ready.size)
                response.code(200).header("Content-Type", "text/event-stream")
                    .body(stream.source.buffer().asResponseBody()).build()
            } else {
                calls += "${request.method} $path"
                request.body?.let { body -> posts += JSONObject(Buffer().apply { body.writeTo(this) }.readUtf8()) }
                val (code, json) = replies.getValue(path)()
                response.code(code).body(json.toString().toResponseBody("application/json".toMediaType())).build()
            }
        }.build()
        SyncPlugin.start(app, app.pluginHost)
        val settings = Settings(app)
        settings.save(settings.read().copy(server = "https://generated.invalid", token = "generated-" + "x".repeat(32),
            deviceName = "Generated phone", syncPaused = true), confirmCentralEndpoint = true)
    }

    @After fun tearDown() {
        try {
            hosts.asReversed().forEach { it.pause().stop().destroy() }
            main.idle()
            assertTrue(app.pluginHost.quit().isEmpty())
        } finally { SyncHttpClient.client = original }
    }

    private fun open(route: String): View {
        val intent = Intent(app, CentralActivity::class.java).putExtra("page", route)
        return Robolectric.buildActivity(CentralActivity::class.java, intent).setup().also { hosts += it }.get().window.decorView
    }

    private fun View.shows(label: String) = uxViews().filterIsInstance<TextView>().any { it.isShown && it.text.toString() == label }
    private fun View.visible(tag: String) = findViewWithTag<View>(tag)?.takeIf { it.isShown }
    private fun View.pull() = requireNotNull(findViewWithTag<MotePullToRefreshLayout>("mote-pull-refresh"))

    // Drain worker callbacks without advancing the clock into a fallback poll.
    private fun await(label: String, ready: () -> Boolean) {
        val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(10)
        do {
            main.idle()
            if (ready()) return
            Thread.yield()
        } while (System.nanoTime() < deadline)
        fail("$label, requests $calls")
    }

    private fun hold(path: String, reply: () -> Pair<Int, JSONObject>, start: () -> Unit, pending: (() -> Unit) -> Unit) {
        AndroidUxFixture.Hold(path).use { gate ->
            replies[path] = {
                gate.started.countDown()
                check(gate.release.await(20, TimeUnit.SECONDS))
                reply()
            }
            start()
            await("Pending $path") { gate.started.count == 0L }
            pending(gate::close)
        }
    }

    private fun card(version: Long) = f.card(ID, version).put("kind", "activity").put("readAt", f.time)
        .put("title", "Story $version").put("activity", JSONObject().put("kind", "milestone").put("at", f.time))

    private fun feed(version: Long, unread: Boolean = false) =
        f.page(card(version).apply { if (unread) put("readAt", JSONObject.NULL) })
            .put("revision", "feed-$version").put("categories", JSONArray())

    @Test fun lateSuccessInTheSameLoginCannotReplaceTheNewerOfflineFeed() {
        replies[FEED] = { 200 to feed(1) }
        val first = open(AssistantPlugin.FEED_ROUTE)
        await("Initial feed") { first.shows("Story 1") }
        val generation = CentralAccess.resolve(app).generation
        val pull = first.pull()
        hold(FEED, { 200 to feed(2) }, pull::triggerRefresh) {
            replies[FEED] = { 200 to feed(3) }
            val second = open(AssistantPlugin.FEED_ROUTE)
            await("Newer response rendered first") { second.shows("Story 3") }
            assertTrue(pull.isRefreshing)
        }
        await("Older response delivered") { !pull.isRefreshing }
        replies[FEED] = offline
        val reopened = open(AssistantPlugin.FEED_ROUTE)
        await("Offline fallback") { reopened.shows("已离线") }
        assertEquals(generation, CentralAccess.resolve(app).generation)
        assertTrue("Offline feed lost the newer response", reopened.shows("Story 3"))
        assertFalse(reopened.shows("Story 2"))
    }

    @Test fun olderReadConflictCannotDiscardANewerInFlightFeed() {
        val feedback = "$FEED/$ID/feedback"
        replies[FEED] = { 200 to feed(1, unread = true) }
        val first = open(AssistantPlugin.FEED_ROUTE)
        await("Unread story") { first.shows("Story 1") }
        val row = requireNotNull(first.visible("feed-row:$ID"))
        lateinit var second: View
        hold(feedback, { 409 to JSONObject() }, { assertTrue(row.performClick()) }) { releaseConflict ->
            assertEquals("POST $feedback", calls.last())
            assertEquals("read", posts.single().getString("action"))
            assertEquals(1L, posts.single().getLong("expectedRevision"))
            hold(FEED, { 200 to feed(2) }, { second = open(AssistantPlugin.FEED_ROUTE) }) {
                releaseConflict()
                await("Conflict handled before the new list returns") { first.shows("已失效") }
            }
        }
        await("New list online") { second.shows("Story 2") }
        replies[FEED] = offline
        second.pull().triggerRefresh()
        await("New list offline") { second.shows("已离线") }
        assertTrue("Older conflict blocked the newer summary", second.shows("Story 2"))
        assertFalse(second.shows("Story 1"))
    }

    @Test fun backFromRevalidatedActivityRestoresALiveFeedWhileEventsAreOnline() {
        fun serve(version: Long) {
            replies[FEED] = { 200 to feed(version) }
            replies["$FEED/$ID"] = { 200 to card(version) }
            replies["$FEED/$ID/history"] = { 200 to f.page(card(version)) }
        }
        serve(1)
        val root = open(AssistantPlugin.FEED_ROUTE)
        val host = hosts.single()
        fun openStory(version: Long) {
            await("Live list showing Story $version") { root.shows("Story $version") }
            assertTrue(requireNotNull(root.visible("feed-row:$ID")).performClick())
            await("Opened history v$version") { root.visible("feed-activity-entry:v$version") != null }
        }
        openStory(1)
        host.pause()
        ShadowSystemClock.advanceBy(Duration.ofSeconds(31))
        serve(2)
        host.resume()
        await("Refreshed detail with live events") {
            root.visible("feed-activity-entry:v2") != null && AssistantPlugin.screen(host.get())?.ui?.eventsOnline == true
        }
        serve(3)
        @Suppress("DEPRECATION")
        host.get().onBackPressed()
        openStory(3)
        assertEquals(2, calls.count { it == "GET $FEED" })
    }

    private fun serveIdea(action: String): JSONObject {
        val idea = f.card(ID).put("source", "card").put("seq", 1).put("actions", JSONArray().put(action))
        replies[IDEAS] = { 200 to JSONObject().put("revision", "i1").put("watermark", 1)
            .put("mine", JSONArray().put(idea)).put("yours", JSONArray()).put("started", JSONArray()) }
        return idea
    }

    @Test fun lateIdeasReadCannotRestoreAnIgnoredIdeaWhenRereadIsOffline() {
        val feedback = "$FEED/$ID/feedback"
        val idea = serveIdea("ignore")
        replies[feedback] = { 200 to f.card(ID, 2).put("feedback",
            JSONArray().put(JSONObject().put("action", "ignore").put("createdAt", f.time))) }
        replies["/api/actions"] = { 200 to f.page() }
        val ignore = "ideas-action:$ID:ignore"
        val first = open(AssistantPlugin.IDEAS_ROUTE)
        await("First live idea") { first.visible(ignore)?.isEnabled == true }
        val second = open(AssistantPlugin.IDEAS_ROUTE)
        await("Second live idea") { second.visible(ignore)?.isEnabled == true }
        val pull = first.pull()
        hold(IDEAS, replies.getValue(IDEAS), pull::triggerRefresh) { releaseOldRead ->
            hold(IDEAS, offline, { assertTrue(requireNotNull(second.visible(ignore)).performClick()) }) {
                assertEquals(listOf("POST $feedback", "GET $IDEAS"), calls.takeLast(2))
                assertEquals("ignore", posts.single().getString("action"))
                assertEquals(1L, posts.single().getLong("expectedRevision"))
                assertNull(second.visible("ideas-row:$ID"))
                assertTrue(pull.isRefreshing)
                releaseOldRead()
                await("Older read delivered before the offline reread") { !pull.isRefreshing }
            }
        }
        await("Offline after ignore") { second.shows("已离线") }
        assertFalse("Ignored idea returned from the offline summary", second.shows(idea.getString("title")))
    }

    private fun openPartialIdeas(): View {
        val root = open(AssistantPlugin.IDEAS_ROUTE)
        await("Ideas and calendar settled") { root.shows("重试") }
        assertEquals(1, calls.count { it == "GET $IDEAS" })
        assertEquals(1, calls.count { it == "GET /api/actions" })
        return root
    }

    private fun calendarPage(): JSONObject {
        val event = JSONObject().put("title", "Generated appointment").put("start", JSONObject.NULL).put("end", JSONObject.NULL)
        val need = JSONObject().put("id", f.life).put("kind", "calendar.create").put("status", "proposed").put("event", event)
        return f.page(need)
    }

    @Test fun ideasUnavailableStillShowsCalendarItemsMissingTime() {
        replies[IDEAS] = { 503 to JSONObject() }
        replies["/api/actions"] = { 200 to calendarPage() }
        val root = openPartialIdeas()
        assertNotNull("The successful calendar read was dropped", root.visible("ideas-calendar:${f.life}"))
        assertTrue(root.shows("Generated appointment"))
        assertTrue(root.shows("部分读取失败"))
        root.assertCalendarOpens()
    }

    @Test fun ideasPollKeepsTheLiveCalendarItemClickableWithoutRereadingIt() {
        replies["/api/events"] = offline
        val task = JSONObject().put("taskId", f.taskId).put("title", "Running task").put("state", "running")
        replies[IDEAS] = { 200 to JSONObject().put("revision", "i0").put("watermark", 0)
            .put("mine", JSONArray()).put("yours", JSONArray()).put("started", JSONArray().put(task)) }
        replies["/api/actions"] = { 200 to calendarPage() }
        val root = open(AssistantPlugin.IDEAS_ROUTE)
        await("Running task without live events") { "GET /api/events" in calls && root.shows("Running task") }
        assertTrue(requireNotNull(root.visible("ideas-calendar:${f.life}")).isClickable)
        assertEquals(1, calls.count { it == "GET $IDEAS" })
        assertEquals(1, calls.count { it == "GET /api/actions" })

        val idea = serveIdea("later")
        main.idleFor(Duration.ofSeconds(3))
        await("Polled idea rendered") { root.visible("ideas-action:$ID:later")?.isEnabled == true }
        assertEquals(2, calls.count { it == "GET $IDEAS" })
        assertEquals(1, calls.count { it == "GET /api/actions" })
        assertTrue(root.shows(idea.getString("title")))
        root.assertCalendarOpens()
    }

    private fun View.assertCalendarOpens() {
        val row = requireNotNull(visible("ideas-calendar:${f.life}"))
        assertTrue("Fresh calendar item should open", row.isEnabled && row.isClickable && row.performClick())
        val intent = requireNotNull(shadowOf(hosts.single().get()).nextStartedActivity)
        assertEquals(CalendarActionsActivity::class.java.name, intent.component?.className)
        assertEquals(f.life, intent.getStringExtra("actionId"))
    }

    private fun View.assertCalendarReadOnly() {
        val row = requireNotNull(visible("ideas-calendar:${f.life}"))
        if (row.isEnabled && row.isClickable) row.performClick()
        assertNull("Read-only calendar item opened", shadowOf(hosts.single().get()).nextStartedActivity)
    }

    @Test fun offlineIdeasKeepEvenAFreshCalendarItemReadOnly() {
        replies[IDEAS] = offline
        replies["/api/actions"] = { 200 to calendarPage() }
        val root = openPartialIdeas()
        assertTrue(root.shows("已离线"))
        root.assertCalendarReadOnly()
    }

    @Test fun liveIdeasCannotUnlockACachedCalendarItemAfterCalendarFailure() {
        serveIdea("later")
        replies["/api/actions"] = { 200 to calendarPage() }
        val root = open(AssistantPlugin.IDEAS_ROUTE)
        await("Live calendar item") { root.visible("ideas-calendar:${f.life}")?.isClickable == true }
        replies["/api/actions"] = offline
        root.pull().triggerRefresh()
        await("Cached calendar offline") { root.shows("已离线") }
        root.assertCalendarReadOnly()

        replies["/api/actions"] = { 503 to JSONObject() }
        root.pull().triggerRefresh()
        await("Only ideas recovered") { root.shows("部分读取失败") }
        assertTrue(requireNotNull(root.visible("ideas-action:$ID:later")).isEnabled)
        root.assertCalendarReadOnly()
    }

    @Test fun calendarUnavailableStillShowsLiveIdeas() {
        val idea = serveIdea("later")
        replies["/api/actions"] = { 503 to JSONObject() }
        val root = openPartialIdeas()
        assertTrue(root.shows(idea.getString("title")))
        assertTrue(requireNotNull(root.visible("ideas-action:$ID:later")).isEnabled)
        assertTrue(root.shows("部分读取失败"))
    }

    @Test fun completedGoalStaysGoneWhenTheAutomaticRereadIsOffline() {
        val action = "$GOALS/$ID/action"
        replies[GOALS] = { 200 to JSONObject("""{"revision":"g1","groups":[{"key":{"kind":"none"},"theirs":[],
            "mine":[{"id":"$ID","kind":"todo","title":"Generated goal","direction":"mine","inferred":false,
            "revision":7,"actions":["complete","dismiss"]}],"unconfirmed":[]}]}""") }
        replies["/api/assistant/matters"] = { 200 to f.page() }
        replies["/api/assistant/routines"] = { 200 to f.page() }
        replies[action] = { 200 to JSONObject("""{"id":"$ID","kind":"todo","revision":8,"status":"completed"}""") }
        val root = open(AssistantPlugin.GOALS_ROUTE)
        await("Active goal") { root.shows("Generated goal") }
        val complete = requireNotNull(root.visible("goal-complete"))
        hold(GOALS, offline, { assertTrue(complete.performClick()) }) {
            assertEquals(listOf("POST $action", "GET $GOALS"), calls.takeLast(2))
            val command = posts.single()
            assertEquals("todo", command.getString("kind"))
            assertEquals("complete", command.getString("action"))
            assertEquals(7L, command.getLong("expectedRevision"))
            assertFalse(root.shows("Generated goal"))
        }
        await("Goal summary after failed reread") { root.shows("已离线") }
        assertFalse("Completed title returned from the offline summary", root.shows("Generated goal"))
    }
}
