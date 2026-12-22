package dev.mote.collector

import org.junit.Assert.*
import org.junit.Test

class AccessibilityEventProjectionTest {
    @Test fun androidDefaultsSurvivePartialAndLegacyCentralPolicies() {
        val scheduler = AccessibilityCaptureScheduler()
        scheduler.onPageChanged(0)
        assertEquals(1_200L, scheduler.nextDelayMs(0, 30_000))
        scheduler.onSampleStarted(1_200, 30_000)
        scheduler.onScroll(1_300)
        assertTrue(scheduler.isScrolling(2_799))
        assertFalse(scheduler.isScrolling(2_800))
        assertFalse(scheduler.canSampleNow(4_199))
        assertTrue(scheduler.canSampleNow(4_200))

        fun parsed(cadence: org.json.JSONObject) = CapturePolicySync.parsePolicyEnvelope(
            org.json.JSONObject().put("policy", org.json.JSONObject().put("captureCadence", cadence))
        ).captureCadence
        val expected = CaptureCadenceConfig(1_200, 1_500, 3_000, screenshotMinIntervalMs = 23_000)
        val value = org.json.JSONObject().put("screenshotMinIntervalMs", 23_000)
        assertEquals(expected, parsed(value))
        value.put("textSettleMs", 600).put("textScrollDebounceMs", 800).put("textCooldownMs", 1000)
        assertEquals(expected, parsed(value))
        assertEquals(CaptureCadenceConfig(600, 800, 4_000, 23_000), parsed(value.put("textCooldownMs", 4_000)))
    }

    @Test fun eventDrivenSchedulerEnforcesSettleScrollDebounceCooldownAndFallback() {
        val scheduler = AccessibilityCaptureScheduler(
            settleDelayMs = 1_200L,
            scrollDebounceMs = 1_500L,
            minCooldownMs = 3_000L
        )
        val fallbackMs = 60_000L

        // Initial reset permits immediate sampling
        scheduler.onReset(10_000L)
        assertTrue(scheduler.canSampleNow(10_000L))
        assertEquals(0L, scheduler.nextDelayMs(10_000L, fallbackMs))

        // After sample starts, fallback interval applies
        scheduler.onSampleStarted(10_000L, fallbackMs)
        assertFalse(scheduler.canSampleNow(10_500L))
        assertEquals(59_500L, scheduler.nextDelayMs(10_500L, fallbackMs))
        assertTrue(scheduler.canSampleNow(70_000L))

        // New page change shortly after previous sample respects BOTH 1.2s settle AND 3s hard cooldown
        scheduler.onPageChanged(10_500L) // settle = 11_700, cooldown floor = 13_000 -> due 13_000
        assertFalse(scheduler.canSampleNow(12_000L))
        assertEquals(1_000L, scheduler.nextDelayMs(12_000L, fallbackMs))
        assertTrue(scheduler.canSampleNow(13_000L))

        // New page change well past cooldown waits exactly 1.2s settle
        scheduler.onPageChanged(20_000L)
        assertFalse(scheduler.canSampleNow(21_199L))
        assertEquals(1L, scheduler.nextDelayMs(21_199L, fallbackMs))
        assertTrue(scheduler.canSampleNow(21_200L))

        // Continuous scrolling pauses capture and pushes debounce forward until 1.5s after scroll stops
        scheduler.onSampleStarted(21_200L, fallbackMs)
        scheduler.onScroll(25_000L)
        assertTrue(scheduler.isScrolling(26_000L))
        assertFalse(scheduler.canSampleNow(26_000L))
        scheduler.onScroll(26_000L) // pushes stop deadline to 27_500
        assertTrue(scheduler.isScrolling(27_000L))
        assertFalse(scheduler.canSampleNow(27_499L))
        assertEquals(1L, scheduler.nextDelayMs(27_499L, fallbackMs))
        assertFalse(scheduler.isScrolling(27_500L))
        assertTrue(scheduler.canSampleNow(27_500L))

        // Reset preserves hard cooldown floor so rapid refreshSchedule() cannot bypass 3s minimum cooldown
        scheduler.onSampleStarted(27_500L, fallbackMs)
        scheduler.onReset(28_000L)
        assertFalse(scheduler.canSampleNow(28_000L))
        assertEquals(2_500L, scheduler.nextDelayMs(28_000L, fallbackMs))
        assertTrue(scheduler.canSampleNow(30_500L))
    }

