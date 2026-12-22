package dev.mote.collector

import android.app.Activity
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Canvas
import android.os.Build
import android.os.SystemClock
import android.view.View
import android.view.ViewGroup
import android.view.inspector.WindowInspector
import android.widget.*
import androidx.test.core.app.ActivityScenario
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.runner.lifecycle.ActivityLifecycleMonitorRegistry
import androidx.test.runner.lifecycle.Stage
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Test
import java.io.File
import java.util.UUID
import java.util.concurrent.atomic.AtomicReference

/** Native views and durable SQLite with generated originals; no network/model. */
class UploadHistoryUiInstrumentedTest {
    private val instrumentation get() = InstrumentationRegistry.getInstrumentation()
    private val context get() = instrumentation.targetContext
    private fun <T> main(block: () -> T): T { val result = AtomicReference<Result<T>>(); instrumentation.runOnMainSync { result.set(runCatching(block)) }; return result.get().getOrThrow() }
    private fun views(view: View): List<View> = listOf(view) + if (view is ViewGroup) (0 until view.childCount).flatMap { views(view.getChildAt(it)) } else emptyList()
    private fun visible() = WindowInspector.getGlobalWindowViews().filter { it.isShown && it.hasWindowFocus() }.flatMap(::views).filter { it.isShown }
    private fun activityOrNull(): Activity? = ActivityLifecycleMonitorRegistry.getInstance().getActivitiesInStage(Stage.RESUMED).singleOrNull { it.packageName == context.packageName }
    private fun activity(): Activity = requireNotNull(activityOrNull())
    private fun until(label: String, check: () -> Boolean) { val end = SystemClock.elapsedRealtime() + 15000; while (SystemClock.elapsedRealtime() < end) { if (check()) return; Thread.sleep(100) }; fail(label) }
    private fun click(label: String, match: (View) -> Boolean) {
        until(label) { main { visible().any { it.isEnabled && it.isClickable && match(it) } } }
        main { visible().first { it.isEnabled && it.isClickable && match(it) }.let { it.requestRectangleOnScreen(android.graphics.Rect(0,0,it.width,it.height),true); assertTrue(it.performClick()) } }
    }
    private fun text(value: String) = main { visible().filterIsInstance<TextView>().any { it.text.toString().contains(value) } }
    @Test fun emptyHistoryDateBatchOriginalBackRecreationAndRetention() {
        assumeTrue(InstrumentationRegistry.getArguments().getString("historyUiFixture") == "true")
        require(Build.FINGERPRINT.contains("emu64a") && context.packageName.endsWith(".dev"))
        ActivityScenario.launch<SyncQueueActivity>(Intent(context, SyncQueueActivity::class.java)).use { scenario ->
            click("history tab") { it.tag == "sync-history-tab" }
            until("empty history") { text(MoteI18n.text("暂无上传历史")) }
            val settings = Settings(context); val origin = settings.read().server
            assertTrue(origin.isNotBlank())
            val at = System.currentTimeMillis(); val event = JSONObject().put("id",UUID.randomUUID().toString()).put("deviceId",settings.deviceId)
                .put("source","note").put("capturedAt",java.time.Instant.ofEpochMilli(at).toString()).put("durationMs",0).put("ocrText","Generated history UI original").put("privacy",JSONObject().put("excluded",false))
            val queue = context.queue()
            val id = queue.enqueue(event,null)
            val second = queue.enqueue(JSONObject(event.toString()).put("id",UUID.randomUUID().toString()),null)
            assertEquals(2,queue.queue.acknowledgeBatch(listOf(id,second),at,origin.trimEnd('/')))
            val batch = UploadHistoryModel.read(context).single().id
            scenario.recreate()
            click("history tab") { it.tag == "sync-history-tab" }
            until("receipt day") { main { visible().any { it.tag?.toString()?.startsWith("history-date-") == true } } }
            click("receipt day") { it.tag?.toString()?.startsWith("history-date-") == true }
            click("batch") { it.tag == "history-batch-$batch" }
            until("batch details") { text(MoteI18n.text("上传批次详情")) && text(MoteI18n.text("已确认 {0} · 未确认 {1}",2,0)) }
            click("original") { it.tag == "history-original-${event.getString("id")}" }
            until("original body") { text("Generated history UI original") }
            click("close original dialog") { it is Button && it.text.toString() == MoteI18n.text("关闭详情") }
            until("reader returned") { main { activityOrNull() is CaptureRecordsActivity } }
            main { activity().finish() }
            until("batch returned") { main { activityOrNull() is UploadBatchActivity } }
            scenario.recreate()
            until("committed receipt survives recreation") { UploadHistoryModel.read(context).single().id == batch }
            val days = UploadHistoryRetention.read(context)
            try {
                UploadHistoryRetention.save(context,7)
                assertEquals(7,UploadHistoryRetention.read(context))
                assertEquals(2,UploadHistoryModel.read(context).single().received)
            } finally {
                UploadHistoryRetention.save(context,days)
                listOf(id,second).forEach { queue.removeGeneratedRecord(it) }
            }
        }
    }
}
