package dev.mote.collector

import android.app.Activity
import android.os.Build
import android.view.View
import android.view.WindowInsets
import android.widget.LinearLayout

/** The shell owns the inset, the navigation owns its surface and internal spacing. */
abstract class NativeDockedNavigation(activity: Activity) : LinearLayout(activity) {
    abstract fun navigationBarInset(value: Int)
    abstract fun refreshPresentation()

    internal open fun supportsAdaptiveRail(): Boolean = false
    internal open fun setNavigationChromeMode(mode: NavigationChromeMode) = Unit
    internal open fun edgeInsets(start: Int, top: Int, bottom: Int) {
        navigationBarInset(bottom)
    }

    override fun setVisibility(visibility: Int) {
        if (this.visibility == visibility) return
        super.setVisibility(visibility)
        (parent as? NativeAppShell)?.navigationVisibilityChanged()
    }
}

/** Stable presentation slots: the host still owns routes, drafts, permissions and lifecycle. */
internal class NativeAppShell(private val activity: Activity) : LinearLayout(activity), AdaptiveLayoutAware {
    private val layout get() = NativeUiPacks.registry.layout()
    private var navigationView: NativeDockedNavigation? = null
    private var windowState: AdaptiveWindowState = resolveState()
    private val desiredMode: NavigationChromeMode
        get() = when {
            navigationView?.supportsAdaptiveRail() == true -> windowState.navigationMode
            navigationView != null && navigationView !is MoteTabBar && layout.navigation == "adaptive" && windowState.isWide ->
                NavigationChromeMode.RAIL
            else -> NavigationChromeMode.BOTTOM_BAR
        }
    private val rail get() = desiredMode != NavigationChromeMode.BOTTOM_BAR
    private var renderedMode: NavigationChromeMode = NavigationChromeMode.BOTTOM_BAR
    private var renderedRail = false
    private val column = LinearLayout(activity).apply { orientation = VERTICAL }
    private val bookHingeSpacer = View(activity).apply { visibility = GONE; tag = "shell-book-hinge-spacer" }
    private val tabletopHingeSpacer = View(activity).apply { visibility = GONE; tag = "shell-tabletop-hinge-spacer" }
    private var contentView: View? = null
    private val footerViews = mutableListOf<View>()
    private var keyboardInset = 0
    private var barLeft = 0
    private var barTop = 0
    private var barRight = 0
    private var barBottom = 0
    private val presentationNotice = android.widget.TextView(activity).apply {
        visibility = GONE; tag = "native-presentation-notice"; MoteUi.type(this, NativeFontRole.SUPPORT); MoteUi.textColor(this, NativeColorRole.MUTED)
        setPadding(context.moteDp(MoteTheme.spacePage), context.moteDp(MoteTheme.spaceInline), context.moteDp(MoteTheme.spacePage), context.moteDp(MoteTheme.spaceInline))
        accessibilityLiveRegion = ACCESSIBILITY_LIVE_REGION_POLITE
    }

    init {
        orientation = VERTICAL
        MoteUi.backgroundColor(this, NativeColorRole.BACKGROUND)
        tag = "native-shell:${layout.identity.id}@${layout.identity.version}"
        addView(column, LayoutParams(-1, 0, 1f))
        column.addView(presentationNotice)
        column.addView(tabletopHingeSpacer, LayoutParams(-1, 0))
    }

    private fun resolveState(): AdaptiveWindowState =
        (activity as? MoteActivity)?.currentAdaptiveWindowState() ?: AdaptiveWindowMetrics.current(activity)

    override fun onAdaptiveWindowChanged(state: AdaptiveWindowState) {
        if (windowState == state) return
        windowState = state
        refreshLayout()
    }

    fun header(view: View) {
        val insertIndex = contentView?.let { column.indexOfChild(it) }?.takeIf { it >= 0 }
            ?: column.indexOfChild(tabletopHingeSpacer).coerceAtLeast(1)
        column.addView(view, insertIndex)
    }

    fun content(view: View) {
        contentView = view
        val spacerIndex = column.indexOfChild(tabletopHingeSpacer).coerceAtLeast(0)
        column.addView(view, spacerIndex, LayoutParams(-1, 0, 1f))
    }

    fun footer(view: View) {
        footerViews += view
        column.addView(view)
    }

    fun navigation(view: NativeDockedNavigation) {
        if (navigationView === view && view.parent === this) return
        navigationView?.let(::removeView)
        if (view.parent === column) column.removeView(view)
        navigationView = view
        windowState = resolveState()
        val mode = desiredMode
        renderedMode = mode
        view.setNavigationChromeMode(mode)
        if (renderedRail != rail) refreshLayout() else attachNavigation(view)
    }

    private fun attachNavigation(view: NativeDockedNavigation) {
        if (renderedRail) {
            if (bookHingeSpacer.parent === this) removeView(bookHingeSpacer)
            addView(view, 0, LayoutParams(-2, -1))
            addView(bookHingeSpacer, 1, LayoutParams(0, -1))
        } else {
            if (bookHingeSpacer.parent === this) removeView(bookHingeSpacer)
            addView(view, LayoutParams(-1, -2))
        }
        navigationVisibilityChanged()
    }

