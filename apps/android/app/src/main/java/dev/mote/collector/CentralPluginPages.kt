package dev.mote.collector

import dev.mote.collector.ui.MoteGlyph
import org.json.JSONArray
import org.json.JSONObject
import java.net.URI
import java.net.URLEncoder

/** One server-declared plugin page projected from `GET /api/ui/plugin-pages`.
 * The client only accepts bounded same-origin hash routes (no schemes, host
 * names, parent-path traversal, or embedded login tickets). */
internal data class CentralPluginPage(
    val pageId: String,
    val packageId: String,
    val buildId: String,
    val label: String,
    val route: String,
    val group: String,
    val pinnable: Boolean,
    val enabled: Boolean,
    val navLabel: String? = null,
    val icon: String? = null,
) {
    /** Compact label for narrow navigation surfaces; full `label` remains the heading and a11y name. */
    fun compactLabel(): String = navLabel?.takeIf(String::isNotBlank) ?: label

    /** Closed-set icon mapping matching shared `pluginNavIcons`; unknown names fall back safely. */
    fun glyph(): MoteGlyph = when (icon) {
        "cloud-sun" -> MoteGlyph.PULSE
        "receipt" -> MoteGlyph.FILE
        "clock" -> MoteGlyph.CLOCK
        "footprints" -> MoteGlyph.HISTORY
        "book-open" -> MoteGlyph.LIBRARY
        "chart-pie" -> MoteGlyph.PULSE
        "calendar" -> MoteGlyph.CALENDAR
        "globe" -> MoteGlyph.GLOBE
        "heart" -> MoteGlyph.PULSE
        "sparkles" -> MoteGlyph.BOLT
        else -> MoteGlyph.PLUG
    }
}

