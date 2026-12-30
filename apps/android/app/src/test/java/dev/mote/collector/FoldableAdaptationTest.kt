package dev.mote.collector

import android.app.Activity
import android.content.ComponentName
import android.content.Intent
import android.content.pm.ActivityInfo
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.graphics.Insets
import android.graphics.Rect
import android.os.Bundle
import android.os.Looper
import android.os.Parcel
import android.view.DisplayCutout
import android.view.View
import android.view.ViewGroup
import android.view.WindowInsets
import android.webkit.WebBackForwardList
import android.webkit.WebHistoryItem
import android.webkit.WebView
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.Implementation
import org.robolectric.annotation.Implements
import org.robolectric.annotation.LooperMode
import org.robolectric.shadows.ShadowWebView
import java.time.Duration
import java.util.function.Consumer

/**
 * TDD & regression contract for foldable, multi-size, cutout, IME, and state-retention
 * adaptation across Mote's native Android surfaces.
 */
@RunWith(RobolectricTestRunner::class)
@Config(application = MoteApplication::class, shadows = [AssistantHostApplicationShadow::class, AssistantHostSecretBoxShadow::class, FoldableRestoringWebViewShadow::class], sdk = [35])
@LooperMode(LooperMode.Mode.PAUSED)
class FoldableAdaptationTest {
    private val app get() = RuntimeEnvironment.getApplication() as MoteApplication
    private val main get() = shadowOf(Looper.getMainLooper())
    private var transport: dev.mote.collector.plugins.SyncPlugin? = null

    private val authoredNav = """
        {"schemaVersion":1,"items":[
          {"id":"chat","label":"聊天","group":"daily","order":10,"icon":"message-circle","packageId":"mote.ask"},
          {"id":"feed","label":"动态","group":"daily","order":20,"icon":"newspaper","packageId":"mote.assistant"},
          {"id":"ideas","label":"点子","group":"daily","order":30,"icon":"lightbulb","packageId":"mote.assistant","badge":"ideas"},
          {"id":"goals","label":"目标","group":"daily","order":40,"icon":"square-check","packageId":"mote.assistant"},
          {"id":"library","label":"资料库","group":"daily","order":50,"icon":"layout-grid","packageId":"mote.library"},
          {"id":"memory","label":"记忆","group":"manage","order":10,"icon":"brain","packageId":"mote.assistant"},
          {"id":"connections","label":"连接","group":"manage","order":20,"icon":"plug","packageId":"mote.connections","badge":"connections"},
          {"id":"settings","label":"设置","group":"manage","order":30,"icon":"sliders-horizontal","packageId":"mote.system"}
        ]}
    """.trimIndent()

    @Before fun setUp() {
        MoteI18n.initialize(app)
        if (runCatching { NativeUiPacks.registry.theme() }.isFailure) NativeUiPacks.initialize(app)
        LocalDataFormat.requireCurrent(app)
        transport = dev.mote.collector.plugins.SyncPlugin.start(app, app.pluginHost)
    }

    @org.junit.After fun tearDown() {
        AdaptiveWindowMetrics.testFoldingFeaturesProvider = null
        androidx.window.extensions.WindowExtensionsProvider.testExtensions = null
        FoldableRestoringWebViewShadow.fakeRestoredUrl = null
        main.idle()
        transport?.close()
        transport = null
        app.pluginHost.quit()
    }

    private fun catalog() = MoteNavCatalog.parse(authoredNav)

    private fun allViews(root: View): List<View> = buildList {
        add(root)
        if (root is ViewGroup) {
            for (i in 0 until root.childCount) addAll(allViews(root.getChildAt(i)))
        }
    }

    private fun await(label: String, ready: () -> Boolean) {
        val deadline = System.nanoTime() + Duration.ofSeconds(10).toNanos()
        while (!ready() && System.nanoTime() < deadline) {
            main.idleFor(Duration.ofMillis(30))
            Thread.sleep(10)
        }
        assertTrue(label, ready())
    }

    // --- Healthy Controls (must PASS both before and after production changes) ---

    @Config(qualifiers = "w411dp-h914dp-420dpi", sdk = [35])
    @Test fun compactPhoneControlKeepsBottomTabBarAndDockedIme() {
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        val shell = NativeAppShell(activity).apply { moteInsets() }
        val content = View(activity)
        val tabs = MoteTabBar(activity) {}
        tabs.render(catalog().daily(), NavBadges(ideas = 3), "chat")
        shell.content(content)
        shell.navigation(tabs)
        val width = activity.moteDp(411)
        val height = activity.moteDp(914)
        shell.dispatchApplyWindowInsets(
            WindowInsets.Builder()
                .setInsets(WindowInsets.Type.systemBars(), Insets.of(0, 84, 0, 56))
                .setInsets(WindowInsets.Type.ime(), Insets.of(0, 0, 0, 720))
                .build()
        )
        shell.measure(View.MeasureSpec.makeMeasureSpec(width, View.MeasureSpec.EXACTLY), View.MeasureSpec.makeMeasureSpec(height, View.MeasureSpec.EXACTLY))
        shell.layout(0, 0, width, height)

        assertEquals("Compact phone keeps vertical shell", LinearLayout.VERTICAL, shell.orientation)
        assertEquals("Bottom tabs stay docked at window bottom", height, tabs.bottom)
        assertTrue("Bottom tabs span full compact width", tabs.width == width)
        val contentBottom = (content.parent as View).top + content.bottom
        assertEquals("Content yields cleanly to IME top", height - 720, contentBottom)
    }

    @Config(qualifiers = "w360dp-h640dp-480dpi", sdk = [35])
    @Test fun shortPhoneControlKeepsAllFiveCompactTabsVisible() {
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        val shell = NativeAppShell(activity).apply { moteInsets() }
        val tabs = MoteTabBar(activity) {}
        tabs.render(catalog().daily(), NavBadges(), "library")
        shell.content(View(activity))
        shell.navigation(tabs)
        val width = activity.moteDp(360)
        val height = activity.moteDp(640)
        shell.measure(View.MeasureSpec.makeMeasureSpec(width, View.MeasureSpec.EXACTLY), View.MeasureSpec.makeMeasureSpec(height, View.MeasureSpec.EXACTLY))
        shell.layout(0, 0, width, height)

        assertEquals(LinearLayout.VERTICAL, shell.orientation)
        assertEquals(height, tabs.bottom)
        for (id in listOf("chat", "feed", "ideas", "goals", "library")) {
            val tab = tabs.findViewWithTag<View>("local-tab:$id")
            assertNotNull("Tab $id present on short phone", tab)
            assertTrue("Tab $id has positive width", tab!!.width > 0)
            assertTrue("Tab $id has positive height", tab.height > 0)
        }
    }

    // --- Foldable & Adaptive Contract Tests (expected to FAIL before production edits) ---

    @Test fun localeAndAppearanceWrappersDoNotFreezeWindowDimensions() {
        val baseConfig = Configuration(app.resources.configuration).apply {
            screenWidthDp = 443
            screenHeightDp = 994
            smallestScreenWidthDp = 443
            orientation = Configuration.ORIENTATION_PORTRAIT
        }
        val base = app.createConfigurationContext(baseConfig)
        val wrapped = MoteAppearance.wrap(MoteI18n.wrap(base))
        // When a folded display expands, an Activity's configuration override must NOT
        // pin stale screenWidthDp/screenHeightDp from attachBaseContext time.
        val unfolded = Configuration(wrapped.resources.configuration).apply {
            screenWidthDp = 851
            screenHeightDp = 882
            smallestScreenWidthDp = 851
        }
        // Check that MoteI18n.wrap / MoteAppearance.wrap do not freeze screenWidthDp when applied to a new config context.
        val rewrapped = MoteAppearance.wrap(MoteI18n.wrap(app.createConfigurationContext(unfolded)))
        assertEquals(851, rewrapped.resources.configuration.screenWidthDp)

        // Direct reflection check on Activity's base context override configuration:
        // createConfigurationContext(fullCopy) freezes screenWidthDp in override config.
        val controller = Robolectric.buildActivity(StartUsingActivity::class.java).setup()
        val activity = controller.get()
        val nextConfig = Configuration(activity.resources.configuration).apply {
            screenWidthDp = 851
            screenHeightDp = 882
            smallestScreenWidthDp = 851
            orientation = Configuration.ORIENTATION_LANDSCAPE
        }
        activity.onConfigurationChanged(nextConfig)
        assertEquals("Activity resources must reflect live unfolded screenWidthDp", 851, activity.resources.configuration.screenWidthDp)
        assertEquals("Activity resources must reflect live unfolded screenHeightDp", 882, activity.resources.configuration.screenHeightDp)
        controller.pause().stop().destroy()
    }

    @Test fun manifestHandlesFoldableConfigurationChangesWithoutRecreation() {
        val pm = app.packageManager
        val required = ActivityInfo.CONFIG_ORIENTATION or
            ActivityInfo.CONFIG_SCREEN_SIZE or
            ActivityInfo.CONFIG_SMALLEST_SCREEN_SIZE or
            ActivityInfo.CONFIG_SCREEN_LAYOUT
        val activities = listOf(
            MainActivity::class.java,
            CentralPluginWebActivity::class.java,
            RecordEditorActivity::class.java,
            MicrophoneRecordEditorActivity::class.java,
            ShareRecordActivity::class.java,
            ConnectionActivity::class.java,
            StartUsingActivity::class.java,
            SourcesActivity::class.java,
            CaptureStatusActivity::class.java,
            CaptureRecordsActivity::class.java,
            CentralActivity::class.java,
        )
        for (cls in activities) {
            val info = pm.getActivityInfo(ComponentName(app, cls), PackageManager.GET_META_DATA)
            val missing = required and info.configChanges.inv()
            assertEquals(
                "${cls.simpleName} must declare orientation|screenSize|smallestScreenSize|screenLayout in configChanges (missing=0x${missing.toString(16)})",
                0,
                missing,
            )
        }
    }

