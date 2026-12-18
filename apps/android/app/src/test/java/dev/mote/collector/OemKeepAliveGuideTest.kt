package dev.mote.collector

import org.junit.Assert.*
import org.junit.Test

class OemKeepAliveGuideTest {
    @Test fun detectsAllMajorOemFamiliesDeterministically() {
        assertEquals(OemFamily.XIAOMI, OemKeepAliveGuide.detect("Xiaomi", "Redmi"))
        assertEquals(OemFamily.XIAOMI, OemKeepAliveGuide.detect("Xiaomi", "POCO"))
        assertEquals(OemFamily.XIAOMI, OemKeepAliveGuide.detect("blackshark", "blackshark"))
        assertEquals(OemFamily.HUAWEI_HONOR, OemKeepAliveGuide.detect("HUAWEI", "HUAWEI"))
        assertEquals(OemFamily.HUAWEI_HONOR, OemKeepAliveGuide.detect("HONOR", "HONOR"))
        assertEquals(OemFamily.OPPO_ONEPLUS_REALME, OemKeepAliveGuide.detect("OPPO", "OPPO"))
        assertEquals(OemFamily.OPPO_ONEPLUS_REALME, OemKeepAliveGuide.detect("OnePlus", "OnePlus"))
        assertEquals(OemFamily.OPPO_ONEPLUS_REALME, OemKeepAliveGuide.detect("realme", "realme"))
        assertEquals(OemFamily.VIVO_IQOO, OemKeepAliveGuide.detect("vivo", "vivo"))
        assertEquals(OemFamily.VIVO_IQOO, OemKeepAliveGuide.detect("vivo", "iQOO"))
        assertEquals(OemFamily.SAMSUNG, OemKeepAliveGuide.detect("samsung", "samsung"))
        assertEquals(OemFamily.GENERIC_ANDROID, OemKeepAliveGuide.detect("Google", "google"))
        assertEquals(OemFamily.GENERIC_ANDROID, OemKeepAliveGuide.detect("motorola", "motorola"))
        assertEquals(OemFamily.GENERIC_ANDROID, OemKeepAliveGuide.detect(null, ""))
    }

    @Test fun everyOemFamilyProvidesGuideStepsAutostartTargetsAndApi33RestrictedSettingsGuidance() {
        for (family in OemFamily.entries) {
            val api35 = OemKeepAliveGuide.guide(family, sdkInt = 35)
            val api32 = OemKeepAliveGuide.guide(family, sdkInt = 32)
            assertTrue("${family.name} title must be non-blank", api35.title.isNotBlank())
            assertTrue("${family.name} steps must be non-empty", api35.steps.isNotEmpty())
            assertFalse("${family.name} copy must not contain 请", api35.bodyText().contains("请"))
            assertFalse("${family.name} title must not contain 请", api35.title.contains("请"))
            assertTrue("${family.name} API 35 must mention 受限制的设置", api35.bodyText().contains("受限制的设置"))

            if (family != OemFamily.XIAOMI) {
                assertTrue("API 35 adds restricted-settings step over API 32 for $family", api35.steps.size == api32.steps.size + 1)
            }
            if (family == OemFamily.GENERIC_ANDROID) {
                assertTrue(api35.autostartTargets.isEmpty())
            } else {
                assertTrue("OEM $family should expose autostart/battery targets", api35.autostartTargets.isNotEmpty())
            }
        }
    }

    @Test fun hyperOs4GuidanceIncludesAllFourNativeStepsInOrder() {
        val fourSteps = listOf(
            R.string.stage0_hyperos4_autostart,
            R.string.stage0_hyperos4_battery,
            R.string.stage0_hyperos4_popup,
            R.string.stage0_hyperos4_recents
        )
        assertEquals(fourSteps, OemKeepAliveGuide.supplementaryStepResources(OemFamily.XIAOMI, sdkInt = 32))
        assertEquals(
            listOf(R.string.stage0_restricted_settings) + fourSteps,
            OemKeepAliveGuide.supplementaryStepResources(OemFamily.XIAOMI, sdkInt = 33)
        )
        for (family in OemFamily.entries.filter { it != OemFamily.XIAOMI }) {
            assertTrue("HyperOS steps must not appear for $family", OemKeepAliveGuide.supplementaryStepResources(family, sdkInt = 32).isEmpty())
            assertEquals(listOf(R.string.stage0_restricted_settings), OemKeepAliveGuide.supplementaryStepResources(family, sdkInt = 35))
        }
    }

