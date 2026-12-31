package dev.mote.collector

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import java.time.Instant
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException

/** On-demand gate for the assistant notification: one pull per app foreground
 * entry, at most one more per [minRefreshMillis] while visible, none in
 * background. Deterministic clock for JVM tests. */
internal class AssistantNotificationPoller(
    private val now: () -> Long = { System.nanoTime() / 1_000_000 },
    private val minRefreshMillis: Long = 60_000L,
) {
    private var lastPullAt: Long? = null
    private var pending = false
    @Synchronized fun pullIfDue(visible: Boolean): Boolean {
        if (!visible || pending) return false
        lastPullAt?.let { if (now() - it < minRefreshMillis) return false }
        pending = true
        return true
    }
    @Synchronized fun finished() { lastPullAt = now(); pending = false }
}

/** Lives with the existing system-entries notification publisher. Pulls only
 * while the app is visible; no loop, Worker or timely background promise. */
internal class OnlineAssistantNotifications(context: Context, private val enabled: () -> Boolean) {
    private val app = context.applicationContext
    private val manager = app.getSystemService(NotificationManager::class.java)
    private val preferences = app.getSharedPreferences("assistant-notification-cursor", Context.MODE_PRIVATE)
    private val executor = Executors.newSingleThreadExecutor()
    private val poller = AssistantNotificationPoller()
    @Volatile private var closed = false
    @Volatile private var visible = false
    private var connection: Pair<String, Long>? = null
    private val presenter = AssistantNoticePresenter(
        cursor = {
            val origin = preferences.getString("origin", null); val id = preferences.getString("id", null); val at = preferences.getString("eligibleAt", null)
            val shown = preferences.getLong("shownAt", 0L)
            if (origin != null && id != null && at != null && shown > 0) AssistantNoticeCursor(origin, id, at, shown) else null
        },
        save = { cursor -> check(preferences.edit().putString("origin", cursor.origin).putString("id", cursor.id)
            .putString("eligibleAt", cursor.eligibleAt).putLong("shownAt", cursor.shownAt).commit()) },
        post = { event ->
            check(!closed && visible && enabled())
            val stamp = Settings(app).connectionGeneration()
            val selected = CentralAccess.resolve(app)
            check(selected.client != null && connection == (selected.server to selected.generation))
            val open = PendingIntent.getActivity(app, ID, Intent(app, AssistantInboxActivity::class.java)
                .setIdentifier(selected.server + "/" + event.id + "/" + event.eligibleAt + "/" + event.revision)
                .putExtra("origin", selected.server).putExtra("cardId", event.id)
                .putExtra("cardRevision", event.revision)
                .putExtra("connectionGeneration", stamp)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP),
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
            // System history can outlive this process. Never place a derived
            // title/reason there; the click reads the current authorized card.
            manager.notify(ID, Notification.Builder(app, CHANNEL).setSmallIcon(R.drawable.ic_mote).setContentTitle(MoteI18n.text("通知"))
                .setContentText(MoteI18n.text("打开 Mote")).setContentIntent(open)
                .setTimeoutAfter((Instant.parse(event.expiresAt).toEpochMilli() - System.currentTimeMillis()).coerceAtLeast(1))
                .setAutoCancel(true).setOnlyAlertOnce(true).setVisibility(Notification.VISIBILITY_PRIVATE).build())
        },
        cancel = { manager.cancel(ID) },
    )

    fun start() {
        if (closed) return
        manager.createNotificationChannel(NotificationChannel(CHANNEL, MoteI18n.text("通知"), NotificationManager.IMPORTANCE_DEFAULT))
        // Never retain an OS summary from a previous process before validating
        // its current card, permission and session again.
        presenter.clear()
    }
    fun onForeground() {
        if (closed) return
        visible = true
        pull()
    }
    fun onBackground() {
        visible = false
        SyncHttpClient.cancelNotificationReads()
    }
    /** Reuse successful heartbeat events only while visible. */
    fun onHeartbeat() { if (!closed && visible) pull() }
    fun close() {
        closed = true
        onBackground()
        presenter.clear()
        executor.shutdownNow()
    }

    private fun pull() {
        if (closed || !enabled() || !poller.pullIfDue(visible)) return
        try {
            executor.execute {
                try { readSnapshot() }
                catch (_: Exception) { presenter.clear() }
                finally { poller.finished() }
            }
        } catch (_: RejectedExecutionException) { poller.finished() }
    }

    private fun allowed() = !closed && visible && enabled() && manager.areNotificationsEnabled() &&
        manager.getNotificationChannel(CHANNEL)?.importance != NotificationManager.IMPORTANCE_NONE

    private fun readSnapshot() {
        if (!allowed()) return presenter.clear()
        val selected = CentralAccess.resolve(app)
        val key = selected.server to selected.generation
        if (connection != key) { presenter.clear(); connection = key }
        val client = selected.client ?: return presenter.clear()
        val snapshot = TransferRequestGuard.within({ check(visible && !closed && enabled()) }) {
            AssistantNotificationReader(client).snapshot()
        }
        val current = CentralAccess.resolve(app)
        if (current.client == null || key != (current.server to current.generation)) return presenter.clear()
        presenter.update(selected.server, snapshot, allowed())
    }
    companion object { private const val ID = 4110; private const val CHANNEL = "mote_assistant" }
}
