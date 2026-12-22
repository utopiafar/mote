package dev.mote.collector

import android.content.Intent
import android.view.ViewGroup
import android.widget.LinearLayout
import dev.mote.collector.plugins.AssistantPlugin
import dev.mote.collector.plugins.PluginViewContribution
import dev.mote.collector.ui.MoteComponents
import org.json.JSONObject

/** U6 pages in the existing Central shell. Only IDs, scope and a page cursor
 * survive a view; CentralStateFile owns encrypted pending acceptance commands. */
internal class AssistantPages(private val screens: CentralScreens) {
    private val ui get() = screens.ui
    private var container: LinearLayout? = null
    private var panel: AssistantPanel? = null
    private var matterRows: LinearLayout? = null
    private var matterId: String? = null
    private var matterScope = allScope()
    private var cursor: String? = null

    fun save() = JSONObject().put("matterId", matterId).put("scope", matterScope.json()).put("cursor", cursor)
    fun restore(value: JSONObject) {
        matterId = value.optString("matterId").takeIf { MoteLink.uuidId(it) == it }
        matterScope = value.optJSONObject("scope")?.let(::AssistantScope) ?: allScope()
        cursor = AssistantJson.optional(value, "cursor")
    }
    fun clear() { dispose(); matterId = null; matterScope = allScope(); cursor = null }
    fun selectMatter(id: String, scope: AssistantScope) { require(MoteLink.uuidId(id) == id); matterId = id; matterScope = scope }

    fun mount(page: String, parent: ViewGroup): PluginViewContribution {
        dispose()
        val body = LinearLayout(ui).apply { orientation = LinearLayout.VERTICAL }
        parent.addView(body)
        container = body
        matters()
        return object : PluginViewContribution {
            override val routeId = page
            override fun onPause() { panel?.pause() }
            override fun onResume() { panel?.refresh() ?: readMatters() }
            override fun onRefresh(onDone: () -> Unit) {
                panel?.refresh(onDone) ?: ui.refreshWork(onDone, ::readMatters)
            }
            override fun dispose() {
                if (container === body) this@AssistantPages.dispose()
                (body.parent as? ViewGroup)?.removeView(body)
            }
        }
    }
    private fun dispose() { reset(); container = null }
    private fun reset(): LinearLayout? {
        matterRows = null
        panel?.close(); panel = null
        return container?.also { it.removeAllViews() }
    }
    private fun current(): () -> Boolean {
        val version = ui.navigationRevision; val origin = ui.server; val generation = ui.currentAccessGeneration
        val owner = AssistantPlugin.owner(ui)
        return {
            ui.isRouteActive(version) && container != null && owner.active && runCatching { CentralAccess.resolve(ui) }.getOrNull()?.let { access ->
                access.server == origin && access.generation == generation && access.client != null
            } == true
        }
    }
    private fun api(scope: AssistantScope) = CentralAssistant(screens.client, scope, AssistantHttpBindings(screens.client))
    private fun mountPanel(view: AssistantPanel, body: LinearLayout) {
        panel = view
        body.addView(view, LinearLayout.LayoutParams(-1, -2))
        view.refresh()
    }
    private fun matters() {
        val selected = matterId
        if (selected != null) { matter(selected, matterScope); return }
        val body = reset() ?: return
        screens.clearBack()
        ui.detailTitle(MoteI18n.text("事项与规则"))
        ui.button(MoteI18n.text("动态"), parent = body) { ui.navigate(AssistantPlugin.FEED_ROUTE) }
        ui.button(MoteI18n.text("刷新"), parent = body) { readMatters() }
        val rows = LinearLayout(ui).apply { orientation = LinearLayout.VERTICAL }
        body.addView(rows)
        matterRows = rows
        readMatters()
    }
    private fun readMatters() {
        val body = matterRows ?: return
        val api = api(allScope()); val valid = current()
        val position = cursor
        ui.work(MoteI18n.text("正在读取…"), { api.matters(position) }) { page ->
            if (!valid() || body.parent !== container) return@work
            val items = AssistantJson.rows(page, "items") { row ->
                Triple(AssistantJson.id(row), AssistantJson.string(row, "goal"), AssistantScope(row.getJSONObject("scope")))
            }
            body.removeAllViews()
            if (items.isEmpty()) ui.text(MoteI18n.text("暂无记录"), parent = body)
            for ((id, goal, scope) in items) body.addView(MoteComponents.row(ui, title = goal, subtitle = scope.description(), onClick = {
                if (valid()) { selectMatter(id, scope); matters() }
            }))
            AssistantJson.cursor(page)?.let { next -> ui.button(MoteI18n.text("下一页"), parent = body) { cursor = next; matters() } }
            if (cursor != null) ui.button(MoteI18n.text("返回"), parent = body) { cursor = null; matters() }
        }
    }
    private fun matter(id: String, scope: AssistantScope) {
        val body = reset() ?: return
        screens.setBack { matterId = null; matters() }
        ui.detailTitle(MoteI18n.text("事项与规则"))
        ui.button(MoteI18n.text("返回"), parent = body) { matterId = null; matters() }
        val model = AssistantMatterViewModel(api(scope), id)
        mountPanel(AssistantMatterView(ui.hostActivity(), model, current(), ::open), body)
    }
    private fun open(destination: AssistantOpen) {
        when (destination) {
            is AssistantOpen.Evidence -> screens.openWorkEvidence(destination.ref)
            is AssistantOpen.Task -> {
                val body = reset() ?: return
                screens.setBack { matters() }
                ui.detailTitle(MoteI18n.text("任务状态"))
                ui.button(MoteI18n.text("返回"), parent = body) { matters() }
                mountPanel(AssistantTaskView(ui.hostActivity(), api(destination.scope), destination.id, current(), ::open), body)
            }
            is AssistantOpen.Question -> screens.openAssistantQuestion(destination, current())
        }
    }
    companion object { private fun allScope() = AssistantScope(JSONObject().put("kind", "all")) }
}

internal fun CentralScreens.mountAssistant(page: String, container: ViewGroup): PluginViewContribution = assistantPages().mount(page, container)

internal fun CentralScreens.openAssistantQuestion(destination: AssistantOpen.Question, valid: () -> Boolean) {
    val api = CentralAssistant(client, destination.scope)
    ui.work(MoteI18n.text("正在读取…"), {
        AssistantJson.rows(api.questions(destination.workId), "items", AssistantQuestionLink::read)
            .single { it.id == destination.id && it.workId == destination.workId }
    }) {
        if (valid()) ui.startActivity(Intent(ui.hostActivity(), CentralActivity::class.java).putExtra(
            "link", MoteLink.serialize(MoteLink.Scope(ui.server), MoteLink.Route.Run(destination.workId)),
        ))
    }
}
