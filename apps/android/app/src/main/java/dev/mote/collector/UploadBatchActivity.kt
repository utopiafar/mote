package dev.mote.collector

import android.content.Intent
import android.os.Bundle
import android.view.WindowManager
import android.widget.*
import dev.mote.collector.ui.MoteComponents

class UploadBatchActivity : MoteActivity() {
    private val task by lazy { UiTask(this) }
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState); window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        val body = moteDetailPage(primary = MotePrimaryTab.SOURCES, title = MoteI18n.text("上传批次详情"))
        val status = TextView(this).also(body::addView)
        val rows = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }.also(body::addView)
        fun load() { task.start(MoteI18n.text("正在读取…"), MoteComponents.progress(status), { UploadHistoryModel.read(applicationContext).singleOrNull { it.id == intent.getStringExtra("batchId") } }) { result ->
            rows.removeAllViews()
            result.onSuccess { batch ->
                if (batch == null) { status.text = MoteI18n.text("该批次不在当前节点保留的历史中。"); return@onSuccess }
                status.text = MoteI18n.text("已确认 {0} 条", batch.received)
                batch.items.forEach { item -> rows.addView(MoteUi.button(Button(this).apply {
                    text = MoteI18n.text("查看原件") + " · " + MoteI18n.text("已确认")
                    tag = "history-original-${item.captureId}"
                    setOnClickListener {
                        val destination = if (item.kind == "capture") Intent(this@UploadBatchActivity, CaptureRecordsActivity::class.java).putExtra("recordId", item.captureId)
                        else Intent(this@UploadBatchActivity, UploadOriginalActivity::class.java).putExtra("batchId", batch.id).putExtra("itemKey", item.key)
                        startActivity(destination)
                    }
                })) }
                MoteUi.styleTree(rows)
            }.onFailure { status.text = MoteI18n.text("上传历史暂不可读取，刷新重试") }
        } }
        body.addView(Button(this).apply { text = MoteI18n.text("刷新"); setOnClickListener { load() } })
        MoteUi.styleTree(body); load()
    }
}