    @Config(qualifiers = "w443dp-h994dp-390dpi", sdk = [35])
    @Test fun unfoldedWideShellTransitionsMoteTabBarToLeadingSidebarAndBackToBottomBar() {
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        val shell = NativeAppShell(activity).apply { moteInsets() }
        val page = View(activity)
        val tabs = MoteTabBar(activity) {}
        tabs.render(catalog().daily(), NavBadges(ideas = 4, library = true), "ideas")
        shell.content(page)
        shell.navigation(tabs)

        // 1. Folded outer display (443dp x 994dp) -> bottom tab bar
        val foldedW = activity.moteDp(443)
        val foldedH = activity.moteDp(994)
        shell.measure(View.MeasureSpec.makeMeasureSpec(foldedW, View.MeasureSpec.EXACTLY), View.MeasureSpec.makeMeasureSpec(foldedH, View.MeasureSpec.EXACTLY))
        shell.layout(0, 0, foldedW, foldedH)
        assertEquals(LinearLayout.VERTICAL, shell.orientation)
        assertEquals(foldedH, tabs.bottom)

        // 2. Unfold to expanded inner display (851dp x 882dp) -> leading sidebar
        val unfoldedConfig = Configuration(activity.resources.configuration).apply {
            screenWidthDp = 851
            screenHeightDp = 882
            smallestScreenWidthDp = 851
        }
        @Suppress("DEPRECATION")
        activity.resources.updateConfiguration(unfoldedConfig, activity.resources.displayMetrics)
        shell.refreshLayout()
        val unfoldedW = activity.moteDp(851)
        val unfoldedH = activity.moteDp(882)
        shell.measure(View.MeasureSpec.makeMeasureSpec(unfoldedW, View.MeasureSpec.EXACTLY), View.MeasureSpec.makeMeasureSpec(unfoldedH, View.MeasureSpec.EXACTLY))
        shell.layout(0, 0, unfoldedW, unfoldedH)

        assertEquals("Unfolded shell switches to horizontal nav+content", LinearLayout.HORIZONTAL, shell.orientation)
        assertEquals("Leading sidebar attaches to start edge", 0, tabs.left)
        assertEquals("Leading sidebar spans full height", unfoldedH, tabs.height)
        assertTrue("Sidebar uses reasonable width (<= 240dp)", tabs.width in activity.moteDp(72)..activity.moteDp(240))
        val contentColumn = page.parent as View
        assertTrue("Content starts after sidebar", contentColumn.left >= tabs.right)
        assertTrue("Selection preserved across unfold", tabs.findViewWithTag<View>("local-tab:ideas")!!.isSelected)
        assertEquals("4", tabs.findViewWithTag<TextView>("local-tab-badge:ideas")!!.text.toString())

        // 3. Refold back to compact outer display (443dp x 994dp) -> bottom tab bar
        val refoldedConfig = Configuration(activity.resources.configuration).apply {
            screenWidthDp = 443
            screenHeightDp = 994
            smallestScreenWidthDp = 443
        }
        @Suppress("DEPRECATION")
        activity.resources.updateConfiguration(refoldedConfig, activity.resources.displayMetrics)
        shell.refreshLayout()
        shell.measure(View.MeasureSpec.makeMeasureSpec(foldedW, View.MeasureSpec.EXACTLY), View.MeasureSpec.makeMeasureSpec(foldedH, View.MeasureSpec.EXACTLY))
        shell.layout(0, 0, foldedW, foldedH)

        assertEquals("Refolded shell restores vertical layout", LinearLayout.VERTICAL, shell.orientation)
        assertEquals("Refolded tab bar returns to bottom", foldedH, tabs.bottom)
        assertTrue("Selection preserved across refold", tabs.findViewWithTag<View>("local-tab:ideas")!!.isSelected)
    }

    @Config(qualifiers = "w851dp-h882dp-390dpi", sdk = [35])
    @Test fun displayCutoutInsetsAreAppliedInLandscapeAndUnfoldedShell() {
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        val shell = NativeAppShell(activity).apply { moteInsets() }
        val page = View(activity)
        shell.content(page)
        val width = activity.moteDp(851)
        val height = activity.moteDp(882)
        val cutoutLeft = 96
        val cutout = DisplayCutout(
            Insets.of(cutoutLeft, 0, 0, 0),
            Rect(0, 200, cutoutLeft, 360),
            null, null, null,
        )
        shell.dispatchApplyWindowInsets(
            WindowInsets.Builder()
                .setInsets(WindowInsets.Type.systemBars(), Insets.of(0, 64, 0, 48))
                .setInsets(WindowInsets.Type.displayCutout(), Insets.of(cutoutLeft, 0, 0, 0))
                .setDisplayCutout(cutout)
                .build()
        )
        shell.measure(View.MeasureSpec.makeMeasureSpec(width, View.MeasureSpec.EXACTLY), View.MeasureSpec.makeMeasureSpec(height, View.MeasureSpec.EXACTLY))
        shell.layout(0, 0, width, height)

        val column = page.parent as View
        assertTrue("Content must clear left display cutout ($cutoutLeft px), actual left=${column.left}", column.left >= cutoutLeft)
    }

    @Config(qualifiers = "w851dp-h882dp-390dpi", sdk = [35])
    @Test fun wideDetailPageConstrainsReadableContentWidth() {
        val controller = Robolectric.buildActivity(StartUsingActivity::class.java).setup()
        try {
            val activity = controller.get()
            val decor = activity.window.decorView
            val width = activity.moteDp(851)
            val height = activity.moteDp(882)
            decor.measure(View.MeasureSpec.makeMeasureSpec(width, View.MeasureSpec.EXACTLY), View.MeasureSpec.makeMeasureSpec(height, View.MeasureSpec.EXACTLY))
            decor.layout(0, 0, width, height)

            val heading = allViews(decor).filterIsInstance<TextView>().first { it.text.toString() == MoteI18n.text("先准备你的资料库") }
            val maxReadablePx = activity.moteDp(760)
            assertTrue(
                "Wide detail page must constrain readable width (<= $maxReadablePx px), actual=${heading.width} px (window=$width px)",
                heading.width <= maxReadablePx,
            )
            val loc = IntArray(2)
            heading.getLocationInWindow(loc)
            assertTrue("Constrained wide content should be horizontally centered (left=${loc[0]})", loc[0] >= activity.moteDp(40))
        } finally {
            controller.pause().stop().destroy()
        }
    }

    @Config(qualifiers = "w443dp-h994dp-390dpi", sdk = [35])
    @Test fun localChatUnsentDraftSurvivesMainActivityRecreation() {
        val controller = Robolectric.buildActivity(MainActivity::class.java, Intent(app, MainActivity::class.java).putExtra("page", "ASK")).setup()
        try {
            await("local chat input mounted") {
                controller.get().window.decorView.findViewWithTag<EditText>("ask-input") != null
            }
            val input = controller.get().window.decorView.findViewWithTag<EditText>("ask-input")!!
            input.setText("Foldable unsent local draft")
            input.setSelection(9, 15)

            controller.recreate()
            await("recreated local chat input mounted") {
                controller.get().window.decorView.findViewWithTag<EditText>("ask-input") != null
            }
            val restored = controller.get().window.decorView.findViewWithTag<EditText>("ask-input")!!
            assertEquals("Unsent local chat draft must survive recreation", "Foldable unsent local draft", restored.text.toString())
        } finally {
            controller.pause().stop().destroy()
        }
    }

    @Config(qualifiers = "w443dp-h994dp-390dpi", sdk = [35])
    @Test fun recordEditorPreservesDescriptionDisclosureAcrossRecreation() {
        val controller = Robolectric.buildActivity(RecordEditorActivity::class.java).setup()
        try {
            await("record editor ready") {
                val root = controller.get().window.decorView
                allViews(root).filterIsInstance<EditText>().any { it.isEnabled && it.tag == null }
            }
            val activity = controller.get()
            val noteField = allViews(activity.window.decorView).filterIsInstance<EditText>().first { it.tag == null }
            noteField.setText("Foldable record note body")
            val toggle = activity.window.decorView.findViewWithTag<View>("record-describe-toggle")!!
            toggle.performClick()
            val descField = activity.window.decorView.findViewWithTag<EditText>("record-description")!!
            assertEquals(View.VISIBLE, descField.visibility)
            descField.setText("Extra context note")

            controller.recreate()
            await("recreated record editor ready") {
                val root = controller.get().window.decorView
                allViews(root).filterIsInstance<EditText>().any { it.isEnabled && it.tag == null }
            }
            val restoredDesc = controller.get().window.decorView.findViewWithTag<EditText>("record-description")!!
            assertEquals("Description disclosure must remain expanded after recreation", View.VISIBLE, restoredDesc.visibility)
            assertEquals("Extra context note", restoredDesc.text.toString())
        } finally {
            controller.pause().stop().destroy()
        }
    }

    @Config(qualifiers = "w443dp-h994dp-390dpi", sdk = [35])
    @Test fun startUsingActivityPreservesDisclosureAcrossRecreation() {
        val controller = Robolectric.buildActivity(StartUsingActivity::class.java).setup()
        try {
            val activity = controller.get()
            val toggle = allViews(activity.window.decorView).filterIsInstance<TextView>()
                .first { it.text.toString() == MoteI18n.text("查看安装提示词") }
            val promptBefore = allViews(activity.window.decorView).filterIsInstance<TextView>()
                .first { it.text.toString() == StartUsingActivity.INSTALL_PROMPT }
            assertEquals(View.GONE, promptBefore.visibility)
            toggle.performClick()
            assertEquals(View.VISIBLE, promptBefore.visibility)

            controller.recreate()
            val promptAfter = allViews(controller.get().window.decorView).filterIsInstance<TextView>()
                .first { it.text.toString() == StartUsingActivity.INSTALL_PROMPT }
            assertEquals("Install prompt disclosure must survive recreation", View.VISIBLE, promptAfter.visibility)
        } finally {
            controller.pause().stop().destroy()
        }
    }

    @Config(qualifiers = "w851dp-h400dp-390dpi", sdk = [35])
    @Test fun captureStatusSheetIsScrollableOnShortLandscapeAndConstrainedOnWideDisplay() {
        val controller = Robolectric.buildActivity(CaptureStatusActivity::class.java).setup()
        try {
            val activity = controller.get()
            val decor = activity.window.decorView
            val width = activity.moteDp(851)
            val height = activity.moteDp(400)
            decor.measure(View.MeasureSpec.makeMeasureSpec(width, View.MeasureSpec.EXACTLY), View.MeasureSpec.makeMeasureSpec(height, View.MeasureSpec.EXACTLY))
            decor.layout(0, 0, width, height)

            val panel = decor.findViewWithTag<View>("capture-status-panel")!!
            val hasScroll = allViews(panel).any { it is ScrollView }
            assertTrue("CaptureStatus panel must scroll on short landscape height ($height px)", hasScroll)
            assertTrue(
                "CaptureStatus panel must constrain width on wide display (<= 600dp), actual=${panel.width} px",
                panel.width <= activity.moteDp(600),
            )
        } finally {
            controller.pause().stop().destroy()
        }
    }

