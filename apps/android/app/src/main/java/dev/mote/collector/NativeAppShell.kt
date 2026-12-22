package dev.mote.collector

import android.app.Activity
import android.view.View
import android.widget.LinearLayout

/** The shell owns the inset, the navigation owns its surface and internal spacing. */
abstract class NativeDockedNavigation(activity: Activity) : LinearLayout(activity) {
    abstract fun navigationBarInset(value: Int)
    abstract fun refreshPresentation()

    override fun setVisibility(visibility: Int) {
        if (this.visibility == visibility) return
        super.setVisibility(visibility)
        (parent as? NativeAppShell)?.navigationVisibilityChanged()
    }
}

/** Stable presentation slots: the host still owns routes, drafts, permissions and lifecycle. */
internal class NativeAppShell(activity: Activity) : LinearLayout(activity) {
    private val layout get() = NativeUiPacks.registry.layout()
    private var navigationView: NativeDockedNavigation? = null
    private val rail get() = navigationView !is MoteTabBar && layout.navigation == "adaptive" && resources.configuration.screenWidthDp >= 600
    private var renderedRail = rail
    private val column = LinearLayout(activity).apply { orientation = VERTICAL }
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
        orientation = if (rail) HORIZONTAL else VERTICAL
        MoteUi.backgroundColor(this, NativeColorRole.BACKGROUND)
        tag = "native-shell:${layout.identity.id}@${layout.identity.version}"
        addView(column, if (rail) LayoutParams(0, -1, 1f) else LayoutParams(-1, 0, 1f))
        column.addView(presentationNotice)
    }
    fun header(view: View) { column.addView(view) }
    fun content(view: View) { column.addView(view, LayoutParams(-1, 0, 1f)) }
    fun footer(view: View) { column.addView(view) }
    fun navigation(view: NativeDockedNavigation) {
        if (navigationView === view && view.parent === this) return
        navigationView?.let(::removeView)
        if (view.parent === column) column.removeView(view)
        navigationView = view
        if (renderedRail != rail) refreshLayout() else attachNavigation(view)
    }
    private fun attachNavigation(view: NativeDockedNavigation) {
        if (renderedRail) addView(view, 0, LayoutParams(-2, -1)) else addView(view, LayoutParams(-1, -2))
        navigationVisibilityChanged()
    }
    /** Bars are applied by the shell so the dock, not the window behind it, owns the bottom inset. */
    fun systemBars(left: Int, top: Int, right: Int, bottom: Int) {
        barLeft = left; barTop = top; barRight = right; barBottom = bottom
        navigationVisibilityChanged()
    }
    internal fun navigationVisibilityChanged() {
        applySystemBars()
        applyKeyboard()
    }
    private fun docked() = navigationView?.takeIf { !renderedRail && it.parent === this && it.visibility != GONE }
    private fun applySystemBars() {
        val dock = docked()
        setPadding(barLeft, barTop, barRight, if (dock == null) barBottom else 0)
        navigationView?.navigationBarInset(if (renderedRail) 0 else barBottom)
    }
    fun keyboard(inset: Int) { keyboardInset = inset; applyKeyboard() }
    private fun applyKeyboard() {
        // The bottom navigation stays docked under the keyboard; only the page column yields space.
        val reserved = docked()?.measuredHeight ?: paddingBottom
        val bottom = (keyboardInset - reserved).coerceAtLeast(0)
        if (column.paddingBottom != bottom) column.setPadding(0, 0, 0, bottom)
    }
    override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
        // The first measure establishes the dock height, including a changed system inset.
        super.onMeasure(widthMeasureSpec, heightMeasureSpec)
        val previous = column.paddingBottom
        applyKeyboard()
        if (previous != column.paddingBottom) super.onMeasure(widthMeasureSpec, heightMeasureSpec)
    }
    fun refreshLayout() {
        // Reparent only stable shell slots. Existing page Views, editors and listeners stay alive.
        val focused = findFocus()
        val editor = focused as? android.widget.EditText
        val selection = editor?.let { it.selectionStart to it.selectionEnd }
        if (renderedRail != rail) {
            removeAllViews(); orientation = if (rail) HORIZONTAL else VERTICAL
            addView(column, if (rail) LayoutParams(0, -1, 1f) else LayoutParams(-1, 0, 1f))
            renderedRail = rail
            navigationView?.let(::attachNavigation)
            applySystemBars()
            applyKeyboard()
            focused?.requestFocus()
            if (selection != null && selection.first >= 0 && selection.second >= 0) editor.setSelection(selection.first, selection.second)
        }
        navigationView?.refreshPresentation()
        tag = "native-shell:${layout.identity.id}@${layout.identity.version}"
        presentationNotice.text = if (NativeUiPacks.registry.fallbackReason() != null) MoteI18n.text("界面扩展已移除，已恢复内置方案。") + (NativeUiPacks.registry.fallbackLabel()?.text?.let { " · " + it } ?: "") else ""
        presentationNotice.visibility = if (presentationNotice.text.isEmpty()) GONE else VISIBLE
        requestLayout()
    }
}
