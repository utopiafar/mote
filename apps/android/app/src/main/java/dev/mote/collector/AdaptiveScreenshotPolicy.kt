package dev.mote.collector

internal data class AdaptiveScreenshotInput(
    val appId: String,
    val screenshotsSelected: Boolean,
    val outcome: UiPageOutcome,
    val structuredTextChars: Int,
    val truncated: Boolean,
    val emptyTree: Boolean,
    val largestMediaAreaRatio: Double,
    val lastScreenshotAgeMs: Long? = null,
    val screenshotFallback: Boolean = false
)

internal data class AdaptiveScreenshotDecision(
    val takeScreenshot: Boolean,
    val reason: String
)

// Normal collection commits one representation; only calibration may capture both.
internal object AdaptiveScreenshotPolicy {
    private const val DENSE_TEXT_CHARS = 120

    /** Count visible signal, without whitespace, decoration or repeated accessibility labels. */
    fun effectiveTextChars(text: String): Int = text.lineSequence().map { it.trim() }.distinct()
        .sumOf { line -> line.count(Char::isLetterOrDigit) }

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
        fun walk(node: AxNode, depth: Int): Int {
            if (depth > 32 || !node.visibleToUser || node.bounds.isEmpty || !viewport.intersects(node.bounds)) return 0
            val chars = node.text.count(Char::isLetterOrDigit) + node.children.sumOf { walk(it, depth + 1) }
            val simple = node.className.substringAfterLast('.')
            // A readable article in a full-screen WebView is not a blind canvas. Nested images
            // still contribute independently, as do WebViews exposing only sparse controls.
            if (simple in MEDIA_SURFACE_SIMPLE_NAMES && !(simple == "WebView" && chars >= DENSE_TEXT_CHARS)) {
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
            return chars
        }
        walk(root, 0)
        return maxRatio
    }

    fun decide(input: AdaptiveScreenshotInput, policy: CentralCapturePolicy): AdaptiveScreenshotDecision {
        // Hard privacy / state-change fence always wins.
        if (!UiPageCaptureChoice.screenshot(input.screenshotsSelected, input.outcome)) {
            return AdaptiveScreenshotDecision(false, "channel_or_privacy_blocked")
        }
        if (input.outcome in setOf(UiPageOutcome.EXTRACTED, UiPageOutcome.CAPTURED, UiPageOutcome.SAVE_FAILED)) {
            return AdaptiveScreenshotDecision(false, "structured_sufficient")
        }
        if (input.outcome == UiPageOutcome.EMPTY && !input.screenshotFallback &&
            input.structuredTextChars >= DENSE_TEXT_CHARS && sufficient(input.structuredTextChars,
                input.truncated, input.emptyTree, input.largestMediaAreaRatio, policy)) {
            return AdaptiveScreenshotDecision(false, "structured_sufficient")
        }
        val adaptive = policy.adaptiveScreenshot
        val ageMs = input.lastScreenshotAgeMs
        if (ageMs != null && ageMs < maxOf(1_000L, policy.captureCadence.screenshotMinIntervalMs)) {
            return AdaptiveScreenshotDecision(false, "screenshot_cooldown")
        }
        if (input.screenshotFallback) return AdaptiveScreenshotDecision(true, "explicit_fallback")
        if (input.emptyTree) {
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
        return AdaptiveScreenshotDecision(true, "structured_unavailable")
    }

    fun sufficient(textChars: Int, truncated: Boolean, emptyTree: Boolean, mediaRatio: Double, policy: CentralCapturePolicy): Boolean {
        val adaptive = policy.adaptiveScreenshot
        return !emptyTree && textChars >= maxOf(1, adaptive.minTextChars) &&
            !(adaptive.triggerOnTruncated && truncated) &&
            !(adaptive.triggerOnLargeMediaSurface && mediaRatio >= adaptive.largeMediaAreaRatio)
    }
}

internal object ScreenshotEnginePolicy {
    fun engine(sdkInt: Int, projectionSelected: Boolean = false): String =
        if (projectionSelected || sdkInt < 30) "projection" else "accessibility"

    fun canRequest(nowMs: Long, lastRequestMs: Long?): Boolean = lastRequestMs == null || nowMs - lastRequestMs >= 1_000L
    // Before API 34, secure-window failures may use the generic internal-error code.
    fun silentFailure(errorCode: Int, sdkInt: Int): Boolean = errorCode == 3 || errorCode == 6 || sdkInt < 34 && errorCode == 1
}
