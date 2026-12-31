package dev.mote.collector

import android.content.Intent
import android.os.Looper
import android.view.View
import android.widget.EditText
import android.widget.TextView
import dev.mote.collector.AndroidUxFixture.Companion.FEED
import dev.mote.collector.AndroidUxFixture.Companion.ID
import dev.mote.collector.AndroidUxFixture.Companion.IDEAS
import dev.mote.collector.AndroidUxFixture.Companion.LIBRARY
import dev.mote.collector.plugins.AssistantPlugin
import dev.mote.collector.plugins.NativeAskPlugin
import dev.mote.collector.plugins.NotesPlugin
import dev.mote.collector.plugins.SyncPlugin
import dev.mote.collector.plugins.SystemEntriesPlugin
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.Protocol
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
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
import org.robolectric.shadows.ShadowPopupMenu
import org.robolectric.shadows.ShadowSystemClock
import java.io.IOException
import java.time.Duration
import java.time.Instant
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.TimeUnit

/** Real screens and private test profile. The final application interceptor never opens a socket. */
@RunWith(RobolectricTestRunner::class)
@Config(application = MoteApplication::class, sdk = [35],
    shadows = [AssistantHostApplicationShadow::class, AssistantHostSecretBoxShadow::class])
@LooperMode(LooperMode.Mode.PAUSED)
class HybridReadHostTest {
    private val app get() = RuntimeEnvironment.getApplication() as MoteApplication
    private val main get() = shadowOf(Looper.getMainLooper())
    private val origin = "https://generated.invalid"
    private val original = SyncHttpClient.client
    private val screens = mutableListOf<ActivityController<*>>()
    private val calls = CopyOnWriteArrayList<String>()
    private val feedWindows = CopyOnWriteArrayList<String?>()
    private val replies = ConcurrentHashMap<String, () -> Pair<Int, JSONObject>>()
    private val f = AssistantFixtures

    @Before fun setUp() {
        SyncHttpClient.client = original.newBuilder().addInterceptor { chain ->
            val request = chain.request()
            val path = request.url.encodedPath
            calls += "${request.method} $path"
            if (path == FEED) feedWindows += request.url.queryParameter("window")
            val (status, value) = replies[path]?.invoke() ?: when (path) {
                "/api/events", "/api/actions", "/api/conversations/$ID/assistant-tasks" -> 200 to f.page()
                "/api/nav-state" -> 200 to JSONObject("""{"badges":{},"revisions":{"cards":"f1","plugins":"1"}}""")
                "/api/ui/plugin-pages" -> 200 to JSONObject("""{"schemaVersion":1,"revision":1,"pages":[]}""")
                "/api/connections/self" -> 200 to JSONObject("""{"credential":{"scope":"owner"}}""")
                "/api/library/source-view" -> 200 to f.page().put("matches", JSONArray())
                else -> 404 to JSONObject().put("code", "not_found")
            }
            Response.Builder().request(request).protocol(Protocol.HTTP_1_1).code(status).message("Generated")
                .header("Cache-Control", "no-store")
                .body(value.toString().toResponseBody("application/json".toMediaType())).build()
        }.build()
        SyncPlugin.start(app, app.pluginHost)
        val settings = Settings(app)
        settings.save(settings.read().copy(server = origin, token = UUID.randomUUID().toString(),
            deviceName = "Generated phone", syncPaused = true), confirmCentralEndpoint = true)
    }

    @After fun tearDown() {
        try {
            screens.asReversed().forEach { it.pause().stop().destroy() }
            main.idle()
            assertTrue(app.pluginHost.quit().isEmpty())
        } finally { SyncHttpClient.client = original }
    }

    private fun open(page: Page? = null): MainActivity {
        val intent = Intent(app, MainActivity::class.java)
        if (page != null) intent.putExtra("page", page.name)
        return Robolectric.buildActivity(MainActivity::class.java, intent).setup().also { screens += it }.get()
    }

    // The deadline only guards against a stuck worker. Assertions use UI state and request counts.
    private fun await(label: String, ready: () -> Boolean) {
        val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(10)
        do {
            main.idleFor(Duration.ofMillis(10))
            if (ready()) return
            Thread.sleep(5)
        } while (System.nanoTime() < deadline)
        fail("$label, requests $calls")
    }

    private fun <T> held(path: String, value: JSONObject, start: () -> T, pending: (T) -> Unit): T =
        AndroidUxFixture.Hold(path).use { gate ->
            replies[path] = {
                gate.started.countDown()
                check(gate.release.await(20, TimeUnit.SECONDS))
                200 to value
            }
            val result = start()
            await("Waiting for $path") { gate.started.count == 0L }
            main.idle()
            pending(result)
            result
        }

    private fun note() = NotesPlugin.owner(app).submitStandalone("Generated local note", JSONArray(),
        JSONObject().put("kind", "manual"), "", null)

