package dev.mote.collector

import android.content.Context
import android.os.Build
import java.util.UUID
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import dev.mote.collector.meeting.meetingRecordings
import dev.mote.collector.plugins.NativeAskPlugin

data class CollectorConfig(
    val uiPageMode: String = "ui_preferred", val uiPageRules: String = "[]",
    val uploadGate: UploadGateConfig = UploadGateConfig(),
    val authSignedOut: Boolean = false, val authExpiresAt: Long = 0, val authProcess: String = "",
    val server: String = "", val token: String = "", val deviceName: String = Build.MODEL,
    val intervalSeconds: Int = 30, val networkPolicy: SyncNetworkPolicy = SyncNetworkPolicy.TEXT_ANY_MEDIA_WIFI,
    val excludedPackages: String = "", val masks: String = "",
    val debugHttp: Boolean = false, val mode: String = "accessibility",
    val jpegQuality: Int = 75, val captureMaxSide: Int = 1280, val chargingOnly: Boolean = false, val batteryPauseBelowPct: Int = 0,
    val diagnosticsEnabled: Boolean = false, val diagnosticsIntervalSeconds: Int = 60,
    val appCollectionRules: String = AppCollectionRules.DEFAULT, val metadataEnabled: Boolean = true,
    val syncPaused: Boolean = false, val syncMode: String = "batch", val syncIntervalMinutes: Int = 1, val syncBatchSize: Int = 30,
    val mediaCollectionEnabled: Boolean = false, val screenCollectionEnabled: Boolean = true,
    val notificationCollectionEnabled: Boolean = false, val deviceEventCollectionEnabled: Boolean = false,
    val syncChargingOnly: Boolean = false, val syncBatteryNotLow: Boolean = false, val imageDedupeMode: String = "balanced",
    val localContentOcr: Boolean = false, val ocrMode: String = "chinese", val ocrAppModes: String = "{}",
    val imageDedupeDiagnosticsEnabled: Boolean = false,
    val policyMigrationVersion: Int = LegacyPolicyMigration.CURRENT_VERSION,
    val screenScopeMode: String = ScopeMode.BLACKLIST.wire,
    val screenWhitelistPackages: String = "",
    val durationCollectionEnabled: Boolean = true,
    val durationScopeMode: String = ScopeMode.BLACKLIST.wire,
    val durationPackages: String = "",
    val notificationScopeMode: String = ScopeMode.BLACKLIST.wire,
    val notificationPackages: String = "",
    val notificationContentLevel: String = ContentLevel.CONTENT.wire,
    val mediaScopeMode: String = ScopeMode.BLACKLIST.wire,
    val mediaPackages: String = "",
    val mediaContentLevel: String = ContentLevel.CONTENT.wire,
    val projectionAllowStandaloneFullDisplay: Boolean = false
) {
    /** Sending pause never changes screen/media/privacy authorization or an in-flight capture. */
    fun captureStamp() = SourceRules.hash(copy(syncPaused = false).toString())
    fun sameCaptureConfiguration(other: CollectorConfig?) = other != null && copy(syncPaused = false) == other.copy(syncPaused = false)
    fun observesSystem() = (mediaCollectionEnabled && metadataEnabled) || notificationCollectionEnabled || deviceEventCollectionEnabled
    fun hasAnyCaptureSource() = screenCollectionEnabled || observesSystem() || durationCollectionEnabled
    val pageRules by lazy { UiPageRules.parse(uiPageRules) }
    val collectionRules by lazy { AppCollectionRules.parse(appCollectionRules) }
    fun effectiveMode() = if (collectionRules.mayCollectContent()) mode else "accessibility"
    fun connectionToken(): String = if (!authSignedOut && (authExpiresAt == 0L || authExpiresAt > System.currentTimeMillis()) && (authProcess.isBlank() || authProcess == LoginProcess.id)) token else ""
    fun hasSyncConnection() = server.isNotBlank() && connectionToken().length >= 32
    fun syncPolicy() = SyncPolicy(syncMode, syncIntervalMinutes, syncBatchSize)
    fun validateConnection() {
        PrivacyRules.validateEndpoint(server, debugHttp, BuildConfig.DEBUG)
        require(connectionToken().length >= 32) { MoteI18n.text("节点令牌至少需要 32 个字符") }
    }
    fun validate() {
        require(uiPageMode in UiPageRules.modes); UiPageRules.parse(uiPageRules)
        require(!collectionRules.mayCollectStructured() || mode == "accessibility") { "Structured collection requires accessibility capture mode" }
        uploadGate.validate()
        if (server.isNotBlank()) PrivacyRules.validateEndpoint(server, debugHttp, BuildConfig.DEBUG)
        require(token.isBlank() || token.length >= 32) { MoteI18n.text("节点令牌至少需要 32 个字符；留空时仅保存在本机") }
        syncPolicy().validate()
        OcrPolicy.validate(ocrMode, ocrAppModes)
        require(imageDedupeMode in setOf("off", "exact", "conservative", "balanced", "aggressive")) { MoteI18n.text("图片去重档位无效") }
        require(deviceName.isNotBlank() && deviceName.length <= 128) { MoteI18n.text("填写 1..128 字符的设备名称") }
        require(intervalSeconds in 5..300) { MoteI18n.text("采集间隔为 5..300 秒") }
        Mask.parse(masks)
        AppCollectionRules.parse(appCollectionRules)
        ScopeMode.from(screenScopeMode)
        ScopeMode.from(durationScopeMode)
        ScopeMode.from(notificationScopeMode)
        ScopeMode.from(mediaScopeMode)
        ContentLevel.from(notificationContentLevel)
        ContentLevel.from(mediaContentLevel)
        AppScopePolicy.validatePackages(screenWhitelistPackages)
        AppScopePolicy.validatePackages(durationPackages)
        AppScopePolicy.validatePackages(notificationPackages)
        AppScopePolicy.validatePackages(mediaPackages)
        require(mode in setOf("accessibility", "projection"))
        require(jpegQuality in 40..95 && captureMaxSide in 640..2560 && batteryPauseBelowPct in 0..95) { MoteI18n.text("检查 JPEG 质量、图片最长边或电量配置") }
        require(diagnosticsIntervalSeconds in 15..3600) { MoteI18n.text("诊断采样间隔为 15..3600 秒") }
    }
}