    @Test fun windowClassificationMatrixCoversCompactMediumShortLandscapeAndExpanded() {
        val compact = AdaptiveWindowState.classify(widthPx = 1080, heightPx = 2400, density = 2.625f)
        assertEquals(WindowWidthClass.COMPACT, compact.widthClass)
        assertEquals(NavigationChromeMode.BOTTOM_BAR, compact.navigationMode)
        assertEquals(FoldPosture.FLAT, compact.posture)

        val shortPhone = AdaptiveWindowState.classify(widthPx = 1080, heightPx = 1920, density = 3.0f)
        assertEquals(WindowWidthClass.COMPACT, shortPhone.widthClass)
        assertEquals(NavigationChromeMode.BOTTOM_BAR, shortPhone.navigationMode)

        val medium = AdaptiveWindowState.classify(widthPx = 1700, heightPx = 2200, density = 2.5f)
        assertEquals(WindowWidthClass.MEDIUM, medium.widthClass)
        assertEquals(NavigationChromeMode.RAIL, medium.navigationMode)

        val shortLandscape = AdaptiveWindowState.classify(widthPx = 2128, heightPx = 975, density = 2.5f)
        assertEquals(WindowWidthClass.EXPANDED, shortLandscape.widthClass)
        assertEquals(WindowHeightClass.COMPACT, shortLandscape.heightClass)
        assertEquals(NavigationChromeMode.RAIL, shortLandscape.navigationMode)

        val flatFold = FoldingFeatureInfo(
            bounds = Rect(1038, 0, 1038, 2152),
            orientation = HingeOrientation.VERTICAL,
            isSeparating = false,
            occludes = false,
        )
        val expanded = AdaptiveWindowState.classify(
            widthPx = 2076,
            heightPx = 2152,
            density = 2.4375f,
            foldingFeatures = listOf(flatFold),
        )
        assertEquals(WindowWidthClass.EXPANDED, expanded.widthClass)
        assertEquals(NavigationChromeMode.SIDEBAR, expanded.navigationMode)
        assertEquals(FoldPosture.FLAT, expanded.posture)
        assertNull("Flat non-separating fold must not force artificial hinge gap", expanded.separatingHinge)
    }

    @Config(qualifiers = "w851dp-h882dp-390dpi", sdk = [35])
    @Test fun bookPostureVerticalSeparatingHingeSplitsShellAndTwoPaneWithoutOverlap() {
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        val width = 2076
        val height = 2152
        val hingeLeft = 1030
        val hingeRight = 1046
        AdaptiveWindowMetrics.testFoldingFeaturesProvider = {
            listOf(
                FoldingFeatureInfo(
                    bounds = Rect(hingeLeft, 0, hingeRight, height),
                    orientation = HingeOrientation.VERTICAL,
                    isSeparating = true,
                    occludes = true,
                )
            )
        }

        val shell = NativeAppShell(activity).apply { moteInsets() }
        val page = View(activity)
        val tabs = MoteTabBar(activity) {}
        tabs.render(catalog().daily(), NavBadges(), "chat")
        shell.content(page)
        shell.navigation(tabs)
        shell.measure(View.MeasureSpec.makeMeasureSpec(width, View.MeasureSpec.EXACTLY), View.MeasureSpec.makeMeasureSpec(height, View.MeasureSpec.EXACTLY))
        shell.layout(0, 0, width, height)

        assertEquals(LinearLayout.HORIZONTAL, shell.orientation)
        assertTrue("Leading nav must stay left of vertical separating hinge (${tabs.right} <= $hingeLeft)", tabs.right <= hingeLeft)
        val column = page.parent as View
        assertTrue("Content column must start strictly after vertical separating hinge (${column.left} >= $hingeRight)", column.left >= hingeRight)

        val leftPane = View(activity)
        val rightPane = View(activity)
        val twoPane = AdaptiveTwoPaneLayout(activity, leftPane, rightPane, minPaneDp = 280)
        twoPane.measure(View.MeasureSpec.makeMeasureSpec(width, View.MeasureSpec.EXACTLY), View.MeasureSpec.makeMeasureSpec(height, View.MeasureSpec.EXACTLY))
        twoPane.layout(0, 0, width, height)

        assertEquals("Two-pane must lay out horizontally across vertical hinge", LinearLayout.HORIZONTAL, twoPane.orientation)
        assertTrue("Primary pane clears hinge left (${leftPane.right} <= $hingeLeft)", leftPane.right <= hingeLeft)
        assertTrue("Secondary pane clears hinge right (${rightPane.left} >= $hingeRight)", rightPane.left >= hingeRight)
    }

    @Config(qualifiers = "w882dp-h851dp-390dpi", sdk = [35])
    @Test fun tabletopPostureHorizontalSeparatingHingeSplitsComposerAndYieldsToIme() {
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        val width = 2152
        val height = 2076
        val hingeTop = 1030
        val hingeBottom = 1046
        AdaptiveWindowMetrics.testFoldingFeaturesProvider = {
            listOf(
                FoldingFeatureInfo(
                    bounds = Rect(0, hingeTop, width, hingeBottom),
                    orientation = HingeOrientation.HORIZONTAL,
                    isSeparating = true,
                    occludes = true,
                )
            )
        }

        val shell = NativeAppShell(activity).apply { moteInsets() }
        val content = View(activity)
        val composer = View(activity).apply {
            minimumHeight = activity.moteDp(64)
            layoutParams = LinearLayout.LayoutParams(-1, activity.moteDp(64))
        }
        shell.content(content)
        shell.footer(composer)
        shell.dispatchApplyWindowInsets(
            WindowInsets.Builder()
                .setInsets(WindowInsets.Type.systemBars(), Insets.of(0, 0, 0, 0))
                .build()
        )
        shell.measure(View.MeasureSpec.makeMeasureSpec(width, View.MeasureSpec.EXACTLY), View.MeasureSpec.makeMeasureSpec(height, View.MeasureSpec.EXACTLY))
        shell.layout(0, 0, width, height)

        val columnTop = (content.parent as View).top
        val contentBottom = columnTop + content.bottom
        val composerTop = columnTop + composer.top
        assertTrue("Tabletop content stays above horizontal hinge ($contentBottom <= $hingeTop)", contentBottom <= hingeTop)
        assertTrue("Tabletop footer/composer sits below horizontal hinge ($composerTop >= $hingeBottom)", composerTop >= hingeBottom)

        // When IME opens, keyboard inset must take priority and collapse the tabletop hinge spacer.
        val imeHeight = 760
        shell.dispatchApplyWindowInsets(
            WindowInsets.Builder()
                .setInsets(WindowInsets.Type.systemBars(), Insets.of(0, 0, 0, 0))
                .setInsets(WindowInsets.Type.ime(), Insets.of(0, 0, 0, imeHeight))
                .build()
        )
        shell.measure(View.MeasureSpec.makeMeasureSpec(width, View.MeasureSpec.EXACTLY), View.MeasureSpec.makeMeasureSpec(height, View.MeasureSpec.EXACTLY))
        shell.layout(0, 0, width, height)

        val spacer = shell.findViewWithTag<View>("shell-tabletop-hinge-spacer")!!
        assertEquals("Tabletop spacer must collapse when IME is open", View.GONE, spacer.visibility)
        val composerBottomWithIme = (composer.parent as View).top + composer.bottom
        assertEquals("Composer stays cleanly above IME without double-padding", height - imeHeight, composerBottomWithIme)
    }

    @Config(qualifiers = "w443dp-h994dp-390dpi", sdk = [35])
    @Test fun liveFoldUnfoldRefoldPreservesMainActivityInstanceRouteAndUnsentDraft() {
        val controller = Robolectric.buildActivity(MainActivity::class.java, Intent(app, MainActivity::class.java).putExtra("page", "ASK")).setup()
        try {
            val activity = controller.get()
            await("local chat input mounted") {
                activity.window.decorView.findViewWithTag<EditText>("ask-input") != null
            }
            val input = activity.window.decorView.findViewWithTag<EditText>("ask-input")!!
            input.setText("Live fold transition draft")
            input.setSelection(5, 9)

            val shell = allViews(activity.window.decorView).filterIsInstance<NativeAppShell>().first()
            val tabBar = activity.window.decorView.findViewWithTag<MoteTabBar>("local-tab-bar")!!
            assertEquals(LinearLayout.VERTICAL, shell.orientation)

            // Live unfold to 851x882dp (Pixel 9 Pro Fold inner display)
            val unfolded = Configuration(activity.resources.configuration).apply {
                screenWidthDp = 851
                screenHeightDp = 882
                smallestScreenWidthDp = 851
                orientation = Configuration.ORIENTATION_LANDSCAPE
            }
            activity.onConfigurationChanged(unfolded)
            main.idle()

            assertSame("Live unfold must keep exact same Activity instance", activity, controller.get())
            assertSame("Live unfold must keep exact same EditText instance", input, activity.window.decorView.findViewWithTag<EditText>("ask-input"))
            assertEquals("Live fold transition draft", input.text.toString())
            assertEquals(5, input.selectionStart)
            assertEquals(9, input.selectionEnd)
            assertEquals("Unfolded shell transitions to horizontal sidebar", LinearLayout.HORIZONTAL, shell.orientation)
            assertEquals(NavigationChromeMode.SIDEBAR, activity.currentAdaptiveWindowState().navigationMode)
            assertNotNull("Expanded sidebar exposes manage entries directly", tabBar.findViewWithTag<View>("sidebar-manage:settings"))

            // Live refold back to 443x994dp (outer display)
            val refolded = Configuration(activity.resources.configuration).apply {
                screenWidthDp = 443
                screenHeightDp = 994
                smallestScreenWidthDp = 443
                orientation = Configuration.ORIENTATION_PORTRAIT
            }
            activity.onConfigurationChanged(refolded)
            main.idle()

            assertSame(input, activity.window.decorView.findViewWithTag<EditText>("ask-input"))
            assertEquals("Live fold transition draft", input.text.toString())
            assertEquals("Refolded shell returns to vertical bottom bar", LinearLayout.VERTICAL, shell.orientation)
            assertEquals(NavigationChromeMode.BOTTOM_BAR, activity.currentAdaptiveWindowState().navigationMode)
        } finally {
            controller.pause().stop().destroy()
        }
    }

    @Config(qualifiers = "w851dp-h882dp-mdpi", sdk = [35])
    @Test fun centralPluginViewportUsesFullSafeWidthAcrossNonSeparatingCreaseAndIme() {
        exercisePluginViewport("mobile", HingeOrientation.VERTICAL, separating = false)
    }

    @Config(qualifiers = "w851dp-h882dp-mdpi", sdk = [35])
    @Test fun centralPluginViewportAvoidsBookHingeAndExpandsInPlace() {
        exercisePluginViewport("mobile", HingeOrientation.VERTICAL, separating = true)
    }

    @Config(qualifiers = "w851dp-h882dp-mdpi", sdk = [35])
    @Test fun centralPluginViewportAvoidsTabletopHingeInWorkspaceAndExpandsInPlace() {
        exercisePluginViewport("shell", HingeOrientation.HORIZONTAL, separating = true)
    }