    @Test fun nativeRestrictedSettingsGuidanceStartsAtApi33ForEveryFamily() {
        for (family in OemFamily.entries) {
            val before = OemKeepAliveGuide.supplementaryStepResources(family, sdkInt = 32)
            val atBoundary = OemKeepAliveGuide.supplementaryStepResources(family, sdkInt = 33)
            assertFalse("API 32 must not add restricted settings for $family", before.contains(R.string.stage0_restricted_settings))
            assertEquals(listOf(R.string.stage0_restricted_settings) + before, atBoundary)
            assertEquals(atBoundary, OemKeepAliveGuide.supplementaryStepResources(family, sdkInt = 35))
        }
    }

    @Test fun configOverviewSummarizesEngineScopeProcessingAndPermissions() {
        val accessibilityConfig = CollectorConfig(
            deviceName = "test-phone",
            mode = "accessibility",
            intervalSeconds = 60,
            screenCollectionEnabled = true,
            durationCollectionEnabled = true,
            notificationCollectionEnabled = true,
            screenScopeMode = ScopeMode.WHITELIST.wire,
            uploadGate = UploadGateConfig(enabled = true, blockedText = "SECRET"),
            jpegQuality = 80,
            captureMaxSide = 1280,
            imageDedupeMode = "balanced"
        )
        val summary = CaptureSyncPresentation.configOverview(
            config = accessibilityConfig,
            oemFamily = OemFamily.HUAWEI_HONOR,
            missingPermissionCount = 2
        )
        assertEquals("无障碍 · 60s · 含 2 项独立源", summary.engineSummary)
        assertEquals("白名单模式 · 审查已开", summary.scopeSummary)
        assertEquals("JPEG 80 · 1280px · 均衡", summary.processingSummary)
        assertEquals("华为 / 荣耀 · 缺 2 项权限", summary.permissionsSummary)
        assertTrue(summary.permissionsWarn)

        val standaloneProjection = CollectorConfig(
            deviceName = "test-phone",
            mode = "projection",
            intervalSeconds = 30,
            screenCollectionEnabled = true,
            durationCollectionEnabled = false,
            appCollectionRules = AppCollectionRules(AppCollectionMode.CONTENT, emptyMap()).json(),
            projectionAllowStandaloneFullDisplay = true,
            screenScopeMode = ScopeMode.BLACKLIST.wire,
            uploadGate = UploadGateConfig(enabled = false),
            jpegQuality = 75,
            captureMaxSide = 960,
            imageDedupeMode = "off"
        )
        val projSummary = CaptureSyncPresentation.configOverview(
            config = standaloneProjection,
            oemFamily = OemFamily.GENERIC_ANDROID,
            missingPermissionCount = 0
        )
        assertEquals("独立投屏 · 30s", projSummary.engineSummary)
        assertEquals("黑名单模式", projSummary.scopeSummary)
        assertEquals("JPEG 75 · 960px · 关闭", projSummary.processingSummary)
        assertEquals("原生 Android / Pixel", projSummary.permissionsSummary)
        assertFalse(projSummary.permissionsWarn)

        val screenOff = standaloneProjection.copy(screenCollectionEnabled = false)
        assertEquals("屏幕采集关闭", CaptureSyncPresentation.configOverview(screenOff, OemFamily.SAMSUNG, 0).engineSummary)
        val screenOffWithDuration = screenOff.copy(durationCollectionEnabled = true)
        assertEquals("屏幕采集关闭 · 含 1 项独立源", CaptureSyncPresentation.configOverview(screenOffWithDuration, OemFamily.SAMSUNG, 0).engineSummary)
    }

    @Test fun localTabRoutesAllCaptureHubLevel2PagesToSourcesTab() {
        for (page in listOf("CAPTURE_ENGINE", "CAPTURE", "PRIVACY", "PROCESSING", "STORAGE", "PERMISSIONS")) {
            assertEquals("Expected $page under SOURCES tab", MotePrimaryTab.SOURCES, MoteNavigation.localTab(page))
        }
    }
}
