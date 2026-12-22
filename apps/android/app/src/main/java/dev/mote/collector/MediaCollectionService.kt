package dev.mote.collector

import android.app.NotificationManager
import android.content.ComponentName
import android.content.Context
import android.content.BroadcastReceiver
import android.content.Intent
import android.content.IntentFilter
import android.content.SharedPreferences
import android.media.MediaMetadata
import android.media.session.MediaController
import android.media.session.MediaSession
import android.media.session.MediaSessionManager
import android.media.session.PlaybackState
import android.os.Handler
import android.os.HandlerThread
import android.os.Build
import android.os.SystemClock
import android.service.notification.NotificationListenerService
import dev.mote.collector.plugins.CaptureControllers
import dev.mote.collector.plugins.CapturePlugin
import org.json.JSONObject
import java.time.Instant
import java.util.UUID

/** System-bound read-only observer for independently configured media, notifications and device events. */
class MediaCollectionService : NotificationListenerService() {
    private val instanceGeneration = instances.incrementAndGet()
    @Volatile private var destroyed = false
    private lateinit var thread: HandlerThread
    private lateinit var worker: Handler
    private var events: SystemEventCollector? = null
    private var captureOwner: CaptureControllers? = null
    private lateinit var settings: Settings
    private lateinit var preferences: SharedPreferences
    private val timeline = MediaTimeline()
    private var timelineEpoch = -1L
    private data class Bound(val controller: MediaController, val id: String, val callback: MediaController.Callback)
    private val controllers = linkedMapOf<MediaSession.Token, Bound>()
    private var manager: MediaSessionManager? = null
    private var listenerAttached = false
    private var platformConnected = false
    private var previousConfig: CollectorConfig? = null
    private var lastStatus: String? = null
    private var lastNotified: String? = null
    private val screenReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            if (intent?.action != Intent.ACTION_BATTERY_CHANGED) { timeline.reset(); MediaCollection.clear() }
            when (intent?.action) {
                Intent.ACTION_SCREEN_ON -> events?.state("screen_on")
                Intent.ACTION_SCREEN_OFF -> { events?.state("screen_off"); worker.postDelayed({ events?.state("state_observed") }, 1000) }
                Intent.ACTION_USER_PRESENT -> events?.state("user_present")
            }
            refresh()
        }
    }
    private val sessionListener = MediaSessionManager.OnActiveSessionsChangedListener { list ->
        if (eligible()) { bind(list.orEmpty()); sample() }
    }
    private val preferenceListener = SharedPreferences.OnSharedPreferenceChangeListener { _, key ->
        // Settings status/counters also use this preferences file; they must not trigger observation loops.
        if (key in configurationKeys) worker.post { refresh() }
    }
    private val tick = object : Runnable {
        override fun run() { refresh(); worker.postDelayed(this, 30_000) }
    }
    override fun onCreate() {
        super.onCreate()
        thread = HandlerThread("mote-media-observer").apply { start() }
        worker = Handler(thread.looper)
        worker.post {
            if (destroyed) return@post
            runCatching { settings = Settings(this) }.onFailure { thread.quitSafely() }
        }
        preferences = getSharedPreferences("mote", MODE_PRIVATE)
        preferences.registerOnSharedPreferenceChangeListener(preferenceListener)
        val filter = IntentFilter().apply {
            addAction(Intent.ACTION_SCREEN_OFF); addAction(Intent.ACTION_SCREEN_ON); addAction(Intent.ACTION_USER_PRESENT)
            addAction(Intent.ACTION_BATTERY_CHANGED)
        }
        if (Build.VERSION.SDK_INT >= 33) registerReceiver(screenReceiver, filter, null, worker, Context.RECEIVER_NOT_EXPORTED)
        else { @Suppress("DEPRECATION") registerReceiver(screenReceiver, filter, null, worker) }
        instance = this
        worker.post(tick)
    }
    override fun onListenerConnected() {
        super.onListenerConnected()
        worker.post {
            if (!destroyed && instanceGeneration == instances.get() && ::settings.isInitialized) {
                platformConnected = true; connected = true; systemEntries().refresh(); refresh()
            }
        }
    }
    override fun onListenerDisconnected() {
        if (instance === this) { connected = false; MediaCollection.clear() }
        worker.post {
            if (destroyed || instanceGeneration != instances.get()) return@post
            platformConnected = false; connected = false
            events?.reset(); systemEntries().showEvents(null); systemEntries().refresh()
            detach(); timeline.reset(); publishUnavailable("unavailable")
        }
        super.onListenerDisconnected()
    }
    override fun onNotificationPosted(sbn: android.service.notification.StatusBarNotification) {
        worker.post {
            val collector = events ?: return@post
            if (destroyed || instanceGeneration != instances.get()) return@post
            runCatching { collector.notification(sbn, false) }
                .onFailure { settings.status("error", MoteI18n.text("系统通知无法读取，部分事件可能缺失")) }
        }
    }
    private fun attachEvents() {
        val owner = CapturePlugin.controllers()
        if (events != null && captureOwner === owner) return
        events?.reset()
        events = owner?.openEventCollector(this, worker)
        captureOwner = if (events != null) owner else null
    }
    private fun eligible(): Boolean = runCatching {
        if (destroyed || instanceGeneration != instances.get() || events == null || captureOwner == null ||
            CapturePlugin.controllers() !== captureOwner) return@runCatching false
        val c = settings.read()
        platformConnected && connected && settings.enabled && c.mediaCollectionEnabled && c.metadataEnabled &&
            MediaCollection.permissionAllowed(this) &&
            getSystemService(NotificationManager::class.java).areNotificationsEnabled() &&
            MediaPrivacy.powerAllowed(c, Diagnostics.battery(this)) && !ConnectionGuard.changing() && !QueueStorage.recovering
    }.getOrDefault(false)
    private fun refresh() {
        if (destroyed || instanceGeneration != instances.get() || !::settings.isInitialized) return
        attachEvents()
        val events = events ?: run {
            detach(); timeline.reset(); lastStatus = null
            MediaCollection.clear()
            return
        }
        try {
            val c = settings.read()
            events.refresh()
            if (previousConfig?.sameCaptureConfiguration(c) != true) { timeline.reset(); lastStatus = null; previousConfig = c; detach() }
            if (!settings.enabled || !c.mediaCollectionEnabled || !c.metadataEnabled) {
                detach(); timeline.reset(); lastStatus = null
                MediaCollection.update(c, MediaPrivacy.snapshot("disabled", emptyList()))
                systemEntries().clearMedia(); lastNotified = null; return
            }
            if (ConnectionGuard.changing() || QueueStorage.recovering) { detach(); timeline.reset(); MediaCollection.clear(); return }
            if (!getSystemService(NotificationManager::class.java).areNotificationsEnabled()) {
                settings.enabled = false; detach(); timeline.reset(); MediaCollection.clear(); systemEntries().clearMedia(); return
            }
            if (!MediaPrivacy.powerAllowed(c, Diagnostics.battery(this))) {
                detach(); timeline.reset(); MediaCollection.clear()
                notifyStatus(MoteI18n.text("媒体采集等待充电或电量恢复")); return
            }
            if (!platformConnected) { publishUnavailable(if (MediaCollection.permissionAllowed(this)) "unavailable" else "permission_required"); return }
            if (!listenerAttached) {
                val service = getSystemService(MediaSessionManager::class.java)
                service.addOnActiveSessionsChangedListener(sessionListener, ComponentName(this, MediaCollectionService::class.java), worker)
                manager = service; listenerAttached = true
            }
            bind(manager!!.getActiveSessions(ComponentName(this, MediaCollectionService::class.java)))
            sample()
        } catch (_: SecurityException) { detach(); timeline.reset(); publishUnavailable("permission_required") }
        catch (_: Exception) { detach(); timeline.reset(); publishUnavailable("unavailable") }
    }
    private fun notifyStatus(message: String) {
        if (message != lastNotified) { systemEntries().showMedia(message); lastNotified = message }
        val c = settings.read()
        val screenAlive = c.screenCollectionEnabled && (if (c.effectiveMode() == "projection") ProjectionService.running else CaptureAccessibilityService.connected)
        if (!screenAlive && settings.enabled) {
            val state = if (eligible() && lastStatus == "available") "capturing" else if (!MediaCollection.permissionAllowed(this)) "permission_required" else "paused"
            if (settings.state() != state || settings.message() != message) settings.status(state, message)
        }
    }
    private fun bind(list: List<MediaController>) {
        val selected = list.sortedWith(compareBy<MediaController> { it.packageName }.thenBy { it.sessionToken.hashCode() }).take(16)
        val active = selected.map { it.sessionToken }.toSet()
        controllers.keys.filter { it !in active }.toList().forEach { token -> controllers.remove(token)?.let { it.controller.unregisterCallback(it.callback) } }
        val c = settings.read()
        for (controller in selected) {
            val token = controller.sessionToken
            if (token in controllers || MediaPrivacy.mediaLevel(controller.packageName, c) == ObservationLevel.OFF) continue
            val callback = object : MediaController.Callback() {
                override fun onPlaybackStateChanged(state: PlaybackState?) { requestSample() }
                override fun onMetadataChanged(metadata: MediaMetadata?) { requestSample() }
                override fun onAudioInfoChanged(info: MediaController.PlaybackInfo) { requestSample() }
                override fun onSessionDestroyed() { worker.post { refresh() } }
            }
            controller.registerCallback(callback, worker)
            controllers[token] = Bound(controller, UUID.randomUUID().toString(), callback)
        }
    }
    private val changed = Runnable {
        if (eligible()) runCatching { sample() }.onFailure { timeline.reset(); publishUnavailable("unavailable") }
        else { timeline.reset(); MediaCollection.clear(); refresh() }
    }
    private fun requestSample() { worker.removeCallbacks(changed); worker.postDelayed(changed, 250) }
    private fun sample() {
        if (!eligible()) { timeline.reset(); MediaCollection.clear(); return }
        ConnectionGuard.sync {
            if (!eligible()) { timeline.reset(); return@sync }
            val c = settings.read()
            val epoch = MediaCollection.epoch.get()
            if (timelineEpoch != epoch) { timeline.reset(); lastStatus = null; timelineEpoch = epoch }
            ConnectionGuard.processing.incrementAndGet()
            try {
                val elapsed = SystemClock.elapsedRealtime(); val awake = SystemClock.uptimeMillis(); val wall = System.currentTimeMillis()
                val visible = runCatching { ForegroundApps.snapshot(this) }.getOrDefault(WindowSnapshot(emptySet(), null, false))
                val locked = !CapturePipeline.unlocked(this)
                val sessions = controllers.values.mapNotNull { bound -> readSession(bound, c, visible, locked) }
                MediaCollection.update(c, MediaPrivacy.snapshot("available", sessions), epoch)
                if (lastStatus != "available") timeline.reset()
                lastStatus = "available"
                val stateKey = "${getSystemService(android.app.KeyguardManager::class.java).isKeyguardLocked}:${getSystemService(android.os.PowerManager::class.java).isInteractive}"
                val samples = timeline.observe(elapsed, awake, wall, sessions, stateKey)
                for (sample in samples) enqueue(c, "available", sample.sessions, sample.durationMs, wall, epoch)
                notifyStatus(MoteI18n.text("媒体采集已启用 · {0} 个会话正在播放 · 可随时停止", sessions.count { it.optString("playbackState") == "playing" }))
                UploadWorker.heartbeat(this, c)
            } catch (error: Exception) {
                timeline.reset()
                Operations.record(this, OperationKind.MEDIA_FAILED, OperationReason.STORAGE)
                notifyStatus(MoteI18n.text("媒体记录暂未保存，下一周期重试"))
            } finally { ConnectionGuard.processing.decrementAndGet() }
        } ?: run { timeline.reset(); MediaCollection.clear() }
    }
    private fun readSession(bound: Bound, c: CollectorConfig, visible: WindowSnapshot, locked: Boolean): JSONObject? {
        val controller = bound.controller; val app = controller.packageName
        val level = MediaPrivacy.mediaLevel(app, c)
        if (level == ObservationLevel.OFF) return null
        val playback = controller.playbackState
        val result = JSONObject().put("sessionId", bound.id).put("appId", app.take(300)).put("appName", CollectorMetadata.appName(this, app))
            .put("playbackState", when (playback?.state) {
                PlaybackState.STATE_PLAYING -> "playing"; PlaybackState.STATE_PAUSED -> "paused"; PlaybackState.STATE_STOPPED -> "stopped"
                PlaybackState.STATE_BUFFERING -> "buffering"; PlaybackState.STATE_CONNECTING -> "connecting"
                PlaybackState.STATE_FAST_FORWARDING, PlaybackState.STATE_REWINDING -> "seeking"
                PlaybackState.STATE_SKIPPING_TO_NEXT, PlaybackState.STATE_SKIPPING_TO_PREVIOUS, PlaybackState.STATE_SKIPPING_TO_QUEUE_ITEM -> "skipping"
                PlaybackState.STATE_ERROR -> "error"; PlaybackState.STATE_NONE -> "none"; else -> "unknown"
            }).put("appVisibility", when {
                locked -> "background"; visible.foreground == app -> "foreground"
                visible.foreground != null || visible.trustworthy -> "background"; else -> "unknown"
            }).put("playbackType", when (controller.playbackInfo?.playbackType) {
                MediaController.PlaybackInfo.PLAYBACK_TYPE_LOCAL -> "local"; MediaController.PlaybackInfo.PLAYBACK_TYPE_REMOTE -> "remote"; else -> "unknown"
            })
        playback?.let {
            if (it.position in 0..9_007_199_254_740_991L) result.put("positionMs", it.position)
            if (it.playbackSpeed.isFinite() && it.playbackSpeed in -16f..16f) result.put("playbackSpeed", it.playbackSpeed.toDouble())
        }
        // In activity-only mode do not even request the player's textual metadata.
        if (level == ObservationLevel.CONTENT) controller.metadata?.let { metadata ->
            mapOf("title" to MediaMetadata.METADATA_KEY_TITLE, "artist" to MediaMetadata.METADATA_KEY_ARTIST,
                "album" to MediaMetadata.METADATA_KEY_ALBUM, "displaySubtitle" to MediaMetadata.METADATA_KEY_DISPLAY_SUBTITLE,
                "mediaId" to MediaMetadata.METADATA_KEY_MEDIA_ID).forEach { (key, field) ->
                metadata.getText(field)?.toString()?.takeIf(String::isNotBlank)?.let { result.put(key, it.take(1000)) }
            }
            if (metadata.containsKey(MediaMetadata.METADATA_KEY_DURATION)) metadata.getLong(MediaMetadata.METADATA_KEY_DURATION)
                .takeIf { it in 0..9_007_199_254_740_991L }?.let { result.put("durationMs", it) }
        }
        return result
    }
    private fun enqueue(c: CollectorConfig, status: String, sessions: List<JSONObject>, duration: Long, wall: Long, epoch: Long = MediaCollection.epoch.get()) {
        if (captureOwner == null || CapturePlugin.controllers() !== captureOwner || epoch != MediaCollection.epoch.get() || !settings.enabled || !settings.read().sameCaptureConfiguration(c) || ConnectionGuard.changing() ||
            status == "available" && !MediaCollection.permissionAllowed(this)) { timeline.reset(); MediaCollection.clear(); return }
        val one = sessions.singleOrNull()
        val activityOnly = sessions.isNotEmpty() && sessions.all { MediaPrivacy.mediaLevel(it.getString("appId"), c) == ObservationLevel.ACTIVITY }
        val event = JSONObject().put("id", UUID.randomUUID().toString()).put("deviceId", settings.deviceId)
            .put("deviceName", c.deviceName).put("platform", "android").put("capturedAt", Instant.ofEpochMilli(wall).toString())
            .put("durationMs", duration).put("source", "media")
            .put("privacy", JSONObject().put("excluded", false).put("redacted", false).put("mode", "none").put("collection", if (activityOnly) "activity" else "content"))
            .put("metadata", CollectorMetadata.snapshot(this, "media_session", 30_000, activityOnly)
                .put("media", MediaPrivacy.snapshot(status, sessions, Instant.ofEpochMilli(wall).toString())))
        one?.let { event.put("appId", it.getString("appId")).put("appName", it.getString("appName")) }
        queue().enqueue(event, null)
        UploadWorker.schedule(this, c)
    }
    private fun publishUnavailable(status: String) {
        runCatching {
            if (captureOwner == null || CapturePlugin.controllers() !== captureOwner) { MediaCollection.clear(); return }
            val c = settings.read()
            if (!settings.enabled || !c.mediaCollectionEnabled || !c.metadataEnabled) { MediaCollection.clear(); return }
            MediaCollection.update(c, MediaPrivacy.snapshot(status, emptyList()))
            if (lastStatus != status && !ConnectionGuard.changing() && !QueueStorage.recovering && MediaPrivacy.powerAllowed(c, Diagnostics.battery(this))) {
                ConnectionGuard.sync {
                    enqueue(c, status, emptyList(), 0, System.currentTimeMillis())
                    lastStatus = status
                }
            }
            notifyStatus(if (status == "permission_required") MoteI18n.text("媒体采集等待系统通知使用权授权") else MoteI18n.text("媒体服务暂不可用，等待系统恢复"))
        }
    }
    private fun detach() {
        worker.removeCallbacks(changed)
        if (listenerAttached) runCatching { manager?.removeOnActiveSessionsChangedListener(sessionListener) }
        listenerAttached = false; manager = null
        controllers.values.forEach { runCatching { it.controller.unregisterCallback(it.callback) } }; controllers.clear()
    }
    override fun onDestroy() {
        destroyed = true
        if (instance === this) { instance = null; connected = false }
        preferences.unregisterOnSharedPreferenceChangeListener(preferenceListener)
        unregisterReceiver(screenReceiver)
        worker.removeCallbacksAndMessages(null)
        worker.post {
            platformConnected = false; detach(); timeline.reset()
            events?.reset(); events = null; captureOwner = null
            if (instanceGeneration == instances.get()) {
                publishUnavailable("unavailable"); MediaCollection.clear(); systemEntries().clearMedia(); systemEntries().showEvents(null); systemEntries().refresh()
            }
            thread.quitSafely()
        }
        super.onDestroy()
    }
    companion object {
        private val instances = java.util.concurrent.atomic.AtomicLong()
        @Volatile var instance: MediaCollectionService? = null; private set
        @Volatile var connected = false; private set
        private val configurationKeys = setOf(
            "enabled", "notificationCollectionEnabled", "deviceEventCollectionEnabled",
            "screenCollectionEnabled", "mediaCollectionEnabled", "metadataEnabled",
            "appCollectionRules", "excluded", "chargingOnly", "batteryPauseBelowPct",
            "server", "token", "syncMode", "networkPolicy", "policyMigrationVersion",
            "notificationScopeMode", "notificationPackages", "notificationContentLevel",
            "mediaScopeMode", "mediaPackages", "mediaContentLevel"
        )
        fun suspendObservation() { MediaCollection.epoch.incrementAndGet(); MediaCollection.clear(); instance?.let { it.worker.post { it.detach(); it.timeline.reset(); it.events?.reset() } } }
        fun refresh() { instance?.let { it.worker.post { it.refresh() } } }
    }
}

