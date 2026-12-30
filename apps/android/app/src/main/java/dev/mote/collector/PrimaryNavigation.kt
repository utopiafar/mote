package dev.mote.collector

import android.animation.ValueAnimator
import android.app.Activity
import android.content.Context
import android.content.res.AssetManager
import android.content.res.ColorStateList
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.drawable.ColorDrawable
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import dev.mote.collector.ui.MoteComponents
import dev.mote.collector.ui.MoteGlyph
import org.json.JSONObject
import java.util.concurrent.ConcurrentHashMap

/** Application routes are explicit UI metadata, never inferred from captured content. */
enum class MotePrimaryTab(val titleKey: String, val icon: String, val localPage: String, val route: String) {
    HOME("首页", "overview", "OVERVIEW", "home"),
    LIBRARY("资料库", "library", "LIBRARY", "library"),
    ASK("问一问", "ask", "ASK", "ask"),
    SOURCES("来源", "sources", "SOURCES", "sources"),
    ACTIVITY("活动", "activity", "ACTIVITY", "activity")
}

data class MoteNavigationGroup(val titleKey: String, val pages: List<String>)

/**
 * One authored navigation entry from `assets/ui-navigation.json`. The shell never
 * hardcodes labels, order or membership: the shipped table is the only source.
 */
internal data class MoteNavItem(
    val id: String,
    val label: String,
    val group: String,
    val order: Int,
    val icon: String,
    val packageId: String,
    val badge: String? = null,
)

/** The generated nine-item navigation table (NV1). */
internal class MoteNavCatalog(val items: List<MoteNavItem>) {
    fun daily(available: (MoteNavItem) -> Boolean = { true }): List<MoteNavItem> = group("daily", available)
    fun manage(available: (MoteNavItem) -> Boolean = { true }): List<MoteNavItem> = group("manage", available)

    private fun group(name: String, available: (MoteNavItem) -> Boolean): List<MoteNavItem> =
        items.filter { it.group == name && available(it) }
            .sortedWith(compareBy<MoteNavItem> { it.order }.thenBy { it.id })

    companion object {
        fun fromAssets(assets: AssetManager): MoteNavCatalog =
            parse(assets.open(ASSET).bufferedReader().use { it.readText() })

        fun parse(json: String): MoteNavCatalog {
            val root = JSONObject(json)
            require(root.getInt("schemaVersion") == 1) { "Unsupported native navigation schema" }
            val items = root.getJSONArray("items")
            val parsed = (0 until items.length()).map { index ->
                val value = items.getJSONObject(index)
                val item = MoteNavItem(
                    id = value.getString("id"),
                    label = value.getString("label"),
                    group = value.getString("group"),
                    order = value.getInt("order"),
                    icon = value.getString("icon"),
                    packageId = value.getString("packageId"),
                    badge = value.optString("badge").takeIf { it.isNotBlank() },
                )
                require(item.id.isNotBlank()) { "Navigation item has no id" }
                require(item.label.isNotBlank()) { "Navigation item ${item.id} has no label" }
                require(item.group in setOf("daily", "manage")) { "Navigation item ${item.id} has an unknown group" }
                require(item.order >= 0) { "Navigation item ${item.id} has an invalid order" }
                require(item.icon.isNotBlank()) { "Navigation item ${item.id} has no icon" }
                require(item.packageId.isNotBlank()) { "Navigation item ${item.id} has no package" }
                require(item.badge == null || item.badge in setOf("ideas", "connections")) { "Navigation item ${item.id} has an unknown badge" }
                item
            }
            require(parsed.map { it.id }.toSet().size == parsed.size) { "Navigation item ids must be unique" }
            return MoteNavCatalog(parsed)
        }

        const val ASSET = "ui-navigation.json"
    }
}

/** Rendered badges: server counts plus the local capture-attention dot. */
internal data class NavBadges(
    val ideas: Int? = null,
    val connections: Boolean = false,
    val library: Boolean = false,
) {
    fun ideasLabel(): String? = ideas?.takeIf { it > 0 }?.let { if (it > 99) "99+" else it.toString() }
}

internal object NavBadgeRules {
    /**
     * A successful nav-state response replaces both server badges: an absent
     * key means its plugin is stopped, so the badge disappears. The local
     * library dot is owned by this client and survives every server answer.
     */
    fun read(state: JSONObject, previous: NavBadges): NavBadges {
        val badges = state.optJSONObject("badges") ?: return previous
        val ideas = (badges.opt("ideas") as? Number)?.toInt()?.coerceAtLeast(0)
        return previous.copy(ideas = ideas, connections = badges.optBoolean("connections", false))
    }

    /** Offline, timed out or forbidden: the last rendered badges stand. */
    fun keep(previous: NavBadges): NavBadges = previous
}

/**
 * Registration seam for client-owned tab dots, used by AN6 for the library
 * capture state. Readers run only while the shell renders; a throwing reader
 * never takes the tab bar down.
 */
internal object MoteLocalBadges {
    private val readers = ConcurrentHashMap<String, () -> Boolean>()
    private val listeners = java.util.concurrent.CopyOnWriteArrayList<() -> Unit>()

    fun register(id: String, read: () -> Boolean): () -> Unit {
        readers[id] = read
        return { readers.remove(id, read) }
    }

    fun active(id: String): Boolean = readers[id]?.let { runCatching(it).getOrDefault(false) } ?: false

    /** A producer calls this after a local state change so the bar repaints at once. */
    fun changed() { listeners.toList().forEach { runCatching(it) } }

    fun observe(listener: () -> Unit): () -> Unit {
        listeners += listener
        return { listeners.remove(listener) }
    }
}

