package dev.mote.collector

import org.junit.Assert.*
import org.junit.Test

class SystemNoiseSurfacesTest {
    private val config = CollectorConfig(deviceName = "Fixture", appCollectionRules = AppCollectionRules.CONTENT_DEFAULT)
    private val content = listOf(AppCollectionChannel.SCREENSHOT, AppCollectionChannel.STRUCTURED)

    @Test fun defaultSuppressionIsContentOnlyAndExplicitModesStillRespectHardExclusions() {
        val packages = listOf(
            "com.miui.home", "com.android.launcher", "com.android.launcher3", "com.google.android.apps.nexuslauncher",
            "com.huawei.android.launcher", "com.oppo.launcher", "com.vivo.launcher", "com.sec.android.app.launcher",
            "com.oneplus.launcher", "com.hihonor.android.launcher", "com.android.settings", "com.android.systemui",
            "miui.systemui.plugin", "com.android.keyguard", "com.android.permissioncontroller",
            "com.google.android.permissioncontroller", "com.android.packageinstaller", "com.google.android.packageinstaller",
            "com.google.android.inputmethod.latin", "com.example.ime", "com.example.ime.keyboard"
        ) + SuggestedPrivacyExclusions.credentialApps
        for (id in packages) {
            val windows = WindowSnapshot(setOf(id), id, true)
            assertTrue(id, CapturePipeline.allows(config, windows, AppCollectionChannel.DURATION))
            for (channel in content) {
                assertFalse(id, config.collectionRules.allows(windows, emptySet(), channel))
                assertFalse(id, CapturePipeline.allows(config, windows, channel))
                for (mode in AppCollectionMode.entries) {
                    val explicit = AppCollectionRules(AppCollectionMode.CONTENT, mapOf(id to mode))
                    assertEquals("$id/$mode", mode.allows(channel), explicit.allows(windows, emptySet(), channel))
                    assertFalse(explicit.allows(windows, setOf(id), channel))
                    assertFalse(explicit.allows(windows, emptySet(), channel, ScopeMode.WHITELIST, emptySet()))
                }
            }
        }
        for (id in listOf("com.example.launcher", "com.example.timer", "com.example.anime", "bank.todo.password")) {
            assertFalse(id, SystemNoiseSurfaces.isDefaultSuppressed(id))
        }
    }

    @Test fun unmaskedWindowsBlockContentEvenWithoutForegroundAndStandaloneCannotBypass() {
        val ime = "com.generated.keyboard"
        val app = CollectionWindow(1, "com.generated.chat")
        val overlay = CollectionWindow(2, ime)
        val blocked = CollectionWindows.snapshot(listOf(app, overlay), app.packageName)
        val masked = CollectionWindows.snapshot(listOf(app, overlay.copy(imeMask = Mask(0f, .5f, 1f, 1f))), app.packageName)
        val unknown = WindowSnapshot(setOf("com.android.systemui"), null, true)
        for (channel in content) {
            assertFalse(CapturePipeline.allows(config, blocked, channel))
            val explicit = AppCollectionRules.fromLines(AppCollectionMode.CONTENT, "$ime=content")
            assertTrue(explicit.allows(blocked, emptySet(), channel))
            assertFalse(CapturePipeline.allows(config, unknown, channel))
            assertTrue(CapturePipeline.allows(config, masked, channel))
        }
        assertEquals(AppCollectionMode.OFF, CapturePipeline.policy(config, unknown))
        val projection = config.copy(mode = "projection", projectionAllowStandaloneFullDisplay = true,
            appCollectionRules = AppCollectionRules(AppCollectionMode.SCREENSHOT, emptyMap()).json())
        val home = WindowSnapshot(setOf("com.miui.home"), "com.miui.home", false, accessibilityEnumerated = false)
        assertFalse(CapturePipeline.standaloneProjectionAllowed(projection, home))
        assertFalse(CapturePipeline.allows(projection, home, AppCollectionChannel.SCREENSHOT))
        val optedIn = projection.copy(appCollectionRules = AppCollectionRules.fromLines(AppCollectionMode.OFF, "com.miui.home=screenshot").json())
        assertTrue(CapturePipeline.standaloneProjectionAllowed(optedIn, home))
    }
}
