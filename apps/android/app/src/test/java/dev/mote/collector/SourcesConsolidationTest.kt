package dev.mote.collector

import android.content.Intent
import android.os.Looper
import android.view.View
import android.view.ViewGroup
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
import java.io.File
import java.time.Duration

@RunWith(RobolectricTestRunner::class)
@Config(application = MoteApplication::class, shadows = [AssistantHostApplicationShadow::class, AssistantHostSecretBoxShadow::class], sdk = [35])
@LooperMode(LooperMode.Mode.PAUSED)
class SourcesConsolidationTest {
    private lateinit var app: MoteApplication
    private lateinit var transport: DurableTransportPlugin

    @Before fun setUp() {
        app = RuntimeEnvironment.getApplication() as MoteApplication
        MoteI18n.initialize(app)
        if (runCatching { NativeUiPacks.registry.theme() }.isFailure) NativeUiPacks.initialize(app)
        QueueLocationStore(app.noBackupFilesDir, File(app.noBackupFilesDir, "queue"), app.localContentCipher()).current()
        transport = DurableTransportPlugin.start(app, app.pluginHost)
    }

    @After fun tearDown() {
        if (::transport.isInitialized) transport.close()
        if (::app.isInitialized) app.pluginHost.quit()
    }

    private fun texts(view: View): List<String> {
        val out = mutableListOf<String>()
        fun walk(node: View) {
            if (node is TextView) out += node.text.toString()
            if (node is ViewGroup) for (i in 0 until node.childCount) walk(node.getChildAt(i))
        }
        walk(view)
        return out
    }

    private fun awaitView(root: View, tag: String): View {
        val deadline = System.currentTimeMillis() + 5_000L
        while (System.currentTimeMillis() < deadline) {
            shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(50))
            root.findViewWithTag<View>(tag)?.let { return it }
            Thread.sleep(20)
        }
        throw AssertionError("Timed out waiting for view tag=$tag")
    }

    @Test fun sourcesOverviewExposesConsolidatedLevel2CaptureRowsAndCentralJump() {
        val controller = Robolectric.buildActivity(SourcesActivity::class.java).setup()
        val activity = controller.get()
        try {
            val root = activity.window.decorView
            val engineRow = awaitView(root, "sources-config-engine")
            assertNotNull(root.findViewWithTag<View>("sources-config-scope"))
            assertNotNull(root.findViewWithTag<View>("sources-config-processing"))
            assertNotNull(root.findViewWithTag<View>("sources-config-permissions"))
            val centralSettingsRow = requireNotNull(root.findViewWithTag<View>("sources-central-settings"))

            val allTexts = texts(root)
            assertTrue(
                "Meeting row must distinguish system-audio capture from quick voice notes",
                allTexts.any { it.contains("麦克风 + 系统内录") }
            )

            engineRow.performClick()
            val engineIntent = shadowOf(activity).nextStartedActivity
            assertEquals(MainActivity::class.java.name, engineIntent.component?.className)
            assertEquals("CAPTURE_ENGINE", engineIntent.getStringExtra("page"))

            centralSettingsRow.performClick()
            val centralIntent = shadowOf(activity).nextStartedActivity
            assertEquals(CentralActivity::class.java.name, centralIntent.component?.className)
            assertEquals("settings", centralIntent.getStringExtra("page"))
        } finally {
            controller.pause().stop().destroy()
            shadowOf(Looper.getMainLooper()).idle()
        }
    }

    @Test fun permissionsPageDisplaysPhotoPermissionAndOemKeepAliveWizard() {
        val intent = Intent(app, MainActivity::class.java).putExtra("page", "PERMISSIONS")
        val controller = Robolectric.buildActivity(MainActivity::class.java, intent).setup()
        val activity = controller.get()
        try {
            val root = activity.window.decorView
            val title = awaitView(root, "oem-keepalive-title") as TextView
            val body = requireNotNull(root.findViewWithTag<TextView>("oem-keepalive-body"))
            assertTrue(title.text.toString().contains("当前机型保活向导"))
            assertTrue(body.text.toString().isNotBlank())
            val allTexts = texts(root)
            assertTrue(
                "Permissions page must expose photo/screenshot permission row",
                allTexts.any { it.contains("相册与截屏权限") }
            )
        } finally {
            controller.pause().stop().destroy()
            shadowOf(Looper.getMainLooper()).idle()
        }
    }

    @Test fun captureEngineRouteOpensEngineSettingsWhileCaptureStaysBackwardCompatible() {
        val engineIntent = Intent(app, MainActivity::class.java).putExtra("page", "CAPTURE_ENGINE")
        val engineController = Robolectric.buildActivity(MainActivity::class.java, engineIntent).setup()
        try {
            val root = engineController.get().window.decorView
            awaitView(root, "durationScopeMode")
            val allTexts = texts(root)
            assertTrue("CAPTURE_ENGINE must render independent duration toggle",
                allTexts.any { it.contains("独立统计应用使用时长") })
            assertTrue("CAPTURE_ENGINE must render standalone projection toggle",
                allTexts.any { it.contains("允许无无障碍独立投屏") })
            // Verify savedInstanceState preserves Page.CAPTURE instead of redirecting to Page.PRIVACY on recreation.
            val saved = android.os.Bundle()
            engineController.saveInstanceState(saved)
            assertEquals("CAPTURE_ENGINE", saved.getString("page"))
        } finally {
            engineController.pause().stop().destroy()
            shadowOf(Looper.getMainLooper()).idle()
        }
    }
}
