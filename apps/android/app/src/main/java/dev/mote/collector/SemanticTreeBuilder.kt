package dev.mote.collector

import org.json.JSONArray
import org.json.JSONObject

internal data class AxBounds(val left: Int, val top: Int, val right: Int, val bottom: Int) {
    val isEmpty: Boolean get() = right <= left || bottom <= top
    fun intersects(other: AxBounds): Boolean =
        !isEmpty && !other.isEmpty && left < other.right && other.left < right && top < other.bottom && other.top < bottom
    fun contains(other: AxBounds): Boolean =
        !isEmpty && !other.isEmpty && left <= other.left && top <= other.top && right >= other.right && bottom >= other.bottom
}

/** Pure immutable Accessibility tree node for deterministic privacy pruning and layout flattening. */
internal data class AxNode(
    val packageName: String,
    val className: String,
    val resourceId: String = "",
    val text: String = "",
    val contentDescription: String = "",
    val bounds: AxBounds,
    val visibleToUser: Boolean = true,
    val password: Boolean = false,
    val editable: Boolean = false,
    val accessibilityDataSensitive: Boolean = false,
    val checked: Boolean = false,
    val selected: Boolean = false,
    val checkable: Boolean = false,
    val children: List<AxNode> = emptyList(),
    val clickable: Boolean = false,
    val scrollable: Boolean = false
)

/**
 * Layer-2 fallback structured extractor (Route S3: mote.semantic-tree).
 *
 * Security & privacy invariants:
 * - Prunes password, editable, API-34+ accessibilityDataSensitive, cross-package, masked, and occluded subtrees.
 * - Ancestor leak guard: if ANY descendant was pruned for a privacy reason, strips the ancestor's own
 *   text and contentDescription so composite controls (e.g. TextInputLayout) cannot mirror hidden inputs.
 * - Leaf-only contentDescription gate for safe roles only.
 * - Layout container flattening with strict node (256) and UTF-8 byte (16,384) budgets; overflow marks
 *   status="partial", truncated=true without discarding the page.
 * - Emits valid ui_page v3 (kind="page_outline", field="outline") with literal observed appVersion.
 */
internal object SemanticTreeBuilder {
    const val ADAPTER_ID = "mote.semantic-tree"
    const val ADAPTER_VERSION = "1"
    const val KIND = "page_outline"
    const val MAX_SEMANTIC_NODES = 256
    const val MAX_OUTLINE_UTF8_BYTES = 16_384
    private const val MAX_DEPTH = 32
    private val whitespace = Regex("\\s+")
    val SAFE_DESCRIPTION_ROLES = setOf(
        "android.widget.TextView",
        "android.view.View",
        "android.widget.Button",
        "android.widget.ImageButton",
        "android.widget.ImageView"
    )

    private data class PrunedNode(
        val role: String,
        val text: String,
        val description: String,
        val stateTag: String,
        val bounds: AxBounds,
        val children: List<PrunedNode>
    ) {
        val hasContent: Boolean get() = text.isNotEmpty() || description.isNotEmpty() || stateTag.isNotEmpty()
    }

    private data class PruneResult(val node: PrunedNode?, val prunedPrivate: Boolean, val truncated: Boolean = false)

    private fun simplifyRole(className: String): String {
        val short = className.substringAfterLast('.')
        return when {
            short in setOf("RecyclerView", "ListView", "GridView", "ScrollView", "HorizontalScrollView", "NestedScrollView", "ViewPager", "ViewPager2") -> "list"
            short in setOf("Button", "ImageButton", "FloatingActionButton", "MaterialButton", "AppCompatButton") -> "button"
            short in setOf("CheckBox", "Switch", "SwitchCompat", "MaterialSwitch", "RadioButton", "ToggleButton") -> "toggle"
            short in setOf("TabWidget", "TabView") || short.endsWith("Tab") -> "tab"
            short in setOf("ImageView", "AppCompatImageView") -> "image"
            short == "WebView" -> "web"
            short in setOf("TextView", "AppCompatTextView", "MaterialTextView") -> "text"
            else -> "group"
        }
    }

