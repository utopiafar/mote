package dev.mote.collector

import android.app.Activity
import android.app.Dialog
import android.content.Context
import android.content.ContextWrapper
import android.content.res.Configuration
import android.graphics.Rect
import android.os.Build
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.widget.FrameLayout
import android.widget.LinearLayout
import java.lang.ref.WeakReference
import java.lang.reflect.Proxy
import kotlin.math.roundToInt

/** Material 3 / Android large-screen window width classes (dp). */
internal enum class WindowWidthClass { COMPACT, MEDIUM, EXPANDED }

/** Material 3 / Android large-screen window height classes (dp). */
internal enum class WindowHeightClass { COMPACT, MEDIUM, EXPANDED }

/** Adaptive primary navigation chrome selected automatically from window size. */
internal enum class NavigationChromeMode { BOTTOM_BAR, RAIL, SIDEBAR }

/** Separating folding-feature orientation in window coordinates. */
internal enum class HingeOrientation { VERTICAL, HORIZONTAL }

/** High-level device posture derived from separating folding features. */
internal enum class FoldPosture { FLAT, BOOK, TABLETOP }

/** Normalized folding feature extracted from OEM WindowExtensions or test hooks. */
internal data class FoldingFeatureInfo(
    val bounds: Rect,
    val orientation: HingeOrientation,
    val isSeparating: Boolean,
    val occludes: Boolean,
)

/** Computed horizontal two-pane split geometry (pixels, local to container). */
internal data class HorizontalPaneSplit(
    val leftWidthPx: Int,
    val gapPx: Int,
    val rightWidthPx: Int,
    val alignedToHinge: Boolean,
)

/** Computed vertical tabletop split geometry (pixels, local to container). */
internal data class VerticalPaneSplit(
    val topHeightPx: Int,
    val gapPx: Int,
    val bottomHeightPx: Int,
)

/**
 * Snapshot of current window size class, navigation chrome, and separating hinge posture.
 * Pure value type so layout decisions stay deterministic and unit-testable.
 */
