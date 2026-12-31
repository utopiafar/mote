package dev.mote.collector

import android.app.Activity
import android.content.Intent
import android.graphics.Color
import android.content.ContextWrapper
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.speech.RecognizerIntent
import android.text.InputType
import android.view.Gravity
import android.view.View
import android.widget.*
import dev.mote.collector.plugins.AssistantPlugin
import dev.mote.collector.plugins.CapturePlugin
import dev.mote.collector.plugins.NativeAskPlugin
import dev.mote.collector.plugins.NativeWorkDiscoveryPlugin
import dev.mote.collector.ui.MoteComponents
import dev.mote.collector.ui.MoteGlyph
import dev.mote.collector.ui.moteGlyph
import java.io.File

/** A reader handoff keeps the visible reference title, never a rewritten evidence ID. */
internal data class AskEvidence(val id: String, val label: String?)

/** Int.MAX_VALUE means "follow the newest answer". Android's ScrollView
 * adds the viewport height before clamping, so passing that sentinel overflows. */
internal fun ScrollView.restoreBoundedScroll(position: Int) {
    val contentHeight = getChildAt(0)?.height ?: 0
    val viewport = (height - paddingTop - paddingBottom).coerceAtLeast(0)
    scrollTo(0, position.coerceIn(0, (contentHeight - viewport).coerceAtLeast(0)))
}

