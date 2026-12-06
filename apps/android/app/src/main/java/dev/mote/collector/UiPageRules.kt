package dev.mote.collector

import org.json.JSONArray
import org.json.JSONObject

/** Pure bounded structural rules. No executable code, network, actions, or semantic classification. */
object UiPageRules {
    val modes = listOf("screen_only", "hybrid", "ui_preferred", "page_only")

    private fun isVersionSpace(ch: Char): Boolean =
        ch <= '\u0020' || ch == '\uFEFF' || Character.isWhitespace(ch) || Character.isSpaceChar(ch)

    /** Bounded rule appVersion grammar: exact version (no '*'), catch-all '*', or prefix ending strictly in '.*'. */
    fun isValidAppVersionPattern(pattern: String): Boolean {
        if (pattern.isEmpty() || pattern.length > 300) return false
        if (isVersionSpace(pattern.first()) || isVersionSpace(pattern.last())) return false
        if (pattern == "*") return true
        if ('*' !in pattern) return true
        return pattern.endsWith(".*") && pattern.length > 2 && '*' !in pattern.dropLast(2)
    }

    /** Deterministic specificity: exact > longest prefix wildcard > '*'; 0 means no match. */
    fun appVersionSpecificity(pattern: String, installed: String): Int {
        if (installed.isEmpty() || installed.all(::isVersionSpace) || !isValidAppVersionPattern(pattern)) return 0
        if (pattern == installed) return 1_000_000
        if (pattern == "*") return 1
        if (pattern.endsWith(".*")) {
            val prefix = pattern.dropLast(1) // includes trailing '.'
            if (installed.startsWith(prefix)) return 10 + prefix.length
        }
        return 0
    }

    fun matchesAppVersion(pattern: String, installed: String): Boolean = appVersionSpecificity(pattern, installed) > 0

    fun parse(raw: String): List<JSONObject> {
        require(raw.toByteArray().size <= 1048576); StrictJson.validate(raw)
        val array = JSONArray(raw); require(array.length() <= 512)
        val ids = mutableSetOf<String>()
        return (0 until array.length()).map { i ->
            array.getJSONObject(i).also { r ->
                require(r.optInt("formatVersion") == 3)
                NamedPageRules.validate(r); require(ids.add(r.getString("id")))
            }
        }
    }
    private fun matches(n: JSONObject, s: JSONObject) = s.keys().asSequence().all { n.optString(if (it == "textEquals") "text" else it) == s.getString(it) }
    /** New collection never publishes the local tree. Each object has an immutable queue record. */
    fun extractAll(snapshot: JSONObject, rules: List<JSONObject>, observedAt: String = snapshot.optString("observedAt")): List<JSONObject> {
        if (runCatching { java.time.Instant.parse(observedAt) }.isFailure) return emptyList()
        val all = snapshot.getJSONArray("nodes"); require(all.length() <= UiPageReader.MAX_RAW_NODES)
        val nodes = (0 until all.length()).map(all::getJSONObject)
        val appId = snapshot.getString("appId")
        val installedVersion = snapshot.optString("appVersion")
        val activity = snapshot.optString("activity")
        val candidates = rules.mapNotNull { rule ->
            if (rule.optInt("formatVersion") != 3 || rule.optString("platform") != "android" || rule.optString("appId") != appId) return@mapNotNull null
            if (rule.has("activity") && rule.optString("activity") != activity) return@mapNotNull null
            val specificity = appVersionSpecificity(rule.optString("appVersion"), installedVersion)
            if (specificity <= 0) null else rule to (specificity * 2 + if (rule.has("activity")) 1 else 0)
        }.sortedWith(compareByDescending<Pair<JSONObject, Int>> { it.second }.thenBy { it.first.optString("id") })

        val allPages = mutableListOf<JSONObject>()
        val matchedPrecedence = mutableMapOf<String, Int>()
        for ((rule, precedence) in candidates) {
            val kindKey = rule.optString("kind")
            val prior = matchedPrecedence[kindKey]
            if (prior != null && precedence < prior) continue
            val required = rule.optJSONArray("required") ?: JSONArray()
            if ((0 until required.length()).all { j -> nodes.any { matches(it, required.getJSONObject(j)) } }) {
                val extracted = NamedPageRules.extract(snapshot, rule, observedAt)
                if (extracted.isNotEmpty()) {
                    matchedPrecedence[kindKey] = maxOf(prior ?: 0, precedence)
                    allPages += extracted
                }
            }
            if (allPages.size >= 64) break
        }
        if (allPages.size >= 64) allPages.take(64).forEach { it.put("truncated", true).put("status", "partial") }
        return allPages.take(64)
    }
    fun text(page: JSONObject): String = NamedPageRules.text(page)
    fun validateEvent(event:JSONObject){
        require(event.getString("source")=="ui_page"&&event.getLong("durationMs")==0L&&event.getJSONObject("privacy").getString("collection")=="content")
        require(listOf("imageMime","imageBase64","ocr","mood","provenance").none(event::has))
        val m=event.getJSONObject("metadata");require(m.getJSONObject("collector").getString("method")=="accessibility")
        val p=m.getJSONObject("uiPage");NamedPageRules.validatePage(p)
        require(p.keys().asSequence().toSet()==setOf("version","scope","adapterId","adapterVersion","activity","appVersion","status","truncated","observations","objects"))
        require(p.getString("scope")=="visible_window"&&p.getString("status") in setOf("ok","partial")&&!(p.getBoolean("truncated")&&p.getString("status")=="ok"))
        val times=p.getJSONObject("observations");require(times.keys().asSequence().toSet()==setOf("firstAt","lastAt","count")&&times.getInt("count") in 1..256&&times.getDouble("count")==times.getInt("count").toDouble())
        require(times.getString("lastAt")==event.getString("capturedAt")&&m.getString("observedAt")==event.getString("capturedAt")&&!java.time.Instant.parse(times.getString("firstAt")).isAfter(java.time.Instant.parse(times.getString("lastAt"))))
        require(event.getString("ocrText")==text(p))
    }
}
