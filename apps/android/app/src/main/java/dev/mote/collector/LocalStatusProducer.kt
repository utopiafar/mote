package dev.mote.collector

import android.app.Activity
import android.content.Context
import android.content.SharedPreferences
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.*

/** The single producer of local queue/source status snapshots. The sync
 * plugin owns this instance; Activities only observe it and ask for a
 * refresh. Closing it unregisters the preference listener and cancels the
 * application coroutine. */
class LocalStatusProducer internal constructor(context: Context) {
    private val app = context.applicationContext
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val mutable = MutableStateFlow(LocalStateSnapshot())
    val state: StateFlow<LocalStateSnapshot> = mutable.asStateFlow()
    private val preferences = app.getSharedPreferences("mote", Context.MODE_PRIVATE)
    private val preferenceListener = SharedPreferences.OnSharedPreferenceChangeListener { _, _ -> LocalStateChanges.changed() }
    private var started = false
    private var closed = false

    /** Only the owning plugin starts the producer, once per process. */
    internal fun start() {
        synchronized(this) {
            check(!closed) { "Local status producer is closed" }
            if (started) return
            started = true
            preferences.registerOnSharedPreferenceChangeListener(preferenceListener)
        }
        scope.launch {
            val metrics = SyncQueueStore.get(app).metrics
            combine(LocalStateChanges.revisions, metrics.state) { revision, counts -> revision to counts }
                .collect { (revision, counts) ->
                val previous = mutable.value
                val next = try {
                    val settings = Settings(app)
                    LocalStateSnapshot(revision, counts.active, counts.shelf, counts.sourcePending,
                        settings.state(), settings.message(), settings.uploadStatus(), checkedAt = System.currentTimeMillis(),
                        sourceIssues = previous.sourceIssues, sourceError = previous.sourceError, folders = previous.folders).let { state ->
                        if (previous.active != null && previous.revision.sources == revision.sources) state
                        else runCatching {
                            val sources = app.localSources().sources()
                            state.copy(folders = sources.count { it.tree && it.enabled },
                                sourceIssues = SyncHealth.sourceAttentionCount(app), sourceError = false)
                        }.getOrElse { state.copy(sourceError = true) }
                    }
                } catch (error: Exception) {
                    previous.copy(revision = LocalStateChanges.revisions.value, error = error.message ?: MoteI18n.text("本机状态暂不可读取"))
                }
                mutable.value = next
                // Notifications are a consumer even when no Activity is visible.
                withContext(Dispatchers.Main) { runCatching { app.systemEntries().showLocalState(next) } }
            }
        }
    }

    fun refresh() = LocalStateChanges.changed(immediate = true)

    /** Idempotent; a stopped transport scope must not leave a second producer. */
    fun close() {
        synchronized(this) {
            if (closed) return
            closed = true
            if (started) runCatching { preferences.unregisterOnSharedPreferenceChangeListener(preferenceListener) }
            scope.cancel()
        }
    }

    companion object {
        /** Resolve the producer installed by the sync plugin. */
        fun get(context: Context): LocalStatusProducer = dev.mote.collector.plugins.SyncPlugin.get(context).localStatus
    }
}

/** Platform Activities explicitly pair this subscription with onResume/onPause. */
fun Activity.observeLocalState(onState: (LocalStateSnapshot) -> Unit): Job {
    val producer = LocalStatusProducer.get(this)
    producer.refresh() // Calibrate against storage after backgrounding or a missed process event.
    return CoroutineScope(Dispatchers.Main.immediate).launch {
        producer.state.collect { if (!isDestroyed && !isFinishing) onState(it) }
    }
}
