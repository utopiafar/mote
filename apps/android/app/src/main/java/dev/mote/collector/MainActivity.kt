package dev.mote.collector

import android.Manifest
import android.app.*
import android.content.ActivityNotFoundException
import android.content.ComponentName
import android.content.Intent
import android.text.Editable
import android.text.TextWatcher
import android.content.pm.PackageManager
import android.graphics.Color
import android.media.projection.MediaProjectionConfig
import android.media.projection.MediaProjectionManager
import android.net.Uri
import android.os.*
import android.provider.Settings as SystemSettings
import android.text.InputType
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.widget.*
import dev.mote.collector.plugins.AssistantPlugin
import dev.mote.collector.plugins.AdministrationConnectionStatus
import dev.mote.collector.plugins.ConnectionServicesSection
import dev.mote.collector.plugins.ManageDestination
import dev.mote.collector.plugins.NativeAdministrationPlugin
import dev.mote.collector.plugins.NativeAskPlugin
import dev.mote.collector.plugins.NativeLibraryPlugin
import dev.mote.collector.plugins.NativeSystemToolsPlugin
import dev.mote.collector.plugins.NativeWorkDiscoveryPlugin
import dev.mote.collector.plugins.NotificationSettings
import dev.mote.collector.plugins.NotificationSettingsValue
import dev.mote.collector.plugins.QuietHours
import dev.mote.collector.plugins.SettingsAction
import dev.mote.collector.ui.MoteComponents
import dev.mote.collector.ui.MoteGlyph
import dev.mote.collector.ui.MoteIconButtonStyle
import dev.mote.collector.ui.moteGlyph
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle
import java.util.concurrent.Executors