/** Reusable native central content. The host owns the window and primary navigation. */
internal class CentralContent(
    private val activity: MoteActivity,
    state: Bundle?,
    private val initialPage: String = "ask",
    private val openLocalPage: ((String) -> Unit)? = null,
    private val embeddedActions: Boolean = false,
    private val openCalendar: (() -> Unit)? = null,
) : ContextWrapper(activity) {
    internal val hostsGoalsTab = initialPage == AssistantPlugin.GOALS_ROUTE && openLocalPage != null
    private val hostsAssistantTab = initialPage in setOf(AssistantPlugin.FEED_ROUTE, AssistantPlugin.IDEAS_ROUTE, AssistantPlugin.GOALS_ROUTE) && openLocalPage != null
    private val hostsAskTab = initialPage == "ask" && openLocalPage != null

    fun openCaptureReader(origin: String, row: org.json.JSONObject, conversationId: String?, returnScroll: Int? = null, workMemory: WorkMemoryReference? = null, citationExcerpt: String? = null) {
        val restore = if (conversationId != null && returnScroll != null) ReaderReturn(origin, accessGeneration, revision, conversationId, returnScroll) else null
        pendingReaderReturn = restore
        val workRestore = if(workMemory!=null) ReaderReturn(origin,accessGeneration,revision,workMemory.work,contentScroll()) else null
        try {
            dev.mote.collector.plugins.NativeLibraryPlugin.owner(activity).openCapture(activity,origin,row,conversationId,workMemory,accessGeneration,citationExcerpt)
            if(workRestore!=null) { pendingWorkReaderReturn=workRestore;body.visibility=View.INVISIBLE }
        }
        catch (error: Exception) { pendingReaderReturn = null; throw error }
    }
    // A route can be mounted in several tabs or windows of the same durable owner.
    private val slotId = java.util.UUID.randomUUID().toString()
    private var pluginView: dev.mote.collector.plugins.PluginViewSession? = null
    private var pluginViewSlot: android.view.View? = null
    fun disposePluginView() {
        pluginView?.dispose(); pluginView = null
        pluginViewSlot?.let { (it.parent as? android.view.ViewGroup)?.removeView(it) }
        pluginViewSlot = null
    }

    /** Plugin-owned route binding: a registered factory must mount its
     * contribution into the shell before the route is reported handled; a
     * failed mount disposes the fresh session and falls back. */
    fun pluginRoute(page: String, container: Any): Boolean {
        val host = (activity.application as? MoteApplication)?.pluginHost ?: return false
        val factory = host.route(page) ?: return false
        val owner = host.routeOwner(page) ?: return false
        disposePluginView()
        val session = host.onViewRecreated(owner, "$slotId:$page")
        // The factory mounts into a disposable child slot: a thrown mount
        // removes everything it added, so the fallback never shares the body
        // with partial plugin UI.
        val parent = container as? android.view.ViewGroup
        val mountContext = if (page in AssistantPlugin.PAGE_ROUTES) this else activity
        val slot: Any = parent?.let { LinearLayout(mountContext).apply { orientation = LinearLayout.VERTICAL }.also(it::addView) } ?: container
        return try {
            session.registerView(factory(session, slot))
            pluginView = session
            if (slot !== container) pluginViewSlot = slot as android.view.View
            true
        } catch (error: Throwable) {
            // Cleanup must never mask the mount error or block the fallback.
            runCatching { if (slot !== container) parent?.removeView(slot as android.view.View) }
            session.dispose()
            false
        }
    }

    fun requestedFileId(): String? = activity.intent.getStringExtra("fileId")
    fun requestedFileOriginMatches(): Boolean = activity.intent.getStringExtra("fileOrigin") == server
    fun recordNew() = activity.openRecordEditor()
    internal fun openCalendarActions() { openCalendar?.invoke() ?: activity.startActivity(Intent(activity,CalendarActionsActivity::class.java)) }
    internal fun backWithinPage(): Boolean = screens?.back() == true
    internal val actionsEmbedded get() = embeddedActions
    private var pendingTodoDraft: NativeTodoDraft? = null
    internal fun restoreTodoDraft(value: NativeTodoDraft?) { pendingTodoDraft=value }
    internal fun retainTodoDraft(): NativeTodoDraft? = body.findViewWithTag<EditText>("todo-title")?.let { NativeTodoDraft(server,accessGeneration,it.text.toString()) }
    internal fun takeTodoDraft(): String? = pendingTodoDraft?.let { value->pendingTodoDraft=null;if(value.origin==server&&value.generation==accessGeneration)value.text else null }

    fun recordConversation(text: String, conversationId: String, turnId: String, question: String, citations: List<String>) = activity.openRecordEditor(text, conversationId, turnId, question, citations, server)
    // The intent belongs to the owner/session that received it, including while another run is unresolved.
    fun captureAskConversationIntent() {
        if(activity.intent.hasExtra("conversationId") && !activity.intent.hasExtra("moteConversationGeneration")) {
            val selected=CentralAccess.resolve(this)
            activity.intent.putExtra("moteConversationOrigin",selected.server).putExtra("moteConversationGeneration",selected.generation)
        }
    }
    fun requestedAskConversation():String? {
        val id=activity.intent.getStringExtra("conversationId") ?: return null
        if(runCatching { java.util.UUID.fromString(id) }.isFailure || activity.intent.getStringExtra("moteConversationOrigin")!=server || activity.intent.getLongExtra("moteConversationGeneration",-1)!=accessGeneration) { clearAskConversationIntent();return null }
        return id
    }
    fun clearAskConversationIntent() { listOf("conversationId","moteConversationOrigin","moteConversationGeneration").forEach(activity.intent::removeExtra) }
    fun acceptAskConversation(id:String) { if(requestedAskConversation()==id)clearAskConversationIntent() }
    internal val selectedAskConversationId get()=screens?.selectedAskConversationId

    fun takeAskEvidence(): AskEvidence? {
        val evidence=activity.intent.getStringExtra("evidenceId") ?: return null
        val expected=activity.intent.getStringExtra("evidenceOrigin")
        val label=activity.intent.getStringExtra("evidenceLabel")
        activity.intent.removeExtra("evidenceId"); activity.intent.removeExtra("evidenceOrigin"); activity.intent.removeExtra("evidenceLabel")
        if (expected != null && expected != server) { notice(MoteI18n.text("访问凭据已失效，重新连接")); return null }
        return AskEvidence(evidence,label?.takeIf { it.isNotBlank() })
    }

    val root: LinearLayout
    private lateinit var backButton: ImageButton
    private lateinit var headerBar: LinearLayout
    private lateinit var headerHeading: LinearLayout
    private lateinit var headerActions: LinearLayout
    private var headerCompact: Boolean? = null
    private lateinit var headerDivider: View
    val isDestroyed get() = activity.isDestroyed
    val isFinishing get() = activity.isFinishing
    fun recreate() = activity.recreate()
    private fun localPage(page: String) { openLocalPage?.invoke(page) ?: activity.openMoteLocalPage(page) }
    private val task by lazy { UiTask(activity) }
    private var accessTask = UiTask(activity)
    private val handler = Handler(Looper.getMainLooper())
    private val session by lazy { CentralSession.get(this) }
    private lateinit var body: LinearLayout
    private val pull = MotePullToRefreshLayout(this).apply { isEnabled = false }
    private val scroll = pull.scrollView
    var onManualRefresh: (() -> Unit)? = null
    private var refreshCompleted: (() -> Unit)? = null
    private var placeholder: View? = null
    private lateinit var addAction: TextView
    private lateinit var status: TextView
    /** Work on a filled page runs its line here, over the header divider, so nothing below moves. */
    private lateinit var busyLine: android.widget.FrameLayout
    private lateinit var title: TextView
    private lateinit var collectionBar: LinearLayout
    private lateinit var composer: LinearLayout
    private var localChatOrigin: String? = null
    private var pendingLocalChatDraft: String? = state?.getString("localChatDraft")
    private var pendingLocalChatSelStart: Int = state?.getInt("localChatSelStart", -1) ?: -1
    private var pendingLocalChatSelEnd: Int = state?.getInt("localChatSelEnd", -1) ?: -1
    private var pendingBodyScrollY: Int = state?.getInt("centralBodyScrollY", -1) ?: -1
    private var speechOrigin = state?.getString("chatSpeechOrigin")
    private var speechGeneration = state?.getLong("chatSpeechGeneration", -1L) ?: -1L
    private var speechText: String? = null
    private var insightMoreAction: (() -> Unit)? = null
    private lateinit var settingsAction: TextView
    private lateinit var moreAction: TextView
    private lateinit var memoryFilterAction: ImageButton
    private var assistantHeaderAction: View? = null
    private var memoryFilter: (() -> Unit)? = null
    private val pageHistory = mutableListOf<String>()
    internal var client: CentralClient? = null; private set
    internal var server = ""; private set
    internal val isWorking get() = task.busy || pending.isNotEmpty()
    internal val navigationRevision get() = revision
    internal val currentAccessGeneration get() = accessGeneration
    internal fun isRouteActive(routeVersion: Long) =
        routeVersion == revision && resumed && !isDestroyed && !isFinishing

    internal fun readVisit(): () -> Boolean {
        val version=revision;val foreground=foregroundRevision
        return { isRouteActive(version) && foreground == foregroundRevision }
    }
    private var page = "ask"
    @Volatile private var revision = 0L
    @Volatile private var resumed = false
    @Volatile private var foregroundRevision = 0L
    // This is a UI routing stamp. Authorization always reads the current session in background work.
    private var accessGeneration = -1L
    internal var connectionStamp: String? = null
        private set
    private var stopObservingConnection: (() -> Unit)? = null
    private var chatCaptureConnection: String? = state?.getString("chatCaptureConnection")
    private var accessExpiresAt = 0L
    private var accessReady = false
    private data class ReaderReturn(val origin: String, val generation: Long, val revision: Long, val conversationId: String, val scroll: Int)
    private var pendingReaderReturn: ReaderReturn? = null
    private var pendingWorkReaderReturn: ReaderReturn? = null
    private var pendingResult: Triple<Int, Int, Intent?>? = null
    private val pending = java.util.ArrayDeque<Pair<Long, () -> Unit>>()
    private var browserLoginId: String? = null
    private var browserVerifier: String? = null
    private var browserGeneration = -1L
    private var browserDurationMs = 2592000000L
    private val advancedWeb = AdvancedWebIntent()
    private var screens: CentralScreens? = null
    private var restoredTopicsState = state?.getBundle("memoryTopics")
    private val restoredTopicsOrigin = state?.getString("memoryTopicsOrigin")
    private var restoredWorkState = state?.getBundle("workActivity")
    private val restoredWorkOrigin = state?.getString("workActivityOrigin")
    private val restoredWorkGeneration = state?.getLong("workActivityGeneration",-1) ?: -1
    private val restoredWorkProcess = state?.getString("workActivityProcess")
    private var restoredAssistantState = state?.getString("assistantState")
    private val restoredAssistantOrigin = state?.getString("assistantOrigin")
    private val restoredAssistantGeneration = state?.getLong("assistantGeneration", -1) ?: -1
    private var restoredInsightState = state?.getBundle("insightState")
    private val restoredInsightOrigin = state?.getString("insightOrigin")
    private var pendingInsightId = state?.getString("insightId")
    private var pickerOrigin: String? = null
    private var pickerChat = false
    private var pickerGeneration = -1L
    private var pickerInstruction = ""
    private var downloadPath: String? = null
    private var downloadOrigin: String? = null
    private var downloadGeneration = -1L
    internal var assistantUpdates: ((ProjectionUpdate) -> Unit)? = null
    internal var pruneAssistantSnapshot: (() -> Unit)? = null
    private val updates = ForegroundEvents(::onProjection)
    internal val eventsOnline get() = updates.online
    private val refreshProjection = object : Runnable {
        override fun run() {
            if (!resumed || client == null) return
            if (isWorking) { handler.postDelayed(this, 250); return }
            when (page) {
                "plugins", "extensions" -> screens?.resume()
                "ask" -> screens?.manualRefresh()
                "activity" -> screens?.pollWorkActivity()
                "memories" -> screens?.pollMemoryTopics()
                "insights" -> screens?.pollInsight()
            }
        }
    }
    private fun onProjection(update: ProjectionUpdate) {
        if (!resumed || client == null) return
        assistantUpdates?.invoke(update)
        val affected = when (page) {
            "plugins", "extensions" -> update.affects("plugin-builds")
            "ask" -> update.affects("query", "ideas-started", "actions")
            "activity" -> update.affects("plugin-builds", "operations", "query", "assistant", "owner-questions", "memory-results", "library", "actions")
            "memories" -> update.affects("memory-results", "operations", "library")
            "insights" -> update.affects("operations", "library", "assistant")
            else -> return
        }
        if (update.online && page != "insights" && page != "ask") handler.removeCallbacks(refreshRun)
        if (affected || !update.online && page != "ask") {
            handler.removeCallbacks(refreshProjection)
            handler.post(refreshProjection)
        }
    }

    private val refreshRun = Runnable { if (resumed) when (page) { "ask" -> screens?.pollAsk(); "activity" -> screens?.pollWorkActivity(); "memories" -> screens?.pollMemoryTopics(); "insights" -> screens?.pollInsight() } }
    // Work and discovery polling belongs to the plugin: only a visible page
    // keeps a refresh armed, and leaving either page cancels it.
    private val workDiscovery = NativeWorkDiscoveryPlugin.owner(this)
    private val workPolling = workDiscovery.polling(
        visible = { workDiscovery.active && resumed && page in setOf("activity", "insights") },
        schedule = { delay -> handler.postDelayed(refreshRun, delay) },
        cancel = { handler.removeCallbacks(refreshRun) },
    )

    private val refreshLogin = object : Runnable {
        override fun run() {
            if (!resumed) return
            if (accessReady && !accessTask.busy) checkAccess()
            handler.postDelayed(this, 1000)
        }
    }

    init {
        captureAskConversationIntent()
        browserLoginId = state?.getString("browserLoginId"); browserVerifier = state?.getString("browserVerifier"); browserGeneration = state?.getLong("browserGeneration") ?: -1L
        browserDurationMs = state?.getLong("browserDurationMs", 2592000000L) ?: 2592000000L
        page = MoteNavigation.centralRoute(state?.getString("centralPage") ?: initialPage)
        for (saved in state?.getStringArrayList("pageHistory").orEmpty()) {
            val route = MoteNavigation.centralRoute(saved)
            if (pageHistory.lastOrNull() != route) pageHistory.add(route)
        }
        if (pageHistory.lastOrNull() == page) pageHistory.removeAt(pageHistory.lastIndex)
        pickerOrigin = state?.getString("pickerOrigin"); pickerChat = state?.getBoolean("pickerChat") ?: false
        pickerGeneration = state?.getLong("pickerGeneration") ?: -1L
        pickerInstruction = state?.getString("pickerInstruction").orEmpty()
        downloadPath = state?.getString("downloadPath"); downloadOrigin = state?.getString("downloadOrigin")
        downloadGeneration = state?.getLong("downloadGeneration") ?: -1L
        val shell = NativeAppShell(activity)
        root = shell
        val header = LinearLayout(this).apply {
            gravity = Gravity.CENTER_VERTICAL; tag = "central-header"; setPadding(moteDp(12), 0, moteDp(12), 0)
        }
        headerBar = header
        val heading = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL }
        val actions = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL; tag = "central-header-actions" }
        headerHeading = heading
        headerActions = actions
        backButton = MoteComponents.iconButton(this, MoteGlyph.BACK, "返回上级") {
            if (!back()) { if (openLocalPage != null) localPage("OVERVIEW") else activity.finish() }
        }
        heading.addView(backButton, LinearLayout.LayoutParams(moteDp(44), -2))
        title = TextView(this).apply { tag = "central-title"; MoteUi.type(this, NativeFontRole.APPBAR, medium = true); maxLines = Int.MAX_VALUE; ellipsize = null; MoteUi.textColor(this, NativeColorRole.INK) }
        heading.addView(title, LinearLayout.LayoutParams(0, -2, 1f))
        fun headerAction(label: String, description: String = label, tonal: Boolean = false, action: () -> Unit): TextView {
            val item = TextView(this).apply {
                text = MoteI18n.text(label); contentDescription = MoteI18n.text(description); MoteUi.type(this, NativeFontRole.ACTION, medium = true); gravity = Gravity.CENTER
                MoteUi.textColor(this, if (tonal) NativeColorRole.ACCENT else NativeColorRole.MUTED)
                isFocusable = true; minHeight = moteDp(MoteTheme.controlHeight); background = MoteUi.clickable(this@CentralContent, if (tonal) MoteTheme.surface else Color.TRANSPARENT, MoteUi.actionRadius, outline = tonal, strokeColor = MoteUi.controlBorder)
                setOnClickListener { action() }
            }
            actions.addView(item, LinearLayout.LayoutParams(moteDp(56), -2).apply { marginStart = moteDp(4) })
            return item
        }
        addAction = headerAction("记下", "记下", tonal = true) { activity.openRecordEditor() }
        settingsAction = headerAction("设置") { localPage("SETTINGS") }
        moreAction = headerAction("更多") { if (page == "insights") insightMoreAction?.invoke() ?: more() else more() }
        memoryFilterAction = MoteComponents.iconButton(this, MoteGlyph.SLIDERS, "筛选") { memoryFilter?.invoke() }.apply { tag = "memory-filter" }
        actions.addView(memoryFilterAction, LinearLayout.LayoutParams(moteDp(48), moteDp(48)))
        header.minimumHeight = moteDp(if (page == "memories") 56 else 66)
        header.addView(heading)
        header.addView(actions)
        applyAdaptiveHeader()
        shell.header(AdaptiveContentFrame(activity, maxWidthDp = AdaptiveWindowState.DEFAULT_READABLE_MAX_WIDTH_DP, avoidVerticalHinge = false).apply {
            addView(header, FrameLayout.LayoutParams(-1, -2))
        })
        headerDivider = View(this).apply { MoteUi.backgroundColor(this, NativeColorRole.DIVIDER); layoutParams = LinearLayout.LayoutParams(-1,moteDp(1));if(embeddedActions)visibility=View.GONE }
        shell.header(headerDivider)
        busyLine = android.widget.FrameLayout(this).apply { tag = "central-busy"; layoutParams = LinearLayout.LayoutParams(-1, moteDp(2)).apply { topMargin = -moteDp(2) } }
        shell.header(busyLine)
        if(embeddedActions){require(initialPage=="actions");header.visibility=View.GONE}
        status = TextView(this).apply {
            tag = "central-status"
            visibility = View.GONE
            MoteUi.textColor(this, NativeColorRole.MUTED); setPadding(moteDp(16), moteDp(8), moteDp(16), moteDp(8))
            accessibilityLiveRegion = View.ACCESSIBILITY_LIVE_REGION_POLITE
        }; shell.header(status)
        collectionBar = LinearLayout(this).apply { tag = "central-collection-scope"; orientation = LinearLayout.VERTICAL; visibility = View.GONE; setPadding(moteDp(16), 0, moteDp(16), moteDp(8)) }
        shell.header(AdaptiveContentFrame(activity, maxWidthDp = AdaptiveWindowState.DEFAULT_READABLE_MAX_WIDTH_DP, avoidVerticalHinge = false).apply {
            addView(collectionBar, FrameLayout.LayoutParams(-1, -2))
        })
        body = LinearLayout(this).apply { tag = "central-body"; orientation = LinearLayout.VERTICAL; setPadding(moteDp(16), moteDp(12), moteDp(16), moteDp(24)) }
        scroll.addView(body)
        pull.setOnRefreshListener(::manualRefresh)
        shell.content(pull)
        composer = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; visibility = View.GONE; tag = "ask-composer" }
        shell.footer(composer)
        MoteUi.styleTree(header); updateBackButton()
    }

    private fun manualRefresh() {
        if (!resumed || client == null) { pull.reset(); return }
        onManualRefresh?.invoke()
        val visit = readVisit()
        val done = { if (visit()) pull.setRefreshing(false) }
        val plugin = pluginView
        if (plugin != null) plugin.refresh(done)
        else refreshWork(done) { screens?.manualRefresh() }
    }

    /** Page readers may queue follow-up reads (e.g. a conversation and its tasks). */
    internal fun refreshWork(onDone: () -> Unit, read: () -> Unit) {
        refreshCompleted = onDone
        read()
        finishRefreshIfIdle()
    }

    private fun finishRefreshIfIdle() {
        if (!isWorking) {
            val done = refreshCompleted
            refreshCompleted = null
            done?.invoke()
        }
    }

    private fun cancelRefresh() {
        refreshCompleted = null
        pull.reset()
    }

    /** Invalidate hidden tabs without mounting a login form or issuing any reads. */
    internal fun discardStaleAccess(access: CentralAccess.Selection?) {
        if (resumed || client == null) return
        if (access?.client != null && access.generation == accessGeneration && access.server == server) return
        dropPrivateContent()
    }

    private fun dropPrivateContent() {
        retireChatReceipts()
        updates.close()
        handler.removeCallbacks(refreshProjection)
        revision++
        pending.clear()
        cancelRefresh()
        pull.isEnabled = false
        disposePluginView()
        client = null
        screens?.close()
        screens?.clearPrivateState()
        body.removeAllViews()
        composer.removeAllViews()
        composer.visibility = View.GONE
        pendingWorkReaderReturn = null
        pendingReaderReturn = null
    }

    private fun retireChatReceipts() {
        // Settings retires the old stamp on a connection change. A scope
        // refusal or an expired login can leave that stamp unchanged.
        val stamp = connectionStamp ?: return
        if (page == "ask" && client != null && stamp == Settings(this).connectionGeneration())
            NativeAskPlugin.retireCaptures(this, stamp)
    }

    private val withdrawHome: (String) -> Unit = { connection ->
        if (page == "ask" && client != null && connectionStamp == connection) {
            chatCaptureConnection = null
            revision++
            pending.clear()
            cancelRefresh()
            handler.removeCallbacks(refreshRun)
            screens?.close()
            // A scope refusal withdraws the view but can leave the login intact.
            screens?.clearPrivateState(clearDraftImages = connection != Settings(this).connectionGeneration())
            composer.removeAllViews()
            composer.visibility = View.GONE
            button(MoteI18n.text("刷新")) { retryAsk() }
        }
    }

    fun resume() {
        if (resumed) return
        if (stopObservingConnection == null) {
            NativeAskPlugin.observeHome(withdrawHome)
            stopObservingConnection = Settings(this).observeConnection {
                handler.post {
                    if (stopObservingConnection != null && client != null && connectionStamp != Settings(this).connectionGeneration()) {
                        dropPrivateContent()
                        if (resumed) recheckAccess()
                    }
                }
            }
        }
        // Never paint the previous connection for even one frame while resolve() runs.
        if (client != null && (connectionStamp != Settings(this).connectionGeneration() ||
                accessExpiresAt > 0 && System.currentTimeMillis() >= accessExpiresAt)) {
            AssistantPlugin.observeAccess(this, runCatching { CentralAccess.resolve(this) }.getOrNull())
            dropPrivateContent()
        }
        pruneAssistantSnapshot?.invoke()
        screens?.pruneChatReceipts()
        resumed = true
        foregroundRevision++
        handler.removeCallbacks(refreshLogin)
        handler.postDelayed(refreshLogin, 1000)
        val mounted = accessGeneration >= 0 && client != null && body.childCount > 0 &&
            placeholder == null && pluginView?.disposed != true && screens?.loadingHome != true
        if (mounted) {
            checkAccess(returning = true)
        } else {
            work(MoteI18n.text("正在读取本机设置…"), { CentralAccess.resolve(this) }, allowSessionChange = true) { selected ->
                applyAccess(selected)
                if (client == null && browserLoginId != null && server.isNotBlank()) pollBrowserLogin()
                resumeScreens()
            }
        }
    }

    internal fun recheckAccess() { if (resumed && !accessTask.busy) checkAccess() }

    private fun checkAccess(returning: Boolean = false) {
        val visit = readVisit()
        accessTask.start("", {}, { CentralAccess.resolve(this) }) { result ->
            if (!visit()) {
                if (returning && resumed && !isDestroyed && !isFinishing) checkAccess(returning = true)
                return@start
            }
            result.onSuccess { selected ->
                val changed = selected.generation != accessGeneration || selected.server != server ||
                    (selected.client == null) != (client == null)
                val requested = (page == "activity" && activity.intent.hasExtra("workId")) ||
                    (page == "ask" && activity.intent.hasExtra("conversationId"))
                if (changed || requested) applyAccess(selected)
                else if (returning) {
                    updates.observe(selected)
                    pluginView?.resume()
                    if (page == "activity" || page == "memories") handler.post(refreshProjection)
                }
            }.onFailure {
                AssistantPlugin.observeAccess(this, null)
                dropPrivateContent()
                showUnauthenticatedPage()
                notice(it.message ?: MoteI18n.text("操作失败"))
            }
            if (returning) resumeScreens()
        }
    }

    private fun resumeScreens() {
        deliverPendingResult()
        pull.isEnabled = client != null
        if (client != null) screens?.resume()
        pendingReaderReturn?.let { previous ->
            pendingReaderReturn = null
            if (resumed && page == "ask" && client != null && server == previous.origin && accessGeneration == previous.generation && revision == previous.revision && selectedAskConversationId == previous.conversationId) {
                restoreContentScroll(previous.scroll)
            }
        }
        pendingWorkReaderReturn?.let { previous ->
            pendingWorkReaderReturn=null
            if(resumed && page=="activity" && client!=null && server==previous.origin && accessGeneration==previous.generation && revision==previous.revision)
                screens?.restoreWorkMemoryAfterReader(previous.conversationId,previous.scroll)
            else body.visibility=View.VISIBLE
        }
    }

    private fun applyAccess(selected: CentralAccess.Selection) {
        if (selected.generation < accessGeneration) return
        val stamp = Settings(this).connectionGeneration()
        if (selected.generation != session.generation) {
            recheckAccess()
            return
        }
        if (client != null && (selected.client == null || selected.generation != accessGeneration)) retireChatReceipts()
        if (resumed) updates.observe(selected)
        AssistantPlugin.observeAccess(this, selected)
        connectionStamp = stamp
        val web = webAccess(selected)
        accessExpiresAt = web.expiresAt
        advancedWeb.observe(web)
        val endpoint = selected.server
        val sessionChanged = accessGeneration != selected.generation
        val changed = server != endpoint
        if (endpoint.isBlank() || selected.client == null || changed || sessionChanged) {
            cancelRefresh()
            disposePluginView()
        }
        pull.isEnabled = selected.client != null
        accessGeneration = selected.generation
        if (endpoint.isBlank()) {
            if (page == "ask" && server.isBlank() && client == null && localChatOrigin == endpoint) return
            server = ""; client = null; revision++; pending.clear();pendingWorkReaderReturn=null;screens?.close(); screens?.clearPrivateState(); body.removeAllViews();body.visibility=View.VISIBLE; collectionBar.visibility = View.GONE
            showUnauthenticatedPage()
            return
        }
        val authenticated = client == null && selected.client != null
        if (sessionChanged || changed) { pendingWorkReaderReturn=null;screens?.close(); screens?.clearPrivateState();body.visibility=View.VISIBLE }
        server = endpoint; client = selected.client
        if (changed || screens == null) {
            screens = CentralScreens(this, body, File(noBackupFilesDir, "central-native/" + SourceRules.hash(endpoint)))
            val sameWorkSession=endpoint==restoredWorkOrigin && restoredWorkGeneration==selected.generation && restoredWorkProcess==WorkMemoryProcess.nonce
            if(restoredWorkState!=null && !sameWorkSession)WorkMemoryDrafts.clear()
            if (endpoint == restoredWorkOrigin) restoredWorkState?.let { screens?.restoreWorkState(it,sameWorkSession) }
            restoredWorkState = null
            if (endpoint == restoredTopicsOrigin) restoredTopicsState?.let { screens?.restoreMemoryTopics(it) }
            restoredTopicsState = null
            if (endpoint == restoredAssistantOrigin && selected.generation == restoredAssistantGeneration)
                restoredAssistantState?.let { runCatching { screens?.restoreAssistantState(org.json.JSONObject(it)) } }
            restoredAssistantState = null
        }
        if (client != null) {
            if (endpoint == restoredInsightOrigin) restoredInsightState?.let { screens?.restoreInsightState(it) }
            restoredInsightState = null
            pendingInsightId?.let { screens?.selectInsight(it) }; pendingInsightId = null
        }
        val requestedWork = page == "activity" && activity.intent.hasExtra("workId")
        if (client == null) {
            if (page != "ask" || localChatOrigin != endpoint || body.findViewWithTag<View>("chat-connect") == null) {
                screens?.clearPrivateState()
                showUnauthenticatedPage()
            }
        }
        else if (changed || authenticated || sessionChanged || requestedWork || pluginView?.disposed == true || body.childCount == 0 || (page == "ask" && (screens?.loadingHome == true || activity.intent.hasExtra("conversationId")))) navigate(page) else if (page == "ask") scheduleAskPoll() else if (page == "activity") scheduleActivityPoll()
        linkNotice?.let { message -> linkNotice = null; notice(message) }
    }
    private fun deliverPendingResult() {
        accessReady = true
        pendingResult?.let { (request, result, data) -> pendingResult = null; activityResult(request, result, data) }
    }
    fun pause() {
        if (!resumed) return
        screens?.rememberAskScroll()
        resumed = false
        updates.close()
        handler.removeCallbacks(refreshProjection)
        foregroundRevision++
        accessReady = false
        pending.clear()
        if (accessTask.busy) {
            accessTask.close()
            accessTask = UiTask(activity)
        }
        workPolling.stop()
        handler.removeCallbacks(refreshLogin)
        handler.removeCallbacks(refreshRun)
        cancelRefresh()
        pull.isEnabled = false
        pluginView?.pause()
        screens?.pauseInsights()
        screens?.close()
    }

    fun close() {
        NativeAskPlugin.removeHome(withdrawHome)
        stopObservingConnection?.invoke()
        stopObservingConnection = null
        cancelAdvancedWeb()
        pause()
        disposePluginView()
        accessTask.close()
        task.close()
        readerImages.shutdown()
    }
    fun saveState(state: Bundle) {
        state.putString("chatCaptureConnection", chatCaptureConnection)
        if (page == "ask" && client == null) {
            composer.findViewWithTag<EditText>("ask-input")?.let { field ->
                state.putString("localChatDraft", field.text.toString())
                state.putInt("localChatSelStart", field.selectionStart)
                state.putInt("localChatSelEnd", field.selectionEnd)
            }
        }
        state.putInt("centralBodyScrollY", scroll.scrollY)
        state.putLong("browserDurationMs", browserDurationMs)
        state.putString("browserLoginId", browserLoginId); state.putString("browserVerifier", browserVerifier); state.putLong("browserGeneration", browserGeneration)
        state.putString("centralPage", page); state.putString("pickerOrigin", pickerOrigin); state.putBoolean("pickerChat", pickerChat)
        state.putStringArrayList("pageHistory", ArrayList(pageHistory))
        state.putString("chatSpeechOrigin", speechOrigin); state.putLong("chatSpeechGeneration", speechGeneration)
        state.putLong("pickerGeneration", pickerGeneration); state.putString("downloadPath", downloadPath)
        state.putString("pickerInstruction", pickerInstruction)
        state.putString("downloadOrigin", downloadOrigin); state.putLong("downloadGeneration", downloadGeneration)
        state.putString("memoryTopicsOrigin", server)
        state.putBundle("memoryTopics", Bundle().also { screens?.saveMemoryTopics(it) })
        state.putString("workActivityOrigin", server)
        state.putLong("workActivityGeneration",accessGeneration);state.putString("workActivityProcess",WorkMemoryProcess.nonce)
        state.putBundle("workActivity", Bundle().also { screens?.saveWorkState(it) })
        state.putString("assistantOrigin", server); state.putLong("assistantGeneration", accessGeneration)
        state.putString("assistantState", screens?.saveAssistantState()?.toString())
        state.putString("insightId", pendingInsightId); state.putString("insightOrigin", server)
        state.putBundle("insightState", Bundle().also { screens?.saveInsightState(it) ?: restoredInsightState?.let(it::putAll) })
    }
    /** A host tab may return directly to its local tab at the root. */
    var rootBack: (() -> Boolean)? = null
    fun back(): Boolean {
        if (page == "files" && requestedFileId() != null) return false
        if (screens?.back() == true) {
            if (assistantHeaderAction == null) updateBackButton()
            return true
        }
        if (page == "insights" && pageHistory.isEmpty()) return false
        if (pageHistory.isEmpty() && rootBack?.invoke() == true) { updateBackButton(); return true }
        val previous = if (pageHistory.isNotEmpty()) pageHistory.removeAt(pageHistory.lastIndex) else MoteNavigation.centralParent(page)
        if (previous == null) return false
        navigate(previous, remember = false)
        return true
    }
    private fun updateBackButton() {
        clearAssistantTabAction()
        val hideRootBack = pageHistory.isEmpty() && (
            (hostsAskTab && page == "ask") ||
            (hostsAssistantTab && page == initialPage)
        )
        backButton.visibility = if (hideRootBack) View.GONE else View.VISIBLE
        addAction.visibility = View.GONE
        val ask = page == "ask"
        (backButton.layoutParams as LinearLayout.LayoutParams).width = moteDp(if (ask) 48 else 44)
        headerBar.minimumHeight = moteDp(if (ask) 48 else if (page == "memories") 56 else 66)
        headerBar.setPadding(moteDp(if (ask && hideRootBack) 16 else if (ask) 6 else 12), 0, moteDp(if (ask) 6 else 12), 0)
        headerDivider.visibility = if (page == "memories" || embeddedActions) View.GONE else View.VISIBLE
        title.tag = "central-title"
        moreAction.tag = if (page == "insights") "insight-more" else null
        settingsAction.visibility = if (ask || page == "insights" || page == "memories") View.GONE else View.VISIBLE
        moreAction.visibility = if ((ask || page == "memories") && (hostsAskTab || hostsAssistantTab || embeddedActions)) View.GONE else View.VISIBLE
        memoryFilterAction.visibility = View.GONE
    }
    internal fun hostActivity(): MoteActivity = activity
    internal fun assistantRouteScreen(): CentralScreens = checkNotNull(screens)
    internal fun consumeLocalChatDraft(): Triple<String, Int, Int>? {
        val text = pendingLocalChatDraft ?: return null
        val start = pendingLocalChatSelStart
        val end = pendingLocalChatSelEnd
        pendingLocalChatDraft = null
        pendingLocalChatSelStart = -1
        pendingLocalChatSelEnd = -1
        return Triple(text, start, end)
    }

    private fun applyAdaptiveHeader(state: AdaptiveWindowState? = null) {
        val widthDp = state?.widthDp ?: resources.configuration.screenWidthDp
        val compact = widthDp < 360 || resources.configuration.fontScale > 1.2f
        if (headerCompact == compact) return
        headerCompact = compact
        headerBar.orientation = if (compact) LinearLayout.VERTICAL else LinearLayout.HORIZONTAL
        headerHeading.layoutParams = if (compact) {
            LinearLayout.LayoutParams(-1, -2).apply { bottomMargin = moteDp(6) }
        } else {
            LinearLayout.LayoutParams(0, -2, 1f)
        }
        headerActions.layoutParams = if (compact) {
            LinearLayout.LayoutParams(-1, -2).apply { bottomMargin = moteDp(6) }
        } else {
            LinearLayout.LayoutParams(-2, -2)
        }
        for (action in listOf(addAction, settingsAction, moreAction)) {
            action.layoutParams = (if (compact) {
                LinearLayout.LayoutParams(0, -2, 1f)
            } else {
                LinearLayout.LayoutParams(moteDp(56), -2)
            }).apply { marginStart = moteDp(4) }
        }
    }

    internal fun updateAdaptiveChrome(state: AdaptiveWindowState) {
        applyAdaptiveHeader(state)
        val leadingNavActive = state.navigationMode != NavigationChromeMode.BOTTOM_BAR && openLocalPage != null
        headerBar.findViewWithTag<View>("manage-m-action")?.visibility = if (leadingNavActive) View.GONE else View.VISIBLE
        if (root is NativeAppShell) root.onAdaptiveWindowChanged(state)
    }

    internal fun askComposer(): LinearLayout {
        localChatOrigin = null
        composer.removeAllViews(); composer.visibility = View.VISIBLE
        val inner = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setPadding(moteDp(16), moteDp(8), moteDp(16), moteDp(12)) }
        val frame = AdaptiveContentFrame(activity, maxWidthDp = AdaptiveWindowState.DEFAULT_READABLE_MAX_WIDTH_DP, avoidVerticalHinge = false).apply {
            addView(inner, FrameLayout.LayoutParams(-1, -2))
        }
        composer.addView(frame, LinearLayout.LayoutParams(-1, -2))
        return inner
    }
    internal fun hideAskComposer() { composer.visibility = View.GONE }
    /** A reader's picture loads beside the page's own work, so a slow image never holds the next page back.
     * A picture whose page has gone is skipped or dropped, and the idle lane's thread ends by itself. */
    private val readerImages = java.util.concurrent.ThreadPoolExecutor(0, 1, 30L, java.util.concurrent.TimeUnit.SECONDS, java.util.concurrent.LinkedBlockingQueue())
    internal fun readerImage(path: String, archivedFile: Boolean = false, done: (android.graphics.Bitmap?) -> Unit) {
        val api = client ?: return done(null)
        val version = revision; val generation = accessGeneration
        readerImages.execute {
            if (version != revision) return@execute
            val bitmap = runCatching { CapturePreview.decode(api.image(path, archivedFile), 1600) }.getOrNull()
            handler.post { if (version == revision && generation == accessGeneration && !isDestroyed) done(bitmap) else bitmap?.recycle() }
        }
    }
    /** A library reader's docked 围绕这份资料提问, in the composer slot that navigation and the next detail clear. */
    internal fun readerDock(dock: View) {
        composer.removeAllViews(); composer.addView(dock, LinearLayout.LayoutParams(-1, -2)); composer.visibility = View.VISIBLE
    }
    internal fun restoreAskHeader(hasConversation: Boolean = false) {
        updateCollectionBar()
        val hideRootBack = hostsAskTab && page == "ask" && pageHistory.isEmpty() && !hasConversation
        backButton.visibility = if (hideRootBack) View.GONE else View.VISIBLE
        headerBar.setPadding(moteDp(if (hideRootBack) 16 else 6), 0, moteDp(6), 0)
        title.text = MoteI18n.text("聊天")
        title.visibility = View.VISIBLE
        headerDivider.visibility = View.GONE
    }
    internal fun detailTitle(value: String) {
        title.visibility = View.VISIBLE
        title.text = value
        memoryFilterAction.visibility = View.GONE
    }
    internal var goalsRevisionChanged: ((Pair<String, String>) -> Unit)? = null
    internal var assistantRevisionChanged: ((Pair<String, Int?>) -> Unit)? = null
    internal var ideasCountChanged: ((Int) -> Unit)? = null

    internal fun assistantTabHeader(title: String, icon: MoteGlyph, label: String, action: (View) -> Unit) {
        detailTitle(title)
        clearAssistantTabAction()
        if (hostsAssistantTab) backButton.visibility = View.GONE
        settingsAction.visibility = View.GONE
        moreAction.visibility = View.GONE
        headerDivider.visibility = View.GONE
        val actions = memoryFilterAction.parent as LinearLayout
        val button = MoteComponents.iconButton(this, icon, label, onClick = action)
        actions.addView(button, actions.indexOfChild(memoryFilterAction) + 1, LinearLayout.LayoutParams(moteDp(48), moteDp(48)))
        assistantHeaderAction = button
    }

    internal fun clearAssistantTabAction() {
        assistantHeaderAction?.let { (it.parent as? LinearLayout)?.removeView(it) }
        assistantHeaderAction = null
    }

    internal fun goalAdd(action: (() -> Unit)?) {
        addAction.visibility = if (action == null) View.GONE else View.VISIBLE
        addAction.text = if (action == null) MoteI18n.text("记下") else "+"
        addAction.contentDescription = if (action == null) MoteI18n.text("记下") else MoteI18n.text("新建目标")
        addAction.setOnClickListener { if (action != null) action() else activity.openRecordEditor() }
    }
    internal fun memoryLibraryHeader(filter: () -> Unit) {
        title.text = ""; memoryFilter = filter; memoryFilterAction.visibility = View.VISIBLE
    }
    internal fun openLibraryMaterials() = localPage("LIBRARY")


    internal fun navigate(requested: String, remember: Boolean = true) {
        cancelRefresh()
        val next = MoteNavigation.centralRoute(requested)
        if (page == "ask" && next != "ask") screens?.rememberAskScroll()
        cancelAdvancedWeb()
        if (remember && next != page) pageHistory.add(page)
        insightMoreAction = null
        handler.removeCallbacks(refreshProjection)
        page = next; revision++; pending.clear(); workPolling.stop(); handler.removeCallbacks(refreshRun); disposePluginView(); screens?.close(); body.removeAllViews();body.visibility=View.VISIBLE; composer.removeAllViews(); composer.visibility = View.GONE
        localChatOrigin = null
        if (next != "ask") speechText = null
        updateCollectionBar(); updateBackButton()
        title.visibility = View.VISIBLE
        title.text = CentralScreens.pages.firstOrNull { it.first == if (next == "extensions") "plugins" else next }?.second?.let { MoteI18n.text(it) } ?: MoteI18n.text("资料库")
        if (client == null) { showUnauthenticatedPage(); return }
        if (next == "activity") activity.intent.getStringExtra("workId")?.let { id ->
            val expected = activity.intent.getStringExtra("workOrigin")
            activity.intent.removeExtra("workId"); activity.intent.removeExtra("workOrigin")
            if (MoteLink.runId(id) && expected == server) screens?.selectWork(id)
        }
        screens?.show(next)
    }
    internal fun openInsight(id: String) {
        if (!InsightPresentation.validId(id)) { notice(MoteI18n.text("请求的资源不存在或已删除。")); return }
        if (client == null || screens == null) pendingInsightId = id else screens?.selectInsight(id)
        navigate("insights")
    }
    internal fun contentScroll() = scroll.scrollY
    internal fun askScrollPosition(): Int = if (!scroll.canScrollVertically(1)) Int.MAX_VALUE else scroll.scrollY
    internal fun restoreContentScroll(position: Int) {
        val stamp = revision
        scroll.post {
            if (stamp != revision) return@post
            if (scroll.isLayoutRequested) {
                androidx.core.view.OneShotPreDrawListener.add(scroll) {
                    if (stamp == revision) scroll.restoreBoundedScroll(position)
                }
            } else scroll.restoreBoundedScroll(position)
        }
    }
    internal fun openWorkDestination(page: String) {
        if (openLocalPage != null && page == "ask") localPage("ASK")
        else if (openLocalPage != null && page == "sources") localPage("SOURCES")
        else navigate(page)
    }
    private fun showUnauthenticatedPage() {
        cancelRefresh()
        pull.isEnabled = false
        when {
            page == "ask" -> {
                if (localChatOrigin == server && body.findViewWithTag<View>("chat-connect") != null) return
                revision++; pending.clear(); handler.removeCallbacks(refreshRun)
                body.removeAllViews(); body.visibility = View.VISIBLE
                collectionBar.visibility = View.GONE
                restoreAskHeader()
                text(MoteI18n.text("连接你的 Mote"), NativeFontRole.TITLE_MOBILE).tag = "chat-connect-title"
                connectionButton("连接").tag = "chat-connect"
                CentralScreens.showLocalChat(this, server)
                localChatOrigin = server
                if (pendingBodyScrollY > 0) {
                    val savedY = pendingBodyScrollY
                    pendingBodyScrollY = -1
                    restoreContentScroll(savedY)
                }
            }
            server.isBlank() -> disconnected()
            else -> login()
        }
    }

    private fun disconnected() {
        insightMoreAction = null
        composer.removeAllViews(); composer.visibility = View.GONE; updateBackButton()
        title.text = CentralScreens.pages.firstOrNull { it.first == page }?.second?.let { MoteI18n.text(it) } ?: MoteI18n.text("资料库")
        text(MoteI18n.text(when {
            page == AssistantPlugin.GOALS_ROUTE -> "连接你的 Mote"
            MoteNavigation.libraryRoute(page) -> "资料库暂不可用。连接中央后可浏览归档；本机文件和记录仍可保存、查看。"
            else -> "中央功能需连接中央，本机文件和记录仍可保存、查看。"
        }))
        connectionButton()
    }
    internal fun insightChrome(titleKey: String, onMore: () -> Unit) {
        if (page != "insights") return
        title.text = MoteI18n.text(titleKey); settingsAction.visibility = View.GONE
        collectionBar.visibility = View.GONE; insightMoreAction = onMore
        moreAction.tag = "insight-more"
    }
    internal fun insightNavigation() {
        val labels = listOf("资料类型", "本机保留", "设置", "此客户端支持的中央功能")
        MoteDialogBuilder(this).setTitle(MoteI18n.text("更多"))
            .setItems(labels.map { MoteI18n.text(it) }.toTypedArray()) { _, index -> when (index) {
                0 -> { val entries = MoteNavigation.libraryBrowsePages.mapNotNull { key -> CentralScreens.pages.find { it.first == key } }
                    MoteDialogBuilder(this).setTitle(MoteI18n.text("资料类型")).setItems(entries.map { MoteI18n.text(it.second) }.toTypedArray()) { _, position -> navigate(entries[position].first) }.show() }
                1 -> localPage("LIBRARY")
                2 -> localPage("SETTINGS")
                else -> more()
            } }.setNegativeButton(MoteI18n.text("取消"), null).show()
    }
    internal fun showFeatureGuide() = more()
    private fun more() {
        val titles = MoteNavigation.groups.map { MoteI18n.text(it.titleKey) } + MoteI18n.text("退出登录")
        MoteDialogBuilder(this).setTitle(MoteI18n.text("此客户端支持的中央功能")).setItems(titles.toTypedArray()) { _, index ->
            if (index == MoteNavigation.groups.size) {
                cancelAdvancedWeb()
                val expected = accessGeneration
                work(MoteI18n.text("正在退出登录…"), { session.signOut(expected); CentralAccess.resolve(this) }, allowSessionChange = true) { selected -> applyAccess(selected) }
            }
            else {
                val group = MoteNavigation.groups[index]
                val entries = group.pages.mapNotNull { id -> CentralScreens.pages.find { it.first == id } }
                MoteDialogBuilder(this).setTitle(MoteI18n.text(group.titleKey))
                    .setItems(entries.map { MoteI18n.text(it.second) }.toTypedArray()) { _, position -> navigate(entries[position].first) }
                    .setNegativeButton(MoteI18n.text("返回")) { _, _ -> more() }.show()
            }
        }.setNegativeButton(MoteI18n.text("取消"), null).show()
    }
    private fun updateCollectionBar() {
        collectionBar.removeAllViews()
        if (client == null || page == "insights" || page == "memories" || page !in MoteNavigation.libraryBrowsePages) { collectionBar.visibility = View.GONE; return }
        collectionBar.visibility = View.VISIBLE
        val scope = LinearLayout(this).apply { gravity = Gravity.CENTER_VERTICAL }
        scope.addView(TextView(this).apply {
            text = MoteI18n.text("资料库"); MoteUi.type(this, NativeFontRole.ACTION, medium = true); MoteUi.textColor(this, NativeColorRole.ACCENT)
            gravity = Gravity.CENTER; minHeight = moteDp(40)
            background = MoteUi.shape(this@CentralContent, NativeColorRole.TINT, NativeRadiusRole.CONTROL, outline = false)
            setPadding(moteDp(14), moteDp(8), moteDp(14), moteDp(8))
        }, LinearLayout.LayoutParams(0, -2, 1f).apply { marginEnd = moteDp(8) })
        scope.addView(MoteUi.button(Button(this).apply {
            text = MoteI18n.text("本机保留"); minHeight = moteDp(40); minimumHeight = moteDp(40)
            setOnClickListener { localPage("LIBRARY") }
        }))
        collectionBar.addView(scope, LinearLayout.LayoutParams(-1, -2).apply { topMargin = moteDp(8); bottomMargin = moteDp(8) })
        val entries = MoteNavigation.libraryBrowsePages.mapNotNull { id -> CentralScreens.pages.find { it.first == id } }
        collectionBar.addView(Spinner(this).apply {
            contentDescription = MoteI18n.text("资料类型")
            adapter = MoteUi.choiceAdapter(this@CentralContent, entries.map { MoteI18n.text(it.second) })
            setSelection(entries.indexOfFirst { it.first == page }.coerceAtLeast(0))
            onItemSelectedListener = object : AdapterView.OnItemSelectedListener {
                override fun onNothingSelected(parent: AdapterView<*>?) = Unit
                override fun onItemSelected(parent: AdapterView<*>?, view: View?, position: Int, id: Long) { if (entries[position].first != page) navigate(entries[position].first) }
            }
        }, LinearLayout.LayoutParams(-1, moteDp(46)))
        MoteUi.styleSelects(collectionBar)
    }
    private fun connectionButton(label: String = "连接设置") = button(MoteI18n.text(label)) {
        if (openLocalPage != null) localPage("CONNECTION")
        else startActivity(Intent(this, MainActivity::class.java).putExtra("page", "CONNECTION").putExtra("returnToCentral", true))
    }
    private fun login() {
        composer.removeAllViews(); composer.visibility = View.GONE; updateBackButton()
        revision++; body.removeAllViews(); collectionBar.visibility = View.GONE; title.text = MoteI18n.text("登录中央")
        text(server); text(MoteI18n.text("登录一次即可使用问答、资料库和同步等所有中央功能。"))
        val credential = field(MoteI18n.text("中央管理令牌"), password = true)
        text(MoteI18n.text("登录会话有效期"))
        val lifetime = Spinner(this).apply {
            adapter = ArrayAdapter(this@CentralContent, android.R.layout.simple_spinner_dropdown_item,
                listOf(MoteI18n.text("本次应用会话"), MoteI18n.text("1 天"), MoteI18n.text("7 天"), MoteI18n.text("30 天")))
        }; lifetime.setSelection(3); body.addView(lifetime)
        button(MoteI18n.text("登录并继续"), true) {
            val token = credential.text.toString().trim()
            val duration = listOf(0L, 86400000L, 7 * 86400000L, 30 * 86400000L)[lifetime.selectedItemPosition]
            val origin = server; val generation = accessGeneration; credential.setText("")
            work(MoteI18n.text("正在验证令牌…"), {
                check(session.generation == generation) { MoteI18n.text("登录会话已变更，重新打开中央页面") }
                require(token.length in 32..8192 && token.none { it == '\r' || it == '\n' }) { MoteI18n.text("输入有效的中央所有者令牌") }
                CentralClient(origin, token).get("/api/configuration")
                val config = Settings(this).read()
                val grant = CentralClient(origin, token).post("/api/login/session", org.json.JSONObject().put("serverUrl", origin).put("deviceId", Settings(this).deviceId)
                    .put("deviceName", config.deviceName).put("platform", "android").put("durationMs", duration))
                session.signIn(origin, grant.getString("token"), duration, generation)
                CentralAccess.resolve(this)
            }, allowSessionChange = true) { selected -> completeLogin(selected, origin, generation) }
        }
        button(MoteI18n.text("使用浏览器登录")) { beginBrowserLogin(listOf(0L, 86400000L, 604800000L, 2592000000L)[lifetime.selectedItemPosition]) }
        advancedWeb.login?.let { pending -> button(advancedWebLabel(pending.target)) {
            check(advancedWeb.login === pending && webAccess() == pending.access) { MoteI18n.text("登录会话已变更，重新打开中央页面") }
            advancedWeb.cancel(); openAdvancedWeb(pending.target)
        } }
        connectionButton()
    }

    private fun beginBrowserLogin(durationMs: Long) {
        val origin = server; val expected = accessGeneration
        val verifier = android.util.Base64.encodeToString(ByteArray(32).also { java.security.SecureRandom().nextBytes(it) }, android.util.Base64.URL_SAFE or android.util.Base64.NO_WRAP or android.util.Base64.NO_PADDING)
        work(MoteI18n.text("正在连接中央…"), {
            val config = Settings(this).read()
            val (code, value) = HttpJson.post(origin + "/api/login/requests", org.json.JSONObject().put("serverUrl", origin).put("deviceId", Settings(this).deviceId)
                .put("deviceName", config.deviceName).put("platform", "android").put("challenge", SourceRules.hash(verifier)).put("durationMs", durationMs))
            check(code == 200); requireNotNull(value).getString("id")
        }) { id ->
            check(origin == server && expected == accessGeneration)
            browserLoginId = id; browserVerifier = verifier; browserGeneration = expected; browserDurationMs = durationMs
            startActivity(Intent(Intent.ACTION_VIEW, android.net.Uri.parse(origin + "/#/" + CentralPageRoutes.chat + "?loginRequest=" + id)))
        }
    }
    private fun pollBrowserLogin() {
        val id = browserLoginId ?: return; val verifier = browserVerifier ?: return; val origin = server; val expected = browserGeneration
        work(MoteI18n.text("正在验证令牌…"), {
            check(session.generation == expected) { MoteI18n.text("登录会话已变更，重新打开中央页面") }
            val (code, value) = HttpJson.post(origin + "/api/login/poll", org.json.JSONObject().put("id", id).put("verifier", verifier))
            if (code !in 200..299) { browserLoginId = null; browserVerifier = null; error(MoteI18n.text("登录会话已变更，重新打开中央页面")) }
            val result = requireNotNull(value)
            if (result.optBoolean("ready")) {
                session.signIn(origin, result.getString("token"), browserDurationMs, expected)
                runCatching { HttpJson.post(origin + "/api/login/ack", org.json.JSONObject().put("id", id).put("verifier", verifier)) }
            }
            if (result.optBoolean("ready")) CentralAccess.resolve(this)
            else { check(session.generation == expected) { MoteI18n.text("登录会话已变更，重新打开中央页面") }; null }
        }, allowSessionChange = true) { selected ->
            if (selected != null) { browserLoginId = null; browserVerifier = null; completeLogin(selected, origin, expected) }
            else if (resumed) handler.postDelayed({ if (resumed && browserLoginId == id) pollBrowserLogin() }, 1500)
        }
    }

    private fun cancelAdvancedWeb() = advancedWeb.cancel()
    private fun webAccess(selected: CentralAccess.Selection = CentralAccess.resolve(this)) = AdvancedWebAccess(selected.server, selected.generation, selected.client != null, Settings(this).read().authExpiresAt)
    private fun completeLogin(selected: CentralAccess.Selection, origin: String, generation: Long) {
        val target = advancedWeb.consumeLogin(origin, generation)
        applyAccess(selected)
        if (target != null && selected.server == origin && selected.client != null) openAdvancedWeb(target)
    }
    internal fun advancedWebLabel(target: AdvancedWebTarget): String = when (target) {
        is AdvancedWebTarget.Recording -> MoteI18n.text(when(target.tool) { AdvancedWebTarget.RecordingTool.SPEAKERS -> "说话人试听与命名"; AdvancedWebTarget.RecordingTool.COMPARE -> "原文对照"; AdvancedWebTarget.RecordingTool.RAW -> "查看原始转写" })
        is AdvancedWebTarget.Models -> MoteI18n.text("中心本机处理") + " · " + MoteI18n.text(if(target.preparation == AdvancedWebTarget.Preparation.AUDIO) "录音" else "图片") + if(target.preparation == AdvancedWebTarget.Preparation.OCR) " · OCR" else if(target.preparation == AdvancedWebTarget.Preparation.IMAGE) " · InternVL" else ""
        is AdvancedWebTarget.ChatAbout -> MoteI18n.text("回答")
        is AdvancedWebTarget.PluginPage -> target.label
    }
    internal fun openAdvancedWeb(target: AdvancedWebTarget) {
        val selected = CentralAccess.resolve(this); check(selected.server == server && server.isNotBlank()) { MoteI18n.text("登录会话已变更，重新打开中央页面") }
        val access = webAccess(selected); val visit = advancedWeb.begin(access, target, readVisit())
        work(MoteI18n.text("正在连接中央…"), {
            AdvancedWebNavigation.prepare(target, access, { webAccess() }, visit) {
                val request = org.json.JSONObject(); if (access.expiresAt > 0) request.put("expiresAt", access.expiresAt)
                requireNotNull(selected.client).post("/api/login/ticket", request)
            }
        }, allowSessionChange = true) { result -> when(result) {
            is AdvancedWebResult.Ready -> result.launch({ webAccess() }, visit) { url ->
                advancedWeb.cancel()
                CentralPluginWebActivity.launch(activity, target.hash(), advancedWebLabel(target), url)
            }
            is AdvancedWebResult.LoginRequired -> {
                check(visit() && webAccess() == result.access) { MoteI18n.text("登录会话已变更，重新打开中央页面") }
                advancedWeb.retain(result, visit); applyAccess(CentralAccess.resolve(this))
            }
        } }
    }

    internal fun text(value: String, role: NativeFontRole = NativeFontRole.BODY, parent: LinearLayout = body): TextView = TextView(this).apply {
        text = value; MoteUi.type(this, role); MoteUi.textColor(this, NativeColorRole.INK); setTextIsSelectable(true); setPadding(0, moteDp(8), 0, moteDp(8))
    }.also(parent::addView)
    internal fun text(value: String, size: Float, parent: LinearLayout = body): TextView = TextView(this).apply {
        text = value; MoteUi.type(this, size.toInt()); MoteUi.textColor(this, NativeColorRole.INK); setTextIsSelectable(true); setPadding(0, moteDp(8), 0, moteDp(8))
    }.also(parent::addView)
    internal fun button(label: String, primary: Boolean = false, parent: LinearLayout = body, action: () -> Unit): Button = MoteUi.button(Button(this).apply {
        text = label; setOnClickListener { if (!task.busy) runCatching { action(); MoteUi.styleSelects(body) }.onFailure { notice(it.message ?: MoteI18n.text("操作失败")) } }
    }, primary).also { parent.addView(it, LinearLayout.LayoutParams(-1, -2).apply { bottomMargin = moteDp(8) }) }
    internal fun field(label: String, value: String = "", multiline: Boolean = false, password: Boolean = false, parent: LinearLayout = body): EditText {
        text(label, NativeFontRole.SUPPORT, parent)
        return MoteUi.field(EditText(this).apply {
            hint = label; contentDescription = label; setText(value); isSaveEnabled = false
            MoteUi.textInput(this, InputType.TYPE_CLASS_TEXT or if (password) InputType.TYPE_TEXT_VARIATION_PASSWORD else InputType.TYPE_TEXT_FLAG_CAP_SENTENCES, multiline)
        }).also { parent.addView(it, LinearLayout.LayoutParams(-1, -2).apply { bottomMargin = moteDp(MoteTheme.spaceInline) }) }
    }
    internal fun card(parent: LinearLayout = body): LinearLayout = LinearLayout(this).apply {
        orientation = LinearLayout.VERTICAL; background = MoteUi.shape(this@CentralContent, NativeColorRole.SURFACE)
        setPadding(moteDp(14), moteDp(10), moteDp(14), moteDp(10))
    }.also { parent.addView(it, LinearLayout.LayoutParams(-1, -2).apply { bottomMargin = moteDp(12) }) }
    internal fun selectRow(title: String, subtitle: String, parent: LinearLayout, action: () -> Unit): LinearLayout = LinearLayout(this).apply {
        orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL; minimumHeight = moteDp(64)
        setPadding(moteDp(14), moteDp(10), moteDp(14), moteDp(10))
        background = MoteUi.clickable(this@CentralContent, NativeColorRole.SURFACE)
        isFocusable = true; contentDescription = title + ". " + subtitle
        val copy = LinearLayout(this@CentralContent).apply { orientation = LinearLayout.VERTICAL }
        copy.addView(TextView(this@CentralContent).apply { text = title; MoteUi.type(this, NativeFontRole.ROW, medium = true); MoteUi.textColor(this, NativeColorRole.INK); maxLines = 2 })
        copy.addView(TextView(this@CentralContent).apply {
            text = subtitle; MoteUi.type(this, NativeFontRole.SUPPORT); MoteUi.textColor(this, NativeColorRole.MUTED); maxLines = 1; ellipsize = android.text.TextUtils.TruncateAt.END
            setPadding(0, moteDp(4), 0, 0)
        })
        addView(copy, LinearLayout.LayoutParams(0, -2, 1f))
        addView(MoteComponents.icon(this@CentralContent, MoteGlyph.CHEV, NativeColorRole.ACCENT, 20),
            LinearLayout.LayoutParams(moteDp(20), moteDp(20)))
        setOnClickListener { if (!task.busy) runCatching { action(); MoteUi.styleSelects(body) }.onFailure { notice(it.message ?: MoteI18n.text("操作失败")) } }
    }.also { parent.addView(it, LinearLayout.LayoutParams(-1, -2).apply { bottomMargin = moteDp(4) }) }
    internal fun disclosure(label: String, parent: LinearLayout = body, eager: Boolean = false, build: (LinearLayout) -> Unit): LinearLayout {
        val section = card(parent)
        val content = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; visibility = View.GONE }
        var built = false
        fun ensure() { if (!built) { build(content); built = true } }
        if (eager) ensure()
        button(label, parent = section) {
            ensure()
            content.visibility = if (content.visibility == View.VISIBLE) View.GONE else View.VISIBLE
        }.apply {
            tag = "disclosure:$label"
            moteGlyph(MoteGlyph.CHEV, NativeColorRole.MUTED)
            contentDescription = label; accessibilityLiveRegion = View.ACCESSIBILITY_LIVE_REGION_POLITE
        }
        section.addView(content)
        return section
    }
    internal fun notice(message: String) {
        status.text = message
        status.visibility = if (message.isBlank()) View.GONE else View.VISIBLE
    }
    /** A refused deep link is stated once on the page it did not open. The
     * notice is consumed so activity recreation does not repeat it. */
    private var linkNotice: String? = null
    internal fun takeLinkNotice() {
        val key = activity.intent.getStringExtra("linkNotice") ?: return
        activity.intent.removeExtra("linkNotice")
        linkNotice = MoteI18n.text(key)
        notice(linkNotice!!)
    }
    internal fun enterDetail() { handler.removeCallbacks(refreshProjection); cancelRefresh(); cancelAdvancedWeb(); clearAssistantTabAction(); backButton.visibility = View.VISIBLE; revision++; pending.clear(); workPolling.stop(); handler.removeCallbacks(refreshRun); composer.removeAllViews(); composer.visibility = View.GONE }
    internal fun requestFailure(error: Throwable, generation: Long = accessGeneration) {
        if (page == "ask" && error is CentralFailure && error.status in setOf(401, 403) && generation == accessGeneration) {
            retireChatReceipts()
            connectionStamp?.let(NativeAskPlugin::withdrawHome)
        }
        val offline = page == "ask" && networkFailure(error)
        // The composer's own notice already says what happened; a raw transport
        // message from the platform is not an authored interface string.
        notice(if (offline) "" else (if(page=="ask")screens?.askFailurePresentation(error) else null) ?: error.centralReadMessage(MoteI18n.text("操作失败")))
        if (offline) screens?.showOffline()
        if (client == null && body.childCount == 0) {
            button(MoteI18n.text("重试")) { recreate() }; connectionButton()
        }
        if (error is CentralFailure && credentialRejected(error.status, error.code)) {
            work(MoteI18n.text("正在退出登录…"), { session.signOut(generation); CentralAccess.resolve(this) }, allowSessionChange = true) { selected -> applyAccess(selected); notice(error.message.orEmpty()) }
        } else {
            handler.removeCallbacks(refreshLogin); handler.post(refreshLogin)
            if (page == "ask") scheduleAskPoll(5000)
        }
    }
    /** The composer's retry banner owns this route, not a second connection screen. */
    private fun networkFailure(error: Throwable): Boolean {
        var value: Throwable? = error
        val seen = java.util.Collections.newSetFromMap(java.util.IdentityHashMap<Throwable, Boolean>())
        while (value != null && seen.add(value)) {
            if (value is java.io.IOException) return true
            value = value.cause
        }
        return false
    }
    internal fun retryAsk() { screens?.clearOffline(); navigate("ask") }
    internal fun scrollToText(target: TextView, offset: Int) {
        scroll.post {
            val layout = target.layout ?: return@post
            val line = layout.getLineForOffset(offset.coerceIn(0, target.text.length))
            scroll.scrollTo(0, (target.top + layout.getLineTop(line)).coerceAtLeast(0))
        }
    }
    internal fun scheduleAskPoll(delay: Long = 1500) { handler.removeCallbacks(refreshRun); if (resumed && page == "ask") handler.postDelayed(refreshRun, delay) }
    internal fun scheduleMemoryTopicsPoll() { handler.removeCallbacks(refreshRun); if (resumed && !eventsOnline && page == "memories") handler.postDelayed(refreshRun, 5000) }
    internal fun scheduleActivityPoll(delay: Long = 3000) { if (!eventsOnline) workPolling.rearm(delay) }
    internal fun scheduleInsightPoll(delay: Long = 5000) { if (!eventsOnline || delay < 5000) workPolling.rearm(delay) }
    private data class WorkValue<T>(val value: T, val generation: Long)
    internal fun <T> work(label: String, job: (UiTask.Progress) -> T, done: (T) -> Unit) = work(label, job, false, done)
    private fun <T> work(label: String, job: (UiTask.Progress) -> T, allowSessionChange: Boolean, done: (T) -> Unit) {
        if (task.busy) { pending.add(revision to { work(label, job, allowSessionChange, done) }); return }
        val version = revision
        val foreground = foregroundRevision
        val generation = accessGeneration
        val origin = server
        val authenticated = client != null
        val inputs = mutableListOf<View>()
        fun lock(view: View) {
            if (view is EditText || view is Spinner || view is CompoundButton) { if (view.isEnabled) { inputs.add(view); view.isEnabled = false } }
            if (view is android.view.ViewGroup) for (i in 0 until view.childCount) lock(view.getChildAt(i))
        }; lock(body)
        // A page still waiting for its first content shows quiet rows instead of a sentence; work on a
        // filled page runs a thin line, and words appear only for reported progress or slow work.
        placeholder = if (body.childCount == 0) MoteComponents.skeleton(this, label).also(body::addView) else null
        val line = if (placeholder == null && label.isNotBlank()) MoteComponents.loadingLine(this, label).also {
            if (foreground == foregroundRevision && resumed) notice("")
            busyLine.addView(it, android.widget.FrameLayout.LayoutParams(-1, -1))
        } else null
        val started = android.os.SystemClock.elapsedRealtime()
        task.start(label, { message ->
            val worded = !message.startsWith(label) || android.os.SystemClock.elapsedRealtime() - started >= MoteComponents.SLOW_WORK_MS
            if (line != null && worded && foreground == foregroundRevision && resumed) notice(message)
        }, { progress ->
            val before = CentralAccess.resolve(this)
            check(allowSessionChange || generation < 0 || before.generation == generation) { MoteI18n.text("登录会话已变更，重新打开中央页面") }
            check(allowSessionChange || !authenticated || before.client != null && before.server == origin) { MoteI18n.text("登录会话已变更，重新打开中央页面") }
            val value = job(progress)
            val after = CentralAccess.resolve(this)
            check(allowSessionChange || after.generation == before.generation) { MoteI18n.text("登录会话已变更，重新打开中央页面") }
            check(allowSessionChange || !authenticated || after.client != null && after.server == origin) { MoteI18n.text("登录会话已变更，重新打开中央页面") }
            check(value !is CentralAccess.Selection || value.generation == after.generation && (value.client == null) == (after.client == null)) { MoteI18n.text("登录会话已变更，重新打开中央页面") }
            WorkValue(value, after.generation)
        }) { result ->
            placeholder?.let { (it.parent as? android.view.ViewGroup)?.removeView(it) }
            placeholder = null
            line?.let(busyLine::removeView)
            inputs.forEach { it.isEnabled = true }
            // Pausing invalidates a successful paint, but it cannot undo a refusal.
            val refusal = result.exceptionOrNull() as? CentralFailure
            if (page == "ask" && authenticated && version == revision && generation == accessGeneration &&
                foreground != foregroundRevision && refusal?.status in setOf(401, 403)) {
                retireChatReceipts()
                connectionStamp?.let(NativeAskPlugin::withdrawHome)
            }
            if (version == revision && foreground == foregroundRevision && resumed && !isDestroyed && !isFinishing) {
                // A Settings commit can land after the worker's final check but before delivery.
                if (authenticated && !allowSessionChange && (connectionStamp != Settings(this).connectionGeneration() ||
                        accessExpiresAt > 0 && System.currentTimeMillis() >= accessExpiresAt)) {
                    dropPrivateContent()
                    applyAccess(CentralAccess.resolve(this))
                    return@start
                }
                result.onSuccess { completed ->
                    if (completed.generation >= accessGeneration) {
                        notice(""); runCatching { done(completed.value); MoteUi.styleSelects(body) }.onFailure { error -> notice(error.message ?: MoteI18n.text("操作失败")) }
                    }
                }
                    .onFailure { error ->
                        requestFailure(error, generation)
                    }
            }
            while (resumed && pending.isNotEmpty()) { val next = pending.removeFirst(); if (next.first == revision) { next.second.invoke(); break } }
            finishRefreshIfIdle()
        }
    }
    internal fun pickAttachment(chat: Boolean = false) {
        pickerOrigin = server; pickerChat = chat; pickerGeneration = accessGeneration
        val picker = Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType(if (chat) "image/*" else "*/*")
            .putExtra(Intent.EXTRA_MIME_TYPES, if (chat) arrayOf("image/png", "image/jpeg", "image/webp") else arrayOf("image/*", "audio/*"))
            .putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
        @Suppress("DEPRECATION") activity.startActivityForResult(picker, 71)
    }

    @Suppress("DEPRECATION")
    internal fun openChatEntry(entry: CapturePlugin.ChatEntry, attachImage: Boolean) {
        if (page != "ask") return
        if (entry == CapturePlugin.ChatEntry.IMAGE && attachImage && client != null) {
            pickAttachment(chat = true)
            return
        }
        chatCaptureConnection = connectionStamp
        val editor = entry.editor(activity)
        if (editor != null) activity.startActivityForResult(editor, CapturePlugin.CHAT_CAPTURE_RESULT)
        else activity.startActivityForResult(CapturePlugin.chatDocument(entry), CapturePlugin.CHAT_DOCUMENT_RESULT)
    }

    @Suppress("DEPRECATION")
    internal fun startChatSpeech() {
        val input = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH)
            .putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
            .putExtra(RecognizerIntent.EXTRA_PREFER_OFFLINE, true)
            .putExtra(RecognizerIntent.EXTRA_LANGUAGE, MoteI18n.locale().toLanguageTag())
        speechOrigin = server; speechGeneration = accessGeneration; speechText = null
        try { activity.startActivityForResult(input, CHAT_SPEECH_RESULT) }
        catch (_: android.content.ActivityNotFoundException) { notice(MoteI18n.text("语音输入不可用")) }
    }

    internal fun applyChatSpeech(field: EditText) {
        val text = speechText ?: return
        speechText = null
        if (speechOrigin != server || speechGeneration != accessGeneration || !field.isEnabled) return
        val start = field.selectionStart.takeIf { it >= 0 } ?: field.length()
        val end = field.selectionEnd.takeIf { it >= 0 } ?: start
        field.text.replace(minOf(start, end), maxOf(start, end), text)
    }

    internal fun saveChatText(origin: String, text: String, done: () -> Unit) =
        work("", { NativeAskPlugin.localChat(this).save(origin, text) }, allowSessionChange = true) { done() }
    internal fun saveCentral(path: String, name: String, mime: String) {
        downloadPath = path; downloadOrigin = server; downloadGeneration = accessGeneration
        @Suppress("DEPRECATION") activity.startActivityForResult(Intent(Intent.ACTION_CREATE_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE)
            .setType(mime).putExtra(Intent.EXTRA_TITLE, name), 72)
    }
    internal fun pickImport() {
        pickerOrigin = server; pickerGeneration = accessGeneration
        pickerInstruction = screens?.importInstruction.orEmpty()
        @Suppress("DEPRECATION") activity.startActivityForResult(Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE)
            .setType("*/*"), 73)
    }
    fun activityResult(request: Int, result: Int, data: Intent?) {
        if (result != Activity.RESULT_OK || data == null) return
        if (!accessReady) { pendingResult = Triple(request, result, data); if (!resumed) resume(); return }
        if (request == CHAT_SPEECH_RESULT) {
            if (page == "ask" && speechOrigin == server && speechGeneration == accessGeneration) {
                speechText = data.getStringArrayListExtra(RecognizerIntent.EXTRA_RESULTS)?.firstOrNull()?.takeIf(String::isNotBlank)
                composer.findViewWithTag<EditText>("ask-input")?.let(::applyChatSpeech)
            }
            return
        }
        if (request == CapturePlugin.CHAT_DOCUMENT_RESULT) {
            val uri = data.data?.takeIf { it.scheme == "content" } ?: return
            @Suppress("DEPRECATION")
            activity.startActivityForResult(CapturePlugin.sharedChatDocument(this, uri), CapturePlugin.CHAT_CAPTURE_RESULT)
            return
        }
        if (request == CapturePlugin.CHAT_CAPTURE_RESULT) {
            val id = data.getStringExtra("recordId")?.let(MoteLink::uuidId) ?: return
            val stamp = chatCaptureConnection ?: return
            if (stamp != connectionStamp || client == null) return
            work("", {
                val record = recordDraftStore().record(id) ?: return@work false
                if (stamp != Settings(this).connectionGeneration() || record.getString("server") != server) return@work false
                NativeAskPlugin.localChat(this).rememberCapture(id, record.getString("server"), System.currentTimeMillis(), stamp)
                true
            }) { saved ->
                if (saved && page == "ask" && client != null) screens?.refreshChatCaptures()
            }
            return
        }
        if (request == 72) {
            val uri = data.data ?: return; val path = downloadPath ?: return
            val origin = downloadOrigin; val generation = downloadGeneration; downloadPath = null
            work(MoteI18n.text("正在导出中央资料…"), {
                val selected = CentralAccess.resolve(this)
                check(selected.server == origin && session.generation == generation) { MoteI18n.text("登录会话已变更，重新打开中央页面") }
                val api = requireNotNull(selected.client)
                requireNotNull(contentResolver.openOutputStream(uri, "wt")).use { api.download(path, it) }
            }) { notice(MoteI18n.text("资料已导出")) }; return
        }
        if (request !in setOf(71, 73)) return
        val origin = pickerOrigin; val chat = pickerChat; pickerOrigin = null
        val uris = data.clipData?.let { clip -> (0 until clip.itemCount).map { clip.getItemAt(it).uri } } ?: listOfNotNull(data.data)
        if (origin != server || client == null || pickerGeneration != accessGeneration) { notice(MoteI18n.text("登录会话已变更，重新打开中央页面")); return }
        if (request == 73) uris.firstOrNull()?.let { screens?.importInstruction = pickerInstruction; screens?.importFile(it) }
        else screens?.addAttachments(uris, chat)
    }

    companion object {
        private const val CHAT_SPEECH_RESULT = 76

        internal fun handlesActivityResult(request: Int): Boolean = request in 71..CHAT_SPEECH_RESULT
    }
}