internal data class AdaptiveWindowState(
    val widthPx: Int,
    val heightPx: Int,
    val density: Float,
    val widthDp: Int,
    val heightDp: Int,
    val widthClass: WindowWidthClass,
    val heightClass: WindowHeightClass,
    val navigationMode: NavigationChromeMode,
    val separatingHinge: FoldingFeatureInfo?,
) {
    val posture: FoldPosture
        get() = when (separatingHinge?.orientation) {
            HingeOrientation.VERTICAL -> FoldPosture.BOOK
            HingeOrientation.HORIZONTAL -> FoldPosture.TABLETOP
            null -> FoldPosture.FLAT
        }

    val isWide: Boolean get() = widthClass != WindowWidthClass.COMPACT
    val isExpanded: Boolean get() = widthClass == WindowWidthClass.EXPANDED && heightClass != WindowHeightClass.COMPACT
    val isShortHeight: Boolean get() = heightClass == WindowHeightClass.COMPACT

    fun dpToPx(dp: Int): Int = (dp * density).roundToInt()

    /** Readable single-column maximum width in pixels (unconstrained on compact). */
    fun readableMaxWidthPx(maxWidthDp: Int = DEFAULT_READABLE_MAX_WIDTH_DP): Int =
        if (!isWide) widthPx else minOf(widthPx, dpToPx(maxWidthDp))

    /** Maximum width for modal sheets and floating panels on wide screens. */
    fun sheetMaxWidthPx(maxWidthDp: Int = DEFAULT_SHEET_MAX_WIDTH_DP): Int =
        if (!isWide) ViewGroup.LayoutParams.MATCH_PARENT
        else minOf((widthPx - dpToPx(48)).coerceAtLeast(dpToPx(320)), dpToPx(maxWidthDp))

    /**
     * Computes a horizontal two-pane split for a container starting at [containerLeftInWindowPx]
     * with [availableWidthPx]. Honors a separating vertical hinge when both sides remain usable;
     * otherwise splits cleanly when the container is wide enough for two readable panes.
     */
    fun horizontalTwoPaneSplit(
        availableWidthPx: Int,
        containerLeftInWindowPx: Int = 0,
        minPaneDp: Int = 280,
        leftWeight: Float = 0.5f,
        maxTotalWidthDp: Int = DesignTokens.pageWidth,
    ): HorizontalPaneSplit? {
        if (availableWidthPx <= 0) return null
        val minPanePx = dpToPx(minPaneDp)
        val hinge = separatingHinge?.takeIf { it.orientation == HingeOrientation.VERTICAL }
        if (hinge != null) {
            val localLeft = hinge.bounds.left - containerLeftInWindowPx
            val localRight = hinge.bounds.right - containerLeftInWindowPx
            val breath = dpToPx(HINGE_BREATHING_DP)
            val leftW = (localLeft - breath).coerceAtLeast(0)
            val rightW = (availableWidthPx - localRight - breath).coerceAtLeast(0)
            if (leftW >= minPanePx && rightW >= minPanePx) {
                val gap = (availableWidthPx - leftW - rightW).coerceAtLeast(dpToPx(HINGE_BREATHING_DP * 2))
                return HorizontalPaneSplit(leftW, gap, rightW, alignedToHinge = true)
            }
        }
        val gutter = dpToPx(24)
        val effectiveWidth = minOf(availableWidthPx, dpToPx(maxTotalWidthDp))
        if (effectiveWidth < minPanePx * 2 + gutter) return null
        val usable = effectiveWidth - gutter
        val clampedRatio = leftWeight.coerceIn(0.35f, 0.65f)
        val leftW = (usable * clampedRatio).roundToInt().coerceAtLeast(minPanePx)
        val rightW = (usable - leftW).coerceAtLeast(minPanePx)
        return HorizontalPaneSplit(leftW, gutter, rightW, alignedToHinge = false)
    }

    /**
     * Computes a book-posture shell split (navigation on left of separating vertical hinge,
     * active content strictly on right of hinge) when both halves have adequate width.
     */
    fun bookShellSplit(shellWidthPx: Int, shellLeftInWindowPx: Int = 0): HorizontalPaneSplit? {
        val hinge = separatingHinge?.takeIf { it.orientation == HingeOrientation.VERTICAL } ?: return null
        val localLeft = hinge.bounds.left - shellLeftInWindowPx
        val localRight = hinge.bounds.right - shellLeftInWindowPx
        val minNavPx = dpToPx(RAIL_WIDTH_DP)
        val minContentPx = dpToPx(300)
        if (localLeft < minNavPx) return null
        val rightW = shellWidthPx - localRight
        if (rightW < minContentPx) return null
        val gap = (localRight - localLeft).coerceAtLeast(0)
        return HorizontalPaneSplit(localLeft, gap, rightW, alignedToHinge = true)
    }

    /**
     * Computes a tabletop vertical split for a container starting at [containerTopInWindowPx]
     * with [availableHeightPx]. Disabled while IME is open so keyboard insets keep priority.
     */
    fun tabletopSplit(
        availableHeightPx: Int,
        containerTopInWindowPx: Int = 0,
        imeBottomPx: Int = 0,
        minTopDp: Int = 180,
        minBottomDp: Int = 120,
    ): VerticalPaneSplit? {
        if (imeBottomPx > 0 || availableHeightPx <= 0) return null
        val hinge = separatingHinge?.takeIf { it.orientation == HingeOrientation.HORIZONTAL } ?: return null
        val localTop = hinge.bounds.top - containerTopInWindowPx
        val localBottom = hinge.bounds.bottom - containerTopInWindowPx
        val breath = dpToPx(HINGE_BREATHING_DP)
        val topH = localTop - breath
        val bottomH = availableHeightPx - localBottom - breath
        if (topH < dpToPx(minTopDp) || bottomH < dpToPx(minBottomDp)) return null
        val gap = (availableHeightPx - topH - bottomH).coerceAtLeast(dpToPx(HINGE_BREATHING_DP * 2))
        return VerticalPaneSplit(topH, gap, bottomH)
    }

    companion object {
        const val COMPACT_MAX_WIDTH_DP = 600
        const val EXPANDED_MIN_WIDTH_DP = 840
        const val COMPACT_MAX_HEIGHT_DP = 480
        const val EXPANDED_MIN_HEIGHT_DP = 900
        const val RAIL_WIDTH_DP = 80
        const val SIDEBAR_WIDTH_DP = DesignTokens.sidebarWidth
        const val DEFAULT_READABLE_MAX_WIDTH_DP = 680
        const val WIDE_OVERVIEW_MAX_WIDTH_DP = 920
        const val DEFAULT_SHEET_MAX_WIDTH_DP = 520
        const val HINGE_BREATHING_DP = 8

        fun classify(
            widthPx: Int,
            heightPx: Int,
            density: Float,
            foldingFeatures: List<FoldingFeatureInfo> = emptyList(),
            widthDpOverride: Int? = null,
            heightDpOverride: Int? = null,
        ): AdaptiveWindowState {
            val safeDensity = density.takeIf { it.isFinite() && it > 0f } ?: 1f
            val widthDp = widthDpOverride?.takeIf { it > 0 } ?: (widthPx / safeDensity).roundToInt()
            val heightDp = heightDpOverride?.takeIf { it > 0 } ?: (heightPx / safeDensity).roundToInt()
            val widthClass = when {
                widthDp >= EXPANDED_MIN_WIDTH_DP -> WindowWidthClass.EXPANDED
                widthDp >= COMPACT_MAX_WIDTH_DP -> WindowWidthClass.MEDIUM
                else -> WindowWidthClass.COMPACT
            }
            val heightClass = when {
                heightDp >= EXPANDED_MIN_HEIGHT_DP -> WindowHeightClass.EXPANDED
                heightDp >= COMPACT_MAX_HEIGHT_DP -> WindowHeightClass.MEDIUM
                else -> WindowHeightClass.COMPACT
            }
            val navigationMode = when {
                widthClass == WindowWidthClass.COMPACT -> NavigationChromeMode.BOTTOM_BAR
                widthClass == WindowWidthClass.EXPANDED && heightClass != WindowHeightClass.COMPACT -> NavigationChromeMode.SIDEBAR
                else -> NavigationChromeMode.RAIL
            }
            val separating = foldingFeatures.firstOrNull { feature ->
                feature.isSeparating && isWithinWindow(feature.bounds, widthPx, heightPx)
            }
            return AdaptiveWindowState(
                widthPx = widthPx,
                heightPx = heightPx,
                density = safeDensity,
                widthDp = widthDp,
                heightDp = heightDp,
                widthClass = widthClass,
                heightClass = heightClass,
                navigationMode = navigationMode,
                separatingHinge = separating,
            )
        }

        private fun isWithinWindow(bounds: Rect, widthPx: Int, heightPx: Int): Boolean {
            if (widthPx <= 0 || heightPx <= 0) return false
            // Allow small px rounding tolerance between configuration dp*density and exact physical window bounds.
            val tol = 8
            val spansVertical = bounds.top <= tol && bounds.bottom >= heightPx - tol && bounds.left > 0 && bounds.right < widthPx
            val spansHorizontal = bounds.left <= tol && bounds.right >= widthPx - tol && bounds.top > 0 && bounds.bottom < heightPx
            return spansVertical || spansHorizontal
        }
    }
}