/** Lucide names from the authored table resolved onto the shipped line icons. */
internal val MoteNavItem.glyph: MoteGlyph
    get() = when (icon) {
        "message-circle" -> MoteGlyph.ASK
        "newspaper" -> MoteGlyph.PULSE
        "lightbulb" -> MoteGlyph.BOLT
        "square-check" -> MoteGlyph.CHECK
        "layout-grid" -> MoteGlyph.LIBRARY
        "brain" -> MoteGlyph.MEMORY
        "puzzle" -> MoteGlyph.PLUG
        "plug" -> MoteGlyph.LINK
        "sliders-horizontal" -> MoteGlyph.GEAR
        else -> MoteGlyph.FILE
    }

/**
 * Primary navigation chrome. Renders as the compact bottom bar on narrow widths (< 600dp),
 * a compact scrollable rail on medium/short-wide screens, and Mote's 208dp sidebar on expanded
 * unfolded/tablet screens (>= 840dp & height >= 480dp). Daily entries come strictly from the
 * authored table; a stopped package removes its entries without leaving gaps.
 */
internal class MoteTabBar(private val activity: Activity, private val onSelect: (MoteNavItem) -> Unit) : NativeDockedNavigation(activity) {
    private val row = LinearLayout(activity).apply { orientation = HORIZONTAL; isBaselineAligned = false; gravity = Gravity.CENTER }
    private val railScroll = android.widget.ScrollView(activity).apply {
        isVerticalScrollBarEnabled = false
        isFillViewport = true
    }
    private val railColumn = LinearLayout(activity).apply { orientation = VERTICAL }
    private val brandHeader = LinearLayout(activity).apply {
        orientation = HORIZONTAL
        gravity = Gravity.CENTER_VERTICAL
        isBaselineAligned = false
        tag = "rail-m-action"
        isFocusable = true
        isClickable = true
        contentDescription = MoteI18n.text("我的 Mote")
    }
    private val brandDot = View(activity).apply {
        visibility = GONE
        tag = "rail-manage-dot"
        NativePresentationStyles.bind(this, "rail-manage-dot") {
            it.background = MoteUi.shape(activity, NativeColorRole.WARNING, NativeRadiusRole.PILL, false)
        }
    }
    private val manageSection = LinearLayout(activity).apply { orientation = VERTICAL; visibility = GONE }
    private val tabs = linkedMapOf<String, TabView>()
    private val manageRows = linkedMapOf<String, ManageSidebarRow>()
    private val divider = Paint()
    private var selectedId: String? = null
    private var selectedManageId: String? = null
    private var badges = NavBadges()
    private var mode: NavigationChromeMode = NavigationChromeMode.BOTTOM_BAR
    private var startInset = 0
    private var topInset = 0
    private var bottomInset = 0
    private var manageItems: List<MoteNavItem> = emptyList()
    private var manageStatusLabels: Map<String, String> = emptyMap()
    private var managePluginPages: List<CentralPluginPage> = emptyList()
    private var lastManageStructureKey: Triple<List<String>, List<Pair<String, String>>, Boolean>? = null
    private var onSelectManage: (MoteNavItem) -> Unit = {}
    private var onOpenPluginPage: (CentralPluginPage) -> Unit = {}
    private var onOpenExtensions: (() -> Unit)? = null
    private var onOpenManageMenu: () -> Unit = {}

    init {
        orientation = VERTICAL
        setWillNotDraw(false)
        tag = "local-tab-bar"
        brandHeader.setOnClickListener { onOpenManageMenu() }
        railScroll.addView(railColumn, FrameLayout.LayoutParams(-1, -2))
        applyChromeStructure(initial = true)
    }

    override fun supportsAdaptiveRail(): Boolean = true

    override fun setNavigationChromeMode(mode: NavigationChromeMode) {
        if (this.mode == mode) return
        this.mode = mode
        applyChromeStructure(initial = false)
        present()
        invalidate()
    }

    internal fun currentChromeMode(): NavigationChromeMode = mode

    fun configureManage(
        items: List<MoteNavItem>,
        statusLabels: Map<String, String> = emptyMap(),
        pluginPages: List<CentralPluginPage> = emptyList(),
        onSelectManage: (MoteNavItem) -> Unit = {},
        onOpenPluginPage: (CentralPluginPage) -> Unit = {},
        onOpenExtensions: (() -> Unit)? = null,
        onOpenManageMenu: () -> Unit = {},
    ) {
        this.manageItems = items
        this.manageStatusLabels = statusLabels
        this.managePluginPages = pluginPages
        this.onSelectManage = onSelectManage
        this.onOpenPluginPage = onOpenPluginPage
        this.onOpenExtensions = onOpenExtensions
        this.onOpenManageMenu = onOpenManageMenu
        val structureKey = Triple(
            items.map { it.id },
            pluginPages.map { it.pageId to it.label },
            onOpenExtensions != null,
        )
        if (mode == NavigationChromeMode.SIDEBAR && (structureKey != lastManageStructureKey || manageRows.size != items.size)) {
            lastManageStructureKey = structureKey
            rebuildManageSection()
        } else if (mode != NavigationChromeMode.SIDEBAR) {
            lastManageStructureKey = null
            manageSection.visibility = GONE
        }
        present()
    }

    fun selectManage(id: String?) {
        if (selectedManageId == id) return
        selectedManageId = id
        present()
    }

