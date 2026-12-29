package dev.mote.collector

import android.Manifest
import android.app.AlertDialog
import android.app.Dialog
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.drawable.ColorDrawable
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.text.InputType
import android.view.Gravity
import android.view.View
import android.view.WindowManager
import android.widget.*
import dev.mote.collector.plugins.CapturePlugin
import dev.mote.collector.plugins.SourceProviderPlugin
import dev.mote.collector.plugins.SourceSnapshot
import dev.mote.collector.meeting.MeetingRecordingActivity
import dev.mote.collector.meeting.meetingRecordings
import dev.mote.collector.ui.MoteComponents
import dev.mote.collector.ui.MoteGlyph
import dev.mote.collector.ui.MoteIconButtonStyle
import java.util.concurrent.Executors

/** Native opt-in connection UI. No calendar query occurs before the user requests a connection. */
class SourcesActivity : MoteActivity() {
    private lateinit var list: LinearLayout
    private var detailSourceId: String? = null
    private var sourceKind: String? = null
    private var renderedSignature: String? = null
    private var localOffset = 0
    private var savedScrollY = 0
    private var pageScroll: ScrollView? = null
    private val localPageSize = 20
    private val worker = Executors.newSingleThreadExecutor()
    private val task by lazy { UiTask(this, worker, ownsExecutor = false) }
    private val owner by lazy { SourceProviderPlugin.owner(this) }
    private lateinit var operationStatusView: TextView
    /** Blank status lines must not reserve the gap above the overview title. */
    private var operationStatus: String
        get() = operationStatusView.text.toString()
        set(value) {
            operationStatusView.text = value
            operationStatusView.visibility = if (value.isBlank()) View.GONE else View.VISIBLE
        }
    /** UiTask progress on the overview status line, shown as soon as the work starts. */
    private fun statusProgress(read: Boolean = true): (String) -> Unit = MoteComponents.progress(operationStatusView, read).let { show ->
        { message -> operationStatusView.visibility = View.VISIBLE; show(message) }
    }
    private var rendering = false
    private var applyingSwitch = false
    private lateinit var screenSwitch: MoteComponents.MoteSwitch
    private lateinit var screenFix: View
    private lateinit var sendSwitch: MoteComponents.MoteSwitch
    private var editingSource: LocalSource? = null
    private val draftControls = linkedMapOf<String, android.view.View>()
    private data class Draft(val source: LocalSource, val values: Map<String, String>, val newSource: Boolean)
    private var editingNewSource = false
    private var restoringDraft: Draft? = null
    private val handler = Handler(Looper.getMainLooper())
    private val refresh = object : Runnable { override fun run() { render(); handler.postDelayed(this, 2500) } }
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState); window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        restoringDraft = lastNonConfigurationInstance as? Draft
        detailSourceId = intent.getStringExtra("detailSourceId")
        sourceKind = intent.getStringExtra("kind")?.takeIf { it in setOf("local-files", "local-calendar", MediaAlbumSources.KIND) }
        localOffset = savedInstanceState?.getInt("localOffset") ?: 0
        savedScrollY = savedInstanceState?.getInt("scrollY", 0) ?: 0
        val overviewPage = detailSourceId == null && sourceKind == null
        val content = moteDetailPage(
            title = MoteI18n.text(when {
                detailSourceId != null -> "来源详情"
                sourceKind == "local-files" -> "同步文件夹"
                sourceKind == MediaAlbumSources.KIND -> "截屏与相册"
                sourceKind == "local-calendar" -> "本机日历"
                else -> ""
            }),
            maxWidthDp = if (overviewPage) AdaptiveWindowState.WIDE_OVERVIEW_MAX_WIDTH_DP else AdaptiveWindowState.DEFAULT_READABLE_MAX_WIDTH_DP,
            avoidVerticalHinge = !overviewPage,
        )
        pageScroll = content.parent as? ScrollView
        content.setPadding(moteDp(16), moteDp(if (overviewPage) 0 else MoteTheme.spaceItem), moteDp(16), moteDp(MoteTheme.spaceGroup))
        operationStatusView = SecondaryUi.text(content, "", muted = true).apply { visibility = View.GONE; accessibilityLiveRegion = android.view.View.ACCESSIBILITY_LIVE_REGION_POLITE }
        list = SecondaryUi.column(content)
        MoteUi.styleTree(content)
        if (restoringDraft != null) edit(restoringDraft!!.source, restoringDraft!!.newSource)
        else if (savedInstanceState == null) {
            intent.getStringExtra("addAction")?.takeIf { it in setOf("FILE", "FOLDER") }?.let { action ->
                startActivity(Intent(this, FileTaskActivity::class.java).putExtra("addAction", action)); finish()
            }
            if (intent.getBooleanExtra("addCalendar", false)) connectCalendar()
            if (intent.getBooleanExtra("addAlbum", false)) connectAlbums()
            intent.getStringExtra("sourceId")?.let { id ->
                task.start(MoteI18n.text("正在读取来源…"), statusProgress(), { owner.source(id) }) { result -> result.getOrNull()?.let { edit(it) } }
            }
        }
    }
    @Deprecated("Native in-memory configuration retention") override fun onRetainNonConfigurationInstance(): Any? = editingSource?.let { source ->
        Draft(source, draftControls.mapValues { (_, view) -> when (view) { is CheckBox -> view.isChecked.toString(); is Spinner -> view.selectedItemPosition.toString(); is EditText -> view.text.toString(); else -> "" } }, editingNewSource)
    }
    override fun onSaveInstanceState(state: Bundle) {
        state.putInt("localOffset", localOffset)
        pageScroll?.let { state.putInt("scrollY", it.scrollY) }
        super.onSaveInstanceState(state)
    }
    override fun onResume() {
        super.onResume()
        handler.post(refresh)
        if (!worker.isShutdown) worker.execute {
            runCatching {
                val access = MediaAlbumPermissions.accessLevel(applicationContext)
                if (owner.sources().any { it.enabled && it.kind == MediaAlbumSources.KIND } && access != MediaAccessLevel.DENIED) {
                    if (access == MediaAccessLevel.PARTIAL_USER_SELECTED) {
                        MediaAlbumSources.requestFullReconciliation(applicationContext)
                    }
                    owner.schedule()
                }
            }
        }
    }
    override fun onPause() { handler.removeCallbacks(refresh); super.onPause() }
    override fun onDestroy() {
        worker.shutdown(); super.onDestroy()
    }
    private fun render() {
        if (isDestroyed || !::list.isInitialized || rendering || worker.isShutdown) return
        rendering = true
        worker.execute {
            val overview = if (detailSourceId == null && sourceKind == null) runCatching {
                owner.reconcileAuthorization()
                loadOverview()
            } else null
            val rows = if (overview == null) runCatching {
                owner.reconcileAuthorization()
                owner.snapshots(detailSourceId, localOffset, localPageSize).filter { sourceKind == null || it.source.kind == sourceKind }.map { snapshot ->
                    val source = snapshot.source
                    val state = snapshot.state
                    val pending = snapshot.pending
                    val fileProgress = snapshot.progress
                    val transferring = fileProgress != null && fileProgress.count(FileSyncPhase.UPLOADING) + fileProgress.count(FileSyncPhase.PREPARING) > 0
                    val status = if (transferring) MoteI18n.text("正在同步来源记录") else when (state.optString("status")) {
                        "permission" -> MoteI18n.text("权限丢失，重新授权"); "paused" -> MoteI18n.text("中央已暂停，在中央恢复后重试"); "provider" -> MoteI18n.text("提供者不可用或缓存已满；保留旧快照，稍后重试")
                        "context-conflict" -> MoteI18n.text("资料说明与中央版本冲突，打开设置处理，文件保留待发。"); "context-http" -> MoteI18n.text("资料说明尚未获中央确认；检查连接或升级中央，文件保留待发。");
                        "consent" -> MoteI18n.text("当前同步协议不支持提取后删除原件。此来源未上传，请选择仅引用或原件归档。"); "offline" -> MoteI18n.text("等待网络/节点恢复"); "http", "ack" -> MoteI18n.text("节点未确认，原版本保留待发"); "synced" -> if (source.kind in setOf("local-files", MediaAlbumSources.KIND) && source.retention != "archive") MoteI18n.text("文件已接收。处理与可搜索状态在资料库查看") else MoteI18n.text("已同步"); "partial" -> MoteI18n.text("扫描不完整"); "scanned" -> MoteI18n.text("已扫描，等待发送"); else -> MoteI18n.text("等待首次扫描")
                    }
                    val syncState = when { !source.enabled -> "paused"; !Settings(this).read().hasSyncConnection() -> "unconfigured"; state.optString("status") in setOf("permission", "consent", "context-conflict") -> "blocked"; state.optString("status") == "paused" -> "paused"; transferring -> "uploading"; state.optString("status") in setOf("offline", "http", "ack", "provider", "context-http") -> "error"; pending > 0 || source.contextDirty -> "waiting"; else -> "idle" }
                    val facts = NativeStatus.project(org.json.JSONObject().put("pending", pending).put("lastAcknowledgedAt", state.opt("lastAcknowledgedAt") ?: org.json.JSONObject.NULL).put("syncState", syncState)
                        .put("errorCode", if (state.optString("status") == "permission") "permission_required" else if (state.optString("status") == "provider") "source_unavailable" else org.json.JSONObject.NULL)
                        .put("scanComplete", state.opt("scanComplete") ?: org.json.JSONObject.NULL).put("skipped", state.opt("skipped") ?: org.json.JSONObject.NULL))
                    val summary = if (source.tree && source.binaryFiles()) listOf(
                        LocalContentPresentation.folderStatus(applicationContext, source),
                        MoteI18n.text("文件") + " · " + when (source.retention) { "reference" -> MoteI18n.text("仅文件目录"); "archive" -> MoteI18n.text("原件归档"); else -> MoteI18n.text("中央提取正文，不保留原件（暂不可用）") },
                        MoteI18n.text("最近扫描：{0}", state.optString("lastScan").ifBlank { MoteI18n.text("尚无") })
                    ).joinToString("\n") else MoteI18n.text("\n{0}\n{1} · {2} · {3}\n待发 {4} 个版本 · 最近扫描 {5}\n{6}", source.name, if (source.kind == "local-calendar") MoteI18n.text("日历") else MoteI18n.text("文件"), when (source.retention) { "reference" -> MoteI18n.text("仅文件目录"); "archive" -> MoteI18n.text("原件归档"); else -> if (source.kind == "local-files") MoteI18n.text("中央提取正文，不保留原件（暂不可用）") else MoteI18n.text("内容快照") }, if (source.enabled) status else MoteI18n.text("本机已停用"), pending, state.optString("lastScan", MoteI18n.text("尚无")), if (state.has("scanComplete") && !state.optBoolean("scanComplete")) MoteI18n.text("本次扫描未完整：跳过 {0} 项；没有推断这些项已删除。", state.optInt("skipped")) else "") + "\n" + NativeStatus.summary(facts)
                    val presentationStatus = when {
                        !source.enabled -> MoteI18n.text("已暂停")
                        state.optString("status") in setOf("permission", "paused", "provider", "context-conflict", "context-http", "consent", "offline", "http", "ack", "partial") -> status
                        !Settings(this).read().hasSyncConnection() -> MoteI18n.text("仅保存在本机 · 连接节点后可同步")
                        else -> status
                    }
                    SourceRow(source, summary, presentationStatus, snapshot.local, snapshot.localTotal, snapshot.contextConflict)
                }
            } else null
            runOnUiThread {
                rendering = false
                if (isDestroyed || isFinishing) return@runOnUiThread
                if (overview != null) {
                    val value = overview.getOrNull()
                    val signature = value?.signature ?: "error"
                    if (signature == renderedSignature) return@runOnUiThread
                    renderedSignature = signature
                    list.removeAllViews()
                    if (value == null) SecondaryUi.text(list, MoteI18n.text("来源配置不可读；保留应用数据，检查存储状态"))
                    else showOverview(value)
                    if (savedScrollY > 0) {
                        val y = savedScrollY
                        savedScrollY = 0
                        pageScroll?.post { pageScroll?.scrollTo(0, y) }
                    }
                } else {
                    val signature = rows!!.getOrNull()?.joinToString { row -> row.source.json().toString() + row.summary + row.presentationStatus + row.local.joinToString() + row.localTotal + row.contextConflict }
                    if (signature != null && signature == renderedSignature) return@runOnUiThread
                    renderedSignature = signature
                    list.removeAllViews()
                    if (rows.isFailure) SecondaryUi.text(list, MoteI18n.text("来源配置不可读；保留应用数据，检查存储状态"))
                    else {
                        if (sourceKind == MediaAlbumSources.KIND) {
                            val access = MediaAlbumPermissions.accessLevel(this)
                            if (access == MediaAccessLevel.PARTIAL_USER_SELECTED) {
                                val banner = SecondaryUi.column(list, card = true)
                                SecondaryUi.text(banner, MoteI18n.text("当前仅授权访问部分照片，无法保证自动同步全部新增截屏或相册图片；改授全部照片权限以保持完整同步。"))
                                SecondaryUi.action(banner, MoteI18n.text("授权全部照片访问")) {
                                    requestPermissions(MediaAlbumPermissions.requiredPermissions(), 302)
                                }
                            }
                            SecondaryUi.action(list, MoteI18n.text("选择截屏或相册")) { connectAlbums() }
                            SecondaryUi.text(list, MoteI18n.text("相册同步只读取图片并复用文件同步队列，不删除手机原图；若已启用上传隐私审查，新增图片同步前同样会走审查。"), muted = true)
                        }
                        if (sourceKind == "local-files") {
                            SecondaryUi.text(list, MoteI18n.text("自定义文件夹通过系统 SAF 文件选择器授权，受系统目录限制（部分受保护目录不可选）；普通截屏与相册推荐使用“截屏与相册”同步。"), muted = true)
                        }
                        if (rows.getOrThrow().isEmpty()) SecondaryUi.text(list, MoteI18n.text(if (detailSourceId == null) "尚未连接来源。权限只在点击连接时申请。" else "所选文件不可用"), muted = true)
                        for (row in rows.getOrThrow()) {
                            val source = row.source
                            if (detailSourceId != null) showSourceDetail(row)
                            else SecondaryUi.row(list, source.name, row.summary.removePrefix("\n${source.name}\n").lineSequence().filter { it.isNotBlank() }.take(2).joinToString("\n")) {
                                startActivity(Intent(this, SourcesActivity::class.java).putExtra("detailSourceId", source.id))
                            }.tag = "source:${source.id}"
                        }
                    }
                }
                MoteUi.styleTree(list)
            }
        }
    }

    private data class Overview(
        val rows: List<CaptureSyncPresentation.SourceRow>, val send: CaptureSyncPresentation.SendView,
        val phoneSync: PhoneSyncView,
        val sendMethod: String, val sendPaused: Boolean, val storageText: String,
        val switches: ManageMenuState,
        val config: CaptureSyncPresentation.ConfigOverview,
    ) { val signature get() = rows.toString() + send.toString() + phoneSync.toString() + sendMethod + sendPaused + storageText + switches + config }

    private fun loadOverview(): Overview {
        val settings = Settings(this)
        val config = settings.read()
        val local = LocalStatusProducer.get(this).state.value
        val latest = runCatching { queue().latestCapturedAt() }.getOrDefault(emptyMap())
        fun lastAt(vararg sources: String) = sources.mapNotNull { latest[it] }.maxOrNull()
        val snapshots = owner.snapshots(null, 0, 1)
        fun facts(snapshot: SourceSnapshot) = CaptureSyncPresentation.SourceFacts(snapshot.source.id, snapshot.source.enabled,
            snapshot.state.optString("status"), snapshot.state.optString("lastScan"))
        val projection = config.effectiveMode() == "projection"
        val screenLive = config.screenCollectionEnabled && (if (projection) ProjectionService.running else CaptureAccessibilityService.connected)
        val observationSelected = config.notificationCollectionEnabled || config.deviceEventCollectionEnabled
        val mediaSelected = config.mediaCollectionEnabled && config.metadataEnabled
        val notifyPermission = MediaCollection.permissionAllowed(this)
        val usagePermission = ForegroundApps.usageAllowed(this)
        val albumSources = snapshots.filter { it.source.kind == MediaAlbumSources.KIND }
        val albumAccess = MediaAlbumPermissions.accessLevel(this)
        val missingPermissions = listOf(
            settings.enabled && config.screenCollectionEnabled && !screenLive,
            settings.enabled && (observationSelected || mediaSelected) && !notifyPermission,
            settings.enabled && config.durationCollectionEnabled && !usagePermission,
            albumSources.any { it.source.enabled } && albumAccess != MediaAccessLevel.FULL,
        ).count { it }
        val meetingSessions = applicationContext.meetingRecordings().sessions()
        val meetingLast = meetingSessions.maxByOrNull { it.startedAt }?.startedAt
        val rows = CaptureSyncPresentation.sources(
            screen = CaptureSyncPresentation.KindFacts(present = config.screenCollectionEnabled,
                needsAction = settings.enabled && config.screenCollectionEnabled && !screenLive,
                paused = !settings.enabled, lastAt = lastAt("screen", "activity", "ui_page")),
            meeting = CaptureSyncPresentation.KindFacts(present = true, lastAt = meetingLast),
            observations = CaptureSyncPresentation.KindFacts(present = observationSelected,
                needsAction = settings.enabled && observationSelected && !notifyPermission,
                paused = !settings.enabled, lastAt = lastAt("notification", "device_event")),
            media = CaptureSyncPresentation.KindFacts(present = mediaSelected,
                needsAction = settings.enabled && mediaSelected && !notifyPermission,
                paused = !settings.enabled, lastAt = latest["media"]),
            files = snapshots.filter { it.source.kind == "local-files" }.map(::facts),
            calendars = snapshots.filter { it.source.kind == "local-calendar" }.map(::facts),
            albums = albumSources.map(::facts))
        val facts = PhoneSyncPresentation.readFacts(this, local)
        val send = CaptureSyncPresentation.send(facts.server, facts.connected, facts.sendPaused,
            facts.syncState, facts.pending, facts.lastAcknowledgedAt,
            manual = facts.manual, offline = facts.offline)
        val storageBytes = local.active?.diskBytes?.plus(local.quarantine?.diskBytes ?: 0)
        val configOverview = CaptureSyncPresentation.configOverview(
            config = config,
            oemFamily = OemKeepAliveGuide.detect(),
            missingPermissionCount = missingPermissions,
        )
        val phoneSync = PhoneSyncPresentation.project(facts)
        return Overview(rows, send, phoneSync, CaptureSyncPresentation.sendMethodLabel(config.syncMode, config.networkPolicy),
            config.syncPaused, CaptureSyncPresentation.storageLabel(storageBytes),
            ManageMenu.state(settings.enabled, config.screenCollectionEnabled, screenLive, config.syncPaused),
            configOverview)
    }

    private fun showOverview(overview: Overview) {
        fun addTo(group: LinearLayout, view: View, first: Boolean) {
            if (!first) group.addView(MoteComponents.divider(this))
            group.addView(view)
        }
        list.addView(TextView(this).apply {
            text = MoteI18n.text("采集与同步")
            MoteUi.type(this, NativeFontRole.TITLE_MOBILE); MoteUi.textColor(this, NativeColorRole.INK)
            setLineSpacing(0f, 1.25f)
            setPadding(moteDp(4), moteDp(2), moteDp(4), 0)
        }, LinearLayout.LayoutParams(-1, -2).apply { bottomMargin = moteDp(16) })
        val leftPane = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        val rightPane = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        // Variant A: surface live 4-stage sync status, always-accessible Sync Now, and Queue & History at the top.
        leftPane.addView(PhoneSyncUi.syncOverviewCard(
            context = this,
            state = overview.phoneSync,
            syncBusy = task.busy,
            onSyncNow = { requestSyncNow() },
            onTogglePause = { paused -> changeSendPause(paused) },
            onConnect = { openMoteLocalPage("CONNECTION") },
            onOpenQueue = { startActivity(Intent(this, SyncQueueActivity::class.java)) },
        ).apply { tag = "sources-sync-card" }, LinearLayout.LayoutParams(-1, -2).apply { bottomMargin = moteDp(20) })
        val switchGroup = MoteComponents.group(this)
        val screenTrailing = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL; isBaselineAligned = false
        }
        screenSwitch = MoteComponents.switch(this, overview.switches.screenOn, MoteI18n.text("屏幕采集")) { on -> changeScreen(on) }
            .apply { tag = "sources-screen-toggle" }
        screenFix = MoteComponents.smallButton(this, MoteI18n.text("处理")) { repairScreen() }
            .apply { tag = "sources-screen-action" }
        screenTrailing.addView(screenSwitch)
        screenTrailing.addView(screenFix)
        val trailing = CaptureSwitches.screenTrailing(overview.switches.screenPermission)
        screenSwitch.visibility = if (trailing == CaptureSwitches.ScreenTrailing.FIX) View.GONE else View.VISIBLE
        screenFix.visibility = if (trailing == CaptureSwitches.ScreenTrailing.FIX) View.VISIBLE else View.GONE
        addTo(switchGroup, MoteComponents.row(this, MoteGlyph.SCREEN, MoteI18n.text("屏幕采集"),
            subtitle = MoteI18n.text("等待采集权限").takeIf { overview.switches.screenPermission },
            subtitleColor = NativeColorRole.WARNING, trailing = screenTrailing, verticalPaddingDp = 0, iconSizeDp = 20)
            .apply { tag = "sources-screen" }, true)
        sendSwitch = MoteComponents.switch(this, overview.switches.sendOn, MoteI18n.text("发送")) { on -> changeSendPause(CaptureSwitches.sendPaused(on)) }
            .apply { tag = "sources-send-toggle" }
        addTo(switchGroup, MoteComponents.row(this, MoteGlyph.SEND, MoteI18n.text("发送"),
            trailing = sendSwitch, verticalPaddingDp = 0, iconSizeDp = 20).apply { tag = "sources-send" }, false)
        leftPane.addView(switchGroup, LinearLayout.LayoutParams(-1, -2).apply { bottomMargin = moteDp(24) })
        val sourcesGroup = MoteComponents.group(this)
        overview.rows.forEachIndexed { index, row ->
            val trailing = row.actionLabel?.let { label -> MoteComponents.smallButton(this, label) { handleSourceRow(row) } }
            val subtitle = if (row.kind == CaptureSyncPresentation.SourceKind.MEETING) {
                MoteI18n.text("麦克风 + 系统内录 · 区分于随手语音")
            } else null
            val view = MoteComponents.row(this, glyphFor(row.kind), row.title, subtitle = subtitle,
                value = row.detail.takeIf(String::isNotBlank),
                valueFont = NativeFontRole.BODY,
                valueColor = if (row.warn) NativeColorRole.WARNING else NativeColorRole.MUTED, trailing = trailing, iconSizeDp = 20) {
                if (row.actionLabel != null) handleSourceRow(row) else openSourceRow(row)
            }
            addTo(sourcesGroup, view, index == 0)
        }
        addTo(sourcesGroup, MoteComponents.row(this, MoteGlyph.PLUS, MoteI18n.text("添加来源"),
            titleColor = NativeColorRole.ACCENT, iconColor = NativeColorRole.ACCENT, chevron = false, iconSizeDp = 20) {
            showAddSheet(overview.rows.map { it.kind }.toSet())
        }.apply { tag = "sources-add" }, overview.rows.isEmpty())
        rightPane.addView(sourcesGroup, LinearLayout.LayoutParams(-1, -2))
        val configGroup = MoteComponents.group(this)
        addTo(configGroup, MoteComponents.row(this, MoteGlyph.SLIDERS, MoteI18n.text("采集引擎与独立来源"),
            subtitle = overview.config.engineSummary, iconSizeDp = 20) { openMoteLocalPage("CAPTURE_ENGINE") }
            .apply { tag = "sources-config-engine" }, true)
        addTo(configGroup, MoteComponents.row(this, MoteGlyph.LOCK, MoteI18n.text("按应用范围、规则与遮罩"),
            subtitle = overview.config.scopeSummary, iconSizeDp = 20) { openMoteLocalPage("PRIVACY") }
            .apply { tag = "sources-config-scope" }, false)
        addTo(configGroup, MoteComponents.row(this, MoteGlyph.PHOTO, MoteI18n.text("图像质量与去重"),
            subtitle = overview.config.processingSummary, iconSizeDp = 20) { openMoteLocalPage("PROCESSING") }
            .apply { tag = "sources-config-processing" }, false)
        addTo(configGroup, MoteComponents.row(this, MoteGlyph.GEAR, MoteI18n.text("权限与分机型保活"),
            subtitle = overview.config.permissionsSummary,
            subtitleColor = if (overview.config.permissionsWarn) NativeColorRole.WARNING else NativeColorRole.MUTED,
            iconSizeDp = 20) { openMoteLocalPage("PERMISSIONS") }
            .apply { tag = "sources-config-permissions" }, false)
        rightPane.addView(configGroup, LinearLayout.LayoutParams(-1, -2).apply { topMargin = moteDp(24) })
        val sendGroup = MoteComponents.group(this)
        sendGroup.addView(MoteComponents.row(this, MoteGlyph.SEND, overview.send.host, subtitle = overview.send.text,
            subtitleColor = if (overview.send.warn) NativeColorRole.WARNING else NativeColorRole.MUTED, iconSizeDp = 20,
            trailing = overview.send.actionLabel?.let { label -> MoteComponents.smallButton(this, label) { sendAction(overview.send) } }))
        sendGroup.addView(MoteComponents.divider(this))
        sendGroup.addView(MoteComponents.row(this, MoteGlyph.CLOCK, MoteI18n.text("发送方式"), value = overview.sendMethod,
            valueFont = NativeFontRole.BODY, iconSizeDp = 20) { showSendMethod() })
        sendGroup.addView(MoteComponents.divider(this))
        sendGroup.addView(MoteComponents.row(this, MoteGlyph.PAUSE, MoteI18n.text("暂停发送"),
            iconSizeDp = 20, trailing = MoteComponents.switch(this, overview.sendPaused, MoteI18n.text("暂停发送")) { changeSendPause(it) }))
        leftPane.addView(sendGroup, LinearLayout.LayoutParams(-1, -2).apply { bottomMargin = moteDp(24) })
        val storageGroup = MoteComponents.group(this)
        storageGroup.addView(MoteComponents.row(this, MoteGlyph.DISK, MoteI18n.text("本机存储"),
            value = overview.storageText.takeIf(String::isNotBlank), valueFont = NativeFontRole.BODY, iconSizeDp = 20) { openMoteLocalPage("STORAGE") })
        storageGroup.addView(MoteComponents.divider(this))
        storageGroup.addView(MoteComponents.row(this, MoteGlyph.GLOBE, MoteI18n.text("中央高级设置"),
            subtitle = MoteI18n.text("模型、连接器与云端策略在中央设置"), iconSizeDp = 20,
            trailing = MoteComponents.icon(this, MoteGlyph.EXTERNAL, NativeColorRole.MUTED, 16)) {
            startActivity(Intent(this, CentralActivity::class.java).putExtra("page", "settings"))
        }.apply { tag = "sources-central-settings" })
        rightPane.addView(storageGroup, LinearLayout.LayoutParams(-1, -2).apply { topMargin = moteDp(24) })
        list.addView(AdaptiveTwoPaneLayout(
            context = this,
            primary = leftPane,
            secondary = rightPane,
            minPaneDp = 300,
            primaryWeight = 0.48f,
            maxTotalWidthDp = AdaptiveWindowState.WIDE_OVERVIEW_MAX_WIDTH_DP,
        ), LinearLayout.LayoutParams(-1, -2))
    }

    private fun glyphFor(kind: CaptureSyncPresentation.SourceKind) = when (kind) {
        CaptureSyncPresentation.SourceKind.SCREEN -> MoteGlyph.SCREEN
        CaptureSyncPresentation.SourceKind.MEETING -> MoteGlyph.MIC
        CaptureSyncPresentation.SourceKind.OBSERVATIONS -> MoteGlyph.BELL
        CaptureSyncPresentation.SourceKind.MEDIA -> MoteGlyph.PLAY
        CaptureSyncPresentation.SourceKind.ALBUMS -> MoteGlyph.PHOTO
        CaptureSyncPresentation.SourceKind.FILES -> MoteGlyph.FOLDER
        CaptureSyncPresentation.SourceKind.CALENDAR -> MoteGlyph.CALENDAR
    }

    private fun openSourceRow(row: CaptureSyncPresentation.SourceRow) = when (row.kind) {
        CaptureSyncPresentation.SourceKind.SCREEN -> openMoteLocalPage("CAPTURE_SCOPE")
        CaptureSyncPresentation.SourceKind.MEETING -> startActivity(Intent(this, MeetingRecordingActivity::class.java))
        CaptureSyncPresentation.SourceKind.OBSERVATIONS, CaptureSyncPresentation.SourceKind.MEDIA -> openMoteLocalPage("OBSERVATIONS")
        CaptureSyncPresentation.SourceKind.ALBUMS -> startActivity(Intent(this, SourcesActivity::class.java).putExtra("kind", MediaAlbumSources.KIND))
        CaptureSyncPresentation.SourceKind.FILES -> startActivity(Intent(this, SourcesActivity::class.java).putExtra("kind", "local-files"))
        CaptureSyncPresentation.SourceKind.CALENDAR -> startActivity(Intent(this, SourcesActivity::class.java).putExtra("kind", "local-calendar"))
    }

    private fun handleSourceRow(row: CaptureSyncPresentation.SourceRow) {
        row.attentionSourceId?.let { startActivity(Intent(this, SourcesActivity::class.java).putExtra("detailSourceId", it)); return }
        if (row.kind == CaptureSyncPresentation.SourceKind.MEETING) startActivity(Intent(this, MeetingRecordingActivity::class.java))
        else if (row.kind == CaptureSyncPresentation.SourceKind.SCREEN) openMoteLocalPage("CAPTURE_SCOPE") else openMoteLocalPage("PERMISSIONS")
    }

    private fun sendAction(send: CaptureSyncPresentation.SendView) = when (send.state) {
        CaptureSyncPresentation.SendState.PENDING, CaptureSyncPresentation.SendState.RETRYING -> requestSyncNow()
        CaptureSyncPresentation.SendState.ATTENTION -> startActivity(Intent(this, SyncQueueActivity::class.java))
        else -> openMoteLocalPage("CONNECTION")
    }

    private fun requestSyncNow() {
        if (task.busy) return
        task.start(MoteI18n.text("正在提交同步任务…"), statusProgress(read = false), {
            ConnectionGuard.sync {
                val config = Settings(applicationContext).read(); config.validateConnection()
                if (localSources().sources().any { it.enabled }) SourceProviderPlugin.owner(applicationContext).schedule(manual = true, syncExplicit = true)
                UploadWorker.schedule(applicationContext, config, true)
            } ?: error(MoteI18n.text("正在应用设置，稍后重试"))
        }) { result ->
            result.onFailure { operationStatus = it.message ?: MoteI18n.text("操作失败，重试") }
            render()
        }
    }

    private fun changeSendPause(paused: Boolean) {
        if (task.busy) { renderedSignature = null; render(); return }
        task.start(MoteI18n.text("正在保存发送状态…"), statusProgress(read = false), {
            SendPauseControl.set(applicationContext, paused)
        }) { result ->
            result.onFailure { operationStatus = it.message ?: MoteI18n.text("操作失败，重试") }
            renderedSignature = null
            render()
        }
    }

    /** The two owner switches moved here from 我的 Mote; the state and the commands stay the same. */
    private fun changeScreen(on: Boolean) {
        if (task.busy || applyingSwitch) { renderedSignature = null; render(); return }
        val settings = Settings(this)
        val config = runCatching { settings.read() }.getOrElse {
            operationStatus = it.message ?: MoteI18n.text("操作失败，重试")
            return
        }
        val command = CaptureSwitches.screenCommand(on, settings.enabled, config.screenCollectionEnabled,
            settings.screenPausedAt() != null)
        when (command) {
            CaptureSwitches.ScreenCommand.PAUSE_SCREEN -> CapturePlugin.controls().pauseScreen(this) { result ->
                if (isDestroyed) return@pauseScreen
                result.onFailure { operationStatus = it.message ?: MoteI18n.text("操作失败，重试") }
                renderedSignature = null
                render()
            }
            CaptureSwitches.ScreenCommand.DISABLE_SCREEN ->
                applySwitch(config, config.copy(screenCollectionEnabled = false))
            CaptureSwitches.ScreenCommand.ENABLE_SCREEN ->
                applySwitch(config, config.copy(screenCollectionEnabled = true))
            CaptureSwitches.ScreenCommand.OPEN_CAPTURE -> openMoteLocalPage("PRIVACY")
            CaptureSwitches.ScreenCommand.RESUME_CAPTURE ->
                handOff("captureAction", CaptureOverview.Action.RESUME.name)
            CaptureSwitches.ScreenCommand.NONE -> { renderedSignature = null; render() }
        }
    }

    private fun applySwitch(expected: CollectorConfig, next: CollectorConfig) {
        if (applyingSwitch) { renderedSignature = null; render(); return }
        applyingSwitch = true
        operationStatus = MoteI18n.text("正在保存设置…")
        RuntimeSettings.apply(this, next, expected = expected) { result ->
            applyingSwitch = false
            if (!isDestroyed) {
                result.onSuccess { operationStatus = "" }
                    .onFailure { operationStatus = it.message ?: MoteI18n.text("操作失败，重试") }
                renderedSignature = null
                render()
            }
        }
    }

    private fun repairScreen() {
        val projection = runCatching { Settings(this).read().effectiveMode() == "projection" }.getOrDefault(false)
        handOff("captureAction", ManageMenu.screenPermissionAction(projection).name)
    }

    /** Repair and resume return to the app where the preview, permissions and system consent live. */
    private fun handOff(key: String, value: String) {
        startActivity(Intent(this, MainActivity::class.java).putExtra("page", "CAPTURE_SCOPE")
            .putExtra(MainActivity.EXTRA_RETURN_TO_CALLER, true).putExtra(key, value))
    }

    private fun showSendMethod() {
        val config = Settings(this).read()
        val modes = listOf("realtime", "interval", "batch", "manual")
        val form = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setPadding(moteDp(20), moteDp(8), moteDp(20), moteDp(8)) }
        val modeGroup = RadioGroup(this)
        modes.forEachIndexed { index, mode ->
            modeGroup.addView(RadioButton(this).apply { id = index; text = CaptureSyncPresentation.syncModeLabel(mode); isChecked = mode == config.syncMode; minHeight = moteDp(44) })
        }
        form.addView(modeGroup)
        val intervalLabel = TextView(this).apply { text = MoteI18n.text("同步间隔 / 分钟（批量模式下也是最长等待时间）") }
        val interval = MoteUi.field(EditText(this).apply { setText(config.syncIntervalMinutes.toString()); inputType = InputType.TYPE_CLASS_NUMBER })
        val batchLabel = TextView(this).apply { text = MoteI18n.text("批量同步条数") }
        val batch = MoteUi.field(EditText(this).apply {
            setText(config.syncBatchSize.toString()); inputType = InputType.TYPE_CLASS_NUMBER
            hint = getString(R.string.sync_batch_range)
        })
        form.addView(intervalLabel); form.addView(interval); form.addView(batchLabel); form.addView(batch)
        val policyLabel = TextView(this).apply { text = MoteI18n.text("同步网络") }
        val policyGroup = RadioGroup(this)
        SyncNetworkPolicy.entries.forEachIndexed { index, policy ->
            policyGroup.addView(RadioButton(this).apply { id = modes.size + index; text = CaptureSyncPresentation.networkPolicyLabel(policy); isChecked = policy == config.networkPolicy; minHeight = moteDp(44) })
        }
        form.addView(policyLabel); form.addView(policyGroup)
        fun refreshFields() {
            val mode = modes[modeGroup.checkedRadioButtonId.coerceAtLeast(0)]
            val timed = mode in setOf("interval", "batch")
            intervalLabel.visibility = if (timed) View.VISIBLE else View.GONE; interval.visibility = intervalLabel.visibility
            batchLabel.visibility = if (mode == "batch") View.VISIBLE else View.GONE; batch.visibility = batchLabel.visibility
        }
        modeGroup.setOnCheckedChangeListener { _, _ -> refreshFields() }; refreshFields()
        MoteUi.styleTree(form)
        val dialog = MoteDialogBuilder(this).setTitle(MoteI18n.text("发送方式")).setView(form)
            .setNegativeButton(MoteI18n.text("取消"), null).setPositiveButton(MoteI18n.text("保存"), null).create()
        dialog.setOnShowListener { dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener {
            if (task.busy || modeGroup.checkedRadioButtonId < 0 || policyGroup.checkedRadioButtonId < 0) return@setOnClickListener
            try {
                val mode = modes[modeGroup.checkedRadioButtonId]
                val intervalMinutes = interval.text.toString().toInt(); val batchSize = batch.text.toString().toInt()
                SyncPolicy(mode, intervalMinutes, batchSize).validate()
                val policy = SyncNetworkPolicy.entries[policyGroup.checkedRadioButtonId - modes.size]
                task.start(MoteI18n.text("正在保存发送设置…"), statusProgress(read = false), {
                    SendPauseControl.setSendMethod(applicationContext, mode, intervalMinutes, batchSize, policy)
                }) { result ->
                    result.onSuccess { dialog.dismiss() }.onFailure { toast(it.message ?: MoteI18n.text("操作失败，重试")) }
                    render()
                }
            } catch (error: Exception) { toast(if (error is IllegalArgumentException) error.message ?: MoteI18n.text("操作失败，重试") else MoteI18n.text("操作失败，重试")) }
        } }
        dialog.show()
    }

    private fun showAddSheet(added: Set<CaptureSyncPresentation.SourceKind>) {
        val sheetDialog = Dialog(this)
        val sheet = MoteComponents.sheet(this)
        val header = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL; isBaselineAligned = false
            setPadding(moteDp(20), 0, moteDp(6), 0)
        }
        header.addView(TextView(this).apply {
            text = MoteI18n.text("添加来源"); gravity = Gravity.CENTER_VERTICAL
            MoteUi.type(this, 16, medium = true); MoteUi.textColor(this, NativeColorRole.INK)
        }, LinearLayout.LayoutParams(0, moteDp(48), 1f))
        header.addView(MoteComponents.iconButton(this, MoteGlyph.CLOSE, description = MoteI18n.text("关闭"),
            style = MoteIconButtonStyle.MUTED) { sheetDialog.dismiss() }, LinearLayout.LayoutParams(moteDp(48), moteDp(48)))
        sheet.addView(header, LinearLayout.LayoutParams(-1, -2))
        val kindsGroup = MoteComponents.group(this)
        CaptureSyncPresentation.availableAddKinds(added).forEachIndexed { index, kind ->
            if (index > 0) kindsGroup.addView(MoteComponents.divider(this))
            kindsGroup.addView(MoteComponents.row(this, glyphFor(kind), MoteI18n.text(kind.titleKey),
                iconSizeDp = 20, trailing = if (kind.opensCentral) MoteComponents.icon(this, MoteGlyph.EXTERNAL, NativeColorRole.MUTED, 16) else null) {
                sheetDialog.dismiss(); openAddKind(kind)
            }.apply { tag = "add-source:${kind.name}" })
        }
        sheet.addView(ScrollView(this).apply {
            isFillViewport = false
            addView(kindsGroup, FrameLayout.LayoutParams(-1, -2))
        }, LinearLayout.LayoutParams(-1, -2).apply {
            // The system navigation area supplies the remaining bottom spacing.
            setMargins(moteDp(16), moteDp(8), moteDp(16), moteDp(8))
        })
        sheetDialog.setContentView(sheet)
        val dim = if (MoteAppearance.dark()) 0.55f else 0.30f
        AdaptiveSheets.applyWindow(this, sheetDialog, dimAmount = dim, secure = true)
        sheetDialog.window?.let { window ->
            NativePresentationStyles.bind(sheet, "sources-add-window") {
                @Suppress("DEPRECATION")
                window.navigationBarColor = NativeColorRole.SURFACE_RAISED.color()
                AdaptiveSheets.applyWindow(this, sheetDialog, dimAmount = if (MoteAppearance.dark()) 0.55f else 0.30f, secure = true)
            }
        }
        sheetDialog.show()
        AdaptiveSheets.applyWindow(this, sheetDialog, dimAmount = dim, secure = true)
    }

    private fun glyphFor(kind: CaptureSyncPresentation.AddKind) = when (kind) {
        CaptureSyncPresentation.AddKind.ALBUM -> MoteGlyph.PHOTO
        CaptureSyncPresentation.AddKind.FILE -> MoteGlyph.FILE
        CaptureSyncPresentation.AddKind.FOLDER -> MoteGlyph.FOLDER
        CaptureSyncPresentation.AddKind.CALENDAR -> MoteGlyph.CALENDAR
        CaptureSyncPresentation.AddKind.SCREEN -> MoteGlyph.SCREEN
        CaptureSyncPresentation.AddKind.CLOUD -> MoteGlyph.GLOBE
    }

    private fun openAddKind(kind: CaptureSyncPresentation.AddKind) = when (kind) {
        CaptureSyncPresentation.AddKind.ALBUM -> connectAlbums()
        CaptureSyncPresentation.AddKind.FILE -> startActivity(Intent(this, FileTaskActivity::class.java).putExtra("addAction", "FILE"))
        CaptureSyncPresentation.AddKind.FOLDER -> startActivity(Intent(this, FileTaskActivity::class.java).putExtra("addAction", "FOLDER"))
        CaptureSyncPresentation.AddKind.CALENDAR -> connectCalendar()
        CaptureSyncPresentation.AddKind.SCREEN -> openMoteLocalPage("CAPTURE_SCOPE")
        CaptureSyncPresentation.AddKind.CLOUD -> startActivity(Intent(this, CentralActivity::class.java).putExtra("page", "sources"))
    }

    private data class SourceRow(val source: LocalSource, val summary: String, val presentationStatus: String, val local: List<org.json.JSONObject>, val localTotal: Int, val contextConflict: Boolean)
    private fun connectCalendar() {
        if (checkSelfPermission(Manifest.permission.READ_CALENDAR) == PackageManager.PERMISSION_GRANTED) chooseCalendars()
        else requestPermissions(arrayOf(Manifest.permission.READ_CALENDAR), 301)
    }
    private fun connectAlbums() {
        when (MediaAlbumPermissions.accessLevel(this)) {
            MediaAccessLevel.FULL -> chooseAlbums(partialAccess = false)
            MediaAccessLevel.PARTIAL_USER_SELECTED -> chooseAlbums(partialAccess = true)
            MediaAccessLevel.DENIED -> requestPermissions(MediaAlbumPermissions.requiredPermissions(), 302)
        }
    }
    private fun chooseAlbums(partialAccess: Boolean) {
        task.start(MoteI18n.text("正在读取手机相册…"), statusProgress(), {
            owner.mediaAlbums() to owner.sources()
        }) { result ->
            result.onSuccess { (buckets, sources) ->
                if (partialAccess) toast(MoteI18n.text("当前仅授权访问部分照片，仅显示已授权相册；可在系统权限中改为全部照片"))
                if (buckets.isEmpty()) { toast(MoteI18n.text("未发现可读相册。检查照片权限或先拍摄/截屏后重试。")); return@onSuccess }
                val labels = buckets.map { bucket ->
                    val prefix = if (bucket.isScreenshotAlbum) MoteI18n.text("截屏") + " · " else ""
                    "$prefix${bucket.displayName} (${bucket.itemCount})"
                }.toTypedArray()
                val dialog = MoteDialogBuilder(this).setTitle(MoteI18n.text("选择截屏或相册"))
                    .setItems(labels) { _, index ->
                        val bucket = buckets[index]
                        val concreteUri = MediaAlbumUri.forBucket(bucket.volumeName, bucket.bucketId)
                        val legacyUri = MediaAlbumUri.forBucket(bucket.bucketId)
                        val existing = sources.find { it.kind == MediaAlbumSources.KIND && (it.uri == concreteUri || it.uri == legacyUri) }
                        edit(existing ?: MediaAlbumSources.sourceForBucket(bucket, deviceId = Settings(this).deviceId), newSource = existing == null)
                    }
                    .setNegativeButton(MoteI18n.text("取消"), null)
                if (partialAccess) {
                    dialog.setNeutralButton(MoteI18n.text("授权全部照片访问")) { _, _ ->
                        requestPermissions(MediaAlbumPermissions.requiredPermissions(), 302)
                    }
                }
                dialog.show()
            }.onFailure { operationStatus = MoteI18n.text("无法读取相册列表，检查照片访问权限") }
        }
    }
    private fun showSourceDetail(row: SourceRow) {
        val source = row.source
        (window.decorView.findViewWithTag<android.view.View>("detail-title") as? TextView)?.text = source.name
        SecondaryUi.text(list, MoteI18n.text("这台手机") + " · " + MoteI18n.text(when {
            source.kind == "local-calendar" -> "日历来源"
            source.kind == MediaAlbumSources.KIND -> "截屏与相册"
            source.syncContinuously -> "同步文件夹"
            else -> "单次导入"
        }), muted = true)
        SecondaryUi.text(list, source.name, heading = true)
        val state = SecondaryUi.column(list, card = true)
        SecondaryUi.text(state, row.presentationStatus).apply { tag = "source-primary-status"; accessibilityLiveRegion = android.view.View.ACCESSIBILITY_LIVE_REGION_POLITE }
        val sourceActions = SecondaryUi.actions(state)
        val targetEnabled = !source.enabled
        SecondaryUi.action(sourceActions, MoteI18n.text(if (targetEnabled) "恢复这个来源" else "暂停这个来源")) {
            work(MoteI18n.text("正在保存来源设置…")) {
                check(owner.setEnabled(source.id, targetEnabled)) { MoteI18n.text("所选文件不可用") }
            }
        }.tag = "source-toggle"
        MoteUi.action(SecondaryUi.action(sourceActions, MoteI18n.text("编辑设置")) { edit(source) }, MoteUi.ButtonRole.TEXT).tag = "source-edit"
        val context = SecondaryUi.disclosure(list, MoteI18n.text("资料说明"), "source-description", row.contextConflict)
        SecondaryUi.text(context, source.description.ifBlank { MoteI18n.text("尚未填写") }, muted = source.description.isBlank())
        SecondaryUi.text(context, if (source.contextDirty) MoteI18n.text("资料说明保存在本机，等待中央确认。") else if (source.contextVersion > 0) MoteI18n.text("资料说明已获中央确认，版本 {0}。", source.contextVersion) else MoteI18n.text("资料说明会作为这个来源的背景保存。"), muted = true)
        if (row.contextConflict) SecondaryUi.action(context, MoteI18n.text("解决资料说明冲突")) {
            if (source.kind == "local-files") edit(source) else resolveCalendarContext(source)
        }.tag = "source-context-conflict"
        val syncDetails = SecondaryUi.disclosure(list, MoteI18n.text("来源同步状态"), "source-sync-details")
        if (!source.uri.isNullOrBlank()) SecondaryUi.text(syncDetails, source.uri, muted = true)
        SecondaryUi.text(syncDetails, row.summary.removePrefix("\n${source.name}\n"), muted = true)
        SecondaryUi.text(list, MoteI18n.text("本机内容"), heading = true)
        if (source.binaryFiles() && row.local.isEmpty()) SecondaryUi.text(list, MoteI18n.text("还没有本机记录"), muted = true)
        row.local.forEach { item ->
            val candidate = item.getJSONObject("candidate")
            SecondaryUi.row(list, candidate.optString("title", candidate.optString("externalId")), LocalContentPresentation.fileStatus(item)) {
                startActivity(Intent(this, FileContentActivity::class.java).putExtra("sourceId", source.id).putExtra("externalId", candidate.getString("externalId")))
            }
        }
        if (row.localTotal > localPageSize || localOffset > 0) {
            val paging = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL }.also(list::addView)
            listOf(MoteI18n.text("上一页") to -localPageSize, MoteI18n.text("下一页") to localPageSize).forEach { (label, delta) ->
                paging.addView(MoteUi.button(Button(this).apply {
                    text = label; isEnabled = if (delta < 0) localOffset > 0 else localOffset + localPageSize < row.localTotal
                    setOnClickListener { localOffset = (localOffset + delta).coerceAtLeast(0); renderedSignature = null; render() }
                }), LinearLayout.LayoutParams(0, -2, 1f))
            }
        }
        SecondaryUi.row(list, MoteI18n.text("查看待上传队列")) { startActivity(Intent(this, SyncQueueActivity::class.java).putExtra("sourceId", source.id)) }
        SecondaryUi.row(list, MoteI18n.text("资料库")) { startActivity(Intent(this, CentralActivity::class.java).putExtra("page", "archive")) }
        val connection = SecondaryUi.disclosure(list, MoteI18n.text("连接管理"), "source-connection")
        SecondaryUi.action(connection, MoteI18n.text("移除连接")) { confirmRemove(source) }.tag = "source-remove"
    }
    private fun resolveCalendarContext(source: LocalSource) {
        if (task.busy) return
        val config = Settings(this).read()
        if (!config.hasSyncConnection()) { operationStatus = MoteI18n.text("等待网络/节点恢复"); return }
        task.start(MoteI18n.text("正在读取资料说明…"), statusProgress(), {
            owner.remoteContext(source)
        }) { result ->
            result.onSuccess { remote ->
                fun apply(useRemote: Boolean) = work(MoteI18n.text("正在保存来源设置…")) {
                    check(Settings(this).read() == config && owner.source(source.id) == source) { MoteI18n.text("来源已在后台更新，重新打开设置；当前草稿仍在页面中") }
                    owner.save(owner.applyContextChoice(source, remote, useRemote))
                }
                MoteDialogBuilder(this).setTitle(MoteI18n.text("解决资料说明冲突"))
                    .setMessage(MoteI18n.text("中央说明（版本 {0}）：\n{1}\n\n本机说明：\n{2}", remote.version, remote.description, source.description))
                    .setPositiveButton(MoteI18n.text("以本机说明更新")) { _, _ -> apply(false) }
                    .setNeutralButton(MoteI18n.text("使用中央说明")) { _, _ -> apply(true) }
                    .setNegativeButton(MoteI18n.text("取消"), null).show()
            }.onFailure { operationStatus = MoteI18n.text("无法读取中央资料说明；本机草稿保留，重试") }
        }
    }
    private fun confirmRemove(source: LocalSource) {
        if (task.busy) return
        MoteDialogBuilder(this).setTitle(MoteI18n.text("移除连接")).setMessage(MoteI18n.text("移除这个来源和本机待发缓存；手机原文件与中央历史保留。"))
            .setNegativeButton(MoteI18n.text("取消"), null).setPositiveButton(MoteI18n.text("移除连接")) { _, _ ->
                work(MoteI18n.text("正在移除来源连接…")) {
                    owner.remove(source.id)
                }
            }.show()
    }
    private fun work(label: String, action: () -> Unit) {
        task.start(label, statusProgress(read = false), { action() }) { result ->
            operationStatus = if (result.isSuccess) MoteI18n.text("操作已完成；同步进度会自动刷新") else result.exceptionOrNull()?.message ?: MoteI18n.text("操作失败，重试")
            render()
        }
    }
    private fun chooseCalendars() {
        task.start(MoteI18n.text("正在读取本机日历…"), statusProgress(), {
            owner.calendars() to owner.sources()
        }) { result ->
            result.onSuccess { (calendars, sources) ->
                operationStatus = MoteI18n.text("已读取 {0} 个日历", calendars.size)
                if (calendars.isEmpty()) { toast(MoteI18n.text("暂无系统日历。仅能连接本机日历提供者保存的日历。")); return@onSuccess }
                MoteDialogBuilder(this).setTitle(MoteI18n.text("选择一个本机日历")).setItems(calendars.map { it.name }.toTypedArray()) { _, index ->
                    val item = calendars[index]
                    if (!item.visible) { toast(MoteI18n.text("该日历在系统中已隐藏，先启用显示后再连接")); return@setItems }
                    val existing = sources.find { it.kind == "local-calendar" && it.calendarId == item.id }
                    edit(existing ?: LocalSource(name = item.name.take(200).ifBlank { MoteI18n.text("本机日历") }, kind = "local-calendar", calendarId = item.id), newSource = existing == null)
                }.setNegativeButton(MoteI18n.text("取消"), null).show()
            }.onFailure { operationStatus = MoteI18n.text("无法读取日历列表，检查权限与日历应用") }
        }
    }
    @Deprecated("Platform permission callback")
    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode == 301 && grantResults.firstOrNull() == PackageManager.PERMISSION_GRANTED) chooseCalendars()
        else if (requestCode == 301) toast(MoteI18n.text("未授权，不读取日历；可在系统应用权限中重新允许"))
        else if (requestCode == 302) {
            val access = MediaAlbumPermissions.accessLevel(this)
            if (access != MediaAccessLevel.DENIED && !worker.isShutdown) {
                worker.execute {
                    runCatching {
                        MediaAlbumSources.requestFullReconciliation(applicationContext)
                        if (owner.sources().any { it.enabled && it.kind == MediaAlbumSources.KIND }) owner.schedule()
                    }
                }
            }
            when (access) {
                MediaAccessLevel.FULL -> chooseAlbums(partialAccess = false)
                MediaAccessLevel.PARTIAL_USER_SELECTED -> chooseAlbums(partialAccess = true)
                MediaAccessLevel.DENIED -> toast(MoteI18n.text("未授权，不读取相册；可在系统应用权限中重新允许"))
            }
        }
    }
    private fun releaseUnused(uri: String) = owner.releaseUnused(uri)
    private fun edit(source: LocalSource, newSource: Boolean = false) {
        if (source.kind == "local-files") {
            startActivity(Intent(this, FileTaskActivity::class.java).putExtra("sourceId", source.id)); return
        }
        editingSource = source; editingNewSource = newSource; draftControls.clear()
        val form = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            val side = moteDp(20)
            val gap = moteDp(MoteTheme.spaceInline)
            setPadding(side, gap, side, gap)
        }
        fun field(label: String, value: String, numeric: Boolean = false): EditText {
            form.addView(TextView(this).apply { text = label })
            return EditText(this).apply { setText(value); if (numeric) inputType = InputType.TYPE_CLASS_NUMBER; form.addView(this); draftControls[label] = this }
        }
        val name = field(MoteI18n.text("来源名称"), source.name)
        val description = field(MoteI18n.text("资料说明（选填）"), source.description).apply { MoteUi.textInput(this, InputType.TYPE_CLASS_TEXT, multiline = true); minLines = 3; filters = arrayOf(android.text.InputFilter.LengthFilter(12000)); tag = "calendar-description" }
        form.addView(TextView(this).apply { text = MoteI18n.text("读取范围：{0}", source.uri ?: source.name); MoteUi.type(this, NativeFontRole.SUPPORT) })
        val destination = Settings(this).read().server
        form.addView(TextView(this).apply { text = if (destination.isBlank()) MoteI18n.text("未连接中央：先保存本机任务，连接时确认发送范围。") else MoteI18n.text("完整文件的发送目的地：{0}", destination); MoteUi.type(this, NativeFontRole.SUPPORT) })
        val continuous = CheckBox(this).apply { text = MoteI18n.text("以后修改，也自动同步"); isChecked = source.syncContinuously }
        draftControls["continuous"] = continuous
        if (source.kind == "local-files" && !source.tree) form.addView(continuous)
        else if (source.kind != "local-calendar") form.addView(TextView(this).apply { text = MoteI18n.text("这个文件夹将持续同步，后台检查可能由系统推迟。") })
        val enabled = CheckBox(this).apply { text = MoteI18n.text("允许读取并按所选策略发送这个来源"); isChecked = source.enabled }; form.addView(enabled); draftControls["enabled"] = enabled
        form.addView(TextView(this).apply { text = MoteI18n.text("保存方式（中央已有历史不会随设置更改而删除）") })
        val isFileBacked = source.kind == "local-files" || source.kind == MediaAlbumSources.KIND
        val modes = if (isFileBacked) listOf("archive", "snapshot", "reference") else listOf("snapshot", "reference")
        val retention = Spinner(this).apply { adapter = ArrayAdapter(this@SourcesActivity, android.R.layout.simple_spinner_dropdown_item, modes.map { when(it) { "archive" -> MoteI18n.text("原件归档 · 中央保留文件"); "reference" -> MoteI18n.text("仅引用 · 不读取正文"); else -> if (isFileBacked) MoteI18n.text("中央提取正文，不保留原件（暂不可用）") else MoteI18n.text("内容快照") } }); setSelection(modes.indexOf(source.retention).coerceAtLeast(0)) }; form.addView(retention); draftControls["retention"] = retention
        form.addView(TextView(this).apply { text = MoteI18n.text("首次同步范围") })
        val allowRead = CheckBox(this).apply { text = MoteI18n.text("中央保留完整提取正文，供离线读取片段"); isChecked = source.allowRead }; draftControls["allowRead"] = allowRead; if (isFileBacked) form.addView(allowRead)
        if (isFileBacked) form.addView(TextView(this).apply { text = MoteI18n.text("文件快照和原件归档都会上传完整文件，由中央解析或转写。快照处理后删除中央临时原件，保留提取正文；原件归档长期保留文件。仅文件目录不读取正文。") })
        fun refreshReadOption() { allowRead.visibility = if (isFileBacked && modes[retention.selectedItemPosition] == "snapshot") android.view.View.VISIBLE else android.view.View.GONE }
        retention.onItemSelectedListener = object : AdapterView.OnItemSelectedListener {
            override fun onItemSelected(parent: AdapterView<*>?, view: android.view.View?, position: Int, id: Long) = refreshReadOption()
            override fun onNothingSelected(parent: AdapterView<*>?) = Unit
        }
        refreshReadOption()
        val initial = Spinner(this).apply { adapter = ArrayAdapter(this@SourcesActivity, android.R.layout.simple_spinner_dropdown_item, listOf(MoteI18n.text("已有内容分批导入（默认）"), MoteI18n.text("首次清点后仅同步新条目"))); setSelection(if (source.initialSync == "new_only") 1 else 0) }; draftControls["initial"] = initial; if (source.tree || source.kind == "local-calendar") form.addView(initial)
        form.addView(TextView(this).apply { text = MoteI18n.text("本地删除不影响中央原件；上传后仅清理 Mote 暂存，保留手机原文件。仅同步新增以首次完整清单为基线，重启不会重置。") })
        val advanced = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; visibility = android.view.View.GONE }
        form.addView(Button(this).apply { text = MoteI18n.text("高级选项"); setOnClickListener { advanced.visibility = if (advanced.visibility == android.view.View.VISIBLE) android.view.View.GONE else android.view.View.VISIBLE } })
        form.addView(advanced)
        val interval = EditText(this).apply { setText(source.intervalMinutes.toString()); inputType = InputType.TYPE_CLASS_NUMBER }
        advanced.addView(TextView(this).apply { text = MoteI18n.text("扫描间隔 / 分钟（15–1440，系统可能推迟）") }); advanced.addView(interval); draftControls["interval"] = interval
        val before = if (source.kind == "local-calendar") field(MoteI18n.text("过去多少天（0–365）"), source.daysBefore.toString(), true) else null
        val after = if (source.kind == "local-calendar") field(MoteI18n.text("未来多少天（1–365）"), source.daysAfter.toString(), true) else null
        val maxFileMiB = if (isFileBacked) EditText(this).apply { setText(source.maxFileMiB.toString()); inputType = InputType.TYPE_CLASS_NUMBER }.also { advanced.addView(TextView(this).apply { text = MoteI18n.text("单文件上限（MiB，0 为不限）") }); advanced.addView(it); draftControls["maxFileMiB"] = it } else null
        val extensions = if (isFileBacked) field(MoteI18n.text("允许扩展名，逗号分隔"), source.extensions) else null
        val excludes = if (isFileBacked) field(MoteI18n.text("排除相对路径：每行一项，* 表示任意字符；区分大小写"), source.excluded) else null
        form.addView(TextView(this).apply { text = MoteI18n.text("更改选择、过滤或保留方式会清除这个来源的本机旧待发缓存，按新设置重新扫描；不会自动删除中央历史。停用仅暂停本机检查与同步，中央的启用状态与历史保持不变。移除只影响本机连接。") })
        restoringDraft?.takeIf { it.source.id == source.id }?.let { draft ->
            draftControls.forEach { (key, view) -> draft.values[key]?.let { value -> when (view) { is CheckBox -> view.isChecked = value.toBoolean(); is Spinner -> view.setSelection(value.toInt()); is EditText -> view.setText(value) } } }
            restoringDraft = null
        }
        MoteUi.styleTree(form)
        val dialog = MoteDialogBuilder(this).setTitle(MoteI18n.text(if (source.kind == "local-files" && !source.tree && !source.syncContinuously) "确认导入文件" else "确认同步范围")).setView(ScrollView(this).apply { addView(form) }).setNegativeButton(MoteI18n.text("取消"), null).setPositiveButton(MoteI18n.text("保存来源设置"), null)
            .setNeutralButton(MoteI18n.text("移除连接")) { _, _ -> confirmRemove(source) }.create()
        // A cancelled new connection must not consume a persisted URI grant indefinitely.
        dialog.setOnDismissListener {
            editingSource = null; draftControls.clear()
            if (!worker.isShutdown) source.uri?.let { uri -> worker.execute { runCatching { releaseUnused(uri) } } }
        }
        dialog.setOnShowListener { dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener {
            try {
                val descriptionText = description.text.toString()
                val next = source.copy(description = descriptionText, contextDirty = source.contextDirty || descriptionText != source.description, syncContinuously = if (source.kind == "local-files" && !source.tree) continuous.isChecked else true, centralProcessingConsent = true, allowRead = isFileBacked && modes[retention.selectedItemPosition] == "snapshot" && allowRead.isChecked, name = name.text.toString(), enabled = enabled.isChecked, retention = modes[retention.selectedItemPosition], initialSync = if (!source.tree && source.kind == "local-files") "all" else if (initial.selectedItemPosition == 1) "new_only" else "all",
                    intervalMinutes = interval.text.toString().toInt(), daysBefore = before?.text?.toString()?.toInt() ?: source.daysBefore,
                    daysAfter = after?.text?.toString()?.toInt() ?: source.daysAfter, maxFileMiB = maxFileMiB?.text?.toString()?.toInt() ?: source.maxFileMiB, extensions = extensions?.text?.toString() ?: source.extensions, excluded = excludes?.text?.toString() ?: source.excluded)
                if (task.busy) return@setOnClickListener
                next.validate()
                dialog.setCancelable(false)
                listOf(AlertDialog.BUTTON_POSITIVE, AlertDialog.BUTTON_NEGATIVE, AlertDialog.BUTTON_NEUTRAL).forEach { dialog.getButton(it).isEnabled = false }
                val saving = statusProgress(read = false); val confirm = dialog.getButton(AlertDialog.BUTTON_POSITIVE)
                task.start(MoteI18n.text("正在保存来源设置…"), { saving(it); MoteComponents.working(confirm, confirm.text.toString()) }, {
                    owner.saveAgainstOriginal(next, if (newSource) null else source, descriptionText)
                }) { result ->
                    dialog.setCancelable(true)
                    listOf(AlertDialog.BUTTON_POSITIVE, AlertDialog.BUTTON_NEGATIVE, AlertDialog.BUTTON_NEUTRAL).forEach { dialog.getButton(it).isEnabled = true }
                    dialog.getButton(AlertDialog.BUTTON_POSITIVE).text = MoteI18n.text("保存来源设置")
                    result.onSuccess { dialog.dismiss(); operationStatus = MoteI18n.text("来源已保存，正在等待后台扫描"); render() }
                        .onFailure { toast(it.message ?: MoteI18n.text("保存或调度失败，重试；已保存内容不会丢失")) }
                }
            } catch (error: Exception) { toast(if (error is IllegalArgumentException) error.message ?: MoteI18n.text("检查来源设置") else MoteI18n.text("保存或调度失败，重试；已保存内容不会丢失")) }
        } }
        dialog.show()
    }
    private fun toast(message: String) = Toast.makeText(this, message, Toast.LENGTH_LONG).show()
}

