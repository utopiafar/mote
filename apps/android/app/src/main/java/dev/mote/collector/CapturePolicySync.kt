package dev.mote.collector

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject

internal data class AdaptiveScreenshotConfig(
    val enabled: Boolean = true,
    val minTextChars: Int = 40,
    val triggerOnEmptyTree: Boolean = true,
    val triggerOnTruncated: Boolean = true,
    val triggerOnLargeMediaSurface: Boolean = true,
    val largeMediaAreaRatio: Double = 0.32
)

internal data class CaptureCadenceConfig(
    val textSettleMs: Long = AccessibilityCaptureScheduler.DEFAULT_SETTLE_DELAY_MS,
    val textScrollDebounceMs: Long = AccessibilityCaptureScheduler.DEFAULT_SCROLL_DEBOUNCE_MS,
    val textCooldownMs: Long = AccessibilityCaptureScheduler.DEFAULT_MIN_COOLDOWN_MS,
    val screenshotMinIntervalMs: Long = 15_000L,
    val defaultImageDedupeMode: String = "balanced"
)

internal data class NotificationFilterConfig(
    val excludedAppIds: Set<String> = emptySet(),
    val blockedPatterns: List<String> = emptyList()
)

internal data class CentralCapturePolicy(
    val version: Int = 1,
    val revision: Long = 0L,
    val etag: String = "",
    val fetchedAtMs: Long = 0L,
    val excludedApps: Set<String> = DEFAULT_EXCLUDED_ANDROID_APPS,
    val dualCaptureApps: Set<String> = DEFAULT_DUAL_CAPTURE_ANDROID_APPS,
    val adaptiveScreenshot: AdaptiveScreenshotConfig = AdaptiveScreenshotConfig(),
    val captureCadence: CaptureCadenceConfig = CaptureCadenceConfig(),
    val notificationFilter: NotificationFilterConfig = NotificationFilterConfig(),
    val rulePacksJson: String = "[]"
) {
    val rulePacks: List<JSONObject> by lazy {
        runCatching { UiPageRules.parse(rulePacksJson) }.getOrDefault(emptyList())
    }

    companion object {
        val DEFAULT_EXCLUDED_ANDROID_APPS: Set<String> = SuggestedPrivacyExclusions.packages.toSet()

        val DEFAULT_DUAL_CAPTURE_ANDROID_APPS: Set<String> = setOf(
            "com.xingin.xhs",
            "com.taobao.taobao",
            "com.jingdong.app.mall",
            "com.sankuai.meituan",
            "com.xunmeng.pinduoduo",
            "com.ss.android.ugc.aweme"
        )

        val DEFAULT = CentralCapturePolicy()
    }
}

/**
 * Decoupled, lightweight notification filter driven purely by Central policy config.
 * Ships empty by default so capture core has no hardcoded heuristic filtering.
 */
internal object NotificationFilter {
    fun shouldDrop(appId: String, text: String, filter: NotificationFilterConfig): Boolean {
        if (appId.isBlank()) return true
        if (appId in filter.excludedAppIds) return true
        if (filter.blockedPatterns.isEmpty() || text.isBlank()) return false
        for (raw in filter.blockedPatterns) {
            val pattern = raw.trim()
            if (pattern.isEmpty() || pattern.length > 200) continue
            val matched = if (pattern.length >= 2 && pattern.startsWith("/") && pattern.endsWith("/")) {
                val expr = pattern.substring(1, pattern.length - 1)
                runCatching { Regex(expr, RegexOption.IGNORE_CASE).containsMatchIn(text) }.getOrDefault(false)
            } else {
                text.contains(pattern, ignoreCase = true)
            }
            if (matched) return true
        }
        return false
    }
}

/**
 * Synchronizes Central's unified capture policy (`GET /api/capture-policy?platform=android`)
 * and caches it locally with ETag revalidation.
 *
 * Security invariants:
 * - Never weakens local exclusions: effective exclusions are the UNION of local and Central lists.
 * - Local custom L1 rules override Central starter rules with the same rule ID.
 * - Network/parse failures fail safe to the last valid cached policy or built-in defaults.
 */
internal object CapturePolicySync {
    private const val PREFS_NAME = "mote_capture_policy"
    private const val KEY_JSON = "policy_json"
    private const val KEY_ETAG = "policy_etag"
    private const val KEY_REVISION = "policy_revision"
    private const val KEY_FETCHED_AT = "policy_fetched_at"
    private const val SYNC_INTERVAL_MS = 5 * 60 * 1000L

