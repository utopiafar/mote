package dev.mote.collector

import android.content.Context
import dev.mote.collector.meeting.meetingRecordings
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter

/** Honest 4-stage phone sync model shared by the Library sync pill, bottom sheet, Connections card and Sources overview. */
internal enum class PhoneSyncStage(val stepIndex: Int) {
    SCAN(0),
    QUEUED(1),
    UPLOADING(2),
    CONFIRMED(3);

    fun label(): String = when (this) {
        SCAN -> MoteI18n.text("扫描")
        QUEUED -> MoteI18n.text("待传")
        UPLOADING -> MoteI18n.text("上传")
        CONFIRMED -> MoteI18n.text("已确认")
    }
}

internal enum class PhoneSyncTone { NEUTRAL, ACCENT, OK, WARN }

internal data class PhoneSyncSourceItem(
    val id: String,
    val title: String,
    val detail: String,
    val status: String,
    val warn: Boolean,
    val active: Boolean,
    val kind: CaptureSyncPresentation.SourceKind,
)

internal data class PhoneSyncFacts(
    val server: String,
    val connected: Boolean,
    val sendPaused: Boolean,
    val syncState: String,
    val waitingReason: String?,
    val sendMethod: String,
    val pending: Int?,
    val blocked: Int,
    val sourceIssues: Int,
    val activeUploads: Int,
    val uploadBytesPerSec: Double,
    val lastAcknowledgedAt: String?,
    val historyUnavailable: Boolean = false,
    val manual: Boolean = false,
    val offline: Boolean = false,
    val sources: List<PhoneSyncSourceItem> = emptyList(),
)

internal data class PhoneSyncView(
    val host: String,
    val stage: PhoneSyncStage,
    val tone: PhoneSyncTone,
    val pillLabel: String,
    val headline: String,
    val detail: String,
    val speedLabel: String?,
    val progressPercent: Int,
    val connected: Boolean,
    val sendPaused: Boolean,
    val needsConnect: Boolean,
    val canSyncNow: Boolean,
    val pending: Int?,
    val sources: List<PhoneSyncSourceItem>,
)