    // Web content sees one continuous viewport. Check its allocated window coordinates,
    // including the native header and system insets, without prescribing which side wins.
    private fun exercisePluginViewport(mode: String, orientation: HingeOrientation, separating: Boolean) {
        val origin = "http://127.0.0.1:48080"
        Settings(app).saveConnection(
            server = origin, token = "synthetic-fold-token-0123456789abcdef", deviceName = "Fold Test", debugHttp = true,
        )
        val route = "#/climate-map"
        val intent = Intent(app, CentralPluginWebActivity::class.java)
            .putExtra("route", route)
            .putExtra("title", "Climate Map")
            .putExtra("embed_mode", mode)
            .putExtra("ready_url", "$origin/$route")
        var features = emptyList<FoldingFeatureInfo>()
        AdaptiveWindowMetrics.testFoldingFeaturesProvider = { features }
        val controller = Robolectric.buildActivity(CentralPluginWebActivity::class.java, intent).setup()
        try {
            val activity = controller.get()
            main.idle()
            val content = requireNotNull(activity.findViewById<ViewGroup>(android.R.id.content))
            val root = requireNotNull(content.getChildAt(0))
            fun browser() = allViews(content).filterIsInstance<WebView>().single()
            val web = browser()
            val initialUrl = requireNotNull(shadowOf(web).lastLoadedUrl)
            assertEquals("$origin/$route", initialUrl.substringBefore('?'))
            assertTrue(initialUrl, initialUrl.contains("embed=$mode"))
            val state = activity.currentAdaptiveWindowState()
            val width = state.widthPx
            val height = state.heightPx
            val bars = Insets.of(18, 30, 22, 20)
            val bounds = when (orientation) {
                HingeOrientation.VERTICAL -> Rect(width / 2 - 12, 0, width / 2 + 12, height)
                HingeOrientation.HORIZONTAL -> Rect(0, height / 2 - 12, width, height / 2 + 12)
            }
            val feature = FoldingFeatureInfo(bounds, orientation, isSeparating = separating, occludes = separating)

            fun layout(fold: FoldingFeatureInfo?, keyboard: Int = 0): Rect {
                features = listOfNotNull(fold)
                activity.dispatchAdaptiveWindowState()
                main.idle()
                assertEquals(fold?.takeIf { it.isSeparating }, activity.currentAdaptiveWindowState().separatingHinge)
                root.dispatchApplyWindowInsets(WindowInsets.Builder()
                    .setInsets(WindowInsets.Type.systemBars(), bars)
                    .setInsets(WindowInsets.Type.ime(), Insets.of(0, 0, 0, keyboard))
                    .build())
                root.measure(
                    View.MeasureSpec.makeMeasureSpec(width, View.MeasureSpec.EXACTLY),
                    View.MeasureSpec.makeMeasureSpec(height, View.MeasureSpec.EXACTLY),
                )
                root.layout(0, 0, width, height)
                assertSame(web, browser())
                assertEquals(initialUrl, shadowOf(web).lastLoadedUrl)
                // Robolectric's WebView provider reports 0 x 0 even with exact specs.
                // Measure the real host's content box allocated to its fill-parent child.
                val host = web.parent as ViewGroup
                val params = web.layoutParams as ViewGroup.MarginLayoutParams
                assertEquals(ViewGroup.LayoutParams.MATCH_PARENT, params.width)
                assertEquals(ViewGroup.LayoutParams.MATCH_PARENT, params.height)
                val originInWindow = IntArray(2).also { root.getLocationInWindow(it) }
                val position = IntArray(2).also { host.getLocationInWindow(it) }
                val rect = Rect(
                    host.paddingLeft + params.leftMargin, host.paddingTop + params.topMargin,
                    host.width - host.paddingRight - params.rightMargin, host.height - host.paddingBottom - params.bottomMargin,
                )
                rect.offset(position[0], position[1])
                val safe = Rect(bars.left, bars.top, width - bars.right, height - maxOf(bars.bottom, keyboard))
                safe.offset(originInWindow[0], originInWindow[1])
                assertTrue("Usable plugin viewport inside bars and IME: $rect vs $safe",
                    web.isShown && rect.width() >= activity.moteDp(280) && rect.height() >= activity.moteDp(180) && safe.contains(rect))
                return rect
            }

            val flat = layout(null)
            assertEquals(width - bars.left - bars.right, flat.width())
            assertTrue("Fixture hinge must cross the flat viewport", Rect.intersects(flat, bounds))
            val folded = layout(feature)
            val typing = layout(feature, keyboard = 160)
            assertEquals("Flat posture reclaims the whole viewport", flat, layout(null))
            if (separating) {
                for (rect in listOf(folded, typing)) {
                    assertFalse("$mode WebView allocation $rect straddles the $orientation hinge $bounds", Rect.intersects(rect, bounds))
                }
            } else {
                assertEquals("A crease alone must not reserve a pane", flat, folded)
                assertEquals(flat.width(), typing.width())
                assertEquals(flat.bottom - (160 - bars.bottom), typing.bottom)
            }
        } finally {
            controller.pause().stop().destroy()
        }
    }

    @Config(qualifiers = "w443dp-h994dp-390dpi", sdk = [35])
    @Test fun centralPluginWebActivitySurvivesLiveFoldDensityAndRecreation() {
        val pm = app.packageManager
        val info = pm.getActivityInfo(ComponentName(app, CentralPluginWebActivity::class.java), PackageManager.GET_META_DATA)
        val requiredWebFlags = ActivityInfo.CONFIG_UI_MODE or
            ActivityInfo.CONFIG_ORIENTATION or
            ActivityInfo.CONFIG_SCREEN_SIZE or
            ActivityInfo.CONFIG_SMALLEST_SCREEN_SIZE or
            ActivityInfo.CONFIG_SCREEN_LAYOUT or
            ActivityInfo.CONFIG_DENSITY
        assertEquals(
            "CentralPluginWebActivity must handle screenLayout|smallestScreenSize|density|screenSize|orientation|uiMode without recreation",
            0,
            requiredWebFlags and info.configChanges.inv(),
        )

        val origin = "http://127.0.0.1:48080"
        val settings = Settings(app)
        settings.saveConnection(
            server = origin,
            token = "synthetic-fold-token-0123456789abcdef",
            deviceName = "Fold Test",
            debugHttp = true,
        )
        val readyUrl = "$origin/?embed=mobile#/plugins"
        val intent = Intent(app, CentralPluginWebActivity::class.java)
            .putExtra("route", "#/plugins")
            .putExtra("title", "Synthetic Plugin")
            .putExtra("ready_url", readyUrl)

        val controller = Robolectric.buildActivity(CentralPluginWebActivity::class.java, intent).setup()
        try {
            val activity = controller.get()
            main.idle()
            val webView = allViews(activity.window.decorView).filterIsInstance<android.webkit.WebView>().single()
            val shadowWeb = shadowOf(webView)
            val initialUrl = shadowWeb.lastLoadedUrl
            assertNotNull("Initial embedded URL loaded", initialUrl)
            assertTrue("Loaded URL stays on bound origin", initialUrl!!.startsWith(origin))

            // Simulate simultaneous screenLayout + smallestScreenSize + screenSize + density fold expansion
            val unfoldedDensityConfig = Configuration(activity.resources.configuration).apply {
                screenWidthDp = 851
                screenHeightDp = 882
                smallestScreenWidthDp = 851
                densityDpi = 420
                screenLayout = (screenLayout and Configuration.SCREENLAYOUT_SIZE_MASK.inv()) or Configuration.SCREENLAYOUT_SIZE_LARGE
                orientation = Configuration.ORIENTATION_LANDSCAPE
            }
            activity.onConfigurationChanged(unfoldedDensityConfig)
            main.idle()

            assertSame("Live fold+density change keeps exact same Activity", activity, controller.get())
            assertSame("Live fold+density change keeps exact same WebView without reload", webView, allViews(activity.window.decorView).filterIsInstance<android.webkit.WebView>().single())
            assertEquals("Adaptive state reflects updated unfolded width + density", 851, activity.currentAdaptiveWindowState().widthDp)
            assertEquals("Adaptive state reflects updated densityDpi=420", 420 / 160f, activity.currentAdaptiveWindowState().density, 0.01f)

            // Refold back with density change
            val refoldedConfig = Configuration(activity.resources.configuration).apply {
                screenWidthDp = 443
                screenHeightDp = 994
                smallestScreenWidthDp = 443
                densityDpi = 390
                screenLayout = (screenLayout and Configuration.SCREENLAYOUT_SIZE_MASK.inv()) or Configuration.SCREENLAYOUT_SIZE_NORMAL
                orientation = Configuration.ORIENTATION_PORTRAIT
            }
            activity.onConfigurationChanged(refoldedConfig)
            main.idle()
            assertSame(webView, allViews(activity.window.decorView).filterIsInstance<android.webkit.WebView>().single())
            assertEquals(443, activity.currentAdaptiveWindowState().widthDp)

            // Also verify state retention if Android ever recreates the Activity (e.g. process kill / forced recreate)
            controller.recreate()
            main.idle()
            val recreated = controller.get()
            val recreatedWeb = allViews(recreated.window.decorView).filterIsInstance<android.webkit.WebView>().single()
            val restoredUrl = shadowOf(recreatedWeb).lastLoadedUrl
            assertNotNull("Recreated CentralPluginWebActivity restores saved URL", restoredUrl)
            assertTrue("Restored URL stays on bound origin ($restoredUrl)", restoredUrl!!.startsWith(origin))
        } finally {
            controller.pause().stop().destroy()
        }
    }

