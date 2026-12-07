package dev.mote.collector

import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

/** Verifies lossless, zero-scope-widening format-4 policy migration and decoupled scope enforcement. */
class PolicyMigrationAndDecouplingTest {

    @Test fun migrationCoversAllEightLegacyModesWithoutWideningDurationOrNonScreenScope() {
        val futureApp = "com.example.future_installed"
        val allowedApp = "com.example.allowed"
        val excludedApp = "com.example.excluded"

        for (defaultMode in AppCollectionMode.entries) {
            val legacy = CollectorConfig(
                deviceName = "Generated phone",
                policyMigrationVersion = 0,
                appCollectionRules = AppCollectionRules(defaultMode, mapOf(allowedApp to AppCollectionMode.DURATION_SCREENSHOT)).json(),
                excludedPackages = excludedApp,
                masks = "0,0,1,0.1",
                uploadGate = UploadGateConfig(true, "secret", "hold"),
                notificationCollectionEnabled = true,
                mediaCollectionEnabled = true,
                localContentOcr = true
            )
            val migrated = LegacyPolicyMigration.migrate(legacy)

            assertEquals(LegacyPolicyMigration.CURRENT_VERSION, migrated.policyMigrationVersion)
            assertFalse("localContentOcr must be retired on migration", migrated.localContentOcr)
            assertEquals(legacy.excludedPackages, migrated.excludedPackages)
            assertEquals(legacy.masks, migrated.masks)
            assertEquals(legacy.uploadGate, migrated.uploadGate)
            assertEquals(legacy.appCollectionRules, migrated.appCollectionRules)

            // Excluded app remains excluded everywhere
            assertFalse(CapturePolicies.allowsDuration(excludedApp, migrated))
            assertEquals(ObservationLevel.OFF, CapturePolicies.notificationLevel(excludedApp, migrated))
            assertEquals(ObservationLevel.OFF, CapturePolicies.mediaLevel(excludedApp, migrated))

            // Duration policy MUST match legacy default for arbitrary future apps (zero scope widening!)
            assertEquals(defaultMode.duration, CapturePolicies.allowsDuration(futureApp, migrated))
            assertTrue("Explicitly allowed duration app stays allowed", CapturePolicies.allowsDuration(allowedApp, migrated))
            if (!defaultMode.duration) {
                assertEquals(ScopeMode.WHITELIST.wire, migrated.durationScopeMode)
            } else {
                assertEquals(ScopeMode.BLACKLIST.wire, migrated.durationScopeMode)
            }

            // Notification/media scope MUST match legacy default OFF (whitelist) vs non-OFF (blacklist)
            if (defaultMode == AppCollectionMode.OFF) {
                assertEquals(ScopeMode.WHITELIST.wire, migrated.notificationScopeMode)
                assertEquals(ObservationLevel.OFF, CapturePolicies.notificationLevel(futureApp, migrated))
                assertNotEquals(ObservationLevel.OFF, CapturePolicies.notificationLevel(allowedApp, migrated))
            } else {
                assertEquals(ScopeMode.BLACKLIST.wire, migrated.notificationScopeMode)
                assertNotEquals(ObservationLevel.OFF, CapturePolicies.notificationLevel(futureApp, migrated))
            }

            // Already-enabled notification/media MUST NOT silently escalate from activity_only to content
            val expectedLevel = if (defaultMode == AppCollectionMode.CONTENT) ContentLevel.CONTENT.wire else ContentLevel.ACTIVITY_ONLY.wire
            assertEquals(expectedLevel, migrated.notificationContentLevel)
            assertEquals(expectedLevel, migrated.mediaContentLevel)
            // When defaultMode == CONTENT, a non-CONTENT override (DURATION_SCREENSHOT) must NOT be escalated to CONTENT
            if (defaultMode == AppCollectionMode.CONTENT) {
                assertNotEquals(ObservationLevel.CONTENT, CapturePolicies.notificationLevel(allowedApp, migrated))
                assertNotEquals(ObservationLevel.CONTENT, CapturePolicies.mediaLevel(allowedApp, migrated))
            }
        }
    }