internal object PhoneSyncPresentation {
    fun project(
        facts: PhoneSyncFacts,
        now: Instant = Instant.now(),
        zone: ZoneId = ZoneId.systemDefault(),
    ): PhoneSyncView {
        val host = CaptureSyncPresentation.host(facts.server)
        val pendingCount = facts.pending ?: 0
        val speed = if (facts.uploadBytesPerSec > 0.0) formatSpeed(facts.uploadBytesPerSec) else null
        val uploading = facts.connected && !facts.sendPaused && !facts.historyUnavailable && facts.syncState != "error" &&
            (facts.syncState == "uploading" || facts.activeUploads > 0 || (facts.uploadBytesPerSec > 0.0 && pendingCount > 0))
        val reconnect = facts.server.isNotBlank() && !facts.connected
        val attention = facts.historyUnavailable || facts.syncState == "blocked" || facts.blocked > 0 || facts.sourceIssues > 0

        if (facts.server.isBlank()) {
            return PhoneSyncView(
                host = host,
                stage = PhoneSyncStage.SCAN,
                tone = PhoneSyncTone.NEUTRAL,
                pillLabel = MoteI18n.text("仅本机"),
                headline = MoteI18n.text("仅保存在本机"),
                detail = MoteI18n.text("未连接中央"),
                speedLabel = null,
                progressPercent = 0,
                connected = false,
                sendPaused = facts.sendPaused,
                needsConnect = true,
                canSyncNow = false,
                pending = facts.pending,
                sources = facts.sources,
            )
        }

        if (reconnect) {
            return PhoneSyncView(
                host = host,
                stage = PhoneSyncStage.SCAN,
                tone = PhoneSyncTone.WARN,
                pillLabel = MoteI18n.text("需要处理"),
                headline = MoteI18n.text("需要重新连接"),
                detail = if (pendingCount > 0) MoteI18n.text("待同步 {0} 条", pendingCount) else host,
                speedLabel = null,
                progressPercent = 10,
                connected = false,
                sendPaused = facts.sendPaused,
                needsConnect = true,
                canSyncNow = false,
                pending = facts.pending,
                sources = facts.sources,
            )
        }

        if (facts.sendPaused) {
            return PhoneSyncView(
                host = host,
                stage = PhoneSyncStage.QUEUED,
                tone = PhoneSyncTone.WARN,
                pillLabel = MoteI18n.text("已暂停"),
                headline = MoteI18n.text("发送已暂停"),
                detail = if (pendingCount > 0) MoteI18n.text("待同步 {0} 条", pendingCount) else facts.sendMethod,
                speedLabel = null,
                progressPercent = 33,
                connected = true,
                sendPaused = true,
                needsConnect = false,
                canSyncNow = false,
                pending = facts.pending,
                sources = facts.sources,
            )
        }

        val retrying = facts.syncState == "error" || facts.offline
        if (retrying && !facts.historyUnavailable && facts.syncState != "blocked" && facts.blocked == 0) {
            return PhoneSyncView(
                host = host,
                stage = PhoneSyncStage.QUEUED,
                tone = PhoneSyncTone.NEUTRAL,
                pillLabel = if (facts.manual) MoteI18n.text("稍后重试") else MoteI18n.text("自动重试"),
                headline = MoteI18n.text("等待网络或服务恢复"),
                detail = when {
                    facts.manual -> MoteI18n.text("再次点击立即同步")
                    pendingCount > 0 -> MoteI18n.text("待同步 {0} 条 · 稍后自动继续", pendingCount)
                    else -> MoteI18n.text("稍后自动重试")
                },
                speedLabel = null,
                progressPercent = 20,
                connected = true,
                sendPaused = false,
                needsConnect = false,
                canSyncNow = true,
                pending = facts.pending,
                sources = facts.sources,
            )
        }

        if (attention && !uploading) {
            return PhoneSyncView(
                host = host,
                stage = PhoneSyncStage.SCAN,
                tone = PhoneSyncTone.WARN,
                pillLabel = MoteI18n.text("需要处理"),
                headline = if (facts.historyUnavailable) UploadHistoryRecovery.title() else MoteI18n.text("需要处理"),
                detail = if (pendingCount > 0) MoteI18n.text("待同步 {0} 条", pendingCount) else facts.sendMethod,
                speedLabel = null,
                progressPercent = 20,
                connected = true,
                sendPaused = false,
                needsConnect = false,
                canSyncNow = true,
                pending = facts.pending,
                sources = facts.sources,
            )
        }

        if (uploading) {
            val pill = if (pendingCount > 0) MoteI18n.text("待同步 {0}", pendingCount) else MoteI18n.text("正在同步")
            val head = if (pendingCount > 0) MoteI18n.text("正在上传") + " · " + MoteI18n.text("待同步 {0} 条", pendingCount) else MoteI18n.text("正在上传")
            val detail = speed?.let { MoteI18n.text("上传速率") + " · " + it } ?: facts.sendMethod
            return PhoneSyncView(
                host = host,
                stage = PhoneSyncStage.UPLOADING,
                tone = PhoneSyncTone.ACCENT,
                pillLabel = pill,
                headline = head,
                detail = detail,
                speedLabel = speed,
                progressPercent = 68,
                connected = true,
                sendPaused = false,
                needsConnect = false,
                canSyncNow = true,
                pending = facts.pending,
                sources = facts.sources,
            )
        }

        if (pendingCount > 0) {
            val waitText = facts.waitingReason?.takeIf(String::isNotBlank)
            val tone = if (waitText != null) PhoneSyncTone.WARN else PhoneSyncTone.ACCENT
            return PhoneSyncView(
                host = host,
                stage = PhoneSyncStage.QUEUED,
                tone = tone,
                pillLabel = MoteI18n.text("待同步 {0}", pendingCount),
                headline = MoteI18n.text("待同步 {0} 条", pendingCount),
                detail = waitText ?: facts.sendMethod,
                speedLabel = null,
                progressPercent = 36,
                connected = true,
                sendPaused = false,
                needsConnect = false,
                canSyncNow = true,
                pending = facts.pending,
                sources = facts.sources,
            )
        }

        val syncedHead = facts.lastAcknowledgedAt?.let { timeLabel(it, now, zone) }?.takeIf(String::isNotBlank)
            ?.let { MoteI18n.text("已同步 · {0}", it) }
            ?: MoteI18n.text("已同步")
        return PhoneSyncView(
            host = host,
            stage = PhoneSyncStage.CONFIRMED,
            tone = PhoneSyncTone.OK,
            pillLabel = MoteI18n.text("已同步"),
            headline = syncedHead,
            detail = facts.waitingReason?.takeIf(String::isNotBlank) ?: facts.sendMethod,
            speedLabel = null,
            progressPercent = 100,
            connected = true,
            sendPaused = false,
            needsConnect = false,
            canSyncNow = true,
            pending = 0,
            sources = facts.sources,
        )
    }