    private fun normalizeLabel(raw: String): String = raw.replace(whitespace, " ").trim()

    private fun stateTag(node: AxNode): String = buildList {
        if (node.checkable) add(if (node.checked) "checked" else "unchecked")
        else if (node.checked) add("checked")
        if (node.selected) add("selected")
    }.joinToString(",")

    private fun prune(
        node: AxNode,
        appId: String,
        viewport: AxBounds,
        masks: List<AxBounds>,
        occlusions: List<AxBounds>,
        depth: Int
    ): PruneResult {
        // Hard subtree prune: never descend into password, editable, sensitive, or cross-package subtrees.
        val hardPrivacyPrune = node.password ||
            node.editable ||
            node.accessibilityDataSensitive ||
            node.packageName != appId
        if (hardPrivacyPrune) {
            return PruneResult(node = null, prunedPrivate = true)
        }
        // Uninspected subtrees (invisible or outside viewport) are NOT descended into, so return
        // prunedPrivate=true so no ancestor can mirror unchecked descendants.
        if (!node.visibleToUser || node.bounds.isEmpty || !viewport.intersects(node.bounds)) {
            return PruneResult(node = null, prunedPrivate = true)
        }
        if (depth > MAX_DEPTH) {
            return PruneResult(node = null, prunedPrivate = true, truncated = true)
        }

        // Partial mask / occlusion suppresses this node's own text/description/state and marks
        // ancestors private, while still visiting children so a top-bar mask intersecting the
        // full-screen root FrameLayout never drops unmasked content below the mask.
        val maskedOrOccluded = masks.any { it.intersects(node.bounds) } || occlusions.any { it.intersects(node.bounds) }

        val keptChildren = mutableListOf<PrunedNode>()
        var childPrunedPrivate = false
        var childTruncated = false
        for (child in node.children) {
            val outcome = prune(child, appId, viewport, masks, occlusions, depth + 1)
            if (outcome.prunedPrivate) childPrunedPrivate = true
            if (outcome.truncated) childTruncated = true
            outcome.node?.let(keptChildren::add)
        }

        val insideViewport = viewport.contains(node.bounds)
        val ownSafe = insideViewport && !maskedOrOccluded && !childPrunedPrivate
        // Ancestor leak guard: never emit text or description from any node with a privacy-pruned descendant.
        val safeText = if (ownSafe) normalizeLabel(node.text) else ""
        val isLeaf = node.children.isEmpty()
        val safeDescription = if (ownSafe && isLeaf && node.className in SAFE_DESCRIPTION_ROLES) {
            normalizeLabel(node.contentDescription).takeIf { it != safeText }.orEmpty()
        } else {
            ""
        }
        val safeState = if (ownSafe) stateTag(node) else ""
        val role = simplifyRole(node.className)
        val propagatePrivate = childPrunedPrivate || maskedOrOccluded || !insideViewport

        // Layout container flattening: drop empty layout wrappers and collapse single-child chains.
        val hasOwnSignal = safeText.isNotEmpty() || safeDescription.isNotEmpty() || safeState.isNotEmpty()
        if (role == "group" && !hasOwnSignal) {
            return when (keptChildren.size) {
                0 -> PruneResult(null, propagatePrivate, childTruncated)
                1 -> PruneResult(keptChildren.single(), propagatePrivate, childTruncated)
                else -> PruneResult(PrunedNode("group", "", "", "", node.bounds, keptChildren), propagatePrivate, childTruncated)
            }
        }
        if (!hasOwnSignal && keptChildren.isEmpty()) {
            return PruneResult(null, propagatePrivate, childTruncated)
        }
        return PruneResult(
            PrunedNode(role, safeText, safeDescription, safeState, node.bounds, keptChildren),
            propagatePrivate,
            childTruncated
        )
    }

