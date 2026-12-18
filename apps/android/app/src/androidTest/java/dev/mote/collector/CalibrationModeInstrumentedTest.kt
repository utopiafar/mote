package dev.mote.collector

import android.app.UiAutomation
import android.content.ComponentName
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Canvas
import android.view.View
import android.view.ViewGroup
import android.widget.Switch
import android.widget.TextView
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File

@RunWith(AndroidJUnit4::class)
class CalibrationModeInstrumentedTest {
    @Test fun actualDiagnosticsControlsAndScreenshotApiUseOnlyGeneratedEmulatorPages() {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val context = instrumentation.targetContext
        val automation = instrumentation.getUiAutomation(UiAutomation.FLAG_DONT_SUPPRESS_ACCESSIBILITY_SERVICES)
        fun shell(command: String) = automation.executeShellCommand(command).use {
            android.os.ParcelFileDescriptor.AutoCloseInputStream(it).bufferedReader().use { reader -> reader.readText().trim() }
        }
        require(context.packageName == "dev.mote.collector.dev" && shell("getprop ro.boot.qemu") == "1")
        val settings = Settings(context)
        val original = settings.read()
        val originalEnabled = settings.enabled
        val services = shell("settings get secure enabled_accessibility_services")
        val accessibility = shell("settings get secure accessibility_enabled")
        var activity: MainActivity? = null
        fun await(label: String, check: () -> Boolean) {
            val deadline = android.os.SystemClock.elapsedRealtime() + 30_000L
            while (!check()) {
                if (android.os.SystemClock.elapsedRealtime() >= deadline) fail("$label: ${settings.message()}; calibration=${CalibrationMode.status()}")
                Thread.sleep(100)
            }
        }
        fun find(view: View, tag: String): View? {
            if (view.tag == tag) return view
            if (view is ViewGroup) for (i in 0 until view.childCount) find(view.getChildAt(i), tag)?.let { return it }
            return null
        }
        fun diagnostics(): MainActivity {
            val launched = instrumentation.startActivitySync(Intent(context, MainActivity::class.java).putExtra("page", "DIAGNOSTICS")
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK)) as MainActivity
            activity = launched
            await("diagnostics rendered") { var ready = false; instrumentation.runOnMainSync { ready = find(launched.window.decorView, "calibration-mode-switch") != null }; ready }
            return launched
        }
        fun screenshot(launched: MainActivity, name: String) {
            instrumentation.waitForIdleSync()
            Thread.sleep(350)
            instrumentation.runOnMainSync {
                val view = launched.window.decorView
                val image = Bitmap.createBitmap(view.width, view.height, Bitmap.Config.ARGB_8888)
                try { view.draw(Canvas(image)); File(context.noBackupFilesDir, name).outputStream().use { assertTrue(image.compress(Bitmap.CompressFormat.PNG, 100, it)) } }
                finally { image.recycle() }
            }
        }
        fun launchFixture(packageName: String, scene: String) = instrumentation.runOnMainSync {
            context.startActivity(Intent().setComponent(ComponentName(packageName, ExternalFixtureActivity::class.java.name))
                .putExtra("pageScene", scene).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK))
        }
        fun requests() = org.json.JSONObject(Diagnostics(context).export()).getJSONObject("totals").getLong("captureRequests")
        fun fixtureVisible(title: String): Boolean {
            val root = automation.rootInActiveWindow ?: return false
            return try {
                val matches = root.findAccessibilityNodeInfosByText(title)
                try { matches.isNotEmpty() } finally { matches.forEach { it.recycle() } }
            } finally { root.recycle() }
        }
        fun assertNoNewFrames(frames: Int) {
            val deadline = android.os.SystemClock.elapsedRealtime() + 6_000L
            while (android.os.SystemClock.elapsedRealtime() < deadline) {
                assertEquals(frames, CalibrationMode.status().frames)
                Thread.sleep(100)
            }
        }
        try {
            CalibrationMode.stop()
            settings.enabled = false
            val initial = diagnostics()
            instrumentation.runOnMainSync {
                val toggle = find(initial.window.decorView, "calibration-mode-switch") as Switch
                assertFalse(toggle.isChecked); assertFalse(toggle.isEnabled)
            }
            instrumentation.runOnMainSync { initial.finish() }
            shell("pm grant ${context.packageName} android.permission.POST_NOTIFICATIONS")
            shell("settings put secure enabled_accessibility_services ${context.packageName}/dev.mote.collector.CaptureAccessibilityService")
            shell("settings put secure accessibility_enabled 1")
            shell("input keyevent KEYCODE_WAKEUP"); shell("wm dismiss-keyguard")
            await("accessibility connected") { CaptureAccessibilityService.connected }
            val fixture = context.packageName + ".test"
            settings.save(original.copy(server = "", token = "", syncMode = "manual", mode = "accessibility", intervalSeconds = 5,
                screenCollectionEnabled = true, durationCollectionEnabled = false, notificationCollectionEnabled = false,
                mediaCollectionEnabled = false, deviceEventCollectionEnabled = false, excludedPackages = "", masks = "", chargingOnly = false,
                batteryPauseBelowPct = 0, uploadGate = UploadGateConfig(false),
                appCollectionRules = AppCollectionRules(AppCollectionMode.OFF, mapOf(fixture to AppCollectionMode.SCREENSHOT_STRUCTURED)).json()))
            settings.enabled = true
            val active = diagnostics()
            await("calibration switch enabled") { var enabled = false; instrumentation.runOnMainSync { enabled = (find(active.window.decorView, "calibration-mode-switch") as Switch).isEnabled }; enabled }
            instrumentation.runOnMainSync {
                val toggle = find(active.window.decorView, "calibration-mode-switch") as Switch
                toggle.performClick()
                assertTrue(toggle.isChecked)
            }
            assertTrue(CalibrationMode.status().active)
            await("live countdown rendered") { var value = ""; instrumentation.runOnMainSync { value = (find(active.window.decorView, "calibration-mode-status") as TextView).text.toString() }; value.contains(":") }
            screenshot(active, "stage0-calibration-active.png")
            val previousIds = CalibrationQueue.store(context).pending().map { it.name }.toSet()
            launchFixture(fixture, "article")
            await("generated calibration tree and WebP persisted") { CalibrationMode.status().frames > 0 }
            val config = settings.read()
            val store = CalibrationQueue.store(context)
            val bodies = store.pending().filter { it.name !in previousIds }.mapNotNull { store.read(it, CalibrationQueue.owner(context, config)) }
            assertTrue(bodies.isNotEmpty())
            val body = bodies.first()
            assertEquals(fixture, body.getString("packageName"))
            assertTrue(body.getJSONObject("rawUiTree").toString().contains("Generated article title"))
            assertEquals("image/webp", body.getString("screenshotMime"))
            val bytes = java.util.Base64.getDecoder().decode(body.getString("screenshotBase64"))
            assertEquals("RIFF", String(bytes.copyOfRange(0, 4)))
            assertEquals("WEBP", String(bytes.copyOfRange(8, 12)))
            assertTrue(context.queue().syncIds(limit = 100).mapNotNull { context.queue().capture(it) }.none { it.optString("source") == "screen" })
            val frames = CalibrationMode.status().frames
            val beforeSecure = requests()
            launchFixture(fixture, "secure")
            await("generated secure page visible") { fixtureVisible("Generated secure article title") }
            await("secure screenshot attempted") { requests() > beforeSecure }
            assertNoNewFrames(frames)
            launchFixture(fixture, "password")
            await("generated password page visible") { fixtureVisible("Generated password article title") }
            assertNoNewFrames(frames)
            assertTrue(store.pending().mapNotNull { store.read(it, CalibrationQueue.owner(context, config)) }.none {
                it.getJSONObject("rawUiTree").toString().contains("Generated secure article title") ||
                    it.getJSONObject("rawUiTree").toString().contains("Generated password article title")
            })
            val stopped = diagnostics()
            instrumentation.runOnMainSync {
                assertTrue(find(stopped.window.decorView, "calibration-mode-stop")!!.performClick())
                assertFalse((find(stopped.window.decorView, "calibration-mode-switch") as Switch).isChecked)
            }
            assertFalse(CalibrationMode.status().active)
            screenshot(stopped, "stage0-calibration-stopped.png")
        } finally {
            CalibrationMode.stop(); settings.enabled = false
            activity?.let { instrumentation.runOnMainSync { it.finish() } }
            await("capture drained") { ConnectionGuard.processing.get() == 0 }
            settings.save(original); settings.enabled = originalEnabled
            shell("settings put secure enabled_accessibility_services $services")
            shell("settings put secure accessibility_enabled $accessibility")
        }
    }
}
