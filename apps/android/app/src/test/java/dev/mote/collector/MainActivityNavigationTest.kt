package dev.mote.collector

import android.content.Intent
import android.os.Bundle
import android.os.Looper
import android.view.View
import android.view.ViewGroup
import android.widget.EditText
import android.widget.TextView
import dev.mote.collector.plugins.DurableTransportPlugin
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.LooperMode
import org.robolectric.android.controller.ActivityController
import org.robolectric.shadows.ShadowAlertDialog
import java.io.File
import java.time.Duration

/** Generated local fixtures only: real Activity wiring, no devices or live Central. */
@RunWith(RobolectricTestRunner::class)
@Config(application = MoteApplication::class, shadows = [AssistantHostApplicationShadow::class, AssistantHostSecretBoxShadow::class], sdk = [35])
@LooperMode(LooperMode.Mode.PAUSED)
class MainActivityNavigationTest {
    private lateinit var app: MoteApplication
    private lateinit var transport: DurableTransportPlugin
    private val controllers = mutableListOf<ActivityController<*>>()

    @Before fun setUp() {
        app = RuntimeEnvironment.getApplication() as MoteApplication
        MoteI18n.initialize(app)
        if (runCatching { NativeUiPacks.registry.theme() }.isFailure) NativeUiPacks.initialize(app)
        QueueLocationStore(app.noBackupFilesDir, File(app.noBackupFilesDir, "queue"), app.localContentCipher()).current()
        transport = DurableTransportPlugin.start(app, app.pluginHost)
    }

    @After fun tearDown() {
        controllers.asReversed().forEach { it.pause().stop().destroy() }
        shadowOf(Looper.getMainLooper()).idle()
        if (::transport.isInitialized) transport.close()
        if (::app.isInitialized) app.pluginHost.quit()
    }

    private fun open(route: String, external: Boolean = false, central: Boolean = false): ActivityController<MainActivity> {
        val intent = Intent(app, MainActivity::class.java).putExtra("page", route)
            .putExtra(MainActivity.EXTRA_RETURN_TO_CALLER, external).putExtra("returnToCentral", central)
        return Robolectric.buildActivity(MainActivity::class.java, intent).setup().also {
            controllers += it
            awaitView(it.get(), "local-back:${Page.requested(route)!!.name}")
        }
    }

