package dev.mote.collector

internal data class AdaptiveScreenshotInput(
    val appId: String,
    val screenshotsSelected: Boolean,
    val outcome: UiPageOutcome,
    val structuredTextChars: Int,
    val truncated: Boolean,
    val emptyTree: Boolean,
    val largestMediaAreaRatio: Double,
    val lastScreenshotAgeMs: Long? = null
)

internal data class AdaptiveScreenshotDecision(
    val takeScreenshot: Boolean,
    val reason: String
)

/**
 * Pure deterministic adaptive screenshot policy mirroring `@mote/shared`'s `decideAdaptiveScreenshot`.
 *
 * Suppresses redundant screenshots when Accessibility structured capture succeeded cleanly, while
 * falling back to screenshot capture (-> Central free offline PP-OCRv5) when structured capture is
 * empty, sparse, truncated, image/WebView-heavy, or belongs to a configured dual-capture app.
 */
internal object AdaptiveScreenshotPolicy {
    private val MEDIA_SURFACE_SIMPLE_NAMES = setOf(
        "ImageView",
        "AppCompatImageView",
        "WebView",
        "SurfaceView",
        "TextureView",
        "VideoView",
        "GLSurfaceView"
    )

    fun largestMediaAreaRatio(root: AxNode?, viewport: AxBounds): Double {
        if (root == null || viewport.isEmpty) return 0.0
        val viewportArea = (viewport.right - viewport.left).toDouble() * (viewport.bottom - viewport.top).toDouble()
        if (viewportArea <= 0.0) return 0.0
        var maxRatio = 0.0
        fun walk(node: AxNode, depth: Int) {
            if (depth > 32 || !node.visibleToUser || node.bounds.isEmpty || !viewport.intersects(node.bounds)) return
            val simple = node.className.substringAfterLast('.')
            if (simple in MEDIA_SURFACE_SIMPLE_NAMES) {
                val left = maxOf(node.bounds.left, viewport.left)
                val top = maxOf(node.bounds.top, viewport.top)
                val right = minOf(node.bounds.right, viewport.right)
                val bottom = minOf(node.bounds.bottom, viewport.bottom)
                if (right > left && bottom > top) {
                    val area = (right - left).toDouble() * (bottom - top).toDouble()
                    val ratio = (area / viewportArea).coerceIn(0.0, 1.0)
                    if (ratio > maxRatio) maxRatio = ratio
                }
            }
            for (child in node.children) walk(child, depth + 1)
        }
        walk(root, 0)
        return maxRatio
    }

    fun decide(input: AdaptiveScreenshotInput, policy: CentralCapturePolicy): AdaptiveScreenshotDecision {
        // Hard privacy / state-change fence always wins.
        if (!UiPageCaptureChoice.screenshot(input.screenshotsSelected, input.outcome)) {
            return AdaptiveScreenshotDecision(false, "channel_or_privacy_blocked")
        }
        val adaptive = policy.adaptiveScreenshot
        if (!adaptive.enabled) {
            return AdaptiveScreenshotDecision(true, "adaptive_disabled")
        }
        val ageMs = input.lastScreenshotAgeMs
        if (ageMs != null && ageMs < policy.captureCadence.screenshotMinIntervalMs) {
            return AdaptiveScreenshotDecision(false, "screenshot_cooldown")
        }
        if (input.appId.isNotBlank() && input.appId in policy.dualCaptureApps) {
            return AdaptiveScreenshotDecision(true, "dual_capture_app")
        }
        val structuredSucceeded = input.outcome in setOf(UiPageOutcome.EXTRACTED, UiPageOutcome.CAPTURED)
        if (!structuredSucceeded) {
            return AdaptiveScreenshotDecision(true, "structured_unavailable")
        }
        if (adaptive.triggerOnEmptyTree && input.emptyTree) {
            return AdaptiveScreenshotDecision(true, "empty_tree")
        }
        if (input.structuredTextChars < adaptive.minTextChars) {
            return AdaptiveScreenshotDecision(true, "sparse_text")
        }
        if (adaptive.triggerOnTruncated && input.truncated) {
            return AdaptiveScreenshotDecision(true, "truncated_tree")
        }
        if (adaptive.triggerOnLargeMediaSurface && input.largestMediaAreaRatio >= adaptive.largeMediaAreaRatio) {
            return AdaptiveScreenshotDecision(true, "large_media_surface")
        }
        return AdaptiveScreenshotDecision(false, "structured_sufficient")
    }
}