    /** Collect live local sync facts on a worker thread. Never calls network endpoints. */
    fun readFacts(context: Context, local: LocalStateSnapshot = LocalStatusProducer.get(context).state.value): PhoneSyncFacts {
        val app = context.applicationContext
        val settings = Settings(app)
        val config = runCatching { settings.read() }.getOrElse { CollectorConfig() }
        val connected = config.hasSyncConnection()
        val network = if (connected) runCatching { SyncSchedule.network(app, config) }.getOrNull() else null
        val waitingReason = network?.let { runCatching { SyncSchedule.waitingReason(app, config, network = it) }.getOrNull() }
        val snapshots = runCatching { dev.mote.collector.plugins.SourceProviderPlugin.owner(app).snapshots(null, 0, 1) }.getOrDefault(emptyList())
        val activeUploads = snapshots.sumOf { snap ->
            snap.progress?.let { it.count(FileSyncPhase.PREPARING) + it.count(FileSyncPhase.UPLOADING) } ?: 0
        }
        val sourceItems = buildSourceItems(app, settings, config, local, snapshots)
        val rawState = when {
            UploadHistoryRecovery.unavailable -> "error"
            local.error != null || (local.active?.blocked ?: 0) > 0 -> "blocked"
            else -> settings.syncState()
        }
        return PhoneSyncFacts(
            server = config.server,
            connected = connected,
            sendPaused = config.syncPaused,
            syncState = rawState,
            waitingReason = waitingReason,
            offline = network == SyncNetwork.NONE,
            sendMethod = CaptureSyncPresentation.sendMethodLabel(config.syncMode, config.networkPolicy),
            pending = local.pending,
            blocked = local.active?.blocked ?: 0,
            sourceIssues = local.sourceIssues ?: 0,
            activeUploads = activeUploads,
            uploadBytesPerSec = UploadMeter.rate(),
            lastAcknowledgedAt = settings.lastAcknowledgedAt(),
            historyUnavailable = UploadHistoryRecovery.unavailable,
            manual = config.syncMode == "manual",
            sources = sourceItems,
        )
    }