    private fun awaitView(activity: android.app.Activity, tag: String): View {
        val deadline = System.nanoTime() + Duration.ofSeconds(8).toNanos()
        while (System.nanoTime() < deadline) {
            shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(50))
            activity.window.decorView.findViewWithTag<View>(tag)?.let { return it }
            Thread.sleep(10)
        }
        throw AssertionError("Timed out waiting for $tag")
    }

    private fun navigation(activity: MainActivity): PageNavigation = MainActivity::class.java
        .getDeclaredField("pageNavigation").apply { isAccessible = true }.get(activity) as PageNavigation

    private fun show(activity: MainActivity, page: Page, change: PageChange = PageChange.PUSH) {
        MainActivity::class.java.declaredMethods.single { it.name == "showPage" }.apply { isAccessible = true }
            .invoke(activity, page, false, null, change, null)
    }

    private fun newIntent(activity: MainActivity, intent: Intent) {
        MainActivity::class.java.getDeclaredMethod("onNewIntent", Intent::class.java)
            .apply { isAccessible = true }.invoke(activity, intent)
    }

    private fun back(activity: MainActivity, header: Boolean) {
        if (header) awaitView(activity, "local-back:${navigation(activity).current.name}").performClick()
        else {
            @Suppress("DEPRECATION")
            activity.onBackPressed()
        }
    }

    private fun answerDialog(button: Int) {
        val dialog = ShadowAlertDialog.getLatestAlertDialog()
        assertTrue("Departure confirmation must be visible", dialog.isShowing)
        dialog.getButton(button).performClick()
        shadowOf(Looper.getMainLooper()).idle()
        assertFalse("Confirmation callback must have completed", dialog.isShowing)
    }

    private fun texts(root: View): List<TextView> = buildList {
        if (root is TextView) add(root)
        if (root is ViewGroup) for (i in 0 until root.childCount) addAll(texts(root.getChildAt(i)))
    }

    private fun assertCallerIntent(intent: Intent, route: String) {
        assertEquals(MainActivity::class.java.name, intent.component?.className)
        assertEquals(route, intent.getStringExtra("page"))
        assertEquals(0, intent.flags and Intent.FLAG_ACTIVITY_CLEAR_TOP)
        assertEquals(0, intent.flags and Intent.FLAG_ACTIVITY_SINGLE_TOP)
        assertTrue(intent.getBooleanExtra(MainActivity.EXTRA_RETURN_TO_CALLER, false))
    }

    @Test fun independentSourcesConfigurationAndHandOffPreserveTheCaller() {
        val controller = Robolectric.buildActivity(SourcesActivity::class.java).setup().also { controllers += it }
        val sources = controller.get()
        for ((tag, route) in listOf("sources-config-engine" to "CAPTURE_ENGINE", "sources-config-scope" to "PRIVACY",
            "sources-config-processing" to "PROCESSING", "sources-config-permissions" to "PERMISSIONS")) {
            awaitView(sources, tag).performClick()
            assertCallerIntent(shadowOf(sources).nextStartedActivity, route)
            assertFalse(sources.isFinishing)
        }
        for (route in listOf("STORAGE", "CONNECTION")) {
            sources.openMoteLocalPage(route)
            assertCallerIntent(shadowOf(sources).nextStartedActivity, route)
        }
        SourcesActivity::class.java.getDeclaredMethod("openAddKind", CaptureSyncPresentation.AddKind::class.java)
            .apply { isAccessible = true }.invoke(sources, CaptureSyncPresentation.AddKind.SCREEN)
        assertCallerIntent(shadowOf(sources).nextStartedActivity, "CAPTURE_SCOPE")
        SourcesActivity::class.java.getDeclaredMethod("handOff", String::class.java, String::class.java)
            .apply { isAccessible = true }.invoke(sources, "captureAction", CaptureOverview.Action.RESUME.name)
        val handOff = shadowOf(sources).nextStartedActivity
        assertCallerIntent(handOff, "CAPTURE_SCOPE")
        assertEquals(CaptureOverview.Action.RESUME.name, handOff.getStringExtra("captureAction"))
        assertFalse(sources.isFinishing)
        sources.openMoteLocalPage("LIBRARY")
        val tabIntent = shadowOf(sources).nextStartedActivity
        assertEquals(0, tabIntent.flags and Intent.FLAG_ACTIVITY_CLEAR_TOP)
        assertFalse(tabIntent.getBooleanExtra(MainActivity.EXTRA_RETURN_TO_CALLER, false))
    }

    @Test fun everyExternalConfigurationRootFinishesForHeaderAndSystemBack() {
        for (route in listOf("CAPTURE_SCOPE", "PRIVACY", "CAPTURE_ENGINE", "PROCESSING", "STORAGE", "PERMISSIONS", "CONNECTION")) {
            for (header in listOf(true, false)) {
                val controller = open(route, external = true)
                val activity = controller.get()
                assertNull(navigation(activity).previous)
                assertEquals(View.VISIBLE, awaitView(activity, "local-back:${navigation(activity).current.name}").visibility)
                assertEquals(MoteI18n.text("返回上一页"), awaitView(activity, "local-back:${navigation(activity).current.name}").contentDescription)
                back(activity, header)
                assertTrue("$route header=$header must return to Sources", activity.isFinishing)
                assertTrue(navigation(activity).snapshot().previous.isEmpty())
                controllers.remove(controller)
                controller.pause().stop().destroy()
            }
        }
    }

    @Test fun headerAndSystemPopTheSameMultiLevelStackAndDescribeTheTruePreviousPage() {
        val activity = open("STORAGE", external = true).get()
        show(activity, Page.SETTINGS)
        show(activity, Page.CAPTURE)
        show(activity, Page.PRIVACY)
        show(activity, Page.PERMISSIONS)
        val backView = awaitView(activity, "local-back:PERMISSIONS")
        assertEquals(MoteI18n.text("返回{0}", MoteI18n.text("采集范围")), backView.contentDescription)
        back(activity, true)
        assertEquals(Page.PRIVACY, navigation(activity).current)
        back(activity, false)
        assertEquals(Page.CAPTURE, navigation(activity).current)
        back(activity, true)
        assertEquals(Page.SETTINGS, navigation(activity).current)
        back(activity, false)
        assertEquals(Page.STORAGE, navigation(activity).current)
        assertFalse(activity.isFinishing)
        back(activity, true)
        assertTrue(activity.isFinishing)
    }

    @Test fun managementPagesReturnToTheirActualSourceAndTabSelectionCreatesANewRoot() {
        val activity = open("PRIVACY", external = true).get()
        show(activity, Page.SETTINGS)
        show(activity, Page.SERVICES)
        back(activity, true)
        assertEquals(Page.SETTINGS, navigation(activity).current)
        back(activity, false)
        assertEquals(Page.PRIVACY, navigation(activity).current)
        show(activity, Page.SETTINGS)
        awaitView(activity, "local-tab:library").performClick()
        assertEquals(Page.LIBRARY, navigation(activity).current)
        assertNull(navigation(activity).previous)
        assertNull(navigation(activity).externalEntry)
        assertFalse(navigation(activity).returnToCaller)
        assertEquals(View.GONE, awaitView(activity, "local-back:LIBRARY").visibility)
        back(activity, false)
        assertTrue(activity.isFinishing)
    }

    @Test fun api33NativeDispatcherRunsTheSamePopAndFinishPath() {
        org.robolectric.shadows.ShadowWindowOnBackInvokedDispatcher::class.java
            .getDeclaredMethod("setEnablePredictiveBack", Boolean::class.javaPrimitiveType)
            .apply { isAccessible = true }.invoke(null, true)
        val activity = open("STORAGE", external = true).get()
        show(activity, Page.PERMISSIONS)
        val dispatcher = activity.onBackInvokedDispatcher
        val callback = if (dispatcher.javaClass.simpleName == "ProxyOnBackInvokedDispatcher") {
            @Suppress("UNCHECKED_CAST")
            val callbacks = dispatcher.javaClass.getDeclaredField("mCallbacks").apply { isAccessible = true }
                .get(dispatcher) as List<android.util.Pair<android.window.OnBackInvokedCallback, Int>>
            val registered = callbacks.singleOrNull { it.second == android.window.OnBackInvokedDispatcher.PRIORITY_DEFAULT }?.first
            registered ?: dispatcher.javaClass.getDeclaredField("mActualDispatcher").apply { isAccessible = true }
                .get(dispatcher).let { actual ->
                    actual.javaClass.getDeclaredMethod("getTopCallback").invoke(actual) as android.window.OnBackInvokedCallback
                }
        } else {
            dispatcher.javaClass.getDeclaredMethod("getTopCallback").invoke(dispatcher) as android.window.OnBackInvokedCallback
        }
        callback.onBackInvoked()
        assertEquals(Page.STORAGE, navigation(activity).current)
        assertFalse(activity.isFinishing)
        callback.onBackInvoked()
        assertTrue(activity.isFinishing)
    }

    @Test fun bothPermissionPageReturnButtonsPopRatherThanPushOrGuessAPage() {
        for (label in listOf("返回采集范围", "返回原配置页面")) {
            val activity = open("STORAGE", external = true).get()
            show(activity, Page.PERMISSIONS)
            texts(activity.window.decorView).single { it.text.toString() == MoteI18n.text(label) }.performClick()
            assertEquals(Page.STORAGE, navigation(activity).current)
            assertNull(navigation(activity).previous)
            assertFalse(activity.isFinishing)
        }
    }

    @Test fun cancelUnsavedBackOrNewEntryDoesNotMutateTheStackOrIntentAndConfirmPopsOnce() {
        val activity = open("STORAGE", external = true).get()
        show(activity, Page.PROCESSING)
        val field = MainActivity::class.java.getDeclaredField("jpegQuality").apply { isAccessible = true }.get(activity) as EditText
        field.setText("71")
        val before = navigation(activity).snapshot()
        back(activity, true)
        answerDialog(android.app.AlertDialog.BUTTON_NEGATIVE)
        assertEquals(before, navigation(activity).snapshot())
        assertFalse(activity.isFinishing)
        val originalIntent = activity.intent
        newIntent(activity, Intent(app, MainActivity::class.java).putExtra("page", "CONNECTION").putExtra("returnToCentral", true))
        answerDialog(android.app.AlertDialog.BUTTON_NEGATIVE)
        assertSame(originalIntent, activity.intent)
        assertEquals(before, navigation(activity).snapshot())
        back(activity, false)
        answerDialog(android.app.AlertDialog.BUTTON_POSITIVE)
        assertEquals(Page.STORAGE, navigation(activity).current)
        assertNull(navigation(activity).previous)
        back(activity, false)
        assertTrue(activity.isFinishing)
    }

    @Test fun unsavedExternalRootFinishUsesTheSameConfirmationWithoutCreatingHistory() {
        val activity = open("PROCESSING", external = true).get()
        val field = MainActivity::class.java.getDeclaredField("jpegQuality").apply { isAccessible = true }.get(activity) as EditText
        field.setText("71")
        val before = navigation(activity).snapshot()
        back(activity, true)
        answerDialog(android.app.AlertDialog.BUTTON_NEGATIVE)
        assertEquals(before, navigation(activity).snapshot())
        assertFalse(activity.isFinishing)
        back(activity, false)
        answerDialog(android.app.AlertDialog.BUTTON_POSITIVE)
        assertTrue(activity.isFinishing)
        assertNull(navigation(activity).previous)
    }

    @Test fun newIntentDuringInitialLoadReplacesTheEntryBeforeRendering() {
        val controller = Robolectric.buildActivity(MainActivity::class.java,
            Intent(app, MainActivity::class.java).putExtra("page", "STORAGE").putExtra(MainActivity.EXTRA_RETURN_TO_CALLER, true))
            .setup().also { controllers += it }
        val activity = controller.get()
        newIntent(activity, Intent(app, MainActivity::class.java).putExtra("page", "PERMISSIONS").putExtra("returnToCentral", true))
        awaitView(activity, "local-back:PERMISSIONS")
        assertEquals(Page.PERMISSIONS, navigation(activity).current)
        assertNull(navigation(activity).previous)
        assertEquals(Page.PERMISSIONS, navigation(activity).externalEntry)
        assertTrue(navigation(activity).returnToCentral)
        assertFalse(navigation(activity).returnToCaller)
        back(activity, false)
        assertTrue(activity.isFinishing)
    }

    @Test fun actionOnlyNewIntentKeepsTheRealStackInsteadOfResettingToAsk() {
        val activity = open("STORAGE", external = true).get()
        show(activity, Page.PROCESSING)
        newIntent(activity, Intent(app, MainActivity::class.java))
        assertEquals(Page.PROCESSING, navigation(activity).current)
        assertEquals(Page.STORAGE, navigation(activity).previous)
        assertTrue(navigation(activity).returnToCaller)
        newIntent(activity, Intent(app, MainActivity::class.java)
            .putExtra("captureAction", CaptureOverview.Action.PERMISSIONS.name))
        awaitView(activity, "local-back:PERMISSIONS")
        assertEquals(Page.PERMISSIONS, navigation(activity).current)
        assertEquals(Page.PROCESSING, navigation(activity).previous)
        assertEquals(Page.STORAGE, navigation(activity).externalEntry)
        assertFalse(activity.intent.hasExtra("captureAction"))
        back(activity, false)
        assertEquals(Page.PROCESSING, navigation(activity).current)
    }

    @Test fun privacyEditorConsumesBackBeforeThePageStack() {
        val activity = open("PRIVACY", external = true).get()
        val editor = MainActivity::class.java.getDeclaredField("appCaptureEditor").apply { isAccessible = true }.get(activity) as AppCaptureEditor
        editor.select("generated.app")
        val before = navigation(activity).snapshot()
        back(activity, true)
        assertNull(editor.state().selected)
        assertEquals(before, navigation(activity).snapshot())
        assertFalse(activity.isFinishing)
        back(activity, false)
        assertTrue(activity.isFinishing)
    }

    @Test fun bundleRecreationRestoresFullHistoryExternalRootAndCentralCallerContract() {
        val controller = open("CAPTURE_ENGINE", external = true, central = true)
        val activity = controller.get()
        show(activity, Page.PRIVACY)
        show(activity, Page.PERMISSIONS)
        val before = navigation(activity).snapshot()
        val saved = Bundle()
        controller.saveInstanceState(saved)
        assertEquals(listOf("CAPTURE_ENGINE", "PRIVACY"), saved.getStringArrayList("navigationPrevious"))
        assertEquals("CAPTURE_ENGINE", saved.getString("navigationExternalEntry"))
        val recreated = Robolectric.buildActivity(MainActivity::class.java, activity.intent).setup(saved).also { controllers += it }.get()
        awaitView(recreated, "local-back:PERMISSIONS")
        assertEquals(before, navigation(recreated).snapshot())
        back(recreated, true)
        back(recreated, false)
        assertEquals(Page.CAPTURE, navigation(recreated).current)
        back(recreated, true)
        assertTrue(recreated.isFinishing)
    }

    @Test fun newIntentReplacesInsteadOfAppendingAndOldSavedCaptureRemainsScope() {
        val activity = open("STORAGE", external = true).get()
        show(activity, Page.SETTINGS)
        newIntent(activity, Intent(app, MainActivity::class.java).putExtra("page", "CONNECTION").putExtra("returnToCentral", true))
        assertEquals(Page.CONNECTION, navigation(activity).current)
        assertNull(navigation(activity).previous)
        assertFalse(navigation(activity).returnToCaller)
        assertTrue(navigation(activity).returnToCentral)
        back(activity, true)
        assertTrue(activity.isFinishing)
        val restored = Robolectric.buildActivity(MainActivity::class.java,
            Intent(app, MainActivity::class.java).putExtra(MainActivity.EXTRA_RETURN_TO_CALLER, true))
            .setup(Bundle().apply { putString("page", "CAPTURE") }).also { controllers += it }.get()
        awaitView(restored, "local-back:PRIVACY")
        assertEquals(Page.PRIVACY, navigation(restored).current)
        assertNull(navigation(restored).previous)
        back(restored, false)
        assertTrue(restored.isFinishing)
    }
}