    /** Bars are applied by the shell so the dock or leading rail owns its edge inset cleanly. */
    fun systemBars(left: Int, top: Int, right: Int, bottom: Int) {
        barLeft = left; barTop = top; barRight = right; barBottom = bottom
        navigationVisibilityChanged()
    }

    internal fun navigationVisibilityChanged() {
        applySystemBars()
        applyKeyboard()
    }

    private fun activeNav() = navigationView?.takeIf { it.parent === this && it.visibility != GONE }
    private fun docked() = activeNav()?.takeIf { !renderedRail }
    private fun leadingRail() = activeNav()?.takeIf { renderedRail }

    private fun applySystemBars() {
        val dock = docked()
        val leading = leadingRail()
        when {
            leading != null -> {
                // Rail/sidebar paints edge-to-edge on the start, top, and bottom behind bars/cutouts.
                setPadding(0, 0, barRight, 0)
                leading.edgeInsets(start = barLeft, top = barTop, bottom = barBottom)
            }
            dock != null -> {
                setPadding(barLeft, barTop, barRight, 0)
                dock.edgeInsets(start = 0, top = 0, bottom = barBottom)
            }
            else -> {
                setPadding(barLeft, barTop, barRight, barBottom)
                navigationView?.edgeInsets(start = 0, top = 0, bottom = 0)
            }
        }
    }

    fun keyboard(inset: Int) {
        val changed = keyboardInset != inset
        keyboardInset = inset
        applyKeyboard()
        if (changed) requestLayout()
    }

    private fun effectiveKeyboardInset(): Int {
        var effective = keyboardInset
        var ancestor = parent
        while (ancestor is View) {
            if (ancestor is NativeAppShell) effective = maxOf(effective, ancestor.keyboardInset)
            ancestor = ancestor.parent
        }
        if (Build.VERSION.SDK_INT >= 30) {
            rootWindowInsets?.let { ins ->
                if (ins.isVisible(WindowInsets.Type.ime())) {
                    effective = maxOf(effective, ins.getInsets(WindowInsets.Type.ime()).bottom)
                }
            }
        }
        return effective
    }

    private fun applyKeyboard() {
        val leading = leadingRail()
        val top = if (leading != null) barTop else 0
        val bottom = if (leading != null) {
            maxOf(barBottom, keyboardInset)
        } else {
            // The bottom navigation stays docked under the keyboard; only the page column yields space.
            val reserved = docked()?.measuredHeight ?: paddingBottom
            (keyboardInset - reserved).coerceAtLeast(0)
        }
        if (column.paddingTop != top || column.paddingBottom != bottom) {
            column.setPadding(0, top, 0, bottom)
        }
    }