    @Test fun defaultLaunchShowsTheLocalReceiptBeforeMainAndMergesItOnce() {
        val id = note()
        NativeAskPlugin.localChat(app).rememberCapture(id, origin, System.currentTimeMillis())
        val turn = JSONObject().put("id", ID).put("status", "completed").put("question", "Generated turn")
            .put("createdAt", Instant.now().toString())
        replies["/api/conversations/$ID"] = { 200 to JSONObject().put("id", ID).put("revision", 1).put("turns", JSONArray().put(turn)) }
        fun MainActivity.receipts() = window.decorView.uxViews().count { it.isShown && it.tag == "chat-capture:$id" }
        val home = held("/api/conversations/main", JSONObject().put("id", ID), { open() }) {
            assertEquals("Local receipt while main is still pending", 1, it.receipts())
            assertNull(it.uxText("Generated turn"))
        }
        await("Central conversation replaces the loading state") { home.uxText("Generated turn") != null }
        assertEquals(1, home.receipts())
        assertEquals(1, calls.count { it == "GET /api/conversations/$ID" })
        assertTrue(calls.none { it.startsWith("POST ") })
    }

    @Test fun anAutomaticHomePollCannotResendAnUnconfirmedAiRequest() {
        val send = "/api/conversations/messages"
        replies["/api/conversations/main"] = { 200 to JSONObject().put("id", ID) }
        replies["/api/conversations/$ID"] = { 200 to JSONObject().put("id", ID).put("revision", 1).put("turns", JSONArray()) }
        replies[send] = { throw IOException("generated lost reply") }
        val root = open().window.decorView
        await("Main conversation ready") { root.findViewWithTag<View>("chat-empty")?.isShown == true }
        val input = requireNotNull(root.findViewWithTag<EditText>("ask-input"))
        val ui = input.context as CentralContent
        input.setText("Generated question")
        val button = requireNotNull(root.findViewWithTag<View>("ask-send"))
        assertTrue(button.isShown && button.isEnabled && button.performClick())
        await("First submission settled") { "POST $send" in calls && !ui.isWorking }
        ui.scheduleAskPoll(0)
        await("Home poll settled") { !ui.isWorking }
        assertEquals(1, calls.count { it == "POST $send" })
    }

    @Test fun recentLibraryRendersLocalWhileDeviceViewIsPendingThenAddsCentral() {
        val id = note()
        val row = JSONObject().put("id", ID).put("deviceId", ID).put("source", "note").put("libraryVersion", "v1")
            .put("capturedAt", Instant.now().toString()).put("windowTitle", "Generated remote note")
        val library = held(LIBRARY, f.page(row).put("matches", JSONArray()), { open(Page.LIBRARY) }) {
            assertNotNull(it.uxText("Generated local note"))
            assertNull(it.uxText("Generated remote note"))
        }
        await("Merged page") { library.uxText("Generated remote note") != null }
        assertEquals(1, library.window.decorView.uxViews().count { it.isShown && it.tag == "library-record:$id" })
        assertEquals(1, calls.count { it == "POST $LIBRARY" })
    }

    private fun card(title: String, id: String = ID) = f.card(id).put("kind", "briefing").put("title", title)
        .put("createdAt", Instant.now().toString()).put("gist", "Generated summary")

    private fun briefing(title: String) = f.page(card(title)).put("revision", title).put("categories", JSONArray())

    private fun feed(page: JSONObject = briefing("First")): MainActivity {
        replies[FEED] = { 200 to page }
        val screen = open(Page.FEED)
        await("Today's briefing") { screen.uxText("First") != null && screen.uxText("今天") != null }
        return screen
    }

    private fun MainActivity.loseConnection(path: String) {
        val previous = calls.count { it == "GET $path" }
        replies[path] = { throw IOException("generated outage") }
        val pull = uxPull()
        pull.triggerRefresh()
        await("Offline result delivered") { !pull.isRefreshing && calls.count { it == "GET $path" } > previous }
    }

    @Test fun todayReopensWithItsSummaryThenRefreshesAndGoesReadOnlyOnOutage() {
        val screen = feed()
        replies[FEED] = { 200 to briefing("Today") }
        assertTrue(requireNotNull(screen.uxText("3 天")).performClick())
        val menu = requireNotNull(ShadowPopupMenu.getLatestPopupMenu()).menu
        val today = (0 until menu.size()).map(menu::getItem).single { it.title == "今天" }
        assertTrue(menu.performIdentifierAction(today.itemId, 0))
        await("Selected today") { screen.uxText("Today") != null }
        screens.single().pause().stop().destroy()
        screens.clear()
        val reopened = held(FEED, briefing("Updated"), { open(Page.FEED) }) {
            assertEquals("today", feedWindows.last())
            assertNotNull(it.uxText("Today"))
            assertNull(it.uxText("First"))
        }
        await("Revalidated today") { reopened.uxText("Updated") != null }
        reopened.loseConnection(FEED)
        assertNotNull(reopened.uxText("Generated summary"))
        assertTrue("Offline state must be visible on the feed", reopened.uxPull().uxViews()
            .filterIsInstance<TextView>().any { it.isShown && it.text.contains("离线") })
        val row = reopened.uxPull().findViewWithTag<View>("feed-row:$ID")
        assertFalse("No implicit read feedback from a cached card", row != null && row.isClickable && row.isEnabled)
        assertNull(reopened.uxText(f.card().getString("body")))
    }