/**
 * The two owner switches moved from 我的 Mote. Only their position changed: the checked
 * state still comes from [ManageMenu.state] and each branch is the same pause, apply,
 * resume or permission command the former row issued.
 */
internal object CaptureSwitches {
    enum class ScreenCommand { PAUSE_SCREEN, DISABLE_SCREEN, OPEN_CAPTURE, RESUME_CAPTURE, ENABLE_SCREEN, NONE }
    enum class ScreenTrailing { SWITCH, FIX }

    fun screenTrailing(screenPermission: Boolean) = if (screenPermission) ScreenTrailing.FIX else ScreenTrailing.SWITCH

    fun screenCommand(on: Boolean, enabled: Boolean, screenSelected: Boolean, screenPaused: Boolean): ScreenCommand =
        if (on) when {
            !enabled -> ScreenCommand.OPEN_CAPTURE
            screenPaused -> ScreenCommand.RESUME_CAPTURE
            !screenSelected -> ScreenCommand.ENABLE_SCREEN
            else -> ScreenCommand.NONE
        } else when {
            enabled && screenSelected -> ScreenCommand.PAUSE_SCREEN
            screenSelected -> ScreenCommand.DISABLE_SCREEN
            else -> ScreenCommand.NONE
        }

    /** The old send switch checked "not paused"; off always stores the same pause. */
    fun sendPaused(on: Boolean) = !on
}