    @Test fun migrationNeverEscalatesPerAppActivityOverrideUnderDefaultContent() {
        val legacy = CollectorConfig(
            deviceName = "Generated phone",
            policyMigrationVersion = 0,
            appCollectionRules = AppCollectionRules.fromLines(AppCollectionMode.CONTENT, "com.example.private=activity\ncom.example.partial=duration_structured").json(),
            notificationCollectionEnabled = true,
            mediaCollectionEnabled = true
        )
        val migrated = LegacyPolicyMigration.migrate(legacy)
        assertEquals(ObservationLevel.CONTENT, CapturePolicies.notificationLevel("com.example.public", migrated))
        assertEquals(ObservationLevel.OFF, CapturePolicies.notificationLevel("com.example.private", migrated))
        assertEquals(ObservationLevel.OFF, CapturePolicies.notificationLevel("com.example.partial", migrated))
        assertEquals(ObservationLevel.OFF, CapturePolicies.mediaLevel("com.example.private", migrated))
    }

    @Test fun migrationDoesNotEnableDurationWhenLegacyScreenCollectionWasDisabled() {
        val legacy = CollectorConfig(
            deviceName = "Generated phone",
            policyMigrationVersion = 0,
            screenCollectionEnabled = false,
            notificationCollectionEnabled = true,
            appCollectionRules = AppCollectionRules.DEFAULT
        )
        val migrated = LegacyPolicyMigration.migrate(legacy)
        assertFalse(migrated.durationCollectionEnabled)
        assertFalse(CapturePolicies.allowsDuration("com.example.any", migrated))
    }

    @Test fun accessibilityDurationFallbackEnforcesDecoupledDurationPolicy() {
        val visible = WindowSnapshot(setOf("com.example.excluded_dur"), "com.example.excluded_dur", true)
        val allowedVisible = WindowSnapshot(setOf("com.example.allowed_dur"), "com.example.allowed_dur", true)

        val disabled = CollectorConfig(
            deviceName = "Generated phone",
            screenCollectionEnabled = true,
            appCollectionRules = AppCollectionRules.CONTENT_DEFAULT,
            durationCollectionEnabled = false
        )
        assertFalse(CapturePipeline.allows(disabled, allowedVisible, AppCollectionChannel.DURATION))

        val scopedBlacklist = disabled.copy(
            durationCollectionEnabled = true,
            durationScopeMode = ScopeMode.BLACKLIST.wire,
            durationPackages = "com.example.excluded_dur"
        )
        assertFalse(CapturePipeline.allows(scopedBlacklist, visible, AppCollectionChannel.DURATION))
        assertTrue(CapturePipeline.allows(scopedBlacklist, allowedVisible, AppCollectionChannel.DURATION))

        val scopedWhitelist = disabled.copy(
            durationCollectionEnabled = true,
            durationScopeMode = ScopeMode.WHITELIST.wire,
            durationPackages = "com.example.allowed_dur"
        )
        assertFalse(CapturePipeline.allows(scopedWhitelist, visible, AppCollectionChannel.DURATION))
        assertTrue(CapturePipeline.allows(scopedWhitelist, allowedVisible, AppCollectionChannel.DURATION))
    }

    @Test fun configurationFormatAdvancesPastLegacyVersionToFailClosedOnDowngrade() {
        assertTrue(Settings.CONFIGURATION_FORMAT_VERSION > Settings.LEGACY_CONFIGURATION_FORMAT_VERSION)
        assertEquals(4, Settings.LEGACY_CONFIGURATION_FORMAT_VERSION)
        assertEquals(5, Settings.CONFIGURATION_FORMAT_VERSION)
    }