    @Test fun offlineSummaryDoesNotIncludeTheNextPageOfHistory() {
        val page = briefing("First").put("nextCursor", "generated-next")
        repeat(29) { page.getJSONArray("items").put(card("Generated $it", UUID.randomUUID().toString())) }
        val screen = feed(page)
        val older = card("Older", f.life).put("createdAt", Instant.now().minusSeconds(3600).toString())
        replies[FEED] = { 200 to f.page(older).put("revision", "First").put("categories", JSONArray()) }
        assertTrue(requireNotNull(screen.uxText("加载更多")).performClick())
        await("History loaded online") { screen.uxText("Older") != null }
        screen.loseConnection(FEED)
        assertNotNull(screen.uxText("First"))
        assertNull(screen.uxText("Older"))
        assertEquals(30, screen.uxPull().uxViews().count { it.isShown && (it.tag as? String)?.startsWith("feed-row:") == true })
    }

    @Test fun anExpiredSummaryCannotFlashWhileTheNextForegroundReadIsPending() {
        val screen = feed()
        val host = screens.single()
        host.pause()
        ShadowSystemClock.advanceBy(Duration.ofHours(25))
        held(FEED, briefing("Fresh"), { host.resume() }) {
            assertNull(screen.uxText("First"))
        }
        await("Fresh briefing") { screen.uxText("Fresh") != null }
    }

    @Test fun switchingAwayAndBackOrSigningOutClearsTheRetainedPageBeforePainting() {
        val screen = feed()
        val host = screens.single()
        val settings = Settings(app)
        val first = settings.read()
        host.pause()
        settings.saveConnection("https://other.invalid", UUID.randomUUID().toString(), first.deviceName, false)
        settings.saveConnection(origin, first.token, first.deviceName, false)
        held(FEED, briefing("New session"), { host.resume() }) {
            assertNull(screen.uxText("First"))
        }
        await("New session loaded") { screen.uxText("New session") != null }
        host.pause()
        settings.signOut()
        host.resume()
        assertNull(screen.uxText("New session"))
    }

    @Test fun offlineIdeasCannotAuthorizeStartingWork() {
        val item = card("Generated idea").put("kind", "suggestion").put("source", "card")
            .put("seq", 1).put("actions", JSONArray().put("start"))
        replies[IDEAS] = { 200 to JSONObject().put("revision", "i1").put("watermark", 1)
            .put("mine", JSONArray().put(item)).put("yours", JSONArray()).put("started", JSONArray()) }
        val screen = open(Page.IDEAS)
        fun canStart() = screen.window.decorView.findViewWithTag<View>("ideas-action:$ID:start")
            ?.let { it.isShown && it.isEnabled } == true
        await("Central offers start") { canStart() }
        screen.loseConnection(IDEAS)
        assertFalse("A retained start action must be absent or disabled", canStart())
        assertTrue(calls.none { it.startsWith("POST ") })
    }

    @Test fun aNewerScopeDenialBeatsAnOlderSuccessEvenWithinOneLogin() {
        val screen = feed()
        val pull = screen.uxPull()
        val generation = CentralAccess.resolve(app).generation
        held(FEED, briefing("Late"), pull::triggerRefresh) {
            replies[FEED] = { 403 to JSONObject().put("code", "connection_scope_denied") }
            val other = open(Page.FEED)
            await("Second window denied") { other.uxText("已失效") != null }
            assertNull(other.uxText("First"))
            assertEquals(generation, CentralAccess.resolve(app).generation)
        }
        await("Held refresh settled") { !pull.isRefreshing }
        assertNull(screen.uxText("Late"))
        assertNull(screen.uxText("First"))
        assertTrue(AssistantPlugin.owner(app).snapshots(origin, generation).feed?.data?.items.isNullOrEmpty())
    }

    @Test fun notificationRefreshAfterLostFeedbackOnlyReadsTheCurrentCard() {
        requireNotNull(SystemEntriesPlugin.start(app, app.pluginHost))
        val path = "$FEED/$ID"
        val feedback = "$path/feedback"
        replies[path] = { 200 to f.card(ID) }
        replies[feedback] = { throw IOException("generated lost reply") }
        val intent = Intent(app, AssistantInboxActivity::class.java).putExtra("origin", origin).putExtra("cardId", ID)
        val inbox = Robolectric.buildActivity(AssistantInboxActivity::class.java, intent).setup().also { screens += it }.get()
        fun shown(text: String) = inbox.window.decorView.uxViews().filterIsInstance<TextView>().any { it.isShown && it.text.toString() == text }
        await("Unconfirmed feedback") { "POST $feedback" in calls && shown("刷新") }
        val current = f.card(ID, 2).put("title", "Current notification")
        replies[path] = { 200 to current }
        replies[feedback] = { 200 to JSONObject(current.toString()).put("readAt", Instant.now().toString()) }
        main.idleFor(Duration.ofSeconds(30))
        await("Automatic card read") { shown("Current notification") }
        assertEquals(listOf("GET $path", "POST $feedback", "GET $path"), calls.filter { it.endsWith(path) || it.endsWith(feedback) })
    }
}