/** Views implementing this interface update in place when window size or folding posture changes. */
internal interface AdaptiveLayoutAware {
    fun onAdaptiveWindowChanged(state: AdaptiveWindowState)
}

/**
 * Resolves live window metrics and observes OEM `androidx.window.extensions.WindowExtensionsProvider`
 * folding features without requiring external runtime dependencies.
 */
internal object AdaptiveWindowMetrics {
    /** Optional test hook allowing deterministic hinge posture injection in JVM & instrumented tests. */
    @Volatile
    internal var testFoldingFeaturesProvider: ((Activity) -> List<FoldingFeatureInfo>?)? = null

    fun current(
        context: Context,
        configuration: Configuration = context.resources.configuration,
        foldingFeatures: List<FoldingFeatureInfo> = emptyList(),
    ): AdaptiveWindowState {
        val activity = findActivity(context)
        val density = configuration.densityDpi.takeIf { it != Configuration.DENSITY_DPI_UNDEFINED && it > 0 }
            ?.let { it / 160f }
            ?: context.resources.displayMetrics.density.takeIf { it.isFinite() && it > 0f }
            ?: 1f
        val configWidthDp = configuration.screenWidthDp.takeIf { it != Configuration.SCREEN_WIDTH_DP_UNDEFINED && it > 0 }
        val configHeightDp = configuration.screenHeightDp.takeIf { it != Configuration.SCREEN_HEIGHT_DP_UNDEFINED && it > 0 }
        val (boundsW, boundsH) = readWindowBoundsPx(activity, context, configWidthDp, configHeightDp, density)
        val resolvedFeatures = (activity?.let { testFoldingFeaturesProvider?.invoke(it) } ?: foldingFeatures)
        val effectiveWidthDp = configWidthDp ?: (boundsW / density).roundToInt()
        val effectiveHeightDp = configHeightDp ?: (boundsH / density).roundToInt()
        val effectiveWidthPx = if (configWidthDp != null && boundsW > 0 && kotlin.math.abs((boundsW / density).roundToInt() - configWidthDp) > 48) {
            (configWidthDp * density).roundToInt()
        } else if (boundsW > 0) boundsW else (effectiveWidthDp * density).roundToInt()
        val effectiveHeightPx = if (configHeightDp != null && boundsH > 0 && kotlin.math.abs((boundsH / density).roundToInt() - configHeightDp) > 48) {
            (configHeightDp * density).roundToInt()
        } else if (boundsH > 0) boundsH else (effectiveHeightDp * density).roundToInt()
        return AdaptiveWindowState.classify(
            widthPx = effectiveWidthPx,
            heightPx = effectiveHeightPx,
            density = density,
            foldingFeatures = resolvedFeatures,
            widthDpOverride = effectiveWidthDp,
            heightDpOverride = effectiveHeightDp,
        )
    }