    private fun applyChromeStructure(initial: Boolean) {
        // Detach persistent views cleanly (including brandDot inside RAIL's markWrap) before re-parenting.
        (row.parent as? ViewGroup)?.removeView(row)
        (railScroll.parent as? ViewGroup)?.removeView(railScroll)
        (brandDot.parent as? ViewGroup)?.removeView(brandDot)
        (brandHeader.parent as? ViewGroup)?.removeView(brandHeader)
        (manageSection.parent as? ViewGroup)?.removeView(manageSection)
        railColumn.removeAllViews()
        brandHeader.removeAllViews()
        removeAllViews()

        when (mode) {
            NavigationChromeMode.BOTTOM_BAR -> {
                orientation = VERTICAL
                MoteUi.backgroundColor(this, NativeColorRole.SURFACE)
                row.orientation = HORIZONTAL
                row.gravity = Gravity.CENTER
                row.setPadding(0, 0, 0, 0)
                addView(row, LayoutParams(-1, activity.moteDp(56)))
                reattachTabsForMode()
                applyPaddingForMode()
            }
            NavigationChromeMode.RAIL -> {
                orientation = VERTICAL
                MoteUi.backgroundColor(this, NativeColorRole.SIDEBAR)
                val railW = activity.moteDp(AdaptiveWindowState.RAIL_WIDTH_DP)
                brandHeader.gravity = Gravity.CENTER
                brandHeader.setPadding(0, activity.moteDp(8), 0, activity.moteDp(8))
                brandHeader.minimumHeight = activity.moteDp(56)
                brandHeader.background = MoteUi.clickable(activity, NativeColorRole.TRANSPARENT, NativeRadiusRole.PILL, false)
                val markWrap = FrameLayout(activity)
                markWrap.addView(MoteComponents.mark(activity).apply { importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO },
                    FrameLayout.LayoutParams(activity.moteDp(28), activity.moteDp(28), Gravity.CENTER))
                markWrap.addView(brandDot, FrameLayout.LayoutParams(activity.moteDp(8), activity.moteDp(8), Gravity.TOP or Gravity.END).apply {
                    topMargin = activity.moteDp(4); marginEnd = activity.moteDp(4)
                })
                brandHeader.addView(markWrap, LayoutParams(activity.moteDp(44), activity.moteDp(44)))
                railColumn.addView(brandHeader, LayoutParams(-1, -2).apply { topMargin = activity.moteDp(6); bottomMargin = activity.moteDp(6) })
                row.orientation = VERTICAL
                row.gravity = Gravity.CENTER_HORIZONTAL
                row.setPadding(activity.moteDp(6), 0, activity.moteDp(6), activity.moteDp(12))
                railColumn.addView(row, LayoutParams(-1, -2))
                manageSection.visibility = GONE
                addView(railScroll, LayoutParams(-1, -1))
                reattachTabsForMode()
                applyPaddingForMode()
            }
            NavigationChromeMode.SIDEBAR -> {
                orientation = VERTICAL
                MoteUi.backgroundColor(this, NativeColorRole.SIDEBAR)
                brandHeader.gravity = Gravity.CENTER_VERTICAL
                brandHeader.setPadding(activity.moteDp(16), activity.moteDp(10), activity.moteDp(12), activity.moteDp(10))
                brandHeader.minimumHeight = activity.moteDp(48)
                brandHeader.background = MoteUi.clickable(activity, NativeColorRole.TRANSPARENT, NativeRadiusRole.CONTROL, false)
                brandHeader.addView(MoteComponents.mark(activity).apply { importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO },
                    LayoutParams(activity.moteDp(24), activity.moteDp(24)).apply { marginEnd = activity.moteDp(10) })
                brandHeader.addView(TextView(activity).apply {
                    text = "Mote"
                    MoteUi.type(this, NativeFontRole.SECTION, medium = true)
                    MoteUi.textColor(this, NativeColorRole.SIDEBAR_INK)
                }, LayoutParams(0, -2, 1f))
                brandHeader.addView(brandDot, LayoutParams(activity.moteDp(8), activity.moteDp(8)))
                railColumn.addView(brandHeader, LayoutParams(-1, -2).apply { topMargin = activity.moteDp(8); bottomMargin = activity.moteDp(8) })
                row.orientation = VERTICAL
                row.gravity = Gravity.TOP
                row.setPadding(activity.moteDp(10), 0, activity.moteDp(10), activity.moteDp(8))
                railColumn.addView(row, LayoutParams(-1, -2))
                lastManageStructureKey = null
                rebuildManageSection()
                railColumn.addView(manageSection, LayoutParams(-1, -2))
                addView(railScroll, LayoutParams(-1, -1))
                reattachTabsForMode()
                applyPaddingForMode()
            }
        }
        if (!initial) requestLayout()
    }