    override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
        val availableW = MeasureSpec.getSize(widthMeasureSpec)
        val availableH = MeasureSpec.getSize(heightMeasureSpec)
        applyHingeGeometry(availableW, availableH)
        // The first measure establishes the dock height, including a changed system inset.
        super.onMeasure(widthMeasureSpec, heightMeasureSpec)
        val previousBottom = column.paddingBottom
        val previousTop = column.paddingTop
        applyKeyboard()
        if (previousBottom != column.paddingBottom || previousTop != column.paddingTop) {
            super.onMeasure(widthMeasureSpec, heightMeasureSpec)
        }
    }

    private fun applyHingeGeometry(availableW: Int, availableH: Int) {
        val current = resolveState()
        windowState = current
        // 1. Book posture (vertical separating hinge): keep leading navigation on the left half
        //    and start content strictly after hinge.right so no text or control crosses the fold.
        val leading = leadingRail()
        val bookSplit = if (leading != null && availableW > 0) {
            val windowLeft = IntArray(2).also { getLocationInWindow(it) }[0]
            current.bookShellSplit(availableW, windowLeft)
        } else null
        var columnAvailableW = (availableW - paddingLeft - paddingRight).coerceAtLeast(0)
        if (leading != null && bookSplit != null) {
            val navDesired = if (renderedMode == NavigationChromeMode.SIDEBAR) {
                current.dpToPx(AdaptiveWindowState.SIDEBAR_WIDTH_DP) + barLeft
            } else {
                current.dpToPx(AdaptiveWindowState.RAIL_WIDTH_DP) + barLeft
            }
            val navW = minOf(navDesired, bookSplit.leftWidthPx)
            val spacerW = ((bookSplit.leftWidthPx - navW) + bookSplit.gapPx + current.dpToPx(AdaptiveWindowState.HINGE_BREATHING_DP)).coerceAtLeast(0)
            leading.layoutParams = (leading.layoutParams as LayoutParams).apply { width = navW; height = LayoutParams.MATCH_PARENT }
            bookHingeSpacer.visibility = if (spacerW > 0) VISIBLE else GONE
            bookHingeSpacer.layoutParams = (bookHingeSpacer.layoutParams as LayoutParams).apply { width = spacerW; height = LayoutParams.MATCH_PARENT }
            columnAvailableW = (availableW - paddingLeft - paddingRight - navW - spacerW).coerceAtLeast(0)
        } else {
            if (leading != null && leading.layoutParams is LayoutParams) {
                val lp = leading.layoutParams as LayoutParams
                if (lp.width != LayoutParams.WRAP_CONTENT) lp.width = LayoutParams.WRAP_CONTENT
                val navW = leading.measuredWidth.takeIf { it > 0 } ?: (
                    (if (renderedMode == NavigationChromeMode.SIDEBAR) {
                        current.dpToPx(AdaptiveWindowState.SIDEBAR_WIDTH_DP)
                    } else {
                        current.dpToPx(AdaptiveWindowState.RAIL_WIDTH_DP)
                    }) + barLeft
                )
                columnAvailableW = (availableW - paddingLeft - paddingRight - navW).coerceAtLeast(0)
            }
            if (bookHingeSpacer.visibility != GONE) bookHingeSpacer.visibility = GONE
        }

        // 2. Tabletop posture (horizontal separating hinge): when a visible footer (composer,
        //    recording deck, or save bar) exists and IME is closed, keep headers+content above the
        //    hinge and place the footer cleanly below the hinge.
        val hasFooter = footerViews.any { it.visibility == VISIBLE }
        val content = contentView
        val imeInset = effectiveKeyboardInset()
        val tabletopSplit = if (hasFooter && content != null && availableH > 0 && imeInset == 0) {
            val windowTop = IntArray(2).also { getLocationInWindow(it) }[1] + paddingTop + column.paddingTop
            val usableH = (availableH - paddingTop - paddingBottom - column.paddingTop - column.paddingBottom).coerceAtLeast(0)
            current.tabletopSplit(usableH, windowTop, imeInset)
        } else null

        if (tabletopSplit != null && content != null) {
            var headersH = 0
            val contentIndex = column.indexOfChild(content)
            for (i in 0 until contentIndex) {
                val child = column.getChildAt(i)
                if (child.visibility == GONE) continue
                child.measure(
                    MeasureSpec.makeMeasureSpec(columnAvailableW, MeasureSpec.AT_MOST),
                    MeasureSpec.makeMeasureSpec(0, MeasureSpec.UNSPECIFIED),
                )
                headersH += child.measuredHeight
            }
            val topContentH = (tabletopSplit.topHeightPx - headersH).coerceAtLeast(current.dpToPx(120))
            content.layoutParams = LayoutParams(-1, topContentH, 0f)
            tabletopHingeSpacer.visibility = VISIBLE
            tabletopHingeSpacer.layoutParams = LayoutParams(-1, tabletopSplit.gapPx)
        } else if (content != null) {
            val lp = content.layoutParams as? LayoutParams
            if (lp == null || lp.height != 0 || lp.weight != 1f) {
                content.layoutParams = LayoutParams(-1, 0, 1f)
            }
            if (tabletopHingeSpacer.visibility != GONE) {
                tabletopHingeSpacer.visibility = GONE
                tabletopHingeSpacer.layoutParams = LayoutParams(-1, 0)
            }
        }
    }

    fun refreshLayout() {
        // Reparent only stable shell slots. Existing page Views, editors and listeners stay alive.
        val focused = findFocus()
        val editor = focused as? android.widget.EditText
        val selection = editor?.let { it.selectionStart to it.selectionEnd }
        windowState = resolveState()
        val nextMode = desiredMode
        val nextRail = nextMode != NavigationChromeMode.BOTTOM_BAR
        val modeChanged = renderedMode != nextMode
        val railChanged = renderedRail != nextRail
        renderedMode = nextMode
        if (railChanged) {
            removeAllViews()
            orientation = if (nextRail) HORIZONTAL else VERTICAL
            addView(column, if (nextRail) LayoutParams(0, -1, 1f) else LayoutParams(-1, 0, 1f))
            renderedRail = nextRail
            navigationView?.let { nav ->
                nav.setNavigationChromeMode(nextMode)
                attachNavigation(nav)
            }
            applySystemBars()
            applyKeyboard()
            focused?.requestFocus()
            if (selection != null && selection.first >= 0 && selection.second >= 0) editor.setSelection(selection.first, selection.second)
        } else if (modeChanged) {
            navigationView?.setNavigationChromeMode(nextMode)
            applySystemBars()
            applyKeyboard()
        }
        navigationView?.refreshPresentation()
        tag = "native-shell:${layout.identity.id}@${layout.identity.version}"
        presentationNotice.text = if (NativeUiPacks.registry.fallbackReason() != null) MoteI18n.text("界面扩展已移除，已恢复内置方案。") + (NativeUiPacks.registry.fallbackLabel()?.text?.let { " · " + it } ?: "") else ""
        presentationNotice.visibility = if (presentationNotice.text.isEmpty()) GONE else VISIBLE
        requestLayout()
    }
}
