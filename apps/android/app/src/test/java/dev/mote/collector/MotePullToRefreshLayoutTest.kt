package dev.mote.collector

import android.app.Activity
import android.os.Looper
import android.view.MotionEvent
import android.view.View
import android.widget.FrameLayout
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
import java.time.Duration

@RunWith(RobolectricTestRunner::class)
@Config(application = android.app.Application::class, sdk = [35], qualifiers = "mdpi")
@LooperMode(LooperMode.Mode.PAUSED)
class MotePullToRefreshLayoutTest {
    private lateinit var pull: MotePullToRefreshLayout
    private var calls = 0

    @Before fun setUp() {
        val app = RuntimeEnvironment.getApplication()
        MoteI18n.initialize(app)
        if (runCatching { NativeUiPacks.registry.theme() }.isFailure) NativeUiPacks.initialize(app)
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        val content = View(activity).apply { minimumHeight = 3200 }
        pull = MotePullToRefreshLayout(activity)
        pull.scrollView.addView(content, FrameLayout.LayoutParams(-1, 3200))
        pull.setOnRefreshListener { calls++ }
        val spec = View.MeasureSpec.makeMeasureSpec(720, View.MeasureSpec.EXACTLY)
        pull.measure(spec, spec)
        pull.layout(0, 0, 720, 720)
        assertSame(pull.scrollView, content.parent)
    }

    private fun touch(action: Int, x: Float, y: Float) {
        val event = MotionEvent.obtain(0, 20, action, x, y, 0)
        try { pull.dispatchTouchEvent(event) } finally { event.recycle() }
    }
    private fun drag() {
        touch(MotionEvent.ACTION_DOWN, 120f, 80f)
        touch(MotionEvent.ACTION_MOVE, 120f, 135f)
        touch(MotionEvent.ACTION_MOVE, 120f, 305f)
    }
    private fun collapsed() {
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(400))
        assertFalse(pull.isRefreshing)
        assertEquals(0f, pull.scrollView.translationY)
        assertEquals(View.INVISIBLE, pull.findViewWithTag<View>("mote-pull-refresh-header").visibility)
    }

    @Test fun pullAtTopOnlyRefreshesOnceAndCollapses() {
        drag()
        assertTrue(pull.scrollView.translationY > 64f)
        touch(MotionEvent.ACTION_UP, 120f, 305f)
        assertTrue(pull.isRefreshing)
        pull.triggerRefresh()
        assertEquals(1, calls)
        pull.setRefreshing(false)
        collapsed()
    }

    @Test fun scrolledAndDisabledGesturesStayWithChild() {
        pull.scrollView.scrollTo(0, 500)
        assertEquals(500, pull.scrollView.scrollY)
        drag()
        touch(MotionEvent.ACTION_UP, 120f, 305f)
        pull.scrollView.scrollTo(0, 0)
        pull.isEnabled = false
        drag()
        touch(MotionEvent.ACTION_UP, 120f, 305f)
        assertEquals(0, calls)
        collapsed()
    }

    @Test fun horizontalGestureNeverSwitchesToPull() {
        touch(MotionEvent.ACTION_DOWN, 60f, 60f)
        touch(MotionEvent.ACTION_MOVE, 160f, 90f)
        touch(MotionEvent.ACTION_MOVE, 160f, 390f)
        touch(MotionEvent.ACTION_UP, 160f, 390f)
        assertEquals(0, calls)
        collapsed()
    }

    @Test fun changingTheActiveFingerDoesNotJumpOrTriggerFromTheSecondFingerPosition() {
        fun fingers(action: Int, vararg points: Pair<Int, Float>) {
            val ids = Array(points.size) { i -> MotionEvent.PointerProperties().apply {
                id = points[i].first
                toolType = MotionEvent.TOOL_TYPE_FINGER
            } }
            val coords = Array(points.size) { i -> MotionEvent.PointerCoords().apply {
                x = 120f
                y = points[i].second
            } }
            val event = MotionEvent.obtain(0, 40, action, points.size, ids, coords, 0, 0, 1f, 1f, 0, 0, 0, 0)
            try { pull.dispatchTouchEvent(event) } finally { event.recycle() }
        }
        touch(MotionEvent.ACTION_DOWN, 120f, 80f)
        touch(MotionEvent.ACTION_MOVE, 120f, 140f)
        val before = pull.scrollView.translationY
        assertTrue(before > 0)
        fingers(MotionEvent.ACTION_POINTER_DOWN or (1 shl MotionEvent.ACTION_POINTER_INDEX_SHIFT), 0 to 140f, 7 to 500f)
        fingers(MotionEvent.ACTION_POINTER_UP, 0 to 140f, 7 to 500f)
        fingers(MotionEvent.ACTION_MOVE, 7 to 500f)
        assertEquals(before, pull.scrollView.translationY)
        fingers(MotionEvent.ACTION_UP, 7 to 500f)
        assertEquals(0, calls)
        collapsed()
    }

    @Test fun cancellationAndShortPullDoNotRefresh() {
        drag()
        touch(MotionEvent.ACTION_CANCEL, 120f, 305f)
        collapsed()
        touch(MotionEvent.ACTION_DOWN, 120f, 80f)
        touch(MotionEvent.ACTION_MOVE, 120f, 145f)
        touch(MotionEvent.ACTION_UP, 120f, 145f)
        collapsed()
        assertEquals(0, calls)
    }
}
