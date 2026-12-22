package dev.mote.collector

import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(application = MoteApplication::class, shadows = [AssistantHostApplicationShadow::class, AssistantHostSecretBoxShadow::class], sdk = [35])
class SettingsUploadConfigTest {
    @Test fun preferencesDefaultToThirtyAndBatchThresholdSupportsFiveHundred() {
        val context = RuntimeEnvironment.getApplication() as MoteApplication
        val settings = Settings(context)
        assertEquals(30, settings.read().syncBatchSize)
        val prefs = context.getSharedPreferences("mote", 0)
        assertEquals(30, prefs.getInt("syncBatchSize", -1))
        assertTrue(prefs.edit().putInt("syncBatchSize", 100).commit())
        assertEquals(100, settings.read().syncBatchSize)
        assertTrue(prefs.edit().putInt("syncBatchSize", 0).commit())
        assertEquals(1, settings.read().syncBatchSize)
        assertTrue(prefs.edit().putInt("syncBatchSize", 50).commit())
        assertEquals(50, settings.read().syncBatchSize)
        assertThrows(IllegalArgumentException::class.java) { settings.save(settings.read().copy(syncBatchSize = 501)) }
        assertEquals(50, prefs.getInt("syncBatchSize", -1))
    }
}
