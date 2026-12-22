package dev.mote.collector

import android.content.Intent
import android.os.Looper
import android.view.View
import android.view.WindowManager
import android.widget.EditText
import dev.mote.collector.plugins.AssistantPlugin
import dev.mote.collector.plugins.SyncPlugin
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
import org.robolectric.annotation.SQLiteMode
import org.robolectric.util.ReflectionHelpers
import java.time.Duration

@RunWith(RobolectricTestRunner::class)
@Config(application = MoteApplication::class, shadows = [AssistantHostApplicationShadow::class, AssistantHostSecretBoxShadow::class], sdk = [35])
@LooperMode(LooperMode.Mode.PAUSED)
class AndroidUxRetentionTest {
    private val app get() = RuntimeEnvironment.getApplication() as MoteApplication
    private val fixture = AndroidUxFixture()
    private lateinit var transport: SyncPlugin
    private lateinit var controller: ActivityController<MainActivity>
    private val activity get() = controller.get()
    private val root get() = activity.window.decorView
    private val main get() = shadowOf(Looper.getMainLooper())

    @Before fun setUp() {
        LocalDataFormat.requireCurrent(app)
        transport = SyncPlugin.start(app, app.pluginHost)
        Settings(app).read()
        val token = CredentialValue(RuntimeProfile.current, app.secretBox()).encode(fixture.token)
        check(app.getSharedPreferences("mote", 0).edit().putString("server", fixture.origin)
            .putString("centralEndpoint", fixture.origin).putString("dataOrigin", fixture.origin)
            .putString("token", token).putBoolean("debugHttp", true).putBoolean("syncPaused", true).commit())
        controller = Robolectric.buildActivity(MainActivity::class.java,
            Intent(app, MainActivity::class.java).putExtra("page", "FEED")).setup()
        await("initial feed") { activity.uxText("Feed 1") != null }
    }

    @After fun tearDown() {
        fixture.hold?.close()
        if (::controller.isInitialized) controller.pause().stop().destroy()
        main.idle()
        if (::transport.isInitialized) transport.close()
        app.pluginHost.quit()
        fixture.close()
    }

    private fun await(label: String, ready: () -> Boolean) {
        val deadline = System.nanoTime() + Duration.ofSeconds(10).toNanos()
        while (!ready() && System.nanoTime() < deadline) {
            main.idleFor(Duration.ofMillis(35))
            Thread.sleep(10)
        }
        assertTrue("$label, requests ${fixture.requests}, visible tags ${root.uxViews().filter { it.isShown }.mapNotNull { it.tag }.toList()}", ready())
    }

    private fun tab(name: String) {
        activity.uxTab(name)
        await("mounted $name") { activity.uxText("$name 1") != null && activity.uxPull().isEnabled }
    }

    // This checks window policy only. Avoid loading a second native SQLite runtime
    // in the API 34 sandbox shared with the queue's native database tests.
    @SQLiteMode(SQLiteMode.Mode.LEGACY)
    @Config(sdk = [34])
    @Test fun beforeForcedEdgeToEdgeTheMainWindowKeepsItsFrameAndRequestsImeInsets() {
        // The platform getter is hidden from the public SDK on Android 14.
        assertFalse(ReflectionHelpers.callInstanceMethod<Boolean>(activity.window, "decorFitsSystemWindows"))
        val mode = activity.window.attributes.softInputMode and WindowManager.LayoutParams.SOFT_INPUT_MASK_ADJUST
        @Suppress("DEPRECATION")
        assertEquals(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE, mode)
    }