    /** Clips text to at most maxBytes UTF-8 bytes without splitting multi-byte code points or UTF-16 surrogates. */
    internal fun clipUtf8(value: String, maxBytes: Int): Pair<String, Boolean> {
        if (maxBytes <= 0) return "" to value.isNotEmpty()
        val fullBytes = value.toByteArray(Charsets.UTF_8)
        if (fullBytes.size <= maxBytes) return value to false
        val out = StringBuilder()
        var used = 0
        var i = 0
        while (i < value.length) {
            val cp = Character.codePointAt(value, i)
            val charCount = Character.charCount(cp)
            val utf8Len = when {
                cp <= 0x7F -> 1
                cp <= 0x7FF -> 2
                cp <= 0xFFFF -> 3
                else -> 4
            }
            if (used + utf8Len > maxBytes) return out.toString() to true
            out.appendCodePoint(cp)
            used += utf8Len
            i += charCount
        }
        return out.toString() to false
    }

    fun buildPage(
        root: AxNode?,
        appId: String,
        appVersion: String,
        activity: String,
        observedAt: String,
        viewport: AxBounds,
        masks: List<AxBounds>,
        occlusions: List<AxBounds>,
        rawTruncated: Boolean = false
    ): JSONObject? {
        if (root == null || appId.isBlank()) return null
        val pruneOutcome = prune(root, appId, viewport, masks, occlusions, 0)
        val pruned = pruneOutcome.node ?: return null

        // Two-pass bounded retention so that if ANY descendant is truncated by node or UTF-8 byte
        // budgets, every ancestor suppresses its own text/description/state before serialization.
        data class RetainedNode(
            val role: String,
            val lineText: String?,
            val children: List<RetainedNode>,
            val childTruncated: Boolean
        )
        data class BudgetOutcome(val node: RetainedNode?, val subtreeTruncated: Boolean)

        var semanticNodes = 0
        var utf8Used = 0
        var truncated = rawTruncated || pruneOutcome.truncated

        val viewportWidth = (viewport.right - viewport.left).toDouble()
        fun formatLine(node: PrunedNode, indent: Int, suppressSignals: Boolean): String {
            val prefix = "  ".repeat(indent.coerceAtMost(12)) + "- [${node.role}]"
            if (suppressSignals) return prefix
            val sideTag = if (node.role == "text" && node.text.isNotEmpty() && !node.bounds.isEmpty && viewportWidth > 0.0) {
                NamedPageRules.horizontalAlignmentSide(
                    node.bounds.left.toDouble(),
                    (node.bounds.right - node.bounds.left).toDouble(),
                    viewport.left.toDouble(),
                    viewportWidth
                )?.takeIf { it == "left" || it == "right" }
            } else null
            val parts = buildList {
                if (sideTag != null) add("[$sideTag]")
                if (node.text.isNotEmpty()) add(node.text)
                if (node.description.isNotEmpty()) add("(${node.description})")
                if (node.stateTag.isNotEmpty()) add("{${node.stateTag}}")
            }
            return if (parts.isEmpty()) prefix else "$prefix ${parts.joinToString(" ")}"
        }

        fun retain(node: PrunedNode, indent: Int): BudgetOutcome {
            if (node.role == "group" && !node.hasContent) {
                val kept = mutableListOf<RetainedNode>()
                var anyChildTruncated = false
                for (child in node.children) {
                    if (semanticNodes >= MAX_SEMANTIC_NODES || utf8Used >= MAX_OUTLINE_UTF8_BYTES) {
                        truncated = true
                        anyChildTruncated = true
                        break
                    }
                    val res = retain(child, indent)
                    if (res.subtreeTruncated) anyChildTruncated = true
                    res.node?.let(kept::add)
                }
                return BudgetOutcome(
                    node = if (kept.isEmpty()) null else RetainedNode("group", null, kept, anyChildTruncated),
                    subtreeTruncated = anyChildTruncated
                )
            }

            if (semanticNodes >= MAX_SEMANTIC_NODES) {
                truncated = true
                return BudgetOutcome(null, true)
            }
            val rawLine = formatLine(node, indent, suppressSignals = false)
            val separatorBytes = if (semanticNodes == 0) 0 else 1
            val remainingBytes = MAX_OUTLINE_UTF8_BYTES - utf8Used - separatorBytes
            if (remainingBytes <= 0) {
                truncated = true
                return BudgetOutcome(null, true)
            }
            val (fitted, clipped) = clipUtf8(rawLine, remainingBytes)
            if (clipped) truncated = true
            if (fitted.isBlank()) {
                truncated = true
                return BudgetOutcome(null, true)
            }
            val reservedBytes = separatorBytes + fitted.toByteArray(Charsets.UTF_8).size
            utf8Used += reservedBytes
            semanticNodes++

            val keptChildren = mutableListOf<RetainedNode>()
            var childTruncated = false
            for (child in node.children) {
                if (semanticNodes >= MAX_SEMANTIC_NODES || utf8Used >= MAX_OUTLINE_UTF8_BYTES) {
                    truncated = true
                    childTruncated = true
                    break
                }
                val res = retain(child, indent + 1)
                if (res.subtreeTruncated) childTruncated = true
                res.node?.let(keptChildren::add)
            }

            // If any descendant was truncated by budget, strip this ancestor's own text/description/state.
            val finalLine = if (childTruncated) {
                if (node.role == "group" || keptChildren.isEmpty()) null
                else clipUtf8(formatLine(node, indent, suppressSignals = true), remainingBytes).first.takeIf { it.isNotBlank() }
            } else {
                fitted
            }
            if (finalLine == null && keptChildren.isEmpty()) {
                return BudgetOutcome(null, true)
            }
            return BudgetOutcome(
                node = RetainedNode(node.role, finalLine, keptChildren, childTruncated),
                subtreeTruncated = clipped || childTruncated
            )
        }

        val retained = retain(pruned, 0).node ?: return null
        val lines = mutableListOf<String>()
        fun collectLines(node: RetainedNode) {
            node.lineText?.let(lines::add)
            for (child in node.children) collectLines(child)
        }
        collectLines(retained)
        val outline = lines.joinToString("\n").trim()
        if (outline.isEmpty()) return null

        val fields = JSONArray().put(
            JSONObject()
                .put("name", "outline")
                .put("values", JSONArray().put(JSONObject().put("text", outline).put("source", "text")))
        )
        val page = JSONObject()
            .put("version", 3)
            .put("scope", "visible_window")
            .put("adapterId", ADAPTER_ID)
            .put("adapterVersion", ADAPTER_VERSION)
            .put("activity", activity.take(300))
            .put("appVersion", appVersion.take(300))
            .put("status", if (truncated) "partial" else "ok")
            .put("truncated", truncated)
            .put("observations", JSONObject().put("firstAt", observedAt).put("lastAt", observedAt).put("count", 1))
            .put("objects", JSONArray().put(JSONObject().put("kind", KIND).put("fields", fields)))
        NamedPageRules.validatePage(page)
        return page
    }
}