    @Config(qualifiers = "w851dp-h882dp-390dpi", sdk = [35])
    @Test fun connectionActivityAdaptsTwoPaneOnExpandedDisplayAndRetainsAdvancedDisclosure() {
        val controller = Robolectric.buildActivity(ConnectionActivity::class.java).setup()
        try {
            val activity = controller.get()
            await("connection form rendered") {
                activity.window.decorView.findViewWithTag<View>("connection-advanced") != null
            }
            val decor = activity.window.decorView
            val width = activity.moteDp(851)
            val height = activity.moteDp(882)
            decor.measure(View.MeasureSpec.makeMeasureSpec(width, View.MeasureSpec.EXACTLY), View.MeasureSpec.makeMeasureSpec(height, View.MeasureSpec.EXACTLY))
            decor.layout(0, 0, width, height)

            val twoPanes = allViews(decor).filterIsInstance<AdaptiveTwoPaneLayout>()
            assertTrue("ConnectionActivity uses AdaptiveTwoPaneLayout", twoPanes.isNotEmpty())
            val diag = twoPanes.joinToString {
                "ori=${it.orientation},w=${it.width},mw=${it.measuredWidth},vis=${it.visibility},pvis=${(it.parent as? View)?.visibility},state=${activity.currentAdaptiveWindowState()}"
            }
            assertTrue("Expanded ConnectionActivity lays out side-by-side panes ($diag)", twoPanes.any { it.orientation == LinearLayout.HORIZONTAL })

            val advancedToggle = allViews(decor).filterIsInstance<TextView>()
                .first { it.text.toString() == MoteI18n.text("连接管理与设备信息") }
            val advancedPanel = decor.findViewWithTag<View>("connection-advanced")!!
            assertEquals(View.GONE, advancedPanel.visibility)
            advancedToggle.performClick()
            assertEquals(View.VISIBLE, advancedPanel.visibility)

            controller.recreate()
            await("recreated connection form rendered") {
                controller.get().window.decorView.findViewWithTag<View>("connection-advanced") != null
            }
            val restoredPanel = controller.get().window.decorView.findViewWithTag<View>("connection-advanced")!!
            assertEquals("Advanced settings disclosure survives recreation", View.VISIBLE, restoredPanel.visibility)
        } finally {
            controller.pause().stop().destroy()
        }
    }

    // --- Connected QA Defect Regressions (FIX5: Defects B, C, D) ---

    @Config(qualifiers = "w851dp-h882dp-390dpi", sdk = [35])
    @Test fun sourcesOverviewSendingModeTitleIsUncrushedOnFoldedAndUnfoldedTwoPane() {
        val previousLang = MoteI18n.preference()
        MoteI18n.select(app, "en")
        val controller = Robolectric.buildActivity(SourcesActivity::class.java).setup()
        try {
            val activity = controller.get()
            val expectedTitle = MoteI18n.text("发送方式")
            await("SourcesActivity overview rendered") {
                allViews(activity.window.decorView).filterIsInstance<TextView>().any { it.text.toString() == expectedTitle }
            }
            val decor = activity.window.decorView
            // 1. Unfolded two-pane (851x882dp -> left pane ~381dp)
            val unfoldedW = activity.moteDp(851)
            val unfoldedH = activity.moteDp(882)
            decor.measure(View.MeasureSpec.makeMeasureSpec(unfoldedW, View.MeasureSpec.EXACTLY), View.MeasureSpec.makeMeasureSpec(unfoldedH, View.MeasureSpec.EXACTLY))
            decor.layout(0, 0, unfoldedW, unfoldedH)
            val titleUnfolded = allViews(decor).filterIsInstance<TextView>().first { it.text.toString() == expectedTitle }
            val rowUnfolded = (titleUnfolded.parent as View).parent as View
            val methodSummaryText = CaptureSyncPresentation.sendMethodLabel(Settings(app).read().syncMode, Settings(app).read().networkPolicy)
            val summaryUnfolded = allViews(rowUnfolded).filterIsInstance<TextView>().first { it.text.toString() == methodSummaryText }
            assertSame(
                "Long sending-mode summary must stack as subtitle in the same vertical column as '$expectedTitle' so it never crushes the title horizontally",
                titleUnfolded.parent,
                summaryUnfolded.parent,
            )
            assertTrue(
                "Unfolded two-pane '$expectedTitle' must keep full text-column width (${titleUnfolded.width}px >= ${(rowUnfolded.width * 0.60f).toInt()}px)",
                titleUnfolded.width >= (rowUnfolded.width * 0.60f).toInt(),
            )
            assertTrue(
                "Unfolded two-pane '$expectedTitle' must not wrap into vertical letters (lines=${titleUnfolded.lineCount})",
                titleUnfolded.lineCount <= 2,
            )
            assertTrue(
                "Unfolded two-pane '$expectedTitle' row must stay compact (height=${rowUnfolded.height}px <= ${activity.moteDp(130)}px)",
                rowUnfolded.height <= activity.moteDp(130),
            )

            // 2. Folded outer cover screen (443x994dp)
            val foldedConfig = Configuration(activity.resources.configuration).apply {
                screenWidthDp = 443
                screenHeightDp = 994
                smallestScreenWidthDp = 443
                orientation = Configuration.ORIENTATION_PORTRAIT
            }
            activity.onConfigurationChanged(foldedConfig)
            val foldedW = activity.moteDp(443)
            val foldedH = activity.moteDp(994)
            decor.measure(View.MeasureSpec.makeMeasureSpec(foldedW, View.MeasureSpec.EXACTLY), View.MeasureSpec.makeMeasureSpec(foldedH, View.MeasureSpec.EXACTLY))
            decor.layout(0, 0, foldedW, foldedH)
            val titleFolded = allViews(decor).filterIsInstance<TextView>().first { it.text.toString() == expectedTitle }
            val rowFolded = (titleFolded.parent as View).parent as View
            val summaryFolded = allViews(rowFolded).filterIsInstance<TextView>().first { it.text.toString() == methodSummaryText }
            assertSame(
                "Folded outer sending-mode summary must stack below '$expectedTitle'",
                titleFolded.parent,
                summaryFolded.parent,
            )
            assertTrue(
                "Folded outer '$expectedTitle' must keep full text-column width (${titleFolded.width}px >= ${(rowFolded.width * 0.60f).toInt()}px)",
                titleFolded.width >= (rowFolded.width * 0.60f).toInt(),
            )
            assertTrue(
                "Folded outer '$expectedTitle' must not wrap into vertical letters (lines=${titleFolded.lineCount})",
                titleFolded.lineCount <= 2,
            )
            assertTrue(
                "Folded outer '$expectedTitle' row must stay compact (height=${rowFolded.height}px <= ${activity.moteDp(130)}px)",
                rowFolded.height <= activity.moteDp(130),
            )
        } finally {
            controller.pause().stop().destroy()
            MoteI18n.select(app, previousLang)
        }
    }

    @Config(qualifiers = "w443dp-h994dp-390dpi", sdk = [35])
    @Test fun connectedCentralContentHidesManageActionInLandscapeRailMode() {
        val origin = "http://127.0.0.1:48080"
        val settings = Settings(app)
        settings.saveConnection(
            server = origin,
            token = "synthetic-fold-token-0123456789abcdef",
            deviceName = "Fold Rail Test",
            debugHttp = true,
        )
        val controller = Robolectric.buildActivity(MainActivity::class.java, Intent(app, MainActivity::class.java).putExtra("page", "ASK")).setup()
        try {
            val activity = controller.get()
            await("connected CentralContent manage-m-action mounted") {
                activity.window.decorView.findViewWithTag<View>("manage-m-action") != null
            }
            val manageAction = activity.window.decorView.findViewWithTag<View>("manage-m-action")!!
            assertEquals("Compact portrait bottom-bar keeps CentralContent manage-m-action visible", View.VISIBLE, manageAction.visibility)

            // Rotate outer display to landscape (994x443dp -> short height RAIL mode)
            val landscapeRail = Configuration(activity.resources.configuration).apply {
                screenWidthDp = 994
                screenHeightDp = 443
                smallestScreenWidthDp = 443
                orientation = Configuration.ORIENTATION_LANDSCAPE
            }
            activity.onConfigurationChanged(landscapeRail)
            main.idle()

            assertEquals(NavigationChromeMode.RAIL, activity.currentAdaptiveWindowState().navigationMode)
            assertNotNull("Leading rail hosts rail-m-action", activity.window.decorView.findViewWithTag<View>("rail-m-action"))
            assertEquals(
                "Connected CentralContent must hide duplicate manage-m-action when leading RAIL is active",
                View.GONE,
                manageAction.visibility,
            )

            // Live unfold from landscape RAIL -> landscape SIDEBAR -> back to RAIL -> BOTTOM_BAR -> RAIL
            // (guards against brandDot re-parenting crash on repeat RAIL <-> SIDEBAR <-> BOTTOM_BAR transitions).
            val unfoldedLandscape = Configuration(activity.resources.configuration).apply {
                screenWidthDp = 882
                screenHeightDp = 851
                smallestScreenWidthDp = 851
                orientation = Configuration.ORIENTATION_LANDSCAPE
            }
            activity.onConfigurationChanged(unfoldedLandscape)
            main.idle()
            assertEquals(NavigationChromeMode.SIDEBAR, activity.currentAdaptiveWindowState().navigationMode)
            assertEquals("Connected CentralContent hides manage-m-action in SIDEBAR", View.GONE, manageAction.visibility)

            activity.onConfigurationChanged(landscapeRail)
            main.idle()
            assertEquals(NavigationChromeMode.RAIL, activity.currentAdaptiveWindowState().navigationMode)
            assertEquals("Connected CentralContent hides manage-m-action returning to RAIL", View.GONE, manageAction.visibility)

            // Rotate back to compact portrait -> bottom bar restores manage-m-action
            val portrait = Configuration(activity.resources.configuration).apply {
                screenWidthDp = 443
                screenHeightDp = 994
                smallestScreenWidthDp = 443
                orientation = Configuration.ORIENTATION_PORTRAIT
            }
            activity.onConfigurationChanged(portrait)
            main.idle()
            assertEquals(NavigationChromeMode.BOTTOM_BAR, activity.currentAdaptiveWindowState().navigationMode)
            assertEquals("Compact portrait restores manage-m-action", View.VISIBLE, manageAction.visibility)

            // Repeat rotate back to landscape RAIL again
            activity.onConfigurationChanged(landscapeRail)
            main.idle()
            assertEquals(NavigationChromeMode.RAIL, activity.currentAdaptiveWindowState().navigationMode)
            assertEquals("Repeat RAIL keeps manage-m-action hidden without crash", View.GONE, manageAction.visibility)
        } finally {
            controller.pause().stop().destroy()
        }
    }