    private fun readWindowBoundsPx(
        activity: Activity?,
        context: Context,
        configWidthDp: Int?,
        configHeightDp: Int?,
        density: Float,
    ): Pair<Int, Int> {
        if (activity != null && Build.VERSION.SDK_INT >= 30) {
            val bounds = runCatching { activity.windowManager.currentWindowMetrics.bounds }.getOrNull()
            if (bounds != null && bounds.width() > 0 && bounds.height() > 0) {
                return bounds.width() to bounds.height()
            }
        }
        val metrics = context.resources.displayMetrics
        val w = configWidthDp?.let { (it * density).roundToInt() } ?: metrics.widthPixels
        val h = configHeightDp?.let { (it * density).roundToInt() } ?: metrics.heightPixels
        return w to h
    }

    internal fun findActivity(context: Context): Activity? {
        var current: Context? = context
        while (current is ContextWrapper) {
            if (current is Activity) return current
            val base = current.baseContext
            if (base === current) break
            current = base
        }
        return current as? Activity
    }

    /**
     * Subscribes to OEM `androidx.window.extensions.layout.WindowLayoutComponent` when present on
     * the device bootclasspath (Android 12L+ foldables including Pixel Fold / Pixel 9 Pro Fold).
     * Returns a handle whose `close()` unregisters the listener.
     */
    fun observeFoldingFeatures(
        activity: Activity,
        onFeatures: (List<FoldingFeatureInfo>) -> Unit,
    ): AutoCloseable {
        testFoldingFeaturesProvider?.invoke(activity)?.let { injected ->
            onFeatures(injected)
            return AutoCloseable { }
        }
        return runCatching {
            val providerClass = Class.forName("androidx.window.extensions.WindowExtensionsProvider")
            val extensions = providerClass.getMethod("getWindowExtensions").invoke(null) ?: return AutoCloseable { }
            val layoutComponent = extensions.javaClass.getMethod("getWindowLayoutComponent").invoke(extensions) ?: return AutoCloseable { }

            // Discover addWindowLayoutInfoListener(Context|Activity, <ConsumerInterface>) dynamically
            // so Extensions v1 (java.util.function.Consumer) and v2+ (extensions.core Consumer) both work.
            val candidates = layoutComponent.javaClass.methods.filter {
                it.name == "addWindowLayoutInfoListener" &&
                    it.parameterTypes.size == 2 &&
                    it.parameterTypes[1].isInterface
            }
            val addMethod = candidates.firstOrNull { it.parameterTypes[0] == Context::class.java }
                ?: candidates.firstOrNull { it.parameterTypes[0].isAssignableFrom(Activity::class.java) }
                ?: return AutoCloseable { }
            val consumerInterface = addMethod.parameterTypes[1]
            val removeMethod = runCatching {
                layoutComponent.javaClass.getMethod("removeWindowLayoutInfoListener", consumerInterface)
            }.getOrNull()
            val proxy = Proxy.newProxyInstance(consumerInterface.classLoader, arrayOf(consumerInterface)) { proxyInstance, method, args ->
                when (method.name) {
                    "equals" -> args?.firstOrNull() === proxyInstance
                    "hashCode" -> System.identityHashCode(proxyInstance)
                    "toString" -> "WindowLayoutInfoConsumerProxy"
                    "accept" -> {
                        if (!args.isNullOrEmpty()) {
                            val features = parseWindowLayoutInfo(args[0])
                            activity.runOnUiThread {
                                if (!activity.isFinishing && !activity.isDestroyed) onFeatures(features)
                            }
                        }
                        null
                    }
                    else -> null
                }
            }
            addMethod.invoke(layoutComponent, activity, proxy)
            AutoCloseable { runCatching { removeMethod?.invoke(layoutComponent, proxy) } }
        }.getOrDefault(AutoCloseable { })
    }

