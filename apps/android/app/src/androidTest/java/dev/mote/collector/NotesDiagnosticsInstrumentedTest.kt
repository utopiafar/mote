package dev.mote.collector

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class NotesDiagnosticsInstrumentedTest {
    private var previousLanguage = "system"
    @org.junit.Before fun fixtureLanguage() {
        previousLanguage = MoteI18n.preference()
        MoteI18n.select(InstrumentationRegistry.getInstrumentation().targetContext, "zh-CN")
    }
    @org.junit.After fun restoreLanguage() {
        MoteI18n.select(InstrumentationRegistry.getInstrumentation().targetContext, previousLanguage)
    }
    @Test fun readableDraftRestoresNativeEditorAfterActivityRecreation() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val drafts = QuickNotes.draft(context); drafts.clear()
        val value = "合成草稿：页面重建后仍保留\n  以及原来的空白。"
        fun editor(view: android.view.View): android.widget.EditText? {
            if (view is android.widget.EditText && view.hint?.toString() == "记下此刻的想法…") return view
            if (view is android.view.ViewGroup) for (index in 0 until view.childCount) editor(view.getChildAt(index))?.let { return it }
            return null
        }
        // Add opens RecordEditorActivity; this fixture exercises the retained local NOTES page.
        val intent = android.content.Intent(context, MainActivity::class.java).putExtra("page", "NOTES")
        androidx.test.core.app.ActivityScenario.launch<MainActivity>(intent).awaitMainUi().use { activity ->
            try {
                val deadline=System.currentTimeMillis()+10000; var ready=false
                while(!ready && System.currentTimeMillis()<deadline){activity.onActivity { ready=editor(it.window.decorView)?.isEnabled==true };if(!ready)Thread.sleep(25)}
                assertTrue(ready)
                activity.onActivity { editor(it.window.decorView)!!.setText(value) }
                QuickNotes.io.submit {}.get(5, java.util.concurrent.TimeUnit.SECONDS)
                assertEquals(value, drafts.read().text)
                val stored = java.io.File(context.noBackupFilesDir, "note-draft/draft.enc").readBytes()
                assertEquals(value, JSONObject(String(stored, Charsets.UTF_8)).getString("text"))
                activity.recreate(); activity.awaitMainUi()
                activity.onActivity { assertEquals(value, editor(it.window.decorView)!!.text.toString()) }
            } finally { drafts.clear() }
        }
    }
    @Test fun numericDiagnosticsContainOnlyAllowedFieldsAndRespectOptIn() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val settings = Settings(context); val original = settings.read()
        val config = original.copy(server = "http://127.0.0.1:1", token = "synthetic-diagnostics-fixture-token-only", debugHttp = true, diagnosticsEnabled = true)
        try {
            settings.save(config)
            val diagnostics = Diagnostics(context)
            diagnostics.add("capturedCount"); diagnostics.timing("inferenceMs", 1234)
            diagnostics.sample(config, true)
            val result = JSONObject(diagnostics.export()); val samples = result.getJSONArray("samples")
            val sample = samples.getJSONObject(samples.length() - 1)
            assertEquals(1234, sample.getLong("inferenceMs")); assertTrue(sample.has("batteryPct")); assertTrue(sample.has("queueBytes"))
            assertThrows(IllegalArgumentException::class.java) { diagnostics.add("ocrText") }
            settings.save(config.copy(diagnosticsEnabled = false)); diagnostics.add("capturedCount"); diagnostics.sample(config.copy(diagnosticsEnabled = false), true)
            val latest = JSONObject(diagnostics.export()); result.remove("exportedAtMs"); latest.remove("exportedAtMs"); assertEquals(result.toString(), latest.toString())
        } finally { if (original.server.isNotBlank()) settings.save(original) else settings.save(config.copy(diagnosticsEnabled = false)) }
    }
    @Test fun explicitNoteUploadsWithoutScreenshotOrModelDependency() {
        val args = InstrumentationRegistry.getArguments()
        val server = args.getString("fixtureServer")
        val fixtureToken = args.getString("fixtureToken")
        assumeTrue("Requires an explicit generated Central fixture", server != null || fixtureToken != null)
        val url = requireNotNull(server) { "fixtureServer is required when fixtureToken is set" }
        val token = requireNotNull(fixtureToken) { "fixtureToken is required when fixtureServer is set" }
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val settings = Settings(context); val original = settings.read()
        val config = original.copy(server = url, token = token, debugHttp = true, networkPolicy = SyncNetworkPolicy.ANY_NETWORK, syncMode = "realtime", metadataEnabled = false, deviceName = "Android generated-note fixture")
        try {
            val queue = context.queue()
            assertEquals(0, queue.pendingSync().count)
            settings.save(config)
            val originalText = "合成记录：今天完成了本机模型和离线同步验证。"
            val mood = "平静（合成）"
            val id = QuickNotes.save(context, originalText, mood)
            val deadline = System.nanoTime() + 45_000_000_000L
            while (queue.pendingSync().count > 0 && System.nanoTime() < deadline) Thread.sleep(100)
            assertEquals("Central must acknowledge the generated note", 0, queue.pendingSync().count)
            val remote = CentralClient(url, token).get("/api/captures/$id")
            assertEquals(originalText, remote.getString("ocrText"))
            assertEquals(mood, remote.getString("mood"))
            assertEquals(originalText, queue.capture(id)!!.getString("ocrText"))
            java.io.File(context.filesDir, "note-fixture-result.txt").writeText(id)
        } finally { if (original.server.isNotBlank()) settings.save(original) }
    }
}