class MainActivity : MoteActivity() {
    private lateinit var settings: Settings
    private lateinit var content: LinearLayout
    private lateinit var loadedConfig: CollectorConfig
    private var projectionRequestStamp: String? = null
    private var pageRuleImportTarget: Pair<String, String>? = null
    companion object {
        const val EXTRA_RETURN_TO_CALLER = "returnToCaller"
    }
    private val pageNavigation = PageNavigation()
    private enum class ConnectionOrigin { LOCAL_ASK, LOCAL_ACTIVITY, CENTRAL_CALLER, MANAGE_MENU }
    private var connectionOrigin: ConnectionOrigin? = null
    private var applyingConnectionFields = false
    private lateinit var status: TextView
    private lateinit var captureTitle: TextView
    private lateinit var captureProgress: ProgressBar
    private lateinit var syncStatus: TextView
    private lateinit var totalsStatus: TextView
    private lateinit var technicalStatus: TextView
    private var diagnosticExportStatus: TextView? = null
    private var calibrationSwitch: Switch? = null
    private var calibrationStatus: TextView? = null
    private var calibrationStop: Button? = null
    private var calibrationCounts: TextView? = null
    private var renderingCalibration = false
    private lateinit var captureAction: Button
    private lateinit var centralConnectionTitle: TextView
    private lateinit var centralConnectionStatus: TextView
    private lateinit var saveBar: LinearLayout
    private var applyingSettings = false
    private var pendingSubmission: Map<String, String>? = null
    private lateinit var saveHint: TextView
    private lateinit var pagesHost: FrameLayout
    private val pages = linkedMapOf<Page, View>()
    private lateinit var homeHeader: LinearLayout
    private lateinit var headerMarkAction: View
    private lateinit var headerSyncPill: FrameLayout
    private lateinit var headerSearchAction: ImageView
    private lateinit var headerBackAction: android.widget.ImageButton
    private lateinit var headerDivider: View
    private lateinit var headerTitle: TextView
    private lateinit var headerHeading: LinearLayout
    private lateinit var headerActions: LinearLayout
    private var servicesSection: ConnectionServicesSection? = null
    private var servicesIdentity: Pair<String, Long>? = null
    private var connectionsPhoneSlot: LinearLayout? = null
    private var latestPhoneSync: PhoneSyncView? = null
    private var phoneSyncBusy = false
    private var activeMenuGroup: LinearLayout? = null
    private var centralContent: CentralContent? = null
    private var centralState: Bundle? = null
    private var activityContent: CentralContent? = null
    private var activityState: Bundle? = null
    private var pendingCentralResult: Triple<Int, Int, Intent?>? = null
    private var pendingPageRuleResult: Pair<Int, Intent?>? = null
    private val scrollPositions = mutableMapOf<Page, Int>()
    private lateinit var tabBar: MoteTabBar
    private lateinit var navigationCatalog: MoteNavCatalog
    private var navBadges = NavBadges()
    private var pluginPagesSnapshot: CentralPluginPagesSnapshot? = null
    private var pluginPagesOrigin = ""
    private var pluginPagesGeneration = -1L
    private var selectedTabId = MoteNavigation.initialTabId()
    private val badgeGate = TabReadGate(steadyMs = 30_000, maxBackoffMs = 120_000)
    private var badgeLoading = false
    private var badgeRequested = false
    private var badgeRetry = false
    private var pagesRevision: String? = null
    private var pagesRequested = false
    private val badgeDeadline = Runnable { refreshBadges(force = true) }
    private val badgeEvents = ForegroundEvents { update ->
        if (update.affects("plugin-builds")) pagesRequested = true
        if (update.affects("connections")) libraryView?.connectionsChanged(update.reconnect)
        if (currentPage == Page.SERVICES && update.affects("connections", "plugin-builds")) {
            servicesSection?.load()
        }
        // Hidden sibling tabs retain their views but remember missed hints.
        tabCentrals.forEach { (page, central) ->
            if (page != currentPage) central.assistantUpdates?.invoke(update)
        }
        if (update.affects("nav", "assistant", "library", "ideas-base", "owner-questions", "memory-results", "connections", "plugin-builds")) {
            refreshBadges(force = true)
        }
    }
    private val tabCentrals = linkedMapOf<Page, CentralContent>()
    private val tabCentralStates = mutableMapOf<Page, Bundle>()
    private var localBadgeObserver: (() -> Unit)? = null
    private var renderedTabs: List<MoteNavItem>? = null
    private lateinit var statusStrip: StatusStrip
    private lateinit var todaySummary: TextView
    private var localLibraryBadge: (() -> Unit)? = null
    private var captureAttention = false
    private lateinit var homeSyncDetailStatus: TextView
    private lateinit var homeSyncRate: TextView
    private lateinit var homeSourceList: LinearLayout
    private var sourceSignature: String? = null
    private val homeTask by lazy { UiTask(this) }
    private var captureRangeState: TextView? = null
    internal fun isFirstUseRecordEntry() = firstUse
    private var libraryView: LibraryCaptureView? = null
    private var libraryState: Bundle? = null
    private var processingSave: Button? = null
    private var libraryRecordsRevision = -1L
    private var firstUse = true
    private var homeHasRecords = false
    private val controls = mutableListOf<View>()
    private val controlPages = mutableMapOf<View, Page>()
    private val stableControlKeys = mutableMapOf<View, String>()
    private val fieldLabels = mutableMapOf<EditText, TextView>()
    private var baseline = emptyMap<String, String>()
    private var initializing = true
    private var buildingPage = Page.OVERVIEW
    private val currentPage get() = pageNavigation.current
    private var draftGeneration = 0
    private val Page.title get() = MoteI18n.text(titleKey)
    private val centralTabPages = listOf(Page.FEED, Page.IDEAS, Page.GOALS, Page.MEMORY)
    private val dailyTabPages = setOf(Page.ASK, Page.FEED, Page.IDEAS, Page.GOALS, Page.LIBRARY)
    private val placeholderTabs = mutableSetOf<Page>()
    private var logExportHours = 24
    private data class RetainedDraft(val fields: Map<String, String>, val config: CollectorConfig, val appCapture: AppCaptureEditor.State?)
    private lateinit var name: EditText
    private lateinit var interval: EditText
    private lateinit var excludes: EditText
    private lateinit var screenScopeMode: Spinner
    private val scopeModes = listOf(ScopeMode.BLACKLIST.wire, ScopeMode.WHITELIST.wire)
    private lateinit var screenWhitelistPackages: EditText
    private lateinit var uiPageRules: EditText
    private lateinit var masks: EditText
    private lateinit var appCaptureEditor: AppCaptureEditor
    private lateinit var maskEditor: MaskEditorView
    private lateinit var http: CheckBox
    private lateinit var projectionMode: CheckBox
    private lateinit var projectionStandalone: CheckBox
    private lateinit var appDefaultDuration: CheckBox
    private lateinit var appDefaultScreenshots: CheckBox
    private lateinit var appDefaultStructured: CheckBox
    private lateinit var appDefaultSummary: Button
    private lateinit var appPolicies: EditText
    private lateinit var metadataEnabled: CheckBox
    private lateinit var mediaCollectionEnabled: CheckBox
    private lateinit var mediaContentEnabled: CheckBox
    private lateinit var mediaScopeMode: Spinner
    private lateinit var mediaPackages: EditText
    private lateinit var notificationCollectionEnabled: CheckBox
    private lateinit var notificationContentEnabled: CheckBox
    private lateinit var notificationScopeMode: Spinner
    private lateinit var notificationPackages: EditText
    private lateinit var deviceEventCollectionEnabled: CheckBox
    private lateinit var screenCollectionEnabled: CheckBox
    private lateinit var durationCollectionEnabled: CheckBox
    private lateinit var durationScopeMode: Spinner
    private lateinit var durationPackages: EditText
    private lateinit var mediaStatus: TextView
    private lateinit var imageDedupeMode: Spinner
    private val imageDedupeModes = listOf("off", "exact", "conservative", "balanced", "aggressive")
    private lateinit var jpegQuality: EditText
    private lateinit var captureMaxSide: EditText
    private lateinit var batteryBelow: EditText
    private lateinit var chargingOnly: CheckBox
    private lateinit var ocrMode: Spinner
    private lateinit var ocrAppModes: EditText
    private lateinit var diagnosticEnabled: CheckBox
    private lateinit var imageDedupeDiagnosticsEnabled: CheckBox
    private lateinit var diagnosticInterval: EditText
    private lateinit var gateEnabled: CheckBox
    private lateinit var gateText: EditText
    private lateinit var gateFailure: Spinner
    private val permissionBadges = linkedMapOf<String, TextView>()
    private lateinit var projectionButton: Button
    private var notePoll: Runnable? = null
    private val handler = Handler(Looper.getMainLooper())
    private val uiTask by lazy { UiTask(this) }
    private val statusExecutor = Executors.newSingleThreadExecutor()
    private var statusLoading = false
    private var statusRefreshPending = false
    private var resumed = false
    private val settingsSummaries by lazy { NativeAdministrationPlugin.owner(this).settingsSummary() }
    private val systemTools by lazy { NativeSystemToolsPlugin.owner(this) }
    private var settingsConnectionRow: LinearLayout? = null
    private var settingsConnectionTitle: TextView? = null
    private var settingsConnectionDetail: TextView? = null
    private var connectionCentralValue: TextView? = null
    private var connectionPermissionValue: TextView? = null
    private var connectionStateValue: TextView? = null
    private var connectionTimeValue: TextView? = null
    private var connectionConnectAction: View? = null
    private var connectionDisconnectAction: View? = null
    private var connectionReauthAction: View? = null
    private var localStateJob: kotlinx.coroutines.Job? = null
    private data class StatusSnapshot(val title: String, val action: String, val status: String, val sync: String,
        val totals: String, val technical: String, val connectionTitle: String, val connection: String,
        val media: String, val config: CollectorConfig?, val syncQueue: String, val syncPolicy: String, val syncFacts: String, val captureAttention: Boolean,
        val hasDraft: Boolean, val phoneSync: PhoneSyncView)
    private val refresh = object : Runnable {
        override fun run() { refreshStatus(); loadSourceRows(); refreshBadges(); handler.postDelayed(this, 2000) }
    }
    // UI observation only: the calibration session and durable retries outlive this page.
    private val calibrationRefresh = object : Runnable {
        override fun run() {
            if (!calibrationPageActive()) return
            renderCalibrationStatus()
            handler.postDelayed(this, 1000)
        }
    }
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        // Keep the window full-height on Android 11–14. The shell consumes the raw IME inset.
        if (Build.VERSION.SDK_INT >= 30) window.setDecorFitsSystemWindows(false)
        window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        restoreNavigation(savedInstanceState)
        registerGestureBack { popPageOrFinish() }
        centralState = savedInstanceState?.getBundle("centralContent")
        activityState = savedInstanceState?.getBundle("activityContent")
        centralTabPages.forEach { page -> savedInstanceState?.getBundle("central:${page.name}")?.let { tabCentralStates[page] = it } }
        selectedTabId = savedInstanceState?.getString("selectedTabId") ?: MoteNavigation.initialTabId()
        connectionOrigin = savedInstanceState?.getString("connectionOrigin")?.let { value -> ConnectionOrigin.entries.find { it.name == value } }
            ?: if (savedInstanceState == null && intent.getStringExtra("page") == "CONNECTION" && intent.getBooleanExtra("returnToCentral", false)) ConnectionOrigin.CENTRAL_CALLER else null
        savedInstanceState?.getString("pageRuleImportApp")?.let { id -> pageRuleImportTarget = id to savedInstanceState.getString("pageRuleImportVersion", "") }
        val retained = lastNonConfigurationInstance as? RetainedDraft
        val loading = moteDetailPage()
        val mark = MoteComponents.loadingMark(this, MoteI18n.text("正在读取本机设置…")); loading.addView(mark, LinearLayout.LayoutParams(-1, 0, 1f))
        uiTask.start(MoteI18n.text("正在读取本机设置…"), {}, {
            Settings(applicationContext).let { it to it.read() }
        }) { result ->
            result.onSuccess { (opened, config) ->
                settings = opened
                buildUi(config, savedInstanceState, retained)
                if (resumed) resumeUi()
            }
                .onFailure { failure ->
                    loading.removeView(mark)
                    loading.addView(TextView(this).apply { text = if (failure.message == MoteI18n.text(LocalDataFormat.RESET_MESSAGE)) failure.message else MoteI18n.text("设置无法读取，原数据保留。退出后检查存储或重试") })
                }
        }
    }
    private fun buildUi(config: CollectorConfig, savedInstanceState: Bundle?, retained: RetainedDraft?) {
        loadedConfig = config
        settingsSummaries.committed(config.settingsSummary())
        val root = NativeAppShell(this).apply { moteInsets(topBar = true) }
        val header = LinearLayout(this).apply { gravity = Gravity.CENTER_VERTICAL; setPadding(dp(MoteTheme.spacePage), 0, dp(MoteTheme.spacePage), 0) }
        headerHeading = LinearLayout(this).apply { gravity = Gravity.CENTER_VERTICAL }
        headerActions = LinearLayout(this).apply { gravity = Gravity.END or Gravity.CENTER_VERTICAL }
        headerBackAction = MoteComponents.iconButton(this, MoteGlyph.BACK, "返回上一页") {
            popPageOrFinish()
        }.apply { tag = "local-back" }
        headerHeading.addView(headerBackAction, LinearLayout.LayoutParams(dp(MoteTheme.controlHeight), -2))
        headerTitle = TextView(this).apply { text = "Mote"; tag = "local-page-title"; MoteUi.type(this, NativeFontRole.APPBAR, medium = true); MoteUi.textColor(this, NativeColorRole.INK) }
        headerHeading.addView(headerTitle, LinearLayout.LayoutParams(0, -2, 1f))
        headerSyncPill = PhoneSyncUi.syncPill(this) { openPhoneSyncSheet() }.apply { visibility = View.GONE }
        headerActions.addView(headerSyncPill, LinearLayout.LayoutParams(-2, dp(48)).apply { marginEnd = dp(4) })
        // H01: the home app bar carries only the brand entry and Central's original search.
        headerSearchAction = MoteComponents.iconButton(this, MoteGlyph.SEARCH, "搜索资料") { openCentral(MoteNavigation.SEARCH) }.apply {
            tag = "home-search-action"
        }
        headerActions.addView(headerSearchAction, LinearLayout.LayoutParams(dp(48), dp(48)))
        headerMarkAction = manageAction("home-m-action")
        headerActions.addView(headerMarkAction, LinearLayout.LayoutParams(dp(48), dp(48)))
        header.addView(headerHeading, LinearLayout.LayoutParams(0, -2, 1f))
        header.addView(headerActions, LinearLayout.LayoutParams(-2, -2))
        homeHeader = header
        root.header(AdaptiveContentFrame(this, maxWidthDp = AdaptiveWindowState.DEFAULT_READABLE_MAX_WIDTH_DP, avoidVerticalHinge = false).apply {
            addView(header, FrameLayout.LayoutParams(-1, -2))
        })
        headerDivider = View(this).apply { MoteUi.backgroundColor(this, NativeColorRole.DIVIDER); layoutParams = LinearLayout.LayoutParams(-1, dp(1)) }
        root.header(headerDivider)
        pagesHost = FrameLayout(this)
        root.content(pagesHost)
        saveBar = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL
            setPadding(dp(MoteTheme.spacePage), dp(MoteTheme.spaceItem), dp(MoteTheme.spacePage), dp(MoteTheme.spaceItem)); MoteUi.backgroundColor(this, NativeColorRole.SURFACE)
        }
        saveHint = TextView(this).apply { MoteUi.type(this, NativeFontRole.META); MoteUi.textColor(this, NativeColorRole.MUTED) }
        saveBar.addView(saveHint, LinearLayout.LayoutParams(0, -2, 1f))
        saveBar.addView(MoteUi.button(Button(this).apply {
            text = MoteI18n.text("保存设置"); setOnClickListener { saveConfig() }
        }, true), LinearLayout.LayoutParams(-2, -2).apply { marginStart = dp(12) })
        root.footer(saveBar)
        statusStrip = StatusStrip(this) { openRecordEditor() }
        root.footer(statusStrip)
        statusStrip.layoutParams = LinearLayout.LayoutParams(-1, -2).apply {
            leftMargin = dp(16); rightMargin = dp(16); bottomMargin = dp(10)
        }
        navigationCatalog = MoteNavCatalog.fromAssets(assets)
        tabBar = MoteTabBar(this) { item -> selectTab(item) }
        root.navigation(tabBar)
        localBadgeObserver = MoteLocalBadges.observe { handler.post { renderBadges() } }
        localLibraryBadge = MoteLocalBadges.register("library") { captureAttention }
        setContentView(root)
        savedInstanceState?.getBundle("scrollPositions")?.let { savedScrolls ->
            Page.entries.forEach { p -> if (savedScrolls.containsKey(p.name)) scrollPositions[p] = savedScrolls.getInt(p.name) }
        }
        // CollectorConfig is the complete draft baseline. Unvisited pages never supply defaults.
        libraryState = savedInstanceState?.getBundle("library"); logExportHours=savedInstanceState?.getInt("logExportHours",24)?.takeIf { it in listOf(1,24,168) } ?: 24
        homeHasRecords = (LocalStatusProducer.get(this).state.value.active?.records ?: 0) > 0 || (LocalStatusProducer.get(this).state.value.sourcePending ?: 0) > 0
        firstUse = MoteNavigation.isFirstUse(loadedConfig.hasSyncConnection(), settings.enabled, settings.lastCapture(), homeHasRecords)
        buildManagement()
        buildSettings()
        val initialPage = currentPage
        ensurePage(initialPage)
        renderTabs()
        baseline = controlValues()
        retained?.let { retained ->
            if (retained.config == config) {
                restoreControlValues(retained.fields)
                if (::appCaptureEditor.isInitialized) appCaptureEditor.restore(retained.appCapture)
            }
        }
        initializing = false
        showPage(initialPage, connectionEntryOrigin = connectionOrigin, change = PageChange.REFRESH)
        scrollPositions[initialPage]?.takeIf { it > 0 }?.let { savedY ->
            pageScroll(pages[initialPage])?.let { scroll -> scroll.post { if (currentPage == initialPage) scroll.scrollTo(0, savedY) } }
        }
        pendingCentralResult?.let { (request, result, data) ->
            pendingCentralResult = null
            ensurePage(Page.ASK)
            centralContent?.activityResult(request, result, data)
        }
        pendingPageRuleResult?.let { (result, data) -> pendingPageRuleResult = null; onActivityResult(106, result, data) }
        refreshStatus()
        if (savedInstanceState == null && intent.getStringExtra("page") == "OBSERVATIONS") pagesHost.post { showObservations() }
        if (savedInstanceState == null) takeCaptureAction(intent)
        dev.mote.collector.plugins.SystemEntriesPlugin.refresh(applicationContext)
    }

    private fun manageAction(tag: String): View = LinearLayout(this).apply {
        gravity = Gravity.CENTER; this.tag = tag
        contentDescription = MoteI18n.text("我的 Mote"); isFocusable = true
        background = MoteUi.clickable(this@MainActivity, NativeColorRole.TRANSPARENT, NativeRadiusRole.PILL, false)
        setOnClickListener { showManageMenu() }
        addView(MoteComponents.mark(this@MainActivity).apply { importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO }, LinearLayout.LayoutParams(dp(28), dp(28)))
    }

    /** Every page header carries the same top-right "m"; the Central header is composed
     * by its own owner, so the shell adds only this action to it. */
    private fun installManageAction(central: CentralContent) {
        val header = central.root.findViewWithTag<View>("central-header") as? LinearLayout ?: return
        if (header.findViewWithTag<View>("manage-m-action") != null) return
        val target = header.findViewWithTag<View>("central-header-actions") as? LinearLayout
            ?: if (header.orientation == LinearLayout.VERTICAL) header.getChildAt(header.childCount - 1) as? LinearLayout ?: header else header
        target.addView(manageAction("manage-m-action"), LinearLayout.LayoutParams(dp(48), dp(48)))
        central.updateAdaptiveChrome(currentAdaptiveWindowState())
    }

    private fun selectTab(item: MoteNavItem) {
        val page = when (item.id) {
            "chat" -> Page.ASK
            "feed" -> Page.FEED
            "ideas" -> Page.IDEAS
            "goals" -> Page.GOALS
            "library" -> Page.LIBRARY
            else -> return
        }
        showPage(page, change = PageChange.TAB_ROOT)
    }

    /** A package that is neither registered in this build nor live contributes no entry. */
    private fun navPackages(): Set<String> {
        val packages = linkedSetOf("mote.features", "mote.connections", "mote.system")
        if (runCatching { AssistantPlugin.owner(this).active }.getOrDefault(false)) packages += "mote.assistant"
        if (runCatching { NativeAskPlugin.owner(this); true }.getOrDefault(false)) packages += "mote.ask"
        if (runCatching { NativeLibraryPlugin.owner(this).active }.getOrDefault(false)) packages += "mote.library"
        return packages
    }

    private fun renderTabs() {
        if (!::tabBar.isInitialized || !::navigationCatalog.isInitialized) return
        val packages = navPackages()
        val daily = navigationCatalog.daily { it.packageId in packages }
        if (daily.none { it.id == selectedTabId }) selectedTabId = daily.firstOrNull()?.id ?: MoteNavigation.initialTabId()
        val shown = navBadges.copy(library = MoteLocalBadges.active("library"))
        if (daily != renderedTabs) {
            renderedTabs = daily
            tabBar.render(daily, shown, selectedTabId)
        } else {
            tabBar.setBadges(shown)
            tabBar.select(selectedTabId)
        }
        syncSidebarManageEntries()
        syncTabBarSelectionForPage(currentPage)
    }

    private fun renderBadges() {
        if (!::tabBar.isInitialized) return
        val shown = navBadges.copy(library = MoteLocalBadges.active("library"))
        tabBar.setBadges(shown)
        syncSidebarManageEntries()
    }

    private fun manageDestinationId(page: Page): String? = when (page) {
        Page.MEMORY -> "memory"
        Page.SERVICES, Page.CONNECTION -> "connections"
        Page.SETTINGS, Page.APPEARANCE, Page.NOTIFICATIONS, Page.ABOUT, Page.DEVELOPER, Page.DIAGNOSTICS -> "settings"
        else -> null
    }

    private fun syncTabBarSelectionForPage(page: Page) {
        if (!::tabBar.isInitialized) return
        val manageId = manageDestinationId(page)
        if (manageId != null) tabBar.selectManage(manageId) else tabBar.select(selectedTabId)
    }

    private fun syncSidebarManageEntries() {
        if (!::tabBar.isInitialized || !::navigationCatalog.isInitialized) return
        val items = navigationCatalog.manage { it.packageId in navPackages() }
        val syncLabel = latestPhoneSync?.takeIf { it.stage != PhoneSyncStage.CONFIRMED && it.connected || it.tone == PhoneSyncTone.WARN }?.pillLabel
        val statusLabels = if (syncLabel != null) mapOf("connections" to syncLabel) else emptyMap()
        val selection = runCatching { CentralAccess.resolve(this) }.getOrNull()
        val hasCentral = selection?.client != null
        val activePluginPages = if (hasCentral && selection != null && selection.server == pluginPagesOrigin && selection.generation == pluginPagesGeneration) {
            pluginPagesSnapshot?.quickAccessPages().orEmpty()
        } else emptyList()
        tabBar.configureManage(
            items = items,
            statusLabels = statusLabels,
            pluginPages = activePluginPages,
            onSelectManage = { item ->
                when (ManageDestination.forNavId(item.id)) {
                    ManageDestination.MEMORY -> showPage(Page.MEMORY)
                    ManageDestination.CONNECTIONS -> showPage(Page.SERVICES)
                    ManageDestination.SETTINGS -> showPage(Page.SETTINGS)
                    null -> Unit
                }
            },
            onOpenPluginPage = { pluginPage -> CentralPluginWebActivity.launch(this, pluginPage.route, pluginPage.label) },
            onOpenExtensions = if (hasCentral) ({ openCentral("plugins") }) else null,
            onOpenManageMenu = ::showManageMenu,
        )
    }

    internal override fun onAdaptiveWindowChanged(state: AdaptiveWindowState) {
        super.onAdaptiveWindowChanged(state)
        if (!::homeHeader.isInitialized) return
        applyAdaptiveHeader(state)
        syncSidebarManageEntries()
        centralContent?.updateAdaptiveChrome(state)
        activityContent?.updateAdaptiveChrome(state)
        tabCentrals.values.forEach { it.updateAdaptiveChrome(state) }
    }

    private fun applyAdaptiveHeader(state: AdaptiveWindowState = currentAdaptiveWindowState()) {
        if (!::homeHeader.isInitialized) return
        // Both RAIL and SIDEBAR host the M brand mark action in the leading navigation chrome.
        val leadingNavActive = state.navigationMode != NavigationChromeMode.BOTTOM_BAR
        headerMarkAction.visibility = if (homeHeader.visibility == View.VISIBLE && !leadingNavActive) View.VISIBLE else View.GONE
        val compactHeader = state.widthDp < 360 || resources.configuration.fontScale > 1.2f
        homeHeader.orientation = if (compactHeader) LinearLayout.VERTICAL else LinearLayout.HORIZONTAL
        headerHeading.layoutParams = if (compactHeader) LinearLayout.LayoutParams(-1, -2) else LinearLayout.LayoutParams(0, -2, 1f)
        headerActions.layoutParams = LinearLayout.LayoutParams(if (compactHeader) -1 else -2, -2)
        headerActions.visibility = View.VISIBLE
    }

    private fun showManageMenu() {
        if (!::navigationCatalog.isInitialized) return
        refreshBadges()
        val items = navigationCatalog.manage { it.packageId in navPackages() }
        val syncLabel = latestPhoneSync?.takeIf { it.stage != PhoneSyncStage.CONFIRMED && it.connected || it.tone == PhoneSyncTone.WARN }?.pillLabel
        val statusLabels = if (syncLabel != null) mapOf("connections" to syncLabel) else emptyMap()
        val selection = runCatching { CentralAccess.resolve(this) }.getOrNull()
        val hasCentral = selection?.client != null
        val activePluginPages = if (hasCentral && selection != null && selection.server == pluginPagesOrigin && selection.generation == pluginPagesGeneration) {
            pluginPagesSnapshot?.quickAccessPages().orEmpty()
        } else emptyList()
        MoteManageMenu(this) { item ->
            when (ManageDestination.forNavId(item.id)) {
                ManageDestination.MEMORY -> showPage(Page.MEMORY)
                ManageDestination.CONNECTIONS -> showPage(Page.SERVICES)
                ManageDestination.SETTINGS -> showPage(Page.SETTINGS)
                null -> Unit
            }
        }.show(
            items = items,
            badges = navBadges,
            statusLabels = statusLabels,
            pluginPages = activePluginPages,
            onOpenPluginPage = { pluginPage -> CentralPluginWebActivity.launch(this, pluginPage.route, pluginPage.label) },
            onOpenExtensions = if (hasCentral) ({ openCentral("plugins") }) else null,
        )
    }

    private fun openPhoneSyncSheet() {
        PhoneSyncUi.showSyncSheet(
            activity = this,
            onSyncNow = { done -> triggerPhoneSync(done) },
            onTogglePause = { paused, done -> togglePhoneSendPause(paused, done) },
            onConnect = { showPage(Page.CONNECTION, connectionEntryOrigin = ConnectionOrigin.MANAGE_MENU) },
            onOpenQueue = { startActivity(Intent(this, SyncQueueActivity::class.java)) },
            onOpenSources = { startActivity(Intent(this, SourcesActivity::class.java)) },
        )
    }

    private fun triggerPhoneSync(onDone: () -> Unit = {}) {
        val app = applicationContext
        phoneSyncBusy = true
        renderConnectionsPhoneCard()
        uiTask.start(MoteI18n.text("正在提交同步任务…"), {}, {
            ConnectionGuard.sync {
                val c = Settings(app).read()
                if (!c.hasSyncConnection()) false else {
                    c.validateConnection()
                    if (app.localSources().sources().any { it.enabled }) {
                        dev.mote.collector.plugins.SourceProviderPlugin.owner(app).schedule(manual = true, syncExplicit = true)
                    }
                    UploadWorker.schedule(app, c, true)
                    true
                }
            } ?: error(MoteI18n.text("正在应用设置，稍后重试"))
        }) { result ->
            phoneSyncBusy = false
            result.onSuccess { connected ->
                if (!connected) { showPage(Page.CONNECTION); toast(MoteI18n.text("记录已保存在本机；连接节点后才可以同步")) }
                else toast(MoteI18n.text("已请求同步；仍遵守网络约束"))
            }.onFailure { toast(it.message ?: MoteI18n.text("配置无效")) }
            refreshStatus()
            onDone()
        }
    }

    private fun togglePhoneSendPause(paused: Boolean, onDone: () -> Unit = {}) {
        val app = applicationContext
        phoneSyncBusy = true
        renderConnectionsPhoneCard()
        uiTask.start(MoteI18n.text("正在保存发送状态…"), {}, {
            SendPauseControl.set(app, paused)
        }) { result ->
            phoneSyncBusy = false
            result.onFailure { toast(it.message ?: MoteI18n.text("操作失败，重试")) }
            refreshStatus()
            onDone()
        }
    }

    /**
     * NV2 reads on push, resume and snooze expiry. The gate bounds offline
     * recovery and local session checks. A 403 stops reads until the session or
     * authorization generation changes; any other failure keeps the last rendered
     * values, so an offline phone still shows the previous counts.
     */
    private fun refreshBadges(force: Boolean = false) {
        if (!resumed || !::tabBar.isInitialized || !::settings.isInitialized || isFinishing || isDestroyed) return
        val now = SystemClock.elapsedRealtime()
        if (!force && !badgeGate.due(now)) return
        val selection = runCatching { CentralAccess.resolve(this) }.getOrNull()
        AssistantPlugin.observeAccess(this, selection)
        centralContent?.discardStaleAccess(selection)
        activityContent?.discardStaleAccess(selection)
        libraryView?.discardStaleSearchAccess(selection)
        tabCentrals.values.forEach { it.discardStaleAccess(selection) }
        badgeEvents.observe(selection)
        val client = selection?.client
        if (client == null) {
            handler.removeCallbacks(badgeDeadline)
            pagesRevision = null
            badgeGate.invalidate()
            if (pluginPagesSnapshot != null) {
                pluginPagesSnapshot = null
                pluginPagesOrigin = ""
                pluginPagesGeneration = -1L
                CentralPluginWebActivity.clearWebSession()
            }
            badgeGate.failure(now, null)
            return
        }
        val changed = badgeGate.adopt(selection.generation, selection.server)
        if (changed) {
            pagesRevision = null
            pluginPagesSnapshot = null
            handler.removeCallbacks(badgeDeadline)
        }
        if (badgeLoading) {
            if (force || changed) badgeRequested = true
            return
        }
        if (force) badgeGate.wake()
        val at = SystemClock.elapsedRealtime()
        if (!badgeGate.due(at)) return
        if (!force && !changed && badgeEvents.online && !badgeRetry) {
            badgeGate.success(at) // still the same local credential, no HTTP needed
            return
        }
        badgeRequested = false
        badgeLoading = true
        val stamp = badgeGate.begin(at)
        val knownPages = if (pagesRequested) null else pagesRevision
        pagesRequested = false
        statusExecutor.execute {
            val result = runCatching { client.get("/api/nav-state") }
            val plugins = result.getOrNull()?.optJSONObject("revisions")?.optString("plugins")
            val needPages = result.isSuccess && (knownPages == null || plugins != knownPages)
            val pagesResult = if (needPages) runCatching { CentralPluginPagesSnapshot.parse(client.get("/api/ui/plugin-pages")) }.getOrNull() else null
            handler.post {
                badgeLoading = false
                if (!resumed || isDestroyed || isFinishing) return@post
                if (!badgeGate.current(stamp)) { refreshBadges(force = true); return@post }
                val end = SystemClock.elapsedRealtime()
                result.onSuccess { state ->
                    badgeGate.success(end)
                    badgeRetry = false
                    // A missing plugin endpoint must not start a second nav loop.
                    // Retry it on the next index change or reconnect.
                    if (needPages) pagesRevision = plugins
                    handler.removeCallbacks(badgeDeadline)
                    val deadline = state.optLong("nextRefreshAt", 0L)
                    if (deadline > 0L) {
                        val delay = deadline - System.currentTimeMillis()
                        handler.postDelayed(badgeDeadline, if (delay > 0L) delay else 1_000L)
                    }
                    if (badgeGate.current(stamp)) {
                        if (needPages) {
                            pluginPagesSnapshot = pagesResult
                            pluginPagesOrigin = selection.server
                            pluginPagesGeneration = selection.generation
                        }
                        navBadges = NavBadgeRules.read(state, navBadges)
                        renderBadges()
                        if (resumed) state.optJSONObject("revisions")?.let { revisions ->
                            // Hidden tabs remember changed revisions without starting network work.
                            tabCentrals[Page.GOALS]?.goalsRevisionChanged?.invoke(revisions.optString("matters") to revisions.optString("commitments"))
                            val cards = revisions.optString("cards")
                            tabCentrals[Page.FEED]?.assistantRevisionChanged?.invoke(cards to null)
                            tabCentrals[Page.IDEAS]?.assistantRevisionChanged?.invoke(cards to navBadges.ideas)
                            libraryView?.centralRevisions(revisions.optString("library"), revisions.optString("sources"), badgeEvents.online)
                        }
                    }
                }.onFailure { error ->
                    badgeRetry = true
                    if (knownPages == null) pagesRequested = true
                    badgeGate.failure(end, (error as? CentralFailure)?.status)
                    navBadges = NavBadgeRules.keep(navBadges)
                }
                if (badgeRequested) refreshBadges(force = true)
            }
        }
    }

    private fun buildManagement() {
        val local = LocalStatusProducer.get(this).state.value
        page(Page.MANAGE, null)
        content.setPadding(dp(16), 0, dp(16), dp(28))
        designHeading(MoteI18n.text("我的 Mote"))
        val navigationGroup = menuGroup(0)
        addGroupRow(navigationGroup, menuOption(MoteI18n.text("发现历史"), MoteGlyph.PULSE) { openCentral("insights") })
        addGroupRow(navigationGroup, menuOption(MoteI18n.text("通知"), MoteGlyph.PULSE) { startActivity(Intent(this, AssistantInboxActivity::class.java)) })
        addGroupRow(navigationGroup, menuOption(MoteI18n.text("动态与建议"), MoteGlyph.PULSE) { openCentral(AssistantPlugin.FEED_ROUTE) })
        addGroupRow(navigationGroup, menuOption(MoteI18n.text("事项与规则"), MoteGlyph.LIBRARY) { openCentral(AssistantPlugin.MATTERS_ROUTE) })
        val captureGroup = menuGroup(24)
        addGroupRow(captureGroup, menuOption(MoteI18n.text("采集与同步"), MoteGlyph.REFRESH) {
            startActivity(Intent(this, SourcesActivity::class.java))
        })
        val moreGroup = menuGroup(24)
        addGroupRow(moreGroup, menuOption(MoteI18n.text("设置"), MoteGlyph.GEAR) { showPage(Page.SETTINGS) })
        addGroupRow(moreGroup, MoteComponents.row(this, MoteGlyph.GLOBE, MoteI18n.text("中央工作台"),
            trailing = MoteComponents.icon(this, MoteGlyph.EXTERNAL, NativeColorRole.MUTED, 16),
            onClick = { openCentral(MoteNavigation.CHAT) }).apply { tag = "menu:中央工作台" })
        // Operational inventory remains available under capture and sync, outside the light home/menu.
        ensurePage(Page.SOURCES)
        content = requireNotNull(pageScroll(pages.getValue(Page.SOURCES))).getChildAt(0) as LinearLayout
        val pageContent = content
        val summary = LinearLayout(this).apply { gravity = Gravity.CENTER_VERTICAL }
        content.addView(summary, LinearLayout.LayoutParams(-1, -2).apply { topMargin = dp(12) })
        val details = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; visibility = View.GONE; tag = "home-status-details" }
        val toggle = TextView(this).apply {
            text = MoteI18n.text("查看状态与操作"); MoteUi.type(this, NativeFontRole.META); MoteUi.textColor(this, NativeColorRole.ACCENT)
            minHeight = dp(48); gravity = Gravity.CENTER; setPadding(dp(12), 0, 0, 0); isFocusable = true
            setOnClickListener { details.visibility = if (details.visibility == View.VISIBLE) View.GONE else View.VISIBLE }
        }
        summary.addView(toggle, LinearLayout.LayoutParams(-2, -2))
        content.addView(details); content = details
        try {
            homeSyncDetailStatus = text("", NativeFontRole.SUPPORT, NativeColorRole.MUTED)
            syncStatus = homeSyncDetailStatus
            homeSyncRate = text("", NativeFontRole.META, NativeColorRole.MUTED)
            centralConnectionTitle = text(MoteI18n.text("正在检查…"), NativeFontRole.ROW).also { MoteComponents.reading(it, it.text.toString()) }
            centralConnectionStatus = text("", NativeFontRole.SUPPORT, NativeColorRole.MUTED)
            rowButtons(MoteI18n.text("立即同步"), { retrySync() }, MoteI18n.text("连接设置"), { showPage(Page.CONNECTION) })

            button(MoteI18n.text("发送中的内容")) { startActivity(Intent(this, SyncQueueActivity::class.java)) }

            captureTitle = text(MoteI18n.text("采集已暂停"), NativeFontRole.ROW)
            status = text(settings.message(), NativeFontRole.SUPPORT, NativeColorRole.MUTED)
            captureProgress = ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal).apply { isIndeterminate = true; visibility = View.GONE }
            content.addView(captureProgress)
            captureAction = button(MoteI18n.text("开始采集"), primary = !settings.enabled) { if (settings.enabled) stopCapture() else startCapture() }

            homeSourceList = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
            content.addView(homeSourceList)
            button(MoteI18n.text("来源管理")) { showPage(Page.SOURCES) }
            todaySummary = text(local.imageLabel(), NativeFontRole.META, NativeColorRole.MUTED).also { if (local.imagesReading) MoteComponents.reading(it, local.imageLabel()) }
            totalsStatus = text("", NativeFontRole.META, NativeColorRole.MUTED)
            button(MoteI18n.text("活动")) { showPage(Page.ACTIVITY) }
            button(MoteI18n.text("中央工作台")) {
                openCentral(MoteNavigation.CHAT)
            }
        } finally { content = pageContent }
    }

    internal fun addContent(action: MoteAddAction) {
        when (action) {
            MoteAddAction.FOLDER, MoteAddAction.FILE -> startActivity(Intent(this, FileTaskActivity::class.java).putExtra("addAction", action.name))
            MoteAddAction.SCREEN -> showPage(Page.PRIVACY)
            MoteAddAction.NOTE -> openRecordEditor()
            MoteAddAction.FEISHU -> openCentral("lark")
        }
    }

    private fun menuGroup(topMarginDp: Int): LinearLayout {
        val group = MoteComponents.group(this)
        content.addView(group, LinearLayout.LayoutParams(-1, -2).apply { if (topMarginDp > 0) topMargin = dp(topMarginDp) })
        return group
    }

    private fun addGroupRow(group: LinearLayout, row: View) {
        if (group.childCount > 0) group.addView(MoteComponents.divider(this))
        group.addView(row)
    }

    private fun menuOption(label: String, glyph: MoteGlyph, action: () -> Unit): View =
        MoteComponents.row(this, glyph, label, onClick = { action() }).apply {
            tag = "menu:$label"
            contentDescription = label
        }

    private fun changeRuntimeConfig(next: CollectorConfig, onApplied: () -> Unit = {}) {
        if (applyingSettings || uiTask.busy) return
        applyingSettings = true
        RuntimeSettings.apply(this, next, expected = loadedConfig) { result ->
            applyingSettings = false
            result.onSuccess { loadedConfig = next; commitSettingsSummaries(next); refreshStatus(); loadSourceRows(); onApplied() }
                .onFailure { toast(it.message ?: MoteI18n.text("保存或调度失败，重试；已保存内容不会丢失")) }
        }
    }

    /** The capture/sync page keeps its continuously-synced source rows; the render
     * signature is the shared tab signature, so unchanged rows are not rebuilt. */
    private fun loadSourceRows() {
        if (!::homeSourceList.isInitialized || homeTask.busy || currentPage !in setOf(Page.MANAGE, Page.SOURCES)) return
        homeTask.start("", {}, {
            val store = applicationContext.localSources()
            store.sources().map { source ->
                val sourceState = store.state(source.id)
                val state = if (source.binaryFiles()) applicationContext.fileArchives().state(source.id).put("status", sourceState.optString("status")) else sourceState
                source to state.apply {
                    if (source.tree && source.binaryFiles()) {
                        put("folderProgress", LocalContentPresentation.folderStatus(applicationContext, source))
                        val progress = applicationContext.fileArchives().progress(source)
                        put("fileTransferring", progress.count(FileSyncPhase.PREPARING) + progress.count(FileSyncPhase.UPLOADING) > 0)
                    }
                }
            }
        }) { result ->
            result.onSuccess { sources ->
                homeHasRecords = homeHasRecords || sources.any { it.first.syncContinuously }
                val signature = TabLocalSignature.sources(sources.filter { it.first.syncContinuously }.map { (source, state) ->
                    Triple(source.id, source.name, LocalContentPresentation.sourceStatus(source, state) + state.optString("folderProgress").takeIf { it.isNotBlank() }?.let { "\n" + it }.orEmpty())
                })
                if (signature == sourceSignature) return@onSuccess
                sourceSignature = signature
                homeSourceList.removeAllViews()
                if (sources.none { it.first.syncContinuously }) homeSourceList.addView(TextView(this).apply { text = MoteI18n.text("尚未添加文件夹。添加后可在这里查看范围和状态。"); MoteUi.type(this, NativeFontRole.SUPPORT); MoteUi.textColor(this, NativeColorRole.MUTED) })
                sources.filter { it.first.syncContinuously }.forEach { (source, state) ->
                    addContentRow(homeSourceList, source.name, LocalContentPresentation.sourceStatus(source, state) + state.optString("folderProgress").takeIf { it.isNotBlank() }?.let { "\n" + it }.orEmpty(), "source:" + source.id) {
                        startActivity(Intent(this, SourcesActivity::class.java).putExtra("sourceId", source.id))
                    }
                }
            }.onFailure { /* A local inventory failure must not erase the last readable rows. */ }
        }
    }

    private fun addContentRow(parent: LinearLayout, title: String, detail: String, identity: String, icon: String = "library", provenance: String = "", action: () -> Unit) {
        parent.addView(LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL; gravity = Gravity.TOP
            background = MoteUi.clickable(this@MainActivity)
            setPadding(dp(12), dp(14), dp(12), dp(14)); isFocusable = true; contentDescription = listOf(title, provenance, detail).filter { it.isNotBlank() }.joinToString("，"); tag = identity
            addView(ImageView(this@MainActivity).apply {
                setImageDrawable(MoteNavigationIcon(this@MainActivity, icon, true)); importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
                background = MoteUi.shape(this@MainActivity, NativeColorRole.TINT, NativeRadiusRole.INDICATOR, false); setPadding(dp(4), dp(4), dp(4), dp(4))
            }, LinearLayout.LayoutParams(dp(32), dp(32)).apply { marginEnd = dp(12); topMargin = dp(2) })
            addView(LinearLayout(this@MainActivity).apply {
                orientation = LinearLayout.VERTICAL
                addView(TextView(this@MainActivity).apply { text = title; MoteUi.type(this, NativeFontRole.ROW); MoteUi.textColor(this, NativeColorRole.INK); typeface = android.graphics.Typeface.create("sans-serif-medium", android.graphics.Typeface.NORMAL) })
                if (provenance.isNotBlank()) addView(TextView(this@MainActivity).apply { text = provenance; MoteUi.type(this, NativeFontRole.META); MoteUi.textColor(this, NativeColorRole.MUTED); setPadding(0, dp(5), 0, 0) })
                addView(TextView(this@MainActivity).apply { text = detail; MoteUi.type(this, NativeFontRole.SUPPORT); maxLines = if (identity.startsWith("source:")) Int.MAX_VALUE else 3; MoteUi.textColor(this, if (identity.startsWith("library-record:")) NativeColorRole.INK else NativeColorRole.MUTED); setPadding(0, dp(9), 0, 0); setLineSpacing(0f, 1.25f) })
            }, LinearLayout.LayoutParams(0, -2, 1f))
            addView(MoteComponents.icon(this@MainActivity, MoteGlyph.CHEV, NativeColorRole.ACCENT, 20),
                LinearLayout.LayoutParams(dp(20), dp(20)).apply { marginStart = dp(8); gravity = Gravity.CENTER_VERTICAL })
            setOnClickListener { action() }
        }, LinearLayout.LayoutParams(-1, -2).apply { bottomMargin = dp(10) })
    }
    private fun addCaptureRow(parent: LinearLayout, item: org.json.JSONObject, remote: Boolean = false, location: String = "", scope: String = "") {
        val note = item.optString("source") == "note"
        val title = item.optString("windowTitle").ifBlank { NativeRecordPreview.text(item) }.ifBlank { item.optString("appName") }.ifBlank { MoteI18n.text(if (note) "记录" else "采集记录") }
        val timestamp = runCatching { java.time.format.DateTimeFormatter.ofLocalizedTime(java.time.format.FormatStyle.SHORT).withLocale(resources.configuration.locales[0]).withZone(java.time.ZoneId.systemDefault()).format(java.time.Instant.parse(item.getString("capturedAt"))) }.getOrDefault(item.optString("capturedAt"))
        val source = item.optString("source")
        val recordingLength = item.optLong("durationMs", 0).takeIf { source == "media" && it > 0 }?.let { millis ->
            val seconds = millis / 1000
            "%d:%02d".format(seconds / 60, seconds % 60)
        }
        val kind = MoteI18n.text(when (source) {
            "note" -> when {
                item.optString("windowTitle").matches(Regex("(?i).+\\.(pdf|docx?|xlsx?|pptx?|txt|md|csv|zip)$")) -> "文件"
                item.optString("appName").contains('.') -> item.optString("appName")
                else -> "记录"
            }
            "screen" -> if (item.optBoolean("hasImage")) "照片" else "截图"
            "notification" -> "通知"
            "ui_page" -> "网页"
            "media" -> "录音"
            "activity" -> "应用活动"
            "device_event" -> "设备事件"
            else -> "采集记录"
        }) + (recordingLength?.let { " $it" }.orEmpty())
        val deviceName = item.optString("deviceName").takeIf(String::isNotBlank)
        val metaLine = listOfNotNull(timestamp, kind, deviceName).joinToString(" · ")
        val row = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL; minimumHeight = dp(60); setPadding(dp(14), dp(10), dp(14), dp(10))
            background = MoteUi.clickable(this@MainActivity, NativeColorRole.TRANSPARENT, NativeRadiusRole.CONTAINER, false)
            isFocusable = true; tag = "library-record:" + item.getString("id"); contentDescription = listOf(title, timestamp, kind, deviceName.orEmpty(), location).filter(String::isNotBlank).joinToString("，")
            addView(TextView(this@MainActivity).apply { text = title; MoteUi.type(this, NativeFontRole.ROW, medium = true); MoteUi.textColor(this, NativeColorRole.INK); maxLines = 2 })
            addView(TextView(this@MainActivity).apply { text = metaLine; MoteUi.type(this, NativeFontRole.SUPPORT); MoteUi.textColor(this, NativeColorRole.MUTED) })
        }
        row.setOnClickListener { openLibraryCapture(item, remote, scope) }
        parent.addView(row)
    }

    private fun openLibraryCapture(item: org.json.JSONObject, remote: Boolean, scope: String) {
        val day = java.time.Instant.parse(item.getString("capturedAt")).atZone(java.time.ZoneId.systemDefault()).toLocalDate()
        startActivity(Intent(this, CaptureRecordsActivity::class.java)
            .putExtra("recordId", item.getString("id")).putExtra("directReader", true)
            .putExtra("recordVersion", NativeLibraryPlugin.version(item)).putExtra("recordObservationCount", NativeLibraryPlugin.observations(item))
            .putExtra("recordRemote", remote).putExtra("recordOrigin", scope).putExtra("recordDeviceId", item.optString("deviceId"))
            .putExtra("recordSource", item.optString("source")).putExtra("recordDate", day.toString()))
    }

    private fun buildLibrary() {
        page(Page.LIBRARY, null)
        content.setPadding(dp(20), dp(6), dp(20), dp(28))
        val heading = designHeading(MoteI18n.text("资料库"))
        heading.setPadding(0, 0, 0, 0)
        (heading.layoutParams as LinearLayout.LayoutParams).bottomMargin = dp(10)
        if (runCatching { CentralAccess.resolve(this).client != null }.getOrDefault(false)) {
            val strip = LinearLayout(this).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = Gravity.CENTER_VERTICAL
                tag = "library-quick-views"
            }
            val entries = listOf(
                Triple("import", MoteI18n.text("导入")) { CentralPluginWebActivity.launch(this, "#/library/import", MoteI18n.text("导入")) },
                Triple("insights", MoteI18n.text("发现")) { openCentral("insights") },
                Triple("files", MoteI18n.text("文件")) { openCentral("files") },
                Triple("notes", MoteI18n.text("笔记")) { openCentral("notes") },
                Triple("coding-status", MoteI18n.text("Coding 同步状态")) { CentralPluginWebActivity.launch(this, "#/library?view=coding-status", MoteI18n.text("Coding 同步状态")) },
            )
            for ((id, label, action) in entries) {
                strip.addView(TextView(this).apply {
                    text = label
                    tag = "library-quick:$id"
                    gravity = Gravity.CENTER
                    setSingleLine()
                    minimumHeight = dp(34)
                    setPadding(dp(12), 0, dp(12), 0)
                    MoteUi.type(this, NativeFontRole.ACTION)
                    MoteUi.textColor(this, NativeColorRole.INK)
                    NativePresentationStyles.bind(this, "library-quick-chip") {
                        it.background = MoteUi.clickable(this@MainActivity, NativeColorRole.FILL, NativeRadiusRole.PILL, false)
                    }
                    isFocusable = true
                    setOnClickListener { action() }
                }, LinearLayout.LayoutParams(-2, -2).apply { marginEnd = dp(6) })
            }
            content.addView(HorizontalScrollView(this).apply {
                isHorizontalScrollBarEnabled = false
                addView(strip)
            }, LinearLayout.LayoutParams(-1, -2).apply { bottomMargin = dp(10) })
        }
        val materials = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        content.addView(materials)
        libraryView = LibraryCaptureView(this, materials, libraryState, ::addCaptureRow) { original ->
            openLibraryCapture(original.row, remote = false, scope = "")
        }
    }
    private fun openCentral(page: String) { startActivity(Intent(this, CentralActivity::class.java).putExtra("page", page)) }

    private fun buildSettings() {
        page(Page.SETTINGS, null)
        content.setPadding(dp(16), 0, dp(16), dp(28))
        designHeading(MoteI18n.text("设置"))
        val groups = linkedMapOf<String, LinearLayout>()
        fun group(id: String): LinearLayout = groups.getOrPut(id) { menuGroup(if (id == "connection") 0 else 24) }
        SettingsAction.entries.forEach { entry ->
            val label = MoteI18n.text(entry.label)
            when (entry) {
                SettingsAction.CONNECTION -> addGroupRow(group(entry.group), settingsConnectionCard())
                SettingsAction.APPEARANCE -> addGroupRow(group(entry.group), settingsOption(label) { showPage(Page.APPEARANCE) })
                SettingsAction.BACKUP -> addGroupRow(group(entry.group), settingsOption(label) { startActivity(Intent(this, BackupActivity::class.java)) })
                SettingsAction.DIAGNOSTICS -> addGroupRow(group(entry.group), settingsOption(label) { showPage(Page.DIAGNOSTICS) })
                SettingsAction.NOTIFICATIONS -> addGroupRow(group(entry.group), settingsOption(label) { showPage(Page.NOTIFICATIONS) })
                SettingsAction.ABOUT -> addGroupRow(group(entry.group), settingsOption(label, BuildConfig.VERSION_NAME.substringBefore('-')) { showPage(Page.ABOUT) })
                SettingsAction.CENTRAL_WORKBENCH -> addGroupRow(group(entry.group), MoteComponents.row(
                    this, MoteGlyph.GLOBE, label,
                    trailing = MoteComponents.icon(this, MoteGlyph.EXTERNAL, NativeColorRole.MUTED, 16),
                    onClick = { openCentral(MoteNavigation.CHAT) },
                ).apply { tag = "menu:" + entry.label })
            }
        }
        val centralConnected = runCatching { CentralAccess.resolve(this).client != null }.getOrDefault(false)
        if (centralConnected) {
            val centralGroup = group("central-manage")
            addGroupRow(centralGroup, settingsOption(MoteI18n.text("中央工作台")) { CentralPluginWebActivity.launchShell(this) })
            addGroupRow(centralGroup, settingsOption(MoteI18n.text("插件与扩展")) { openCentral("plugins") })
            addGroupRow(centralGroup, settingsOption(MoteI18n.text("模型配置")) { CentralPluginWebActivity.launch(this, "#/${CentralPageRoutes.models}", MoteI18n.text("模型配置")) })
            addGroupRow(centralGroup, settingsOption(MoteI18n.text("后台处理")) { CentralPluginWebActivity.launch(this, "#/system/processing", MoteI18n.text("后台处理")) })
            addGroupRow(centralGroup, settingsOption(MoteI18n.text("使用统计")) { CentralPluginWebActivity.launch(this, "#/system/usage", MoteI18n.text("使用统计")) })
            addGroupRow(centralGroup, settingsOption(MoteI18n.text("存储与备份")) { CentralPluginWebActivity.launch(this, "#/system/vault", MoteI18n.text("存储与备份")) })
        }
        renderSettingsSummaries()
    }

    private fun settingsConnectionCard(): View {
        val card = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL; isBaselineAligned = false
            minimumHeight = dp(64); setPadding(dp(14), dp(9), dp(14), dp(9))
            tag = "menu:连接与设备"; isFocusable = true
            background = MoteUi.clickable(this@MainActivity, NativeColorRole.TRANSPARENT, NativeRadiusRole.CONTAINER, false)
            setOnClickListener { showPage(Page.CONNECTION) }
        }
        card.addView(MoteComponents.mark(this), LinearLayout.LayoutParams(dp(28), dp(28)).apply { marginEnd = dp(12) })
        card.addView(LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            val title = TextView(this@MainActivity).apply {
                MoteUi.type(this, NativeFontRole.BODY, medium = true)
                MoteUi.textColor(this, NativeColorRole.INK)
                maxLines = 1; ellipsize = android.text.TextUtils.TruncateAt.END
                tag = "row-detail"
            }
            settingsConnectionTitle = title
            addView(title)
            val subtitle = TextView(this@MainActivity).apply {
                MoteUi.type(this, NativeFontRole.META)
                MoteUi.textColor(this, NativeColorRole.MUTED)
                maxLines = 1; ellipsize = android.text.TextUtils.TruncateAt.END
                setPadding(0, dp(1), 0, 0)
            }
            settingsConnectionDetail = subtitle
            addView(subtitle)
        }, LinearLayout.LayoutParams(0, -2, 1f))
        card.addView(MoteComponents.icon(this, MoteGlyph.CHEV, NativeColorRole.MUTED, 16),
            LinearLayout.LayoutParams(-2, -2).apply { marginStart = dp(12) })
        settingsConnectionRow = card
        return card
    }

    private fun CollectorConfig.settingsSummary() = SettingsSummaryConfig(server, syncPaused)

    private fun renderSettingsSummaries() {
        if (!::loadedConfig.isInitialized) return
        val state = settingsSummaries.state
        val fallback = when (state) {
            SettingsSummaryState.Loading -> MoteI18n.text("正在读取本机设置…")
            SettingsSummaryState.Unavailable -> MoteI18n.text("暂不可读取")
            is SettingsSummaryState.Current -> null
        }
        val config = (state as? SettingsSummaryState.Current)?.config
        val server = fallback ?: centralHost(config!!.server)
        val detail = loadedConfig.deviceName
        val connectionStatus = if (loadedConfig.hasSyncConnection())
            AdministrationConnectionStatus.label(ConnectionClient(applicationContext).status())
        else MoteI18n.text("未连接")
        settingsConnectionTitle?.let { if (state == SettingsSummaryState.Loading) MoteComponents.reading(it, server) else it.text = server }
        settingsConnectionDetail?.text = listOf(detail, connectionStatus).filter { it.isNotBlank() }.joinToString(" · ")
        settingsConnectionRow?.contentDescription = listOf(MoteI18n.text("连接与设备"), server, detail.takeIf { fallback == null }, connectionStatus)
            .filterNotNull().joinToString("，")
    }

    private fun commitSettingsSummaries(config: CollectorConfig) {
        settingsSummaries.committed(config.settingsSummary())
        renderSettingsSummaries()
    }

    private fun settingsOption(label: String, value: String? = null, action: () -> Unit): View =
        MoteComponents.row(this, null, label, value = value, onClick = { action() }).apply {
            tag = "menu:$label"
            contentDescription = listOfNotNull(label, value).joinToString("，")
        }

    private fun designHeading(label: String): TextView = TextView(this).apply {
        text = label
        MoteUi.type(this, NativeFontRole.TITLE_MOBILE)
        MoteUi.textColor(this, NativeColorRole.INK)
        setPadding(dp(4), dp(2), 0, 0)
        layoutParams = LinearLayout.LayoutParams(-1, -2).apply { bottomMargin = dp(18) }
        content.addView(this)
    }

    private fun buildAppearance() {
        page(Page.APPEARANCE,null)
        content.setPadding(dp(20),dp(28),dp(20),dp(28))
        text(MoteI18n.text("外观"),NativeFontRole.SUPPORT)
        val appearances = AppearancePreference.entries
        val appearance = Spinner(this).apply {
            adapter = ArrayAdapter(this@MainActivity,android.R.layout.simple_spinner_dropdown_item,listOf(MoteI18n.text("浅色"),MoteI18n.text("深色"),MoteI18n.text("跟随系统")))
            setSelection(appearances.indexOf(MoteAppearance.preference()))
        }
        content.addView(appearance,LinearLayout.LayoutParams(-1,dp(44)).apply { bottomMargin = dp(22) })
        appearance.onItemSelectedListener = object : AdapterView.OnItemSelectedListener {
            override fun onNothingSelected(parent: AdapterView<*>?) = Unit
            override fun onItemSelected(parent: AdapterView<*>?, view: View?, position: Int, id: Long) {
                if (appearances[position] != MoteAppearance.preference()) runCatching { MoteAppearance.select(this@MainActivity,appearances[position]) }
                    .onFailure { toast(MoteI18n.text("无法保存外观偏好，重试")) }
            }
        }
        text(MoteI18n.text("界面语言"),NativeFontRole.SUPPORT)
        val languages = listOf("system","zh-CN","en")
        val language = Spinner(this).apply {
            adapter = ArrayAdapter(this@MainActivity,android.R.layout.simple_spinner_dropdown_item,listOf(MoteI18n.text("跟随系统"),"中文","English"))
            setSelection(languages.indexOf(MoteI18n.preference()).coerceAtLeast(0))
        }
        content.addView(language,LinearLayout.LayoutParams(-1,dp(44)).apply { bottomMargin = dp(20) })
        language.onItemSelectedListener = object : AdapterView.OnItemSelectedListener {
            override fun onNothingSelected(parent: AdapterView<*>?) = Unit
            override fun onItemSelected(parent: AdapterView<*>?, view: View?, position: Int, id: Long) {
                if (languages[position] != MoteI18n.preference()) { MoteI18n.select(this@MainActivity,languages[position]); recreate() }
            }
        }
        text(MoteI18n.text("切换只影响界面，已有输入、附件和授权保留。"),NativeFontRole.SUPPORT,NativeColorRole.MUTED)
    }

    private fun openFeedback() {
        val uri = Uri.Builder().scheme("https").authority("github.com").path("/utopiafar/mote/issues/new")
            .appendQueryParameter("template", "bug_report.yml")
            .appendQueryParameter("version", "Mote ${BuildConfig.VERSION_NAME} · Android ${Build.VERSION.RELEASE} / API ${Build.VERSION.SDK_INT}")
            .appendQueryParameter("environment", MoteI18n.text("Android 客户端 · {0}", BuildConfig.MOTE_PROFILE))
            .build()
        try { startActivity(Intent(Intent.ACTION_VIEW, uri)) }
        catch (_: ActivityNotFoundException) { toast(MoteI18n.text("无法打开 GitHub，安装或启用浏览器后重试")) }
        catch (_: SecurityException) { toast(MoteI18n.text("系统未允许打开 GitHub，检查浏览器设置后重试")) }
    }

    private fun buildSources() {
        page(Page.SOURCES, null)
        section(MoteI18n.text("已支持的来源"))
        menu(MoteI18n.text("屏幕与应用活动"), MoteI18n.text("采集来源、频率与电量策略"), "capture") { showPage(Page.CAPTURE) }
        menu(MoteI18n.text("按应用配置"), MoteI18n.text("采集内容、可用能力与字段规则"), "shield") { showPage(Page.PRIVACY) }
        menu(MoteI18n.text("导入文件"), MoteI18n.text("选择文件"), "folder") { addContent(MoteAddAction.FILE) }
        menu(MoteI18n.text("同步文件夹"), MoteI18n.text("选择文件夹"), "folder") { addContent(MoteAddAction.FOLDER) }
        menu(MoteI18n.text("日历与文件"), MoteI18n.text("连接日历、选择文件或授权目录"), "folder") { startActivity(Intent(this, SourcesActivity::class.java)) }
        menu(MoteI18n.text("中央来源"), MoteI18n.text("连接与同步"), "sync") { openCentral("sources") }
        menu(MoteI18n.text("同步与上传"), MoteI18n.text("当前任务与上传历史"), "sync") { startActivity(Intent(this, SyncQueueActivity::class.java)) }
    }

    private fun buildConnection(config: CollectorConfig) {
        page(Page.CONNECTION, null)
        content.setPadding(dp(16), 0, dp(16), dp(28))
        designHeading(MoteI18n.text("连接与设备"))
        val facts = menuGroup(0)
        connectionCentralValue = connectionRow(facts, MoteI18n.text("中央"))
        connectionPermissionValue = connectionRow(facts, MoteI18n.text("权限"))
        connectionStateValue = connectionRow(facts, MoteI18n.text("状态"))
        connectionTimeValue = connectionRow(facts, MoteI18n.text("连接时间"))

        text(MoteI18n.text("设备名称"), NativeFontRole.SUPPORT, NativeColorRole.MUTED).apply {
            (layoutParams as LinearLayout.LayoutParams).topMargin = dp(22)
            (layoutParams as LinearLayout.LayoutParams).bottomMargin = dp(8)
        }
        name = MoteUi.field(EditText(this)).apply {
            setText(config.deviceName)
            hint = MoteI18n.text("设备名称")
            contentDescription = MoteI18n.text("设备名称")
            isSingleLine = true; isSaveEnabled = false
            filters = arrayOf(android.text.InputFilter.LengthFilter(128))
            layoutParams = LinearLayout.LayoutParams(-1, dp(MoteTheme.controlHeight))
        }
        content.addView(name)
        track(name, "设备名称")

        val actions = menuGroup(24)
        if (config.hasSyncConnection()) {
            connectionReauthAction = connectionActionRow(MoteI18n.text("重新连接"), danger = false) {
                discardPageDraft()
                startActivity(Intent(this, ConnectionActivity::class.java))
            }
            addGroupRow(actions, connectionReauthAction!!)
            connectionDisconnectAction = connectionActionRow(MoteI18n.text("断开连接"), danger = true) { confirmDisconnect() }
            addGroupRow(actions, connectionDisconnectAction!!)
        } else {
            connectionConnectAction = connectionActionRow(MoteI18n.text("连接你的 Mote"), danger = false) {
                discardPageDraft()
                startActivity(Intent(this, ConnectionActivity::class.java))
            }
            addGroupRow(actions, connectionConnectAction!!)
        }
        renderConnectionPage()
    }

    private fun connectionRow(group: LinearLayout, label: String): TextView {
        val row = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL; isBaselineAligned = false
            minimumHeight = dp(MoteTheme.controlHeight); setPadding(dp(14), 0, dp(14), 0)
        }
        row.addView(TextView(this).apply { text = label; MoteUi.type(this, NativeFontRole.BODY); MoteUi.textColor(this, NativeColorRole.INK) },
            LinearLayout.LayoutParams(0, -2, 1f))
        val value = TextView(this).apply {
            MoteUi.type(this, NativeFontRole.BODY); MoteUi.textColor(this, NativeColorRole.MUTED)
            maxLines = 1; ellipsize = android.text.TextUtils.TruncateAt.END
        }
        row.addView(value, LinearLayout.LayoutParams(-2, -2).apply { marginStart = dp(12) })
        addGroupRow(group, row)
        return value
    }

    private fun connectionActionRow(label: String, danger: Boolean, action: () -> Unit): View {
        val row = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL; isBaselineAligned = false
            minimumHeight = dp(MoteTheme.controlHeight); setPadding(dp(14), 0, dp(14), 0)
            isFocusable = true; contentDescription = label; tag = "connection-action:$label"
            background = MoteUi.clickable(this@MainActivity, NativeColorRole.TRANSPARENT, NativeRadiusRole.CONTAINER, false)
            setOnClickListener { action() }
        }
        row.addView(TextView(this).apply {
            text = label; MoteUi.type(this, NativeFontRole.BODY)
            MoteUi.textColor(this, if (danger) NativeColorRole.DANGER else NativeColorRole.INK)
        }, LinearLayout.LayoutParams(0, -2, 1f))
        return row
    }

    private fun renderConnectionPage() {
        if (!::name.isInitialized) return
        val config = loadedConfig
        val connected = config.hasSyncConnection()
        connectionCentralValue?.text = centralHost(config.server)
        connectionPermissionValue?.text = when {
            !connected -> MoteI18n.text("尚未连接")
            ConnectionClient(applicationContext).scope() == "owner" -> MoteI18n.text("本人设备")
            else -> MoteI18n.text("采集权限")
        }
        connectionTimeValue?.text = if (!connected) MoteI18n.text("尚未连接") else connectionTimeLabel(ConnectionClient(applicationContext).statusAt())
        val status = ConnectionClient(applicationContext).status()
        connectionStateValue?.text = if (connected) AdministrationConnectionStatus.label(status) else MoteI18n.text("未连接")
        connectionReauthAction?.visibility = if (connected && AdministrationConnectionStatus.needsReauthorization(status)) View.VISIBLE else View.GONE
        connectionConnectAction?.visibility = if (connected) View.GONE else View.VISIBLE
        connectionDisconnectAction?.visibility = if (connected) View.VISIBLE else View.GONE
    }

    private var resumeServices: (() -> Unit)? = null

    private fun buildConnectionServices() {
        page(Page.SERVICES, null)
        content.setPadding(dp(16), 0, dp(16), dp(28))
        designHeading(MoteI18n.text("连接"))
        // Variant A: always show This Phone at the top of Connections (aligned with Web/Mac hub).
        content.addView(TextView(this).apply {
            text = MoteI18n.text("本机设备")
            MoteUi.type(this, NativeFontRole.SECTION, medium = true)
            MoteUi.textColor(this, NativeColorRole.INK)
            setPadding(0, dp(4), 0, dp(8))
        })
        connectionsPhoneSlot = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            tag = "connections-this-phone"
        }.also { content.addView(it, LinearLayout.LayoutParams(-1, -2).apply { bottomMargin = dp(18) }) }
        renderConnectionsPhoneCard()

        val remoteHost = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        content.addView(remoteHost, LinearLayout.LayoutParams(-1, -2))
        val actionsGroup = menuGroup(16)
        actionsGroup.visibility = View.GONE
        val pull = pages.getValue(Page.SERVICES) as MotePullToRefreshLayout
        fun bind(force: Boolean) {
            val selection = runCatching { CentralAccess.resolve(this) }.getOrNull()
            val client = selection?.client
            val identity = selection?.let { it.server to it.generation }
            if (servicesIdentity != identity || (servicesSection == null) != (client == null) || remoteHost.childCount == 0) {
                servicesSection?.close()
                servicesIdentity = identity
                servicesSection = null
                remoteHost.removeAllViews()
                actionsGroup.visibility = if (client == null) View.GONE else View.VISIBLE
                if (client == null) {
                    text(MoteI18n.text("尚未连接中央"), NativeFontRole.SUPPORT, NativeColorRole.MUTED, parent = remoteHost)
                    button(MoteI18n.text("连接"), true, parent = remoteHost) { showPage(Page.CONNECTION, connectionEntryOrigin = ConnectionOrigin.MANAGE_MENU) }
                } else {
                    servicesSection = ConnectionServicesSection(this, remoteHost, client, localDeviceId = settings.deviceId) {
                        CentralPluginWebActivity.launch(this, "#/" + CentralPageRoutes.connections, MoteI18n.text("连接"))
                    }
                    if (!force) servicesSection?.load()
                }
            }
            if (force) {
                refreshStatus()
                renderConnectionsPhoneCard()
                refreshBadges(force = true)
                servicesSection?.load { pull.setRefreshing(false) } ?: pull.setRefreshing(false)
            }
        }
        resumeServices = { bind(false) }
        pull.setOnRefreshListener { bind(true) }
        addGroupRow(actionsGroup, settingsOption(MoteI18n.text("管理连接器与授权")) {
            CentralPluginWebActivity.launch(this, "#/" + CentralPageRoutes.connections, MoteI18n.text("连接"))
        })
        addGroupRow(actionsGroup, settingsOption(MoteI18n.text("连接设备")) {
            CentralPluginWebActivity.launch(this, "#/connections/pair", MoteI18n.text("连接设备"))
        })
        addGroupRow(actionsGroup, settingsOption(MoteI18n.text("AI 接入")) {
            CentralPluginWebActivity.launch(this, "#/connections/ai-access", MoteI18n.text("AI 接入"))
        })
    }

    private fun quickPhoneSync(): PhoneSyncView = PhoneSyncPresentation.project(PhoneSyncFacts(
        server = if (::loadedConfig.isInitialized) loadedConfig.server else "",
        connected = if (::loadedConfig.isInitialized) loadedConfig.hasSyncConnection() else false,
        sendPaused = if (::loadedConfig.isInitialized) loadedConfig.syncPaused else false,
        manual = ::loadedConfig.isInitialized && loadedConfig.syncMode == "manual",
        syncState = if (::settings.isInitialized) settings.syncState() else "idle",
        waitingReason = null,
        sendMethod = if (::loadedConfig.isInitialized) CaptureSyncPresentation.sendMethodLabel(loadedConfig.syncMode, loadedConfig.networkPolicy) else "",
        pending = LocalStatusProducer.get(this).state.value.pending,
        blocked = LocalStatusProducer.get(this).state.value.active?.blocked ?: 0,
        sourceIssues = LocalStatusProducer.get(this).state.value.sourceIssues ?: 0,
        activeUploads = 0,
        uploadBytesPerSec = UploadMeter.rate(),
        lastAcknowledgedAt = if (::settings.isInitialized) settings.lastAcknowledgedAt() else null,
    ))

    private fun renderConnectionsPhoneCard() {
        val slot = connectionsPhoneSlot ?: return
        val state = latestPhoneSync ?: quickPhoneSync()
        slot.removeAllViews()
        slot.addView(PhoneSyncUi.syncOverviewCard(
            context = this,
            state = state,
            title = MoteI18n.text("这台手机"),
            syncBusy = phoneSyncBusy,
            onSyncNow = { triggerPhoneSync() },
            onTogglePause = { paused -> togglePhoneSendPause(paused) },
            onConnect = { showPage(Page.CONNECTION, connectionEntryOrigin = ConnectionOrigin.MANAGE_MENU) },
            onOpenQueue = { startActivity(Intent(this, SyncQueueActivity::class.java)) },
            onOpenSources = { startActivity(Intent(this, SourcesActivity::class.java)) },
        ), LinearLayout.LayoutParams(-1, -2))
    }

    private fun buildNotifications() {
        page(Page.NOTIFICATIONS, null)
        content.setPadding(dp(16), 0, dp(16), dp(28))
        designHeading(MoteI18n.text("通知"))
        val body = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        content.addView(body)
        loadNotifications(body)
    }

    private fun loadNotifications(body: LinearLayout, active: CentralClient? = null) {
        body.removeAllViews()
        val client = active ?: runCatching { CentralAccess.resolve(this) }.getOrNull()?.client
        if (client == null) {
            text(MoteI18n.text("尚未连接中央"), NativeFontRole.SUPPORT, NativeColorRole.MUTED, parent = body)
            button(MoteI18n.text("连接"), true, parent = body) { showPage(Page.CONNECTION) }
            return
        }
        uiTask.start(MoteI18n.text("正在读取…"), {}, { NotificationSettings.read(client) }) { result ->
            if (isDestroyed || isFinishing) return@start
            body.removeAllViews()
            result.onSuccess { renderNotifications(body, client, it) }.onFailure { failure ->
                text(failure.centralReadMessage(MoteI18n.text("需要处理")), NativeFontRole.SUPPORT, NativeColorRole.WARNING, parent = body)
                button(MoteI18n.text("重试"), parent = body) { loadNotifications(body, client) }
            }
        }
    }

    private fun renderNotifications(body: LinearLayout, client: CentralClient, value: NotificationSettingsValue) {
        val enabled = MoteComponents.switch(this, value.enabled, MoteI18n.text("助理通知"))
        val quiet = MoteComponents.switch(this, value.quietHours != null, MoteI18n.text("安静时段")) { on ->
            body.findViewWithTag<View>("notifications-quiet-hours")?.visibility = if (on) View.VISIBLE else View.GONE
        }
        val toggles = MoteComponents.group(this)
        toggles.addView(MoteComponents.row(this, null, MoteI18n.text("助理通知"), trailing = enabled))
        toggles.addView(MoteComponents.divider(this))
        toggles.addView(MoteComponents.row(this, null, MoteI18n.text("安静时段"), trailing = quiet))
        body.addView(toggles)
        val hours = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            tag = "notifications-quiet-hours"
            setPadding(0, dp(12), 0, dp(4))
            visibility = if (value.quietHours == null) View.GONE else View.VISIBLE
        }
        val start = MoteUi.field(EditText(this).apply {
            setText(value.quietHours?.start ?: "22:00"); hint = "22:00"
            contentDescription = MoteI18n.text("开始时间"); isSingleLine = true
            inputType = InputType.TYPE_CLASS_DATETIME
        })
        val end = MoteUi.field(EditText(this).apply {
            setText(value.quietHours?.end ?: "08:00"); hint = "08:00"
            contentDescription = MoteI18n.text("结束时间"); isSingleLine = true
            inputType = InputType.TYPE_CLASS_DATETIME
        })
        text(MoteI18n.text("开始时间"), NativeFontRole.SUPPORT, NativeColorRole.MUTED, parent = hours)
        hours.addView(start, LinearLayout.LayoutParams(-1, dp(MoteTheme.controlHeight)))
        text(MoteI18n.text("结束时间"), NativeFontRole.SUPPORT, NativeColorRole.MUTED, parent = hours)
        hours.addView(end, LinearLayout.LayoutParams(-1, dp(MoteTheme.controlHeight)))
        body.addView(hours)
        var selectedTimeZone = value.timeZone
        val timeZoneView = text(MoteI18n.text("时区") + " · " + selectedTimeZone, NativeFontRole.META, NativeColorRole.MUTED, parent = body).apply {
            tag = "notifications-timezone"
            minimumHeight = dp(MoteTheme.controlHeight)
            gravity = Gravity.CENTER_VERTICAL
            isEnabled = !value.readOnly
            if (!value.readOnly) {
                isFocusable = true
                MoteUi.textColor(this, NativeColorRole.ACCENT)
                background = MoteUi.clickable(this@MainActivity, NativeColorRole.TRANSPARENT, NativeRadiusRole.CONTROL, false)
                setOnClickListener {
                    val options = NotificationSettings.commonTimeZones(selectedTimeZone)
                    val checked = options.indexOf(selectedTimeZone).coerceAtLeast(0)
                    MoteDialogBuilder(this@MainActivity)
                        .setTitle(MoteI18n.text("时区"))
                        .setSingleChoiceItems(options.toTypedArray(), checked) { dlg, which ->
                            selectedTimeZone = options[which]
                            text = MoteI18n.text("时区") + " · " + selectedTimeZone
                            dlg.dismiss()
                        }
                        .setNegativeButton(MoteI18n.text("取消"), null)
                        .show()
                }
            }
        }
        if (value.readOnly) {
            text(MoteI18n.text("当前服务只读，无法保存。"), NativeFontRole.SUPPORT, NativeColorRole.MUTED, parent = body)
        }
        val save = button(MoteI18n.text("保存"), true, parent = body) {
            if (value.readOnly) { toast(MoteI18n.text("当前服务只读，无法保存。")); return@button }
            val selected = if (quiet.checked) QuietHours(start.text.toString().trim(), end.text.toString().trim()) else null
            if (!NotificationSettings.validTime(selected)) { toast(MoteI18n.text("时间格式无法识别。")); return@button }
            if (!NotificationSettings.validate(selected)) { toast(MoteI18n.text("开始和结束时间不能相同。")); return@button }
            val chosenZone = selectedTimeZone
            uiTask.start(MoteI18n.text("正在保存…"), {}, { NotificationSettings.save(client, value, enabled.checked, selected, chosenZone) }) { result ->
                if (isDestroyed || isFinishing) return@start
                result.onSuccess { toast(MoteI18n.text("已保存")); loadNotifications(body, client) }
                    .onFailure { toast(it.message ?: MoteI18n.text("需要处理")) }
            }
        }
        save.isEnabled = !value.readOnly
        timeZoneView.contentDescription = MoteI18n.text("时区") + " · " + selectedTimeZone
    }

    private fun centralHost(server: String): String {
        if (server.isBlank()) return MoteI18n.text("尚未连接")
        val uri = runCatching { java.net.URI(server) }.getOrNull()
        val host = uri?.host?.takeIf(String::isNotBlank) ?: return server.trim()
        val port = uri.port
        return if (port > 0 && port != 80 && port != 443) "$host:$port" else host
    }

    private fun connectionTimeLabel(at: Long): String {
        if (at <= 0) return MoteI18n.text("暂不可读取")
        val time = Instant.ofEpochMilli(at).atZone(ZoneId.systemDefault())
        val locale = MoteI18n.locale()
        return if (time.year == java.time.LocalDate.now().year && MoteI18n.language() in setOf("zh-CN", "ja"))
            DateTimeFormatter.ofPattern("M月d日", locale).format(time)
        else DateTimeFormatter.ofLocalizedDate(FormatStyle.MEDIUM).withLocale(locale).format(time)
    }

    private fun confirmDisconnect() {
        MoteDialogBuilder(this).setTitle(MoteI18n.text("断开连接"))
            .setMessage(MoteI18n.text("断开连接后停止发送，已有记录保留在本机。"))
            .setNegativeButton(MoteI18n.text("取消"), null)
            .setPositiveButton(MoteI18n.text("断开连接")) { _, _ ->
                changeRuntimeConfig(loadedConfig.copy(server = "", token = "", authSignedOut = true)) {
                    toast(MoteI18n.text("已断开连接，已有记录保留在本机"))
                    showPage(Page.SETTINGS)
                }
            }.show()
    }

    private fun buildCapture(config: CollectorConfig) {
        page(Page.CAPTURE, MoteI18n.text("在记录密度、清晰度和耗电之间找到平衡"))
        button(MoteI18n.text("编辑采集来源说明")) { CaptureContextDialog(this).show() }
        section(MoteI18n.text("采集来源"))
        screenCollectionEnabled = sourceCheck("采集屏幕与前台应用活动", config.screenCollectionEnabled)
        durationCollectionEnabled = sourceCheck("独立统计应用使用时长（使用情况权限）", config.durationCollectionEnabled)
        durationScopeMode = Spinner(this).apply {
            adapter = ArrayAdapter(this@MainActivity, android.R.layout.simple_spinner_dropdown_item, listOf(MoteI18n.text("时长范围：黑名单（排除以下应用）"), MoteI18n.text("时长范围：白名单（仅统计以下应用）")))
            setSelection(scopeModes.indexOf(config.durationScopeMode).coerceAtLeast(0))
        }
        content.addView(durationScopeMode); track(durationScopeMode, "durationScopeMode")
        durationPackages = sourceField("时长范围包名列表（每行一个或逗号分隔）", config.durationPackages, "com.example.private", multiline = true)
        button(MoteI18n.text("授权应用使用情况权限")) {
            startActivity(Intent(android.provider.Settings.ACTION_USAGE_ACCESS_SETTINGS))
        }
        notificationCollectionEnabled = sourceCheck("采集通知（正文、持续状态与更新）", config.notificationCollectionEnabled)
        notificationContentEnabled = sourceCheck("记录通知正文（关闭则仅记通知事件）", config.notificationContentLevel == ContentLevel.CONTENT.wire)
        notificationScopeMode = Spinner(this).apply {
            adapter = ArrayAdapter(this@MainActivity, android.R.layout.simple_spinner_dropdown_item, listOf(MoteI18n.text("通知范围：黑名单（排除以下应用）"), MoteI18n.text("通知范围：白名单（仅采集以下应用）")))
            setSelection(scopeModes.indexOf(config.notificationScopeMode).coerceAtLeast(0))
        }
        content.addView(notificationScopeMode); track(notificationScopeMode, "notificationScopeMode")
        notificationPackages = sourceField("通知范围包名列表（每行一个或逗号分隔）", config.notificationPackages, "com.example.private", multiline = true)
        text(getString(R.string.stage0_notification_recommendation), NativeFontRole.SUPPORT, NativeColorRole.MUTED)
        button(getString(R.string.stage0_notification_apply_draft)) {
            // Only tracked draft fields change; the usual review/save flow owns consent.
            notificationScopeMode.setSelection(scopeModes.indexOf(ScopeMode.WHITELIST.wire))
            notificationPackages.setText(RecommendedNotificationApps.packages.joinToString("\n"))
            updateSaveBar()
        }.tag = "notification-recommended-draft"
        deviceEventCollectionEnabled = sourceCheck("采集亮屏、熄屏与锁定 / 解锁事件", config.deviceEventCollectionEnabled)
        help(MoteI18n.text("通知与设备事件说明"), MoteI18n.text("通知与设备事件可独立开启，通过系统通知服务观察，按同步策略上传。通知正文与黑/白名单范围独立于屏幕采集策略，关闭正文则仅记事件元数据。系统可能隐藏敏感内容；熄屏不等同于锁定。"))
        mediaCollectionEnabled = sourceCheck("采集媒体播放状态（需通知使用权）", config.mediaCollectionEnabled)
        mediaContentEnabled = sourceCheck("记录播放曲目信息（关闭则仅记播放状态）", config.mediaContentLevel == ContentLevel.CONTENT.wire)
        mediaScopeMode = Spinner(this).apply {
            adapter = ArrayAdapter(this@MainActivity, android.R.layout.simple_spinner_dropdown_item, listOf(MoteI18n.text("媒体范围：黑名单（排除以下应用）"), MoteI18n.text("媒体范围：白名单（仅采集以下应用）")))
            setSelection(scopeModes.indexOf(config.mediaScopeMode).coerceAtLeast(0))
        }
        content.addView(mediaScopeMode); track(mediaScopeMode, "mediaScopeMode")
        mediaPackages = sourceField("媒体范围包名列表（每行一个或逗号分隔）", config.mediaPackages, "com.example.private", multiline = true)
        help(MoteI18n.text("媒体采集说明"), MoteI18n.text("媒体采集可单独开启，在前台、后台和锁屏时观察播放器公开的状态、应用及曲目/章节信息；不录音、不控制播放。普通通知由单独的通知采集开关控制。使用本机页的开始/暂停控制采集。媒体沿用应用隐私规则、电量限制和同步策略；关闭元数据会同时暂停媒体。"))
        mediaStatus = text(MoteI18n.text("媒体状态正在读取…"), NativeFontRole.SUPPORT, NativeColorRole.MUTED).also { MoteComponents.reading(it, it.text.toString()) }
        button(MoteI18n.text("授权通知、媒体与设备事件")) { mediaPermission() }
        button(MoteI18n.text("重新授权投屏（已开启的媒体可继续）")) {
            val c = loadedConfig
            if (!c.screenCollectionEnabled || c.effectiveMode() != "projection") toast(MoteI18n.text("先启用屏幕采集并保存投屏"))
            else if (ProjectionService.running) toast(MoteI18n.text("投屏会话正在运行"))
            else if (!settings.enabled) startCapture()
            else requestProjectionConsent()
        }
        help(MoteI18n.text("播放时间如何计算"), listOf(
            MoteI18n.text("约每 30 秒和状态变化时记录。"),
            MoteI18n.text("系统休眠、服务终止或未公开媒体会话时，记录可能缺失。"),
            MoteI18n.text("只统计连续观测到的播放时段。")
        ).joinToString("\n"))
        section(MoteI18n.text("采样与空间"))
        interval = sourcePresetNumber("采集间隔 / 秒", config.intervalSeconds, "30", 5..300, listOf(5, 15, 30, 60, 120, 300))
        projectionMode = sourceCheck("使用投屏模式（只截图，每次需授权）", config.mode == "projection")
        projectionStandalone = sourceCheck("允许无无障碍独立投屏（支持 Android 14+ 单应用共享）", config.projectionAllowStandaloneFullDisplay)
        help(MoteI18n.text("独立投屏边界说明"), MoteI18n.text("未开无障碍时无法检测浮窗、通知栏或分屏副窗；已授予使用情况权限时会尽力按前台应用执行排除与白名单，Android 14+ 可在系统弹窗直接选择仅共享单个应用；锁屏、屏幕遮罩与上传审查始终生效。"))
        help(MoteI18n.text("截图模式说明"), MoteI18n.text("默认无障碍采集支持页面字段与截图回退。选择投屏会同时改为只截图，锁屏或应用被系统终止后必须重新授权。Android 10 截图用投屏模式。"))
        section(MoteI18n.text("电量策略"))
        chargingOnly = sourceCheck("仅充电时采集屏幕、活动和媒体", config.chargingOnly)
        batteryBelow = sourcePresetNumber("低于此电量暂停 / % · 0 为关闭", config.batteryPauseBelowPct, "0", 0..95, listOf(0, 10, 15, 20, 30, 50))
        section(MoteI18n.text("更多采集设置"))
        menu(MoteI18n.text("按应用范围、规则与遮罩"), MoteI18n.text("黑/白名单、结构化规则、遮罩与上传审查"), "shield") { showPage(Page.PRIVACY) }
        menu(MoteI18n.text("图像质量与去重"), MoteI18n.text("清晰度与图片去重"), "capture") { showPage(Page.PROCESSING) }
        menu(MoteI18n.text("本机存储"), MoteI18n.text("备份配置与本机记录"), "folder") { showPage(Page.STORAGE) }
        menu(MoteI18n.text("权限与后台运行"), MoteI18n.text("系统权限与分机型后台保活指引"), "settings") { showPage(Page.PERMISSIONS) }
    }
    private fun buildStorage(config: CollectorConfig) {
        page(Page.STORAGE, MoteI18n.text("保留你需要回看的本机副本"))
        menu(MoteI18n.text("图片保存位置"), MoteI18n.text("选择应用存储空间并迁移已有记录"), "folder") { startActivity(Intent(this, StorageActivity::class.java)) }
        menu(MoteI18n.text("上传历史保存时长"), MoteI18n.text("默认30天，仅清理历史，不删除资料"), "history") { startActivity(Intent(this, UploadHistorySettingsActivity::class.java)) }
        text(MoteI18n.text("本机采集内容长期保留，上传确认后不自动删除。"), NativeFontRole.SUPPORT, NativeColorRole.MUTED)
        menu(MoteI18n.text("导入与导出"), MoteI18n.text("备份配置与本机记录"), "folder") { startActivity(Intent(this, BackupActivity::class.java)) }
        if (!RuntimeProfile.current.developerTools) menu(MoteI18n.text("本机图片批量去重"), MoteI18n.text("全量扫描、对比预览、移入待决定区或删除"), "chart") { startActivity(Intent(this, BulkDedupeActivity::class.java)) }
    }
    private fun buildProcessing(config: CollectorConfig) {
        page(Page.PROCESSING, null)
        jpegQuality = sourceField("JPEG 质量", config.jpegQuality.toString(), "75", InputType.TYPE_CLASS_NUMBER)
        val pageContent=content
        val advanced=LinearLayout(this).apply { orientation=LinearLayout.VERTICAL;visibility=View.GONE;tag="image-processing-advanced:content" }
        imageDedupeMode = Spinner(this).apply {
            adapter = ArrayAdapter(this@MainActivity,android.R.layout.simple_spinner_dropdown_item,listOf(MoteI18n.text("关闭"),MoteI18n.text("精确"),MoteI18n.text("保守"),MoteI18n.text("均衡"),MoteI18n.text("激进")))
            setSelection(imageDedupeModes.indexOf(config.imageDedupeMode).coerceAtLeast(0))
        }
        val choice=button("") {
            val labels=listOf("关闭","相同画面","近似画面")
            MoteDialogBuilder(this).setTitle(MoteI18n.text("采集时图片去重")).setSingleChoiceItems(labels.map { MoteI18n.text(it) }.toTypedArray(),when(imageDedupeMode.selectedItemPosition){0->0;1->1;else->2}) { dialog,which->
                dialog.dismiss()
                if(which<2)imageDedupeMode.setSelection(which)
                else MoteDialogBuilder(this).setTitle(MoteI18n.text("选择近似画面档位")).setSingleChoiceItems(arrayOf(MoteI18n.text("保守"),MoteI18n.text("均衡"),MoteI18n.text("激进")),imageDedupeMode.selectedItemPosition.takeIf { it>=2 }?.minus(2) ?: -1) { preset,index->imageDedupeMode.setSelection(index+2);preset.dismiss() }.setNegativeButton(MoteI18n.text("取消"),null).show()
            }.setNegativeButton(MoteI18n.text("取消"),null).show()
        }.apply { contentDescription=MoteI18n.text("采集时图片去重");tag="image-dedupe-choice" }
        fun choiceLabel(){choice.text=MoteI18n.text("采集时图片去重")+" · "+when(imageDedupeMode.selectedItemPosition){0->MoteI18n.text("关闭");1->MoteI18n.text("相同画面");else->MoteI18n.text("近似画面")+" · "+imageDedupeMode.selectedItem.toString()}}
        track(imageDedupeMode,"imageDedupeMode");val tracked=imageDedupeMode.onItemSelectedListener
        imageDedupeMode.onItemSelectedListener=object:AdapterView.OnItemSelectedListener{
            override fun onNothingSelected(parent:AdapterView<*>?)=Unit
            override fun onItemSelected(parent:AdapterView<*>?,view:View?,position:Int,id:Long){tracked?.onItemSelected(parent,view,position,id);choiceLabel()}
        };choiceLabel()
        text(MoteI18n.text("同一应用最近保存画面对比；近似档可能忽略细小变化。命中时仅记录活动，不复用旧文字。"),NativeFontRole.SUPPORT,NativeColorRole.MUTED)
        processingSave=button(MoteI18n.text("保存设置"),true){saveConfig()}
        menu(MoteI18n.text("图片压缩预览"),MoteI18n.text("质量、文件大小、缩放比例与放大对比"),"chart"){
            @Suppress("DEPRECATION") startActivityForResult(Intent(this,CompressionPreviewActivity::class.java),105)
        }
        imageDedupeDiagnosticsEnabled=sourceCheck("临时保留图片去重对比记录",config.imageDedupeDiagnosticsEnabled)
        text(MoteI18n.text("默认关闭；最多20组、32 MiB、24小时。关闭并保存后清空诊断副本。"),NativeFontRole.SUPPORT,NativeColorRole.MUTED)
        menu(MoteI18n.text("查看图片去重记录"),MoteI18n.text("对比两张图片、分数与依据，可随时清空"),"chart"){startActivity(Intent(this,ImageDedupeDiagnosticsActivity::class.java))}
        menu(MoteI18n.text("本机图片批量去重"),MoteI18n.text("全量扫描、对比预览、移入待决定区或删除"),"chart"){startActivity(Intent(this,BulkDedupeActivity::class.java))}
        button(MoteI18n.text("高级选项")){advanced.visibility=if(advanced.visibility==View.VISIBLE)View.GONE else View.VISIBLE}.tag="image-processing-advanced"
        content.addView(advanced);content=advanced
        captureMaxSide=sourcePresetNumber("图片最长边 / px",config.captureMaxSide,"1280",640..2560,listOf(640,960,1280,1920,2560))
        content.addView(imageDedupeMode,LinearLayout.LayoutParams(-1,dp(56)))
        help(MoteI18n.text("图片去重说明"),MoteI18n.text("与同一应用最近保存的画面比较。重处理前命中时仅记录应用活动，不保存或审查当前图片，也不沿用旧文字。开启图片对比诊断时保留审查后的对比链路。近似档位可能忽略细小变化；重启后重新建立基准。"))
        help(MoteI18n.text("图片对比诊断说明"),MoteI18n.text("默认关闭。开启并保存后，将已去重图片及对比原图临时保存在本机，供核对分数与判断依据。最多 20 组、32 MiB，24 小时后到期；读取时清理，系统可能延后后台清理。关闭并保存后清空。保留的都是通过隐私检查和遮罩后的图片。"))
        content=pageContent
    }

    private fun calibrationCanStart(): Boolean = Build.VERSION.SDK_INT >= 30 &&
        CaptureAccessibilityService.connected && ::settings.isInitialized && settings.enabled

    private fun calibrationPageActive(): Boolean = resumed && !isDestroyed &&
        currentPage == Page.DIAGNOSTICS && calibrationSwitch?.isAttachedToWindow == true &&
        calibrationSwitch?.isShown == true

    private fun updateCalibrationPolling() {
        handler.removeCallbacks(calibrationRefresh)
        if (calibrationPageActive()) calibrationRefresh.run()
    }

    private fun renderCalibrationStatus() {
        val state = CalibrationMode.status()
        renderingCalibration = true
        try {
            calibrationSwitch?.apply {
                isChecked = state.active
                // An active session must remain stoppable if prerequisites disappear.
                isEnabled = state.active || calibrationCanStart()
            }
        } finally { renderingCalibration = false }
        calibrationStatus?.text = if (state.active) getString(
            R.string.stage0_calibration_active, state.frames,
            ((state.remainingMs + 999L) / 1000L).let { seconds -> java.lang.String.format(java.util.Locale.ROOT, "%02d:%02d", seconds / 60L, seconds % 60L) }
        ) else getString(R.string.stage0_calibration_inactive, state.frames)
        calibrationCounts?.text = getString(R.string.stage0_calibration_counts, state.frames, state.uploaded,
            state.pending, state.skipped)
        calibrationStop?.isEnabled = state.active
    }

    private fun buildCalibrationControls() {
        handler.removeCallbacks(calibrationRefresh)
        section(getString(R.string.stage0_calibration_title))
        text(getString(R.string.stage0_calibration_disclosure), NativeFontRole.SUPPORT, NativeColorRole.MUTED)
        text(getString(R.string.stage0_calibration_requirements), NativeFontRole.META, NativeColorRole.MUTED)
        // Runtime control, not a saved config field or part of settings consent.
        calibrationSwitch = Switch(this).apply {
            text = getString(R.string.stage0_calibration_enable)
            tag = "calibration-mode-switch"
            minHeight = dp(52)
            MoteUi.type(this, NativeFontRole.BODY)
            MoteUi.textColor(this, NativeColorRole.INK)
            setOnCheckedChangeListener { _, checked ->
                if (renderingCalibration) return@setOnCheckedChangeListener
                if (checked) {
                    if (!calibrationCanStart()) {
                        toast(getString(R.string.stage0_calibration_requirements))
                    } else {
                        runCatching {
                            CalibrationMode.start()
                            CalibrationQueue.schedule(applicationContext)
                        }.onFailure {
                            CalibrationMode.stop()
                            toast(getString(R.string.stage0_calibration_start_failed))
                        }
                    }
                } else CalibrationMode.stop()
                renderCalibrationStatus()
            }
        }.also { content.addView(it, LinearLayout.LayoutParams(-1, -2)) }
        calibrationCounts = text("", NativeFontRole.SUPPORT).apply { tag = "calibration-mode-counts" }
        calibrationStatus = text("", NativeFontRole.SUPPORT).apply { tag = "calibration-mode-status" }
        calibrationStop = button(getString(R.string.stage0_calibration_stop)) {
            CalibrationMode.stop()
            renderCalibrationStatus()
        }.apply { tag = "calibration-mode-stop" }
        renderCalibrationStatus()
    }

    private fun buildDiagnostics(config: CollectorConfig) {
        page(Page.DIAGNOSTICS,null)
        buildCalibrationControls()
        val logSettings = RuntimeLogSettings(this)
        val logPolicy = logSettings.read()
        section(MoteI18n.text("运行日志"))
        val logEnabled = CheckBox(this).apply {
            text = MoteI18n.text("记录运行日志"); isChecked = logPolicy.enabled
            MoteUi.type(this, NativeFontRole.BODY); MoteUi.textColor(this, NativeColorRole.INK)
        }
        content.addView(logEnabled)
        text(MoteI18n.text("日志级别"), NativeFontRole.SUPPORT)
        val logLevels = RuntimeLogPolicy.levels
        val logLevel = Spinner(this).apply {
            contentDescription = MoteI18n.text("日志级别")
            adapter = ArrayAdapter(this@MainActivity, android.R.layout.simple_spinner_dropdown_item, logLevels.map { it.uppercase() })
            setSelection(logLevels.indexOf(logPolicy.level))
        }
        content.addView(logLevel)
        button(MoteI18n.text("保存日志设置")) {
            if (logSettings.save(RuntimeLogPolicy(logEnabled.isChecked, logLevels[logLevel.selectedItemPosition]))) {
                toast(MoteI18n.text("已保存，立即生效。"))
            } else toast(MoteI18n.text("无法持久保存设置，检查存储空间"))
        }
        text(MoteI18n.text("日志目录") + ": " + noBackupFilesDir.absolutePath, NativeFontRole.SUPPORT, NativeColorRole.MUTED)
        text(MoteI18n.text("日志位于应用私有空间；关闭后停止新增，已有日志保留。"), NativeFontRole.SUPPORT, NativeColorRole.MUTED)
        button(MoteI18n.text("导出日志")) {
            @Suppress("DEPRECATION") startActivityForResult(Intent(Intent.ACTION_CREATE_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType("text/plain").putExtra(Intent.EXTRA_TITLE,"mote.log"),107)
        }
        section(MoteI18n.text("诊断与支持"))
        diagnosticEnabled=sourceCheck("记录数值与事件诊断",config.diagnosticsEnabled)
        text(MoteI18n.text("最多 1440 条数值样本。电量变化是整机变化，不能归因于 Mote。支持包不含截图、正文、笔记、令牌或审查理由。"),NativeFontRole.SUPPORT,NativeColorRole.MUTED)
        button(MoteI18n.text("打开本地日志查看器")){startActivity(Intent(this,LogViewerActivity::class.java))}
        val labels=listOf("最近 1 小时","最近 24 小时","最近 7 天");val hours=listOf(1,24,168)
        lateinit var range:Button
        fun rangeLabel(){range.text=MoteI18n.text("导出时间范围")+" · "+MoteI18n.text(labels[hours.indexOf(logExportHours).coerceAtLeast(0)])}
        range=button(""){MoteDialogBuilder(this).setTitle(MoteI18n.text("导出时间范围")).setSingleChoiceItems(labels.map{MoteI18n.text(it)}.toTypedArray(),hours.indexOf(logExportHours)){dialog,which->logExportHours=hours[which];rangeLabel();dialog.dismiss()}.show()}.apply{contentDescription=MoteI18n.text("导出时间范围");tag="diagnostic-export-range"};rangeLabel()
        text(MoteI18n.text("数值诊断导出保留的全部数值；时间范围用于支持包事件。"),NativeFontRole.SUPPORT,NativeColorRole.MUTED)
        button(MoteI18n.text("导出数值诊断 JSON")){
            @Suppress("DEPRECATION") startActivityForResult(Intent(Intent.ACTION_CREATE_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType("application/json").putExtra(Intent.EXTRA_TITLE,"mote-diagnostics.json"),103)
        }
        button(MoteI18n.text("导出安全支持包 JSON")){
            @Suppress("DEPRECATION") startActivityForResult(Intent(Intent.ACTION_CREATE_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType("application/json").putExtra(Intent.EXTRA_TITLE,"mote-"+BuildConfig.MOTE_PROFILE+"-support.json"),104)
        }
        diagnosticExportStatus=text("",NativeFontRole.SUPPORT).apply{tag="diagnostic-export-status";visibility=View.GONE;accessibilityLiveRegion=View.ACCESSIBILITY_LIVE_REGION_POLITE}
        val pageContent=content;content=SecondaryUi.disclosure(content,MoteI18n.text("更多"),"diagnostic-details")
        technicalStatus=text(MoteI18n.text("正在读取运行状态…"),NativeFontRole.SUPPORT).also { MoteComponents.reading(it, it.text.toString()) }
        diagnosticInterval=sourceField("诊断采样间隔 / 秒（15–3600）",config.diagnosticsIntervalSeconds.toString(),"60",InputType.TYPE_CLASS_NUMBER)
        help(MoteI18n.text("数值诊断说明"),MoteI18n.text("仅在应用/采集运行时采样，最多 1440 条。记录整机电量、本机空间、入队/拦截/失败计数、截图隐私审查耗时和上传字节，不包含截图、文字、笔记、令牌或审查理由。电量变化是整机变化，不能归因于 Mote。"))
        help(MoteI18n.text("支持包包含什么"),MoteI18n.text("事件日志最多 500 条，只记录固定阶段、错误类别与数值。支持包不包含节点地址、设备名、截图、笔记、OCR、令牌、提示词或审查理由；关闭诊断后停止新增，已有记录保留。"))
        content=pageContent
    }

    private fun buildNotes() {
        page(Page.NOTES, null)
        val pageContent = content
        val draft = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; background = MoteUi.shape(this@MainActivity, NativeColorRole.SURFACE, NativeRadiusRole.READING); setPadding(dp(16), dp(16), dp(16), dp(4)) }
        pageContent.addView(draft); content = draft
        val app = applicationContext
        val io = QuickNotes.io
        val controller = QuickNotes.controller(app)
        val task = UiTask(this, io, ownsExecutor = false)
        val note = sourceField("正在想什么", "", MoteI18n.text("记下此刻的想法…"), multiline = true)
        fieldLabels[note]?.visibility = View.GONE
        note.contentDescription = MoteI18n.text("正在想什么")
        note.minLines = 4; note.gravity = Gravity.TOP
        note.background = android.graphics.drawable.ColorDrawable(Color.TRANSPARENT)
        note.setPadding(0, dp(8), 0, dp(12)); note.setLineSpacing(0f, 1.25f)
        note.filters = arrayOf(android.text.InputFilter.LengthFilter(100000))
        val progress = text(MoteI18n.text("正在读取草稿…"), NativeFontRole.SUPPORT, NativeColorRole.MUTED).also { MoteComponents.reading(it, it.text.toString()) }
        var changingDraft = false
        var readable = false
        fun replace(value: NoteDraft) {
            changingDraft = true; note.setText(value.text); changingDraft = false
        }
        fun editable(value: Boolean) { note.isEnabled = value }
        val draftWatcher = object : TextWatcher {
            override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) = Unit
            override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) = Unit
            override fun afterTextChanged(s: Editable?) {
                if (!changingDraft && readable) {
                    controller.autosave(note.text.toString(), "")
                    MoteComponents.working(progress, MoteI18n.text("正在保存草稿…"))
                }
            }
        }
        note.addTextChangedListener(draftWatcher)
        // Persistence is independent of this Activity; only the lightweight observer stops on pause.
        val draftPoll = object : Runnable {
            override fun run() {
                if (isDestroyed) return
                if (resumed && !task.busy) controller.persistence()?.let {
                    progress.text = if (it.succeeded) MoteI18n.text("草稿已保存") else MoteI18n.text("草稿保存失败，保持页面打开并检查可用空间")
                }
                handler.postDelayed(this, 500)
            }
        }
        notePoll = draftPoll; if (resumed) handler.post(draftPoll)
        editable(false)
        task.start(MoteI18n.text("正在读取草稿…"), MoteComponents.progress(progress), { controller.read() }) { result ->
            result.onSuccess { replace(it); readable = true; editable(true); progress.text = MoteI18n.text("草稿已载入") }
                .onFailure { progress.text = MoteI18n.text("草稿读取失败，原文件保留。明确点击新建才清除旧草稿。") }
        }
        button(MoteI18n.text("保存记录"), true) {
            if (!task.busy && readable) {
                val value = note.text.toString() to ""
                editable(false)
                task.start(MoteI18n.text("正在保存记录…"), MoteComponents.progress(progress, read = false), { controller.save(value.first, value.second) }) { result ->
                    editable(true); controller.clearPersistence()
                    result.onSuccess { replace(NoteDraft()); controller.clearPersistence(); progress.text = MoteI18n.text("记录已保存；同步按你的设置运行"); refreshStatus() }
                        .onFailure { progress.text = it.message ?: MoteI18n.text("记录保存失败，草稿已保留") }
                }
            }
        }
        button(MoteI18n.text("新建一条 · 清除草稿")) {
            if (!task.busy) MoteDialogBuilder(this).setTitle(MoteI18n.text("清除当前草稿？")).setMessage(MoteI18n.text("只清除正在编辑的本机草稿，已保存记录保留。"))
                .setNegativeButton(MoteI18n.text("继续编辑"), null).setPositiveButton(MoteI18n.text("清除并新建")) { _, _ ->
                    if (!task.busy) {
                        editable(false)
                        task.start(MoteI18n.text("正在清除草稿…"), MoteComponents.progress(progress, read = false), { controller.clear() }) { result ->
                            result.onSuccess { replace(NoteDraft()); controller.clearPersistence(); readable = true; progress.text = MoteI18n.text("可以开始新记录") }
                                .onFailure { progress.text = MoteI18n.text("草稿清除失败") }
                            editable(readable)
                        }
                    }
                }.show()
        }
        content = pageContent
        text(MoteI18n.text("图片与语音附件"), NativeFontRole.SUPPORT, NativeColorRole.ACCENT).apply {
            minHeight = dp(48); gravity = Gravity.CENTER_VERTICAL; isFocusable = true
            contentDescription = MoteI18n.text("在中央记录中添加附件")
            setOnClickListener { openCentral("notes") }
        }
        text(MoteI18n.text("草稿自动保存在本机，保存后按同步设置上传。正文最多 100000 字符，心情最多 80 字符。"), NativeFontRole.SUPPORT, NativeColorRole.MUTED)
    }

    private fun buildPrivacy(config: CollectorConfig) {
        page(Page.PRIVACY, null)
        val appConfigurationContent = content
        val appOverview = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        content.addView(appOverview); content = appOverview
        captureRangeState = text(MoteI18n.text(if (settings.enabled) "正在本机采集" else "采集已暂停"),NativeFontRole.TITLE_MOBILE).apply { tag = "capture-range-state" }
        text(MoteI18n.text("应用时长、截图与结构化内容分别选择。"), NativeFontRole.SUPPORT, NativeColorRole.MUTED)
        val appRules = AppCollectionRules.parse(config.appCollectionRules)
        val appDefaults = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; visibility = View.GONE }
        appDefaultSummary = button(MoteI18n.text("未单独配置的应用：{0}", appModeLabel(appRules.defaultMode))) {
            appDefaults.visibility = if (appDefaults.visibility == View.VISIBLE) View.GONE else View.VISIBLE
        }.apply { tag = "app-default-summary"; MoteUi.action(this,MoteUi.ButtonRole.TEXT); gravity = Gravity.START or Gravity.CENTER_VERTICAL }
        content.addView(appDefaults)
        val defaultOwner = content; content = appDefaults
        appDefaultDuration = sourceCheck("默认：应用时长", appRules.defaultMode.duration)
        appDefaultScreenshots = sourceCheck("默认：截图", appRules.defaultMode.screenshots)
        appDefaultStructured = sourceCheck("默认：结构化内容", appRules.defaultMode.structured)
        text(MoteI18n.text("默认规则用于未单设的应用及以后安装的应用。保存生效。"), NativeFontRole.SUPPORT, NativeColorRole.MUTED)
        content = defaultOwner
        listOf(appDefaultDuration, appDefaultScreenshots, appDefaultStructured).forEach { choice ->
            choice.setOnCheckedChangeListener { _, _ ->
                appDefaultSummary.text = MoteI18n.text("未单独配置的应用：{0}", appModeLabel(AppCollectionMode.fromChoices(appDefaultDuration.isChecked, appDefaultScreenshots.isChecked, appDefaultStructured.isChecked)))
                updateSaveBar(); renderAppRules()
            }
        }
        content = appConfigurationContent
        val heading = lightControl(MoteI18n.text("按应用设置"),MoteI18n.text("系统权限")) { showPage(Page.PERMISSIONS) }
        heading.first.visibility = View.GONE
        val appEditorHost = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }; content.addView(appEditorHost)
        val globalSettings = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }; content.addView(globalSettings); content = globalSettings
        var advancedPrivacyExpanded = false
        var captureExtrasExpanded = false
        var captureExtras: View? = null
        var captureExtrasToggle: View? = null
        val regular = content
        val rawRules = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; visibility = View.GONE }
        button(MoteI18n.text("高级：手工编辑包名规则")) { rawRules.visibility = if (rawRules.visibility == View.VISIBLE) View.GONE else View.VISIBLE }
        regular.addView(rawRules); content = rawRules
        screenScopeMode = Spinner(this).apply {
            adapter = ArrayAdapter(this@MainActivity, android.R.layout.simple_spinner_dropdown_item, listOf(MoteI18n.text("屏幕范围：黑名单模式（排除以下应用）"), MoteI18n.text("屏幕范围：白名单模式（仅采集以下应用）")))
            setSelection(scopeModes.indexOf(config.screenScopeMode).coerceAtLeast(0))
        }
        content.addView(screenScopeMode); track(screenScopeMode, "screenScopeMode")
        excludes = sourceField("不采集的应用包名（每行一个或逗号分隔）", config.excludedPackages, "com.example.private", multiline = true)
        button(MoteI18n.text("添加常见高隐私应用到排除列表")) {
            val merged = (PrivacyRules.exclusions(excludes.text.toString()) + SuggestedPrivacyExclusions.packages).sorted()
            excludes.setText(merged.joinToString("\n"))
            updateSaveBar(); renderAppRules()
        }
        screenWhitelistPackages = sourceField("白名单允许采集的应用包名（每行一个，留空则不采集）", config.screenWhitelistPackages, "com.example.reader", multiline = true)
        appPolicies = sourceField("应用选项（每行 包名=采集选项）", appRules.apps.entries.joinToString("\n") { "${it.key}=${it.value.wire}" }, "com.example.chat=activity\ncom.example.private=off", multiline = true)
        appPolicies.filters = arrayOf(android.text.InputFilter.LengthFilter(32768))
        text(AppCollectionMode.entries.joinToString("\n") { "${it.wire}：${appModeLabel(it)}" }, NativeFontRole.SUPPORT, NativeColorRole.MUTED)
        content = regular
        val rulesWatcher = object : TextWatcher {
            override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) = Unit
            override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) = Unit
            override fun afterTextChanged(s: Editable?) { renderAppRules() }
        }
        appPolicies.addTextChangedListener(rulesWatcher); excludes.addTextChangedListener(rulesWatcher)
        section(MoteI18n.text("开启前预览"))
        text(MoteI18n.text("保存范围后开始。按需申请权限，拒绝不影响文件和记录。"), NativeFontRole.SUPPORT, NativeColorRole.MUTED)
        button(MoteI18n.text("预览当前配置的记录格式")) {
            val candidate = runCatching { draft().also { it.validate() } }.getOrElse { toast(it.message ?: MoteI18n.text("检查设置")); return@button }
            showCapturePreview(candidate)
        }
        button(MoteI18n.text("保存并预览"), true) { saveConfig(after = { showCapturePreview(loadedConfig) }) }
        val startRange = button(MoteI18n.text("保存范围并开始记录"), true) {
            saveConfig {
                if (!loadedConfig.screenCollectionEnabled) changeRuntimeConfig(loadedConfig.copy(screenCollectionEnabled = true)) { startCapture() }
                else startCapture()
            }
        }
        menu(MoteI18n.text("权限与后台运行"), MoteI18n.text("保存后授权，再回本机开始采集"), "settings") { showPage(Page.PERMISSIONS) }
        metadataEnabled = sourceCheck("上传设备与采集状态元数据", config.metadataEnabled)
        text(MoteI18n.text("开启后附带实际系统/机型、采集器版本、语言/时区、电量/充电、网络类型、锁屏与可用空间；不取设备序列号、IMEI、MAC、SSID或定位。关闭只影响新记录和心跳，已入队内容不追溯修改。授权文件来源自身的大小/修改时间不受此开关影响。"), NativeFontRole.SUPPORT)
        text(MoteI18n.text("没有内置应用黑名单。配置排除后，无法识别应用、多个应用窗口或系统遮挡时暂停。投屏模式需要同时启用无障碍服务才能可靠执行排除；仅使用情况权限不足以保证所有可见窗口。"), NativeFontRole.SUPPORT)
        section(MoteI18n.text("页面采集方式"))
        text(MoteI18n.text("端侧提取可见字段，中央整理资料和活动。"), NativeFontRole.SUPPORT, NativeColorRole.MUTED)
        text(MoteI18n.text("各应用分别设置截图和结构化。"), NativeFontRole.SUPPORT, NativeColorRole.MUTED)
        text(MoteI18n.text("按应用和版本匹配，仅在应用启用结构化时运行。"), NativeFontRole.SUPPORT, NativeColorRole.MUTED)
        text(MoteI18n.text("截图与结构化独立，解析不改截图设置。投屏不支持结构化。"), NativeFontRole.SUPPORT, NativeColorRole.MUTED)
        val ruleEditor = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; visibility = View.GONE }
        button(MoteI18n.text("高级：查看或编辑全部页面规则")) { ruleEditor.visibility = if (ruleEditor.visibility == View.VISIBLE) View.GONE else View.VISIBLE }
        content.addView(ruleEditor)
        val pageOwner = content; content = ruleEditor
        uiPageRules=sourceField("页面规则 JSON",config.uiPageRules,"[]",multiline=true)
        content = pageOwner
        uiPageRules.addTextChangedListener(rulesWatcher)
        appCaptureEditor = dev.mote.collector.plugins.SystemEntriesPlugin.appCaptureEditor(this,
            snapshot = { runCatching { AppCapturePresentation.Snapshot(currentAppRules(), PrivacyRules.exclusions(excludes.text.toString()), uiPageRules.text.toString(),
                loadedConfig.mode == "projection", false) }.getOrNull() },
            change = { id, mode ->
                val rules = currentAppRules(); val selected = rules.apps.toMutableMap()
                if (mode == null) selected.remove(id) else selected[id] = mode
                excludes.setText(PrivacyRules.exclusions(excludes.text.toString()).filterNot { it == id }.joinToString("\n"))
                appPolicies.setText(selected.entries.joinToString("\n") { "${it.key}=${it.value.wire}" })
            },
            preview = { id -> runCatching { draft().also { it.validate() } }.onSuccess { showCapturePreview(it, appId = id) }.onFailure { toast(it.message ?: MoteI18n.text("检查设置")) } },
            editRule = { id, version -> editAppPageRule(id, version) { renderAppRules() } },
            importRules = { id, version ->
                if (version.isBlank()) toast(MoteI18n.text("无法读取应用版本，重新选择已安装应用"))
                else { pageRuleImportTarget = id to version
                    @Suppress("DEPRECATION") startActivityForResult(Intent(Intent.ACTION_OPEN_DOCUMENT).setType("*/*").addCategory(Intent.CATEGORY_OPENABLE), 106) }
            }, detailChanged = { detail ->
                appOverview.visibility = if (detail) View.GONE else View.VISIBLE
                globalSettings.visibility = if (!detail && advancedPrivacyExpanded) View.VISIBLE else View.GONE
                captureExtras?.visibility = if (!detail && captureExtrasExpanded) View.VISIBLE else View.GONE
                captureExtrasToggle?.visibility = if (detail) View.GONE else View.VISIBLE
                startRange.visibility = if(detail)View.GONE else View.VISIBLE
            })
        appEditorHost.addView(appCaptureEditor)
        text(MoteI18n.text("仅对已选择结构化内容的应用启用。截图关闭时，临时像素只在本机识别后释放，不保存、不上传图片。"), NativeFontRole.SUPPORT, NativeColorRole.MUTED)
        section(MoteI18n.text("固定遮罩"))
        text(MoteI18n.text("拖动示意图添加矩形；绿色区域会在 OCR 和保存前被遮住。这里不会读取你的屏幕。"), NativeFontRole.SUPPORT, NativeColorRole.MUTED)
        val maskFields = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; visibility = View.GONE }
        val mainContent = content; content.addView(maskFields); content = maskFields
        masks = sourceField("固定遮罩（每行 left,top,right,bottom）", config.masks, "0,0,1,0.08", multiline = true)
        content = mainContent
        maskEditor = MaskEditorView(this) { values -> masks.setText(values.joinToString("\n") { "${it.left},${it.top},${it.right},${it.bottom}" }) }
        maskEditor.setMasks(Mask.parse(config.masks)); content.addView(maskEditor, LinearLayout.LayoutParams(-1, dp(260)).apply { bottomMargin = dp(12) })
        masks.addTextChangedListener(object : TextWatcher {
            override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) = Unit
            override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) = Unit
            override fun afterTextChanged(s: Editable?) { runCatching { maskEditor.setMasks(Mask.parse(s.toString())) } }
        })
        rowButtons(MoteI18n.text("遮住顶部 8%"), { maskEditor.add(Mask(0f, 0f, 1f, .08f)) }, MoteI18n.text("遮住底部 12%"), { maskEditor.add(Mask(0f, .88f, 1f, 1f)) })
        rowButtons(MoteI18n.text("调整所选区域"), { editSelectedMask() }, MoteI18n.text("移除所选区域"), { maskEditor.removeSelected() })
        button(MoteI18n.text("高级：编辑精确坐标")) { maskFields.visibility = if (maskFields.visibility == View.VISIBLE) View.GONE else View.VISIBLE }
        section(MoteI18n.text("上传审查与过滤"))
        gateEnabled = sourceCheck("启用文字规则审查", config.uploadGate.enabled)
        gateText = sourceField("禁止上传的文字（每行一个，精确包含匹配）", config.uploadGate.blockedText, "", multiline = true)
        gateFailure = Spinner(this).apply {
            adapter = ArrayAdapter(this@MainActivity, android.R.layout.simple_spinner_dropdown_item, listOf(MoteI18n.text("暂存待复核（默认）"), MoteI18n.text("不保存、不上传"), MoteI18n.text("允许上传")))
            setSelection(listOf("hold", "drop", "allow").indexOf(config.uploadGate.failureAction).coerceAtLeast(0))
        }
        content.addView(gateFailure); track(gateFailure, "gateFailure")
        text(MoteI18n.text("文字规则适用于截图、页面和通知；截图文字仅在本机用于审查，完整内容识别由中央执行。在同步恢复中逐条处理待复核记录；更改规则不会自动释放旧记录。"), NativeFontRole.SUPPORT)
        val reviewSettings = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; visibility = View.GONE }
        val privacyContent = content
        button(MoteI18n.text("高级：截图文字隐私审查")) { reviewSettings.visibility = if (reviewSettings.visibility == View.VISIBLE) View.GONE else View.VISIBLE }
        privacyContent.addView(reviewSettings); content = reviewSettings
        text(MoteI18n.text("截图文字隐私审查引擎"), NativeFontRole.BODY)
        ocrMode = Spinner(this).apply {
            adapter = ArrayAdapter(this@MainActivity, android.R.layout.simple_spinner_dropdown_item, listOf(MoteI18n.text("中文与拉丁文（单引擎）"), MoteI18n.text("仅拉丁文"), MoteI18n.text("双引擎（高质量）")))
            setSelection(OcrPolicy.modes.indexOf(config.ocrMode).coerceAtLeast(0))
        }
        content.addView(ocrMode); track(ocrMode, "ocrMode")
        ocrAppModes = sourceField("按应用指定隐私审查引擎（JSON）", config.ocrAppModes, "{}")
        text(MoteI18n.text("可填写包名到 chinese、latin 或 dual 的映射；未指定的应用使用上方模式。"), NativeFontRole.SUPPORT, NativeColorRole.MUTED)
        text(MoteI18n.text("隐私审查使用本机识别。只有另行选择本机 OCR 补充时，识别文字才会作为结构化内容保存；截图按独立选择执行。"), NativeFontRole.SUPPORT, NativeColorRole.MUTED)
        content = appConfigurationContent
        globalSettings.visibility = View.GONE
        val extras = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; visibility = View.GONE }
        captureExtras = extras
        captureExtrasToggle = MoteUi.action(button(MoteI18n.text("资料说明与其他设置")) { captureExtrasExpanded = !captureExtrasExpanded; extras.visibility = if (captureExtrasExpanded) View.VISIBLE else View.GONE },MoteUi.ButtonRole.TEXT).apply { gravity = Gravity.START or Gravity.CENTER_VERTICAL }
        content.addView(extras); content = extras
        text(MoteI18n.text(if (config.mode == "projection") "采集方式：投屏模式" else "采集方式：无障碍模式"),NativeFontRole.META,NativeColorRole.MUTED)
        val actions = LinearLayout(this).apply { gravity = Gravity.CENTER_VERTICAL }
        actions.addView(MoteUi.action(Button(this).apply { text = MoteI18n.text("编辑采集来源说明"); setOnClickListener { CaptureContextDialog(this@MainActivity).show() } },MoteUi.ButtonRole.TEXT),LinearLayout.LayoutParams(0,-2,1f))
        actions.addView(MoteUi.action(Button(this).apply { text = MoteI18n.text("通知与设备信息"); setOnClickListener { showObservations() } },MoteUi.ButtonRole.TEXT),LinearLayout.LayoutParams(0,-2,1f))
        content.addView(actions)
        content.addView(appCaptureEditor.advancedFilters())
        MoteUi.action(button(MoteI18n.text("高级采集设置")) { advancedPrivacyExpanded = !advancedPrivacyExpanded; globalSettings.visibility = if (advancedPrivacyExpanded) View.VISIBLE else View.GONE },MoteUi.ButtonRole.TEXT)
        (globalSettings.parent as ViewGroup).removeView(globalSettings); content.addView(globalSettings)
        content = appConfigurationContent
        (startRange.parent as ViewGroup).removeView(startRange); content.addView(startRange)
    }

    private fun requestedPage(value: String): Page? = Page.requested(value)

    private fun navigationEntry(source: Intent) = PageEntry(
        page = source.getStringExtra("page")?.let(::requestedPage) ?: Page.ASK,
        returnToCaller = source.getBooleanExtra(EXTRA_RETURN_TO_CALLER, false),
        returnToCentral = source.getBooleanExtra("returnToCentral", false),
    )

    private fun restoreNavigation(state: Bundle?) {
        if (state?.containsKey("navigationPrevious") == true) {
            pageNavigation.restore(PageNavigation.Snapshot(
                state.getString("page", "ASK"),
                state.getStringArrayList("navigationPrevious") ?: emptyList(),
                state.getString("navigationExternalEntry"),
                state.getBoolean(EXTRA_RETURN_TO_CALLER),
                state.getBoolean("returnToCentral"),
            ))
        } else {
            // Older versions saved only a page. Restore it as a root, never invent parents.
            val entry = navigationEntry(intent).let { entry ->
                entry.copy(page = state?.getString("page")?.let(::requestedPage) ?: entry.page)
            }
            pageNavigation.change(entry.page, PageChange.ENTRY, entry)
        }
        if (currentPage == Page.DEVELOPER && !RuntimeProfile.current.developerTools) {
            pageNavigation.change(Page.SETTINGS, PageChange.ENTRY,
                PageEntry(Page.SETTINGS, pageNavigation.returnToCaller, pageNavigation.returnToCentral))
        }
    }

    private fun showObservations() {
        if (applyingSettings || uiTask.busy) return
        val expected = loadedConfig
        val body = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setPadding(dp(20),dp(12),dp(20),dp(20)) }
        fun choice(label: String, detail: String, enabled: Boolean): CheckBox {
            val value = CheckBox(this).apply { text = label; isChecked = enabled; MoteUi.type(this,NativeFontRole.SUPPORT); MoteUi.textColor(this,NativeColorRole.INK); minHeight = dp(44) }
            body.addView(value)
            body.addView(TextView(this).apply { text = detail; MoteUi.type(this,NativeFontRole.META); MoteUi.textColor(this,NativeColorRole.MUTED); setPadding(dp(32),0,0,dp(10)) })
            return value
        }
        val notifications = choice(MoteI18n.text("通知内容"),MoteI18n.text("仅在系统通知使用权已授权后采集。"),expected.notificationCollectionEnabled)
        val notificationContent = choice(MoteI18n.text("记录通知正文"),MoteI18n.text("关闭则仅记录通知时间与应用，不读取正文。"),expected.notificationContentLevel == ContentLevel.CONTENT.wire)
        val events = choice(MoteI18n.text("设备事件"),MoteI18n.text("设备状态与活动线索。"),expected.deviceEventCollectionEnabled)
        val media = choice(MoteI18n.text("正在播放的信息"),MoteI18n.text("公开的标题与播放状态，不录音、不控制播放。"),expected.mediaCollectionEnabled)
        val mediaContent = choice(MoteI18n.text("记录播放曲目信息"),MoteI18n.text("关闭则仅记录播放状态，不读取曲目标题。"),expected.mediaContentLevel == ContentLevel.CONTENT.wire)
        val duration = choice(MoteI18n.text("应用使用时长"),MoteI18n.text("通过系统使用情况权限独立统计，不依赖无障碍。"),expected.durationCollectionEnabled)
        val dialog = MoteDialogBuilder(this).setTitle(MoteI18n.text("通知与设备信息")).setView(body)
            .setNegativeButton(MoteI18n.text("取消"),null).setPositiveButton(MoteI18n.text("保存选择"),null).create()
        dialog.setOnShowListener {
            MoteUi.action(dialog.getButton(android.app.AlertDialog.BUTTON_POSITIVE),MoteUi.ButtonRole.PRIMARY)
            dialog.getButton(android.app.AlertDialog.BUTTON_POSITIVE).setOnClickListener {
                if (applyingSettings || uiTask.busy) return@setOnClickListener
                if (loadedConfig != expected) { toast(MoteI18n.text("配置或相关操作状态已变化，重新读取后再确认")); return@setOnClickListener }
                applySettings(expected.copy(
                    notificationCollectionEnabled = notifications.isChecked,
                    notificationContentLevel = if (notificationContent.isChecked) ContentLevel.CONTENT.wire else ContentLevel.ACTIVITY_ONLY.wire,
                    deviceEventCollectionEnabled = events.isChecked,
                    mediaCollectionEnabled = media.isChecked,
                    mediaContentLevel = if (mediaContent.isChecked) ContentLevel.CONTENT.wire else ContentLevel.ACTIVITY_ONLY.wire,
                    durationCollectionEnabled = duration.isChecked
                ),
                    expected = expected,appliedFields = emptySet(),submitted = baseline,saved = { dialog.dismiss() })
            }
        }
        dialog.show()
    }


    private fun buildDeveloper(config: CollectorConfig) {
        page(Page.DEVELOPER, MoteI18n.text("用于排查问题和调整本机高级行为"))
        menu(MoteI18n.text("诊断与支持"), MoteI18n.text("运行状态、数值采样与安全支持包"), "chart") { showPage(Page.DIAGNOSTICS) }
        menu(MoteI18n.text("图片压缩预览"), MoteI18n.text("质量、文件大小、缩放比例与放大对比"), "chart") {
            @Suppress("DEPRECATION") startActivityForResult(Intent(this, CompressionPreviewActivity::class.java), 105)
        }
        section(MoteI18n.text("调试连接"))
        http = sourceCheck("允许调试局域网 HTTP（明文，仅私有 IP）", config.debugHttp).apply { isEnabled = BuildConfig.DEBUG }
        section(MoteI18n.text("构建与运行环境"))
        text(MoteI18n.text("环境：{0} · {1}\n私有数据目录：{2}", BuildConfig.MOTE_PROFILE, packageName, noBackupFilesDir.absolutePath), NativeFontRole.META, NativeColorRole.MUTED)
        if (BuildConfig.MOTE_PROFILE == "dev") text(MoteI18n.text("开发版与日常 Mote 独立安装，权限、设备 ID、令牌、草稿、队列和模型互不共享。默认测试端口 47842；模拟器使用 adb reverse tcp:47842 tcp:47842。"), NativeFontRole.SUPPORT, NativeColorRole.MUTED)
    }

    private fun buildAbout() {
        page(Page.ABOUT, MoteI18n.text("Mote · 让经历留有线索"))
        card(NativeColorRole.TINT) {
            text("Mote · ${RuntimeProfile.current.name}", NativeFontRole.TITLE).apply { tag = "about-build-profile" }
            text(MoteI18n.text("你的个人上下文档案"), NativeFontRole.BODY)
            text(MoteI18n.text("版本 {0}", BuildConfig.VERSION_NAME), NativeFontRole.SUPPORT, NativeColorRole.MUTED)
        }
        menu(MoteI18n.text("应用更新"), MoteI18n.text("检查新版本与安装更新"), "sync") { startActivity(Intent(this, AppUpdatesActivity::class.java)) }
        if (RuntimeProfile.current.developerTools) menu(MoteI18n.text("开发者选项"), MoteI18n.text("诊断、采集排查与构建信息"), "settings") { showPage(Page.DEVELOPER) }
        settingsRow(MoteI18n.text("反馈"),MoteI18n.text("前往 GitHub，可附图片或诊断包")) { openFeedback() }
        text("Android ${Build.VERSION.RELEASE} / API ${Build.VERSION.SDK_INT} · ${Build.MANUFACTURER} ${Build.MODEL}", NativeFontRole.META, NativeColorRole.MUTED)
    }

    private fun buildPermissions() {
        page(Page.PERMISSIONS, null)
        content.setPadding(dp(20),dp(28),dp(20),dp(28))
        section(MoteI18n.text("采集权限"))
        permissionRow("无障碍截图",MoteI18n.text("无障碍截图服务")) {
            MoteDialogBuilder(this).setTitle(MoteI18n.text("屏幕采集权限说明"))
                .setMessage(getString(R.string.accessibility_description) + MoteI18n.text("\n\n继续后，在系统设置选择 Mote 屏幕采集。启用服务本身不会开始截图，仍需回到此处点击开始。"))
                .setNegativeButton(MoteI18n.text("取消"),null).setPositiveButton(MoteI18n.text("打开系统设置")) { _, _ -> safeOpen(Intent(SystemSettings.ACTION_ACCESSIBILITY_SETTINGS)) }.show()
        }
        permissionRow("通知使用权",MoteI18n.text("通知使用权：读取通知与媒体会话")) { mediaPermission() }
        permissionRow("通知",MoteI18n.text("通知提醒：显示运行通知")) { notifications() }
        permissionRow("使用情况",MoteI18n.text("使用情况访问")) { safeOpen(Intent(SystemSettings.ACTION_USAGE_ACCESS_SETTINGS)) }
        permissionRow("相册与截屏",MoteI18n.text("相册与截屏权限")) {
            if (MediaAlbumPermissions.accessLevel(this) == MediaAccessLevel.FULL) safeOpen(detailsIntent())
            else requestPermissions(MediaAlbumPermissions.requiredPermissions(), 102)
        }
        card(NativeColorRole.TINT) {
            text(MoteI18n.text("投屏会话"),NativeFontRole.SUPPORT)
            permissionBadges["投屏会话"] = text("",NativeFontRole.META,NativeColorRole.MUTED).apply { tag = "permission-detail" }
        }
        section(MoteI18n.text("后台运行"))
        permissionRow("电池优化",MoteI18n.text("电池优化设置")) { safeOpen(Intent(SystemSettings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS)) }
        permissionRow("自启动",MoteI18n.text("自启动设置")) { autostart() }
        settingsRow(MoteI18n.text("应用详情 / 受限制设置"),MoteI18n.text("侧载应用可能需允许受限制设置")) { safeOpen(detailsIntent()) }
        val detectedFamily = OemKeepAliveGuide.detect()
        val primaryGuide = OemKeepAliveGuide.guide(detectedFamily)
        card(NativeColorRole.TINT) {
            text(MoteI18n.text("当前机型保活向导 · {0}", primaryGuide.familyName), NativeFontRole.SUPPORT).apply { tag = "oem-keepalive-title" }
            text(oemGuideBody(primaryGuide), NativeFontRole.META, NativeColorRole.MUTED).apply { tag = "oem-keepalive-body" }
            button(MoteI18n.text("查看其他机型保活指引")) {
                val families = OemFamily.entries
                val labels = families.map { OemKeepAliveGuide.displayName(it) }.toTypedArray()
                MoteDialogBuilder(this@MainActivity).setTitle(MoteI18n.text("分机型后台保活指引"))
                    .setItems(labels) { _, idx ->
                        val chosen = OemKeepAliveGuide.guide(families[idx])
                        MoteDialogBuilder(this@MainActivity).setTitle(chosen.title)
                            .setMessage(oemGuideBody(chosen))
                            .setPositiveButton(MoteI18n.text("关闭"), null)
                            .show()
                    }.setNegativeButton(MoteI18n.text("取消"), null).show()
            }
        }
        text(MoteI18n.text("授权后仍需明确开始。"),NativeFontRole.SUPPORT,NativeColorRole.MUTED)
        projectionButton = button(MoteI18n.text("返回采集范围")) { popPageOrFinish() }
        button(MoteI18n.text("返回原配置页面")) { popPageOrFinish() }
    }

    private fun oemGuideBody(guide: OemKeepAliveGuide.GuideContent): String {
        val additional = OemKeepAliveGuide.supplementaryStepResources(guide.family)
        return (listOf(guide.bodyText()) + additional.map { getString(it) }).joinToString("\n\n")
    }

    private fun permissionRow(key: String, label: String, action: () -> Unit) {
        val row = settingsRow(label,MoteI18n.text("正在检查系统权限…"),action = action)
        val labels = row.getChildAt(0) as LinearLayout
        permissionBadges[key] = (labels.getChildAt(1) as TextView).apply { tag = "permission-detail"; MoteComponents.reading(this, text.toString()) }
    }

    private fun permissionStatus(name: String) {
        permissionBadges[name] = text(MoteI18n.text(name) + " · " + MoteI18n.text("正在检查系统权限…"), NativeFontRole.BODY).apply {
            MoteComponents.reading(this, MoteI18n.text("正在检查系统权限…"), prefix = MoteI18n.text(name) + " · ")
            setPadding(dp(12), dp(9), dp(12), dp(9))
            layoutParams = (layoutParams as LinearLayout.LayoutParams).apply { bottomMargin = dp(5) }
        }
    }

    private fun setPermissionStatus(name: String, status: String, allowed: Boolean?) {
        permissionBadges[name]?.apply {
            text = if (tag == "permission-detail") status else MoteI18n.text(name) + " · " + status
            if (tag == "permission-detail") { MoteUi.textColor(this,NativeColorRole.MUTED); return@apply }
            MoteUi.textColor(this, if (allowed == true) NativeColorRole.SUCCESS else NativeColorRole.WARNING)
            background = MoteUi.shape(this@MainActivity, if (allowed == true) NativeColorRole.SUCCESS_TINT else NativeColorRole.WARNING_TINT, NativeRadiusRole.CONTAINER)
        }
    }

    private fun updatePermissionStatuses() {
        if (permissionBadges.isEmpty()) return
        val accessibility = runCatching { SystemSettings.Secure.getString(contentResolver, SystemSettings.Secure.ENABLED_ACCESSIBILITY_SERVICES)?.split(':')?.any { ComponentName.unflattenFromString(it) == ComponentName(this, CaptureAccessibilityService::class.java) } == true }.getOrDefault(false)
        val notifications = getSystemService(NotificationManager::class.java).areNotificationsEnabled() &&
            (Build.VERSION.SDK_INT < 33 || checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED)
        val media = MediaCollection.permissionAllowed(this)
        val usage = ForegroundApps.usageAllowed(this)
        val power = runCatching { getSystemService(android.os.PowerManager::class.java).isIgnoringBatteryOptimizations(packageName) }.getOrDefault(false)
        setPermissionStatus("无障碍截图", if (!accessibility) MoteI18n.text("未授权") else if (CaptureAccessibilityService.connected) MoteI18n.text("已授权 · 服务已连接") else MoteI18n.text("已授权 · 等待系统连接服务"), if (!accessibility) false else if (CaptureAccessibilityService.connected) true else null)
        setPermissionStatus("通知使用权", if (media) MoteI18n.text("已授权") else MoteI18n.text("未授权"), media)
        setPermissionStatus("投屏会话", if (ProjectionService.running) MoteI18n.text("本次会话正在运行") else MoteI18n.text("尚无投屏会话。需要时返回采集页发起系统同意。"), if (ProjectionService.running) true else null)
        projectionButton.text = MoteI18n.text("返回采集范围")
        setPermissionStatus("通知", if (notifications) MoteI18n.text("已允许") else MoteI18n.text("未允许"), notifications)
        setPermissionStatus("使用情况", if (usage) MoteI18n.text("已授权") else MoteI18n.text("未授权"), usage)
        val photoAccess = MediaAlbumPermissions.accessLevel(this)
        setPermissionStatus(
            "相册与截屏",
            when (photoAccess) {
                MediaAccessLevel.FULL -> MoteI18n.text("已授权全部照片")
                MediaAccessLevel.PARTIAL_USER_SELECTED -> MoteI18n.text("仅授权部分照片 · 改授全部以覆盖全部相册")
                MediaAccessLevel.DENIED -> MoteI18n.text("未授权")
            },
            photoAccess == MediaAccessLevel.FULL
        )
        setPermissionStatus("电池优化", if (power) MoteI18n.text("已豁免") else MoteI18n.text("未豁免") + " · " + MoteI18n.text("系统可能限制后台运行"), if (power) true else null)
        setPermissionStatus("自启动", MoteI18n.text("系统未提供可靠查询，在系统设置确认"), null)
    }

    private fun retrySync() {
        val app = applicationContext
        uiTask.start(MoteI18n.text("正在提交同步任务…"), MoteComponents.progress(syncStatus, read = false), {
            ConnectionGuard.sync {
                val c = Settings(app).read()
                if (!c.hasSyncConnection()) false else {
                    c.validateConnection()
                    if (app.localSources().sources().any { it.enabled }) dev.mote.collector.plugins.SourceProviderPlugin.owner(app).schedule(manual = true, syncExplicit = true)
                    else UploadWorker.schedule(app, c, true)
                    true
                }
            } ?: error(MoteI18n.text("正在应用设置，稍后重试"))
        }) { result ->
            result.onSuccess { connected ->
                if (!connected) { showPage(Page.CONNECTION); toast(MoteI18n.text("记录已保存在本机；连接节点后才可以同步")) }
                else toast(MoteI18n.text("已请求同步；仍遵守网络约束"))
            }.onFailure { toast(it.message ?: MoteI18n.text("配置无效")) }
        }
    }

    /** A settings page can only change its own fields in the latest saved snapshot. */
    private fun draft(current: CollectorConfig = loadedConfig): CollectorConfig = when (currentPage) {
        Page.CONNECTION -> current.copy(
            deviceName = checked(name) { name.text.toString().trim().also { require(it.isNotBlank() && it.length <= 128) { MoteI18n.text("填写 1..128 字符的设备名称") } } })
        Page.CAPTURE -> current.copy(
            intervalSeconds = number(interval, 5..300), mode = if (projectionMode.isChecked) "projection" else "accessibility",
            projectionAllowStandaloneFullDisplay = projectionStandalone.isChecked,
            uiPageMode = "ui_preferred",
            chargingOnly = chargingOnly.isChecked, batteryPauseBelowPct = number(batteryBelow, 0..95),
            mediaCollectionEnabled = mediaCollectionEnabled.isChecked,
            mediaContentLevel = if (mediaContentEnabled.isChecked) ContentLevel.CONTENT.wire else ContentLevel.ACTIVITY_ONLY.wire,
            mediaScopeMode = scopeModes[mediaScopeMode.selectedItemPosition],
            mediaPackages = checked(mediaPackages) { mediaPackages.text.toString().also(AppScopePolicy::validatePackages) },
            screenCollectionEnabled = screenCollectionEnabled.isChecked,
            durationCollectionEnabled = durationCollectionEnabled.isChecked,
            durationScopeMode = scopeModes[durationScopeMode.selectedItemPosition],
            durationPackages = checked(durationPackages) { durationPackages.text.toString().also(AppScopePolicy::validatePackages) },
            notificationCollectionEnabled = notificationCollectionEnabled.isChecked,
            notificationContentLevel = if (notificationContentEnabled.isChecked) ContentLevel.CONTENT.wire else ContentLevel.ACTIVITY_ONLY.wire,
            notificationScopeMode = scopeModes[notificationScopeMode.selectedItemPosition],
            notificationPackages = checked(notificationPackages) { notificationPackages.text.toString().also(AppScopePolicy::validatePackages) },
            deviceEventCollectionEnabled = deviceEventCollectionEnabled.isChecked)
        Page.STORAGE -> current
        Page.PROCESSING -> current.copy(
            jpegQuality = number(jpegQuality, 40..95), captureMaxSide = number(captureMaxSide, 640..2560),
            imageDedupeMode = imageDedupeModes[imageDedupeMode.selectedItemPosition], imageDedupeDiagnosticsEnabled = imageDedupeDiagnosticsEnabled.isChecked)
        Page.PRIVACY -> current.copy(
            localContentOcr = false, uiPageMode = "ui_preferred", uiPageRules=checked(uiPageRules){uiPageRules.text.toString().also{UiPageRules.parse(it)}},
            screenScopeMode = scopeModes[screenScopeMode.selectedItemPosition],
            screenWhitelistPackages = checked(screenWhitelistPackages) { screenWhitelistPackages.text.toString().also(AppScopePolicy::validatePackages) },
            excludedPackages = excludes.text.toString(), masks = checked(masks) { masks.text.toString().also { Mask.parse(it) } },
            appCollectionRules = checked(appPolicies) { currentAppRules().json() },
            ocrMode = OcrPolicy.modes[ocrMode.selectedItemPosition], ocrAppModes = checked(ocrAppModes) { ocrAppModes.text.toString().also { OcrPolicy.validate(OcrPolicy.modes[ocrMode.selectedItemPosition], it) } },
            metadataEnabled = metadataEnabled.isChecked, uploadGate = UploadGateConfig(gateEnabled.isChecked, gateText.text.toString(), listOf("hold", "drop", "allow")[gateFailure.selectedItemPosition]))
        Page.DIAGNOSTICS -> current.copy(diagnosticsEnabled = diagnosticEnabled.isChecked, diagnosticsIntervalSeconds = number(diagnosticInterval, 15..3600))
        Page.DEVELOPER -> current.copy(debugHttp = http.isChecked)
        else -> current
    }
    private fun number(field: EditText, range: IntRange): Int = checked(field) {
        val value = field.text.toString().trim().toIntOrNull()
        require(value != null && value in range) { MoteI18n.text("输入 {0}–{1} 的整数", range.first, range.last) }
        value
    }
    private fun <T> checked(field: EditText, read: () -> T): T = try {
        read().also { field.error = null }
    } catch (error: Exception) {
        val message = if (error is java.net.URISyntaxException || error is NumberFormatException) MoteI18n.text("检查此项的输入格式") else error.message ?: MoteI18n.text("检查此项设置")
        showPage(controlPages.getValue(field))
        var ancestor = field.parent
        while (ancestor is View && ancestor !is ScrollView) { ancestor.visibility = View.VISIBLE; ancestor = ancestor.parent }
        field.error = message; field.requestFocus()
        field.post { field.requestRectangleOnScreen(android.graphics.Rect(0, 0, field.width, field.height), false) }
        throw IllegalArgumentException(message, error)
    }
    private fun saveConfig(bindLocal: Boolean = false, after: () -> Unit = {}): Unit {
        if (applyingSettings || uiTask.busy) return
        val current = loadedConfig
        val c = runCatching { draft(current).let { if (it.token != current.token || it.server != current.server) it.copy(authSignedOut = false, authExpiresAt = 0, authProcess = "") else it }.also { it.validate() } }.getOrElse { toast(it.message ?: MoteI18n.text("检查配置输入")); return }
        val savedFields = pageControlValues().keys
        val submitted = baseline + controlValues().filterKeys { it in savedFields }; val generation = draftGeneration
        if (c.server == current.server && c.token == current.token) {
            applySettings(c, bindLocal, expected = current, appliedFields = savedFields, submitted = submitted, generation = generation, saved = after)
            return
        }
        pendingSubmission = submitted; applyingSettings = true; updateSaveBar()
        val app = applicationContext
        // The accepted save must survive rotation while preflight is waiting on storage.
        // This handler only continues the operation; UiTask still owns all progress polling.
        val completion = Handler(Looper.getMainLooper())
        uiTask.start(MoteI18n.text("正在检查本机待同步资料…"), MoteComponents.progress(saveHint, read = false), {
            val result = runCatching {
                if (settings.read() != current) throw SettingsChangedFailure()
                c.hasSyncConnection() && settings.dataOrigin().isBlank() && settings.hasPendingData() && !bindLocal
            }
            completion.post {
                applyingSettings = false
                if (isDestroyed || isFinishing) {
                    // Binding still requires a visible confirmation; preserve that draft for review.
                    if (result.getOrNull() == false) RuntimeSettings.apply(app, c, bindLocal, expected = current, confirmCentralEndpoint = "${Page.CONNECTION.name}:节点 URL（可留空，仅在本机记录）" in savedFields) { }
                    return@post
                }
                updateSaveBar()
                result.onSuccess { needsBinding ->
                    if (needsBinding) MoteDialogBuilder(this).setTitle(MoteI18n.text("将本机资料绑定到此节点？"))
                        .setMessage(MoteI18n.text("{0}\n\n本机已有尚未绑定的截图、笔记或来源资料。确认后会绑定到这个档案地址，并按你的同步策略发送。核对这是你自己的节点。", c.server))
                        .setNegativeButton(MoteI18n.text("继续保存在本机"), null).setPositiveButton(MoteI18n.text("确认绑定并保存")) { _, _ -> applySettings(c, true, expected = current, appliedFields = savedFields, submitted = submitted, generation = generation, saved = after) }.show()
                    else applySettings(c, bindLocal, expected = current, appliedFields = savedFields, submitted = submitted, generation = generation, saved = after)
                }.onFailure { toast(it.message ?: MoteI18n.text("无法检查设置，重试")); refreshStatus() }
            }
        }) { }
    }
    private fun freshConfig(): CollectorConfig {
        return loadedConfig
    }
    private fun applySettings(config: CollectorConfig, bindLocal: Boolean = false, expected: CollectorConfig,
        appliedFields: Set<String> = pageControlValues().keys,
        submitted: Map<String, String> = baseline + controlValues().filterKeys { it in appliedFields },
        generation: Int = draftGeneration, saved: () -> Unit) {
        if (applyingSettings) return
        pendingSubmission = submitted; applyingSettings = true; updateSaveBar()
        RuntimeSettings.apply(this, config, bindLocal, expected = expected, confirmCentralEndpoint = "${Page.CONNECTION.name}:节点 URL（可留空，仅在本机记录）" in appliedFields) { result ->
            applyingSettings = false
            if (isDestroyed) return@apply
            result.onSuccess {
                // Keep edits made after this save started, including edits on a newly opened page.
                val comparison = if (generation == draftGeneration) submitted else baseline
                val laterEdits = pageControlValues().filter { (key, value) -> comparison[key] != value }
                val current = RuntimeSettings.currentConfiguration ?: loadedConfig
                reloadSettings(current); commitSettingsSummaries(current); restoreControlValues(laterEdits)
                saved(); toast(MoteI18n.text("设置已保存")); resumeProjectionAfterSettings()
            }.onFailure {
                RuntimeSettings.currentConfiguration?.let { if (it != loadedConfig) { reloadSettings(it); commitSettingsSummaries(it) } }
                toast(it.message ?: MoteI18n.text("设置未保存，重试"))
            }
            updateSaveBar(); refreshStatus()
        }
    }
    private fun startCapture() {
        if (ConnectionGuard.changing() || RuntimeSettings.stopping) { toast(MoteI18n.text("正在连接节点，稍后再开始采集")); return }
        if (settings.enabled) { toast(MoteI18n.text("已启用，状态见上方")); return }
        val next = runCatching { draft().also { it.validate() } }.getOrElse { toast(it.message ?: MoteI18n.text("检查设置")); return }
        fun previewThenStart() {
            showCapturePreview(loadedConfig, firstStart = true)
        }
        if (next == loadedConfig) previewThenStart() else saveConfig(after = { previewThenStart() })
    }
    private fun startConfiguredCapture() {
        if (!getSystemService(NotificationManager::class.java).areNotificationsEnabled()) { notifications(); toast(MoteI18n.text("先允许通知，然后再次点击开始")); return }
        val c = loadedConfig
        if (!c.screenCollectionEnabled) {
            if (!c.observesSystem() && !c.durationCollectionEnabled) { showPage(Page.CAPTURE); toast(MoteI18n.text("至少启用一种采集来源")); return }
            if (c.observesSystem() && !MediaCollection.permissionAllowed(this)) { mediaPermission(); return }
            if (!c.observesSystem() && c.durationCollectionEnabled && !ForegroundApps.usageAllowed(this)) {
                startActivity(Intent(android.provider.Settings.ACTION_USAGE_ACCESS_SETTINGS))
                toast(MoteI18n.text("先授予应用使用情况权限，返回后再开始"))
                return
            }
            enableCapture(c, MoteI18n.text("通知、设备事件或媒体采集已启用；等待系统事件")) {
                MediaCollectionService.refresh()
                if (c.observesSystem() && !MediaCollectionService.connected) android.service.notification.NotificationListenerService.requestRebind(ComponentName(this, MediaCollectionService::class.java))
                UsageDurationCollector.schedule(applicationContext, settings, c)
            }
            return
        }
        if (c.effectiveMode() == "accessibility") {
            if (Build.VERSION.SDK_INT < 30 && c.collectionRules.mayCollectScreenshots()) { toast(MoteI18n.text("Android 10 内容截图勾选投屏模式；仅活动无需投屏")); return }
            if (!CaptureAccessibilityService.connected) { showPage(Page.PERMISSIONS); toast(MoteI18n.text("先启用无障碍截图服务，返回后再开始")); return }
            enableCapture(c, MoteI18n.text("采集已启用，等待首帧；配置页受系统安全保护")) {}
        } else {
            if (!CaptureAccessibilityService.connected && AppCollectionRules.parse(c.appCollectionRules).requiresWindowIdentity(PrivacyRules.exclusions(c.excludedPackages), ScopeMode.from(c.screenScopeMode), AppScopePolicy.parsePackages(c.screenWhitelistPackages))) {
                showPage(Page.PERMISSIONS); toast(MoteI18n.text("分级采集须可靠识别窗口。启用无障碍服务，不读控件文字。")); return
            }
            requestProjectionConsent()
        }
        refreshStatus()
    }
    private fun enableCapture(config: CollectorConfig, message: String, after: () -> Unit) {
        uiTask.start(MoteI18n.text("正在启用采集…"), MoteComponents.progress(status, read = false), {
            ConnectionGuard.startCapture(applicationContext, config.captureStamp()) {
                Operations.record(applicationContext, OperationKind.CAPTURE_STARTED); settings.status("capturing", message)
            }
        }) { result ->
            if (result.getOrDefault(false)) after() else toast(MoteI18n.text("节点或配置已变化，重新点击开始"))
            refreshStatus()
        }
    }
    private fun requestProjectionConsent() {
        val c = loadedConfig
        val standalone = !CaptureAccessibilityService.connected
        if (standalone && !ProjectionConsent.canRequestWithoutAccessibility(c)) {
            showPage(Page.PERMISSIONS); toast(MoteI18n.text("分级采集须可靠识别窗口，先启用无障碍服务")); return
        }
        val manager = getSystemService(MediaProjectionManager::class.java)
        val intent = ProjectionConsent.createIntent(manager, standalone = standalone)
        projectionRequestStamp = c.captureStamp()
        @Suppress("DEPRECATION") startActivityForResult(intent, 100)
    }
    private fun resumeProjectionAfterSettings() {
        if (RuntimeSettings.takeProjectionConsentRequest()) startConfiguredCapture()
    }
    @Deprecated("Platform consent result API retained for the minimal native Activity")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (CentralContent.handlesActivityResult(requestCode)) {
            if (initializing) pendingCentralResult = Triple(requestCode, resultCode, data)
            else { ensurePage(Page.ASK); centralContent?.activityResult(requestCode, resultCode, data) }
            return
        }
        if (requestCode == 106) {
            if (initializing || !::uiPageRules.isInitialized) { pendingPageRuleResult = resultCode to data; return }
            val target = pageRuleImportTarget; pageRuleImportTarget = null
            if (resultCode != RESULT_OK || data?.data == null || target == null) return
            val uri = data.data!!
            val previousRules = uiPageRules.text.toString()
            uiTask.start(MoteI18n.text("正在读取字段规则…"), MoteComponents.progress(saveHint), {
                val imported = contentResolver.openInputStream(uri)?.use { input ->
                    val buffer = ByteArray(1048577); var size = 0
                    while (size < buffer.size) {
                        val count = input.read(buffer, size, buffer.size - size)
                        if (count < 0) break
                        if (count == 0) continue
                        size += count
                    }
                    require(size <= 1048576) { MoteI18n.text("字段规则文件超过大小上限") }
                    buffer.copyOf(size).toString(Charsets.UTF_8)
                } ?: error(MoteI18n.text("字段规则文件不可读取"))
                AppPageSetup.merge(previousRules, imported, target.first, target.second)
            }) { result ->
                updateSaveBar()
                result.onSuccess { merged ->
                    if (uiPageRules.text.toString() != previousRules || appVersion(target.first) != target.second) {
                        toast(MoteI18n.text("应用版本或规则草稿已变化，重新导入"))
                    } else {
                        uiPageRules.setText(merged)
                        toast(MoteI18n.text("草稿已加入字段规则，返回后保存生效。应用内容授权不变。"))
                    }
                }.onFailure { toast(it.message ?: MoteI18n.text("字段规则格式无效")) }
            }
            return
        }
        if (requestCode == 105 && resultCode == RESULT_OK && data != null) {
            val quality = data.getIntExtra("quality", 75); val side = data.getIntExtra("maxSide", 1280)
            if (quality in 40..95 && side in 640..2560) {
                showPage(Page.PROCESSING); jpegQuality.setText(quality.toString()); captureMaxSide.setText(side.toString())
                toast(MoteI18n.text("参数已带回采集设置，点击保存后应用"))
            }
            return
        }
        if (requestCode in setOf(103, 104, 107)) {
            fun feedback(message:String){diagnosticExportStatus?.apply { text=message;visibility=View.VISIBLE }}
            if(resultCode!=RESULT_OK || data?.data==null){feedback(MoteI18n.text("导出已取消，记录与设置保留。"));return}
            val uri = data.data!!; val app = applicationContext; val tools = systemTools
            val exporting = diagnosticExportStatus?.let { MoteComponents.progress(it, read = false) }
            uiTask.start(MoteI18n.text("正在导出诊断包…"), { diagnosticExportStatus?.visibility = View.VISIBLE; exporting?.invoke(it) }, {
                val body = when (requestCode) {
                    104 -> tools.supportBundle(app, logExportHours)
                    107 -> SupportEvents.runtime(app).exportRange(0, System.currentTimeMillis() + 1).getString("text")
                    else -> tools.diagnostics(app).export()
                }
                app.contentResolver.openOutputStream(uri)!!.use { it.write(body.toByteArray()) }
            }) { result -> feedback(if (result.isSuccess) MoteI18n.text(if (requestCode == 107) "日志已导出。" else "诊断包已导出") else MoteI18n.text("诊断导出失败")) }
            return
        }
        if (requestCode == 100 && resultCode == RESULT_OK && data != null) {
            val stamp = projectionRequestStamp; projectionRequestStamp = null
            val startProjection = {
                startForegroundService(Intent(this, ProjectionService::class.java).putExtra("result", resultCode).putExtra("consent", data).putExtra("configurationStamp", stamp))
                Operations.record(this, OperationKind.CAPTURE_STARTED)
            }
            uiTask.start(MoteI18n.text("正在启用投屏采集…"), MoteComponents.progress(status, read = false), {
                stamp != null && if (settings.enabled) ConnectionGuard.sync {
                    val c = settings.read()
                    if (stamp == c.captureStamp() && c.screenCollectionEnabled && c.effectiveMode() == "projection" && !ProjectionService.running) {
                        startProjection(); true
                    } else false
                } == true else ConnectionGuard.startCapture(applicationContext, stamp, startProjection)
            }) { result ->
                if (!result.getOrDefault(false)) settings.status(if (settings.enabled) "capturing" else "permission_required", MoteI18n.text("节点或采集配置已变化，本次授权已丢弃；重新点击开始"))
                refreshStatus()
            }
        } else if (requestCode == 100) settings.status(if (settings.enabled) "capturing" else "permission_required", MoteI18n.text("你未授予投屏权限，未开始截图") + if (settings.enabled) MoteI18n.text("；媒体采集继续运行") else "")
    }
    /** Home, panel and tile requests share one mapping; only resume and restart ask for the preview or system consent. */
    private fun runCaptureAction(action: CaptureOverview.Action) {
        when (action) {
            CaptureOverview.Action.RESUME -> resumeCapture()
            CaptureOverview.Action.RESTART -> if (settings.enabled) requestProjectionConsent() else startCapture()
            CaptureOverview.Action.PERMISSIONS -> showPage(Page.PERMISSIONS)
            CaptureOverview.Action.STORAGE -> showPage(Page.STORAGE)
        }
    }

    private fun openConnection() {
        startActivity(Intent(this, ConnectionActivity::class.java).putExtra("firstUse", firstUse))
    }
    private fun resumeCapture() {
        if (ConnectionGuard.changing() || RuntimeSettings.stopping || applyingSettings) { toast(MoteI18n.text("正在应用设置，稍后重试")); return }
        if (settings.screenPausedAt() == null || loadedConfig.screenCollectionEnabled) { startCapture(); return }
        val base = loadedConfig
        val next = base.copy(screenCollectionEnabled = true)
        showCapturePreview(next, firstStart = true, expected = base) {
            val wasEnabled = settings.enabled
            changeRuntimeConfig(next) {
                settings.screenPaused(null)
                // Applying settings resumes accessibility capture and requests consent for a sole projection source itself.
                if (!wasEnabled) startConfiguredCapture()
                else if (next.effectiveMode() == "projection" && !ProjectionService.running) requestProjectionConsent()
            }
        }
    }
    private fun takeCaptureAction(source: Intent) {
        val action = source.getStringExtra("captureAction")?.let { name -> CaptureOverview.Action.entries.find { it.name == name } } ?: return
        source.removeExtra("captureAction")
        pagesHost.post { if (!isDestroyed) runCaptureAction(action) }
    }
    private fun stopCapture() {
        RuntimeSettings.cancelProjectionConsentRequest()
        RuntimeSettings.stop(this) { result ->
            if (isDestroyed) return@stop
            result.onSuccess {
                settings.status("paused", MoteI18n.text("你已停止采集，已有记录保留，同步按所选策略运行"))
            }.onFailure { toast(it.message ?: MoteI18n.text("停止未完成，重试")) }
            refreshStatus()
        }
        refreshStatus()
    }
    private fun refreshStatus() {
        captureRangeState?.text = MoteI18n.text(if (settings.enabled) "正在本机采集" else "采集已暂停")
        if (!::status.isInitialized) return
        // Capture controls reflect cheap live state before optional statistics/diagnostics.
        // A slow inventory must not make a successful Start look unresponsive.
        val action = if (settings.enabled) MoteI18n.text("暂停采集") else MoteI18n.text("开始采集")
        if (captureAction.text != action) {
            captureAction.text = action
            MoteUi.button(captureAction, primary = !settings.enabled)
            captureTitle.text = if (settings.enabled) MoteI18n.text("正在本机采集") else MoteI18n.text("采集已暂停")
            captureProgress.visibility = if (settings.enabled) View.VISIBLE else View.GONE
            status.text = settings.message()
        }
        if (QueueStorage.recovering) { MoteComponents.working(status, MoteI18n.text("正在连接本机存储，文件整理将在后台继续…")); return }
        if (ConnectionGuard.reconfiguring()) { MoteComponents.working(status, RuntimeSettings.progressLabel()); updateSaveBar(); MoteComponents.working(saveHint, RuntimeSettings.progressLabel()); return }
        if (isDestroyed) return
        if (statusLoading) { statusRefreshPending = true; return }
        statusLoading = true
        val summaryToken = settingsSummaries.token()
        // Queue recovery, Keystore reads and diagnostic writes may wait for a worker.
        // Keep one request in flight; a slow scan must never accumulate refresh jobs.
        statusExecutor.execute {
            val result = runCatching { readStatus() }
            handler.post {
                statusLoading = false
                if (!resumed || isDestroyed || isFinishing) return@post
                if (!settingsSummaries.isCurrent(summaryToken)) {
                    statusRefreshPending = false; refreshStatus(); return@post
                }
                if (QueueStorage.recovering || ConnectionGuard.reconfiguring()) { refreshStatus(); return@post }
                result.onSuccess { snapshot ->
                    snapshot.config?.let { if (!applyingSettings && it != loadedConfig) reloadSettings(it) }
                    if (!applyingSettings && settingsSummaries.readResult(summaryToken, snapshot.config?.settingsSummary())) renderSettingsSummaries()
                    if (::statusStrip.isInitialized) statusStrip.setDraft(snapshot.hasDraft)
                    latestPhoneSync = snapshot.phoneSync
                    if (::headerSyncPill.isInitialized) PhoneSyncUi.bindSyncPill(headerSyncPill, snapshot.phoneSync)
                    syncSidebarManageEntries()
                    renderConnectionsPhoneCard()
                    homeSyncDetailStatus.text = snapshot.syncFacts
                    homeSyncRate.text = MoteI18n.text("上传速率") + " · " + UploadMeter.label()
                    if (snapshot.captureAttention != captureAttention) {
                        captureAttention = snapshot.captureAttention
                        MoteLocalBadges.changed()
                    }
                    renderConnectionPage()
                    captureTitle.text = snapshot.title
                    if (captureAction.text != snapshot.action) {
                        captureAction.text = snapshot.action
                        MoteUi.button(captureAction, primary = !settings.enabled)
                    }
                    captureProgress.visibility = if (settings.enabled) View.VISIBLE else View.GONE
                    status.text = snapshot.status
                    totalsStatus.text = snapshot.totals; if (::technicalStatus.isInitialized) technicalStatus.text = snapshot.technical
                    centralConnectionTitle.text = snapshot.connectionTitle; centralConnectionStatus.text = snapshot.connection
                    if (::mediaStatus.isInitialized) mediaStatus.text = snapshot.media
                    updateSaveBar()
                }.onFailure {
                    if (!applyingSettings && settingsSummaries.readResult(summaryToken, null)) renderSettingsSummaries()
                    captureProgress.visibility = View.GONE; status.text = MoteI18n.text("状态暂不可读取，已有记录保留在本机；稍后自动重试")
                }
                if (statusRefreshPending) { statusRefreshPending = false; refreshStatus() }
            }
        }
    }
    private fun readStatus(): StatusSnapshot {
        val c = runCatching { settings.read() }.getOrNull()
        val local = LocalStatusProducer.get(this).state.value
        if (c != null) runCatching { Diagnostics(this).sample(c) }
        val screenLive = c?.screenCollectionEnabled == true && (if (c.effectiveMode() == "projection") ProjectionService.running else CaptureAccessibilityService.connected)
        val systemLive = c?.observesSystem() == true && MediaCollectionService.connected
        val live = screenLive || systemLive
        val missingSource = c != null && (c.screenCollectionEnabled && !screenLive || c.observesSystem() && !systemLive)
        val state = if (settings.enabled && live && missingSource) MoteI18n.text("部分采集来源未连接，检查权限") else if (settings.enabled && !live) MoteI18n.text("采集服务未连接：恢复权限") else if (settings.state() == "capturing") MoteI18n.text("正在采集") else settings.message()
        val stats = runCatching { Operations.snapshot(this).getJSONObject("counts") }.getOrNull()
        val totals = if (stats == null) MoteI18n.text("统计暂不可读取") else {
            val acknowledged = stats.optLong("PAGE_ACK") + stats.optLong("SCREEN_ACK") + stats.optLong("NOTE_ACK") +
                stats.optLong("ACTIVITY_ACK") + stats.optLong("MEDIA_ACK") + stats.optLong("SYSTEM_EVENT_ACK")
            val failed = stats.optLong("CAPTURE_FAILED") + stats.optLong("ACTIVITY_FAILED") + stats.optLong("MEDIA_FAILED")
            MoteI18n.text(
                "本周期累计：页面 {0} · 截图 {1} · 应用活动 {2} · 媒体 {3} · 笔记 {4} · 已确认 {5}",
                stats.optLong("PAGE_QUEUED"), stats.optLong("SCREEN_QUEUED"), stats.optLong("ACTIVITY_QUEUED"),
                stats.optLong("MEDIA_QUEUED"), stats.optLong("NOTE_QUEUED"), acknowledged
            ) + "\n" + MoteI18n.text("拦截 {0} · 失败 {1} · 重试结果 {2}", stats.optLong("FRAME_BLOCKED"), failed, stats.optLong("UPLOAD_RETRY"))
        }
        val queueStats = local.active
        val pending = local.pending
        val bytes = queueStats?.quotaBytes?.div(1024.0 * 1024)
        val title = when {
            settings.enabled && !live -> MoteI18n.text("等待采集权限")
            settings.enabled && missingSource -> MoteI18n.text("部分来源等待权限")
            settings.enabled && settings.state() == "paused" -> MoteI18n.text("采集暂时等待")
            settings.enabled -> MoteI18n.text("正在本机采集")
            else -> MoteI18n.text("采集已暂停")
        }
        val action = if (settings.enabled) MoteI18n.text("暂停采集") else MoteI18n.text("开始采集")
        val syncWait = c?.takeIf { it.hasSyncConnection() }?.let { SyncSchedule.waitingReason(this, it) }
        val syncMessage = when {
            c == null -> MoteI18n.text("无法读取同步配置")
            !c.hasSyncConnection() -> MoteI18n.text("仅保存在本机 · 尚未连接节点")
            syncWait != null -> syncWait
            c.syncMode == "manual" && settings.syncState() !in setOf("uploading", "error", "waiting") -> MoteI18n.text("手动同步 · 点击立即同步才会发送")
            c.syncMode in setOf("interval", "batch") && settings.syncState() !in setOf("uploading", "error") ->
                if (c.syncMode == "interval") MoteI18n.text("约每 {0} 分钟同步", c.syncIntervalMinutes) else MoteI18n.text("满 {0} 条或等待 {1} 分钟同步", c.syncBatchSize, c.syncIntervalMinutes)
            else -> settings.uploadStatus()
        }
        val nativeFacts = NativeStatus.project(org.json.JSONObject().put("pending", pending ?: org.json.JSONObject.NULL)
            .put("lastAcknowledgedAt", settings.lastAcknowledgedAt() ?: org.json.JSONObject.NULL)
            .put("syncState", when { c == null || !c.hasSyncConnection() -> "unconfigured"; local.error != null || queueStats == null || queueStats.blocked > 0 -> "blocked"; else -> settings.syncState().takeIf { it in setOf("idle", "waiting", "uploading", "error", "paused") } ?: "waiting" })
            .put("errorCode", when { local.error != null || queueStats == null -> "local_state_unavailable"; queueStats.blocked > 0 -> "retained_conflict"; else -> org.json.JSONObject.NULL }))
        val syncQueue = "${pending?.let { MoteI18n.text("待同步 {0} 条", it) } ?: MoteI18n.text("队列暂不可读取")}${bytes?.let { " · ${"%.1f".format(it)} MiB" } ?: ""}"
        val syncFacts = NativeStatus.summary(nativeFacts)
        val syncText = "$syncQueue\n$syncMessage\n$syncFacts"
        val periodTotals = if (stats == null) MoteI18n.text("累计统计暂不可读取") else MoteI18n.text("本周期累计页面 {0}    截图 {1}    活动 {2}    媒体 {3}    记录 {4}\n本周期已同步 {5} 条", stats.optLong("PAGE_QUEUED"), stats.optLong("SCREEN_QUEUED"), stats.optLong("ACTIVITY_QUEUED"), stats.optLong("MEDIA_QUEUED"), stats.optLong("NOTE_QUEUED"), stats.optLong("PAGE_ACK") + stats.optLong("SCREEN_ACK") + stats.optLong("NOTE_ACK") + stats.optLong("ACTIVITY_ACK") + stats.optLong("MEDIA_ACK") + stats.optLong("SYSTEM_EVENT_ACK"))
        val totalsText = periodTotals + if (QueueStorage.maintaining) MoteI18n.text(" · 后台整理中，可正常采集") else ""
        val technicalText = MoteI18n.text("{0}\n{1}\n{2}\n{3}\n无障碍 {4} · 使用情况 {5}\n最近采集 {6}", state, totals, syncText, settings.uploadStatus(), if (CaptureAccessibilityService.connected) MoteI18n.text("已连接") else MoteI18n.text("未连接"), if (ForegroundApps.usageAllowed(this)) MoteI18n.text("已授权") else MoteI18n.text("未授权"), settings.lastCapture() ?: MoteI18n.text("无")) + "\n" + MoteI18n.text("屏幕采集：{0}", settings.screenStatus())
        val connectionState = c?.takeIf { it.hasSyncConnection() }?.let { ConnectionClient(this).status() } ?: "unchecked"
        val connectionTitle = when {
            c == null || !c.hasSyncConnection() -> MoteI18n.text("未连接中央")
            settings.syncState() == "uploading" -> MoteI18n.text("正在同步中央")
            settings.syncState() == "error" || connectionState == "network" -> MoteI18n.text("等待网络或服务恢复")
            connectionState !in setOf("connected", "unchecked") -> MoteI18n.text("连接需要处理")
            connectionState == "unchecked" -> MoteI18n.text("已保存节点 · 待验证")
            else -> MoteI18n.text("已连接中央")
        }
        val connectionText = when {
            c == null || !c.hasSyncConnection() -> MoteI18n.text("记录只保存在本机；连接后按你的策略上传。")
            settings.syncState() == "error" -> settings.uploadStatus()
            connectionState == "network" -> MoteI18n.text("稍后重试")
            pending != null && pending > 0 -> MoteI18n.text("待同步 {0} 条 · 节点：{1}", pending, c.server)
            connectionState == "unchecked" -> MoteI18n.text("节点已保存，但尚未完成最近一次连接验证：{0}", c.server)
            connectionState != "connected" -> MoteI18n.text("连接验证未通过，检查地址与凭据")
            else -> MoteI18n.text("节点：{0} · 最近一次验证成功", c.server)
        }
        val captureState = state + if (c?.screenCollectionEnabled == true && settings.enabled) "\n" + MoteI18n.text("屏幕采集：{0}", settings.screenStatus()) else ""
        val hasDraft = runCatching { recordDraftStore().draft() }.getOrNull()?.let { StatusStripPolicy.hasDraft(it) } ?: false
        val phoneSync = PhoneSyncPresentation.project(PhoneSyncPresentation.readFacts(this, local))
        return StatusSnapshot(title, action, captureState, syncText, totalsText, technicalText, connectionTitle, connectionText, MediaCollection.statusLabel(this), c, syncQueue, syncMessage, syncFacts, CaptureOverview.attention(settings.enabled, settings.state(), live, missingSource, false), hasDraft, phoneSync)
    }
    private fun mediaPermission() {
        MoteDialogBuilder(this).setTitle(MoteI18n.text("媒体播放状态授权"))
            .setMessage(MoteI18n.text("Android 通过通知使用权开放通知与媒体会话。开启通知采集后，Mote 会保存应用公开的标题、正文、持续状态以及发布和更新事件，并按同步策略上传。设备事件单独记录亮屏、熄屏和锁定状态。各来源需单独开启并点击开始；应用的“不记录”和“仅活动”规则仍适用。系统可能隐藏敏感通知；Mote 不回复通知、不控制播放。"))
            .setNegativeButton(MoteI18n.text("取消"), null).setPositiveButton(MoteI18n.text("打开系统设置")) { _, _ ->
                safeOpen(Intent(SystemSettings.ACTION_NOTIFICATION_LISTENER_SETTINGS))
            }.show()
    }
    private fun notifications() {
        if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED)
            requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), 101)
        else safeOpen(Intent(SystemSettings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(SystemSettings.EXTRA_APP_PACKAGE, packageName))
    }
    @Deprecated("Platform permission callback")
    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode == 101) updatePermissionStatuses()
        else if (requestCode == 102) {
            updatePermissionStatuses()
            if (MediaAlbumPermissions.hasAnyAccess(this) && !statusExecutor.isShutdown) {
                statusExecutor.execute {
                    runCatching {
                        MediaAlbumSources.requestFullReconciliation(applicationContext)
                        if (localSources().sources().any { it.enabled && it.kind == MediaAlbumSources.KIND }) {
                            dev.mote.collector.plugins.SourceProviderPlugin.owner(applicationContext).schedule()
                        }
                    }
                }
            }
        }
    }
    private fun detailsIntent() = Intent(SystemSettings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:$packageName"))
    private fun autostart() {
        val targets = OemKeepAliveGuide.autostartTargets(OemKeepAliveGuide.detect())
        for (target in targets) {
            if (runCatching { startActivity(target.intent()) }.isSuccess) return
        }
        try { startActivity(detailsIntent()); toast(MoteI18n.text("在应用详情或系统搜索中查找")) }
        catch (_: Exception) { toast(MoteI18n.text("手动打开系统设置")) }
    }
    private fun safeOpen(intent: Intent) {
        try { startActivity(intent) }
        catch (_: Exception) { try { startActivity(detailsIntent()); toast(MoteI18n.text("在应用详情或系统搜索中查找")) } catch (_: Exception) { toast(MoteI18n.text("手动打开系统设置")) } }
    }
    override fun onResume() {
        super.onResume()
        resumed = true
        settingsSummaries.beginRead(); renderSettingsSummaries()
        if (!::settings.isInitialized) return
        resumeUi()
    }
    private fun resumeUi() {
        renderTabs()
        if (currentPage == Page.LIBRARY) libraryView?.resume()
        if (currentPage == Page.SERVICES) resumeServices?.invoke()
        if (currentPage == Page.ASK) centralContent?.resume()
        if (currentPage == Page.ACTIVITY) activityContent?.resume()
        tabCentrals[currentPage]?.resume()
        notePoll?.let { handler.removeCallbacks(it); handler.post(it) }
        updateCalibrationPolling()
        loadSourceRows()
        updatePermissionStatuses()
        refreshBadges(force = true)
        RuntimeSettings.observeProjectionConsent { if (::name.isInitialized) resumeProjectionAfterSettings() }
        RuntimeSettings.observeConfiguration {
            if (!applyingSettings && !isDestroyed) {
                settingsSummaries.beginRead(); renderSettingsSummaries(); refreshStatus(); refreshBadges(force = true)
            }
        }
        localStateJob = observeLocalState { snapshot ->
            refreshStatus()
            if (::loadedConfig.isInitialized && snapshot.active != null) {
                if (snapshot.active.records > 0 || (snapshot.sourcePending ?: 0) > 0) homeHasRecords = true
                val nextFirstUse = MoteNavigation.isFirstUse(loadedConfig.hasSyncConnection(), settings.enabled, settings.lastCapture(), homeHasRecords)
                if (nextFirstUse != firstUse) {
                    firstUse = nextFirstUse
                } else if (::todaySummary.isInitialized) { if (snapshot.imagesReading) MoteComponents.reading(todaySummary, snapshot.imageLabel()) else todaySummary.text = snapshot.imageLabel() }
            }
            loadSourceRows()
            if (currentPage == Page.LIBRARY) libraryView?.updateSourceStatus()
            if (snapshot.revision.records != libraryRecordsRevision) {
                libraryRecordsRevision = snapshot.revision.records
                if (currentPage == Page.LIBRARY) libraryView?.recordsChanged(snapshot.revision.records, snapshot.active?.records?.takeIf { snapshot.error == null })
            }
        }
        handler.post(refresh)
    }
    override fun onPause() {
        resumed = false
        badgeEvents.close()
        badgeGate.wake()
        handler.removeCallbacks(badgeDeadline)
        centralContent?.pause()
        activityContent?.pause()
        tabCentrals.values.forEach {
            it.pause()
            // A background gap can miss follow-up-only writes (no cards badge).
            it.assistantUpdates?.invoke(ProjectionUpdate(false))
        }
        libraryView?.pause()
        (pages[currentPage] as? MotePullToRefreshLayout)?.reset()
        localStateJob?.cancel(); localStateJob = null
        RuntimeSettings.observeProjectionConsent(null); RuntimeSettings.observeConfiguration(null)
        handler.removeCallbacks(refresh); notePoll?.let(handler::removeCallbacks)
        handler.removeCallbacks(calibrationRefresh)
        super.onPause()
    }
    override fun onStop() { super.onStop() }
    override fun onDestroy() { localBadgeObserver?.invoke(); localBadgeObserver = null; localLibraryBadge?.invoke(); localLibraryBadge = null; homeTask.close(); servicesSection?.close(); libraryView?.close(); centralContent?.close(); activityContent?.close(); tabCentrals.values.forEach { it.close() }; statusExecutor.shutdownNow(); handler.removeCallbacksAndMessages(null); super.onDestroy() }
    private fun dp(value: Int) = moteDp(value)

    private fun help(title: String, message: String) {
        text(title, NativeFontRole.ACTION, NativeColorRole.ACCENT).apply {
            moteGlyph(MoteGlyph.CHEV, NativeColorRole.ACCENT)
            minHeight = dp(MoteTheme.controlHeight); gravity = Gravity.CENTER_VERTICAL; isFocusable = true
            setOnClickListener { MoteDialogBuilder(this@MainActivity).setTitle(title).setMessage(message).setPositiveButton(MoteI18n.text("知道了"), null).show() }
        }
    }
    private fun pageScroll(view: View?) = when (view) {
        is ScrollView -> view
        is MotePullToRefreshLayout -> view.scrollView
        else -> null
    }

    private fun page(page: Page, subtitle: String?) {
        buildingPage = page
        content = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setPadding(dp(MoteTheme.spacePage), dp(if (page == Page.OVERVIEW) 4 else MoteTheme.spacePage), dp(MoteTheme.spacePage), dp(28)) }
        val scroll = AdaptiveScrollView(this, maxContentWidthDp = AdaptiveWindowState.DEFAULT_READABLE_MAX_WIDTH_DP, avoidVerticalHinge = false).apply {
            isFillViewport = true
            clipToPadding = false
            addView(content)
        }
        val view = when (page) {
            Page.LIBRARY -> MotePullToRefreshLayout(this, scroll).apply {
                setOnRefreshListener {
                    refreshBadges(force = true)
                    libraryView?.manualRefresh { setRefreshing(false) } ?: setRefreshing(false)
                }
            }
            Page.SERVICES -> MotePullToRefreshLayout(this, scroll)
            else -> scroll
        }
        view.visibility = View.GONE
        view.importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
        pages[page] = view
        pagesHost.addView(view, FrameLayout.LayoutParams(-1, -1))
        subtitle?.let { text(it, NativeFontRole.SUPPORT, NativeColorRole.MUTED).apply {
            isSingleLine = false; maxLines = Int.MAX_VALUE; ellipsize = null
            if (page == Page.OVERVIEW) (layoutParams as LinearLayout.LayoutParams).bottomMargin = dp(MoteTheme.spaceInline)
        } }
    }

    private fun ensurePage(page: Page) {
        if (pages.containsKey(page)) return
        val wasInitializing = initializing
        initializing = true
        try {
            when (page) {
                Page.OVERVIEW -> ensurePage(Page.ASK)
                Page.MANAGE -> buildManagement()
                Page.LIBRARY -> buildLibrary()
                Page.ASK -> {
                    val central = CentralContent(this, centralState, initialPage = "ask", openLocalPage = {
                        val next = Page.valueOf(it)
                        showPage(next, connectionEntryOrigin = if (next == Page.CONNECTION) ConnectionOrigin.LOCAL_ASK else null)
                    })
                    centralContent = central
                    central.onManualRefresh = { refreshBadges(force = true) }
                    installManageAction(central)
                    central.root.visibility = View.GONE
                    central.root.importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
                    pages[Page.ASK] = central.root
                    pagesHost.addView(central.root, FrameLayout.LayoutParams(-1, -1))
                }
                Page.FEED -> ensureTabPage(Page.FEED, AssistantPlugin.FEED_ROUTE)
                Page.IDEAS -> ensureTabPage(Page.IDEAS, AssistantPlugin.IDEAS_ROUTE)
                Page.GOALS -> ensureTabPage(Page.GOALS, AssistantPlugin.GOALS_ROUTE)
                Page.MEMORY -> ensureCentralTab(Page.MEMORY, "memories")
                Page.SERVICES -> buildConnectionServices()
                Page.ACTIVITY -> {
                    val central = CentralContent(this, activityState, initialPage = "activity", openLocalPage = { next -> showPage(Page.valueOf(next), connectionEntryOrigin = if (next == "CONNECTION") ConnectionOrigin.LOCAL_ACTIVITY else null) })
                    activityContent = central
                    central.onManualRefresh = { refreshBadges(force = true) }
                    central.root.visibility = View.GONE
                    central.root.importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
                    pages[Page.ACTIVITY] = central.root
                    pagesHost.addView(central.root, FrameLayout.LayoutParams(-1, -1))
                }
                Page.NOTES -> buildNotes()
                Page.SOURCES -> buildSources()
                Page.SETTINGS -> buildSettings()
                Page.APPEARANCE -> buildAppearance()
                Page.NOTIFICATIONS -> buildNotifications()
                Page.PERMISSIONS -> buildPermissions()
                Page.ABOUT -> buildAbout()
                else -> buildSettingsPage(page, loadedConfig)
            }
            pages[page]?.let(MoteUi::styleSelects)
            baseline = baseline + controlValues(controls.filter { controlPages[it] == page })
        } finally { initializing = wasInitializing }
    }

    private fun ensureTabPage(page: Page, initial: String) {
        if (centralPageKnown(initial)) ensureCentralTab(page, initial) else buildTabPlaceholder(page)
    }

    /** Feed, ideas, goals and the manage destinations mount their owner's view in place. */
    private fun ensureCentralTab(page: Page, initial: String) {
        if (tabCentrals.containsKey(page)) return
        val central = CentralContent(this, tabCentralStates[page], initialPage = initial, openLocalPage = { next ->
            if (next == "OVERVIEW") popPageOrFinish(handleEmbeddedBack = false)
            else runCatching { Page.valueOf(next) }.getOrNull()?.let { target ->
                showPage(target, connectionEntryOrigin = if (target == Page.CONNECTION) ConnectionOrigin.LOCAL_ASK else null)
            }
        })
        if (page == Page.IDEAS) central.ideasCountChanged = { count ->
            if (resumed && currentPage == Page.IDEAS) {
                navBadges = navBadges.copy(ideas = count)
                renderBadges()
                refreshBadges(force = true)
            }
        }
        tabCentrals[page] = central
        central.onManualRefresh = { refreshBadges(force = true) }
        if (page == Page.MEMORY) central.rootBack = { popPageOrFinish(handleEmbeddedBack = false); true }
        installManageAction(central)
        central.root.visibility = View.GONE
        central.root.importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
        pages[page] = central.root
        pagesHost.addView(central.root, FrameLayout.LayoutParams(-1, -1))
    }

    private fun centralPageKnown(page: String): Boolean =
        CentralScreens.pages.any { it.first == page } || page in AssistantPlugin.PAGE_ROUTES

    /** Later cards mount the real ideas/goals routes; until then the tab reads as empty, never as a broken page. */
    private fun buildTabPlaceholder(page: Page) {
        placeholderTabs += page
        page(page, null)
        content.setPadding(dp(MoteTheme.spacePage), dp(MoteTheme.spacePage), dp(MoteTheme.spacePage), dp(28))
        content.addView(TextView(this).apply {
            text = MoteI18n.text("暂无记录"); MoteUi.type(this, NativeFontRole.BODY); MoteUi.textColor(this, NativeColorRole.MUTED)
        })
    }

    private fun showPage(page: Page, discardConfirmed: Boolean = false, connectionEntryOrigin: ConnectionOrigin? = null,
                         change: PageChange = PageChange.PUSH, entry: PageEntry? = null) {
        if (page == Page.OVERVIEW) { showPage(Page.ASK, discardConfirmed, connectionEntryOrigin, change, entry); return }
        if (page == Page.DEVELOPER && !RuntimeProfile.current.developerTools) {
            showPage(Page.SETTINGS, discardConfirmed, connectionEntryOrigin, change, entry)
            return
        }
        if (!initializing && (page != currentPage || change == PageChange.ENTRY) && !discardConfirmed &&
            confirmPageDeparture { showPage(page, true, connectionEntryOrigin, change, entry) }) return
        ensurePage(page)
        renderTabs()
        if (page == Page.PERMISSIONS) updatePermissionStatuses()
        val pageChanged = currentPage != page || change == PageChange.ENTRY
        if (pageChanged) {
            if (pageControlValues().isNotEmpty()) discardPageDraft()
            else pageScroll(pages[currentPage])?.let { scrollPositions[currentPage] = it.scrollY }
            (pages[currentPage] as? MotePullToRefreshLayout)?.reset()
            connectionOrigin = if (page == Page.CONNECTION) connectionEntryOrigin else null
            if (currentPage == Page.ASK) centralContent?.pause()
            if (currentPage == Page.ACTIVITY) activityContent?.pause()
            if (currentPage == Page.LIBRARY) libraryView?.pause()
            tabCentrals[currentPage]?.pause()
            currentFocus?.clearFocus()
            getSystemService(android.view.inputmethod.InputMethodManager::class.java).hideSoftInputFromWindow(pagesHost.windowToken, 0)
        }
        val enteringLibrary = page == Page.LIBRARY && pageChanged
        val enteringAsk = page == Page.ASK && pageChanged
        val enteringActivity = page == Page.ACTIVITY && pageChanged
        val enteringTabCentral = page in tabCentrals && pageChanged
        pageNavigation.change(page, change, entry)
        if (change == PageChange.ENTRY) connectionOrigin = if (page == Page.CONNECTION) connectionEntryOrigin else null
        MoteNavigation.tabId(page.name)?.let { selectedTabId = it }
        syncTabBarSelectionForPage(page)
        if (::statusStrip.isInitialized) statusStrip.setTab(if (page in dailyTabPages) MoteNavigation.tabId(page.name) else null)
        val designHeader = page in setOf(Page.MANAGE, Page.SETTINGS, Page.CONNECTION, Page.SERVICES, Page.LIBRARY, Page.NOTIFICATIONS)
        val centralOwned = page == Page.ASK || page == Page.ACTIVITY || (page in centralTabPages && page !in placeholderTabs)
        homeHeader.visibility = if (centralOwned) View.GONE else View.VISIBLE
        headerTitle.text = page.title
        headerTitle.visibility = if (designHeader) View.GONE else View.VISIBLE
        NativePresentationStyles.bind(headerTitle, "local-heading") { (it as TextView).textSize = MoteTheme.fontAppbar.toFloat() }
        headerTitle.setPadding(0, dp(MoteTheme.spaceInline), dp(MoteTheme.spaceInline), dp(MoteTheme.spaceInline))
        homeHeader.setPadding(dp(if (page == Page.LIBRARY) 8 else if (designHeader) 6 else MoteTheme.spacePage), 0, dp(if (page == Page.LIBRARY) 8 else if (designHeader) 6 else MoteTheme.spacePage), 0)
        homeHeader.minimumHeight = dp(48)
        headerBackAction.tag = "local-back:${page.name}"
        headerBackAction.visibility = if (pageNavigation.canGoBack) View.VISIBLE else View.GONE
        headerBackAction.contentDescription = pageNavigation.previous?.let { MoteI18n.text("返回{0}", it.title) }
            ?: MoteI18n.text("返回上一页")
        headerDivider.visibility = if (homeHeader.visibility == View.VISIBLE && !designHeader) View.VISIBLE else View.GONE
        headerSyncPill.visibility = if (page == Page.LIBRARY) View.VISIBLE else View.GONE
        if (page == Page.LIBRARY) {
            PhoneSyncUi.bindSyncPill(headerSyncPill, latestPhoneSync ?: quickPhoneSync())
        }
        headerSearchAction.visibility = if (page == Page.LIBRARY) View.VISIBLE else View.GONE
        NativePresentationStyles.bind(headerSearchAction, "glyph-tint") {
            (it as ImageView).imageTintList = android.content.res.ColorStateList.valueOf(NativeColorRole.INK.color())
        }
        if (page == Page.LIBRARY) {
            headerSearchAction.setImageResource(MoteGlyph.SLIDERS.drawable)
            headerSearchAction.contentDescription = MoteI18n.text("筛选")
            headerSearchAction.tag = "library-filter"
            headerSearchAction.setOnClickListener { libraryView?.showFilters() }
        } else {
            headerSearchAction.setImageResource(MoteGlyph.SEARCH.drawable)
            headerSearchAction.contentDescription = MoteI18n.text("搜索资料"); headerSearchAction.tag = "home-search-action"
            headerSearchAction.setOnClickListener { openCentral(MoteNavigation.SEARCH) }
        }
        applyAdaptiveHeader()
        pages.forEach { (key, view) ->
            view.visibility = if (key == page) View.VISIBLE else View.GONE
            view.importantForAccessibility = if (key == page) View.IMPORTANT_FOR_ACCESSIBILITY_AUTO else View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
        }
        if (pageChanged) pageScroll(pages[page])?.let { scroll ->
            scroll.post { if (currentPage == page) scroll.scrollTo(0, scrollPositions[page] ?: 0) }
        }
        updateCalibrationPolling()
        if (enteringAsk && resumed) centralContent?.resume()
        if (enteringActivity && resumed) activityContent?.resume()
        if (enteringTabCentral && resumed) tabCentrals[page]?.resume()
        updateSaveBar()
        if (enteringLibrary && resumed) libraryView?.resume()
        if (page == Page.SERVICES && resumed) resumeServices?.invoke()
        if (page in setOf(Page.MANAGE, Page.SOURCES)) loadSourceRows()
        refreshBadges()
    }

    override fun onNewIntent(next: Intent) {
        super.onNewIntent(next)
        val entry = next.getStringExtra("page")?.let(::requestedPage)?.let { page -> navigationEntry(next).copy(page = page) }
        fun acceptEntry(discardConfirmed: Boolean = false) {
            if (entry != null && !initializing && !discardConfirmed && confirmPageDeparture { acceptEntry(true) }) return
            intent = next
            if (::pagesHost.isInitialized && !initializing) {
                if (entry != null) showPage(entry.page, true,
                    connectionEntryOrigin = if (entry.returnToCentral) ConnectionOrigin.CENTRAL_CALLER else null,
                    change = PageChange.ENTRY, entry = entry)
                centralContent?.captureAskConversationIntent()
                if (next.getStringExtra("page") == "OBSERVATIONS" && currentPage == Page.PRIVACY) pagesHost.post { showObservations() }
                takeCaptureAction(next)
            } else {
                if (entry != null) {
                    pageNavigation.change(entry.page, PageChange.ENTRY, entry)
                    connectionOrigin = if (entry.returnToCentral) ConnectionOrigin.CENTRAL_CALLER else null
                }
                if (::pagesHost.isInitialized) {
                    centralContent?.captureAskConversationIntent()
                    takeCaptureAction(next)
                }
            }
        }
        acceptEntry()
    }

    // API 33+ and the API 29–32 fallback share the header/editor/permission back path.
    @android.annotation.SuppressLint("GestureBackNavigation")
    @Deprecated("Native Activity back navigation")
    override fun onBackPressed() = popPageOrFinish()

    private fun popPageOrFinish(discardConfirmed: Boolean = false, handleEmbeddedBack: Boolean = true) {
        if (initializing) { finish(); return }
        if (!discardConfirmed && handleEmbeddedBack) {
            if (currentPage == Page.PRIVACY && ::appCaptureEditor.isInitialized && appCaptureEditor.backToList()) return
            if (currentPage == Page.ASK && centralContent?.back() == true) return
            if (currentPage == Page.ACTIVITY && activityContent?.back() == true) return
            if (tabCentrals[currentPage]?.back() == true) return
        }
        if (!discardConfirmed && confirmPageDeparture { popPageOrFinish(true, false) }) return
        val previous = pageNavigation.previous
        if (previous != null) showPage(previous, true, change = PageChange.POP)
        else {
            if (pageControlValues().isNotEmpty()) discardPageDraft()
            connectionOrigin = null
            // Both Sources and CENTRAL_CALLER remain underneath this external root.
            finish()
        }
    }

    private fun confirmPageDeparture(onDiscard: () -> Unit): Boolean {
        if (!pageControlValues().any { (key, value) -> baseline[key] != value && (!applyingSettings || pendingSubmission?.get(key) != value) }) return false
        MoteDialogBuilder(this).setTitle(MoteI18n.text("有未保存的更改"))
            .setMessage(MoteI18n.text("离开并丢弃修改？"))
            .setNegativeButton(MoteI18n.text("继续编辑"), null)
            .setPositiveButton(MoteI18n.text("丢弃修改")) { _, _ -> onDiscard() }.show()
        return true
    }

    override fun onSaveInstanceState(outState: Bundle) {
        pageScroll(pages[currentPage])?.let { scrollPositions[currentPage] = it.scrollY }
        val savedScrolls = Bundle()
        scrollPositions.forEach { (p, y) -> savedScrolls.putInt(p.name, y) }
        outState.putBundle("scrollPositions", savedScrolls)
        outState.putBundle("library", libraryView?.saveState() ?: libraryState);outState.putInt("logExportHours",logExportHours)
        val navigation = pageNavigation.snapshot()
        outState.putString("page", navigation.current)
        outState.putStringArrayList("navigationPrevious", ArrayList(navigation.previous))
        outState.putString("navigationExternalEntry", navigation.externalEntry)
        outState.putBoolean(EXTRA_RETURN_TO_CALLER, navigation.returnToCaller)
        outState.putBoolean("returnToCentral", navigation.returnToCentral)
        outState.putString("selectedTabId", selectedTabId)
        if (currentPage == Page.CONNECTION) connectionOrigin?.let { outState.putString("connectionOrigin", it.name) }
        pageRuleImportTarget?.let { (id, version) -> outState.putString("pageRuleImportApp", id); outState.putString("pageRuleImportVersion", version) }
        outState.putBundle("centralContent", Bundle().also { state ->
            centralContent?.saveState(state) ?: centralState?.let(state::putAll)
        })
        outState.putBundle("activityContent", Bundle().also { state ->
            activityContent?.saveState(state) ?: activityState?.let(state::putAll)
        })
        tabCentrals.forEach { (page, central) -> outState.putBundle("central:${page.name}", Bundle().also(central::saveState)) }
        super.onSaveInstanceState(outState)
    }

    // Keep unsaved sensitive settings in memory across rotation; never serialize credentials to a Bundle.
    @Deprecated("Native Activity in-memory configuration retention")
    override fun onRetainNonConfigurationInstance(): Any? = if (::loadedConfig.isInitialized) RetainedDraft(pageControlValues(), loadedConfig, if (::appCaptureEditor.isInitialized) appCaptureEditor.state() else null) else null

    private fun updateSaveBar() {
        if (!::saveBar.isInitialized || initializing) return
        val current = pageControlValues()
        val dirty = current.any { (key, value) -> baseline[key] != value }
        saveBar.visibility = if (currentPage!=Page.PROCESSING && current.isNotEmpty() && (dirty || applyingSettings)) View.VISIBLE else View.GONE
        processingSave?.isEnabled=!applyingSettings&&!ConnectionGuard.reconfiguring()
        (saveBar.getChildAt(1) as Button).isEnabled = !applyingSettings && !ConnectionGuard.reconfiguring()
        if (applyingSettings) MoteComponents.working(saveHint, MoteI18n.text("正在保存…")) else saveHint.text = MoteI18n.text("有未保存的更改")
    }

    private fun pageControlValues() = controlValues(controls.filter { controlPages[it] == currentPage })

    private fun restoreControlValues(values: Map<String, String>) {
        val wasApplying = applyingConnectionFields
        applyingConnectionFields = true
        try { controls.forEach { view -> values[stableControlKeys.getValue(view)]?.let { value -> when (view) {
            is EditText -> { if (view.text.toString() != value) view.setText(value); view.error = null }
            is CheckBox -> view.isChecked = value.toBoolean()
            is Spinner -> view.setSelection(value.toInt())
        } } } } finally { applyingConnectionFields = wasApplying }
        updateSaveBar(); renderAppRules()
    }

    private fun discardPageDraft() {
        if (initializing) return
        val discarded = controls.filter { controlPages[it] == currentPage }
        if (discarded.isEmpty()) return
        draftGeneration++
        val config = loadedConfig
        run {
            initializing = true; applyingConnectionFields = true
            try {
                pages.remove(currentPage)?.let(pagesHost::removeView)
                discarded.forEach { controls.remove(it); controlPages.remove(it); stableControlKeys.remove(it); if (it is EditText) fieldLabels.remove(it) }
                buildSettingsPage(currentPage, config)
                baseline = baseline + pageControlValues()
            } finally { initializing = false; applyingConnectionFields = false }
            showPage(currentPage, change = PageChange.REFRESH)
        }
        scrollPositions.remove(currentPage); pageScroll(pages[currentPage])?.scrollTo(0, 0)
    }

    private fun buildSettingsPage(page: Page, config: CollectorConfig) = when (page) {
        Page.CONNECTION -> buildConnection(config); Page.CAPTURE -> buildCapture(config); Page.PRIVACY -> buildPrivacy(config)
        Page.PROCESSING -> buildProcessing(config); Page.STORAGE -> buildStorage(config)
        Page.DEVELOPER -> buildDeveloper(config); Page.DIAGNOSTICS -> buildDiagnostics(config)
        else -> Unit
    }

    /** Rebuild every settings form from the committed snapshot after pairing or another activity saves. */
    private fun reloadSettings(config: CollectorConfig) {
        initializing = true; applyingConnectionFields = true
        try {
            val editablePages = controlPages.values.toSet()
            editablePages.forEach { page -> pages.remove(page)?.let(pagesHost::removeView) }
            controls.forEach { if (it is EditText) fieldLabels.remove(it) }
            controls.clear(); controlPages.clear(); stableControlKeys.clear()
            loadedConfig = config
            editablePages.forEach { buildSettingsPage(it, config) }
            baseline = controlValues()
        } finally { applyingConnectionFields = false; initializing = false }
        // The overview is already cached; revisiting it would reset its scroll and focus.
        if (currentPage != Page.SETTINGS) showPage(currentPage, change = PageChange.REFRESH)
    }

    private fun controlValues(views: List<View> = controls) = views.associate { view ->
        stableControlKeys.getValue(view) to when (view) {
            is EditText -> view.text.toString()
            is CheckBox -> view.isChecked.toString()
            is Spinner -> view.selectedItemPosition.toString()
            else -> ""
        }
    }

    private fun track(view: View, key: String, stableKey: String = key) {
        view.tag = key; controls.add(view); controlPages[view] = buildingPage; stableControlKeys[view] = "${buildingPage.name}:$stableKey"
        when (view) {
            is EditText -> view.addTextChangedListener(object : TextWatcher {
                override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) = Unit
                override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) = Unit
                override fun afterTextChanged(s: Editable?) { updateSaveBar() }
            })
            is CheckBox -> view.setOnCheckedChangeListener { _, _ -> updateSaveBar() }
            is Spinner -> view.onItemSelectedListener = object : AdapterView.OnItemSelectedListener {
                override fun onItemSelected(parent: AdapterView<*>?, selected: View?, position: Int, id: Long) { updateSaveBar() }
                override fun onNothingSelected(parent: AdapterView<*>?) = Unit
            }
        }
    }

    private fun text(
        value: String,
        size: NativeFontRole,
        color: NativeColorRole = NativeColorRole.INK,
        parent: LinearLayout = content,
    ): TextView = TextView(this).apply {
        text = value
        MoteUi.type(this, size)
        MoteUi.textColor(this, color)
        layoutParams = LinearLayout.LayoutParams(-1, -2).apply { bottomMargin = dp(12) }
    }.also(parent::addView)
    private fun section(value: String) {
        text(value, NativeFontRole.SECTION).apply {
            typeface = android.graphics.Typeface.create("sans-serif-medium", android.graphics.Typeface.NORMAL)
            (layoutParams as LinearLayout.LayoutParams).apply { topMargin = dp(MoteTheme.spaceItem); bottomMargin = dp(4) }
        }
    }
    private fun lightTextAction(label: String, parent: LinearLayout=content, action: () -> Unit): TextView = textAction().apply {
        text=label; contentDescription=label; isFocusable=true; minimumHeight=dp(44); gravity=Gravity.START or Gravity.CENTER_VERTICAL
        MoteUi.type(this,NativeFontRole.SUPPORT); MoteUi.textColor(this,NativeColorRole.MUTED); background=MoteUi.clickable(this@MainActivity,android.graphics.Color.TRANSPARENT,0,false)
        setOnClickListener { action() }
    }.also { parent.addView(it,LinearLayout.LayoutParams(if(parent.orientation==LinearLayout.HORIZONTAL) -2 else -1,-2)) }
    private fun settingsRow(label: String, description: String, icon: String? = null, action: () -> Unit): LinearLayout {
        content.addView(View(this).apply { MoteUi.backgroundColor(this,NativeColorRole.DIVIDER) },LinearLayout.LayoutParams(-1,dp(1)))
        val row = LinearLayout(this).apply {
            gravity = Gravity.CENTER_VERTICAL; minimumHeight = dp(76); setPadding(0,dp(16),0,dp(16))
            tag = "menu:$label"; contentDescription = "$label，$description"; isFocusable = true
            background = MoteUi.clickable(this@MainActivity,NativeColorRole.BACKGROUND,0,false); setOnClickListener { action() }
        }
        if (icon != null) row.addView(TextView(this).apply {
            text = icon; gravity = Gravity.CENTER; MoteUi.type(this,NativeFontRole.SUPPORT); MoteUi.textColor(this,NativeColorRole.MUTED)
            background = MoteUi.shape(this@MainActivity,NativeColorRole.SURFACE,4,true); importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
        },LinearLayout.LayoutParams(dp(28),dp(32)).apply { marginEnd = dp(12) })
        row.addView(LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            addView(TextView(this@MainActivity).apply { text = label; MoteUi.type(this,NativeFontRole.ACTION,medium = true); MoteUi.textColor(this,NativeColorRole.INK) })
            addView(TextView(this@MainActivity).apply { text = description; MoteUi.type(this,NativeFontRole.META); MoteUi.textColor(this,NativeColorRole.MUTED); setPadding(0,dp(6),0,0); tag = "row-detail" })
        },LinearLayout.LayoutParams(0,-2,1f))
        row.addView(MoteComponents.icon(this, MoteGlyph.CHEV, NativeColorRole.MUTED, 20), LinearLayout.LayoutParams(dp(20), dp(20)))
        content.addView(row); return row
    }

    private fun lightControl(label: String, actionLabel: String, action: () -> Unit): Pair<TextView, Button> {
        content.addView(View(this).apply { MoteUi.backgroundColor(this, NativeColorRole.DIVIDER) }, LinearLayout.LayoutParams(-1, dp(1)))
        val row = LinearLayout(this).apply { gravity = Gravity.CENTER_VERTICAL; setPadding(0, dp(10), 0, dp(10)) }
        val labels = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        labels.addView(TextView(this).apply { text = label; MoteUi.type(this, NativeFontRole.SUPPORT); MoteUi.textColor(this, NativeColorRole.INK) })
        val state = TextView(this).apply { MoteUi.type(this, NativeFontRole.META); MoteUi.textColor(this, NativeColorRole.MUTED); setPadding(0, dp(5), 0, 0) }
        labels.addView(state)
        row.addView(labels, LinearLayout.LayoutParams(0, -2, 1f))
        val control = MoteUi.action(Button(this), MoteUi.ButtonRole.TEXT).apply { text = actionLabel; MoteUi.textColor(this, NativeColorRole.ACCENT); setOnClickListener { action() } }
        row.addView(control)
        content.addView(row)
        return state to control
    }

    private fun menuGroup(body: () -> Unit) {
        val group = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL; background = MoteUi.shape(this@MainActivity)
            setPadding(dp(MoteTheme.borderWidth), dp(MoteTheme.borderWidth), dp(MoteTheme.borderWidth), dp(MoteTheme.borderWidth))
        }
        content.addView(group, LinearLayout.LayoutParams(-1, -2).apply { bottomMargin = dp(MoteTheme.spaceItem) })
        val previous = activeMenuGroup; activeMenuGroup = group
        try { body() } finally { activeMenuGroup = previous }
    }
    private fun card(role: NativeColorRole = NativeColorRole.SURFACE, body: () -> Unit) {
        val parent = content
        val card = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL; setPadding(dp(16), dp(16), dp(16), dp(8)); background = MoteUi.shape(this@MainActivity, role)
        }
        parent.addView(card, LinearLayout.LayoutParams(-1, -2).apply { topMargin = dp(8); bottomMargin = dp(14) })
        content = card
        try { body() } finally { content = parent }
    }
    private fun menu(label: String, description: String, icon: String, action: () -> Unit) {
        val row = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL; minimumHeight = dp(MoteTheme.controlHeight)
            setPadding(dp(MoteTheme.spacePanel), dp(MoteTheme.spaceInline), dp(MoteTheme.spacePanel), dp(MoteTheme.spaceInline))
            background = if (activeMenuGroup == null) MoteUi.clickable(this@MainActivity) else MoteUi.clickable(this@MainActivity, Color.TRANSPARENT, 0, false)
            tag = "menu:$label"; isFocusable = true; contentDescription = "$label，$description"; setOnClickListener { action() }
        }
        row.addView(ImageView(this).apply {
            setImageDrawable(MoteNavigationIcon(this@MainActivity, icon, false)); importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
        }, LinearLayout.LayoutParams(dp(24), dp(24)).apply { marginEnd = dp(MoteTheme.spaceInline) })
        val labels = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS }
        labels.addView(TextView(this).apply { text = label; MoteUi.type(this, NativeFontRole.ROW, medium = true); MoteUi.textColor(this, NativeColorRole.INK) })
        if (description.isNotBlank()) labels.addView(TextView(this).apply { text = description; MoteUi.type(this, NativeFontRole.SUPPORT); MoteUi.textColor(this, NativeColorRole.MUTED); setPadding(0, dp(4), 0, 0) })
        row.addView(labels, LinearLayout.LayoutParams(0, -2, 1f))
        row.addView(MoteComponents.icon(this, MoteGlyph.CHEV, NativeColorRole.MUTED, 20), LinearLayout.LayoutParams(dp(20), dp(20)))
        val group = activeMenuGroup
        if (group != null && group.childCount > 0) group.addView(View(this).apply { MoteUi.backgroundColor(this, NativeColorRole.DIVIDER) }, LinearLayout.LayoutParams(-1, dp(MoteTheme.borderWidth)).apply { marginStart = dp(48); marginEnd = dp(MoteTheme.spacePanel) })
        (group ?: content).addView(row, LinearLayout.LayoutParams(-1, -2).apply { if (group == null) bottomMargin = dp(MoteTheme.spaceItem) })
    }
    private fun currentAppRules() = AppCollectionRules.fromLines(
        AppCollectionMode.fromChoices(appDefaultDuration.isChecked, appDefaultScreenshots.isChecked, appDefaultStructured.isChecked),
        appPolicies.text.toString())
    private fun renderAppRules() {
        if (::appCaptureEditor.isInitialized) appCaptureEditor.refresh()
    }
    private fun appModeLabel(mode: AppCollectionMode): String {
        val choices = buildList {
            if (mode.duration) add(MoteI18n.text("应用时长"))
            if (mode.screenshots) add(MoteI18n.text("截图"))
            if (mode.structured) add(MoteI18n.text("结构化内容"))
        }
        return choices.joinToString(" + ").ifBlank { MoteI18n.text("不记录") }
    }
    @Suppress("DEPRECATION")
    private fun appVersion(id: String): String = runCatching { packageManager.getPackageInfo(id, 0).versionName.orEmpty() }.getOrDefault("")
    private fun appLabel(id: String): String = runCatching { packageManager.getApplicationLabel(packageManager.getApplicationInfo(id, 0)).toString() }.getOrDefault(id)
    private fun draftAppMode(id: String, c: CollectorConfig): AppCollectionMode = if (id in PrivacyRules.exclusions(c.excludedPackages)) AppCollectionMode.OFF else c.collectionRules.apps[id] ?: c.collectionRules.defaultMode
    private fun pageAdapterSummary(raw: String, id: String, version: String): String {
        if (version.isBlank()) return MoteI18n.text("应用未安装或版本不可读，其他版本的规则不会生效。")
        val adapters = runCatching { AppPageSetup.adapters(raw, id, version) }.getOrDefault(emptyList())
        if (adapters.isEmpty()) return MoteI18n.text("当前版本未配置字段规则；截图仍按独立选择执行")
        return adapters.joinToString("\n") { rule ->
            val kind = when (rule.kind) { "article" -> MoteI18n.text("文章"); "product" -> MoteI18n.text("商品"); else -> rule.kind }
            MoteI18n.text("已配置 {0} · {1}；实际页面仍需匹配", kind, rule.fields.joinToString("、") { field -> when (field) {
                "title" -> MoteI18n.text("标题"); "author" -> MoteI18n.text("作者"); "body" -> MoteI18n.text("正文")
                "url" -> MoteI18n.text("链接"); "item_id" -> MoteI18n.text("商品 ID"); else -> field
            } })
        }
    }
    private fun editAppPageRule(id: String, version: String, onChanged: () -> Unit) {
        if (version.isBlank()) { toast(MoteI18n.text("无法读取应用版本，重新选择已安装应用")); return }
        val form = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setPadding(dp(20), dp(8), dp(20), dp(12)) }
        form.addView(TextView(this).apply { text = MoteI18n.text("为 {0} · {1} 映射实际控件 ID。只提取可见文字，不点击、不滚动、不猜测链接。", appLabel(id), version); MoteUi.type(this, NativeFontRole.SUPPORT); MoteUi.textColor(this, NativeColorRole.MUTED) })
        val kind = Spinner(this).apply { adapter = ArrayAdapter(this@MainActivity, android.R.layout.simple_spinner_dropdown_item, listOf(MoteI18n.text("文章"), MoteI18n.text("商品"))) }; form.addView(kind)
        fun input(label: String, hint: String): EditText {
            form.addView(TextView(this).apply { text = label; MoteUi.type(this, NativeFontRole.SUPPORT); setPadding(0, dp(10), 0, 0) })
            return MoteUi.field(EditText(this)).apply { this.hint = hint; setSingleLine(); inputType = InputType.TYPE_CLASS_TEXT; form.addView(this) }
        }
        val title = input(MoteI18n.text("标题控件 ID（必填）"), "$id:id/title")
        val author = input(MoteI18n.text("作者控件 ID（文章，可选）"), "$id:id/author")
        val textBody = input(MoteI18n.text("正文控件 ID（文章必填）"), "$id:id/body")
        val url = input(MoteI18n.text("链接控件 ID（可选，不生成链接）"), "$id:id/url")
        val item = input(MoteI18n.text("商品 ID 控件（商品，可选）"), "$id:id/item_id")
        val activity = input(MoteI18n.text("页面 Activity（可选）"), "$id.DetailActivity")
        val region = input(MoteI18n.text("内容区块控件 ID（可选）"), "$id:id/content")
        val repeat = input(MoteI18n.text("重复商品卡片控件 ID（可选）"), "$id:id/card")
        val error = TextView(this).apply { MoteUi.textColor(this, NativeColorRole.WARNING); MoteUi.type(this, NativeFontRole.SUPPORT) }; form.addView(error)
        val dialog = MoteDialogBuilder(this).setTitle(MoteI18n.text("配置此版本字段"))
            .setView(ScrollView(this).apply { addView(form) }).setNegativeButton(MoteI18n.text("取消"), null)
            .setPositiveButton(MoteI18n.text("加入配置草稿"), null).create()
        dialog.setOnShowListener { dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener {
            runCatching {
                val selectedKind = if (kind.selectedItemPosition == 0) "article" else "product"
                val fields = linkedMapOf("title" to title.text.toString(), "url" to url.text.toString())
                if (selectedKind == "article") { fields["author"] = author.text.toString(); fields["body"] = textBody.text.toString() }
                else fields["itemId"] = item.text.toString()
                val rule = AppPageSetup.fieldRule(id, version, selectedKind, fields, activity.text.toString(), region.text.toString(), if (selectedKind == "product") repeat.text.toString() else "")
                uiPageRules.setText(AppPageSetup.merge(uiPageRules.text.toString(), rule, id, version))
                onChanged(); dialog.dismiss()
            }.onFailure { error.text = it.message ?: MoteI18n.text("字段规则格式无效") }
        } }; dialog.show()
    }
    private fun showCapturePreview(config: CollectorConfig, firstStart: Boolean = false, appId: String? = null, expected: CollectorConfig = config, accept: () -> Unit = { startConfiguredCapture() }) {
        val body = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setPadding(dp(20), dp(8), dp(20), dp(12)) }
        fun detail(value: String) { body.addView(TextView(this).apply { text = value; MoteUi.type(this, NativeFontRole.BODY); MoteUi.textColor(this, NativeColorRole.INK); setPadding(0, 0, 0, dp(14)) }) }
        detail(MoteI18n.text("这里是生成的格式示例，不读取你的屏幕。实际记录由已授权应用、版本规则和可见内容决定。"))
        val ids = appId?.let(::setOf) ?: (config.collectionRules.apps.keys + PrivacyRules.exclusions(config.excludedPackages)).sorted().toSet()
        if (appId == null) detail(MoteI18n.text("未单独设置的应用：{0}\n屏幕与应用活动：{1}", appModeLabel(config.collectionRules.defaultMode), if (config.screenCollectionEnabled) MoteI18n.text("已选择") else MoteI18n.text("未选择")))
        ids.forEach { id ->
            val mode = draftAppMode(id, config)
            detail("${appLabel(id)} · ${appModeLabel(mode)}\n" + if (mode.structured) pageAdapterSummary(config.uiPageRules, id, appVersion(id)) else "")
        }
        val structuredAllowed = config.screenCollectionEnabled && if (appId == null) config.collectionRules.mayCollectStructured() else draftAppMode(appId, config).structured
        if (structuredAllowed) {
            detail(listOf(
                MoteI18n.text("结构化格式示例\n类型：可见内容"),
                MoteI18n.text("字段：标题、正文、价格、控件状态等可见字段"),
                MoteI18n.text("来源：可见文字、本机 OCR 或安全控件状态")
            ).joinToString("\n"))
            detail(MoteI18n.text("格式为示例，应用支持范围须核对实际规则。只记录匹配规则取得的可见字段，截图按独立选择执行。"))
        }
        if (appId == null) detail(MoteI18n.text("通知：{0} · 设备事件：{1} · 媒体：{2}", if (config.notificationCollectionEnabled) MoteI18n.text("已选择") else MoteI18n.text("未选择"), if (config.deviceEventCollectionEnabled) MoteI18n.text("已选择") else MoteI18n.text("未选择"), if (config.mediaCollectionEnabled && config.metadataEnabled) MoteI18n.text("已选择") else MoteI18n.text("未选择")))
        detail(if (config.hasSyncConnection()) MoteI18n.text("记录按已保存的同步策略发送到：{0}", config.server) else MoteI18n.text("尚未连接中央，记录只保存在本机"))
        val builder = MoteDialogBuilder(this).setTitle(MoteI18n.text("开启前预览"))
            .setView(ScrollView(this).apply { addView(body) })
            .setNegativeButton(if (firstStart) MoteI18n.text("暂不开始") else MoteI18n.text("关闭预览"), null)
        if (firstStart) builder.setPositiveButton(MoteI18n.text("按此范围开始")) { _, _ ->
            if (expected != loadedConfig) { toast(MoteI18n.text("配置已变化，重新预览后开始")); return@setPositiveButton }
            runCatching { settings.capturePreviewAccepted() }.onSuccess { accept() }.onFailure { toast(it.message ?: MoteI18n.text("无法持久保存设置，检查存储空间")) }
        }
        builder.show()
    }
    private fun editSelectedMask() {
        val chosen = maskEditor.value().getOrNull(maskEditor.selectedIndex) ?: run { toast(MoteI18n.text("先在示意图中点选一个绿色区域")); return }
        val form = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setPadding(dp(20), dp(8), dp(20), dp(8)) }
        val sliders = listOf(MoteI18n.text("左边界") to chosen.left, MoteI18n.text("上边界") to chosen.top, MoteI18n.text("右边界") to chosen.right, MoteI18n.text("下边界") to chosen.bottom).map { (name, value) ->
            val label = TextView(this); form.addView(label)
            SeekBar(this).apply {
                max = 100; progress = (value * 100).toInt(); label.text = "$name：$progress%"; form.addView(this)
                setOnSeekBarChangeListener(object : SeekBar.OnSeekBarChangeListener {
                    override fun onProgressChanged(bar: SeekBar?, progress: Int, fromUser: Boolean) { label.text = "$name：$progress%" }
                    override fun onStartTrackingTouch(bar: SeekBar?) = Unit
                    override fun onStopTrackingTouch(bar: SeekBar?) = Unit
                })
            }
        }
        val dialog = MoteDialogBuilder(this).setTitle(MoteI18n.text("调整遮罩区域")).setView(form).setNegativeButton(MoteI18n.text("取消"), null).setPositiveButton(MoteI18n.text("应用"), null).create()
        dialog.setOnShowListener { dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener {
            runCatching { maskEditor.updateSelected(Mask(sliders[0].progress / 100f, sliders[1].progress / 100f, sliders[2].progress / 100f, sliders[3].progress / 100f)); dialog.dismiss() }
                .onFailure { toast(MoteI18n.text("右边界应大于左边界，下边界应大于上边界")) }
        } }; dialog.show()
    }

    // Display labels remain translated; in-memory draft identity never depends on the selected language.
    private fun sourceField(source: String, value: String, placeholder: String, type: Int = InputType.TYPE_CLASS_TEXT, multiline: Boolean = false) = field(MoteI18n.text(source), value, placeholder, type, multiline, source)
    private fun sourceCheck(source: String, selected: Boolean) = check(MoteI18n.text(source), selected, source)
    private fun sourcePresetNumber(source: String, value: Int, placeholder: String, range: IntRange, presets: List<Int>) = presetNumber(MoteI18n.text(source), value, placeholder, range, presets, source)

    private fun presetNumber(label: String, value: Int, placeholder: String, range: IntRange, presets: List<Int>, stableKey: String = label): EditText {
        val result = field(label, value.toString(), placeholder, InputType.TYPE_CLASS_NUMBER, stableKey = stableKey)
        result.keyListener = null; result.isFocusable = false; result.isClickable = true
        result.setCompoundDrawablesWithIntrinsicBounds(null, null, MoteNavigationIcon(this, "dropdown", true), null)
        result.contentDescription = MoteI18n.text("{0}，点按选择", label)
        result.setOnClickListener {
            val current = result.text.toString().toIntOrNull()
            val choices = (presets + listOfNotNull(current)).distinct().sorted()
            val labels = choices.map { it.toString() } + MoteI18n.text("自定义…")
            MoteDialogBuilder(this).setTitle(label).setSingleChoiceItems(labels.toTypedArray(), choices.indexOf(current)) { dialog, index ->
                dialog.dismiss()
                if (index < choices.size) { result.setText(choices[index].toString()); result.error = null }
                else {
                    val custom = MoteUi.field(EditText(this)).apply { inputType = InputType.TYPE_CLASS_NUMBER; setText(result.text); selectAll() }
                    val customDialog = MoteDialogBuilder(this).setTitle(MoteI18n.text("自定义数值")).setMessage(MoteI18n.text("范围 {0}–{1}", range.first, range.last))
                        .setView(custom).setNegativeButton(MoteI18n.text("取消"), null).setPositiveButton(MoteI18n.text("确定"), null).create()
                    customDialog.setOnShowListener { customDialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener {
                        val number = custom.text.toString().toIntOrNull()
                        if (number == null || number !in range) custom.error = MoteI18n.text("输入 {0}–{1} 的整数", range.first, range.last)
                        else { result.setText(number.toString()); result.error = null; customDialog.dismiss() }
                    } }; customDialog.show()
                }
            }.setNegativeButton(MoteI18n.text("取消"), null).show()
        }
        return result
    }

    private fun field(label: String, value: String, placeholder: String, type: Int = InputType.TYPE_CLASS_TEXT, multiline: Boolean = false, stableKey: String = label): EditText {
        val labelView = text(label, NativeFontRole.SUPPORT, NativeColorRole.MUTED)
        return MoteUi.field(EditText(this)).apply {
            fieldLabels[this] = labelView
            MoteUi.textInput(this, type, multiline)
            setText(value); hint = placeholder
            importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_NO; isSaveEnabled = false
            layoutParams = LinearLayout.LayoutParams(-1, -2).apply { bottomMargin = dp(18) }; content.addView(this)
            if (buildingPage != Page.NOTES) track(this, label, stableKey)
        }
    }
    private fun check(label: String, selected: Boolean, stableKey: String = label) = CheckBox(this).apply {
        text = label; isChecked = selected; MoteUi.type(this, NativeFontRole.BODY); minHeight = dp(52); MoteUi.textColor(this, NativeColorRole.INK)
        buttonTintList = android.content.res.ColorStateList.valueOf(MoteUi.accent)
        layoutParams = LinearLayout.LayoutParams(-1, -2).apply { bottomMargin = dp(12) }; content.addView(this); track(this, label, stableKey)
    }
    private fun button(
        label: String,
        primary: Boolean = false,
        parent: LinearLayout = content,
        action: () -> Unit,
    ) = MoteUi.button(Button(this), primary).apply {
        text = label
        setOnClickListener { action() }
        layoutParams = LinearLayout.LayoutParams(-1, -2).apply { bottomMargin = dp(10) }
    }.also(parent::addView)
    private fun rowButtons(left: String, leftAction: () -> Unit, right: String, rightAction: () -> Unit, leftPrimary: Boolean = false) {
        val compact = resources.configuration.screenWidthDp < 360 || resources.configuration.fontScale > 1.2f
        val row = LinearLayout(this).apply { orientation = if (compact) LinearLayout.VERTICAL else LinearLayout.HORIZONTAL; gravity = Gravity.CENTER }
        listOf(left to leftAction, right to rightAction).forEachIndexed { index, (label, action) ->
            row.addView(MoteUi.button(Button(this), primary = index == 0 && leftPrimary).apply { text = label; setOnClickListener { action() } },
                (if (compact) LinearLayout.LayoutParams(-1, -2) else LinearLayout.LayoutParams(0, -2, 1f)).apply { if (index == 0) { if (compact) bottomMargin = dp(MoteTheme.spaceInline) else marginEnd = dp(MoteTheme.spaceInline) } })
        }
        content.addView(row, LinearLayout.LayoutParams(-1, -2).apply { bottomMargin = dp(12) })
    }
    private fun toast(message: String) { Toast.makeText(this, message, Toast.LENGTH_LONG).show() }
}