    internal fun parseWindowLayoutInfo(info: Any?): List<FoldingFeatureInfo> {
        if (info == null) return emptyList()
        return runCatching {
            val rawFeatures = info.javaClass.getMethod("getDisplayFeatures").invoke(info) as? List<*> ?: return emptyList()
            rawFeatures.mapNotNull { feature ->
                if (feature == null) return@mapNotNull null
                val bounds = feature.javaClass.getMethod("getBounds").invoke(feature) as? Rect ?: return@mapNotNull null
                val type = runCatching { feature.javaClass.getMethod("getType").invoke(feature) as? Int }.getOrNull() ?: return@mapNotNull null
                val state = runCatching { feature.javaClass.getMethod("getState").invoke(feature) as? Int }.getOrNull() ?: return@mapNotNull null
                // androidx.window.extensions.layout.FoldingFeature:
                // TYPE_FOLD = 1, TYPE_HINGE = 2; STATE_FLAT = 1, STATE_HALF_OPENED = 2
                val isSeparating = type == 2 || (type == 1 && state == 2)
                val orientation = if (bounds.width() > bounds.height()) HingeOrientation.HORIZONTAL else HingeOrientation.VERTICAL
                val occludes = bounds.width() > 0 && bounds.height() > 0
                FoldingFeatureInfo(Rect(bounds), orientation, isSeparating, occludes)
            }
        }.getOrDefault(emptyList())
    }

    /** Notifies every AdaptiveLayoutAware view inside [root]. */
    fun dispatch(root: View, state: AdaptiveWindowState) {
        if (root is AdaptiveLayoutAware) root.onAdaptiveWindowChanged(state)
        if (root is ViewGroup) {
            for (i in 0 until root.childCount) dispatch(root.getChildAt(i), state)
        }
    }
}

/**
 * Keeps modal bottom sheets constrained to a readable centered width on wide/foldable displays
 * and live-updates them when the owning Activity folds or rotates.
 */
internal object AdaptiveSheets {
    private data class Tracked(val owner: WeakReference<Activity>, val dialog: WeakReference<Dialog>, val maxWidthDp: Int)
    private val tracked = mutableListOf<Tracked>()

    fun applyWindow(
        activity: Activity,
        dialog: Dialog,
        maxWidthDp: Int = AdaptiveWindowState.DEFAULT_SHEET_MAX_WIDTH_DP,
        dimAmount: Float = 0.32f,
        secure: Boolean = false,
    ) {
        val state = (activity as? MoteActivity)?.currentAdaptiveWindowState() ?: AdaptiveWindowMetrics.current(activity)
        val width = state.sheetMaxWidthPx(maxWidthDp)
        dialog.window?.apply {
            setBackgroundDrawable(android.graphics.drawable.ColorDrawable(android.graphics.Color.TRANSPARENT))
            addFlags(WindowManager.LayoutParams.FLAG_DIM_BEHIND)
            if (secure) addFlags(WindowManager.LayoutParams.FLAG_SECURE)
            setDimAmount(dimAmount)
            setGravity(Gravity.BOTTOM or Gravity.CENTER_HORIZONTAL)
            setLayout(width, ViewGroup.LayoutParams.WRAP_CONTENT)
        }
        tracked.removeAll { it.dialog.get() == null || it.owner.get() == null }
        if (tracked.none { it.dialog.get() === dialog }) {
            tracked.add(Tracked(WeakReference(activity), WeakReference(dialog), maxWidthDp))
        }
    }

    fun refreshOwned(activity: Activity, state: AdaptiveWindowState) {
        tracked.removeAll { it.dialog.get() == null || it.owner.get() == null }
        tracked.forEach { entry ->
            val dialog = entry.dialog.get() ?: return@forEach
            if (entry.owner.get() === activity && dialog.isShowing) {
                dialog.window?.apply {
                    setGravity(Gravity.BOTTOM or Gravity.CENTER_HORIZONTAL)
                    setLayout(state.sheetMaxWidthPx(entry.maxWidthDp), ViewGroup.LayoutParams.WRAP_CONTENT)
                }
            }
        }
    }
}

/**
 * Centers its single child and constrains it to [maxWidthDp] on wide screens while keeping
 * full-bleed width on compact displays. Also respects vertical separating hinges on single-pane
 * detail views so text/buttons never sit across a physical fold.
 */