    @Config(qualifiers = "w443dp-h994dp-390dpi", sdk = [35])
    @Test fun topBarInsetsClearTallCoverDisplayStatusBarWithoutBlockingControlCenter() {
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        val shell = NativeAppShell(activity).apply { moteInsets(topBar = true) }
        val actionHeight = activity.moteDp(48)
        val topAction = View(activity).apply {
            minimumHeight = actionHeight
            layoutParams = LinearLayout.LayoutParams(actionHeight, actionHeight)
        }
        val header = LinearLayout(activity).apply {
            orientation = LinearLayout.HORIZONTAL
            minimumHeight = actionHeight
            addView(topAction)
        }
        shell.header(header)
        shell.content(View(activity))

        // Pixel 9 Pro Fold outer cover display: 1080x2424 @ 390dpi, tall 152px status bar + centered cutout
        val width = 1080
        val height = 2424
        val statusBarHeight = 152
        val centeredCutout = DisplayCutout(
            Insets.of(0, statusBarHeight, 0, 0),
            null,
            Rect(486, 0, 594, statusBarHeight),
            null,
            null,
        )
        shell.dispatchApplyWindowInsets(
            WindowInsets.Builder()
                .setInsets(WindowInsets.Type.systemBars(), Insets.of(0, statusBarHeight, 0, 58))
                .setInsets(WindowInsets.Type.displayCutout(), Insets.of(0, statusBarHeight, 0, 0))
                .setDisplayCutout(centeredCutout)
                .build()
        )
        shell.measure(View.MeasureSpec.makeMeasureSpec(width, View.MeasureSpec.EXACTLY), View.MeasureSpec.makeMeasureSpec(height, View.MeasureSpec.EXACTLY))
        shell.layout(0, 0, width, height)

        val column = header.parent as View
        val controlTop = column.top + header.top + topAction.top
        val controlCenterY = controlTop + topAction.height / 2
        assertTrue(
            "Top-bar action top ($controlTop px) must clear tall cover status bar ($statusBarHeight px)",
            controlTop >= statusBarHeight,
        )
        assertTrue(
            "Top-bar action center Y ($controlCenterY px) must sit below status bar ($statusBarHeight px)",
            controlCenterY > statusBarHeight,
        )

        // Healthy control: compact phone with modest 63px status bar keeps 63px (no excess top padding)
        shell.dispatchApplyWindowInsets(
            WindowInsets.Builder()
                .setInsets(WindowInsets.Type.systemBars(), Insets.of(0, 63, 0, 48))
                .build()
        )
        shell.measure(View.MeasureSpec.makeMeasureSpec(width, View.MeasureSpec.EXACTLY), View.MeasureSpec.makeMeasureSpec(height, View.MeasureSpec.EXACTLY))
        shell.layout(0, 0, width, height)
        assertEquals("Modest 63px status bar keeps exact 63px inset", 63, column.top + header.top + topAction.top)
    }

    // --- Independent Review Regressions (REVIEW6: Blocking Findings 1-3 + Android Medium 1-7) ---

    @Config(qualifiers = "w680dp-h900dp-390dpi", sdk = [35])
    @Test fun moteTabBarHandlesRepeatRailSidebarBottomBarTransitionsWithBadgeDot() {
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        val tabs = MoteTabBar(activity) {}
        tabs.render(catalog().daily(), NavBadges(ideas = 2, connections = true), "ideas")
        tabs.configureManage(catalog().manage())

        val sequence = listOf(
            NavigationChromeMode.RAIL,
            NavigationChromeMode.SIDEBAR,
            NavigationChromeMode.RAIL,
            NavigationChromeMode.BOTTOM_BAR,
            NavigationChromeMode.RAIL,
            NavigationChromeMode.SIDEBAR,
            NavigationChromeMode.BOTTOM_BAR,
            NavigationChromeMode.RAIL,
        )
        for (mode in sequence) {
            tabs.setNavigationChromeMode(mode)
            val width = when (mode) {
                NavigationChromeMode.BOTTOM_BAR -> activity.moteDp(443)
                NavigationChromeMode.RAIL -> activity.moteDp(80)
                NavigationChromeMode.SIDEBAR -> activity.moteDp(208)
            }
            val height = if (mode == NavigationChromeMode.BOTTOM_BAR) activity.moteDp(64) else activity.moteDp(800)
            tabs.measure(
                View.MeasureSpec.makeMeasureSpec(width, View.MeasureSpec.EXACTLY),
                View.MeasureSpec.makeMeasureSpec(height, View.MeasureSpec.EXACTLY),
            )
            tabs.layout(0, 0, width, height)
            assertTrue("Selection preserved in $mode", tabs.findViewWithTag<View>("local-tab:ideas")!!.isSelected)
            if (mode != NavigationChromeMode.BOTTOM_BAR) {
                assertNotNull("Leading chrome keeps rail-m-action in $mode", tabs.findViewWithTag<View>("rail-m-action"))
            }
        }
    }

    @Test fun observeFoldingFeaturesProxySupportsHashMapRegistrationAndCleanRemoval() {
        class FakeFoldingFeature(
            private val bounds: Rect,
            private val type: Int,
            private val state: Int,
        ) {
            @Suppress("unused") fun getBounds(): Rect = bounds
            @Suppress("unused") fun getType(): Int = type
            @Suppress("unused") fun getState(): Int = state
        }

        class FakeWindowLayoutInfo(private val features: List<Any>) {
            @Suppress("unused") fun getDisplayFeatures(): List<Any> = features
        }

        class FakeWindowLayoutComponent {
            val listeners = HashMap<Consumer<Any>, android.content.Context>()
            val listenerSet = HashSet<Consumer<Any>>()

            @Suppress("unused")
            fun addWindowLayoutInfoListener(context: android.content.Context, consumer: Consumer<Any>) {
                listeners[consumer] = context
                listenerSet.add(consumer)
            }

            @Suppress("unused")
            fun removeWindowLayoutInfoListener(consumer: Consumer<Any>) {
                listeners.remove(consumer)
                listenerSet.remove(consumer)
            }

            fun emit(info: Any) {
                listeners.keys.toList().forEach { it.accept(info) }
            }
        }

        val fakeComponent = FakeWindowLayoutComponent()
        androidx.window.extensions.WindowExtensionsProvider.testExtensions = object {
            @Suppress("unused") fun getWindowLayoutComponent(): Any = fakeComponent
        }

        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        val received = mutableListOf<List<FoldingFeatureInfo>>()
        val handle = AdaptiveWindowMetrics.observeFoldingFeatures(activity) { received += it }
        try {
            assertEquals(
                "Proxy listener must register cleanly in HashMap/HashSet-backed OEM WindowLayoutComponent",
                1,
                fakeComponent.listeners.size,
            )
            assertEquals(1, fakeComponent.listenerSet.size)
            val proxy = fakeComponent.listeners.keys.single()
            assertTrue("Proxy equals(self) must be true", proxy == proxy)
            assertFalse("Proxy equals(other) must be false", proxy == Any())
            assertNotNull("Proxy toString() must be non-null", proxy.toString())

            val hingeRect = Rect(1030, 0, 1046, 2152)
            fakeComponent.emit(FakeWindowLayoutInfo(listOf(FakeFoldingFeature(hingeRect, type = 1, state = 2))))
            main.idle()

            assertEquals("Emitted WindowLayoutInfo must invoke callback", 1, received.size)
            assertEquals(1, received.single().size)
            assertEquals(hingeRect, received.single().single().bounds)
            assertEquals(HingeOrientation.VERTICAL, received.single().single().orientation)
            assertTrue(received.single().single().isSeparating)
        } finally {
            handle.close()
        }
        assertTrue(
            "Closing observation handle must unregister proxy via equals()/hashCode() without leaking Activity",
            fakeComponent.listeners.isEmpty() && fakeComponent.listenerSet.isEmpty(),
        )
    }

    @Config(qualifiers = "w851dp-h882dp-390dpi", sdk = [35])
    @Test fun adaptiveContainersConvergeHingeGeometryAfterWindowLeftShift() {
        val controller = Robolectric.buildActivity(Activity::class.java).setup()
        try {
            val activity = controller.get()
            val windowW = activity.resources.displayMetrics.widthPixels
            val windowH = activity.resources.displayMetrics.heightPixels
            val hingeLeft = windowW / 2 - 8
            val hingeRight = windowW / 2 + 8
            AdaptiveWindowMetrics.testFoldingFeaturesProvider = {
                listOf(
                    FoldingFeatureInfo(
                        bounds = Rect(hingeLeft, 0, hingeRight, windowH),
                        orientation = HingeOrientation.VERTICAL,
                        isSeparating = true,
                        occludes = true,
                    )
                )
            }

            // 1. AdaptiveTwoPaneLayout shifted right by a 200px leading container:
            //    first ViewRootImpl traversal measures while windowLeft=0, then layouts at left=200.
            val hostTwoPane = FrameLayout(activity).apply { setPadding(200, 0, 0, 0) }
            val leftPane = View(activity)
            val rightPane = View(activity)
            val twoPane = AdaptiveTwoPaneLayout(activity, leftPane, rightPane, minPaneDp = 280)
            hostTwoPane.addView(twoPane, FrameLayout.LayoutParams(-1, -1))
            activity.setContentView(hostTwoPane)
            main.idle()

            val leftLoc = IntArray(2).also { leftPane.getLocationInWindow(it) }
            val rightLoc = IntArray(2).also { rightPane.getLocationInWindow(it) }
            assertEquals(LinearLayout.HORIZONTAL, twoPane.orientation)
            assertTrue(
                "Shifted AdaptiveTwoPaneLayout primary pane right (${leftLoc[0] + leftPane.width}) must stay left of hinge ($hingeLeft)",
                leftLoc[0] + leftPane.width <= hingeLeft,
            )
            assertTrue(
                "Shifted AdaptiveTwoPaneLayout secondary pane left (${rightLoc[0]}) must stay right of hinge ($hingeRight)",
                rightLoc[0] >= hingeRight,
            )

            // 2. AdaptiveContentFrame transitioning from shifted left=500 -> left=0 must re-measure child width so it never clips past window right
            val frameHost = FrameLayout(activity).apply { setPadding(500, 0, 0, 0) }
            val frameChild = View(activity).apply { layoutParams = FrameLayout.LayoutParams(-1, 200) }
            val frame = AdaptiveContentFrame(activity, maxWidthDp = 680, avoidVerticalHinge = true).apply {
                addView(frameChild)
            }
            frameHost.addView(frame, FrameLayout.LayoutParams(-1, -1))
            activity.setContentView(frameHost)
            main.idle()
            frameHost.setPadding(0, 0, 0, 0)
            main.idle()

            val frameChildLoc = IntArray(2).also { frameChild.getLocationInWindow(it) }
            assertTrue(
                "AdaptiveContentFrame child left (${frameChildLoc[0]}) must stay right of hinge ($hingeRight)",
                frameChildLoc[0] >= hingeRight,
            )
            assertTrue(
                "AdaptiveContentFrame child right (${frameChildLoc[0] + frameChild.width}) must not clip past window edge ($windowW)",
                frameChildLoc[0] + frameChild.width <= windowW,
            )

            // 3. AdaptiveScrollView transitioning from shifted left=500 -> left=0 must likewise re-measure child width cleanly
            val scrollHost = FrameLayout(activity).apply { setPadding(500, 0, 0, 0) }
            val scrollChild = View(activity).apply { layoutParams = FrameLayout.LayoutParams(-1, 200) }
            val scrollView = AdaptiveScrollView(activity, maxContentWidthDp = 680, avoidVerticalHinge = true).apply {
                addView(scrollChild)
            }
            scrollHost.addView(scrollView, FrameLayout.LayoutParams(-1, -1))
            activity.setContentView(scrollHost)
            main.idle()
            scrollHost.setPadding(0, 0, 0, 0)
            main.idle()

            val scrollChildLoc = IntArray(2).also { scrollChild.getLocationInWindow(it) }
            assertTrue(
                "AdaptiveScrollView child left (${scrollChildLoc[0]}) must stay right of hinge ($hingeRight)",
                scrollChildLoc[0] >= hingeRight,
            )
            assertTrue(
                "AdaptiveScrollView child right (${scrollChildLoc[0] + scrollChild.width}) must not clip past window edge ($windowW)",
                scrollChildLoc[0] + scrollChild.width <= windowW,
            )
        } finally {
            controller.pause().stop().destroy()
        }
    }