    override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
        if (mode != NavigationChromeMode.BOTTOM_BAR && MeasureSpec.getMode(widthMeasureSpec) != MeasureSpec.EXACTLY) {
            val targetDp = if (mode == NavigationChromeMode.SIDEBAR) AdaptiveWindowState.SIDEBAR_WIDTH_DP else AdaptiveWindowState.RAIL_WIDTH_DP
            val desired = startInset + activity.moteDp(targetDp)
            val constrained = if (MeasureSpec.getMode(widthMeasureSpec) == MeasureSpec.AT_MOST) {
                minOf(desired, MeasureSpec.getSize(widthMeasureSpec))
            } else desired
            super.onMeasure(MeasureSpec.makeMeasureSpec(constrained, MeasureSpec.EXACTLY), heightMeasureSpec)
            return
        }
        super.onMeasure(widthMeasureSpec, heightMeasureSpec)
    }

    private fun reattachTabsForMode() {
        val currentTabs = tabs.values.toList()
        row.removeAllViews()
        currentTabs.forEach { tab ->
            tab.applyChromeMode(mode)
            val lp = when (mode) {
                NavigationChromeMode.BOTTOM_BAR -> LayoutParams(0, -1, 1f)
                NavigationChromeMode.RAIL -> LayoutParams(-1, activity.moteDp(56)).apply { bottomMargin = activity.moteDp(4) }
                NavigationChromeMode.SIDEBAR -> LayoutParams(-1, -2).apply { bottomMargin = activity.moteDp(2) }
            }
            row.addView(tab, lp)
        }
    }

    private fun rebuildManageSection() {
        manageSection.removeAllViews()
        manageRows.clear()
        if (mode != NavigationChromeMode.SIDEBAR || manageItems.isEmpty()) {
            manageSection.visibility = GONE
            return
        }
        manageSection.visibility = VISIBLE
        manageSection.setPadding(activity.moteDp(10), activity.moteDp(4), activity.moteDp(10), activity.moteDp(16))
        manageSection.addView(View(activity).apply {
            MoteUi.backgroundColor(this, NativeColorRole.SIDEBAR_BORDER)
        }, LayoutParams(-1, activity.moteDp(1).coerceAtLeast(1)).apply {
            marginStart = activity.moteDp(6); marginEnd = activity.moteDp(6); bottomMargin = activity.moteDp(10)
        })
        manageItems.forEach { item ->
            val rowView = ManageSidebarRow(item)
            manageRows[item.id] = rowView
            manageSection.addView(rowView, LayoutParams(-1, -2).apply { bottomMargin = activity.moteDp(2) })
        }
        if (managePluginPages.isNotEmpty() || onOpenExtensions != null) {
            manageSection.addView(View(activity).apply {
                MoteUi.backgroundColor(this, NativeColorRole.SIDEBAR_BORDER)
            }, LayoutParams(-1, activity.moteDp(1).coerceAtLeast(1)).apply {
                marginStart = activity.moteDp(6); marginEnd = activity.moteDp(6); topMargin = activity.moteDp(8); bottomMargin = activity.moteDp(8)
            })
            manageSection.addView(TextView(activity).apply {
                text = MoteI18n.text("扩展")
                MoteUi.type(this, NativeFontRole.META, medium = true)
                MoteUi.textColor(this, NativeColorRole.SIDEBAR_MUTED)
                setPadding(activity.moteDp(10), activity.moteDp(4), activity.moteDp(10), activity.moteDp(4))
            })
            managePluginPages.forEach { pluginPage ->
                manageSection.addView(sidebarActionRow(
                    glyph = pluginPage.glyph(),
                    label = pluginPage.label,
                    rowTag = "sidebar-plugin:${pluginPage.pageId}",
                    iconColor = NativeColorRole.ACCENT,
                ) { onOpenPluginPage(pluginPage) }, LayoutParams(-1, -2).apply { bottomMargin = activity.moteDp(2) })
            }
            onOpenExtensions?.let { open ->
                manageSection.addView(sidebarActionRow(
                    glyph = MoteGlyph.PLUG,
                    label = MoteI18n.text("插件与扩展"),
                    rowTag = "sidebar-extensions",
                    iconColor = NativeColorRole.SIDEBAR_MUTED,
                ) { open() }, LayoutParams(-1, -2).apply { bottomMargin = activity.moteDp(2) })
            }
        }
    }

    private fun sidebarActionRow(glyph: MoteGlyph, label: String, rowTag: String, iconColor: NativeColorRole, onClick: () -> Unit): LinearLayout =
        LinearLayout(activity).apply {
            orientation = HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            isBaselineAligned = false
            minimumHeight = activity.moteDp(44)
            setPadding(activity.moteDp(10), activity.moteDp(6), activity.moteDp(10), activity.moteDp(6))
            isFocusable = true
            isClickable = true
            tag = rowTag
            contentDescription = label
            background = MoteUi.clickable(activity, NativeColorRole.TRANSPARENT, NativeRadiusRole.CONTROL, false)
            setOnClickListener { onClick() }
            addView(MoteComponents.icon(activity, glyph, iconColor, 18), LayoutParams(activity.moteDp(18), activity.moteDp(18)).apply { marginEnd = activity.moteDp(10) })
            addView(TextView(activity).apply {
                text = label
                maxLines = 2
                ellipsize = android.text.TextUtils.TruncateAt.END
                MoteUi.type(this, NativeFontRole.ACTION)
                MoteUi.textColor(this, NativeColorRole.SIDEBAR_INK)
            }, LayoutParams(0, -2, 1f))
        }

    override fun onDraw(canvas: Canvas) {
        super.onDraw(canvas)
        divider.strokeWidth = resources.displayMetrics.density
        if (mode == NavigationChromeMode.BOTTOM_BAR) {
            divider.color = NativeColorRole.HAIR.color()
            canvas.drawLine(0f, 0f, width.toFloat(), 0f, divider)
        } else {
            divider.color = NativeColorRole.SIDEBAR_BORDER.color()
            val x = width - divider.strokeWidth / 2f
            canvas.drawLine(x, 0f, x, height.toFloat(), divider)
        }
    }

    fun render(items: List<MoteNavItem>, badges: NavBadges, selected: String?) {
        this.badges = badges
        this.selectedId = selected
        row.removeAllViews()
        tabs.clear()
        items.forEach { item ->
            val tab = TabView(item)
            tabs[item.id] = tab
        }
        reattachTabsForMode()
        visibility = if (items.isEmpty()) GONE else VISIBLE
        present()
    }

    fun setBadges(value: NavBadges) {
        if (badges == value) return
        badges = value
        present()
    }

    fun select(id: String?) {
        val manageCleared = selectedManageId != null
        selectedManageId = null
        if (selectedId == id && !manageCleared) return
        selectedId = id
        tabs.forEach { (tabId, tab) -> tab.present(tabId == id, badges, animateSelection = true) }
        manageRows.forEach { (_, row) -> row.present(false, badges, manageStatusLabels[row.item.id]) }
    }

    private fun present() {
        val dailyActive = selectedManageId == null
        tabs.forEach { (id, tab) -> tab.present(dailyActive && id == selectedId, badges) }
        manageRows.forEach { (id, row) -> row.present(id == selectedManageId, badges, manageStatusLabels[id]) }
        brandDot.visibility = if (mode == NavigationChromeMode.RAIL && badges.connections) VISIBLE else GONE
    }

    override fun navigationBarInset(value: Int) {
        bottomInset = value
        applyPaddingForMode()
    }

    override fun edgeInsets(start: Int, top: Int, bottom: Int) {
        startInset = start
        topInset = top
        bottomInset = bottom
        applyPaddingForMode()
    }

    private fun applyPaddingForMode() {
        when (mode) {
            NavigationChromeMode.BOTTOM_BAR -> setPadding(0, 0, 0, activity.moteDp(4) + bottomInset)
            NavigationChromeMode.RAIL, NavigationChromeMode.SIDEBAR -> setPadding(startInset, topInset, 0, bottomInset)
        }
    }

    override fun refreshPresentation() {
        present()
        invalidate()
    }

    fun dockInsets(shell: NativeAppShell) = shell.navigation(this)

    private inner class ManageSidebarRow(val item: MoteNavItem) : LinearLayout(activity) {
        private val icon = ImageView(activity).apply { setImageResource(item.glyph.drawable); importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO }
        private val label = TextView(activity).apply { text = MoteI18n.text(item.label); maxLines = 1; ellipsize = android.text.TextUtils.TruncateAt.END; MoteUi.type(this, NativeFontRole.BODY) }
        private val statusText = TextView(activity).apply {
            visibility = GONE; maxLines = 1; ellipsize = android.text.TextUtils.TruncateAt.END
            MoteUi.type(this, NativeFontRole.META, medium = true)
        }
        private val dot = View(activity).apply {
            visibility = GONE
            tag = "sidebar-manage-dot:${item.id}"
            NativePresentationStyles.bind(this, "manage-dot") { it.background = MoteUi.shape(activity, NativeColorRole.WARNING, NativeRadiusRole.PILL, false) }
        }
        private var active = false

        init {
            orientation = HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            isBaselineAligned = false
            minimumHeight = activity.moteDp(44)
            setPadding(activity.moteDp(10), activity.moteDp(6), activity.moteDp(10), activity.moteDp(6))
            isFocusable = true
            isClickable = true
            tag = "sidebar-manage:${item.id}"
            setOnClickListener { onSelectManage(item) }
            addView(icon, LayoutParams(activity.moteDp(20), activity.moteDp(20)).apply { marginEnd = activity.moteDp(10) })
            val textColumn = LinearLayout(activity).apply {
                orientation = VERTICAL
                addView(label, LayoutParams(-1, -2))
                addView(statusText, LayoutParams(-1, -2).apply { topMargin = activity.moteDp(1) })
            }
            addView(textColumn, LayoutParams(0, -2, 1f))
            addView(dot, LayoutParams(activity.moteDp(8), activity.moteDp(8)).apply { marginStart = activity.moteDp(6) })
            NativePresentationStyles.bind(this, "sidebar-manage-bg") { applyRowVisuals() }
        }

        private fun applyRowVisuals() {
            background = MoteUi.clickable(activity, if (active) NativeColorRole.SIDEBAR_TINT else NativeColorRole.TRANSPARENT, NativeRadiusRole.CONTROL, false)
            icon.imageTintList = ColorStateList.valueOf((if (active) NativeColorRole.ACCENT else NativeColorRole.SIDEBAR_MUTED).color())
            label.setTextColor((if (active) NativeColorRole.SIDEBAR_INK else NativeColorRole.SIDEBAR_MUTED).color())
        }

        fun present(selected: Boolean, value: NavBadges, statusLabel: String?) {
            active = selected
            isSelected = selected
            applyRowVisuals()
            val showDot = item.badge == "connections" && value.connections
            dot.visibility = if (showDot) VISIBLE else GONE
            val shownStatus = statusLabel?.takeIf(String::isNotBlank)
            statusText.text = shownStatus.orEmpty()
            statusText.visibility = if (shownStatus == null) GONE else VISIBLE
            statusText.setTextColor((if (showDot) NativeColorRole.WARNING else NativeColorRole.SIDEBAR_MUTED).color())
            contentDescription = listOfNotNull(
                MoteI18n.text(item.label),
                shownStatus,
                if (showDot) MoteI18n.text("需要处理") else null,
            ).joinToString("，")
        }
    }

    private inner class TabView(val item: MoteNavItem) : LinearLayout(activity) {
        private val icon = ImageView(activity).apply { setImageResource(item.glyph.drawable); importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO }
        private val label = TextView(activity).apply { text = MoteI18n.text(item.label); gravity = Gravity.CENTER; MoteUi.type(this, NativeFontRole.META) }
        private val badge = TextView(activity).apply {
            visibility = GONE; gravity = Gravity.CENTER; minWidth = activity.moteDp(18); minHeight = activity.moteDp(18)
            tag = "local-tab-badge:${item.id}"
            setPadding(activity.moteDp(5), 0, activity.moteDp(5), 0)
            MoteUi.type(this, NativeFontRole.META, medium = true)
            MoteUi.textColor(this, NativeColorRole.ON_ACCENT)
            NativePresentationStyles.bind(this, "nav-badge") { it.background = MoteUi.shape(activity, NativeColorRole.ACCENT, NativeRadiusRole.PILL, false) }
        }
        private val dot = View(activity).apply {
            visibility = GONE
            tag = "local-tab-dot:${item.id}"
            NativePresentationStyles.bind(this, "nav-dot") { it.background = MoteUi.shape(activity, NativeColorRole.WARNING, NativeRadiusRole.PILL, false) }
        }
        private val iconFrame = FrameLayout(activity)
        private var active = false
        private var tabMode: NavigationChromeMode = NavigationChromeMode.BOTTOM_BAR

        init {
            isFocusable = true; isClickable = true; isBaselineAligned = false
            tag = "local-tab:${item.id}"
            setOnClickListener { onSelect(item) }
            applyChromeMode(NavigationChromeMode.BOTTOM_BAR)
            NativePresentationStyles.bind(icon, "nav-icon") { applyColors() }
            NativePresentationStyles.bind(label, "nav-label") { applyColors() }
            NativePresentationStyles.bind(this, "nav-tab-bg") { applyColors() }
        }

        fun applyChromeMode(next: NavigationChromeMode) {
            tabMode = next
            removeAllViews()
            iconFrame.removeAllViews()
            when (next) {
                NavigationChromeMode.BOTTOM_BAR, NavigationChromeMode.RAIL -> {
                    orientation = VERTICAL
                    gravity = Gravity.CENTER
                    minimumHeight = activity.moteDp(if (next == NavigationChromeMode.RAIL) 56 else 48)
                    setPadding(0, activity.moteDp(if (next == NavigationChromeMode.RAIL) 4 else 0), 0, activity.moteDp(if (next == NavigationChromeMode.RAIL) 4 else 0))
                    label.gravity = Gravity.CENTER
                    MoteUi.type(label, NativeFontRole.META)
                    iconFrame.addView(icon, FrameLayout.LayoutParams(activity.moteDp(23), activity.moteDp(23), Gravity.CENTER))
                    iconFrame.addView(badge, FrameLayout.LayoutParams(-2, activity.moteDp(18), Gravity.TOP or Gravity.END).apply {
                        topMargin = activity.moteDp(2); marginEnd = activity.moteDp(4)
                    })
                    addView(iconFrame, LayoutParams(-1, activity.moteDp(26)))
                    addView(label, LayoutParams(-1, -2).apply { topMargin = activity.moteDp(2) })
                    addView(dot, LayoutParams(activity.moteDp(8), activity.moteDp(8)).apply { gravity = Gravity.CENTER_HORIZONTAL; topMargin = activity.moteDp(2) })
                }
                NavigationChromeMode.SIDEBAR -> {
                    orientation = HORIZONTAL
                    gravity = Gravity.CENTER_VERTICAL
                    minimumHeight = activity.moteDp(44)
                    setPadding(activity.moteDp(10), activity.moteDp(6), activity.moteDp(10), activity.moteDp(6))
                    label.gravity = Gravity.START or Gravity.CENTER_VERTICAL
                    MoteUi.type(label, NativeFontRole.BODY, medium = active)
                    addView(icon, LayoutParams(activity.moteDp(20), activity.moteDp(20)).apply { marginEnd = activity.moteDp(10) })
                    addView(label, LayoutParams(0, -2, 1f))
                    addView(dot, LayoutParams(activity.moteDp(8), activity.moteDp(8)).apply { marginStart = activity.moteDp(6) })
                    addView(badge, LayoutParams(-2, activity.moteDp(20)).apply { marginStart = activity.moteDp(6) })
                }
            }
            applyColors()
        }

        private fun applyColors() {
            val activeBg = when (tabMode) {
                NavigationChromeMode.BOTTOM_BAR -> NativeColorRole.TRANSPARENT
                NavigationChromeMode.RAIL, NavigationChromeMode.SIDEBAR ->
                    if (active) NativeColorRole.SIDEBAR_TINT else NativeColorRole.TRANSPARENT
            }
            val radius = if (tabMode == NavigationChromeMode.BOTTOM_BAR) NativeRadiusRole.PILL else NativeRadiusRole.CONTROL
            background = MoteUi.clickable(activity, activeBg, radius, false)
            val iconColor = if (active) NativeColorRole.ACCENT else if (tabMode == NavigationChromeMode.BOTTOM_BAR) NativeColorRole.MUTED else NativeColorRole.SIDEBAR_MUTED
            val labelColor = when {
                active && tabMode == NavigationChromeMode.SIDEBAR -> NativeColorRole.SIDEBAR_INK
                active -> NativeColorRole.ACCENT
                tabMode == NavigationChromeMode.BOTTOM_BAR -> NativeColorRole.MUTED
                else -> NativeColorRole.SIDEBAR_MUTED
            }
            icon.imageTintList = ColorStateList.valueOf(iconColor.color())
            label.setTextColor(labelColor.color())
        }

        fun present(selected: Boolean, value: NavBadges, animateSelection: Boolean = false) {
            if (active != selected) {
                active = selected
                isSelected = selected
                if (tabMode == NavigationChromeMode.SIDEBAR) MoteUi.type(label, NativeFontRole.BODY, medium = selected)
                applyColors()
                icon.animate().cancel()
                icon.alpha = if (selected && animateSelection && ValueAnimator.areAnimatorsEnabled()) .65f else 1f
                if (icon.alpha < 1f) icon.animate().alpha(1f).setDuration(MoteMotion.feedback).setInterpolator(MoteMotion.settle).start()
            } else {
                applyColors()
            }
            val ideas = if (item.badge == "ideas") value.ideasLabel() else null
            if (badge.text != ideas.orEmpty()) badge.text = ideas.orEmpty()
            badge.visibility = if (ideas == null) GONE else VISIBLE
            dot.visibility = if (item.badge == null && item.id == "library" && value.library) VISIBLE else GONE
            val description = listOfNotNull(
                MoteI18n.text(item.label),
                ideas,
                if (dot.visibility == VISIBLE) MoteI18n.text("需要处理") else null,
            ).joinToString("，")
            if (contentDescription != description) contentDescription = description
        }
    }
}

