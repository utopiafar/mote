package dev.mote.collector

import android.content.Intent
import android.os.SystemClock
import android.view.InputDevice
import android.view.MotionEvent
import android.view.View
import android.widget.EditText
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.filters.SdkSuppress
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File

/** Fresh debug emulator only. All requests stay on the generated local server. */
@RunWith(AndroidJUnit4::class)
@SdkSuppress(minSdkVersion = 30)
class AndroidUxExperienceInstrumentedTest {
    private val instrumentation get() = InstrumentationRegistry.getInstrumentation()
    private val context get() = instrumentation.targetContext

    private fun ActivityScenario<MainActivity>.await(label: String, condition: (MainActivity) -> Boolean) {
        val deadline = SystemClock.elapsedRealtime() + 15_000
        while (SystemClock.elapsedRealtime() < deadline) {
            var ready = false
            onActivity { ready = condition(it) }
            if (ready) return
            Thread.sleep(35)
        }
        fail(label)
    }

    private fun ActivityScenario<MainActivity>.swipeDown() {
        val point = IntArray(2)
        var distance = 0
        onActivity {
            val viewport = it.uxPull()
            viewport.getLocationOnScreen(point)
            point[0] += viewport.width / 2
            point[1] += viewport.height / 4
            distance = minOf(viewport.height / 2, it.moteDp(210))
            assertTrue(distance > it.moteDp(150))
        }
        val down = SystemClock.uptimeMillis()
        for (step in 0..14) {
            val action = when (step) {
                0 -> MotionEvent.ACTION_DOWN
                14 -> MotionEvent.ACTION_UP
                else -> MotionEvent.ACTION_MOVE
            }
            val event = MotionEvent.obtain(down, SystemClock.uptimeMillis(), action,
                point[0].toFloat(), point[1] + distance * step / 14f, 0)
            event.source = InputDevice.SOURCE_TOUCHSCREEN
            try { instrumentation.sendPointerSync(event) } finally { event.recycle() }
            Thread.sleep(14)
        }
    }

    @Test fun chatInsetsAndFourRetainedTabsRefreshInPlaceWithTouch() {
        requireGeneratedUiFixture(context)
        val deadline = SystemClock.elapsedRealtime() + 30_000
        while (QueueStorage.recovering || QueueStorage.maintaining) {
            check(SystemClock.elapsedRealtime() < deadline)
            Thread.sleep(40)
        }
        val settings = Settings(context)
        val original = settings.read()
        require(!settings.enabled && original.server.isBlank() && original.token.isBlank() && context.queue().depth() == 0)
        val prefs = context.getSharedPreferences("mote", 0)
        val previous = prefs.all.toMap()
        AndroidUxFixture().use { fixture ->
            val directory = File(context.noBackupFilesDir, "central-native/" + SourceRules.hash(fixture.origin))
            require(!directory.exists())
            try {
                settings.save(original.copy(server = fixture.origin, token = fixture.token, debugHttp = true,
                    authSignedOut = false, authExpiresAt = 0, authProcess = "", syncMode = "manual", syncPaused = true),
                    confirmCentralEndpoint = true)
                val intent = Intent(context, MainActivity::class.java).putExtra("page", "ASK")
                ActivityScenario.launch<MainActivity>(intent).use { scenario ->
                    scenario.awaitMainUi().assertDockedComposer()
                    val rows = mutableMapOf<String, View>()
                    for (name in AndroidUxFixture.tabs.keys) {
                        scenario.onActivity { it.uxTab(name) }
                        scenario.await("initial $name response") { it.uxText("$name 1") != null && it.uxPull().height > 0 }
                        scenario.onActivity { activity ->
                            val decor = activity.window.decorView
                            if (name == "Feed") decor.findViewWithTag<View>("assistant.feed:filter:grouped").performClick()
                            if (name == "Ideas") decor.findViewWithTag<EditText>("ideas-search").setText("Ideas")
                            rows[name] = requireNotNull(activity.uxText("$name 1"))
                        }
                        if (name == "Feed") {
                            scenario.await("scrollable feed") { it.uxPull().scrollView.canScrollVertically(1) }
                            scenario.onActivity { it.uxPull().scrollView.scrollTo(0, 80) }
                        }
                    }
                    for ((name, path) in AndroidUxFixture.tabs) {
                        scenario.onActivity { activity ->
                            activity.uxTab(name)
                            assertSame("No blank frame on entering $name", rows[name], activity.uxText("$name 1"))
                        }
                        scenario.await("access revalidated for $name") { it.uxPull().isEnabled && it.uxPull().height > 0 }
                        scenario.onActivity { activity ->
                            assertSame(rows[name], activity.uxText("$name 1"))
                            assertEquals(1, fixture.requests.count { it == path })
                            if (name == "Feed") {
                                assertEquals(80, activity.uxPull().scrollView.scrollY)
                                assertTrue(activity.window.decorView.findViewWithTag<View>("assistant.feed:filter:grouped").isSelected)
                            }
                            if (name == "Ideas") {
                                val field = activity.window.decorView.findViewWithTag<EditText>("ideas-search")
                                assertEquals("Ideas", field.text.toString())
                            }
                            activity.uxPull().scrollView.scrollTo(0, 0)
                        }
                        fixture.versions[path] = 2
                        AndroidUxFixture.Hold(path).use { hold ->
                            fixture.hold = hold
                            scenario.swipeDown()
                            scenario.await("touch started a new read for $name") { hold.started.count == 0L && it.uxPull().isRefreshing }
                            scenario.onActivity {
                                assertNotNull("previous $name remains visible", it.uxText("$name 1"))
                                assertTrue(it.uxPull().findViewWithTag<View>("mote-pull-refresh-header").isShown)
                            }
                        }
                        scenario.await("$name updated and indicator collapsed") {
                            it.uxText("$name 2") != null && it.uxText("$name 1") == null &&
                                !it.uxPull().isRefreshing && it.uxPull().scrollView.translationY == 0f
                        }
                    }
                }
            } finally {
                CentralDraftWrites.barrier {}
                val edit = prefs.edit()
                prefs.all.keys.filter { it !in previous }.forEach(edit::remove)
                previous.forEach { (key, value) -> when (value) {
                    is String -> edit.putString(key, value)
                    is Boolean -> edit.putBoolean(key, value)
                    is Int -> edit.putInt(key, value)
                    is Long -> edit.putLong(key, value)
                    is Float -> edit.putFloat(key, value)
                    is Set<*> -> edit.putStringSet(key, value.filterIsInstance<String>().toSet())
                } }
                check(edit.commit())
                CentralSession.get(context).select(original.server)
                if (directory.exists()) check(directory.deleteRecursively())
            }
        }
    }
}