internal class AdaptiveContentFrame(
    context: Context,
    private val maxWidthDp: Int = AdaptiveWindowState.DEFAULT_READABLE_MAX_WIDTH_DP,
    private val avoidVerticalHinge: Boolean = true,
) : FrameLayout(context), AdaptiveLayoutAware {
    private var state: AdaptiveWindowState = AdaptiveWindowMetrics.current(context)
    private var measuredWindowLeft = Int.MIN_VALUE
    private var hingeRelayoutPosted = false

    override fun onAdaptiveWindowChanged(state: AdaptiveWindowState) {
        if (this.state == state) return
        this.state = state
        requestLayout()
    }

    private fun verticalHingeRightStart(activeState: AdaptiveWindowState, windowLeft: Int, availableW: Int): Int? {
        if (!avoidVerticalHinge) return null
        val hinge = activeState.separatingHinge?.takeIf { it.orientation == HingeOrientation.VERTICAL } ?: return null
        val containerLeft = windowLeft + paddingLeft
        if (hinge.bounds.right <= containerLeft || hinge.bounds.left >= containerLeft + availableW) return null
        val localRight = hinge.bounds.right - containerLeft + activeState.dpToPx(AdaptiveWindowState.HINGE_BREATHING_DP)
        return if (availableW - localRight >= activeState.dpToPx(280)) localRight else null
    }

    override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
        hingeRelayoutPosted = false
        val availableW = MeasureSpec.getSize(widthMeasureSpec)
        val modeW = MeasureSpec.getMode(widthMeasureSpec)
        if (availableW <= 0 || modeW == MeasureSpec.UNSPECIFIED) {
            super.onMeasure(widthMeasureSpec, heightMeasureSpec)
            return
        }
        val activeState = (AdaptiveWindowMetrics.findActivity(context) as? MoteActivity)?.currentAdaptiveWindowState() ?: state
        val windowLeft = IntArray(2).also { getLocationInWindow(it) }[0]
        measuredWindowLeft = windowLeft
        val innerW = (availableW - paddingLeft - paddingRight).coerceAtLeast(0)
        val maxPx = if (activeState.isWide) minOf(innerW, activeState.dpToPx(maxWidthDp)) else innerW
        val hingeRightStart = verticalHingeRightStart(activeState, windowLeft, innerW)
        val targetChildW = if (hingeRightStart != null) {
            minOf((innerW - hingeRightStart).coerceAtLeast(0), maxPx)
        } else maxPx

        var maxChildH = 0
        for (i in 0 until childCount) {
            val child = getChildAt(i)
            if (child.visibility == GONE) continue
            val lp = child.layoutParams as MarginLayoutParams
            val childW = (targetChildW - lp.leftMargin - lp.rightMargin).coerceAtLeast(0)
            val childWSpec = MeasureSpec.makeMeasureSpec(childW, MeasureSpec.EXACTLY)
            val childHSpec = getChildMeasureSpec(heightMeasureSpec, paddingTop + paddingBottom + lp.topMargin + lp.bottomMargin, lp.height)
            child.measure(childWSpec, childHSpec)
            maxChildH = maxOf(maxChildH, child.measuredHeight + lp.topMargin + lp.bottomMargin)
        }
        val resolvedH = resolveSize(maxChildH + paddingTop + paddingBottom, heightMeasureSpec)
        setMeasuredDimension(availableW, resolvedH)
    }

    override fun onLayout(changed: Boolean, left: Int, top: Int, right: Int, bottom: Int) {
        val availableW = right - left - paddingLeft - paddingRight
        val activeState = (AdaptiveWindowMetrics.findActivity(context) as? MoteActivity)?.currentAdaptiveWindowState() ?: state
        val windowLeft = IntArray(2).also { getLocationInWindow(it) }[0]
        val hingeRightPaneStart = verticalHingeRightStart(activeState, windowLeft, availableW)
        for (i in 0 until childCount) {
            val child = getChildAt(i)
            if (child.visibility == GONE) continue
            val lp = child.layoutParams as MarginLayoutParams
            val childW = child.measuredWidth
            val childH = child.measuredHeight
            val childLeft = if (hingeRightPaneStart != null) {
                val paneW = (availableW - hingeRightPaneStart).coerceAtLeast(childW)
                paddingLeft + hingeRightPaneStart + ((paneW - childW) / 2).coerceAtLeast(0) + lp.leftMargin
            } else {
                paddingLeft + ((availableW - childW) / 2).coerceAtLeast(0) + lp.leftMargin
            }
            val childTop = paddingTop + lp.topMargin
            child.layout(childLeft, childTop, childLeft + childW, childTop + childH)
        }
        if (avoidVerticalHinge && activeState.separatingHinge?.orientation == HingeOrientation.VERTICAL &&
            measuredWindowLeft != Int.MIN_VALUE && windowLeft != measuredWindowLeft && !hingeRelayoutPosted
        ) {
            hingeRelayoutPosted = true
            post {
                hingeRelayoutPosted = false
                requestLayout()
            }
        }
    }
}

/**
 * Adaptive two-pane container: stacks vertically on compact widths, switches to balanced
 * side-by-side panes on wide displays, and aligns cleanly across a separating vertical hinge
 * in Book posture so neither pane crosses the fold.
 */
