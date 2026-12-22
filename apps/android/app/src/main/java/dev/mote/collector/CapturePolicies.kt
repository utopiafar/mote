package dev.mote.collector

import org.json.JSONObject

enum class ScopeMode(val wire: String) {
    BLACKLIST("blacklist"),
    WHITELIST("whitelist");

    companion object {
        fun from(value: String): ScopeMode = entries.singleOrNull { it.wire == value }
            ?: throw IllegalArgumentException(MoteI18n.text("应用范围模式无效"))
    }
}

enum class ContentLevel(val wire: String) {
    CONTENT("content"),
    ACTIVITY_ONLY("activity_only");

    companion object {
        fun from(value: String): ContentLevel = entries.singleOrNull { it.wire == value }
            ?: throw IllegalArgumentException(MoteI18n.text("内容采集级别无效"))
    }
}

enum class ObservationLevel { OFF, ACTIVITY, CONTENT }

/**
 * Explicit, deterministic app scope filter.
 * Empty whitelist always fails closed (allows nothing) and never falls back to permissive defaults.
 */
data class AppScopePolicy(val mode: ScopeMode, val packages: Set<String>) {
    fun allows(appId: String): Boolean {
        if (appId.isBlank()) return false
        return when (mode) {
            ScopeMode.BLACKLIST -> appId !in packages
            ScopeMode.WHITELIST -> appId in packages
        }
    }

    fun requiresWindowIdentity(): Boolean = when (mode) {
        ScopeMode.BLACKLIST -> packages.isNotEmpty()
        ScopeMode.WHITELIST -> true
    }

    fun allowsVisibleWindows(windows: WindowSnapshot): Boolean {
        if (requiresWindowIdentity() && (!windows.trustworthy || windows.packages.isEmpty())) return false
        if (windows.packages.any { it.isBlank() }) return false
        return when (mode) {
            ScopeMode.BLACKLIST -> windows.packages.none { it in packages }
            ScopeMode.WHITELIST -> windows.packages.isNotEmpty() && windows.packages.all { it in packages }
        }
    }

    companion object {
        private val packagePattern = Regex("[A-Za-z][A-Za-z0-9_]*(?:\\.[A-Za-z][A-Za-z0-9_]*)*")

        fun parsePackages(raw: String): Set<String> = raw.split(',', '\n')
            .map(String::trim)
            .filter(String::isNotEmpty)
            .toCollection(linkedSetOf())

        fun validatePackages(raw: String) {
            val entries = parsePackages(raw)
            require(entries.size <= 200) { MoteI18n.text("最多200项应用规则") }
            entries.forEach { id ->
                require(id.length <= 255 && packagePattern.matches(id)) { MoteI18n.text("输入完整应用包名") }
            }
        }

        fun formatPackages(packages: Collection<String>): String = packages.map(String::trim)
            .filter(String::isNotEmpty)
            .distinct()
            .sorted()
            .joinToString("\n")
    }
}

/** Shared with the Central defaults and the stricter calibration fence. */
object SuggestedPrivacyExclusions {
    val credentialApps = setOf(
        "com.agilebits.onepassword",
        "com.onepassword.android",
        "com.x8bit.bitwarden",
        "keepass2android.keepass2android",
        "com.google.android.apps.authenticator2",
        "com.azure.authenticator",
        "com.authy.authy"
    )

    val packages: List<String> = listOf(
        "com.eg.android.AlipayGphone",
        "com.unionpay",
        "com.icbc",
        "com.chinamworld.main",
        "com.cmbchina.pb",
        "com.abchina.ebank",
        "com.bankcomm.Bankcomm",
        "com.pingan.paces.ccms"
    ) + credentialApps
}

/** Soft defaults for visible content only. Never infer sensitivity from arbitrary substrings. */
internal object SystemNoiseSurfaces {
    private val packages = setOf(
        "com.miui.home", "com.google.android.apps.nexuslauncher", "com.huawei.android.launcher",
        "com.oppo.launcher", "com.vivo.launcher", "com.sec.android.app.launcher",
        "com.oneplus.launcher", "com.hihonor.android.launcher", "com.android.settings",
        "com.android.systemui", "miui.systemui.plugin", "com.android.keyguard",
        "com.android.permissioncontroller", "com.google.android.permissioncontroller",
        "com.android.packageinstaller", "com.google.android.packageinstaller",
        "com.samsung.android.honeyboard", "com.touchtype.swiftkey", "com.sohu.inputmethod.sogou",
        "com.lastpass.lpandroid", "com.dashlane", "com.beemdevelopment.aegis",
        "org.fedorahosted.freeotp", "com.bitwarden.app"
    ) + SuggestedPrivacyExclusions.credentialApps
    private val imeSegment = Regex("""(?:^|\.)(?:inputmethod|ime)(?:\.|$)""")