    @Volatile private var cached: CentralCapturePolicy? = null

    private fun stringSet(array: JSONArray?): Set<String> {
        if (array == null) return emptySet()
        val out = linkedSetOf<String>()
        for (i in 0 until minOf(array.length(), 512)) {
            val value = array.optString(i, "").trim()
            if (value.isNotEmpty() && value.length <= 256) out.add(value)
        }
        return out
    }

    private fun stringList(array: JSONArray?): List<String> {
        if (array == null) return emptyList()
        val out = mutableListOf<String>()
        for (i in 0 until minOf(array.length(), 64)) {
            val value = array.optString(i, "").trim()
            if (value.isNotEmpty() && value.length <= 200) out.add(value)
        }
        return out
    }

    fun parsePolicyEnvelope(body: JSONObject, fetchedAtMs: Long = System.currentTimeMillis()): CentralCapturePolicy {
        val revision = body.optLong("revision", 0L).coerceAtLeast(0L)
        val etag = body.optString("etag", "")
        val policy = body.getJSONObject("policy")
        val version = policy.optInt("version", 1)
        val excludedObj = policy.optJSONObject("excludedApps")
        val excludedApps = if (excludedObj != null && excludedObj.has("android")) {
            stringSet(excludedObj.optJSONArray("android"))
        } else {
            CentralCapturePolicy.DEFAULT_EXCLUDED_ANDROID_APPS
        }
        val dualObj = policy.optJSONObject("dualCaptureApps")
        val dualApps = if (dualObj != null && dualObj.has("android")) {
            stringSet(dualObj.optJSONArray("android"))
        } else {
            CentralCapturePolicy.DEFAULT_DUAL_CAPTURE_ANDROID_APPS
        }
        val adaptiveObj = policy.optJSONObject("adaptiveScreenshot")
        val adaptive = if (adaptiveObj != null) {
            AdaptiveScreenshotConfig(
                enabled = adaptiveObj.optBoolean("enabled", true),
                minTextChars = adaptiveObj.optInt("minTextChars", 40).coerceIn(0, 2000),
                triggerOnEmptyTree = adaptiveObj.optBoolean("triggerOnEmptyTree", true),
                triggerOnTruncated = adaptiveObj.optBoolean("triggerOnTruncated", true),
                triggerOnLargeMediaSurface = adaptiveObj.optBoolean("triggerOnLargeMediaSurface", true),
                largeMediaAreaRatio = adaptiveObj.optDouble("largeMediaAreaRatio", 0.32).coerceIn(0.05, 0.95)
            )
        } else {
            AdaptiveScreenshotConfig()
        }
        val cadenceObj = policy.optJSONObject("captureCadence")
        val cadence = if (cadenceObj != null) {
            // Central v1 materializes its original defaults even for an unconfigured policy.
            // Upgrade only that exact tuple. Keep custom cadence and independent image settings.
            val defaults = CaptureCadenceConfig()
            val legacy = cadenceObj.optLong("textSettleMs") == 600L &&
                cadenceObj.optLong("textScrollDebounceMs") == 800L && cadenceObj.optLong("textCooldownMs") == 1_000L
            fun timing(key: String, fallback: Long) = if (legacy) fallback else cadenceObj.optLong(key, fallback)
            CaptureCadenceConfig(
                textSettleMs = timing("textSettleMs", defaults.textSettleMs).coerceIn(100L, 10_000L),
                textScrollDebounceMs = timing("textScrollDebounceMs", defaults.textScrollDebounceMs).coerceIn(100L, 10_000L),
                textCooldownMs = timing("textCooldownMs", defaults.textCooldownMs).coerceIn(200L, 30_000L),
                screenshotMinIntervalMs = cadenceObj.optLong("screenshotMinIntervalMs", 15_000L).coerceIn(1_000L, 300_000L),
                defaultImageDedupeMode = cadenceObj.optString("defaultImageDedupeMode", "balanced")
                    .takeIf { it in setOf("off", "strict", "balanced") } ?: "balanced"
            )
        } else {
            CaptureCadenceConfig()
        }
        val notifObj = policy.optJSONObject("notificationFilter")
        val notifFilter = if (notifObj != null) {
            NotificationFilterConfig(
                excludedAppIds = stringSet(notifObj.optJSONArray("excludedAppIds")),
                blockedPatterns = stringList(notifObj.optJSONArray("blockedPatterns"))
            )
        } else {
            NotificationFilterConfig()
        }
        val rawRulePacks = policy.optJSONArray("rulePacks") ?: JSONArray()
        val androidOnlyRules = JSONArray()
        for (i in 0 until rawRulePacks.length()) {
            val rule = rawRulePacks.optJSONObject(i) ?: continue
            if (rule.optString("platform") == "android") androidOnlyRules.put(rule)
        }
        val validatedRulesJson = runCatching {
            val serialized = androidOnlyRules.toString()
            UiPageRules.parse(serialized)
            serialized
        }.getOrDefault("[]")

        return CentralCapturePolicy(
            version = version,
            revision = revision,
            etag = etag,
            fetchedAtMs = fetchedAtMs,
            excludedApps = excludedApps,
            dualCaptureApps = dualApps,
            adaptiveScreenshot = adaptive,
            captureCadence = cadence,
            notificationFilter = notifFilter,
            rulePacksJson = validatedRulesJson
        )
    }