/** Immutable, short-lived process snapshot, revalidated against the complete current privacy configuration. */
object MediaCollection {
    internal val epoch = java.util.concurrent.atomic.AtomicLong(0)
    private data class Cached(val config: CollectorConfig, val elapsed: Long, val json: String, val epoch: Long)
    @Volatile private var cached: Cached? = null
    internal fun update(config: CollectorConfig, media: JSONObject, epoch: Long = this.epoch.get()) { cached = Cached(config, SystemClock.elapsedRealtime(), media.toString(), epoch) }
    internal fun clear() { cached = null }
    fun permissionAllowed(context: Context) = runCatching {
        context.getSystemService(NotificationManager::class.java).isNotificationListenerAccessGranted(ComponentName(context, MediaCollectionService::class.java))
    }.getOrDefault(false)
    fun snapshot(context: Context, activityOnly: Boolean = false): JSONObject {
        val settings = Settings(context); val c = settings.read()
        if (!settings.enabled || !c.metadataEnabled || !c.mediaCollectionEnabled) return MediaPrivacy.snapshot("disabled", emptyList())
        if (!permissionAllowed(context)) return MediaPrivacy.snapshot("permission_required", emptyList())
        val current = cached
        if (!MediaCollectionService.connected || ConnectionGuard.changing() || !MediaPrivacy.powerAllowed(c, Diagnostics.battery(context)) || current == null ||
            current.epoch != epoch.get() || !current.config.sameCaptureConfiguration(c) || SystemClock.elapsedRealtime() - current.elapsed !in 0..60_000) return MediaPrivacy.snapshot("unavailable", emptyList())
        val value = JSONObject(current.json); val sessions = value.getJSONArray("sessions")
        return MediaPrivacy.snapshot(value.getString("status"), (0 until sessions.length()).mapNotNull { MediaPrivacy.session(sessions.getJSONObject(it), c, activityOnly) }, value.getString("observedAt"))
    }
    fun statusLabel(context: Context): String = when (snapshot(context).optString("status")) {
        "available" -> MoteI18n.text("媒体已连接（前台、后台与锁屏）"); "disabled" -> MoteI18n.text("媒体未启用")
        "permission_required" -> MoteI18n.text("媒体等待通知使用权授权"); else -> MoteI18n.text("媒体暂不可用或正在等待电量条件")
    }
}