internal data class MoteManageRow(val item: MoteNavItem, val dot: Boolean)

/** The manage rows follow the authored table; only a live connections badge adds its dot. */
internal fun manageRows(items: List<MoteNavItem>, badges: NavBadges): List<MoteManageRow> =
    items.map { MoteManageRow(it, it.badge == "connections" && badges.connections) }

/** The "m" sheet: memory, skills, connections and settings, with their plugin-owned dots. */
internal class MoteManageMenu(private val activity: Activity, private val onSelect: (MoteNavItem) -> Unit) {
    fun show(
        items: List<MoteNavItem>,
        badges: NavBadges,
        statusLabels: Map<String, String> = emptyMap(),
        pluginPages: List<CentralPluginPage> = emptyList(),
        onOpenPluginPage: (CentralPluginPage) -> Unit = {},
        onOpenExtensions: (() -> Unit)? = null,
    ) {
        if (items.isEmpty()) return
        val dialog = android.app.Dialog(activity)
        dialog.requestWindowFeature(android.view.Window.FEATURE_NO_TITLE)
        val content = buildView(
            context = activity,
            rows = manageRows(items, badges),
            statusLabels = statusLabels,
            pluginPages = pluginPages,
            onOpenPluginPage = { page -> dialog.dismiss(); onOpenPluginPage(page) },
            onOpenExtensions = onOpenExtensions?.let { open -> { dialog.dismiss(); open() } },
            onSelect = { item -> dialog.dismiss(); onSelect(item) },
        ).apply { tag = "mote-manage-menu" }
        val scroll = android.widget.ScrollView(activity).apply {
            isFillViewport = false
            addView(content, FrameLayout.LayoutParams(-1, -2))
        }
        dialog.setContentView(scroll)
        dialog.setCanceledOnTouchOutside(true)
        AdaptiveSheets.applyWindow(activity, dialog, dimAmount = 0.35f)
        dialog.show()
        AdaptiveSheets.applyWindow(activity, dialog, dimAmount = 0.35f)
    }