internal data class CentralPluginPagesSnapshot(
    val revision: Long,
    val pinnedPages: List<String>,
    val pages: List<CentralPluginPage>,
) {
    fun enabledPages(): List<CentralPluginPage> = pages.filter { it.enabled }

    /** Only the live bundled inspector may receive an owner work run ID. */
    fun agentViewTarget(work: JSONObject): AdvancedWebTarget.PluginPage? {
        val page = pages.firstOrNull {
            it.enabled && it.pageId == "agentView" && it.packageId == "mote.agent-view" &&
                it.buildId == "bundled:agent-view" && it.route == "#/connections/access/agent"
        } ?: return null
        val runId = sequenceOf("evidence", "technical")
            .mapNotNull { work.optJSONObject(it)?.opt("runId") as? String }
            .firstOrNull { it.length <= 200 && MoteLink.runId(it) } ?: return null
        val encoded = URLEncoder.encode(runId, "UTF-8").replace("+", "%20").replace("*", "%2A")
        val route = "${page.route}?tab=input&runId=$encoded"
        if (!isSafeHashRoute(route)) return null
        return AdvancedWebTarget.PluginPage(route, page.label)
    }

    fun isPinned(pageId: String): Boolean = pageId in pinnedPages

    /** Enabled pinned pages in owner-chosen order. */
    fun pinnedEnabledPages(): List<CentralPluginPage> {
        val byId = enabledPages().filter { it.pinnable }.associateBy { it.pageId }
        return pinnedPages.distinct().mapNotNull { byId[it] }
    }

    /** Entries shown in the manage menu: pinned pages first, falling back to
     * enabled insight pages when the owner has not explicitly pinned any yet. */
    fun quickAccessPages(): List<CentralPluginPage> =
        pinnedEnabledPages().ifEmpty { enabledPages().filter { it.group == "insight" } }

    fun togglePinnedPayload(pageId: String): JSONObject {
        val next = if (pageId in pinnedPages) pinnedPages.filterNot { it == pageId } else pinnedPages + pageId
        return JSONObject()
            .put("revision", revision)
            .put("value", JSONObject().put("pinnedPages", JSONArray(next)))
    }

    companion object {
        private val safeRoute = Regex("^#/[A-Za-z0-9._/?=&%-]{1,256}$")

        fun isSafeHashRoute(route: String): Boolean =
            safeRoute.matches(route) && !route.contains("..") && !route.contains("loginTicket", ignoreCase = true)

        fun parse(raw: JSONObject): CentralPluginPagesSnapshot {
            require(raw.optInt("schemaVersion", 0) == 1) { "Unsupported plugin pages schema" }
            val revision = raw.optLong("revision", 0L).coerceAtLeast(0L)
            val pinned = mutableListOf<String>()
            val pinnedArray = raw.optJSONArray("pinnedPages") ?: JSONArray()
            for (i in 0 until pinnedArray.length()) {
                val id = pinnedArray.optString(i).trim()
                if (id.isNotEmpty() && id !in pinned) pinned += id
            }
            val parsedPages = mutableListOf<CentralPluginPage>()
            val seen = mutableSetOf<String>()
            val pagesArray = raw.optJSONArray("pages") ?: JSONArray()
            for (i in 0 until pagesArray.length()) {
                val item = pagesArray.optJSONObject(i) ?: continue
                val pageId = item.optString("pageId").trim()
                val packageId = item.optString("packageId").trim()
                val buildId = item.optString("buildId").trim()
                val label = item.optString("label").trim()
                val navLabel = item.optString("navLabel", "").trim().ifEmpty { null }
                val icon = item.optString("icon", "").trim().ifEmpty { null }
                val route = item.optString("route").trim()
                val group = item.optString("group", "custom").trim().ifEmpty { "custom" }
                if (pageId.isEmpty() || packageId.isEmpty() || label.isEmpty() || !isSafeHashRoute(route) || !seen.add(pageId)) continue
                parsedPages += CentralPluginPage(
                    pageId = pageId,
                    packageId = packageId,
                    buildId = buildId,
                    label = label,
                    route = route,
                    group = group,
                    pinnable = item.optBoolean("pinnable", true),
                    enabled = item.optBoolean("enabled", false),
                    navLabel = navLabel,
                    icon = icon,
                )
            }
            return CentralPluginPagesSnapshot(revision, pinned, parsedPages)
        }
    }
}

/** Strict same-origin guard for the in-app controlled Central WebView container.
 * Any external origin, non-HTTP(S) scheme, or malformed URL is rejected so only
 * the owner's authenticated Central workspace ever loads inside the container. */
internal object CentralWebOriginGuard {
    private fun normalizedPort(uri: URI): Int = when {
        uri.port > 0 -> uri.port
        uri.scheme.equals("https", ignoreCase = true) -> 443
        uri.scheme.equals("http", ignoreCase = true) -> 80
        else -> -1
    }

    fun isAllowedSameOrigin(url: String, serverOrigin: String): Boolean {
        val target = runCatching { URI(url) }.getOrNull() ?: return false
        val origin = runCatching { URI(serverOrigin) }.getOrNull() ?: return false
        val scheme = target.scheme?.lowercase() ?: return false
        val originScheme = origin.scheme?.lowercase() ?: return false
        if (scheme !in setOf("http", "https") || scheme != originScheme) return false
        val host = target.host?.lowercase() ?: return false
        val originHost = origin.host?.lowercase() ?: return false
        if (host != originHost) return false
        if (target.userInfo != null) return false
        return normalizedPort(target) == normalizedPort(origin)
    }

    fun withEmbedParams(url: String, dark: Boolean, lang: String, embedMode: String = "mobile"): String {
        val theme = if (dark) "dark" else "light"
        val normalizedLang = if (lang.startsWith("en", ignoreCase = true)) "en" else "zh-CN"
        val mode = if (embedMode == "shell") "shell" else "mobile"
        val sep = if ('?' in url) '&' else '?'
        return "${url}${sep}embed=$mode&theme=$theme&lang=$normalizedLang"
    }
}