internal class AdaptiveTwoPaneLayout(
    context: Context,
    private val primary: View,
    private val secondary: View,
    private val minPaneDp: Int = 280,
    private val primaryWeight: Float = 0.5f,
    private val maxTotalWidthDp: Int = DesignTokens.pageWidth,
) : LinearLayout(context), AdaptiveLayoutAware {
    private val spacer = View(context)
    private var lastTwoPane: Boolean? = null
    private var lastSplit: HorizontalPaneSplit? = null
    private var lastWindowWidthPx = -1
    private var lastWindowLeftPx = Int.MIN_VALUE
    private var measuredWindowLeft = Int.MIN_VALUE
    private var hingeRelayoutPosted = false

    init {
        orientation = VERTICAL
        isBaselineAligned = false
        spacer.visibility = GONE
        addView(primary, LayoutParams(-1, -2))
        addView(spacer, LayoutParams(0, 0))
        addView(secondary, LayoutParams(-1, -2))
    }

    override fun onAdaptiveWindowChanged(state: AdaptiveWindowState) {
        lastWindowWidthPx = -1
        lastWindowLeftPx = Int.MIN_VALUE
        requestLayout()
    }

    override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
        hingeRelayoutPosted = false
        val availableW = (MeasureSpec.getSize(widthMeasureSpec) - paddingLeft - paddingRight).coerceAtLeast(0)
        val activeState = (AdaptiveWindowMetrics.findActivity(context) as? MoteActivity)?.currentAdaptiveWindowState()
            ?: AdaptiveWindowMetrics.current(context)
        val secondaryShown = secondary.visibility != GONE
        val windowLeft = IntArray(2).also { getLocationInWindow(it) }[0]
        measuredWindowLeft = windowLeft
        val split = if (secondaryShown) {
            activeState.horizontalTwoPaneSplit(
                availableWidthPx = availableW,
                containerLeftInWindowPx = windowLeft + paddingLeft,
                minPaneDp = minPaneDp,
                leftWeight = primaryWeight,
                maxTotalWidthDp = maxTotalWidthDp,
            )
        } else null
        val twoPane = split != null
        if (twoPane != lastTwoPane || split != lastSplit || availableW != lastWindowWidthPx || windowLeft != lastWindowLeftPx) {
            lastTwoPane = twoPane
            lastSplit = split
            lastWindowWidthPx = availableW
            lastWindowLeftPx = windowLeft
            applyStructure(split, availableW, activeState)
        }
        super.onMeasure(widthMeasureSpec, heightMeasureSpec)
    }

    override fun onLayout(changed: Boolean, l: Int, t: Int, r: Int, b: Int) {
        super.onLayout(changed, l, t, r, b)
        if (secondary.visibility == GONE) return
        val activeState = (AdaptiveWindowMetrics.findActivity(context) as? MoteActivity)?.currentAdaptiveWindowState()
            ?: AdaptiveWindowMetrics.current(context)
        if (activeState.separatingHinge?.orientation != HingeOrientation.VERTICAL) return
        val actualWindowLeft = IntArray(2).also { getLocationInWindow(it) }[0]
        if (measuredWindowLeft != Int.MIN_VALUE && actualWindowLeft != measuredWindowLeft && !hingeRelayoutPosted) {
            hingeRelayoutPosted = true
            post {
                hingeRelayoutPosted = false
                requestLayout()
            }
        }
    }

    private fun applyStructure(split: HorizontalPaneSplit?, availableW: Int, state: AdaptiveWindowState) {
        if (split != null) {
            orientation = HORIZONTAL
            val totalUsed = split.leftWidthPx + split.gapPx + split.rightWidthPx
            val sidePad = if (split.alignedToHinge) 0 else ((availableW - totalUsed) / 2).coerceAtLeast(0)
            gravity = Gravity.TOP
            primary.layoutParams = LayoutParams(split.leftWidthPx, -2).apply { marginStart = sidePad }
            spacer.visibility = VISIBLE
            spacer.layoutParams = LayoutParams(split.gapPx, 1)
            secondary.layoutParams = LayoutParams(split.rightWidthPx, -2)
        } else {
            orientation = VERTICAL
            gravity = Gravity.CENTER_HORIZONTAL
            val singleW = if (state.isWide) minOf(availableW, state.dpToPx(AdaptiveWindowState.DEFAULT_READABLE_MAX_WIDTH_DP)) else LayoutParams.MATCH_PARENT
            primary.layoutParams = LayoutParams(singleW, -2)
            spacer.visibility = GONE
            spacer.layoutParams = LayoutParams(0, 0)
            secondary.layoutParams = LayoutParams(singleW, -2)
        }
    }
}