class SettingsWriteFailure : IllegalStateException(MoteI18n.text("无法持久保存设置，检查存储空间"))
class SettingsChangedFailure : IllegalStateException(MoteI18n.text("已保存设置发生变化，页面已更新；检查后重新保存"))

class Settings(private val context: Context) {
    init { LocalDataFormat.requireCurrent(context) }
    private val prefs = context.getSharedPreferences("mote", Context.MODE_PRIVATE)
    private val secret = context.secretBox()
    private val credentialValue = CredentialValue(RuntimeProfile.current, secret)
    init { read() }
    val deviceId: String get() = synchronized(Settings::class.java) {
        prefs.getString("deviceId", null) ?: UUID.randomUUID().toString().also { prefs.edit().putString("deviceId", it).commit() }
    }
    var enabled: Boolean get() = prefs.getBoolean("enabled", false); set(value) {
        if (!value) {
            MediaCollectionService.suspendObservation()
            runCatching { UsageDurationCollector.recordPause(context) }
        }
        prefs.edit().putBoolean("enabled", value).commit()
        CaptureAccessibilityService.instance?.refreshSchedule()
        runCatching { UsageDurationCollector.schedule(context, this, read()) }
        runCatching { HeartbeatWorker.stateChanged(context, read()) }
    }
    fun read(): CollectorConfig = synchronized(Settings::class.java) {
        if (!prefs.contains("configurationFormat")) check(prefs.all.isEmpty()) { MoteI18n.text(LocalDataFormat.RESET_MESSAGE) }
        val storedFormat = prefs.getInt("configurationFormat", 0)
        if (prefs.contains("configurationFormat")) {
            val supportedFormat = storedFormat == CONFIGURATION_FORMAT_VERSION || storedFormat == LEGACY_CONFIGURATION_FORMAT_VERSION
            // Upgrade pre-tier profiles atomically. Missing both keys still indicates a partial profile.
            if (supportedFormat && !prefs.contains("networkPolicy") && prefs.contains("wifiOnly")) {
                val previous = SyncNetworkPolicy.fromLegacy(prefs.getBoolean("wifiOnly", true))
                if (!prefs.edit().putString("networkPolicy", previous.wire).remove("wifiOnly").commit()) throw SettingsWriteFailure()
            }
            check(supportedFormat && configurationKeys.all(prefs::contains)) { MoteI18n.text(LocalDataFormat.RESET_MESSAGE) }
        }
        // SharedPreferences already keeps values in memory. Compare only configuration keys,
        // so status/counter writes never rebuild a snapshot or decrypt credentials.
        val stored = prefs.all
        if (retiredControls.any(stored::containsKey)) {
            val editor = prefs.edit()
            retiredControls.forEach(editor::remove)
            if (!editor.commit()) throw SettingsWriteFailure()
        }
        val values = stored.filterKeys { it in configurationKeys || it in optionalConfigurationKeys }
        if (cachedPrefs === prefs && cachedValues == values) return@synchronized requireNotNull(cachedConfig)
        val hasMigration = prefs.contains("policyMigrationVersion")
        val rawConfig = CollectorConfig(
        uiPageMode = prefs.getString("uiPageMode", "ui_preferred")!!, uiPageRules = prefs.getString("uiPageRules", "[]")!!,
        uploadGate = UploadGateConfig(prefs.getBoolean("uploadGateEnabled", true), prefs.getString("uploadGateText", "")!!, prefs.getString("uploadGateFailure", "hold")!!),
        authSignedOut = prefs.getBoolean("authSignedOut", false), authExpiresAt = prefs.getLong("authExpiresAt", 0), authProcess = prefs.getString("authProcess", "")!!,
        server = prefs.getString("server", BuildConfig.DEFAULT_SERVER)!!,
        token = credentials(prefs.getString("token", null)),
        deviceName = prefs.getString("deviceName", Build.MODEL)!!,
        intervalSeconds = prefs.getInt("interval", 30),
        networkPolicy = SyncNetworkPolicy.from(prefs.getString("networkPolicy", SyncNetworkPolicy.TEXT_ANY_MEDIA_WIFI.wire)!!), excludedPackages = prefs.getString("excluded", "")!!,
        masks = prefs.getString("masks", "")!!,
        debugHttp = prefs.getBoolean("debugHttp", RuntimeProfile.current.developerTools), mode = prefs.getString("mode", ScreenshotEnginePolicy.engine(Build.VERSION.SDK_INT))!!,
        jpegQuality = prefs.getInt("jpegQuality", 75), captureMaxSide = prefs.getInt("captureMaxSide", 1280),
        chargingOnly = prefs.getBoolean("chargingOnly", false), batteryPauseBelowPct = prefs.getInt("batteryPauseBelowPct", 0),
        diagnosticsEnabled = prefs.getBoolean("diagnosticsEnabled", RuntimeProfile.current.detailedDiagnostics), diagnosticsIntervalSeconds = prefs.getInt("diagnosticsIntervalSeconds", 60),
        appCollectionRules = prefs.getString("appCollectionRules", AppCollectionRules.DEFAULT)!!,
        metadataEnabled = prefs.getBoolean("metadataEnabled", true),
        syncPaused = prefs.getBoolean("syncPaused", false), syncMode = prefs.getString("syncMode", "batch")!!,
        syncIntervalMinutes = prefs.getInt("syncIntervalMinutes", 1), syncBatchSize = prefs.getInt("syncBatchSize", 30).coerceIn(1, 500),
        mediaCollectionEnabled = prefs.getBoolean("mediaCollectionEnabled", false), screenCollectionEnabled = prefs.getBoolean("screenCollectionEnabled", true),
        notificationCollectionEnabled = prefs.getBoolean("notificationCollectionEnabled", false), deviceEventCollectionEnabled = prefs.getBoolean("deviceEventCollectionEnabled", false),
        syncChargingOnly = prefs.getBoolean("syncChargingOnly", false), syncBatteryNotLow = prefs.getBoolean("syncBatteryNotLow", false), imageDedupeMode = prefs.getString("imageDedupeMode", "balanced")!!,
        imageDedupeDiagnosticsEnabled = prefs.getBoolean("imageDedupeDiagnosticsEnabled", false),
        localContentOcr = false, ocrMode = prefs.getString("ocrMode", "chinese")!!, ocrAppModes = prefs.getString("ocrAppModes", "{}")!!,
        policyMigrationVersion = if (hasMigration) prefs.getInt("policyMigrationVersion", LegacyPolicyMigration.CURRENT_VERSION) else 0,
        screenScopeMode = prefs.getString("screenScopeMode", ScopeMode.BLACKLIST.wire)!!,
        screenWhitelistPackages = prefs.getString("screenWhitelistPackages", "")!!,
        durationCollectionEnabled = prefs.getBoolean("durationCollectionEnabled", true),
        durationScopeMode = prefs.getString("durationScopeMode", ScopeMode.BLACKLIST.wire)!!,
        durationPackages = prefs.getString("durationPackages", "")!!,
        notificationScopeMode = prefs.getString("notificationScopeMode", ScopeMode.BLACKLIST.wire)!!,
        notificationPackages = prefs.getString("notificationPackages", "")!!,
        notificationContentLevel = prefs.getString("notificationContentLevel", ContentLevel.CONTENT.wire)!!,
        mediaScopeMode = prefs.getString("mediaScopeMode", ScopeMode.BLACKLIST.wire)!!,
        mediaPackages = prefs.getString("mediaPackages", "")!!,
        mediaContentLevel = prefs.getString("mediaContentLevel", ContentLevel.CONTENT.wire)!!,
        projectionAllowStandaloneFullDisplay = prefs.getBoolean("projectionAllowStandaloneFullDisplay", false)
    )
        val needsMigration = prefs.contains("configurationFormat") && (storedFormat < CONFIGURATION_FORMAT_VERSION || !hasMigration || rawConfig.policyMigrationVersion < LegacyPolicyMigration.CURRENT_VERSION)
        val config = if (!prefs.contains("configurationFormat")) {
            rawConfig.copy(
                policyMigrationVersion = LegacyPolicyMigration.CURRENT_VERSION,
                uiPageMode = "ui_preferred",
                localContentOcr = false,
                excludedPackages = rawConfig.excludedPackages.ifBlank { SuggestedPrivacyExclusions.packages.joinToString("\n") },
                appCollectionRules = AppCollectionRules.CONTENT_DEFAULT,
                imageDedupeMode = "balanced"
            )
        } else if (needsMigration) {
            LegacyPolicyMigration.migrate(rawConfig.copy(policyMigrationVersion = if (storedFormat < CONFIGURATION_FORMAT_VERSION) 0 else rawConfig.policyMigrationVersion))
        } else {
            rawConfig
        }
        if (!prefs.contains("configurationFormat")) {
            val editor = prefs.edit().putBoolean("enabled", prefs.getBoolean("enabled", false))
            configurationValues(config, "").forEach { (key, value) -> when (value) {
                is String -> editor.putString(key, value); is Int -> editor.putInt(key, value)
                is Long -> editor.putLong(key, value); is Boolean -> editor.putBoolean(key, value)
                else -> error("Unsupported configuration value")
            } }
            if (!editor.commit()) throw SettingsWriteFailure()
        } else if (needsMigration) {
            // Atomically commit new policy keys and advance configurationFormat from 4 -> 5
            // so downgrading to a pre-A1 build fails closed instead of ignoring new privacy restrictions.
            val editor = prefs.edit().putInt("configurationFormat", CONFIGURATION_FORMAT_VERSION)
            policyValues(config).forEach { (key, value) -> when (value) {
                is String -> editor.putString(key, value); is Int -> editor.putInt(key, value)
                is Long -> editor.putLong(key, value); is Boolean -> editor.putBoolean(key, value)
                else -> error("Unsupported configuration value")
            } }
            if (!editor.commit()) throw SettingsWriteFailure()
        }
        val latestValues = prefs.all.filterKeys { it in configurationKeys || it in optionalConfigurationKeys }
        cachedPrefs = prefs; cachedValues = latestValues; cachedConfig = config
        config
    }
    private fun credentials(ciphertext: String?): String {
        if (ciphertext == null) return ""
        if (cachedCiphertext != ciphertext) {
            cachedToken = credentialValue.decode(ciphertext)
            cachedCiphertext = ciphertext
        }
        return cachedToken
    }
    private fun policyValues(c: CollectorConfig): Map<String, Any> = mapOf(
        "policyMigrationVersion" to LegacyPolicyMigration.CURRENT_VERSION,
        "uiPageMode" to "ui_preferred",
        "localContentOcr" to false,
        "screenScopeMode" to c.screenScopeMode,
        "screenWhitelistPackages" to c.screenWhitelistPackages,
        "durationCollectionEnabled" to c.durationCollectionEnabled,
        "durationScopeMode" to c.durationScopeMode,
        "durationPackages" to c.durationPackages,
        "notificationScopeMode" to c.notificationScopeMode,
        "notificationPackages" to c.notificationPackages,
        "notificationContentLevel" to c.notificationContentLevel,
        "mediaScopeMode" to c.mediaScopeMode,
        "mediaPackages" to c.mediaPackages,
        "mediaContentLevel" to c.mediaContentLevel,
        "projectionAllowStandaloneFullDisplay" to c.projectionAllowStandaloneFullDisplay
    )
    private fun configurationValues(c: CollectorConfig, origin: String): Map<String, Any> = mapOf(
            "configurationFormat" to CONFIGURATION_FORMAT_VERSION, "authSignedOut" to c.authSignedOut, "authExpiresAt" to c.authExpiresAt, "authProcess" to c.authProcess,
            "uiPageMode" to "ui_preferred", "uiPageRules" to c.uiPageRules,
            "uploadGateEnabled" to c.uploadGate.enabled, "uploadGateText" to c.uploadGate.blockedText, "uploadGateFailure" to c.uploadGate.failureAction,
            "localContentOcr" to false, "ocrMode" to c.ocrMode, "ocrAppModes" to c.ocrAppModes, "imageDedupeMode" to c.imageDedupeMode, "imageDedupeDiagnosticsEnabled" to c.imageDedupeDiagnosticsEnabled,
            "syncPaused" to c.syncPaused, "dataOrigin" to origin, "syncMode" to c.syncMode, "syncIntervalMinutes" to c.syncIntervalMinutes,
            "syncChargingOnly" to c.syncChargingOnly, "syncBatteryNotLow" to c.syncBatteryNotLow,
"syncBatchSize" to c.syncBatchSize, "server" to c.server.trim().trimEnd('/'),
            "token" to (prefs.getString("token", null)?.takeIf { credentials(it) == c.token }
                ?: credentialValue.encode(c.token)),
            "deviceName" to c.deviceName, "interval" to c.intervalSeconds,
            "networkPolicy" to c.networkPolicy.wire, "excluded" to c.excludedPackages, "masks" to c.masks,
            "debugHttp" to c.debugHttp, "mode" to c.mode, "appCollectionRules" to c.appCollectionRules, "metadataEnabled" to c.metadataEnabled,
            "jpegQuality" to c.jpegQuality, "captureMaxSide" to c.captureMaxSide, "chargingOnly" to c.chargingOnly,
            "notificationCollectionEnabled" to c.notificationCollectionEnabled, "deviceEventCollectionEnabled" to c.deviceEventCollectionEnabled,
            "mediaCollectionEnabled" to c.mediaCollectionEnabled, "screenCollectionEnabled" to c.screenCollectionEnabled, "batteryPauseBelowPct" to c.batteryPauseBelowPct,
            "diagnosticsEnabled" to c.diagnosticsEnabled, "diagnosticsIntervalSeconds" to c.diagnosticsIntervalSeconds) + policyValues(c)