    @Test fun migrationLeavesDurationDisabledWhenNoLegacyRuleHadDuration() {
        val legacy = CollectorConfig(
            deviceName = "Generated phone",
            policyMigrationVersion = 0,
            appCollectionRules = AppCollectionRules.fromLines(AppCollectionMode.SCREENSHOT, "com.example.reader=structured").json(),
            notificationCollectionEnabled = false,
            mediaCollectionEnabled = false
        )
        val migrated = LegacyPolicyMigration.migrate(legacy)
        assertFalse(migrated.durationCollectionEnabled)
        assertFalse(CapturePolicies.allowsDuration("com.example.reader", migrated))
        // Disabled notification/media subscriptions get usable content default when the user later opts in
        assertEquals(ContentLevel.CONTENT.wire, migrated.notificationContentLevel)
        assertEquals(ContentLevel.CONTENT.wire, migrated.mediaContentLevel)
    }

    @Test fun emptyWhitelistAlwaysFailsClosedAcrossScreenDurationNotificationAndMedia() {
        val rules = AppCollectionRules.parse(AppCollectionRules.CONTENT_DEFAULT)
        val visible = WindowSnapshot(setOf("com.example.reader"), "com.example.reader", true)
        assertFalse(rules.allows(visible, emptySet(), AppCollectionChannel.SCREENSHOT, ScopeMode.WHITELIST, emptySet()))
        assertFalse(rules.allows(visible, emptySet(), AppCollectionChannel.STRUCTURED, ScopeMode.WHITELIST, emptySet()))
        assertEquals(AppCollectionMode.OFF, rules.decide(visible, emptySet(), ScopeMode.WHITELIST, emptySet()))

        val config = CollectorConfig(
            deviceName = "Generated phone",
            screenScopeMode = ScopeMode.WHITELIST.wire,
            screenWhitelistPackages = "",
            durationCollectionEnabled = true,
            durationScopeMode = ScopeMode.WHITELIST.wire,
            durationPackages = "",
            notificationScopeMode = ScopeMode.WHITELIST.wire,
            notificationPackages = "",
            mediaScopeMode = ScopeMode.WHITELIST.wire,
            mediaPackages = ""
        )
        assertFalse(CapturePipeline.allows(config, visible, AppCollectionChannel.SCREENSHOT))
        assertFalse(CapturePolicies.allowsDuration("com.example.reader", config))
        assertEquals(ObservationLevel.OFF, CapturePolicies.notificationLevel("com.example.reader", config))
        assertEquals(ObservationLevel.OFF, CapturePolicies.mediaLevel("com.example.reader", config))
    }

    @Test fun screenWhitelistRequiresTrustworthyWindowsAndAllVisiblePackagesWhitelisted() {
        val config = CollectorConfig(
            deviceName = "Generated phone",
            appCollectionRules = AppCollectionRules.CONTENT_DEFAULT,
            screenScopeMode = ScopeMode.WHITELIST.wire,
            screenWhitelistPackages = "com.example.reader"
        )
        val allowed = WindowSnapshot(setOf("com.example.reader"), "com.example.reader", true)
        val untrusted = WindowSnapshot(setOf("com.example.reader"), "com.example.reader", false)
        val splitWithOther = WindowSnapshot(setOf("com.example.reader", "com.example.bank"), "com.example.reader", true)

        assertTrue(CapturePipeline.allows(config, allowed, AppCollectionChannel.SCREENSHOT))
        assertTrue(CapturePipeline.allows(config, allowed, AppCollectionChannel.STRUCTURED))
        assertFalse(CapturePipeline.allows(config, untrusted, AppCollectionChannel.SCREENSHOT))
        assertFalse(CapturePipeline.allows(config, splitWithOther, AppCollectionChannel.SCREENSHOT))
    }