    @Test fun generalizedSystemChromeCoversOemSystemBarsWhileBlockingSpoofedOrActiveOverlays() {
        val display = CaptureBounds(0, 0, 1080, 2400)
        val insets = CaptureBounds(0, 120, 0, 48)
        val statusBar = CaptureBounds(0, 0, 1080, 120)
        val gestureStrip = CaptureBounds(0, 2320, 1080, 2400) // 80px <= 32dp * 3 = 96px

        // OEM system bars across ColorOS / OriginOS / EMUI / OneUI are recognized when FLAG_SYSTEM + inactive + in-bounds
        for (pkg in listOf("com.oplus.systemui", "com.vivo.upslide", "com.huawei.android.launcher", "com.android.systemui")) {
            assertTrue(pkg, SystemBarRegion.systemChrome(statusBar, display, insets, 48, 3f, pkg, systemOwner = true, type = 3, active = false, focused = false))
            assertTrue("$pkg nav", SystemBarRegion.systemChrome(gestureStrip, display, insets, 48, 3f, pkg, systemOwner = true, type = 3, active = false, focused = false))
        }
        // Reject non-system apps, active shades, focused dialogs, application windows, or out-of-insets panels
        assertFalse(SystemBarRegion.systemChrome(statusBar, display, insets, 48, 3f, "com.thirdparty.overlay", systemOwner = false, type = 3, active = false, focused = false))
        assertFalse(SystemBarRegion.systemChrome(statusBar, display, insets, 48, 3f, "com.oplus.systemui", systemOwner = true, type = 3, active = true, focused = false))
        assertFalse(SystemBarRegion.systemChrome(statusBar, display, insets, 48, 3f, "com.oplus.systemui", systemOwner = true, type = 3, active = false, focused = true))
        assertFalse(SystemBarRegion.systemChrome(statusBar, display, insets, 48, 3f, "com.oplus.systemui", systemOwner = true, type = 1, active = false, focused = false))
        assertFalse(SystemBarRegion.systemChrome(CaptureBounds(0, 0, 1080, 600), display, insets, 48, 3f, "com.oplus.systemui", systemOwner = true, type = 3, active = false, focused = false))

        // CollectionWindows strips verified OEM system chrome without tripping WHITELIST
        val app = CollectionWindow(1, "dev.generated.reader")
        val oemBar = CollectionWindow(3, "com.oplus.systemui", systemBar = true, systemOwner = true)
        val snapshot = CollectionWindows.snapshot(listOf(app, oemBar), app.packageName)
        assertTrue(snapshot.trustworthy)
        assertEquals(setOf("dev.generated.reader"), snapshot.packages)
        val rules = AppCollectionRules.fromLines(AppCollectionMode.CONTENT, "")
        assertTrue(rules.allows(snapshot, emptySet(), AppCollectionChannel.STRUCTURED, ScopeMode.WHITELIST, setOf("dev.generated.reader")))
    }

    @Test fun verifiedImeWindowAutoMasksInWhitelistWhileRespectingExplicitImeExclusions() {
        val app = CollectionWindow(1, "dev.generated.chat")
        val imeBounds = Mask(0f, 0.6f, 1f, 1f)
        val ime = CollectionWindow(2, "com.generated.keyboard", imeMask = imeBounds)
        val snapshot = CollectionWindows.snapshot(listOf(app, ime), app.packageName)

        assertTrue(snapshot.trustworthy)
        assertEquals(setOf("dev.generated.chat"), snapshot.packages)
        assertEquals(setOf("com.generated.keyboard"), snapshot.imePackages)
        assertEquals(listOf(imeBounds), snapshot.imeMasks)

        // Whitelisted app continues capturing with IME masked
        val rules = AppCollectionRules.fromLines(AppCollectionMode.CONTENT, "")
        assertTrue(rules.allows(snapshot, emptySet(), AppCollectionChannel.SCREENSHOT, ScopeMode.WHITELIST, setOf("dev.generated.chat")))
        assertTrue(rules.allows(snapshot, emptySet(), AppCollectionChannel.STRUCTURED, ScopeMode.WHITELIST, setOf("dev.generated.chat")))

        // Explicit IME exclusion or per-app OFF rule still pauses capture fail-closed
        assertFalse(rules.allows(snapshot, setOf("com.generated.keyboard"), AppCollectionChannel.SCREENSHOT, ScopeMode.BLACKLIST, emptySet()))
        val imeRestricted = AppCollectionRules.fromLines(AppCollectionMode.CONTENT, "com.generated.keyboard=off")
        assertFalse(imeRestricted.allows(snapshot, emptySet(), AppCollectionChannel.SCREENSHOT, ScopeMode.BLACKLIST, emptySet()))
    }