    fun isDefaultSuppressed(packageName: String): Boolean =
        packageName in packages || packageName.startsWith("com.android.launcher") ||
            imeSegment.containsMatchIn(packageName)
}

internal object RecommendedNotificationApps {
    val packages = listOf(
        "com.tencent.mm", "com.eg.android.AlipayGphone", "com.sankuai.meituan",
        "com.taobao.taobao", "com.jingdong.app.mall", "com.ss.android.lark",
        "com.alibaba.android.rimet", "com.android.calendar", "com.google.android.calendar",
        "com.miui.calendar"
    )
}

/** Orthogonal runtime policy decisions for non-screen capture channels. */
object CapturePolicies {
    fun screenScope(config: CollectorConfig): AppScopePolicy {
        val mode = ScopeMode.from(config.screenScopeMode)
        val packages = when (mode) {
            ScopeMode.BLACKLIST -> PrivacyRules.exclusions(config.excludedPackages)
            ScopeMode.WHITELIST -> AppScopePolicy.parsePackages(config.screenWhitelistPackages)
        }
        return AppScopePolicy(mode, packages)
    }

    fun durationScope(config: CollectorConfig): AppScopePolicy =
        AppScopePolicy(ScopeMode.from(config.durationScopeMode), AppScopePolicy.parsePackages(config.durationPackages))

    fun notificationScope(config: CollectorConfig): AppScopePolicy =
        AppScopePolicy(ScopeMode.from(config.notificationScopeMode), AppScopePolicy.parsePackages(config.notificationPackages))

    fun mediaScope(config: CollectorConfig): AppScopePolicy =
        AppScopePolicy(ScopeMode.from(config.mediaScopeMode), AppScopePolicy.parsePackages(config.mediaPackages))

    fun allowsDuration(appId: String, config: CollectorConfig): Boolean {
        val effective = effectiveConfig(config)
        if (!effective.durationCollectionEnabled || appId.isBlank()) return false
        return durationScope(effective).allows(appId)
    }

    fun notificationLevel(appId: String, config: CollectorConfig): ObservationLevel {
        val effective = effectiveConfig(config)
        if (appId.isBlank() || !notificationScope(effective).allows(appId)) return ObservationLevel.OFF
        return if (ContentLevel.from(effective.notificationContentLevel) == ContentLevel.CONTENT) {
            ObservationLevel.CONTENT
        } else {
            ObservationLevel.ACTIVITY
        }
    }

    fun mediaLevel(appId: String, config: CollectorConfig): ObservationLevel {
        val effective = effectiveConfig(config)
        if (appId.isBlank() || !mediaScope(effective).allows(appId)) return ObservationLevel.OFF
        return if (ContentLevel.from(effective.mediaContentLevel) == ContentLevel.CONTENT) {
            ObservationLevel.CONTENT
        } else {
            ObservationLevel.ACTIVITY
        }
    }

    internal fun effectiveConfig(config: CollectorConfig): CollectorConfig =
        if (config.policyMigrationVersion >= LegacyPolicyMigration.CURRENT_VERSION) config
        else LegacyPolicyMigration.migrate(config)
}

/**
 * Atomic, lossless, zero-scope-widening migration from legacy format-4 AppCollectionRules
 * to decoupled per-source policies.
 */
object LegacyPolicyMigration {
    const val CURRENT_VERSION = 1

