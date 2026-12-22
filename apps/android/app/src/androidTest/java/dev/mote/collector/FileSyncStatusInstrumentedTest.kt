package dev.mote.collector

import android.content.Intent
import android.os.Build
import android.os.SystemClock
import android.provider.DocumentsContract
import android.view.View
import android.view.ViewGroup
import android.widget.ScrollView
import android.widget.TextView
import androidx.lifecycle.Lifecycle
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.net.InetAddress
import java.net.ServerSocket
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/** Run only in the isolated file-fixture package on an emulator; all files and HTTP are generated. */
@RunWith(AndroidJUnit4::class)
class FileSyncStatusInstrumentedTest {
    private val context get() = InstrumentationRegistry.getInstrumentation().targetContext
    private fun views(root: View): List<View> = buildList { add(root); if (root is ViewGroup) repeat(root.childCount) { addAll(views(root.getChildAt(it))) } }
    private fun waitFor(label: String, test: () -> Boolean) {
        val deadline = SystemClock.elapsedRealtime() + 15_000
        while (!test()) { check(SystemClock.elapsedRealtime() < deadline) { label }; Thread.sleep(30) }
    }
    private fun fixture(action: (LocalSource, File) -> Unit) {
        require(context.packageName == "dev.mote.collector.filefixture" && Build.FINGERPRINT.contains("emu64a"))
        val settings = Settings(context); val previous = settings.read(); val language = MoteI18n.preference()
        require(!settings.enabled && !ProjectionService.running && !CaptureAccessibilityService.connected)
        val run = "status-${System.nanoTime()}"
        val root = File(context.filesDir, "generated-file-sync/$run").apply { mkdirs() }
        val uri = DocumentsContract.buildTreeDocumentUri(context.packageName + ".file-fixtures", run)
        val source = LocalSource(name = "Generated folder progress", kind = "local-files", tree = true, uri = uri.toString(), extensions = "txt", retention = "archive")
        try {
            MoteI18n.select(context, "zh-CN")
            settings.save(previous.copy(server = "", token = "", syncPaused = false), confirmCentralEndpoint = true)
            context.localSources().save(source)
            action(source, root)
        } finally {
            context.localSources().remove(source.id); context.fileArchives().remove(source.id); root.deleteRecursively()
            settings.save(previous, confirmCentralEndpoint = true); MoteI18n.select(context, language)
        }
    }
    private fun labels(scenario: ActivityScenario<*>): List<String> {
        var labels = emptyList<String>()
        scenario.onActivity { labels = views(it.window.decorView).filterIsInstance<TextView>().map { view -> view.text.toString() } }
        return labels
    }
    private fun renderProof(scenario: ActivityScenario<*>, name: String) {
        // FLAG_SECURE remains enabled. Render only this generated native fixture view for layout QA.
        scenario.onActivity { activity ->
            val view = activity.window.decorView
            val bitmap = android.graphics.Bitmap.createBitmap(view.width, view.height, android.graphics.Bitmap.Config.ARGB_8888)
            view.draw(android.graphics.Canvas(bitmap))
            val directory = File(context.filesDir, "generated-status-proof").apply { mkdirs() }
            File(directory, "$name.png").outputStream().use { bitmap.compress(android.graphics.Bitmap.CompressFormat.PNG, 100, it) }
            bitmap.recycle()
        }
    }
    private fun ack(row: JSONObject): JSONObject {
        val manifest = row.getJSONObject("pending").getJSONObject("manifest"); val item = manifest.getJSONObject("item"); val id = UUID.randomUUID().toString()
        return JSONObject().put("id", id).put("sourceId", manifest.getString("sourceId")).put("externalId", item.getString("externalId")).put("revision", item.getString("revision"))
            .put("duplicate", false).put("sha256", manifest.getString("sha256")).put("sizeBytes", manifest.getLong("sizeBytes"))
            .put("receipt", JSONObject().put("version", 2).put("id", id).put("kind", "file-revision").put("state", "received").put("duplicate", false)
                .put("sourceId", manifest.getString("sourceId")).put("externalId", item.getString("externalId")).put("revision", item.getString("revision")))
    }
    @Test fun sourceManagementShowsPartialInventoryAnd212FileOverallProgress() = fixture { source, root ->
        repeat(212) { File(root, "$it.txt").writeText("Generated $it") }
        assertFalse(FileSources(context).scan(source))
        assertFalse(context.fileArchives().progress(source).scanComplete)
        ActivityScenario.launch<SourcesActivity>(Intent(context, SourcesActivity::class.java).putExtra("detailSourceId", source.id)).use { scenario ->
            waitFor("Partial totals must be qualified") { labels(scenario).any { it.contains("扫描尚未完成，总数会继续更新") } }
            assertTrue(FileSources(context).scan(source))
            waitFor("Complete folder totals must update automatically") { labels(scenario).any { it.contains("0/212") && it.contains("等待稳定 212") && !it.contains("扫描尚未完成") } }
            renderProof(scenario, "folder-progress")
        }
        ActivityScenario.launch(MainActivity::class.java).awaitMainUi().use { scenario ->
            waitFor("Home must expose the same complete folder progress and actual scan timestamp") { labels(scenario).any { it.contains("0/212") && !it.contains("最近扫描 尚无") } }
            scenario.onActivity { activity ->
                val card = views(activity.window.decorView).single { it.tag == "source:" + source.id }
                val scroll = views(activity.window.decorView).filterIsInstance<ScrollView>().first { it.isShown }
                val location = IntArray(2); val scrollLocation = IntArray(2)
                card.getLocationInWindow(location); scroll.getLocationInWindow(scrollLocation)
                scroll.scrollBy(0, location[1] - scrollLocation[1] - 24)
            }
            renderProof(scenario, "home-progress")
        }
    }
}
