package dev.mote.collector

import android.content.Intent
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.WindowManager
import android.widget.Button
import android.widget.LinearLayout
import dev.mote.collector.plugins.AssistantPlugin
import dev.mote.collector.plugins.AssistantReadTime
import dev.mote.collector.plugins.AssistantSnapshots
import dev.mote.collector.plugins.SystemEntriesPlugin
import java.io.IOException

/** Minimal card reader owned by the notification bridge. System permission and
 * Notification eligibility never filter this inbox. Full assistant operations belong to
 * the assistant pages; this surface only reads current results. */
class AssistantInboxActivity : MoteActivity() {
    private lateinit var body: LinearLayout
    private lateinit var task: UiTask
    private val handler = Handler(Looper.getMainLooper())
    private var origin = ""
    private var cardId: String? = null
    private var cursor: String? = null
    @Volatile private var visit = 0L
    private var resumed = false
    private class ReadClick(val revision: Long?)
    private var pendingRead: ReadClick? = null
    private fun notificationClick() = cardId?.let {
        // Older notifications only carry an ID. Bind those on first display.
        ReadClick(if (intent.hasExtra("cardRevision")) intent.getLongExtra("cardRevision", 0L) else null)
    }
    private var unconfirmed = false
    private var connection = ""
    private var stopObservingConnection: (() -> Unit)? = null
    private var access: AssistantSnapshots? = null
    // Only titles from this visit's first page or selected card. Never keep the body.
    private var titles = emptyList<String>()
    private var readTime: AssistantReadTime? = null
    private val expire = Runnable {
        if (resumed) {
            forget()
            body.removeAllViews()
            handler.removeCallbacks(refresh)
            handler.post(refresh)
        }
    }
    private val denied: (CentralFailure) -> Unit = {
        visit++
        pendingRead = null
        forget()
        body.removeAllViews()
        if (resumed) {
            SecondaryUi.text(body, MoteI18n.text("已失效"))
            button("刷新") { load() }
        }
    }
    private val updates: ForegroundEvents = ForegroundEvents { update ->
        if (update.online && update.domains.isNotEmpty() && !update.affects("assistant", "assistant-followup")) return@ForegroundEvents
        handler.removeCallbacks(refresh)
        if (!update.online) handler.postDelayed(refresh, 30_000)
        else if (update.affects("assistant", "assistant-followup")) handler.post(refresh)
    }
    private val refresh: Runnable = object : Runnable {
        override fun run() {
            if (!resumed) return
            if (task.busy) { handler.postDelayed(this, 250); return }
            load()
            if (!updates.online) handler.postDelayed(this, 30_000)
        }
    }
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState); window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        task = UiTask(this)
        origin = savedInstanceState?.getString("origin") ?: intent.getStringExtra("origin") ?: CentralAccess.resolve(this).server
        cardId = if (savedInstanceState != null) savedInstanceState.getString("cardId") else intent.getStringExtra("cardId")
        cursor = savedInstanceState?.getString("cursor")
        connection = savedInstanceState?.getString("connectionGeneration") ?: intent.getStringExtra("connectionGeneration")
            ?: Settings(this).connectionGeneration()
        if (savedInstanceState == null) pendingRead = notificationClick()
        unconfirmed = savedInstanceState?.getBoolean("unconfirmed") == true
        body = moteDetailPage(title = MoteI18n.text("通知"), onBack = { if (cardId != null || cursor != null) showInbox() else finish() })
        stopObservingConnection = Settings(this).observeConnection {
            if (connection != Settings(this).connectionGeneration()) {
                visit++
                pendingRead = null
                updates.close()
                forget()
                body.removeAllViews()
                if (resumed) SecondaryUi.text(body, MoteI18n.text("登录会话已变更，重新打开中央页面"))
            }
        }
    }
    override fun onNewIntent(next: Intent) {
        super.onNewIntent(next); intent = next
        forget()
        connection = next.getStringExtra("connectionGeneration") ?: Settings(this).connectionGeneration()
        unconfirmed = false
        visit++; origin = next.getStringExtra("origin").orEmpty(); cardId = next.getStringExtra("cardId"); cursor = null
        pendingRead = notificationClick()
        body.removeAllViews(); load()
    }
    override fun onResume() {
        super.onResume()
        resumed = true
        val selected = CentralAccess.resolve(this)
        if (selected.client != null && selected.server == origin && selected.generation == access?.generation &&
            connection == Settings(this).connectionGeneration() && SystemEntriesPlugin.availability(this).active) {
            showTitles()
        } else forget()
        handler.post(refresh)
    }
    override fun onPause() {
        resumed = false; updates.close(); visit++; handler.removeCallbacks(refresh); handler.removeCallbacks(expire)
        body.removeAllViews(); super.onPause()
    }
    override fun onDestroy() {
        stopObservingConnection?.invoke()
        access?.remove(denied)
        task.close()
        super.onDestroy()
    }
    override fun onSaveInstanceState(state: Bundle) {
        state.putString("origin", origin); state.putString("cardId", cardId); state.putString("cursor", cursor)
        state.putString("connectionGeneration", connection)
        state.putBoolean("unconfirmed", unconfirmed)
        super.onSaveInstanceState(state)
    }
    private fun forget() {
        titles = emptyList()
        readTime = null
        handler.removeCallbacks(expire)
    }

    private fun showTitles() {
        val remaining = readTime?.remaining() ?: return
        if (remaining <= 0) return forget()
        titles.forEach { SecondaryUi.text(body, it) }
        handler.removeCallbacks(expire)
        handler.postDelayed(expire, remaining)
    }

    private fun showInbox() {
        visit++; cardId = null; cursor = null; pendingRead = null; unconfirmed = false
        forget(); body.removeAllViews(); load()
    }
    private fun button(label: String, action: () -> Unit) {
        body.addView(Button(this).apply { text = MoteI18n.text(label); setOnClickListener { action() } })
    }
    private fun load(confirmation: AssistantCardPreview? = null) {
        if (!resumed || task.busy) return
        val version = visit; val selected = CentralAccess.resolve(this); val id = cardId; val after = cursor; val read = pendingRead
        val availability = SystemEntriesPlugin.availability(this)
        val same = selected.server == origin && connection == Settings(this).connectionGeneration()
        updates.observe(selected.takeIf { availability.active && same })
        if (!availability.active || !same || selected.client == null || id != null && MoteLink.uuidId(id) == null) {
            pendingRead = null
            forget()
            body.removeAllViews()
            SecondaryUi.text(body, when {
                !availability.active -> availability.reason.orEmpty()
                selected.client == null -> MoteI18n.text("先登录中央，各页面会共用这次登录")
                !same -> MoteI18n.text("登录会话已变更，重新打开中央页面")
                else -> MoteI18n.text("请求的资源不存在或已删除。")
            }); return
        }
        val scope = AssistantPlugin.owner(this).snapshots(origin, selected.generation)
        if (access !== scope) {
            access?.remove(denied)
            forget()
            access = scope
            scope.observe(denied)
        }
        val epoch = scope.epoch
        val started = AssistantReadTime()
        // Consume the owner's click before IO. Polls and recreation never inherit it.
        val retrying = unconfirmed
        pendingRead = null
        if (read != null) unconfirmed = true
        task.start("", {}, {
            val reader = AssistantNotificationReader(selected.client)
            when {
                id == null -> reader.page(after)
                confirmation != null -> reader.confirm(confirmation) { version == visit && epoch == scope.epoch }
                else -> reader.card(id)
            }
        }) { result ->
            val failure = result.exceptionOrNull() as? CentralFailure
            if (failure != null && failure.status in setOf(401, 403) && epoch == scope.epoch) {
                scope.clear(failure)
                return@start
            }
            if (epoch != scope.epoch) return@start
            if (!resumed || version != visit) { if (resumed) load(); return@start }
            body.removeAllViews()
            val current = CentralAccess.resolve(this)
            if (current.server != origin || current.generation != selected.generation || current.client == null || !SystemEntriesPlugin.availability(this).active) {
                forget()
                SecondaryUi.text(body, MoteI18n.text("登录会话已变更，重新打开中央页面")); return@start
            }
            if (started.remaining() <= 0) { forget(); load(); return@start }
            // A newer revision needs its own click. Publish the detail before sending feedback.
            val confirm = (result.getOrNull() as? AssistantCardPreview)?.takeIf {
                read != null && it.readAt == null && (read.revision == null || read.revision == it.revision)
            }
            if (confirm == null) button("刷新") { load() }
            result.onSuccess { value ->
                forget()
                readTime = started
                handler.postDelayed(expire, started.remaining())
                when (value) {
                    is AssistantCardPreview -> {
                        titles = listOf(value.title.take(160))
                        if (value.readAt != null) unconfirmed = false
                        button("返回") { showInbox() }
                        SecondaryUi.text(body, value.title, heading = true)
                        SecondaryUi.text(body, value.body).setTextIsSelectable(true)
                        if (unconfirmed && (confirm == null || retrying)) button("重试同一请求") {
                            if (!task.busy && version == visit) { pendingRead = ReadClick(value.revision); load() }
                        }
                    }
                    is AssistantNotificationReader.Page -> {
                        if (after == null) titles = value.items.take(30).map { it.title.take(160) }
                        if (value.items.isEmpty()) SecondaryUi.text(body, MoteI18n.text("暂无记录"))
                        value.items.forEach { card -> SecondaryUi.row(body, card.title, "") {
                            visit++; cardId = card.id; pendingRead = ReadClick(card.revision); forget(); body.removeAllViews(); load()
                        } }
                        value.nextCursor?.let { next -> button("加载更多") { visit++; cursor = next; forget(); body.removeAllViews(); load() } }
                        if (cursor != null) button("返回") { showInbox() }
                    }
                }
            }.onFailure { error ->
                if (error is IOException) {
                    SecondaryUi.text(body, MoteI18n.text("已离线"))
                    showTitles()
                } else {
                    forget()
                    SecondaryUi.text(body, error.centralReadMessage(MoteI18n.text("读取失败")))
                }
            }
            MoteUi.styleTree(body)
            if (confirm != null) load(confirm)
        }
    }
}