    @Test fun siblingTabsRetainExactRowsScrollAndEditableFiltersAndRefreshWithoutBlanking() {
        val rows = mutableMapOf<String, View>()
        for (name in AndroidUxFixture.tabs.keys) {
            tab(name)
            if (name == "Feed") {
                root.findViewWithTag<View>("assistant.feed:filter:grouped").performClick()
                main.idle()
                activity.uxPull().scrollView.scrollTo(0, 100)
                assertEquals(100, activity.uxPull().scrollView.scrollY)
            }
            if (name == "Ideas") root.findViewWithTag<EditText>("ideas-search").setText("Ideas")
            rows[name] = requireNotNull(activity.uxText("$name 1"))
        }
        for ((name, path) in AndroidUxFixture.tabs) {
            activity.uxTab(name)
            assertSame(name, rows[name], activity.uxText("$name 1"))
            val pull = activity.uxPull()
            await("revalidated access") { pull.isEnabled }
            assertSame(name, rows[name], activity.uxText("$name 1"))
            assertEquals("no cold read for $name", 1, fixture.requests.count { it == path })
            if (name == "Feed") {
                assertTrue(root.findViewWithTag<View>("assistant.feed:filter:grouped").isSelected)
                assertEquals(100, pull.scrollView.scrollY)
                pull.scrollView.scrollTo(0, 0)
            }
            if (name == "Ideas") assertEquals("Ideas", root.findViewWithTag<EditText>("ideas-search").text.toString())
            fixture.failures[path] = 503
            pull.triggerRefresh()
            await("failed read of $name") { !pull.isRefreshing }
            assertNotNull(activity.uxText("$name 1"))
            fixture.failures.remove(path)
            fixture.versions[path] = 2
            AndroidUxFixture.Hold(path).use { hold ->
                fixture.hold = hold
                pull.triggerRefresh()
                await("pending $name") { hold.started.count == 0L }
                assertTrue(pull.isRefreshing)
                assertNotNull(activity.uxText("$name 1"))
                if (name == "Ideas") assertTrue(root.findViewWithTag<View>("ideas-action:${AndroidUxFixture.ID}:later").isEnabled)
            }
            await("updated $name") { activity.uxText("$name 2") != null && !pull.isRefreshing }
            assertNull(activity.uxText("$name 1"))
        }
    }

    @Test fun chatMemoryAndServicesRefreshTheirOwnDataWithoutLosingTheComposerOrRows() {
        for ((page, name, path) in listOf(
            Triple(Page.ASK, "Chat", AndroidUxFixture.CHAT),
            Triple(Page.MEMORY, "Memory", AndroidUxFixture.MEMORY),
            Triple(Page.SERVICES, "Service", AndroidUxFixture.SERVICES),
        )) {
            fun show() {
                MainActivity::class.java.declaredMethods.single { it.name == "showPage" }.apply { isAccessible = true }
                    .invoke(activity, page, false, null, PageChange.PUSH, null)
            }
            show()
            await("initial $name") { activity.uxText("$name 1") != null }
            val previous = requireNotNull(activity.uxText("$name 1"))
            val draft = if (page == Page.ASK) root.findViewWithTag<EditText>("ask-input") else null
            draft?.setText("Unsent local draft")
            tab("Feed")
            show()
            assertSame(previous, activity.uxText("$name 1"))
            val pull = activity.uxPull()
            await("access restored") { pull.isEnabled }
            val badges = fixture.requests.count { it == "/api/nav-state" }
            fixture.versions[path] = 2
            AndroidUxFixture.Hold(path).use { hold ->
                fixture.hold = hold
                pull.triggerRefresh()
                await("in-place $name read") { hold.started.count == 0L }
                assertSame(previous, activity.uxText("$name 1"))
                assertTrue(pull.isRefreshing)
            }
            await("new $name visible") { !pull.isRefreshing && activity.uxText("$name 2") != null }
            await("badges refreshed") { fixture.requests.count { it == "/api/nav-state" } > badges }
            if (page == Page.ASK) {
                assertSame(draft, root.findViewWithTag<EditText>("ask-input"))
                assertEquals("Unsent local draft", draft!!.text.toString())
                assertTrue(fixture.requests.count { it == "$path/assistant-tasks" } >= 2)
            }
        }
    }

    @Test fun scopedLibraryAndPhoneRecentFinishRefreshAndKeepResultsOnTabSwitch() {
        tab("Library")
        val pull = activity.uxPull()
        val search = pull.findViewWithTag<EditText>("library-search")
        search.setText("Library")
        val capture = "/api/capture-browser/${AndroidUxFixture.ID}"
        await("scoped query") { capture in fixture.requests && activity.uxText("Library 1") != null }
        val first = requireNotNull(activity.uxText("Library 1"))
        tab("Feed")
        activity.uxTab("Library")
        assertSame(first, activity.uxText("Library 1"))
        fixture.failures[capture] = 503
        pull.triggerRefresh()
        await("failed search refresh") { !pull.isRefreshing }
        assertNotNull(activity.uxText("Library 1"))
        fixture.failures.remove(capture)
        fixture.versions[capture] = 2
        pull.triggerRefresh()
        assertNotNull(activity.uxText("Library 1"))
        await("new search results") { !pull.isRefreshing && activity.uxText("Library 2") != null }
        search.setText("")
        fun record(title: String) {
            app.queue().enqueue(JSONObject().put("id", java.util.UUID.randomUUID().toString())
                .put("deviceId", Settings(app).deviceId).put("source", "note")
                .put("capturedAt", java.time.Instant.now().toString()).put("ocrText", title)
                .put("privacy", JSONObject().put("excluded", false)), null)
        }
        record("Phone one")
        pull.findViewWithTag<View>("library-source:phone").performClick()
        await("local phone rows") { activity.uxText("Phone one") != null }
        record("Phone two")
        pull.triggerRefresh()
        assertNotNull(activity.uxText("Phone one"))
        await("phone read complete") { !pull.isRefreshing && activity.uxText("Phone two") != null }
    }

