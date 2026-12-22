package dev.mote.collector

import android.content.Intent
import android.os.Bundle
import android.view.WindowManager
import android.widget.*
import dev.mote.collector.ui.MoteComponents
import org.json.JSONObject

/** Resolves metadata again on every read/export; never keeps historical body copies. */
class UploadOriginalActivity : MoteActivity() {
    private val task by lazy { UiTask(this) }
    private lateinit var body: LinearLayout
    private lateinit var status: TextView
    private var resumed = false
    private var readGeneration = 0L
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState); window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        body = moteDetailPage(primary = MotePrimaryTab.SOURCES, title = MoteI18n.text("查看原件"))
    }
    override fun onResume() { super.onResume(); resumed = true; load() }
    override fun onPause() { resumed = false; readGeneration++; body.removeAllViews(); super.onPause() }
    private fun find(): HistoryItem = UploadHistoryModel.read(applicationContext).single { it.id == intent.getStringExtra("batchId") }.items.single { it.key == intent.getStringExtra("itemKey") }
    private fun load() {
        val generation = ++readGeneration
        val batchId = intent.getStringExtra("batchId"); val itemKey = intent.getStringExtra("itemKey")
        body.removeAllViews(); status = TextView(this).apply { MoteComponents.reading(this, MoteI18n.text("正在读取原文…")) }.also(body::addView)
        // UiTask retains a paused completion. Its invalidated callback will start the fresh read.
        if (task.busy) return
        val access = CentralAccess.resolve(applicationContext)
        fun current(): Boolean = resumed && generation == readGeneration &&
            intent.getStringExtra("batchId") == batchId && intent.getStringExtra("itemKey") == itemKey &&
            CentralAccess.resolve(applicationContext).let { it.server == access.server && it.generation == access.generation }
        task.start(MoteI18n.text("正在读取原文…"), MoteComponents.progress(status).let { show -> { message: String -> if (resumed && generation == readGeneration) show(message) } }, {
            val item = find()
            check(item.key == itemKey && item.origin == access.server)
            item to HistoryOriginal.read(applicationContext, item)
        }) { result ->
            if (!current()) { if (resumed) load(); return@start }
            result.onSuccess { (_, content) ->
            status.text = content
            body.addView(Button(this).apply { text = MoteI18n.text("保存原件"); setOnClickListener {
                startActivityForResult(Intent(Intent.ACTION_CREATE_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType("application/octet-stream").putExtra(Intent.EXTRA_TITLE, "mote-original"), 812)
            } })
        }.onFailure { status.text = if (it is CentralFailure) it.message else MoteI18n.text("历史版本暂不可读") }
            body.addView(Button(this).apply { text = MoteI18n.text("刷新"); setOnClickListener { load() } }); MoteUi.styleTree(body)
        }
    }
    @Deprecated("Activity result")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode,resultCode,data)
        if(requestCode != 812 || resultCode != RESULT_OK) return
        val uri = data?.data ?: return
        task.start(MoteI18n.text("正在读取原文…"), {}, {
            val item = find()
            contentResolver.openOutputStream(uri)?.use { HistoryOriginal.export(applicationContext,item,it) } ?: error("Destination unavailable")
        }) { result -> Toast.makeText(this, if(result.isSuccess) MoteI18n.text("已保存") else MoteI18n.text("历史版本暂不可读"), Toast.LENGTH_LONG).show(); if (resumed) load() }
    }
}

internal object HistoryOriginal {
    private fun content(context: android.content.Context, item: HistoryItem): java.io.InputStream {
        check(Settings(context).dataOrigin().trimEnd('/') == item.origin)
        return SyncQueueStore.get(context).db.rawQuery("""SELECT blob_sha256,payload_json FROM sync_items
            WHERE id=? AND ack_id=? AND origin=? AND status='acked' AND batch_id IS NOT NULL""",
            arrayOf(item.key,item.captureId,item.origin)).use { c ->
            check(c.moveToFirst())
            if (item.kind == "source_item") JSONObject(c.getString(1)).getJSONObject("item").optString("text").byteInputStream()
            else SyncBlobStore(context).fileFor(c.getString(0)).inputStream()
        }
    }
    fun read(context: android.content.Context, item: HistoryItem) = content(context,item).use {
        if (item.kind == "source_item") it.bufferedReader().readText() else MoteI18n.text("原件版本已核验，可保存原件。")
    }
    fun export(context: android.content.Context, item: HistoryItem, output: java.io.OutputStream) =
        content(context,item).use { it.copyTo(output) }
}
