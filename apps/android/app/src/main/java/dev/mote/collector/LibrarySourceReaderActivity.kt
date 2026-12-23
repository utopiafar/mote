package dev.mote.collector

import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.WindowManager
import android.widget.*
import dev.mote.collector.plugins.LibraryReader
import dev.mote.collector.plugins.NativeLibraryPlugin
import dev.mote.collector.ui.MoteComponents

/** Pinned original/Material reader. The plugin owns every lookup and access
 * check; this Activity only routes the intent, renders one returned page and
 * hands member/export actions back to the plugin. */
class LibrarySourceReaderActivity : MoteActivity() {
    companion object {
        internal fun open(context: Context, origin: String, type: String, source: String, external: String, device: String, revision: String, capture: String = "", local: Boolean = false) {
            context.startActivity(Intent(context, LibrarySourceReaderActivity::class.java).putExtra("origin", origin).putExtra("type", type).putExtra("source", source).putExtra("external", external).putExtra("device", device).putExtra("revision", revision).putExtra("capture", capture).putExtra("local", local))
        }
    }
    private lateinit var body: LinearLayout
    private val task by lazy { UiTask(this) }
    private val reader by lazy { NativeLibraryPlugin.owner(this).reader() }
    private var generation = 0
    private var offset = 0
    private var cursor: MaterialViewCursor? = MaterialViewCursor()
    private var memberOffset = 0
    private var exportGeneration: Long? = null
    private var exportOrigin: String? = null
    private val handler = Handler(Looper.getMainLooper())
    private var resumed = false
    private var renderedAvailability: String? = null
    private var renderedPage: String? = null
    private val availabilityCheck = object : Runnable {
        override fun run() {
            if (!resumed) return
            checkAvailability()
            handler.postDelayed(this, 5000)
        }
    }
    private fun key(name: String) = intent.getStringExtra(name).orEmpty()
    private fun request() = LibraryReader.Request(
        origin = key("origin"), type = key("type"), source = key("source"), external = key("external"),
        device = key("device"), revision = key("revision"), capture = key("capture"),
        local = intent.getBooleanExtra("local", false),
    )
    override fun onCreate(state: Bundle?) {
        super.onCreate(state); window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        offset = state?.getInt("offset") ?: 0; memberOffset = state?.getInt("members") ?: 0
        if (state != null) cursor = if (state.getBoolean("raw") || offset > 0) null
            else MaterialViewCursor(state.getInt("block"), state.getInt("sourceOffset"))
        exportGeneration = state?.getLong("exportGeneration")?.takeIf { it >= 0 }; exportOrigin = state?.getString("exportOrigin")
        body = moteDetailPage(title = MoteI18n.text("资料详情"))
    }
    override fun onResume() { super.onResume(); resumed = true; load(); handler.postDelayed(availabilityCheck, 5000) }
    override fun onPause() {
        resumed = false; generation++; handler.removeCallbacks(availabilityCheck); body.removeAllViews(); super.onPause()
    }
    override fun onDestroy() { handler.removeCallbacks(availabilityCheck); task.close(); super.onDestroy() }
    /** A revoked selection or a changed FileView replaces the page; an unchanged
     * projection never reloads a body that is already current. */
    private fun checkAvailability() {
        if (task.busy) return
        val request = request(); val stamp = generation
        if (key("type") != "original") {
            val current = renderedPage
            task.start("", {}, {
                when (val outcome = reader.open(request, offset, memberOffset, cursor)) {
                    is LibraryReader.Available -> pageSignature(outcome.page) to false
                    is LibraryReader.Unreadable -> null to true
                    is LibraryReader.Failed -> null to FileViewPresentation.revoked(outcome.error)
                }
            }) { result ->
                if (!resumed || stamp != generation) return@start
                result.onSuccess { (next, revoked) ->
                    if (revoked || next != null && next != current) load()
                }
            }
            return
        }
        val current = renderedAvailability
        task.start("", {}, {
            if (reader.unreadable(request)) null to true
            else runCatching { reader.view(request) }.let { outcome ->
                outcome.getOrNull() to FileViewPresentation.revoked(outcome.exceptionOrNull())
            }
        }) { result ->
            if (!resumed || stamp != generation) return@start
            result.onSuccess { (view, revoked) ->
                if (revoked || FileViewPresentation.shouldReload(current, view)) load()
            }
        }
    }
    private fun pageSignature(page: LibraryReader.LibraryPage): String = listOf(key("type"), page.item.toString(), page.text,
        page.nextOffset, page.range?.toString(), page.sourceView?.toString(), page.members?.toString(), page.fileView?.let { FileViewPresentation.summary(it).signature })
        .joinToString("|")
    override fun onSaveInstanceState(state: Bundle) {
        state.putInt("offset", offset); state.putInt("members", memberOffset)
        state.putBoolean("raw", cursor == null)
        cursor?.let { state.putInt("block", it.block); state.putInt("sourceOffset", it.offset) }
        state.putLong("exportGeneration", exportGeneration ?: -1); state.putString("exportOrigin", exportOrigin)
        super.onSaveInstanceState(state)
    }
    private fun load() {
        if (task.busy) return
        val stamp = ++generation
        body.removeAllViews(); body.addView(MoteComponents.skeleton(this, MoteI18n.text("正在读取…")))
        task.start("", {}, { reader.open(request(), offset, memberOffset, cursor) }) { result ->
            if (stamp != generation) { load(); return@start }
            body.removeAllViews()
            // A result assembled under a selection that has since been revoked
            // never reaches the page: only the unreadable notice is published.
            if (reader.unreadable(request())) { renderedAvailability = null; renderedPage = null; unavailable(); return@start }
            when (val outcome = result.getOrElse { LibraryReader.Failed(it) }) {
                is LibraryReader.Unreadable -> { renderedAvailability = null; renderedPage = null; unavailable() }
                is LibraryReader.Failed -> { text(outcome.error.message ?: MoteI18n.text("内容暂不可读取，原数据保留。")); retry() }
                is LibraryReader.Available -> {
                    renderedPage = pageSignature(outcome.page)
                    renderedAvailability = if (key("type") == "original") outcome.page.fileView?.let { FileViewPresentation.summary(it).signature } else null
                    render(outcome.page)
                }
            }
            MoteUi.styleTree(body)
        }
    }
    private fun render(page: LibraryReader.LibraryPage) {
        val type = key("type")
        text(page.item.optString("title", page.item.optString("windowTitle")), NativeFontRole.TITLE_MOBILE)
        text(MoteI18n.text(if (type == "material") "整理资料" else "原文与出处"), NativeFontRole.SECTION)
        val view = page.sourceView
        val readable = view?.getJSONArray("items")?.let { items ->
            (0 until items.length()).map { items.getJSONObject(it).optString("text") }
                .filter(String::isNotBlank).joinToString("\n\n").ifBlank { MoteI18n.text("本页暂无文字正文。") }
        } ?: page.text.ifBlank { MoteI18n.text("此版本没有保存正文。") }
        text(readable).setLineSpacing(0f, 1.35f)
        if (view != null) {
            MaterialViewCursor.next(view)?.let { next -> button(MoteI18n.text("继续展开")) { cursor = next; load() } }
        } else {
            page.nextOffset?.let { next -> button(MoteI18n.text("继续展开")) { offset = next; load() } }
        }
        if (offset > 0 || cursor != MaterialViewCursor()) {
            button(MoteI18n.text("返回原文开头")) { offset = 0; cursor = MaterialViewCursor(); load() }
        }

        val details = SecondaryUi.disclosure(body, MoteI18n.text("来源与处理"), "library-source-details", expanded = memberOffset > 0)
        if (view != null) button(MoteI18n.text("查看原文"), details) { cursor = null; load() }
        if (type == "material") text(LocalContentPresentation.centralStatus(null, page.item), parent = details)
        page.item.optString("sourceDescription").takeIf(String::isNotBlank)?.let { text(it, parent = details) }
        page.item.optJSONObject("attributionContext")?.let { context ->
            text(MoteI18n.text("内容与我的关系") + " · " + MoteI18n.text(when(context.optString("ownerRelation")) { "owner" -> "我的表达或经历"; "third_party" -> "第三方内容"; "mixed" -> "混合内容"; else -> "归属未知" }), parent = details)
        }
        page.item.optJSONArray("evidenceRefs")?.let { refs -> repeat(refs.length()) { index -> button(MoteI18n.text("查看原始记录"), details) { openMember(refs.getString(index)) } } }
        val ref = page.item.optString("memoryMaterialRef")
        Regex("^material:(mat_[a-f0-9]{64})@([a-f0-9]{64})$").matchEntire(ref)?.let { match -> button(MoteI18n.text("整理资料"), details) { open(this, key("origin"), "material", match.groupValues[1], "", "", match.groupValues[2]) } }
        page.file?.let { file ->
            text(LocalContentPresentation.centralStatus(file, null), parent = details)
            val view = page.fileView
            if (view == null) {
                text(MoteI18n.text("原件状态暂不可确认；正文仍可读取。"), NativeFontRole.META, details)
            } else {
                FileViewPresentation.summary(view).lines.forEach { line -> text(line, NativeFontRole.META, details) }
                if (view.hasOriginal && view.canOpenOriginal) button(MoteI18n.text("保存原件"), details) {
                    val selection = reader.selection()
                    exportGeneration = selection.generation; exportOrigin = selection.server
                    @Suppress("DEPRECATION") startActivityForResult(Intent(Intent.ACTION_CREATE_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType(file.optJSONObject("item")?.optString("mimeType") ?: "application/octet-stream").putExtra(Intent.EXTRA_TITLE, page.item.optString("windowTitle", "mote-file")), 812)
                }
            }
        }
        page.members?.let { members ->
            text(MoteI18n.text("原始依据"), NativeFontRole.SECTION, details)
            val items = members.getJSONArray("items")
            repeat(items.length()) { index -> val memberRef = items.getJSONObject(index).getString("ref"); button(memberRef, details) { openMember(memberRef) } }
            if (!members.isNull("nextOffset")) button(MoteI18n.text("加载更多"), details) { memberOffset = members.getInt("nextOffset"); load() }
            if (memberOffset > 0) button(MoteI18n.text("返回"), details) { memberOffset = 0; load() }
        }
        page.history?.let { history ->
            text(MoteI18n.text("历史版本"), NativeFontRole.SECTION, details)
            repeat(history.length()) { index -> val version = history.getJSONObject(index)
                button(version.getString("revision"), details) { open(this, key("origin"), "original", key("source"), key("external"), key("device"), version.getString("revision"), version.getString("captureId")) }
            }
        }
    }
    private fun unavailable() {
        body.removeAllViews(); text(MoteI18n.text("内容暂不可读取，原数据保留。")); retry()
    }
    private fun retry() { button(MoteI18n.text("重试")) { load() }; MoteUi.styleTree(body) }
    private fun openMember(ref: String) {
        val stamp = generation
        task.start("", {}, { reader.member(ref) }) { result ->
            if (stamp != generation || reader.unreadable(request())) {
                if (!isFinishing && !isDestroyed) load()
                return@start
            }
            when (val outcome = result.getOrElse { LibraryReader.MemberFailed(it) }) {
                is LibraryReader.MemberReference -> open(this, key("origin"), "evidence", outcome.reference, "", "", "")
                is LibraryReader.MemberCapture -> {
                    val record = outcome.record; val provenance = record.optJSONObject("provenance")
                    if (provenance != null) open(this, outcome.server, "original", provenance.getString("sourceId"), provenance.getString("externalId"), record.getString("deviceId"), provenance.getString("revision"), record.getString("id"))
                    else startActivity(Intent(this, CaptureRecordsActivity::class.java).putExtra("recordId", record.getString("id")).putExtra("recordRemote", true).putExtra("recordOrigin", outcome.server).putExtra("recordDeviceId", record.getString("deviceId")).putExtra("recordVersion", NativeLibraryPlugin.version(record)).putExtra("recordSource", record.getString("source")))
                }
                is LibraryReader.MemberUnreadable -> unavailable()
                is LibraryReader.MemberFailed -> { body.removeAllViews(); text(outcome.error.message.orEmpty()); retry() }
            }
        }
    }
    @Deprecated("Native export picker") override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode != 812) return
        val generation = exportGeneration; val origin = exportOrigin; exportGeneration = null; exportOrigin = null
        if (resultCode != RESULT_OK) return
        val destination = data?.data ?: return
        task.start("", {}, { reader.export(this, request(), generation, origin, destination) }) { result ->
            Toast.makeText(this, MoteI18n.text(if (result.isSuccess) "本机原件已导出" else "原件导出未完成，重新打开内容后重试"), Toast.LENGTH_LONG).show()
            if (!isFinishing && !isDestroyed) load()
        }
    }
    private fun text(value: String, role: NativeFontRole = NativeFontRole.BODY, parent: LinearLayout = body): TextView =
        TextView(this).apply {
            text = value; setTextIsSelectable(true); MoteUi.type(this, role); MoteUi.textColor(this, NativeColorRole.INK)
            setPadding(0, moteDp(8), 0, moteDp(8))
        }.also(parent::addView)

    private fun button(value: String, parent: LinearLayout = body, action: () -> Unit) {
        parent.addView(MoteUi.button(Button(this).apply { text = value; setOnClickListener { action() } }))
    }
}
