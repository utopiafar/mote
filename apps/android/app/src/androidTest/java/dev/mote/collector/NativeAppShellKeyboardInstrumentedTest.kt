package dev.mote.collector

import android.content.Intent
import android.graphics.Insets
import android.os.SystemClock
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.filters.SdkSuppress
import android.view.View
import android.view.WindowInsets
import android.widget.TextView
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

/** Dispatch the same raw insets to the production shell as an edge-to-edge window. */
@android.annotation.TargetApi(30)
internal fun ActivityScenario<MainActivity>.assertDockedComposer() {
    val deadline = SystemClock.elapsedRealtime() + 10_000
    var ready = false
    while (!ready && SystemClock.elapsedRealtime() < deadline) {
        onActivity { activity ->
            ready = activity.window.decorView.findViewWithTag<View>("ask-composer")?.let { it.isShown && it.height > 0 } == true
        }
        if (!ready) Thread.sleep(25)
    }
    assertTrue("Chat composer mounted", ready)
    onActivity { activity ->
        val decor = activity.window.decorView
        val tabs = requireNotNull(decor.findViewWithTag<View>("local-tab-bar"))
        val shell = tabs.parent as NativeAppShell
        val composer = requireNotNull(decor.findViewWithTag<View>("ask-composer"))
        val width = shell.width
        val height = shell.height
        fun bottom(view: View): Int {
            val xy = IntArray(2)
            view.getLocationInWindow(xy)
            return xy[1] + view.height
        }
        val actual = requireNotNull(shell.rootWindowInsets)
        fun layout(ime: Int) {
            shell.dispatchApplyWindowInsets(WindowInsets.Builder(actual)
                .setInsets(WindowInsets.Type.ime(), Insets.of(0, 0, 0, ime)).build())
            shell.measure(View.MeasureSpec.makeMeasureSpec(width, View.MeasureSpec.EXACTLY),
                View.MeasureSpec.makeMeasureSpec(height, View.MeasureSpec.EXACTLY))
            shell.layout(shell.left, shell.top, shell.right, shell.bottom)
        }
        layout(0)
        val top = tabs.top
        assertEquals(height, tabs.bottom)
        assertEquals(bottom(shell) - tabs.height, bottom(composer))
        val keyboard = height / 3
        layout(keyboard)
        assertEquals(top, tabs.top)
        assertEquals(height, tabs.bottom)
        assertEquals("Composer ends exactly at the IME top", bottom(shell) - keyboard, bottom(composer))
        layout(0)
        assertEquals(top, tabs.top)
        assertEquals(height, tabs.bottom)
        assertEquals(bottom(shell) - tabs.height, bottom(composer))
        shell.requestApplyInsets()
    }
}


@RunWith(AndroidJUnit4::class)
class NativeAppShellKeyboardInstrumentedTest {
    @SdkSuppress(minSdkVersion = 30)
    @Test fun localTabsStayAtTheWindowBottomWhenChatReceivesImeInsets() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        ActivityScenario.launch<MainActivity>(Intent(context, MainActivity::class.java).putExtra("page", "ASK"))
            .use { it.awaitMainUi().assertDockedComposer() }
    }

    @Test fun badgesAndSelectionUpdateExistingTabControls() {
        ActivityScenario.launch(MainActivity::class.java).use { scenario ->
            scenario.onActivity { activity ->
                val bar = MoteTabBar(activity) {}
                val ideas = MoteNavItem("ideas", "点子", "daily", 30, "lightbulb", "mote.assistant", "ideas")
                val library = MoteNavItem("library", "资料库", "daily", 50, "layout-grid", "mote.library")
                bar.render(listOf(ideas, library), NavBadges(ideas = 6), "library")
                val ideasControl = bar.findViewWithTag<View>("local-tab:ideas")
                val libraryControl = bar.findViewWithTag<View>("local-tab:library")
                bar.setBadges(NavBadges(ideas = 7, library = true))
                bar.select("ideas")
                assertTrue(ideasControl === bar.findViewWithTag<View>("local-tab:ideas"))
                assertTrue(libraryControl === bar.findViewWithTag<View>("local-tab:library"))
                assertTrue(ideasControl.isSelected)
                assertEquals("7", bar.findViewWithTag<TextView>("local-tab-badge:ideas").text.toString())
                assertEquals(View.VISIBLE, bar.findViewWithTag<View>("local-tab-dot:library").visibility)
            }
        }
    }

    @SdkSuppress(minSdkVersion = 30)
    @Test fun bottomNavigationStaysDockedWhileContentYieldsToKeyboard() {
        ActivityScenario.launch(FixtureActivity::class.java).use { scenario ->
            scenario.onActivity { activity ->
                val width = 1080; val height = 2000; val statusBar = 100; val navigationBar = 50; val keyboard = 900
                val shell = NativeAppShell(activity).apply { moteInsets() }
                val content = View(activity)
                val navigation = MotePrimaryNavigation(activity) {}
                shell.header(TextView(activity).apply { text = "Generated header" })
                shell.content(content)
                shell.navigation(navigation)
                fun layout(ime: Int) {
                    shell.dispatchApplyWindowInsets(WindowInsets.Builder()
                        .setInsets(WindowInsets.Type.systemBars(), Insets.of(0, statusBar, 0, navigationBar))
                        .setInsets(WindowInsets.Type.ime(), Insets.of(0, 0, 0, ime)).build())
                    repeat(2) {
                        shell.measure(View.MeasureSpec.makeMeasureSpec(width, View.MeasureSpec.EXACTLY), View.MeasureSpec.makeMeasureSpec(height, View.MeasureSpec.EXACTLY))
                        shell.layout(0, 0, width, height)
                    }
                }
                fun contentBottom() = (content.parent as View).top + content.bottom
                layout(0)
                assertEquals("The dock surface reaches the bottom edge behind the navigation bar", height, navigation.bottom)
                assertEquals("The navigation bar is inner dock padding", activity.moteDp(24) + navigationBar, navigation.paddingBottom)
                assertEquals(0, shell.paddingBottom)
                assertEquals(navigation.top, contentBottom())
                val docked = navigation.top
                layout(keyboard)
                assertEquals("Keyboard does not lift primary navigation", docked, navigation.top)
                assertEquals("Content ends at the keyboard top", height - keyboard, contentBottom())
                layout(0)
                assertEquals(navigation.top, contentBottom())
                navigation.visibility = View.GONE
                layout(0)
                assertEquals("Pages without the dock pad the navigation bar themselves", navigationBar, shell.paddingBottom)
                navigation.visibility = View.VISIBLE
                layout(0)
                assertEquals("The visible dock owns the navigation bar inset again", 0, shell.paddingBottom)
            }
        }
    }
}