    @Test fun notificationAndMediaContentWorkUnderDefaultActivityOrPartialScreenRules() {
        val config = CollectorConfig(
            deviceName = "Generated phone",
            appCollectionRules = AppCollectionRules.fromLines(AppCollectionMode.DURATION_STRUCTURED, "com.example.chat=activity").json(),
            notificationCollectionEnabled = true,
            notificationContentLevel = ContentLevel.CONTENT.wire,
            notificationPackages = "com.example.muted",
            mediaCollectionEnabled = true,
            mediaContentLevel = ContentLevel.CONTENT.wire,
            mediaPackages = "com.example.private_player"
        )
        assertEquals(ObservationLevel.CONTENT, MediaPrivacy.notificationLevel("com.example.chat", config))
        assertEquals(ObservationLevel.OFF, MediaPrivacy.notificationLevel("com.example.muted", config))
        assertEquals(ObservationLevel.CONTENT, MediaPrivacy.mediaLevel("com.example.music", config))
        assertEquals(ObservationLevel.OFF, MediaPrivacy.mediaLevel("com.example.private_player", config))
    }

    @Test fun configurationArchiveRoundTripsDecoupledPoliciesAndMigratesPreA1Backups() {
        val custom = CollectorConfig(
            deviceName = "Generated phone",
            screenScopeMode = ScopeMode.WHITELIST.wire,
            screenWhitelistPackages = "com.example.reader\ncom.example.notes",
            durationCollectionEnabled = true,
            durationScopeMode = ScopeMode.BLACKLIST.wire,
            durationPackages = "com.example.bank",
            notificationScopeMode = ScopeMode.BLACKLIST.wire,
            notificationPackages = "com.example.otp",
            notificationContentLevel = ContentLevel.CONTENT.wire,
            mediaScopeMode = ScopeMode.WHITELIST.wire,
            mediaPackages = "com.example.music",
            mediaContentLevel = ContentLevel.ACTIVITY_ONLY.wire
        )
        val encoded = ConfigurationArchive.encode(custom)
        val restored = ConfigurationArchive.decode(encoded, CollectorConfig(deviceName = "Fresh"))
        assertEquals(custom.screenScopeMode, restored.screenScopeMode)
        assertEquals(custom.screenWhitelistPackages, restored.screenWhitelistPackages)
        assertEquals(custom.durationCollectionEnabled, restored.durationCollectionEnabled)
        assertEquals(custom.durationPackages, restored.durationPackages)
        assertEquals(custom.notificationPackages, restored.notificationPackages)
        assertEquals(custom.notificationContentLevel, restored.notificationContentLevel)
        assertEquals(custom.mediaScopeMode, restored.mediaScopeMode)
        assertEquals(custom.mediaPackages, restored.mediaPackages)
        assertEquals(custom.mediaContentLevel, restored.mediaContentLevel)

        // Pre-A1 v2 archive (no policyMigrationVersion) migrates without scope widening or consent escalation
        val preA1 = JSONObject()
            .put("format", "mote-android-settings")
            .put("version", 2)
            .put("settings", JSONObject()
                .put("deviceName", "Legacy phone")
                .put("appCollectionRules", AppCollectionRules.fromLines(AppCollectionMode.SCREENSHOT, "com.example.only_dur=duration_screenshot").json())
                .put("notificationCollectionEnabled", true)
                .put("localContentOcr", true))
        val migratedArchive = ConfigurationArchive.decode(preA1.toString(), CollectorConfig(deviceName = "Receiver"))
        assertEquals(ScopeMode.WHITELIST.wire, migratedArchive.durationScopeMode)
        assertTrue(CapturePolicies.allowsDuration("com.example.only_dur", migratedArchive))
        assertFalse(CapturePolicies.allowsDuration("com.example.other", migratedArchive))
        assertEquals(ContentLevel.ACTIVITY_ONLY.wire, migratedArchive.notificationContentLevel)
        assertFalse(migratedArchive.localContentOcr)

        // Unknown keys and invalid enum values remain strictly rejected
        val unknown = JSONObject(encoded)
        unknown.getJSONObject("settings").put("unexpectedField", true)
        assertThrows(IllegalArgumentException::class.java) { ConfigurationArchive.decode(unknown.toString(), custom) }

        val badScope = JSONObject(encoded)
        badScope.getJSONObject("settings").put("screenScopeMode", "permissive")
        assertThrows(IllegalArgumentException::class.java) { ConfigurationArchive.decode(badScope.toString(), custom) }
    }
}
