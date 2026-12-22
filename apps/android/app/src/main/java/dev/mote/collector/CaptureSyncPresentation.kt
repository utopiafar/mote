package dev.mote.collector

import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle

/** Presentation projection for the Android 采集与同步 page: added sources, sending and local storage. */
internal object CaptureSyncPresentation {
    enum class SourceKind(val titleKey: String) {
        SCREEN("屏幕与应用活动"), MEETING("本机会议录音"), OBSERVATIONS("通知与设备事件"), MEDIA("媒体"), ALBUMS("截屏与相册"), FILES("同步文件夹"), CALENDAR("本机日历")
    }

    enum class AddKind(val titleKey: String, val opensCentral: Boolean = false) {
        ALBUM("截屏与相册"), FILE("导入文件"), FOLDER("同步文件夹"), CALENDAR("连接本机日历"), SCREEN("屏幕与应用活动"), CLOUD("云端来源", true)
    }
    val addKinds = AddKind.entries.toList()

    /** Single-instance kinds leave the panel once the overview already lists them. */
    fun availableAddKinds(added: Set<SourceKind>): List<AddKind> = addKinds.filterNot { kind ->
        when (kind) {
            AddKind.CALENDAR -> SourceKind.CALENDAR in added
            AddKind.SCREEN -> SourceKind.SCREEN in added
            else -> false
        }
    }

    /** Source states the owner must handle before syncing continues. */
    private val attentionStatuses = mapOf(
        "permission" to "等待采集权限",
        "consent" to "需要确认发送范围",
        "context-conflict" to "资料说明冲突",
        "context-http" to "资料说明等待确认",
        "provider" to "暂时无法读取",
        "paused" to "中央已暂停",
    )

    /** Per-kind collection facts for capture sources that live outside the local source store. */
    data class KindFacts(val present: Boolean, val needsAction: Boolean = false, val paused: Boolean = false, val lastAt: String? = null)

    /** One local source reduced to what the aggregated row needs. */
    data class SourceFacts(val id: String, val enabled: Boolean, val status: String, val lastScan: String)

    data class SourceRow(
        val kind: SourceKind, val title: String, val detail: String, val warn: Boolean,
        val actionLabel: String?, val attentionSourceId: String?,
    )

    enum class SendState { LOCAL, RECONNECT, PAUSED, PENDING, SYNCED, RETRYING, ATTENTION }
    data class SendView(val state: SendState, val host: String, val text: String, val warn: Boolean, val actionLabel: String?)

    /** Level-1 compact summaries for the consolidated 2-level capture configuration rows. */
    data class ConfigOverview(
        val engineSummary: String,
        val scopeSummary: String,
        val processingSummary: String,
        val permissionsSummary: String,
        val permissionsWarn: Boolean,
    )

    fun configOverview(
        config: CollectorConfig,
        oemFamily: OemFamily,
        missingPermissionCount: Int = 0,
    ): ConfigOverview {
        val engine = when {
            !config.screenCollectionEnabled -> MoteI18n.text("屏幕采集关闭")
            config.effectiveMode() == "projection" && config.projectionAllowStandaloneFullDisplay ->
                MoteI18n.text("独立投屏 · {0}s", config.intervalSeconds)
            config.effectiveMode() == "projection" ->
                MoteI18n.text("投屏 · {0}s", config.intervalSeconds)
            else -> MoteI18n.text("无障碍 · {0}s", config.intervalSeconds)
        }
        val extraCount = listOf(
            config.durationCollectionEnabled,
            config.notificationCollectionEnabled,
            config.mediaCollectionEnabled && config.metadataEnabled,
            config.deviceEventCollectionEnabled,
        ).count { it }
        val engineSummary = if (extraCount > 0) {
            MoteI18n.text("{0} · 含 {1} 项独立源", engine, extraCount)
        } else engine

        val scopeLabel = if (config.screenScopeMode == ScopeMode.WHITELIST.wire) {
            MoteI18n.text("白名单模式")
        } else {
            MoteI18n.text("黑名单模式")
        }
        val gateOn = config.uploadGate.enabled && config.uploadGate.rules().isNotEmpty()
        val scopeSummary = if (gateOn) MoteI18n.text("{0} · 审查已开", scopeLabel) else scopeLabel

        val dedupeLabel = when (config.imageDedupeMode) {
            "exact" -> MoteI18n.text("精确")
            "conservative" -> MoteI18n.text("保守")
            "balanced" -> MoteI18n.text("均衡")
            "aggressive" -> MoteI18n.text("激进")
            else -> MoteI18n.text("关闭")
        }
        val processingSummary = "JPEG ${config.jpegQuality} · ${config.captureMaxSide}px · $dedupeLabel"

        val oemName = OemKeepAliveGuide.displayName(oemFamily)
        val permissionsSummary = if (missingPermissionCount > 0) {
            MoteI18n.text("{0} · 缺 {1} 项权限", oemName, missingPermissionCount)
        } else oemName

        return ConfigOverview(
            engineSummary = engineSummary,
            scopeSummary = scopeSummary,
            processingSummary = processingSummary,
            permissionsSummary = permissionsSummary,
            permissionsWarn = missingPermissionCount > 0,
        )
    }

