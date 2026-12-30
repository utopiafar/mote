package dev.mote.collector

import android.animation.ValueAnimator
import android.annotation.SuppressLint
import android.content.Context
import android.content.res.ColorStateList
import android.view.Gravity
import android.view.MotionEvent
import android.view.ViewConfiguration
import android.view.animation.DecelerateInterpolator
import android.view.animation.LinearInterpolator
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import dev.mote.collector.ui.MoteGlyph
import kotlin.math.abs

/** Translates the viewport, keeping the page's ScrollView parent and scroll position intact. */
internal class MotePullToRefreshLayout(
    context: Context,
    val scrollView: ScrollView,
) : FrameLayout(context) {
    constructor(context: Context) : this(
        context,
        AdaptiveScrollView(context, maxContentWidthDp = AdaptiveWindowState.DEFAULT_READABLE_MAX_WIDTH_DP, avoidVerticalHinge = false).apply {
            isFillViewport = true
        },
    )

    private val slop = ViewConfiguration.get(context).scaledTouchSlop
    private val trigger = context.moteDp(64).toFloat()
    private val maxPull = context.moteDp(108).toFloat()
    private val icon = ImageView(context).apply { setImageResource(MoteGlyph.REFRESH.drawable) }
    private val label = TextView(context).apply { MoteUi.type(this, NativeFontRole.META) }
    private val header = LinearLayout(context).apply {
        tag = "mote-pull-refresh-header"
        accessibilityLiveRegion = ACCESSIBILITY_LIVE_REGION_POLITE
        gravity = Gravity.CENTER
        addView(icon, LinearLayout.LayoutParams(context.moteDp(20), context.moteDp(20)))
        addView(label, LinearLayout.LayoutParams(-2, -2).apply { marginStart = context.moteDp(8) })
    }
    private var listener: (() -> Unit)? = null
    private var settle: ValueAnimator? = null
    private var spin: ValueAnimator? = null
    private var pointer = MotionEvent.INVALID_POINTER_ID
    private var startX = 0f
    private var startY = 0f
    private var dragging = false
    private var offset = 0f
    private var refreshing = false
    val isRefreshing get() = refreshing

    init {
        tag = "mote-pull-refresh"
        addView(scrollView, LayoutParams(-1, -1))
        addView(header, LayoutParams(-1, trigger.toInt()))
        NativePresentationStyles.bind(header, "refresh") { present() }
        move(0f)
    }

    fun setOnRefreshListener(action: () -> Unit) { listener = action }

    fun triggerRefresh() {
        val action = listener ?: return
        if (!isEnabled || refreshing) return
        setRefreshing(true)
        action()
    }

    fun setRefreshing(value: Boolean) {
        resetTouch()
        refreshing = value
        spin?.cancel()
        spin = null
        present()
        if (value && ValueAnimator.areAnimatorsEnabled()) {
            spin = ValueAnimator.ofFloat(icon.rotation, icon.rotation + 360f).apply {
                duration = 850
                repeatCount = ValueAnimator.INFINITE
                interpolator = LinearInterpolator()
                addUpdateListener { icon.rotation = it.animatedValue as Float }
                start()
            }
        }
        val target = if (value) trigger else 0f
        settle?.cancel()
        settle = null
        if (target == offset || !ValueAnimator.areAnimatorsEnabled()) move(target)
        else settle = ValueAnimator.ofFloat(offset, target).apply {
            duration = 180
            interpolator = DecelerateInterpolator()
            addUpdateListener { move(it.animatedValue as Float) }
            start()
        }
    }

    /** A hidden page must never retain a spinning animator or an unfinished drag. */
    fun reset() {
        resetTouch()
        refreshing = false
        settle?.cancel()
        spin?.cancel()
        settle = null
        spin = null
        move(0f)
        present()
    }

    override fun onDetachedFromWindow() {
        reset()
        super.onDetachedFromWindow()
    }

    private fun present() {
        val ready = offset >= trigger
        val color = (if (ready || refreshing) NativeColorRole.ACCENT else NativeColorRole.MUTED).color()
        icon.imageTintList = ColorStateList.valueOf(color)
        label.setTextColor(color)
        label.text = when {
            refreshing -> MoteI18n.text("正在刷新…")
            ready -> MoteI18n.text("松手刷新")
            else -> MoteI18n.text("下拉刷新")
        }
    }

    private fun move(distance: Float) {
        val wasReady = offset >= trigger
        offset = distance
        scrollView.translationY = distance
        header.translationY = distance - trigger
        header.visibility = if (distance == 0f) INVISIBLE else VISIBLE
        if (!refreshing) icon.rotation = distance / trigger * 270f
        if (wasReady != (distance >= trigger)) present()
    }

    private fun resetTouch() {
        pointer = MotionEvent.INVALID_POINTER_ID
        dragging = false
    }

    private fun canPull() = isEnabled && !refreshing && scrollView.scrollY == 0 && !scrollView.canScrollVertically(-1)

    private fun track(event: MotionEvent) {
        when (event.actionMasked) {
            MotionEvent.ACTION_DOWN -> {
                resetTouch()
                if (!canPull()) return
                pointer = event.getPointerId(0)
                startX = event.x
                startY = event.y
            }
            // Keep the first finger until it lifts. Rebase the remaining finger without a jump.
            MotionEvent.ACTION_POINTER_DOWN -> Unit
            MotionEvent.ACTION_POINTER_UP -> {
                val old = event.actionIndex
                if (event.getPointerId(old) != pointer) return
                val next = if (old == 0) 1 else 0
                startX += event.getX(next) - event.getX(old)
                startY += event.getY(next) - event.getY(old)
                pointer = event.getPointerId(next)
            }
            MotionEvent.ACTION_MOVE -> {
                val index = event.findPointerIndex(pointer)
                if (index < 0 || !canPull()) {
                    if (dragging) setRefreshing(false) else resetTouch()
                    return
                }
                val dy = event.getY(index) - startY
                val dx = abs(event.getX(index) - startX)
                if (!dragging) {
                    if (dy > slop && dy > dx * 1.2f) {
                        dragging = true
                        settle?.cancel()
                        parent?.requestDisallowInterceptTouchEvent(true)
                    } else {
                        if (dx > slop || dy < -slop) resetTouch()
                        return
                    }
                }
                move((dy * .45f).coerceIn(0f, maxPull))
            }
        }
    }

    override fun onInterceptTouchEvent(event: MotionEvent): Boolean {
        when (event.actionMasked) {
            MotionEvent.ACTION_CANCEL, MotionEvent.ACTION_UP -> resetTouch()
            else -> track(event)
        }
        return dragging
    }

    @SuppressLint("ClickableViewAccessibility") // Drag only. Taps stay with the scroll child.
    override fun onTouchEvent(event: MotionEvent): Boolean {
        when (event.actionMasked) {
            MotionEvent.ACTION_CANCEL -> if (dragging) setRefreshing(false) else resetTouch()
            MotionEvent.ACTION_UP -> {
                val refresh = dragging && offset >= trigger && canPull() && listener != null
                if (refresh) triggerRefresh() else if (dragging) setRefreshing(false) else resetTouch()
            }
            else -> track(event)
        }
        return true
    }
}