    fun migrate(legacy: CollectorConfig): CollectorConfig {
        if (legacy.policyMigrationVersion >= CURRENT_VERSION) {
            return legacy.copy(localContentOcr = false, uiPageMode = "ui_preferred")
        }
        val rules = runCatching { AppCollectionRules.parse(legacy.appCollectionRules) }
            .getOrDefault(AppCollectionRules.parse(AppCollectionRules.DEFAULT))
        val excluded = PrivacyRules.exclusions(legacy.excludedPackages)

        // Duration policy: preserve legacy screenCollectionEnabled + exact default + per-app effective scope (never widen).
        val durationEnabled: Boolean
        val durationMode: ScopeMode
        val durationPackages: Set<String>
        if (!legacy.screenCollectionEnabled) {
            durationEnabled = false
            durationMode = ScopeMode.BLACKLIST
            durationPackages = excluded
        } else if (rules.defaultMode.duration) {
            durationEnabled = true
            durationMode = ScopeMode.BLACKLIST
            durationPackages = excluded + rules.apps.filterValues { !it.duration }.keys
        } else {
            val explicitlyAllowed = rules.apps.filter { (id, mode) -> mode.duration && id !in excluded }.keys
            if (explicitlyAllowed.isNotEmpty()) {
                durationEnabled = true
                durationMode = ScopeMode.WHITELIST
                durationPackages = explicitlyAllowed
            } else {
                durationEnabled = false
                durationMode = ScopeMode.BLACKLIST
                durationPackages = excluded
            }
        }

        // Preserve consented content level & per-app restrictions on upgrade:
        // - If already enabled and legacy default != CONTENT, keep ACTIVITY_ONLY (never escalate default to content).
        // - If already enabled and legacy default == CONTENT, any app explicitly overridden to a non-CONTENT mode
        //   was previously prohibited from notification bodies / media titles, so exclude it rather than escalating its content.
        fun migrateNonScreen(sourceEnabled: Boolean): Triple<ScopeMode, Set<String>, ContentLevel> {
            val contentLevel = if (sourceEnabled && rules.defaultMode != AppCollectionMode.CONTENT) {
                ContentLevel.ACTIVITY_ONLY
            } else {
                ContentLevel.CONTENT
            }
            if (rules.defaultMode == AppCollectionMode.OFF) {
                val allowed = rules.apps.filter { (id, mode) ->
                    if (id in excluded || mode == AppCollectionMode.OFF) false
                    else if (sourceEnabled && contentLevel == ContentLevel.CONTENT) mode == AppCollectionMode.CONTENT
                    else true
                }.keys
                return Triple(ScopeMode.WHITELIST, allowed, contentLevel)
            }
            val nonContentOverrides = if (sourceEnabled && contentLevel == ContentLevel.CONTENT) {
                rules.apps.filterValues { it != AppCollectionMode.CONTENT }.keys
            } else {
                rules.apps.filterValues { it == AppCollectionMode.OFF }.keys
            }
            return Triple(ScopeMode.BLACKLIST, excluded + nonContentOverrides, contentLevel)
        }

        val (notifMode, notifPkgs, notificationLevel) = migrateNonScreen(legacy.notificationCollectionEnabled)
        val (mediaMode, mediaPkgs, mediaLevel) = migrateNonScreen(legacy.mediaCollectionEnabled)

        return legacy.copy(
            policyMigrationVersion = CURRENT_VERSION,
            uiPageMode = "ui_preferred",
            localContentOcr = false,
            screenScopeMode = ScopeMode.BLACKLIST.wire,
            screenWhitelistPackages = "",
            durationCollectionEnabled = durationEnabled,
            durationScopeMode = durationMode.wire,
            durationPackages = AppScopePolicy.formatPackages(durationPackages),
            notificationScopeMode = notifMode.wire,
            notificationPackages = AppScopePolicy.formatPackages(notifPkgs),
            notificationContentLevel = notificationLevel.wire,
            mediaScopeMode = mediaMode.wire,
            mediaPackages = AppScopePolicy.formatPackages(mediaPkgs),
            mediaContentLevel = mediaLevel.wire
        )
    }

    /** Optional migration from a raw pre-A1 JSON settings object in ConfigurationArchive. */
    fun hasExplicitPolicyFields(values: JSONObject): Boolean = listOf(
        "policyMigrationVersion",
        "screenScopeMode",
        "screenWhitelistPackages",
        "durationCollectionEnabled",
        "durationScopeMode",
        "durationPackages",
        "notificationScopeMode",
        "notificationPackages",
        "notificationContentLevel",
        "mediaScopeMode",
        "mediaPackages",
        "mediaContentLevel"
    ).any(values::has)
}