/**
 * Recently committed pages across window changes. Keep only bounded signatures, never page JSON.
 * A hit updates recency but cannot extend the lifetime of the original durable observation.
 */
internal class SemanticTreeDedupe(private val nowMs: () -> Long = { System.nanoTime() / 1_000_000L }) {
    private val apps = LinkedHashMap<String, MutableList<Signature>>(32, 0.75f, true)
    private val whitespace = Regex("""\s+""")

    private class Signature(
        val context: String, val hash: String, val length: Int, val lines: Int,
        val bigrams: IntArray, val acceptedAt: Long
    ) {
        fun covers(next: Signature): Boolean {
            if (context != next.context) return false
            if (hash == next.hash) return true
            // Short values, appended messages and growing article bodies are new evidence.
            if (bigrams.isEmpty() || next.bigrams.isEmpty() || next.lines > lines ||
                next.length > length + 2 || next.length * 4 < length * 3) return false
            var i = 0
            var j = 0
            var common = 0
            while (i < bigrams.size && j < next.bigrams.size) {
                when {
                    bigrams[i] < next.bigrams[j] -> i++
                    bigrams[i] > next.bigrams[j] -> j++
                    else -> { common++; i++; j++ }
                }
            }
            val added = next.bigrams.size - common
            // Allow a clipped subset or a small badge change. A long page must not dilute a
            // genuinely new sentence into an apparently excellent Jaccard score.
            // Clipping the leading edge can create one new pair at the join with a role label.
            val subset = next.length < length && added <= 1 && common * 100 >= next.bigrams.size * 98
            return subset || added <= 4 && common * 10 >= (bigrams.size + added) * 9
        }
    }