    fun sources(
        screen: KindFacts, observations: KindFacts, media: KindFacts,
        files: List<SourceFacts>, calendars: List<SourceFacts>,
        now: Instant = Instant.now(), zone: ZoneId = ZoneId.systemDefault(), meeting: KindFacts = KindFacts(false),
        albums: List<SourceFacts> = emptyList(),
    ): List<SourceRow> = buildList {
        fun kindDetail(facts: KindFacts, now: Instant, zone: ZoneId) = when {
            facts.needsAction -> MoteI18n.text("等待采集权限")
            facts.paused -> MoteI18n.text("已暂停")
            else -> recentLabel(facts.lastAt, now, zone)
        }
        if (screen.present) add(SourceRow(SourceKind.SCREEN, MoteI18n.text(SourceKind.SCREEN.titleKey), kindDetail(screen, now, zone),
            warn = screen.needsAction, actionLabel = if (screen.needsAction) MoteI18n.text("处理") else null, attentionSourceId = null))
        if (meeting.present) add(SourceRow(SourceKind.MEETING, MoteI18n.text(SourceKind.MEETING.titleKey), kindDetail(meeting, now, zone),
            warn = meeting.needsAction, actionLabel = if (meeting.needsAction) MoteI18n.text("处理") else null, attentionSourceId = null))
        if (observations.present) add(SourceRow(SourceKind.OBSERVATIONS, MoteI18n.text(SourceKind.OBSERVATIONS.titleKey), kindDetail(observations, now, zone),
            warn = observations.needsAction, actionLabel = if (observations.needsAction) MoteI18n.text("处理") else null, attentionSourceId = null))
        if (media.present) add(SourceRow(SourceKind.MEDIA, MoteI18n.text(SourceKind.MEDIA.titleKey), kindDetail(media, now, zone),
            warn = media.needsAction, actionLabel = if (media.needsAction) MoteI18n.text("处理") else null, attentionSourceId = null))
        kindRow(SourceKind.ALBUMS, albums, MoteI18n.text("{0} 个", albums.size))?.let(::add)
        kindRow(SourceKind.FILES, files, MoteI18n.text("{0} 个", files.size))?.let(::add)
        kindRow(SourceKind.CALENDAR, calendars,
            calendars.filter { it.enabled }.mapNotNull { it.lastScan.takeIf(String::isNotBlank) }.maxOrNull()
                ?.let { dayLabel(it, now, zone) }?.ifBlank { null }
                ?: MoteI18n.text("{0} 个", calendars.size))?.let(::add)
    }

    private fun kindRow(kind: SourceKind, sources: List<SourceFacts>, detail: String): SourceRow? {
        if (sources.isEmpty()) return null
        val attention = sources.firstOrNull { it.enabled && it.status in attentionStatuses }
        if (attention != null) return SourceRow(kind, MoteI18n.text(kind.titleKey), MoteI18n.text(attentionStatuses.getValue(attention.status)),
            warn = true, actionLabel = MoteI18n.text("处理"), attentionSourceId = attention.id)
        if (sources.all { !it.enabled }) return SourceRow(kind, MoteI18n.text(kind.titleKey), MoteI18n.text("已暂停"),
            warn = false, actionLabel = null, attentionSourceId = null)
        return SourceRow(kind, MoteI18n.text(kind.titleKey), detail, warn = false, actionLabel = null, attentionSourceId = null)
    }

    /** Only a missing or rejected pairing promotes a sync failure to reconnect. */
    fun send(
        server: String, connected: Boolean, sendPaused: Boolean, sendState: String, pending: Int?, acknowledgedAt: String?,
        now: Instant = Instant.now(), zone: ZoneId = ZoneId.systemDefault(), manual: Boolean = false, offline: Boolean = false,
    ): SendView {
        val host = host(server)
        return when {
            server.isBlank() -> SendView(SendState.LOCAL, host, MoteI18n.text("仅保存在本机"), warn = false, actionLabel = null)
            !connected -> SendView(SendState.RECONNECT, host, MoteI18n.text("需要重新连接"), warn = true, actionLabel = MoteI18n.text("连接"))
            sendPaused -> SendView(SendState.PAUSED, host, MoteI18n.text("发送已暂停"), warn = false, actionLabel = null)
            sendState == "error" || (offline && sendState != "blocked") -> SendView(SendState.RETRYING, host,
                if (manual) MoteI18n.text("等待网络或服务恢复") else MoteI18n.text("等待网络或服务恢复，稍后自动重试"),
                warn = false, actionLabel = MoteI18n.text("立即发送"))
            sendState == "blocked" -> SendView(SendState.ATTENTION, host, MoteI18n.text("发送需要处理"), warn = true, actionLabel = MoteI18n.text("处理"))
            (pending ?: 0) > 0 -> SendView(SendState.PENDING, host, MoteI18n.text("待同步 {0} 条", pending), warn = false, actionLabel = MoteI18n.text("立即发送"))
            else -> SendView(SendState.SYNCED, host,
                if (acknowledgedAt != null) MoteI18n.text("已同步 · {0}", timeLabel(acknowledgedAt, now, zone)) else MoteI18n.text("已同步"),
                warn = false, actionLabel = null)
        }
    }