    companion object {
        fun buildView(context: Context, rows: List<MoteManageRow>, onSelect: (MoteNavItem) -> Unit): LinearLayout =
            buildView(context, rows, emptyMap(), emptyList(), {}, null, onSelect)

        fun buildView(context: Context, rows: List<MoteManageRow>, statusLabels: Map<String, String>, onSelect: (MoteNavItem) -> Unit): LinearLayout =
            buildView(context, rows, statusLabels, emptyList(), {}, null, onSelect)

        fun buildView(
            context: Context,
            rows: List<MoteManageRow>,
            statusLabels: Map<String, String>,
            pluginPages: List<CentralPluginPage>,
            onOpenPluginPage: (CentralPluginPage) -> Unit,
            onOpenExtensions: (() -> Unit)?,
            onSelect: (MoteNavItem) -> Unit,
        ): LinearLayout =
            LinearLayout(context).apply {
                orientation = LinearLayout.VERTICAL
                setPadding(context.moteDp(8), context.moteDp(8), context.moteDp(8), context.moteDp(24))
                NativePresentationStyles.bind(this, "sheet-surface") { it.background = MoteUi.shape(context, NativeColorRole.SURFACE, NativeRadiusRole.CONTAINER, true, NativeColorRole.HAIR) }
                addView(View(context).apply {
                    NativePresentationStyles.bind(this, "sheet-handle") { it.background = MoteUi.shape(context, NativeColorRole.HAIR, NativeRadiusRole.PILL, false) }
                }, LinearLayout.LayoutParams(context.moteDp(36), context.moteDp(4)).apply { gravity = Gravity.CENTER_HORIZONTAL; topMargin = context.moteDp(4); bottomMargin = context.moteDp(10) })
                rows.forEachIndexed { index, row ->
                    if (index > 0) addView(MoteComponents.divider(context))
                    val statusLabel = statusLabels[row.item.id]?.takeIf(String::isNotBlank)
                    addView(LinearLayout(context).apply {
                        orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL; isBaselineAligned = false
                        minimumHeight = context.moteDp(56); setPadding(context.moteDp(12), 0, context.moteDp(12), 0)
                        isFocusable = true; isClickable = true
                        tag = "menu:" + MoteI18n.text(row.item.label)
                        contentDescription = listOfNotNull(MoteI18n.text(row.item.label), statusLabel, if (row.dot) MoteI18n.text("需要处理") else null).joinToString("，")
                        background = MoteUi.clickable(context, NativeColorRole.TRANSPARENT, NativeRadiusRole.CONTAINER, false)
                        setOnClickListener { onSelect(row.item) }
                        addView(MoteComponents.icon(context, row.item.glyph, NativeColorRole.INK, 20), LinearLayout.LayoutParams(context.moteDp(20), context.moteDp(20)).apply { marginEnd = context.moteDp(14) })
                        addView(TextView(context).apply {
                            text = MoteI18n.text(row.item.label); MoteUi.type(this, NativeFontRole.BODY); MoteUi.textColor(this, NativeColorRole.INK)
                        }, LinearLayout.LayoutParams(0, -2, 1f))
                        if (statusLabel != null) {
                            addView(TextView(context).apply {
                                text = statusLabel
                                tag = "manage-status:${row.item.id}"
                                MoteUi.type(this, NativeFontRole.META, medium = true)
                                MoteUi.textColor(this, if (row.dot) NativeColorRole.WARNING else NativeColorRole.MUTED)
                            }, LinearLayout.LayoutParams(-2, -2).apply { marginEnd = context.moteDp(8) })
                        }
                        addView(View(context).apply {
                            visibility = if (row.dot) View.VISIBLE else View.GONE
                            tag = "manage-dot:${row.item.id}"
                            NativePresentationStyles.bind(this, "manage-dot") { it.background = MoteUi.shape(context, NativeColorRole.WARNING, NativeRadiusRole.PILL, false) }
                        }, LinearLayout.LayoutParams(context.moteDp(8), context.moteDp(8)).apply { marginEnd = context.moteDp(10) })
                        addView(MoteComponents.icon(context, MoteGlyph.CHEV, NativeColorRole.MUTED, 16), LinearLayout.LayoutParams(context.moteDp(16), context.moteDp(16)))
                    }, LinearLayout.LayoutParams(-1, context.moteDp(56)))
                }
                if (pluginPages.isNotEmpty() || onOpenExtensions != null) {
                    addView(MoteComponents.divider(context))
                    addView(TextView(context).apply {
                        text = MoteI18n.text("扩展")
                        MoteUi.type(this, NativeFontRole.META, medium = true)
                        MoteUi.textColor(this, NativeColorRole.MUTED)
                        setPadding(context.moteDp(12), context.moteDp(10), context.moteDp(12), context.moteDp(4))
                    })
                    pluginPages.forEach { pluginPage ->
                        addView(LinearLayout(context).apply {
                            orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL; isBaselineAligned = false
                            minimumHeight = context.moteDp(52); setPadding(context.moteDp(12), 0, context.moteDp(12), 0)
                            isFocusable = true; isClickable = true
                            tag = "menu-plugin:${pluginPage.pageId}"
                            background = MoteUi.clickable(context, NativeColorRole.TRANSPARENT, NativeRadiusRole.CONTAINER, false)
                            setOnClickListener { onOpenPluginPage(pluginPage) }
                            addView(MoteComponents.icon(context, pluginPage.glyph(), NativeColorRole.ACCENT, 18), LinearLayout.LayoutParams(context.moteDp(20), context.moteDp(20)).apply { marginEnd = context.moteDp(14) })
                            addView(TextView(context).apply {
                                text = pluginPage.label; MoteUi.type(this, NativeFontRole.BODY); MoteUi.textColor(this, NativeColorRole.INK)
                            }, LinearLayout.LayoutParams(0, -2, 1f))
                            addView(MoteComponents.icon(context, MoteGlyph.CHEV, NativeColorRole.MUTED, 16), LinearLayout.LayoutParams(context.moteDp(16), context.moteDp(16)))
                        }, LinearLayout.LayoutParams(-1, context.moteDp(52)))
                    }
                    onOpenExtensions?.let { open ->
                        if (pluginPages.isNotEmpty()) addView(MoteComponents.divider(context))
                        addView(LinearLayout(context).apply {
                            orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL; isBaselineAligned = false
                            minimumHeight = context.moteDp(52); setPadding(context.moteDp(12), 0, context.moteDp(12), 0)
                            isFocusable = true; isClickable = true
                            tag = "menu:扩展与插件"
                            background = MoteUi.clickable(context, NativeColorRole.TRANSPARENT, NativeRadiusRole.CONTAINER, false)
                            setOnClickListener { open() }
                            addView(MoteComponents.icon(context, MoteGlyph.PLUG, NativeColorRole.INK, 18), LinearLayout.LayoutParams(context.moteDp(20), context.moteDp(20)).apply { marginEnd = context.moteDp(14) })
                            addView(TextView(context).apply {
                                text = MoteI18n.text("插件与扩展"); MoteUi.type(this, NativeFontRole.BODY); MoteUi.textColor(this, NativeColorRole.INK)
                            }, LinearLayout.LayoutParams(0, -2, 1f))
                            addView(MoteComponents.icon(context, MoteGlyph.CHEV, NativeColorRole.MUTED, 16), LinearLayout.LayoutParams(context.moteDp(16), context.moteDp(16)))
                        }, LinearLayout.LayoutParams(-1, context.moteDp(52)))
                    }
                }
            }
    }
}

