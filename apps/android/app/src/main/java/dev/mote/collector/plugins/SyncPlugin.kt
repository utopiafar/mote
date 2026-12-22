package dev.mote.collector.plugins

import android.content.Context
import androidx.work.BackoffPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.workDataOf
import dev.mote.collector.*
import java.util.concurrent.TimeUnit

internal fun NativePluginRegistry.registerSync(buildId: String) {
    register(NativePluginProvider("mote.durable-upload", "1", buildId = buildId))
}

internal class SyncPlugin private constructor(
    context: Context,
    private val scope: PluginOwnerSession,
) {
    private val app = context.applicationContext
    val localStatus = LocalStatusProducer(app)
    private val closed = java.util.concurrent.atomic.AtomicBoolean(false)

    init {
        scope.registerService(PluginServiceRegistration("durable-queue", "mote.durable-upload.queue"))
        scope.registerService(PluginServiceRegistration("local-status", "mote.durable-upload.local-status"))
        scope.registerJob(PluginJob("durable-transport", durable = true, drain = { close() }))
        scope.defer { close() }
    }

    internal fun startOwned() { localStatus.start() }

    fun startRecovery(replay: Boolean) {
        check(!closed.get()) { "Sync plugin is closed" }
        val config = Settings(app).read(); config.validateConnection()
        val request = OneTimeWorkRequestBuilder<SyncRecoveryWorker>().setConstraints(SyncSchedule.constraints(config, explicit = true))
            .setInputData(workDataOf("replay" to replay, "syncStamp" to SyncSchedule.stamp(config)))
            .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30, TimeUnit.SECONDS).build()
        WorkManager.getInstance(app).enqueueUniqueWork("mote-sync-recovery", ExistingWorkPolicy.KEEP, request)
        app.getSharedPreferences("sync-recovery", Context.MODE_PRIVATE).edit()
            .putString("message", MoteI18n.text("操作已请求。重复点击合并，等待网络或当前操作完成")).apply()
    }

    fun close() {
        if (!closed.compareAndSet(false, true)) return
        localStatus.close()
        synchronized(Companion) { if (instance === this) instance = null }
    }

    companion object {
        @Volatile private var instance: SyncPlugin? = null

        /** Start the one application-scoped transport owner. Repeating startup
         * returns the same owner instead of creating a second queue/status producer. */
        fun start(context: Context, host: NativeAppRuntime): SyncPlugin = synchronized(this) {
            instance?.let { return it }
            LocalDataFormat.requireCurrent(context)
            val identity = PluginInstanceIdentity("mote.durable-upload", "builtin:mote.durable-upload", "mote.durable-upload")
            val descriptor = PluginInstanceDescriptor(
                identity,
                setOf("transport", "local-status"),
                requires = listOf(NativeRequirement("mote.durable-upload", "1")),
            )
            val scope = when (val admitted = host.createScope(descriptor)) {
                is PluginResult.Ok -> admitted.value
                is PluginResult.Failed -> error("${admitted.code}: ${admitted.message}")
            }
            val plugin = try {
                when (val result = host.startPlugin(scope) { SyncPlugin(context, scope) }) {
                    is PluginResult.Ok -> result.value
                    is PluginResult.Failed -> error("${result.code}: ${result.message}")
                }
            } catch (error: Throwable) {
                host.stopScope(identity.instanceId)
                throw error
            }
            instance = plugin
            try { plugin.startOwned() }
            catch (error: Throwable) {
                plugin.close()
                host.stopScope(identity.instanceId)
                throw error
            }
            plugin
        }

        fun get(context: Context): SyncPlugin = instance
            ?: error("Sync plugin is not started")
    }
}
