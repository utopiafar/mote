package dev.mote.collector

import android.content.Intent
import android.os.Looper
import android.view.View
import android.view.WindowManager
import android.widget.EditText
import dev.mote.collector.plugins.AssistantPlugin
import dev.mote.collector.plugins.LibrarySourceFilter
import dev.mote.collector.plugins.SyncPlugin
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

    @Test fun foregroundStreamKeepsIdleTabsQuietAndFiltersPluginReads() {
        val nav = "/api/nav-state"
        val pages = "/api/ui/plugin-pages"
        fun count(path: String) = fixture.requests.count { it == path }
        fun totals() = listOf(nav, pages, AndroidUxFixture.FEED, "/api/events").map(::count)
        val stream = java.util.concurrent.atomic.AtomicReference<java.io.OutputStream>()
        val release = java.util.concurrent.CountDownLatch(1)
        fun send(domain: String) {
            val body = JSONObject().put("revisions", JSONObject().put(domain, 2))
                .put("domains", org.json.JSONArray().put(domain))
            stream.get().apply { write("event: revision\ndata: $body\n\n".toByteArray()); flush() }
        }
        try {
            // The fixture starts with a non-streaming proxy. Reconnect without
            // changing counters so the initial reconciliation is observable.
            await("boot index") { count(pages) > 0 }
            val boot = count(pages)
            fixture.onEvents = { socket ->
                val output = socket.getOutputStream()
                output.write("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n".toByteArray())
                output.write("event: ready\ndata: {\"revisions\":{\"nav\":1,\"assistant-followup\":1,\"plugin-builds\":1}}\n\n".toByteArray())
                output.flush()
                stream.set(output)
                check(release.await(20, java.util.concurrent.TimeUnit.SECONDS))
            }
            await("stream recovery") { stream.get() != null && count(pages) > boot && count(AndroidUxFixture.FEED) >= 2 }
            val idle = totals()
            main.idleFor(Duration.ofMinutes(5))
            send("assistant-followup")
            await("follow-up only") { count(AndroidUxFixture.FEED) == idle[2] + 1 }
            assertEquals(idle.toMutableList().apply { set(2, idle[2] + 1) }, totals())
            send("nav")
            await("navigation hint") { count(nav) == idle[0] + 1 }
            send("plugin-builds")
            await("only the plugin hint reloads the index") { count(pages) == idle[1] + 1 && count(nav) == idle[0] + 2 }
            assertEquals(idle[3], count("/api/events"))
        } finally {
            release.countDown()
        }
    }

    @org.robolectric.annotation.GraphicsMode(org.robolectric.annotation.GraphicsMode.Mode.NATIVE)
    @Test fun narrowBannerWrapsAndSearchFieldHasPanelInsets() {
        val message = "A pending task needs more information. ".repeat(4)
        val banner = dev.mote.collector.ui.MoteComponents.banner(activity, null, message, actionLabel = "Retry")
        val width = activity.moteDp(320)
        banner.measure(View.MeasureSpec.makeMeasureSpec(width, View.MeasureSpec.EXACTLY),
            View.MeasureSpec.makeMeasureSpec(0, View.MeasureSpec.UNSPECIFIED))
        banner.layout(0, 0, width, banner.measuredHeight)
        val text = banner.uxViews().filterIsInstance<android.widget.TextView>().first { it.text.toString() == message }
        assertTrue("Body must wrap, measured width = ${text.width}", text.lineCount > 1)
        assertEquals(0, (0 until text.lineCount).sumOf { text.layout.getEllipsisCount(it) })
        assertEquals(message.length, text.layout.getLineEnd(text.lineCount - 1))
        assertTrue(text.height >= text.layout.height)
        val field = EditText(activity)
        val dialog = MoteDialogBuilder(activity).setField(field).show()
        try {
            val panel = field.parent as View
            assertEquals(activity.moteDp(20), panel.paddingLeft)
            assertEquals(panel.paddingLeft, panel.paddingRight)
        } finally { dialog.dismiss() }
    }

    @Test fun logDetailIsProtectedAndDismissedWhenItsPageIsDestroyed() {
        SupportEvents.runtime(app).screenshotFailure(12345)
        val viewer = Robolectric.buildActivity(LogViewerActivity::class.java).setup()
        val dialog = try {
            val root = viewer.get().window.decorView
            fun label() = root.uxViews().filterIsInstance<android.widget.TextView>()
                .firstOrNull { it.isShown && it.text.toString().endsWith("errorCode=12345") }
            await("generated log entry") { label() != null }
            val row = generateSequence<View>(requireNotNull(label())) { it.parent as? View }.first { it.hasOnClickListeners() }
            assertTrue(row.performClick())
            requireNotNull(org.robolectric.shadows.ShadowDialog.getLatestDialog()).also {
                assertTrue(it.isShowing)
                assertTrue(it.window!!.attributes.flags and WindowManager.LayoutParams.FLAG_SECURE != 0)
            }
        } finally {
            viewer.pause().stop().destroy()
        }
        assertFalse(dialog.isShowing)
    }

    @Test fun newestAnswerScrollUsesActualContentBoundsEvenWithTheBottomSentinel() {
        val scroll = android.widget.ScrollView(activity).apply {
            setPadding(0, 10, 0, 20)
            // ScrollView measures its child with an unconstrained height.
            addView(View(activity).apply { minimumHeight = 2400 }, android.widget.FrameLayout.LayoutParams(-1, -2))
            measure(View.MeasureSpec.makeMeasureSpec(400, View.MeasureSpec.EXACTLY),
                View.MeasureSpec.makeMeasureSpec(700, View.MeasureSpec.EXACTLY))
            layout(0, 0, 400, 700)
        }
        assertEquals(2400, scroll.getChildAt(0).height)
        scroll.restoreBoundedScroll(Int.MAX_VALUE)
        assertEquals(1730, scroll.scrollY)
        scroll.restoreBoundedScroll(210)
        assertEquals(210, scroll.scrollY)
        scroll.restoreBoundedScroll(-1)
        assertEquals(0, scroll.scrollY)
        scroll.removeAllViews()
        scroll.restoreBoundedScroll(Int.MAX_VALUE)
        assertEquals(0, scroll.scrollY)
    }

    @Test fun secondaryTabsKeepTouchSizeAndReportOnlyTheChosenAction() {
        val choices = mutableListOf<String>()
        val tabs = NativeSectionTabs(activity, listOf("one" to "A", "two" to "B"), "audit", { choices += it })
        tabs.select("one")
        val second = tabs.getChildAt(1)
        tabs.measure(View.MeasureSpec.UNSPECIFIED, View.MeasureSpec.UNSPECIFIED)
        assertTrue(second.measuredHeight >= activity.moteDp(MoteTheme.controlHeight))
        assertTrue(second.measuredWidth >= activity.moteDp(MoteTheme.controlHeight))
        assertTrue(second.background is android.graphics.drawable.RippleDrawable)
        assertTrue(second.performClick())
        assertEquals(listOf("two"), choices)
        assertTrue(tabs.getChildAt(0).isSelected)
    }

    @Test fun stylingTheWholePagePreservesTheCompactActionAndItsTouchTarget() {
        val frame = dev.mote.collector.ui.MoteComponents.smallButton(activity, "Send") as android.widget.FrameLayout
        val label = frame.getChildAt(0) as android.widget.Button
        MoteUi.styleTree(frame)
        frame.measure(View.MeasureSpec.UNSPECIFIED, View.MeasureSpec.UNSPECIFIED)
        assertTrue(frame.measuredHeight >= activity.moteDp(48))
        assertTrue(label.measuredHeight >= activity.moteDp(32))
        assertEquals(0, label.paddingTop + label.paddingBottom)
        assertFalse(label.isClickable)
        assertTrue(frame.isClickable)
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
        assertNotNull(activity.uxText(MoteI18n.text("读取失败")))
        fixture.failures.remove(capture)
        fixture.versions[capture] = 2
        pull.triggerRefresh()
        assertNotNull(activity.uxText("Library 1"))
        await("new search results") { !pull.isRefreshing && activity.uxText("Library 2") != null }
        assertNull(activity.uxText("Library 1"))
        assertNull(activity.uxText(MoteI18n.text("读取失败")))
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

    @Test fun scopedRefreshKeepsTheLastCompletePageButWithdrawalRemovesRemoteRowsAndNoteProofs() {
        val capture = "/api/capture-browser/${AndroidUxFixture.ID}"
        val browse = "/api/library/browse"
        val local = JSONObject().put("id", java.util.UUID.randomUUID().toString())
            .put("deviceId", Settings(app).deviceId).put("source", "note")
            .put("capturedAt", java.time.Instant.now().toString()).put("ocrText", "Library local")
            .put("privacy", JSONObject().put("excluded", false))
        app.queue().enqueue(local, null)
        val proof = JSONObject().put("id", local.getString("id")).put("deviceId", local.getString("deviceId"))
            .put("libraryVersion", app.captureLibraryVersion(local, null))
        fun material(id: String) = JSONObject().put("entryType", "material").put("contentAt", AndroidUxFixture.TIME)
            .put("material", JSONObject().put("id", id).put("title", "Library $id").put("revision", "r1"))
        fixture.libraryBrowseItems = JSONArray().put(material("twin").put("noteOriginal", proof)).put(material("separate"))
        val search = LibrarySearchView(activity) {}
        fun refresh() {
            search.reset("Library", "all", "", "", LibrarySourceFilter.All, preserveVisible = true)
            await("scoped reads settled") { !search.loading }
        }
        try {
            refresh()
            val first = search.results()
            val remote = first.captures.single { it.remoteOnly }
            assertEquals("Library 1", remote.item.getString("windowTitle"))
            assertEquals(LibraryCaptureProjection.Remote.READABLE, first.captures.single { it.local != null }.remote)
            assertEquals("separate", first.originals.single().item.getString("id"))

            // The capture detail succeeds, then the material read fails. Don't mix pages.
            fixture.versions[capture] = 2
            fixture.failures[browse] = 503
            refresh()
            assertEquals(MoteI18n.text("读取失败"), search.notice())
            val retained = search.results()
            assertSame(remote.item, retained.captures.single { it.remoteOnly }.item)
            assertSame(first.originals.single(), retained.originals.single())

            fixture.failures[browse] = 403
            refresh()
            assertEquals(MoteI18n.text("已失效"), search.notice())
            assertFalse(search.hasMore)
            assertFalse(search.hasRemoteResults)
            val remaining = search.results()
            assertTrue(remaining.originals.isEmpty())
            assertEquals(local.getString("id"), remaining.captures.single().identity.id)
            assertEquals(LibraryCaptureProjection.Remote.UNKNOWN, remaining.captures.single().remote)
            fixture.failures[browse] = 503
            refresh()
            assertFalse("an outage must not restore withdrawn rows", search.hasRemoteResults)
            assertEquals(LibraryCaptureProjection.Remote.UNKNOWN, search.results().captures.single().remote)

            fixture.failures.remove(browse)
            refresh()
            assertEquals("Library 2", search.results().captures.single { it.remoteOnly }.item.getString("windowTitle"))
            fixture.failures[capture] = 503
            search.reset("different", "all", "", "", LibrarySourceFilter.All, preserveVisible = true)
            assertFalse("a different query starts empty", search.hasRemoteResults)
            await("changed query failed") { !search.loading }
            assertTrue(search.results().captures.isEmpty())
            assertTrue(search.results().originals.isEmpty())
        } finally { search.close() }
    }

    @Test fun scopedWithdrawalStillClearsRetainedRowsWhenAnotherRefreshIsQueued() {
        tab("Library")
        val pull = activity.uxPull()
        val capture = "/api/capture-browser/${AndroidUxFixture.ID}"
        pull.findViewWithTag<EditText>("library-search").setText("Library")
        await("scoped query") { capture in fixture.requests && activity.uxText("Library 1") != null }
        val reads = fixture.requests.count { it == capture }
        fixture.failures[capture] = 410
        AndroidUxFixture.Hold(capture).use { hold ->
            fixture.hold = hold
            pull.triggerRefresh()
            await("withdrawal held") { hold.started.count == 0L }
            tab("Feed")
            activity.uxTab("Library")
            fixture.failures[capture] = 503
            pull.triggerRefresh()
            assertTrue(pull.isRefreshing)
            assertNotNull(activity.uxText("Library 1"))
        }
        await("queued refresh failed") { fixture.requests.count { it == capture } >= reads + 2 && !pull.isRefreshing }
        assertNull(activity.uxText("Library 1"))
        tab("Feed")
        activity.uxTab("Library")
        assertNull("returning must not hydrate withdrawn results", activity.uxText("Library 1"))
    }

    @Test fun signOutDropsScopedResultsWhileTheLibraryTabIsHidden() {
        tab("Library")
        val pull = activity.uxPull()
        val capture = "/api/capture-browser/${AndroidUxFixture.ID}"
        val tag = "library-record:${AndroidUxFixture.ID}"
        pull.findViewWithTag<EditText>("library-search").setText("Library")
        await("scoped query") { capture in fixture.requests && activity.uxText("Library 1") != null }
        fixture.failures[capture] = 503
        pull.triggerRefresh()
        await("retained after outage") { !pull.isRefreshing }
        tab("Feed")
        assertNotNull(pull.findViewWithTag<View>(tag))
        controller.pause()
        Settings(app).signOut()
        controller.resume()
        assertNull("hidden row discarded before tab return", pull.findViewWithTag<View>(tag))
        activity.uxTab("Library")
        assertNull(activity.uxText("Library 1"))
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
