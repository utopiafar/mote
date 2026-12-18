package dev.mote.collector

import android.graphics.Rect
import android.os.SystemClock
import android.view.accessibility.AccessibilityNodeInfo
import org.json.JSONArray
import org.json.JSONObject

internal data class UiPageReadResult(
    val snapshot: JSONObject,
    val root: AxNode?,
    val viewport: AxBounds,
    val masks: List<AxBounds>,
    val occlusions: List<AxBounds>,
    val truncated: Boolean,
    val hasPassword: Boolean = false
)

internal object UiPageReader {
    private const val MAX_DEPTH = 32
    const val MAX_RAW_NODES = 1_200
    const val MAX_SCAN_MS = 1_000L

    /** Runs on one bounded background worker. Sensitive subtrees are skipped before reading text,
     *  and ancestors of privacy-pruned descendants have their own text/description stripped. */
    fun read(root: AccessibilityNodeInfo, appId: String, version: String, activity: String, viewport: Rect, masks: List<Rect>, occlusions: List<Rect>): JSONObject =
        readTree(root, appId, version, activity, viewport, masks, occlusions).snapshot

    fun readTree(
        root: AccessibilityNodeInfo,
        appId: String,
        version: String,
        activity: String,
        viewport: Rect,
        masks: List<Rect>,
        occlusions: List<Rect>
    ): UiPageReadResult {
        val nodes = JSONArray()
        val privateRegions = JSONArray()
        var count = 0
        var chars = 0
        var truncated = false
        var ocrSafe = true
        var hasPassword = false
        val deadline = SystemClock.elapsedRealtime() + MAX_SCAN_MS

        data class VisitOutcome(val axNode: AxNode?, val prunedPrivate: Boolean)

        fun visit(n: AccessibilityNodeInfo, parent: String?, depth: Int, childIndex: Int): VisitOutcome {
            if (count >= MAX_RAW_NODES || depth > MAX_DEPTH || SystemClock.elapsedRealtime() > deadline) {
                truncated = true
                return VisitOutcome(null, true)
            }
            count++
            val bounds = Rect()
            n.getBoundsInScreen(bounds)
            val isPassword = n.isPassword
            val isEditable = n.isEditable
            val isDataSensitive = android.os.Build.VERSION.SDK_INT >= 34 && n.isAccessibilityDataSensitive
            val pkg = n.packageName?.toString().orEmpty()
            val privateControl = PrivacyRules.sensitiveControl(n.className?.toString().orEmpty(), n.viewIdResourceName.orEmpty(), n.inputType)
            hasPassword = hasPassword || isPassword || privateControl || isDataSensitive
            val sensitive = isPassword || isEditable || isDataSensitive || privateControl
            val crossPackage = pkg != appId
            val maskedOrOccluded = masks.any { Rect.intersects(it, bounds) } || occlusions.any { Rect.intersects(it, bounds) }

            if (sensitive || crossPackage) {
                if (bounds.isEmpty) ocrSafe = false
                else privateRegions.put(JSONObject().put("x", bounds.left).put("y", bounds.top).put("width", bounds.width()).put("height", bounds.height()))
                return VisitOutcome(null, true)
            }
            // Uninspected subtrees (invisible or outside viewport) are NOT descended into, so mark
            // prunedPrivate=true so no ancestor can mirror an unchecked descendant's text or state.
            if (!n.isVisibleToUser) return VisitOutcome(null, true)
            if (bounds.isEmpty || !Rect.intersects(viewport, bounds)) return VisitOutcome(null, true)

            val id = count.toString()
            val insideViewport = viewport.contains(bounds)
            val className = n.className?.toString().orEmpty().take(300)
            val resourceId = n.viewIdResourceName.orEmpty().take(300)
            val childCount = n.childCount

            // Insert placeholder node before recursing so parentId ordering stays valid for Layer-1 rules;
            // we clear its text/description if masked, occluded, or any descendant was pruned/unvisited.
            val nodeIndex = nodes.length()
            val nodeJson = JSONObject()
                .put("id", id)
                .put("parentId", parent)
                .put("childIndex", childIndex)
                .put("resourceId", resourceId)
                .put("role", className)
                .put("text", "")
                .put("description", "")
                .put("state", "")
                .put("bounds", JSONObject().put("x", bounds.left).put("y", bounds.top).put("width", bounds.width()).put("height", bounds.height()))
            nodes.put(nodeJson)

            val axChildren = mutableListOf<AxNode>()
            var childPrunedPrivate = false
            val childLimit = childCount.coerceAtMost(256)
            for (i in 0 until childLimit) {
                if (count >= MAX_RAW_NODES || SystemClock.elapsedRealtime() > deadline) {
                    truncated = true
                    childPrunedPrivate = true
                    break
                }
                val child = n.getChild(i)
                if (child == null) {
                    truncated = true
                    ocrSafe = false
                    childPrunedPrivate = true
                    continue
                }
                val childOutcome = try {
                    visit(child, id, depth + 1, i)
                } finally {
                    @Suppress("DEPRECATION") child.recycle()
                }
                if (childOutcome.prunedPrivate) childPrunedPrivate = true
                childOutcome.axNode?.let(axChildren::add)
            }
            if (childCount > 256) {
                truncated = true
                childPrunedPrivate = true
            }

            val safe = insideViewport && !maskedOrOccluded && !childPrunedPrivate
            var text = ""
            var ownTruncated = false
            if (safe) {
                val raw = n.text?.toString().orEmpty()
                val remaining = (32000 - chars).coerceAtLeast(0)
                var end = minOf(raw.length, remaining)
                if (end in 1 until raw.length && raw[end - 1].isHighSurrogate() && raw[end].isLowSurrogate()) end--
                text = raw.substring(0, end)
                chars += text.length
                if (end < raw.length) {
                    truncated = true
                    ownTruncated = true
                }
            }
            val rawDescription = if (safe && childCount == 0 && className in SemanticTreeBuilder.SAFE_DESCRIPTION_ROLES) {
                n.contentDescription?.toString().orEmpty()
            } else {
                ""
            }
            var descriptionEnd = minOf(rawDescription.length, (32000 - chars).coerceAtLeast(0))
            if (descriptionEnd in 1 until rawDescription.length && rawDescription[descriptionEnd - 1].isHighSurrogate() && rawDescription[descriptionEnd].isLowSurrogate()) descriptionEnd--
            val description = rawDescription.substring(0, descriptionEnd)
            if (description.length < rawDescription.length) {
                truncated = true
                ownTruncated = true
            }
            chars += description.length

            val state = if (safe) JSONObject().put("checked", n.isChecked).put("selected", n.isSelected).put("checkable", n.isCheckable).toString() else ""
            nodes.getJSONObject(nodeIndex)
                .put("text", text)
                .put("description", description)
                .put("state", state)

            val axNode = AxNode(
                packageName = pkg,
                className = className,
                resourceId = resourceId,
                text = text,
                contentDescription = description,
                bounds = AxBounds(bounds.left, bounds.top, bounds.right, bounds.bottom),
                visibleToUser = true,
                password = false,
                editable = false,
                accessibilityDataSensitive = false,
                checked = if (safe) n.isChecked else false,
                selected = if (safe) n.isSelected else false,
                checkable = if (safe) n.isCheckable else false,
                children = axChildren,
                clickable = n.isClickable,
                scrollable = n.isScrollable
            )
            return VisitOutcome(axNode, childPrunedPrivate || maskedOrOccluded || ownTruncated || !insideViewport)
        }

        for (rect in occlusions) {
            privateRegions.put(JSONObject().put("x", rect.left).put("y", rect.top).put("width", rect.width()).put("height", rect.height()))
        }
        val rootOutcome = visit(root, null, 0, 0)
        val snapshot = JSONObject()
            .put("appId", appId)
            .put("appVersion", version.take(300))
            .put("activity", activity.take(300))
            .put("nodes", nodes)
            .put("truncated", truncated)
            .put("ocrMasks", privateRegions)
            .put("ocrViewport", JSONObject().put("x", viewport.left).put("y", viewport.top).put("width", viewport.width()).put("height", viewport.height()))
            .put("ocrSafe", ocrSafe && !truncated)
        return UiPageReadResult(
            snapshot = snapshot,
            root = rootOutcome.axNode,
            viewport = AxBounds(viewport.left, viewport.top, viewport.right, viewport.bottom),
            masks = masks.map { AxBounds(it.left, it.top, it.right, it.bottom) },
            occlusions = occlusions.map { AxBounds(it.left, it.top, it.right, it.bottom) },
            truncated = truncated,
            hasPassword = hasPassword
        )
    }
}
