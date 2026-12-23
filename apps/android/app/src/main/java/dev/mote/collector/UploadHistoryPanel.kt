package dev.mote.collector

import android.app.Activity
import android.content.Intent
import android.os.Bundle
import android.widget.*
import dev.mote.collector.ui.MoteComponents
import dev.mote.collector.ui.moteDisclosureGlyph
import java.time.ZoneId

internal class UploadHistoryPanel(private val activity: Activity, private val body: LinearLayout, state: Bundle?) {
    private val task = UiTask(activity)
    private var refreshPending = false
    private val status = TextView(activity)
    private val dates = LinearLayout(activity).apply { orientation = LinearLayout.VERTICAL }
    private val expanded = state?.getStringArrayList("history-dates")?.toMutableSet() ?: mutableSetOf()
    private var page = state?.getInt("history-page") ?: 0
    private var scroll = state?.getInt("history-scroll") ?: 0
    private var batches = emptyList<HistoryBatch>()
    private val previous = Button(activity)
    private val next = Button(activity)
    init {
        body.addView(status)
        body.addView(TextView(activity).apply { text = MoteI18n.text("采集、记录、来源、文件与附件的上传批次。") })
        body.addView(dates)
        val paging = LinearLayout(activity).also {
            body.addView(it, LinearLayout.LayoutParams(-1, -2).apply { bottomMargin = activity.moteDp(MoteTheme.spaceInline) })
        }
        previous.text = MoteI18n.text("上一页"); previous.setOnClickListener { page--; scroll = 0; render() }
        next.text = MoteI18n.text("下一页"); next.setOnClickListener { page++; scroll = 0; render() }
        paging.addView(previous, LinearLayout.LayoutParams(0, -2, 1f).apply { marginEnd = activity.moteDp(MoteTheme.spaceInline) })
        paging.addView(next, LinearLayout.LayoutParams(0, -2, 1f))
        body.addView(Button(activity).apply { text = MoteI18n.text("上传历史保存时长"); setOnClickListener { activity.startActivity(Intent(activity, UploadHistorySettingsActivity::class.java)) } })
        body.addView(Button(activity).apply { text = MoteI18n.text("采集与存储详情"); setOnClickListener { activity.startActivity(Intent(activity, ActivityStatsActivity::class.java)) } })
        MoteUi.styleTree(body)
    }
    private fun scroller(): ScrollView? { var p = body.parent; while (p != null) { if (p is ScrollView) return p; p = p.parent }; return null }
    fun save(state: Bundle) {
        state.putStringArrayList("history-dates", ArrayList(expanded))
        state.putInt("history-page", page); state.putInt("history-scroll", scroller()?.scrollY ?: scroll)
    }
    fun load() {
        if (task.busy) { refreshPending = true; return }
        if (dates.childCount > 0) scroll = scroller()?.scrollY ?: scroll
        task.start(MoteI18n.text("正在读取…"), MoteComponents.progress(status), { UploadHistoryModel.read(activity.applicationContext) }) { result ->
            result.onSuccess { batches = it; render() }.onFailure {
                dates.removeAllViews(); previous.isEnabled = false; next.isEnabled = false
                status.text = MoteI18n.text("上传历史暂不可读取，刷新重试")
            }
            if (refreshPending) { refreshPending = false; load() }
        }
    }
    private fun render() {
        val filtered = batches
        page = page.coerceIn(0, ((filtered.size - 1).coerceAtLeast(0) / 10))
        previous.isEnabled = page > 0; next.isEnabled = (page + 1) * 10 < filtered.size
        status.text = MoteI18n.text("只显示本机保留的最近上传结果。中央处理状态另查。")
        dates.removeAllViews()
        if (filtered.isEmpty()) dates.addView(TextView(activity).apply { text = MoteI18n.text("暂无上传历史") })
        filtered.drop(page * 10).take(10).groupBy { it.date(ZoneId.systemDefault()) }.forEach { (date, rows) ->
            dates.addView(MoteUi.button(Button(activity).apply {
                text = date
                isSelected = date in expanded
                moteDisclosureGlyph(isSelected)
                tag = "history-date-$date"
                setOnClickListener { scroll = scroller()?.scrollY ?: 0; if (!expanded.add(date)) expanded.remove(date); render() }
            }), LinearLayout.LayoutParams(-1, -2).apply { bottomMargin = activity.moteDp(MoteTheme.spaceInline) })
            if (date in expanded) rows.forEach { batch ->
                dates.addView(MoteUi.button(Button(activity).apply {
                    tag = "history-batch-${batch.id}"
                    text = java.time.Instant.ofEpochMilli(batch.at).atZone(ZoneId.systemDefault()).toLocalTime().withNano(0).toString() + " · " + MoteI18n.text("已确认 {0} 条", batch.received)
                    setOnClickListener { scroll = scroller()?.scrollY ?: 0; activity.startActivity(Intent(activity, UploadBatchActivity::class.java).putExtra("batchId", batch.id)) }
                }), LinearLayout.LayoutParams(-1, -2).apply { bottomMargin = activity.moteDp(MoteTheme.spaceInline) })
            }
        }
        body.post { scroller()?.scrollTo(0, scroll) }
    }
}