object MoteNavigation {
    const val CHAT = "ask"
    fun centralRoute(page: String): String = when (page) {
        "overview", "chat" -> CHAT
        else -> page
    }

    fun initialLocalPage(): String = "ASK"
    fun initialTabId(): String = "chat"
    /** Which bottom tab owns a local page; null means a manage/detail page keeps the current tab. */
    fun tabId(page: String): String? = when (page) {
        "OVERVIEW", "ASK" -> "chat"
        "FEED" -> "feed"
        "IDEAS" -> "ideas"
        "GOALS" -> "goals"
        "LIBRARY", "NOTES" -> "library"
        else -> null
    }
    val libraryPages = listOf("archive", "materials", "coding", "timeline", "files", "memories", "notes", "imports", "insights")
    // Legacy Coding transport links retain their library context, but are not content types.
    val libraryBrowsePages = libraryPages.filterNot { it == "coding" }
    /** Search reads the same archive as the library pages; it is an entry, not another content type. */
    const val SEARCH = "search"
    fun libraryRoute(page: String) = page in libraryPages || page == SEARCH
    val groups = listOf(
        MoteNavigationGroup("资料库", libraryBrowsePages),
        MoteNavigationGroup("首页", listOf(CHAT, "actions", "assistant.feed", "assistant.matters", "assistant.workbench", "activity")),
        MoteNavigationGroup("来源", listOf("sources", "devices", "connections", "lark")),
        MoteNavigationGroup("管理与维护", listOf("statistics", "processing", "plugins", "settings", "usage", "vault", "developer", "about", "help"))
    )
    fun centralTab(page: String): MotePrimaryTab = when (centralRoute(page)) {
        "actions", "assistant.feed", "assistant.matters", "assistant.workbench" -> MotePrimaryTab.HOME
        CHAT, "conversations" -> MotePrimaryTab.ASK
        "sources", "devices", "connections", "lark" -> MotePrimaryTab.SOURCES
        "activity", "processing" -> MotePrimaryTab.ACTIVITY
        in libraryPages -> MotePrimaryTab.LIBRARY
        else -> MotePrimaryTab.LIBRARY
    }
    fun localTab(page: String): MotePrimaryTab = when (page) {
        "OVERVIEW" -> MotePrimaryTab.HOME
        "LIBRARY", "NOTES" -> MotePrimaryTab.LIBRARY
        "ASK" -> MotePrimaryTab.ASK
        "SOURCES", "CONNECTION", "CAPTURE", "CAPTURE_ENGINE", "PRIVACY", "PROCESSING", "STORAGE", "PERMISSIONS" -> MotePrimaryTab.SOURCES
        "ACTIVITY" -> MotePrimaryTab.ACTIVITY
        else -> MotePrimaryTab.LIBRARY
    }
    fun centralParent(page: String): String? = when {
        page == "sources" || page == "activity" -> null
        page in setOf("devices", "connections", "lark") -> "sources"
        page == "processing" -> "activity"
        page in libraryPages -> "archive".takeUnless { page == it }
        page in setOf("actions", "assistant.feed", "assistant.matters", "assistant.workbench") -> CHAT
        page == "extensions" -> "about"
        page in groups.drop(2).flatMap { it.pages } -> "about".takeUnless { page == it }
        else -> null
    }
    fun isFirstUse(hasConnection: Boolean, captureEnabled: Boolean, lastCapture: String?, hasRecords: Boolean, centralConfirmedEmpty: Boolean = false) =
        (!hasConnection || centralConfirmedEmpty) && !captureEnabled && lastCapture == null && !hasRecords
}
