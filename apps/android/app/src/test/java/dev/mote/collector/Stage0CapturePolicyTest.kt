package dev.mote.collector

import org.junit.Assert.*
import org.junit.Test

class Stage0CapturePolicyTest {
    private val policy = CentralCapturePolicy.DEFAULT
    private fun input(outcome: UiPageOutcome = UiPageOutcome.EMPTY, chars: Int = 0) =
        AdaptiveScreenshotInput("com.tencent.mm", true, outcome, chars, false, chars == 0, 0.0)

    @Test fun accessibilityIsTheSilentDefaultOnAndroid11AndProjectionRequiresOptIn() {
        for (sdk in 30..37) {
            assertEquals("accessibility", ScreenshotEnginePolicy.engine(sdk))
            assertEquals("projection", ScreenshotEnginePolicy.engine(sdk, true))
        }
        assertEquals("projection", ScreenshotEnginePolicy.engine(29))
        assertEquals("accessibility", CollectorConfig(deviceName = "fixture").mode)
    }
    @Test fun screenshotRequestsAreGloballyThrottledAndSecureWindowsAreSilent() {
        assertTrue(ScreenshotEnginePolicy.canRequest(100, null))
        assertFalse(ScreenshotEnginePolicy.canRequest(1999, 1000))
        assertTrue(ScreenshotEnginePolicy.canRequest(2000, 1000))
        for (sdk in 30..37) {
            assertTrue(ScreenshotEnginePolicy.silentFailure(6, sdk))
            assertTrue(ScreenshotEnginePolicy.silentFailure(3, sdk))
            assertEquals(sdk < 34, ScreenshotEnginePolicy.silentFailure(1, sdk))
            assertFalse(ScreenshotEnginePolicy.silentFailure(2, sdk))
        }
    }
    @Test fun committedOrFailedStructuredSavesNeverSwitchRepresentationEvenForDualApps() {
        for (outcome in listOf(UiPageOutcome.EXTRACTED, UiPageOutcome.CAPTURED, UiPageOutcome.SAVE_FAILED)) {
            val value = input(outcome, 400).copy(appId = "com.xingin.xhs")
            assertFalse(AdaptiveScreenshotPolicy.decide(value, policy).takeScreenshot)
            assertFalse(AdaptiveScreenshotPolicy.decide(value, policy.copy(adaptiveScreenshot = AdaptiveScreenshotConfig(enabled = false))).takeScreenshot)
        }
    }
    @Test fun denseWebArticlesSuppressAutomaticShotsWithoutHidingNestedMediaOrExplicitFallback() {
        val view = AxBounds(0, 0, 100, 100)
        val text = AxNode("fixture", "android.widget.TextView", text = "阅读".repeat(60), bounds = view)
        val web = AxNode("fixture", "android.webkit.WebView", bounds = view, children = listOf(text))
        val media = text.copy(className = "android.widget.ImageView", text = "")
        assertEquals(120, AdaptiveScreenshotPolicy.effectiveTextChars(text.text))
        assertEquals(2, AdaptiveScreenshotPolicy.effectiveTextChars("  支 付\n  支 付\n" + " … ".repeat(200)))
        assertEquals(0.0, AdaptiveScreenshotPolicy.largestMediaAreaRatio(web, view), 0.0)
        assertEquals(1.0, AdaptiveScreenshotPolicy.largestMediaAreaRatio(web.copy(children = emptyList()), view), 0.0)
        assertEquals(1.0, AdaptiveScreenshotPolicy.largestMediaAreaRatio(web.copy(children = listOf(text, media)), view), 0.0)
        val dense = input(chars = 120)
        fun take(value: AdaptiveScreenshotInput) = AdaptiveScreenshotPolicy.decide(value, policy).takeScreenshot
        assertFalse(take(dense))
        assertTrue(take(dense.copy(truncated = true)))
        assertTrue(take(dense.copy(largestMediaAreaRatio = 0.8)))
        val fallback = dense.copy(screenshotFallback = true)
        assertTrue(take(fallback))
        assertFalse(take(fallback.copy(outcome = UiPageOutcome.PRIVACY_REJECTED)))
        assertFalse(take(fallback.copy(outcome = UiPageOutcome.CAPTURED)))
        assertFalse(take(fallback.copy(lastScreenshotAgeMs = 10)))
        assertFalse(take(fallback.copy(screenshotsSelected = false)))
    }

    @Test fun lowInformationPagesFallBackOnlyBeforeStructuredCommit() {
        assertTrue(AdaptiveScreenshotPolicy.decide(input(), policy).takeScreenshot)
        assertTrue(AdaptiveScreenshotPolicy.decide(input(chars = 15), policy).takeScreenshot)
        assertFalse(AdaptiveScreenshotPolicy.sufficient(15, false, false, 0.0, policy))
        assertFalse(AdaptiveScreenshotPolicy.sufficient(400, true, false, 0.0, policy))
        assertFalse(AdaptiveScreenshotPolicy.sufficient(400, false, false, 0.9, policy))
        assertTrue(AdaptiveScreenshotPolicy.sufficient(400, false, false, 0.0, policy))
        for (outcome in listOf(UiPageOutcome.PRIVACY_REJECTED, UiPageOutcome.STATE_CHANGED))
            assertFalse(AdaptiveScreenshotPolicy.decide(input(outcome), policy).takeScreenshot)
        assertFalse(AdaptiveScreenshotPolicy.decide(input().copy(screenshotsSelected = false), policy).takeScreenshot)
    }
    @Test fun twoLevelDedupeIsEnabledByDefaultWithShaAndPerceptualFeatures() {
        assertEquals("balanced", CollectorConfig(deviceName = "fixture").imageDedupeMode)
        val pixels = IntArray(72) { 0xff888888.toInt() }
        val features = ScreenshotDedupeHelper.buildFeatures(9, 8, pixels)
        assertEquals(64, features.exactHash.length)
        assertTrue(ScreenshotDedupeHelper.shouldSkip(features.toSignature(), features, ScreenshotDedupeHelper.Mode.BALANCED).duplicate)
        assertEquals(ScreenshotDedupeHelper.Mode.BALANCED, ScreenshotDedupeHelper.Mode.fromRaw(null))
    }
    @Test fun calibrationInvalidatesOnContentAndInputChangesWithoutDisruptingNormalCapture() {
        for (event in listOf(8, 16, 2048, 4096, 8192)) {
            assertTrue(CapturePrivacyGeneration.isCalibrationRelevantEvent(event))
            assertFalse(CapturePrivacyGeneration.isPrivacyRelevantEvent(event))
        }
        assertTrue(CapturePrivacyGeneration.isCalibrationRelevantEvent(32))
        assertTrue(CapturePrivacyGeneration.isCalibrationRelevantEvent(4194304))
        val generation = CapturePrivacyGeneration()
        val captured = generation.current()
        generation.bump()
        assertFalse(generation.isCurrent(captured))
    }
    @Test fun notificationRecommendationsDoNotImplyConsentOrEnableBodyCapture() {
        assertTrue(RecommendedNotificationApps.packages.containsAll(listOf("com.tencent.mm", "com.eg.android.AlipayGphone", "com.sankuai.meituan", "com.taobao.taobao", "com.jingdong.app.mall", "com.ss.android.lark", "com.alibaba.android.rimet", "com.android.calendar")))
        assertFalse(CollectorConfig(deviceName = "fixture").notificationCollectionEnabled)
    }
}