/**
 * Drop-in ScrollView that keeps full-width touch scrolling and preserves `child.parent as ScrollView`
 * contracts while constraining its direct content child to a readable centered width on wide
 * screens (and shifting clear of a vertical separating hinge when configured).
 */
internal class AdaptiveScrollView(
    context: Context,
    var maxContentWidthDp: Int = AdaptiveWindowState.DEFAULT_READABLE_MAX_WIDTH_DP,
    var avoidVerticalHinge: Boolean = true,
) : android.widget.ScrollView(context), AdaptiveLayoutAware {
    private var state: AdaptiveWindowState = AdaptiveWindowMetrics.current(context)
    private var measuredWindowLeft = Int.MIN_VALUE
    private var hingeRelayoutPosted = false

    override fun onAdaptiveWindowChanged(state: AdaptiveWindowState) {
        if (this.state == state) return
        this.state = state
        requestLayout()
    }

    private fun activeState(): AdaptiveWindowState =
        (AdaptiveWindowMetrics.findActivity(context) as? MoteActivity)?.currentAdaptiveWindowState()
            ?: AdaptiveWindowMetrics.current(context)

    private fun verticalHingeRightStart(current: AdaptiveWindowState, windowLeft: Int, availableW: Int): Int? {
        if (!avoidVerticalHinge) return null
        val hinge = current.separatingHinge?.takeIf { it.orientation == HingeOrientation.VERTICAL } ?: return null
        val containerLeft = windowLeft + paddingLeft
        if (hinge.bounds.right <= containerLeft || hinge.bounds.left >= containerLeft + availableW) return null
        val localRight = hinge.bounds.right - containerLeft + current.dpToPx(AdaptiveWindowState.HINGE_BREATHING_DP)
        return if (availableW - localRight >= current.dpToPx(280)) localRight else null
    }

    override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
        hingeRelayoutPosted = false
        val availableW = MeasureSpec.getSize(widthMeasureSpec)
        val modeW = MeasureSpec.getMode(widthMeasureSpec)
        val current = activeState()
        state = current
        if (childCount == 0 || availableW <= 0 || modeW == MeasureSpec.UNSPECIFIED || !current.isWide) {
            super.onMeasure(widthMeasureSpec, heightMeasureSpec)
            return
        }
        val innerW = (availableW - paddingLeft - paddingRight).coerceAtLeast(0)
        val maxPx = minOf(innerW, current.dpToPx(maxContentWidthDp))
        val windowLeft = IntArray(2).also { getLocationInWindow(it) }[0]
        measuredWindowLeft = windowLeft
        val hingeRightStart = verticalHingeRightStart(current, windowLeft, innerW)
        val targetW = if (hingeRightStart != null) {
            minOf((innerW - hingeRightStart).coerceAtLeast(0), maxPx)
        } else maxPx

        // Measure the single ScrollView child constrained to targetW while letting ScrollView handle vertical sizing.
        val child = getChildAt(0)
        val lp = child.layoutParams as FrameLayout.LayoutParams
        val childW = (targetW - lp.leftMargin - lp.rightMargin).coerceAtLeast(0)
        val prevWidth = lp.width
        lp.width = childW
        try {
            super.onMeasure(widthMeasureSpec, heightMeasureSpec)
        } finally {
            lp.width = prevWidth
        }
    }

    override fun onLayout(changed: Boolean, l: Int, t: Int, r: Int, b: Int) {
        super.onLayout(changed, l, t, r, b)
        val current = activeState()
        if (childCount == 0 || !current.isWide) return
        val child = getChildAt(0)
        if (child.visibility == GONE) return
        val availableW = (r - l - paddingLeft - paddingRight).coerceAtLeast(0)
        val windowLeft = IntArray(2).also { getLocationInWindow(it) }[0]
        val childW = child.measuredWidth
        if (childW < availableW) {
            val hingeRightStart = verticalHingeRightStart(current, windowLeft, availableW)
            val childLeft = if (hingeRightStart != null) {
                val paneW = (availableW - hingeRightStart).coerceAtLeast(childW)
                paddingLeft + hingeRightStart + ((paneW - childW) / 2).coerceAtLeast(0)
            } else {
                paddingLeft + ((availableW - childW) / 2).coerceAtLeast(0)
            }
            child.layout(childLeft, child.top, childLeft + childW, child.bottom)
        }
        if (avoidVerticalHinge && current.separatingHinge?.orientation == HingeOrientation.VERTICAL &&
            measuredWindowLeft != Int.MIN_VALUE && windowLeft != measuredWindowLeft && !hingeRelayoutPosted
        ) {
            hingeRelayoutPosted = true
            post {
                hingeRelayoutPosted = false
                requestLayout()
            }
        }
    }
}