    private fun bigrams(text: String): IntArray {
        if (text.length < 48) return IntArray(0)
        val pairs = IntArray(text.length - 1) { (text[it].code shl 16) or text[it + 1].code }
        pairs.sort()
        var size = 0
        for (pair in pairs) {
            if (size == 0 || pair != pairs[size - 1]) {
                if (size == MAX_BIGRAMS) return IntArray(0) // Very diverse pages use exact matches only.
                pairs[size++] = pair
            }
        }
        return pairs.copyOf(size)
    }

    private fun signature(context: String, page: JSONObject, now: Long): Signature {
        val obj = page.getJSONArray("objects").getJSONObject(0)
        val fields = obj.getJSONArray("fields")
        val identity = JSONArray(listOf(context, page.getString("activity"), page.getString("appVersion"),
            page.getString("adapterId"), page.getString("adapterVersion"), obj.getString("kind"),
            page.getString("status"), page.getBoolean("truncated")))
        for (i in 0 until fields.length()) {
            val field = fields.getJSONObject(i)
            val name = field.getString("name")
            val values = field.getJSONArray("values")
            val source = values.getJSONObject(0).getString("source")
            identity.put(name).put(source)
            // Small edits to a named identity, price or state are meaningful even on a long page.
            if (name in EXACT_FIELDS || (0 until values.length()).any { values.getJSONObject(it).getString("source") == "state" }) {
                identity.put(values)
            }
        }
        val raw = UiPageRules.text(page)
        val normalized = raw.replace(whitespace, " ").trim()
        return Signature(SourceRules.hash(identity.toString()), SourceRules.hash(normalized),
            normalized.length, raw.count { it == '\n' }, bigrams(normalized), now)
    }

    @Synchronized fun isDuplicate(context: String, appId: String, page: JSONObject): Boolean {
        val recent = apps[appId] ?: return false
        val now = nowMs()
        recent.removeAll { now - it.acceptedAt !in 0 until TTL_MS }
        if (recent.isEmpty()) { apps.remove(appId); return false }
        val next = signature(context, page, now)
        val index = recent.indexOfLast { it.covers(next) }
        if (index < 0) return false
        recent.add(recent.removeAt(index))
        return true
    }

    @Synchronized fun accepted(context: String, appId: String, page: JSONObject) {
        val recent = apps.getOrPut(appId) { mutableListOf() }
        recent.add(signature(context, page, nowMs()))
        if (recent.size > MAX_PAGES) recent.removeAt(0)
        if (apps.size > MAX_APPS) apps.remove(apps.keys.first())
    }

    @Synchronized fun reset() = apps.clear()

    private companion object {
        val EXACT_FIELDS = setOf("item_id", "url", "title", "price", "amount")
        const val MAX_APPS = 32
        const val MAX_PAGES = 16
        const val MAX_BIGRAMS = 2048
        const val TTL_MS = 5 * 60_000L
    }
}

/**
 * Tracks privacy-relevant accessibility boundaries without letting ordinary in-app content ticks
 * (e.g. blinking cursors, timers, scroll animations) abort in-flight page extraction.
 */
internal class CapturePrivacyGeneration {
    private val generation = java.util.concurrent.atomic.AtomicLong(0L)

    fun current(): Long = generation.get()
    fun bump(): Long = generation.incrementAndGet()
    fun isCurrent(captured: Long): Boolean = generation.get() == captured

    companion object {
        const val TYPE_WINDOW_STATE_CHANGED = 32
        const val TYPE_WINDOWS_CHANGED = 4194304

        fun isPrivacyRelevantEvent(eventType: Int): Boolean =
            eventType == TYPE_WINDOWS_CHANGED || eventType == TYPE_WINDOW_STATE_CHANGED

        fun isCalibrationRelevantEvent(eventType: Int): Boolean = isPrivacyRelevantEvent(eventType) ||
            eventType in setOf(8, 16, 2048, 4096, 8192)
    }
}
