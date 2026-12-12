package dev.mote.collector

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class AdaptiveCaptureAndPolicySyncTest {
    private val viewport = AxBounds(0, 0, 1080, 2400)
    private val observedAt = "2026-11-02T10:00:00Z"

    @Test fun parsePolicyEnvelopeAndMergePreservesLocalExclusionsAndOverrides() {
        val starterWeChat = JSONObject()
            .put("formatVersion", 3)
            .put("id", "mote.starter.android.wechat-chat")
            .put("version", "1.0.0")
            .put("platform", "android")
            .put("appId", "com.tencent.mm")
            .put("appVersion", "*")
            .put("activity", "com.tencent.mm.ui.LauncherUI")
            .put("kind", "chat_thread")
            .put("required", JSONArray().put(JSONObject().put("role", "android.widget.TextView")))
            .put("fields", JSONObject().put("messages", JSONObject()
                .put("select", JSONObject().put("role", "android.widget.TextView"))
                .put("source", "text")
                .put("cardinality", "many")
                .put("required", true)
                .put("prefixHorizontalSide", true)))
        val macRule = JSONObject(starterWeChat.toString())
            .put("id", "mote.starter.macos.wechat-chat")
            .put("platform", "macos")
            .put("appId", "com.tencent.xinWeChat")

        val envelope = JSONObject()
            .put("revision", 7L)
            .put("etag", "\"etag-rev-7\"")
            .put("policy", JSONObject()
                .put("version", 1)
                .put("excludedApps", JSONObject()
                    .put("android", JSONArray().put("com.eg.android.AlipayGphone").put("com.icbc"))
                    .put("macos", JSONArray().put("com.1password.1password")))
                .put("dualCaptureApps", JSONObject()
                    .put("android", JSONArray().put("com.xingin.xhs").put("com.taobao.taobao"))
                    .put("macos", JSONArray()))
                .put("adaptiveScreenshot", JSONObject()
                    .put("enabled", true)
                    .put("minTextChars", 48)
                    .put("triggerOnEmptyTree", true)
                    .put("triggerOnTruncated", true)
                    .put("triggerOnLargeMediaSurface", true)
                    .put("largeMediaAreaRatio", 0.35))
                .put("captureCadence", JSONObject()
                    .put("textSettleMs", 550)
                    .put("textScrollDebounceMs", 750)
                    .put("textCooldownMs", 900)
                    .put("screenshotMinIntervalMs", 18000)
                    .put("defaultImageDedupeMode", "balanced"))
                .put("notificationFilter", JSONObject()
                    .put("excludedAppIds", JSONArray().put("com.example.noisy"))
                    .put("blockedPatterns", JSONArray().put("promo").put("/code:\\s*\\d{6}/")))
                .put("rulePacks", JSONArray().put(starterWeChat).put(macRule)))

        val parsed = CapturePolicySync.parsePolicyEnvelope(envelope, fetchedAtMs = 1_000_000L)
        assertEquals(7L, parsed.revision)
        assertEquals("\"etag-rev-7\"", parsed.etag)
        assertEquals(setOf("com.eg.android.AlipayGphone", "com.icbc"), parsed.excludedApps)
        assertEquals(setOf("com.xingin.xhs", "com.taobao.taobao"), parsed.dualCaptureApps)
        assertEquals(48, parsed.adaptiveScreenshot.minTextChars)
        assertEquals(550L, parsed.captureCadence.textSettleMs)
        assertEquals(18_000L, parsed.captureCadence.screenshotMinIntervalMs)
        assertEquals(1, parsed.rulePacks.size)
        assertEquals("mote.starter.android.wechat-chat", parsed.rulePacks.single().getString("id"))

        // Merging never weakens local exclusions
        val mergedExcluded = CapturePolicySync.mergeExcludedPackages(setOf("com.local.secret"), parsed)
        assertTrue("com.local.secret" in mergedExcluded)
        assertTrue("com.eg.android.AlipayGphone" in mergedExcluded)
        assertTrue("com.icbc" in mergedExcluded)

        // Local custom rule overrides Central rule with the same ID
        val localOverride = JSONObject(starterWeChat.toString()).put("version", "2.0.0")
        val mergedRules = CapturePolicySync.mergeRulePacks(listOf(localOverride), parsed)
        assertEquals(1, mergedRules.size)
        assertEquals("2.0.0", mergedRules.single().getString("version"))

        // Lightweight decoupled notification filter honors configured apps and patterns
        assertTrue(NotificationFilter.shouldDrop("com.example.noisy", "hello", parsed.notificationFilter))
        assertTrue(NotificationFilter.shouldDrop("com.example.shop", "Daily PROMO deal", parsed.notificationFilter))
        assertTrue(NotificationFilter.shouldDrop("com.example.sms", "Your code: 123456", parsed.notificationFilter))
        assertFalse(NotificationFilter.shouldDrop("com.tencent.mm", "See you at lunch", parsed.notificationFilter))
    }

    @Test fun adaptiveScreenshotPolicySuppressesHealthyStructuredAndTriggersDeterministicFallbacks() {
        val policy = CentralCapturePolicy.DEFAULT

        // Healthy structured text on a regular app suppresses screenshot
        val healthy = AdaptiveScreenshotPolicy.decide(
            AdaptiveScreenshotInput(
                appId = "com.tencent.mm",
                screenshotsSelected = true,
                outcome = UiPageOutcome.CAPTURED,
                structuredTextChars = 220,
                truncated = false,
                emptyTree = false,
                largestMediaAreaRatio = 0.08
            ),
            policy
        )
        assertFalse(healthy.takeScreenshot)
        assertEquals("structured_sufficient", healthy.reason)

        // Privacy rejection ALWAYS blocks screenshot even for dual-capture apps
        val privacyRejected = AdaptiveScreenshotPolicy.decide(
            AdaptiveScreenshotInput(
                appId = "com.xingin.xhs",
                screenshotsSelected = true,
                outcome = UiPageOutcome.PRIVACY_REJECTED,
                structuredTextChars = 0,
                truncated = true,
                emptyTree = true,
                largestMediaAreaRatio = 0.9
            ),
            policy
        )
        assertFalse(privacyRejected.takeScreenshot)
        assertEquals("channel_or_privacy_blocked", privacyRejected.reason)

        // Dual-capture app (Xiaohongshu) triggers screenshot even with healthy structured text
        val dual = AdaptiveScreenshotPolicy.decide(
            AdaptiveScreenshotInput(
                appId = "com.xingin.xhs",
                screenshotsSelected = true,
                outcome = UiPageOutcome.CAPTURED,
                structuredTextChars = 420,
                truncated = false,
                emptyTree = false,
                largestMediaAreaRatio = 0.1
            ),
            policy
        )
        assertTrue(dual.takeScreenshot)
        assertEquals("dual_capture_app", dual.reason)

        // Sparse text triggers screenshot fallback
        val sparse = AdaptiveScreenshotPolicy.decide(
            AdaptiveScreenshotInput(
                appId = "com.example.canvas",
                screenshotsSelected = true,
                outcome = UiPageOutcome.CAPTURED,
                structuredTextChars = 15,
                truncated = false,
                emptyTree = false,
                largestMediaAreaRatio = 0.05
            ),
            policy
        )
        assertTrue(sparse.takeScreenshot)
        assertEquals("sparse_text", sparse.reason)

        // Large ImageView / WebView media surface triggers screenshot fallback
        val mediaRoot = AxNode(
            packageName = "com.example.gallery",
            className = "android.widget.FrameLayout",
            bounds = viewport,
            children = listOf(
                AxNode(
                    packageName = "com.example.gallery",
                    className = "android.widget.ImageView",
                    bounds = AxBounds(40, 200, 1040, 1400)
                )
            )
        )
        val ratio = AdaptiveScreenshotPolicy.largestMediaAreaRatio(mediaRoot, viewport)
        assertTrue("ratio should exceed 0.32, was $ratio", ratio >= 0.45)
        val largeMedia = AdaptiveScreenshotPolicy.decide(
            AdaptiveScreenshotInput(
                appId = "com.example.gallery",
                screenshotsSelected = true,
                outcome = UiPageOutcome.CAPTURED,
                structuredTextChars = 180,
                truncated = false,
                emptyTree = false,
                largestMediaAreaRatio = ratio
            ),
            policy
        )
        assertTrue(largeMedia.takeScreenshot)
        assertEquals("large_media_surface", largeMedia.reason)

        // Screenshot cooldown throttles rapid dual-track screenshots
        val cooldown = AdaptiveScreenshotPolicy.decide(
            AdaptiveScreenshotInput(
                appId = "com.xingin.xhs",
                screenshotsSelected = true,
                outcome = UiPageOutcome.CAPTURED,
                structuredTextChars = 10,
                truncated = true,
                emptyTree = false,
                largestMediaAreaRatio = 0.6,
                lastScreenshotAgeMs = 4_000L
            ),
            policy
        )
        assertFalse(cooldown.takeScreenshot)
        assertEquals("screenshot_cooldown", cooldown.reason)
    }

    @Test fun namedPageRulesAndSemanticTreePreserveDeterministicLeftRightChatAlignment() {
        // L1 NamedPageRules with prefixHorizontalSide
        val rule = JSONObject()
            .put("formatVersion", 3)
            .put("id", "mote.starter.android.wechat-chat")
            .put("version", "1.0.0")
            .put("platform", "android")
            .put("appId", "com.tencent.mm")
            .put("appVersion", "*")
            .put("activity", "com.tencent.mm.ui.LauncherUI")
            .put("kind", "chat_thread")
            .put("required", JSONArray().put(JSONObject().put("role", "android.widget.TextView")))
            .put("fields", JSONObject().put("messages", JSONObject()
                .put("select", JSONObject().put("role", "android.widget.TextView"))
                .put("source", "text")
                .put("cardinality", "many")
                .put("required", true)
                .put("prefixHorizontalSide", true)))
        NamedPageRules.validate(rule)

        val snapshot = JSONObject()
            .put("appId", "com.tencent.mm")
            .put("appVersion", "8.0.51")
            .put("activity", "com.tencent.mm.ui.LauncherUI")
            .put("observedAt", observedAt)
            .put("truncated", false)
            .put("nodes", JSONArray()
                .put(JSONObject().put("id", "root").put("resourceId", "").put("role", "android.widget.FrameLayout")
                    .put("bounds", JSONObject().put("x", 0).put("y", 0).put("width", 1080).put("height", 2400)).put("text", ""))
                .put(JSONObject().put("id", "m1").put("parentId", "root").put("childIndex", 0).put("resourceId", "")
                    .put("role", "android.widget.TextView")
                    .put("bounds", JSONObject().put("x", 90).put("y", 300).put("width", 360).put("height", 80))
                    .put("text", "Lunch at 12:30?"))
                .put(JSONObject().put("id", "m2").put("parentId", "root").put("childIndex", 1).put("resourceId", "")
                    .put("role", "android.widget.TextView")
                    .put("bounds", JSONObject().put("x", 630).put("y", 420).put("width", 360).put("height", 80))
                    .put("text", "Sure, see you downstairs.")))

        val pages = NamedPageRules.extract(snapshot, rule, observedAt)
        assertEquals(1, pages.size)
        val lines = UiPageRules.text(pages.single()).lines()
        assertEquals(listOf("[left] Lunch at 12:30?", "[right] Sure, see you downstairs."), lines)

        // L2 SemanticTreeBuilder preserves [left]/[right] on narrow chat bubbles without changing full-width lines
        val tree = AxNode(
            packageName = "com.tencent.mm",
            className = "android.widget.FrameLayout",
            bounds = viewport,
            children = listOf(
                AxNode("com.tencent.mm", "android.widget.TextView", text = "Peer message", bounds = AxBounds(90, 300, 450, 380)),
                AxNode("com.tencent.mm", "android.widget.TextView", text = "My reply", bounds = AxBounds(630, 420, 990, 500)),
                AxNode("com.tencent.mm", "android.widget.TextView", text = "Full width banner", bounds = AxBounds(40, 100, 1040, 180))
            )
        )
        val l2Page = SemanticTreeBuilder.buildPage(tree, "com.tencent.mm", "8.0.51", "Main", observedAt, viewport, emptyList(), emptyList())!!
        val outline = UiPageRules.text(l2Page)
        assertTrue(outline.contains("- [text] [left] Peer message"))
        assertTrue(outline.contains("- [text] [right] My reply"))
        assertTrue(outline.contains("- [text] Full width banner"))
        assertFalse(outline.contains("[center]"))
    }
}