    @Test fun withdrawnDataIsDiscardedAndCannotHydrateOnBack() {
        for ((name, path) in AndroidUxFixture.tabs) {
            tab(name)
            val pull = activity.uxPull()
            fixture.failures[path] = if (name == "Feed" || name == "Goals") 401 else 403
            pull.triggerRefresh()
            await("withdraw $name") { !pull.isRefreshing && activity.uxText("$name 1") == null }
            if (name != "Library") {
                val central = centrals().getValue(Page.valueOf(name.uppercase()))
                central.navigate(AssistantPlugin.WORKBENCH_ROUTE)
                assertTrue(central.back())
                assertNull("No stale cache after withdrawal", activity.uxText("$name 1"))
            }
        }
    }

    private fun centrals(): Map<Page, CentralContent> = ReflectionHelpers.getField(activity, "tabCentrals")

    @Test fun pausedReadCannotPublishAndBackHydratesBeforeTheNextNetworkResult() {
        val feed = centrals().getValue(Page.FEED)
        val path = AndroidUxFixture.FEED
        fixture.versions[path] = 2
        AndroidUxFixture.Hold(path).use { hold ->
            fixture.hold = hold
            activity.uxPull().triggerRefresh()
            await("read held") { hold.started.count == 0L }
            tab("Ideas")
            fixture.versions[path] = 3
            activity.uxTab("Feed")
            assertNotNull(activity.uxText("Feed 1"))
        }
        await("fresh visit replaces interrupted request") { activity.uxText("Feed 3") != null }
        feed.navigate(AssistantPlugin.WORKBENCH_ROUTE)
        fixture.versions[path] = 4
        assertTrue(feed.back())
        assertNotNull("Back is synchronous", activity.uxText("Feed 3"))
        await("cache revalidated") { activity.uxText("Feed 4") != null }
        tab("Ideas")
        feed.assistantRevisionChanged?.invoke("first" to null)
        feed.assistantRevisionChanged?.invoke("next" to null)
        fixture.versions[path] = 5
        activity.uxTab("Feed")
        assertNotNull(activity.uxText("Feed 4"))
        await("hidden revision invalidated") { activity.uxText("Feed 5") != null }
        controller.pause()
        Settings(app).signOut()
        controller.resume()
        assertNull("No frame from the previous session", activity.uxText("Feed 5"))
        assertNull("Hidden Ideas also revoked", root.findViewWithTag<View>("assistant-page:assistant.ideas"))
        await("sign-out removes retained views") { activity.uxText("Feed 5") == null && !activity.uxPull().isEnabled }
        assertNull(root.findViewWithTag<View>("assistant-page:assistant.feed"))
    }

    @Test fun interruptedFirstLoadRetriesOnReturnAndSessionCacheIsBoundToOriginAndGeneration() {
        AndroidUxFixture.Hold(AndroidUxFixture.IDEAS).use { hold ->
            fixture.hold = hold
            activity.uxTab("Ideas")
            await("ideas in flight") { hold.started.count == 0L }
            tab("Feed")
            fixture.versions[AndroidUxFixture.IDEAS] = 2
            activity.uxTab("Ideas")
        }
        await("retry entered a new foreground visit") { activity.uxText("Ideas 2") != null }
        val owner = AssistantPlugin.owner(app)
        val cache = owner.snapshots(fixture.origin, CentralSession.get(app).generation)
        assertNotNull(cache.feed)
        assertNotNull(cache.ideas)
        val next = owner.snapshots(fixture.origin, cache.generation + 1)
        assertNull(cache.feed)
        assertNull(next.ideas)
        assertNotSame(next, owner.snapshots("https://generated.invalid", next.generation))
    }
}