    @Config(qualifiers = "w882dp-h851dp-390dpi", sdk = [35])
    @Test fun nestedNativeAppShellYieldsTabletopHingeToOuterIme() {
        val controller = Robolectric.buildActivity(Activity::class.java).setup()
        try {
            val activity = controller.get()
            val width = 2152
            val height = 2076
            val hingeTop = 1030
            val hingeBottom = 1046
            AdaptiveWindowMetrics.testFoldingFeaturesProvider = {
                listOf(
                    FoldingFeatureInfo(
                        bounds = Rect(0, hingeTop, width, hingeBottom),
                        orientation = HingeOrientation.HORIZONTAL,
                        isSeparating = true,
                        occludes = true,
                    )
                )
            }

            val outer = NativeAppShell(activity).apply { moteInsets() }
            val inner = NativeAppShell(activity)
            val innerContent = View(activity)
            val innerFooter = View(activity).apply {
                minimumHeight = activity.moteDp(64)
                layoutParams = LinearLayout.LayoutParams(-1, activity.moteDp(64))
            }
            inner.content(innerContent)
            inner.footer(innerFooter)
            outer.content(inner)
            activity.setContentView(outer)

            // IME leaves 1476px (> hingeBottom + 120dp), which would still trigger tabletop split if inner shell ignored outer IME
            val imeHeight = 600
            outer.dispatchApplyWindowInsets(
                WindowInsets.Builder()
                    .setInsets(WindowInsets.Type.systemBars(), Insets.of(0, 0, 0, 0))
                    .setInsets(WindowInsets.Type.ime(), Insets.of(0, 0, 0, imeHeight))
                    .build()
            )
            outer.measure(
                View.MeasureSpec.makeMeasureSpec(width, View.MeasureSpec.EXACTLY),
                View.MeasureSpec.makeMeasureSpec(height, View.MeasureSpec.EXACTLY),
            )
            outer.layout(0, 0, width, height)

            val innerSpacer = inner.findViewWithTag<View>("shell-tabletop-hinge-spacer")!!
            assertEquals(
                "Nested NativeAppShell must collapse tabletop hinge spacer when outer shell has IME open",
                View.GONE,
                innerSpacer.visibility,
            )
        } finally {
            controller.pause().stop().destroy()
        }
    }