    private fun buildSourceItems(
        app: Context,
        settings: Settings,
        config: CollectorConfig,
        local: LocalStateSnapshot,
        snapshots: List<dev.mote.collector.plugins.SourceSnapshot>,
    ): List<PhoneSyncSourceItem> = buildList {
        val now = Instant.now()
        val zone = ZoneId.systemDefault()
        val queuePending = local.active?.pending ?: 0
        if (config.screenCollectionEnabled) {
            val projection = config.effectiveMode() == "projection"
            val live = if (projection) ProjectionService.running else CaptureAccessibilityService.connected
            val needsPerm = settings.enabled && !live
            add(PhoneSyncSourceItem(
                id = "screen",
                title = MoteI18n.text(CaptureSyncPresentation.SourceKind.SCREEN.titleKey),
                detail = when {
                    needsPerm -> MoteI18n.text("等待采集权限")
                    !settings.enabled -> MoteI18n.text("已暂停")
                    queuePending > 0 -> MoteI18n.text("待同步 {0} 条", queuePending)
                    else -> MoteI18n.text("正在采集")
                },
                status = when {
                    needsPerm -> MoteI18n.text("需要处理")
                    !settings.enabled -> MoteI18n.text("已暂停")
                    queuePending > 0 -> MoteI18n.text("待同步 {0}", queuePending)
                    else -> MoteI18n.text("已同步")
                },
                warn = needsPerm,
                active = queuePending > 0 && !needsPerm && settings.enabled,
                kind = CaptureSyncPresentation.SourceKind.SCREEN,
            ))
        }
        val albums = snapshots.filter { it.source.kind == MediaAlbumSources.KIND }
        if (albums.isNotEmpty()) add(aggregateSource("albums", CaptureSyncPresentation.SourceKind.ALBUMS, albums))
        val files = snapshots.filter { it.source.kind == "local-files" }
        if (files.isNotEmpty()) add(aggregateSource("files", CaptureSyncPresentation.SourceKind.FILES, files))
        val calendars = snapshots.filter { it.source.kind == "local-calendar" }
        if (calendars.isNotEmpty()) add(aggregateSource("calendars", CaptureSyncPresentation.SourceKind.CALENDAR, calendars))
        val meetingLast = runCatching { app.meetingRecordings().sessions().maxByOrNull { it.startedAt }?.startedAt }.getOrNull()
        if (meetingLast != null) {
            val recency = CaptureSyncPresentation.recentLabel(meetingLast, now, zone)
            add(PhoneSyncSourceItem(
                id = "meeting",
                title = MoteI18n.text(CaptureSyncPresentation.SourceKind.MEETING.titleKey),
                detail = recency.ifBlank { MoteI18n.text("已同步") },
                status = MoteI18n.text("已同步"),
                warn = false,
                active = false,
                kind = CaptureSyncPresentation.SourceKind.MEETING,
            ))
        }
    }

    private fun aggregateSource(
        id: String,
        kind: CaptureSyncPresentation.SourceKind,
        items: List<dev.mote.collector.plugins.SourceSnapshot>,
    ): PhoneSyncSourceItem {
        val pending = items.sumOf { it.pending }
        val uploading = items.sumOf { snap ->
            snap.progress?.let { it.count(FileSyncPhase.PREPARING) + it.count(FileSyncPhase.UPLOADING) } ?: 0
        }
        val allPaused = items.all { !it.source.enabled }
        val issue = items.firstOrNull { it.source.enabled && it.state.optString("status") in setOf("permission", "consent", "context-conflict", "context-http", "provider", "paused") }
        val status = when {
            issue != null -> MoteI18n.text("需要处理")
            allPaused -> MoteI18n.text("已暂停")
            uploading > 0 -> MoteI18n.text("正在上传")
            pending > 0 -> MoteI18n.text("待同步 {0}", pending)
            else -> MoteI18n.text("已同步")
        }
        val detail = when {
            issue != null -> MoteI18n.text("等待采集权限")
            allPaused -> MoteI18n.text("已暂停")
            uploading > 0 -> MoteI18n.text("正在同步") + " · " + MoteI18n.text("待同步 {0} 条", pending.coerceAtLeast(uploading))
            pending > 0 -> MoteI18n.text("待同步 {0} 条", pending)
            else -> MoteI18n.text("{0} 个", items.size)
        }
        return PhoneSyncSourceItem(
            id = id,
            title = MoteI18n.text(kind.titleKey),
            detail = detail,
            status = status,
            warn = issue != null,
            active = uploading > 0 || pending > 0,
            kind = kind,
        )
    }

    internal fun formatSpeed(bytesPerSec: Double): String = when {
        bytesPerSec >= 1024.0 * 1024.0 -> "%.1f MiB/s".format(java.util.Locale.ROOT, bytesPerSec / (1024.0 * 1024.0))
        else -> "%.1f KiB/s".format(java.util.Locale.ROOT, bytesPerSec / 1024.0)
    }

    private fun timeLabel(isoTime: String, now: Instant, zone: ZoneId): String =
        runCatching { Instant.parse(isoTime).atZone(zone) }.getOrNull()
            ?.let {
                val today = now.atZone(zone).toLocalDate()
                if (it.toLocalDate() == today) DateTimeFormatter.ofPattern("HH:mm").format(it)
                else CaptureSyncPresentation.recentLabel(isoTime, now, zone)
            } ?: ""
}