    fun save(c: CollectorConfig, expected: CollectorConfig? = null, confirmCentralEndpoint: Boolean = false) = synchronized(Settings::class.java) {
        if (expected != null && read() != expected) throw SettingsChangedFailure()
        c.validate()
        val origin = originAfterChange(c)
        val values = configurationValues(c, origin)
        val currentConnection = read()
        val generation = if (SourceRules.target(currentConnection.server, currentConnection.token) != SourceRules.target(c.server, c.token) || currentConnection.authSignedOut != c.authSignedOut || currentConnection.authExpiresAt != c.authExpiresAt || currentConnection.authProcess != c.authProcess) UUID.randomUUID().toString() else connectionGeneration()
        val chosenValues = values + ("connectionGeneration" to generation)
        val committedValues = if (confirmCentralEndpoint) chosenValues + ("centralEndpoint" to c.server.trim().trimEnd('/')) else chosenValues
        val previous = committedValues.keys.associateWith { prefs.all[it] }
        fun write(items: Map<String, Any?>): Boolean {
            val edit = prefs.edit()
            items.forEach { (key, value) -> when (value) {
                null -> edit.remove(key); is String -> edit.putString(key, value); is Int -> edit.putInt(key, value)
                is Long -> edit.putLong(key, value); is Boolean -> edit.putBoolean(key, value)
                else -> error("Unsupported configuration value")
            } }
            return edit.commit()
        }
        if (!write(committedValues)) {
            if (!write(previous)) { enabled = false; status("error", MoteI18n.text("设置保存与恢复均未持久完成，采集已停止。检查存储空间并重试。")) }
            throw SettingsWriteFailure()
        }
        /* Configuration is committed as one snapshot; status counters are never rolled back. */
        val priorGeneration = previous["connectionGeneration"] as? String
        if (priorGeneration != null && priorGeneration != generation) NativeAskPlugin.retireCaptures(context, priorGeneration)
    }
    fun rejectCredential(url: String, token: String) = synchronized(Settings::class.java) {
        val current = read()
        if (token.isBlank() || token != current.connectionToken()) return@synchronized
        val origin = current.server.toHttpUrlOrNull() ?: return@synchronized
        if (url.startsWith("${origin}api/")) signOut()
    }
    fun signOut() = synchronized(Settings::class.java) {
        val priorGeneration = prefs.getString("connectionGeneration", null)
        if (!prefs.edit().putBoolean("authSignedOut", true).putString("connectionGeneration", UUID.randomUUID().toString()).commit()) throw SettingsWriteFailure()
        if (priorGeneration != null) NativeAskPlugin.retireCaptures(context, priorGeneration)
    }
    fun centralEndpoint(): String = prefs.getString("centralEndpoint", "")!!
    fun saveConnection(server: String, token: String, deviceName: String, debugHttp: Boolean) = synchronized(Settings::class.java) {
        val next = read().copy(server = server, token = token, deviceName = deviceName, debugHttp = debugHttp, authSignedOut = false, authExpiresAt = 0, authProcess = "")
        next.validateConnection(); save(next, confirmCentralEndpoint = true)
    }
    fun signIn(server: String, token: String, durationMs: Long) = synchronized(Settings::class.java) {
        require(durationMs in setOf(0L, 86400000L, 604800000L, 2592000000L))
        val next = read().copy(server = server, token = token, authSignedOut = false,
            authExpiresAt = if (durationMs == 0L) 0 else System.currentTimeMillis() + durationMs,
            authProcess = if (durationMs == 0L) LoginProcess.id else "")
        next.validateConnection(); save(next, confirmCentralEndpoint = true)
    }
    /** Sticky while records or prepared submissions exist, including after disconnecting. */
    fun dataOrigin(): String = dataOrigin(context)
    fun hasPendingData(): Boolean = context.captureContexts().hasPendingConnectionWork() || context.localSources().sources().any { it.binaryFiles() && context.fileArchives().needsPreparation(it.id) } || context.queue().hasPendingConnectionWork() || BulkDedupeStore(context).quarantine().hasUnboundRecords() || BulkDedupeStore(context).quarantine().hasPendingConnectionWork() || QuickNotes.draft(context).read().prepared != null || context.recordDraftStore().pendingSubmission { context.queue().capture(it) != null } ||
        context.localSources().pendingSync().count > 0 || dev.mote.collector.meeting.MeetingRecordingService.runningSession != null || dev.mote.collector.meeting.MeetingRecordingUploader.active.get() || context.meetingRecordings().hasPendingConnectionWork()
    internal fun connectionGeneration(): String = synchronized(Settings::class.java) {
        prefs.getString("connectionGeneration", null) ?: UUID.randomUUID().toString().also {
            if (!prefs.edit().putString("connectionGeneration", it).commit()) throw SettingsWriteFailure()
        }
    }
    /** React to a committed login change even if a read is blocked, or this tab is hidden. */
    internal fun observeConnection(onChange: () -> Unit): () -> Unit {
        val listener = android.content.SharedPreferences.OnSharedPreferenceChangeListener { _, key ->
            if (key == null || key == "connectionGeneration") onChange()
        }
        prefs.registerOnSharedPreferenceChangeListener(listener)
        return { prefs.unregisterOnSharedPreferenceChangeListener(listener) }
    }
    // Only the admission fields can invalidate an in-flight transfer. Do not copy prefs.all,
    // rebuild policy objects or decrypt credentials at each request-body or response chunk.
    internal fun sameTransferPolicy(config: CollectorConfig): Boolean =
        prefs.getBoolean("syncPaused", false) == config.syncPaused &&
            prefs.getString("networkPolicy", null) == config.networkPolicy.wire &&
            prefs.getBoolean("syncChargingOnly", false) == config.syncChargingOnly &&
            prefs.getBoolean("syncBatteryNotLow", false) == config.syncBatteryNotLow
    private fun originAfterChange(next: CollectorConfig): String {
        val previous = dataOrigin()
        val current = read()
        if (current.server == next.server && current.token == next.token) return previous
        if (!hasPendingData()) {
            if (previous.isNotBlank() && previous != (if (next.hasSyncConnection()) next.server.trim().trimEnd('/') else "")) context.queue().pinRetainedOrigin(previous)
            return if (next.hasSyncConnection()) next.server.trimEnd('/') else ""
        }
        require(previous.isBlank() || next.server.isBlank() || previous == next.server.trimEnd('/')) { MoteI18n.text("待同步资料属于原节点，先同步到原节点；清空连接不会解除资料绑定") }
        return previous.ifBlank { if (next.hasSyncConnection()) next.server.trimEnd('/') else "" }
    }
    fun lastSyncDispatch(): Long = prefs.getLong("lastSyncDispatch", 0)
    fun syncDispatched(at: Long) { prefs.edit().putLong("lastSyncDispatch", at).apply() }
    fun lastAcknowledgedAt(): String? {
        val snapshot = SyncQueueStore.get(context).metrics.snapshot()
        return snapshot.lastAckedAtMs?.takeIf { snapshot.lastAckOrigin == read().server.trimEnd('/') }
            ?.let { java.time.Instant.ofEpochMilli(it).toString() }
    }
    fun syncState(): String = prefs.getString("syncState", "idle")!!
    internal fun syncRequestRejected(): Boolean = prefs.getBoolean("syncRequestRejected", false)
    internal fun syncRequestRejected(value: Boolean) { prefs.edit().putBoolean("syncRequestRejected", value).apply() }
    internal fun storedSyncStatus(): StoredSyncStatus {
        val values = prefs.all
        return StoredSyncStatus(values["syncState"] as? String ?: "idle", values["uploadStatus"] as? String ?: MoteI18n.text("尚未上传"))
    }
    fun syncStatus(state: String, message: String) = synchronized(Settings::class.java) {
        if (syncState() != state || uploadStatus() != message)
            prefs.edit().putString("syncState", state).putString("uploadStatus", message).apply()
    }
    companion object {
        /** Queue access needs only the committed origin, even while the configuration monitor is held. */
        internal fun dataOrigin(context: Context): String = requireNotNull(
            context.getSharedPreferences("mote", Context.MODE_PRIVATE).getString("dataOrigin", null)
        ) { MoteI18n.text(LocalDataFormat.RESET_MESSAGE) }

        private val retiredControls = setOf("nsfwEnabled", "qwenPolicy", "localReview", "packedUpload")
        const val LEGACY_CONFIGURATION_FORMAT_VERSION = LocalDataFormat.VERSION
        /** Configuration format 5 prevents downgraded pre-A1 builds from ignoring decoupled whitelist/content restrictions. */
        const val CONFIGURATION_FORMAT_VERSION = 5
        private var cachedPrefs: android.content.SharedPreferences? = null
        private var cachedValues: Map<String, *>? = null
        private var cachedConfig: CollectorConfig? = null
        private var cachedCiphertext: String? = null
        private var cachedToken = ""
        private val configurationKeys = setOf("configurationFormat", "dataOrigin", "authSignedOut", "authExpiresAt", "authProcess", "uiPageMode", "uiPageRules", "uploadGateEnabled", "uploadGateText", "uploadGateFailure", "appCollectionRules", "batteryPauseBelowPct", "captureMaxSide", "chargingOnly", "debugHttp", "deviceEventCollectionEnabled", "deviceName", "diagnosticsEnabled", "diagnosticsIntervalSeconds", "enabled", "excluded", "imageDedupeDiagnosticsEnabled", "imageDedupeMode", "interval", "jpegQuality", "masks", "mediaCollectionEnabled", "metadataEnabled", "mode", "notificationCollectionEnabled", "ocrAppModes", "ocrMode", "screenCollectionEnabled", "server", "syncBatchSize", "syncBatteryNotLow", "syncChargingOnly", "syncIntervalMinutes", "syncMode", "token", "networkPolicy")
        private val optionalConfigurationKeys = setOf(
            "syncPaused", "localContentOcr", "policyMigrationVersion",
            "screenScopeMode", "screenWhitelistPackages",
            "durationCollectionEnabled", "durationScopeMode", "durationPackages",
            "notificationScopeMode", "notificationPackages", "notificationContentLevel",
            "mediaScopeMode", "mediaPackages", "mediaContentLevel",
            "projectionAllowStandaloneFullDisplay"
        )

    }
    fun status(state: String, message: String) {
        val changed = state() != state
        if (!changed && message() == message) return
        prefs.edit().putString("state", state).putString("message", message).putLong("statusAt", System.currentTimeMillis()).apply()
        if (changed) runCatching { HeartbeatWorker.stateChanged(context, read()) }
    }
    fun state(): String = prefs.getString("state", "paused")!!
    fun message(): String = prefs.getString("message", MoteI18n.text("尚未开始采集"))!!
    fun statusAt(): Long = prefs.getLong("statusAt", 0)
    fun captured(at: String) { prefs.edit().putString("lastCapture", at).apply() }
    fun lastCapture(): String? = prefs.getString("lastCapture", null)
    fun capturePreviewSeen(): Boolean = prefs.getBoolean("capturePreviewSeen", false)
    fun capturePreviewAccepted() { if (!prefs.edit().putBoolean("capturePreviewSeen", true).commit()) throw SettingsWriteFailure() }
    /** A temporary privacy pause, separate from the saved choice of sources; resuming still needs the preview. */
    fun screenPausedAt(): Long? = prefs.getLong("screenPausedAt", 0).takeIf { it > 0 }
    fun screenPaused(at: Long?) { prefs.edit().apply { if (at == null) remove("screenPausedAt") else putLong("screenPausedAt", at) }.apply() }
    fun screenStatus(message: String) { if (prefs.getString("screenMessage", null) != message) prefs.edit().putString("screenMessage", message).apply() }
    fun screenStatus(): String = prefs.getString("screenMessage", MoteI18n.text("尚未开始采集"))!!
    fun uploadStatus(message: String) { prefs.edit().putString("uploadStatus", message).apply() }
    fun uploadStatus(): String = prefs.getString("uploadStatus", MoteI18n.text("尚未上传"))!!
}


internal object LoginProcess { val id: String = UUID.randomUUID().toString() }