    @Config(qualifiers = "w882dp-h851dp-390dpi", sdk = [35])
    @Test fun tabletopShellMeasuresHeaderAgainstColumnWidthExcludingLeadingSidebar() {
        val controller = Robolectric.buildActivity(Activity::class.java).setup()
        try {
            val activity = controller.get()
            val width = 2152
            val height = 2076
            val hingeTop = 1030
            val hingeBottom = 1046
            AdaptiveWindowMetrics.testFoldingFeaturesProvider = {
                listOf(
                    FoldingFeatureInfo(
                        bounds = Rect(0, hingeTop, width, hingeBottom),
                        orientation = HingeOrientation.HORIZONTAL,
                        isSeparating = true,
                        occludes = true,
                    )
                )
            }

            val sidebarShell = NativeAppShell(activity).apply { moteInsets() }
            val tabs = MoteTabBar(activity) {}
            tabs.render(catalog().daily(), NavBadges(), "chat")
            val sidebarWidthPx = activity.moteDp(AdaptiveWindowState.SIDEBAR_WIDTH_DP)
            val expectedColumnWidth = width - sidebarWidthPx
            var observedHeaderMeasureWidth = -1
            val wrappingHeader = object : View(activity) {
                override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
                    val w = MeasureSpec.getSize(widthMeasureSpec)
                    if (observedHeaderMeasureWidth < 0) observedHeaderMeasureWidth = w
                    val h = if (w <= expectedColumnWidth + 8) 240 else 100
                    setMeasuredDimension(w, h)
                }
            }
            val body = View(activity)
            val footer = View(activity).apply {
                minimumHeight = activity.moteDp(64)
                layoutParams = LinearLayout.LayoutParams(-1, activity.moteDp(64))
            }
            sidebarShell.header(wrappingHeader)
            sidebarShell.content(body)
            sidebarShell.footer(footer)
            sidebarShell.navigation(tabs)
            activity.setContentView(sidebarShell)
            sidebarShell.measure(
                View.MeasureSpec.makeMeasureSpec(width, View.MeasureSpec.EXACTLY),
                View.MeasureSpec.makeMeasureSpec(height, View.MeasureSpec.EXACTLY),
            )
            sidebarShell.layout(0, 0, width, height)

            val bodyLoc = IntArray(2).also { body.getLocationInWindow(it) }
            assertTrue(
                "Tabletop header must be measured against column width (<= ${expectedColumnWidth + 8}px), not full shell ($observedHeaderMeasureWidth px)",
                observedHeaderMeasureWidth <= expectedColumnWidth + 8,
            )
            assertTrue(
                "Body bottom (${bodyLoc[1] + body.height}) must not cross horizontal hinge ($hingeTop) when header wraps in sidebar column",
                bodyLoc[1] + body.height <= hingeTop,
            )
        } finally {
            controller.pause().stop().destroy()
        }
    }

    @Config(qualifiers = "w340dp-h780dp-420dpi", sdk = [35])
    @Test fun centralContentHeaderUpdatesCompactOrientationAcrossLiveFoldAndUnfold() {
        val origin = "http://127.0.0.1:48080"
        Settings(app).saveConnection(
            server = origin,
            token = "synthetic-fold-token-0123456789abcdef",
            deviceName = "Narrow Cover Fold",
            debugHttp = true,
        )
        val controller = Robolectric.buildActivity(MainActivity::class.java, Intent(app, MainActivity::class.java).putExtra("page", "ASK")).setup()
        try {
            val activity = controller.get()
            await("CentralContent header mounted") {
                activity.window.decorView.findViewWithTag<LinearLayout>("central-header") != null &&
                    activity.window.decorView.findViewWithTag<View>("manage-m-action") != null
            }
            val header = activity.window.decorView.findViewWithTag<LinearLayout>("central-header")!!
            val manageAction = activity.window.decorView.findViewWithTag<View>("manage-m-action")!!
            assertEquals("Narrow 340dp cover screen starts in stacked compact header", LinearLayout.VERTICAL, header.orientation)
            assertEquals(View.VISIBLE, manageAction.visibility)

            // Live unfold to wide 851x882dp inner display -> header must switch to single-row HORIZONTAL
            val unfolded = Configuration(activity.resources.configuration).apply {
                screenWidthDp = 851
                screenHeightDp = 882
                smallestScreenWidthDp = 851
                fontScale = 1.0f
                orientation = Configuration.ORIENTATION_LANDSCAPE
            }
            activity.onConfigurationChanged(unfolded)
            main.idle()

            assertEquals("Unfolded 851dp display must update CentralContent header to HORIZONTAL", LinearLayout.HORIZONTAL, header.orientation)
            assertEquals("Unfolded SIDEBAR hides duplicate manage-m-action", View.GONE, manageAction.visibility)

            // Live refold back to narrow 340dp cover screen -> header must return to VERTICAL and restore manage-m-action
            val refolded = Configuration(activity.resources.configuration).apply {
                screenWidthDp = 340
                screenHeightDp = 780
                smallestScreenWidthDp = 340
                fontScale = 1.0f
                orientation = Configuration.ORIENTATION_PORTRAIT
            }
            activity.onConfigurationChanged(refolded)
            main.idle()

            assertEquals("Refolded 340dp cover screen must restore compact VERTICAL header", LinearLayout.VERTICAL, header.orientation)
            assertEquals("Refolded bottom-bar restores manage-m-action", View.VISIBLE, manageAction.visibility)
        } finally {
            controller.pause().stop().destroy()
        }
    }

    @Config(qualifiers = "w411dp-h914dp-420dpi", sdk = [35])
    @Test fun connectionActivityKeepsPasteInvitationAboveSecondaryDisclosuresOnCompactPhone() {
        val controller = Robolectric.buildActivity(ConnectionActivity::class.java).setup()
        try {
            val activity = controller.get()
            await("connection form rendered") {
                activity.window.decorView.findViewWithTag<View>("connection-advanced") != null
            }
            val decor = activity.window.decorView
            val width = activity.moteDp(411)
            val height = activity.moteDp(914)
            decor.measure(View.MeasureSpec.makeMeasureSpec(width, View.MeasureSpec.EXACTLY), View.MeasureSpec.makeMeasureSpec(height, View.MeasureSpec.EXACTLY))
            decor.layout(0, 0, width, height)

            val pasteLabel = allViews(decor).filterIsInstance<TextView>().first { it.text.toString() == MoteI18n.text("或粘贴邀请") }
            val noMoteBtn = allViews(decor).filterIsInstance<TextView>().first { it.text.toString() == MoteI18n.text("还没有自己的 Mote？") }
            val advancedBtn = allViews(decor).filterIsInstance<TextView>().first { it.text.toString() == MoteI18n.text("连接管理与设备信息") }

            val pasteLoc = IntArray(2).also { pasteLabel.getLocationInWindow(it) }
            val noMoteLoc = IntArray(2).also { noMoteBtn.getLocationInWindow(it) }
            val advancedLoc = IntArray(2).also { advancedBtn.getLocationInWindow(it) }

            assertTrue(
                "On compact phone, primary '或粘贴邀请' (top=${pasteLoc[1]}) must appear ABOVE '还没有自己的 Mote？' (top=${noMoteLoc[1]})",
                pasteLoc[1] < noMoteLoc[1],
            )
            assertTrue(
                "On compact phone, primary '或粘贴邀请' (top=${pasteLoc[1]}) must appear ABOVE '连接管理与设备信息' (top=${advancedLoc[1]})",
                pasteLoc[1] < advancedLoc[1],
            )

            // Expanding advanced disclosure must not push primary paste label below it
            advancedBtn.performClick()
            decor.measure(View.MeasureSpec.makeMeasureSpec(width, View.MeasureSpec.EXACTLY), View.MeasureSpec.makeMeasureSpec(height, View.MeasureSpec.EXACTLY))
            decor.layout(0, 0, width, height)
            val advancedPanel = decor.findViewWithTag<View>("connection-advanced")!!
            val pasteAfter = IntArray(2).also { pasteLabel.getLocationInWindow(it) }
            val panelAfter = IntArray(2).also { advancedPanel.getLocationInWindow(it) }
            assertEquals(View.VISIBLE, advancedPanel.visibility)
            assertTrue(
                "Primary paste invitation (top=${pasteAfter[1]}) must remain above expanded advanced panel (top=${panelAfter[1]})",
                pasteAfter[1] < panelAfter[1],
            )
        } finally {
            controller.pause().stop().destroy()
        }
    }

    @Config(qualifiers = "w851dp-h882dp-390dpi", sdk = [35])
    @Test fun recordEditorFirstKeystrokeDoesNotJumpToTwoPaneUntilCompanionContentExists() {
        val controller = Robolectric.buildActivity(RecordEditorActivity::class.java).setup()
        try {
            val activity = controller.get()
            await("record editor ready") {
                allViews(activity.window.decorView).filterIsInstance<EditText>().any { it.isEnabled && it.tag == null }
            }
            val decor = activity.window.decorView
            val width = activity.moteDp(851)
            val height = activity.moteDp(882)
            fun layoutEditor() {
                decor.measure(View.MeasureSpec.makeMeasureSpec(width, View.MeasureSpec.EXACTLY), View.MeasureSpec.makeMeasureSpec(height, View.MeasureSpec.EXACTLY))
                decor.layout(0, 0, width, height)
            }

            layoutEditor()
            val noteField = allViews(decor).filterIsInstance<EditText>().first { it.tag == null }
            val twoPane = allViews(decor).filterIsInstance<AdaptiveTwoPaneLayout>().single()
            val initialLeft = IntArray(2).also { noteField.getLocationInWindow(it) }[0]
            val initialWidth = noteField.width
            assertEquals("Empty unfolded editor starts in centered single-pane", LinearLayout.VERTICAL, twoPane.orientation)

            // Type first character -> describeToggle appears, but editor MUST NOT jump to two-pane
            noteField.setText("a")
            layoutEditor()
            val toggle = decor.findViewWithTag<View>("record-describe-toggle")!!
            assertEquals("Describe toggle appears once note has content", View.VISIBLE, toggle.visibility)
            assertEquals("Typing first character must NOT flip editor into two-pane", LinearLayout.VERTICAL, twoPane.orientation)
            val afterFirstCharLeft = IntArray(2).also { noteField.getLocationInWindow(it) }[0]
            assertEquals("Typing first character must not shift note field horizontally", initialLeft, afterFirstCharLeft)
            assertEquals("Typing first character must not shrink note field width", initialWidth, noteField.width)

            // Explicitly expanding Description smoothly enters two-pane on unfolded display
            toggle.performClick()
            layoutEditor()
            val descField = decor.findViewWithTag<EditText>("record-description")!!
            assertEquals(View.VISIBLE, descField.visibility)
            assertEquals("Expanding Description engages unfolded two-pane layout", LinearLayout.HORIZONTAL, twoPane.orientation)
            // Typing into Description must NOT detach the EditText and drop focus back to the main field
            descField.requestFocus()
            assertTrue("Description field acquires focus", descField.hasFocus())
            descField.setText("C")
            assertTrue("Typing into Description must preserve focus without detaching EditText", descField.hasFocus())
            descField.append("ompanion")
            assertEquals("Companion", descField.text.toString())
            assertTrue("Continued typing in Description preserves focus", descField.hasFocus())
        } finally {
            controller.pause().stop().destroy()
        }
    }

    @Config(qualifiers = "w443dp-h994dp-390dpi", sdk = [35])
    @Test fun recordEditorBoundsSavedInstanceStateBundleForLargeDraftWhilePreservingFullText() {
        val controller = Robolectric.buildActivity(RecordEditorActivity::class.java).setup()
        try {
            val activity = controller.get()
            await("record editor ready") {
                allViews(activity.window.decorView).filterIsInstance<EditText>().any { it.isEnabled && it.tag == null }
            }
            val noteField = allViews(activity.window.decorView).filterIsInstance<EditText>().first { it.tag == null }
            val largeBody = "A".repeat(60_000)
            val largeDesc = "D".repeat(10_000)
            noteField.setText(largeBody)
            activity.window.decorView.findViewWithTag<View>("record-describe-toggle")!!.performClick()
            val descField = activity.window.decorView.findViewWithTag<EditText>("record-description")!!
            descField.setText(largeDesc)

            val saved = Bundle()
            controller.saveInstanceState(saved)
            val parcel = Parcel.obtain()
            val bundleBytes = try {
                saved.writeToParcel(parcel, 0)
                parcel.dataSize()
            } finally {
                parcel.recycle()
            }
            assertTrue(
                "onSaveInstanceState Bundle must stay strictly bounded (< 32KB) for 70k-char draft to avoid TransactionTooLargeException, actual=$bundleBytes bytes",
                bundleBytes < 32_768,
            )

            // Full 60k body + 10k description must still survive Activity recreation cleanly
            controller.recreate()
            await("recreated record editor ready") {
                allViews(controller.get().window.decorView).filterIsInstance<EditText>().any { it.isEnabled && it.tag == null }
            }
            val restoredBody = allViews(controller.get().window.decorView).filterIsInstance<EditText>().first { it.tag == null }.text.toString()
            val restoredDesc = controller.get().window.decorView.findViewWithTag<EditText>("record-description")!!.text.toString()
            assertEquals("Full 60k draft body must survive recreation", largeBody.length, restoredBody.length)
            assertEquals("Full 10k description must survive recreation", largeDesc.length, restoredDesc.length)
        } finally {
            controller.pause().stop().destroy()
        }
    }

    @Config(qualifiers = "w851dp-h882dp-390dpi", sdk = [35])
    @Test fun multiWindowTopBarCornerCutoutUsesViewWidthRatherThanFullDisplayWidth() {
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        val shell = NativeAppShell(activity).apply { moteInsets(topBar = true) }
        val header = View(activity).apply {
            minimumHeight = activity.moteDp(48)
            layoutParams = LinearLayout.LayoutParams(-1, activity.moteDp(48))
        }
        shell.header(header)
        shell.content(View(activity))

        // Full display is ~2076px wide, but split-screen multi-window gives this app only 900px width.
        val multiWindowW = 900
        val multiWindowH = 1800
        shell.measure(
            View.MeasureSpec.makeMeasureSpec(multiWindowW, View.MeasureSpec.EXACTLY),
            View.MeasureSpec.makeMeasureSpec(multiWindowH, View.MeasureSpec.EXACTLY),
        )
        shell.layout(0, 0, multiWindowW, multiWindowH)

        // Cutout at x=[700..820] is in the trailing quarter of the 900px split-screen window (820 > 675),
        // even though it looks centered against the full 2076px displayMetrics.widthPixels.
        val cutoutTop = 128
        val barsTop = 72
        val splitCornerCutout = DisplayCutout(
            Insets.of(0, cutoutTop, 0, 0),
            null,
            Rect(700, 0, 820, cutoutTop),
            null,
            null,
        )
        shell.dispatchApplyWindowInsets(
            WindowInsets.Builder()
                .setInsets(WindowInsets.Type.systemBars(), Insets.of(0, barsTop, 0, 48))
                .setInsets(WindowInsets.Type.displayCutout(), Insets.of(0, cutoutTop, 0, 0))
                .setDisplayCutout(splitCornerCutout)
                .build()
        )
        shell.measure(
            View.MeasureSpec.makeMeasureSpec(multiWindowW, View.MeasureSpec.EXACTLY),
            View.MeasureSpec.makeMeasureSpec(multiWindowH, View.MeasureSpec.EXACTLY),
        )
        shell.layout(0, 0, multiWindowW, multiWindowH)

        val column = header.parent as View
        assertTrue(
            "Split-screen multi-window top bar must clear corner cutout ($cutoutTop px) using view.width, actual top=${column.top + header.top}",
            column.top + header.top >= cutoutTop,
        )
    }

    @Config(qualifiers = "w443dp-h994dp-390dpi", sdk = [35])
    @Test fun centralPluginWebActivityRejectsForeignOriginRestoredFromWebViewHistory() {
        val origin = "http://127.0.0.1:48080"
        Settings(app).saveConnection(
            server = origin,
            token = "synthetic-fold-token-0123456789abcdef",
            deviceName = "Web Restore Guard",
            debugHttp = true,
        )
        val current = CentralAccess.resolve(app)
        val savedState = Bundle().apply {
            putBundle("webViewState", Bundle().apply { putString("synthetic", "history") })
            putString("webBoundServer", current.server)
            putLong("webBoundGeneration", current.generation)
            putString("webCurrentUrl", "$origin/?embed=mobile#/plugins")
        }
        val intent = Intent(app, CentralPluginWebActivity::class.java)
            .putExtra("route", "#/plugins")
            .putExtra("title", "Synthetic Plugin")
            .putExtra("ready_url", "$origin/?embed=mobile#/plugins")

        FoldableRestoringWebViewShadow.fakeRestoredUrl = "https://evil.example/phish"
        val controller = Robolectric.buildActivity(CentralPluginWebActivity::class.java, intent).setup(savedState)
        try {
            main.idle()
            val webView = allViews(controller.get().window.decorView).filterIsInstance<WebView>().single()
            val finalUrl = webView.url ?: shadowOf(webView).lastLoadedUrl
            assertNotNull("WebView must have a safe URL loaded", finalUrl)
            assertFalse(
                "Foreign-origin URL restored from WebView state must be rejected and cleared",
                finalUrl!!.startsWith("https://evil.example"),
            )
            assertTrue(
                "After rejecting foreign restored URL, WebView must reload bound Central origin ($finalUrl)",
                finalUrl.startsWith(origin),
            )
        } finally {
            controller.pause().stop().destroy()
        }
    }
}

@Implements(WebView::class)
class FoldableRestoringWebViewShadow : ShadowWebView() {
    companion object {
        @Volatile var fakeRestoredUrl: String? = null
    }

    @Implementation
    override fun restoreState(inState: Bundle): WebBackForwardList? {
        val url = fakeRestoredUrl ?: return super.restoreState(inState)
        loadUrl(url)
        return object : WebBackForwardList() {
            override fun getCurrentItem(): WebHistoryItem? = null
            override fun getCurrentIndex(): Int = 0
            override fun getItemAtIndex(index: Int): WebHistoryItem? = null
            override fun getSize(): Int = 1
            override fun clone(): WebBackForwardList = this
        }
    }
}