    @Test fun standaloneProjectionFailsClosedByDefaultAndEnforcesStrictPrivacyBoundariesWhenOptedIn() {
        val baseProjection = CollectorConfig(
            deviceName = "Generated Phone",
            mode = "projection",
            screenCollectionEnabled = true,
            appCollectionRules = AppCollectionRules.fromLines(AppCollectionMode.SCREENSHOT, "com.bank.secret=off").json(),
            excludedPackages = "com.wallet.private",
            projectionAllowStandaloneFullDisplay = false
        )
        val standaloneForeground = WindowSnapshot(setOf("dev.generated.reader"), "dev.generated.reader", trustworthy = false, accessibilityEnumerated = false)
        val standaloneUnknownFg = WindowSnapshot(emptySet(), null, trustworthy = false, accessibilityEnumerated = false)
        val standaloneExcluded = WindowSnapshot(setOf("com.wallet.private"), "com.wallet.private", trustworthy = false, accessibilityEnumerated = false)
        val standaloneAppOff = WindowSnapshot(setOf("com.bank.secret"), "com.bank.secret", trustworthy = false, accessibilityEnumerated = false)
        val accessibilityUntrustedOverlay = WindowSnapshot(setOf("dev.generated.reader"), "dev.generated.reader", trustworthy = false, accessibilityEnumerated = true)

        // Default (projectionAllowStandaloneFullDisplay = false): fails closed without Accessibility
        assertFalse(ProjectionConsent.canRequestWithoutAccessibility(baseProjection))
        assertFalse(CapturePipeline.standaloneProjectionAllowed(baseProjection, standaloneForeground))
        assertEquals(AppCollectionMode.OFF, CapturePipeline.policy(baseProjection, standaloneForeground))
        assertFalse(CapturePipeline.allows(baseProjection, standaloneForeground, AppCollectionChannel.SCREENSHOT))

        // Explicit opt-in enabled:
        val optedIn = baseProjection.copy(projectionAllowStandaloneFullDisplay = true)
        assertTrue(ProjectionConsent.canRequestWithoutAccessibility(optedIn))
        assertTrue(CapturePipeline.standaloneProjectionAllowed(optedIn, standaloneForeground))
        assertTrue(CapturePipeline.allows(optedIn, standaloneForeground, AppCollectionChannel.SCREENSHOT))
        assertEquals(AppCollectionMode.CONTENT, CapturePipeline.policy(optedIn, standaloneForeground))

        // Standalone NEVER grants DURATION or STRUCTURED on untrusted snapshots
        assertFalse(CapturePipeline.allows(optedIn, standaloneForeground, AppCollectionChannel.DURATION))
        assertFalse(CapturePipeline.allows(optedIn, standaloneForeground, AppCollectionChannel.STRUCTURED))

        // Critical: when Accessibility IS active and detects an untrusted overlay, NEVER bypass into standalone!
        assertFalse(CapturePipeline.standaloneProjectionAllowed(optedIn, accessibilityUntrustedOverlay))
        assertEquals(AppCollectionMode.OFF, CapturePipeline.policy(optedIn, accessibilityUntrustedOverlay))

        // Best-effort foreground exclusion & app-off still block
        assertFalse(CapturePipeline.allows(optedIn, standaloneExcluded, AppCollectionChannel.SCREENSHOT))
        assertFalse(CapturePipeline.allows(optedIn, standaloneAppOff, AppCollectionChannel.SCREENSHOT))

        // Blacklist with unknown foreground allows standalone screenshot (default=screenshot),
        // while WHITELIST with unknown or non-whitelisted foreground ALWAYS fails closed!
        assertTrue(CapturePipeline.allows(optedIn, standaloneUnknownFg, AppCollectionChannel.SCREENSHOT))
        val whitelistOptedIn = optedIn.copy(
            screenScopeMode = ScopeMode.WHITELIST.wire,
            screenWhitelistPackages = "dev.generated.reader"
        )
        assertTrue(CapturePipeline.allows(whitelistOptedIn, standaloneForeground, AppCollectionChannel.SCREENSHOT))
        assertFalse(CapturePipeline.allows(whitelistOptedIn, standaloneUnknownFg, AppCollectionChannel.SCREENSHOT))
        assertFalse(CapturePipeline.allows(whitelistOptedIn, WindowSnapshot(setOf("com.other.app"), "com.other.app", trustworthy = false, accessibilityEnumerated = false), AppCollectionChannel.SCREENSHOT))
        assertFalse(CapturePipeline.allows(whitelistOptedIn.copy(screenWhitelistPackages = ""), standaloneForeground, AppCollectionChannel.SCREENSHOT))

        // ConfigurationArchive preserves standalone opt-in across export/import
        val restored = ConfigurationArchive.decode(ConfigurationArchive.encode(optedIn), baseProjection)
        assertTrue(restored.projectionAllowStandaloneFullDisplay)
    }
}
