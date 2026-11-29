package dev.mote.collector

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assume.assumeTrue
import org.junit.AssumptionViolatedException
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class GeneratedUiFixtureIsolationInstrumentedTest {
    @Test fun skippedHomeFixturePreservesSettingsAndDraft() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        assumeTrue(context.packageName == "dev.mote.collector.test")
        assumeTrue(InstrumentationRegistry.getArguments().getString("journeyHomeFixture") != "true")
        requireGeneratedUiFixture(context)
        val settings = Settings(context)
        val previous = settings.read()
        val drafts = context.recordDraftStore()
        assumeTrue(!drafts.hasPrepared())
        val previousDraft = drafts.draft()
        val config = previous.copy(syncPaused = true)
        val origin = JSONObject().put("kind", "manual")
        try {
            settings.save(config)
            drafts.edit("Generated retained draft", JSONArray(), origin)
            val home = HomeJourneyInstrumentedTest()
            try {
                assertThrows(AssumptionViolatedException::class.java, home::generatedOnly)
            } finally {
                home.restore()
            }
            assertEquals(config, settings.read())
            assertEquals("Generated retained draft", drafts.draft().getString("text"))
        } finally {
            try { settings.save(previous) }
            finally {
                drafts.edit(previousDraft.getString("text"), previousDraft.getJSONArray("attachments"),
                    previousDraft.getJSONObject("origin"), previousDraft.getString("description"),
                    previousDraft.optJSONObject("originPresentation"))
            }
        }
    }
}
