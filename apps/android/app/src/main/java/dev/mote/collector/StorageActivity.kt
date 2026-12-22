package dev.mote.collector

import android.content.Intent
import android.os.Bundle
import android.view.WindowManager
import android.widget.Button
import android.widget.LinearLayout
import android.widget.TextView
import dev.mote.collector.plugins.StorageBackupPlugin
import dev.mote.collector.plugins.StorageStatus
import dev.mote.collector.ui.MoteComponents

/** Routes storage-location reads and migration to the storage plugin; this
 * Activity only renders the returned status and confirms the user intent. */
class StorageActivity : MoteActivity() {
    private lateinit var body: LinearLayout
    private lateinit var content: LinearLayout
    private var working = false
    private var localStateJob: kotlinx.coroutines.Job? = null
    private lateinit var inventory: TextView
    private val owner get() = StorageBackupPlugin.owner(this)
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState); window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        body = moteDetailPage(title = MoteI18n.text("本机存储位置"))
        inventory = SecondaryUi.text(body, MoteI18n.text("正在读取本机同步状态…"), muted = true).also { MoteComponents.reading(it, it.text.toString()) }
        content = SecondaryUi.column(body)
        text(content, MoteI18n.text("内部应用空间"))
        MoteUi.styleTree(body)
    }
    override fun onResume() { super.onResume(); localStateJob = observeLocalState { if (it.active == null && it.imagesReading) MoteComponents.reading(inventory, it.imageLabel()) else inventory.text = it.active?.let { count -> MoteI18n.text("本机保留 {0} 条 · 待发 {1} 条", count.records, count.pending) } ?: it.imageLabel() }; refresh() }
    override fun onPause() { localStateJob?.cancel(); localStateJob = null; super.onPause() }
    private fun text(parent: LinearLayout, value: String, size: Float = 15f) {
        parent.addView(TextView(this).apply { text = value; textSize = size; setPadding(0, moteDp(8), 0, moteDp(8)); MoteUi.textColor(this, NativeColorRole.INK) })
    }
    private fun refresh() {
        if (working) return
        working = true; content.removeAllViews(); content.addView(MoteComponents.skeleton(this, MoteI18n.text("正在读取存储位置…")))
        owner.loadStorage { result ->
            working = false; if (isDestroyed) return@loadStorage
            content.removeAllViews()
            result.onFailure { text(content, MoteI18n.text("无法读取系统存储位置：{0}", it.message)) }
            val status: StorageStatus? = result.getOrNull()
            status?.current?.onSuccess { location ->
                SecondaryUi.text(content, MoteI18n.text("内部应用空间"), heading = true)
                text(SecondaryUi.disclosure(content, MoteI18n.text("查看实际目录"), "storage-current-path"), location.path)
            }
            content.addView(Button(this).apply { text = MoteI18n.text("刷新存储状态"); setOnClickListener { refresh() } })
            MoteUi.styleTree(content)
        }
    }
}
