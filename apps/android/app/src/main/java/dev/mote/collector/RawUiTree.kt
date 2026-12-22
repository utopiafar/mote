package dev.mote.collector

import org.json.JSONArray
import org.json.JSONObject

internal object RawUiTree {
    const val MAX_NODES = 256
    const val MAX_BYTES = 32 * 1024

    fun serialize(root: AxNode?, appId: String, excluded: Set<String> = emptySet()): JSONObject? {
        if (root == null || appId.isBlank() || appId in excluded) return null
        var visited = 0
        fun walk(node: AxNode, depth: Int): Pair<JSONObject?, Boolean> {
            if (++visited > MAX_NODES || depth > 32) return null to true
            if (node.packageName != appId || node.packageName in excluded || !node.visibleToUser ||
                node.password || node.editable || node.accessibilityDataSensitive ||
                PrivacyRules.sensitiveControl(node.className, node.resourceId)) return null to true
            val children = JSONArray()
            var pruned = false
            for (child in node.children) {
                if (visited >= MAX_NODES) { pruned = true; break }
                val (safe, private) = walk(child, depth + 1)
                pruned = pruned || private
                safe?.let(children::put)
            }
            val left = node.bounds.left.coerceAtLeast(0)
            val top = node.bounds.top.coerceAtLeast(0)
            val right = node.bounds.right.coerceAtLeast(left)
            val bottom = node.bounds.bottom.coerceAtLeast(top)
            val json = JSONObject().put("className", node.className.take(300)).put("viewId", node.resourceId.take(300))
                .put("text", if (pruned) "" else node.text.take(1024))
                .put("contentDesc", if (pruned) "" else node.contentDescription.take(1024))
                .put("bounds", JSONObject().put("x", left).put("y", top)
                    .put("w", right - left).put("h", bottom - top))
                .put("clickable", node.clickable).put("scrollable", node.scrollable).put("children", children)
            return json to pruned
        }
        val json = walk(root, 0).first ?: return null
        // Drop trailing subtrees, never return truncated/invalid JSON or split UTF-8 bytes.
        while (json.toString().toByteArray(Charsets.UTF_8).size > MAX_BYTES) {
            fun removeLast(node: JSONObject): Boolean {
                val children = node.getJSONArray("children")
                if (children.length() == 0) return false
                val last = children.getJSONObject(children.length() - 1)
                if (!removeLast(last)) children.remove(children.length() - 1)
                node.put("text", "").put("contentDesc", "")
                return true
            }
            if (!removeLast(json)) return null
        }
        return json
    }
}