    fun host(server: String): String {
        val trimmed = server.trim().trimEnd('/')
        if (trimmed.isBlank()) return MoteI18n.text("尚未连接")
        return runCatching { java.net.URI(trimmed) }.getOrNull()
            ?.let { uri -> uri.host?.takeIf(String::isNotBlank)?.let { h -> if (uri.port > 0) "$h:${uri.port}" else h } }
            ?: trimmed.substringAfter("://").substringBefore("/").ifBlank { trimmed }
    }

    fun syncModeLabel(mode: String): String = when (mode) {
        "realtime" -> MoteI18n.text("有新内容时发送")
        "interval" -> MoteI18n.text("定时发送")
        "manual" -> MoteI18n.text("仅手动发送")
        else -> MoteI18n.text("凑够一批后发送")
    }

    /** Send-method row value: Wi-Fi-only summary, mode with a media hold, or the bare sync mode. */
    fun sendMethodLabel(mode: String, policy: SyncNetworkPolicy): String = when (policy) {
        SyncNetworkPolicy.WIFI_ONLY -> MoteI18n.text("仅 Wi-Fi")
        SyncNetworkPolicy.TEXT_ANY_MEDIA_WIFI -> syncModeLabel(mode) + " · " + MoteI18n.text("媒体和文件仅 Wi-Fi")
        SyncNetworkPolicy.ANY_NETWORK -> syncModeLabel(mode)
    }

    /** The three-tier selector caption on the send-method screen. */
    fun networkPolicyLabel(policy: SyncNetworkPolicy): String = when (policy) {
        SyncNetworkPolicy.WIFI_ONLY -> MoteI18n.text("仅 Wi-Fi")
        SyncNetworkPolicy.TEXT_ANY_MEDIA_WIFI -> MoteI18n.text("文字随时传 · 媒体和文件仅 Wi-Fi")
        SyncNetworkPolicy.ANY_NETWORK -> MoteI18n.text("任意网络")
    }

    fun storageLabel(bytes: Long?): String = when {
        bytes == null -> ""
        bytes >= 1L shl 30 -> "%.1f GB".format(bytes / (1024.0 * 1024 * 1024))
        bytes >= 1L shl 20 -> "%.1f MiB".format(bytes / (1024.0 * 1024))
        else -> "%.0f KiB".format(bytes / 1024.0)
    }

    /** Row-trailing recency: same-day time, yesterday, or a short date. */
    fun recentLabel(isoTime: String?, now: Instant, zone: ZoneId): String {
        val at = isoTime?.takeIf(String::isNotBlank)?.let { runCatching { Instant.parse(it) }.getOrNull() } ?: return ""
        val time = at.atZone(zone)
        val today = now.atZone(zone).toLocalDate()
        return when (time.toLocalDate()) {
            today -> DateTimeFormatter.ofPattern("HH:mm").format(time)
            today.minusDays(1) -> MoteI18n.text("昨天")
            else -> DateTimeFormatter.ofLocalizedDate(FormatStyle.SHORT).withLocale(MoteI18n.locale()).format(time)
        }
    }

    /** Day-level label for the calendar row: 今天 / 昨天 / short date. */
    fun dayLabel(isoTime: String?, now: Instant, zone: ZoneId): String {
        val at = isoTime?.takeIf(String::isNotBlank)?.let { runCatching { Instant.parse(it) }.getOrNull() } ?: return ""
        val time = at.atZone(zone)
        val today = now.atZone(zone).toLocalDate()
        return when (time.toLocalDate()) {
            today -> MoteI18n.text("今天")
            today.minusDays(1) -> MoteI18n.text("昨天")
            else -> DateTimeFormatter.ofLocalizedDate(FormatStyle.SHORT).withLocale(MoteI18n.locale()).format(time)
        }
    }

    private fun timeLabel(isoTime: String, now: Instant, zone: ZoneId): String =
        runCatching { Instant.parse(isoTime).atZone(zone) }.getOrNull()
            ?.let { DateTimeFormatter.ofPattern("HH:mm").format(it) } ?: isoTime
}