    fun current(context: Context): CentralCapturePolicy {
        cached?.let { return it }
        synchronized(this) {
            cached?.let { return it }
            val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            val rawJson = prefs.getString(KEY_JSON, null)
            val loaded = if (rawJson != null) {
                runCatching {
                    val envelope = JSONObject()
                        .put("revision", prefs.getLong(KEY_REVISION, 0L))
                        .put("etag", prefs.getString(KEY_ETAG, "") ?: "")
                        .put("policy", JSONObject(rawJson))
                    parsePolicyEnvelope(envelope, prefs.getLong(KEY_FETCHED_AT, 0L))
                }.getOrDefault(CentralCapturePolicy.DEFAULT)
            } else {
                CentralCapturePolicy.DEFAULT
            }
            cached = loaded
            return loaded
        }
    }

    fun syncIfDue(context: Context, config: CollectorConfig, force: Boolean = false, nowMs: Long = System.currentTimeMillis()): Boolean {
        if (!config.hasSyncConnection()) return false
        val existing = current(context)
        if (!force && existing.fetchedAtMs > 0L && nowMs - existing.fetchedAtMs < SYNC_INTERVAL_MS) return false
        val url = "${config.server.trim().trimEnd('/')}/api/capture-policy?platform=android"
        val headers = if (existing.etag.isNotBlank()) mapOf("If-None-Match" to existing.etag) else emptyMap()
        val (status, body) = run { HttpJson.get(url, config.connectionToken(), headers = headers) }
        val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        if (status == 304) {
            synchronized(this) {
                prefs.edit().putLong(KEY_FETCHED_AT, nowMs).apply()
                cached = existing.copy(fetchedAtMs = nowMs)
            }
            return true
        }
        if (status != 200 || body == null || !body.has("policy")) return false
        val parsed = runCatching { parsePolicyEnvelope(body, nowMs) }.getOrNull() ?: return false
        synchronized(this) {
            prefs.edit()
                .putString(KEY_JSON, body.getJSONObject("policy").toString())
                .putString(KEY_ETAG, parsed.etag)
                .putLong(KEY_REVISION, parsed.revision)
                .putLong(KEY_FETCHED_AT, nowMs)
                .apply()
            cached = parsed
        }
        return true
    }

    /** Union of local exclusions and Central exclusions so Central can never weaken local privacy. */
    fun mergeExcludedPackages(localExcluded: Set<String>, central: CentralCapturePolicy): Set<String> =
        if (central.excludedApps.isEmpty()) localExcluded else (localExcluded + central.excludedApps)

    /** Local custom rules override Central rules with the same ID; Central starter packs fill the rest. */
    fun mergeRulePacks(localRules: List<JSONObject>, central: CentralCapturePolicy): List<JSONObject> {
        if (central.rulePacks.isEmpty()) return localRules
        if (localRules.isEmpty()) return central.rulePacks
        val localIds = localRules.mapNotNull { it.optString("id").takeIf(String::isNotBlank) }.toSet()
        return localRules + central.rulePacks.filter { it.optString("id") !in localIds }
    }

    internal fun resetCacheForTest() {
        synchronized(this) { cached = null }
    }
}
