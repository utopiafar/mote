package dev.mote.collector

import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.SharedPreferences
import android.os.BatteryManager
import org.json.JSONArray
import org.json.JSONObject
import java.io.File

/** Numeric allowlist only. No screen text, notes, prompts, decisions, tokens or identifiers. */
class Diagnostics(private val context: Context) {
    private val prefs = context.getSharedPreferences("numeric_diagnostics", Context.MODE_PRIVATE)
    private val settings = context.getSharedPreferences("mote", Context.MODE_PRIVATE)
    private val enabled get() = settings.getBoolean("diagnosticsEnabled", RuntimeProfile.current.detailedDiagnostics)
    private val file = File(context.noBackupFilesDir, "diagnostics.json")
    fun add(name: String, value: Long = 1) = synchronized(lock) {
        if (!enabled) return@synchronized
        require(name in counters && value >= 0)
        if (!prefs.contains("startedAtMs")) prefs.edit().putLong("startedAtMs", System.currentTimeMillis()).apply()
        prefs.edit().putLong(name, prefs.getLong(name, 0) + value).apply()
    }
    fun timing(name: String, milliseconds: Long) = synchronized(lock) {
        if (!enabled) return@synchronized
        prefs.edit().recordTiming(name, milliseconds).apply()
    }
    private fun SharedPreferences.Editor.recordTiming(name: String, milliseconds: Long): SharedPreferences.Editor {
        require(name in timings && milliseconds >= 0)
        val count = prefs.getLong(name + "Count", 0) + 1
        return putLong(name, milliseconds).putLong(name + "Count", count)
            .putLong(name + "Total", prefs.getLong(name + "Total", 0) + milliseconds)
            .putLong(name + "Max", maxOf(prefs.getLong(name + "Max", 0), milliseconds))
    }
    /** One sample per logical WAL call, including compressed writes and any LAN fallback. */
    internal fun syncRequest(first: Boolean, bytes: Long, elapsedMs: Long) = synchronized(lock) {
        if (!enabled) return@synchronized
        val edit = prefs.edit()
        if (!prefs.contains("startedAtMs")) edit.putLong("startedAtMs", System.currentTimeMillis())
        if (first) edit.putLong("uploadSessions", prefs.getLong("uploadSessions", 0) + 1)
        edit.putLong("httpRequests", prefs.getLong("httpRequests", 0) + 1)
            .putLong("uploadBytes", prefs.getLong("uploadBytes", 0) + bytes)
            .recordTiming("httpMs", elapsedMs).apply()
    }
    fun sample(config: CollectorConfig, force: Boolean = false) = synchronized(lock) {
        if (!config.diagnosticsEnabled) return@synchronized
        val now = System.currentTimeMillis()
        if (!force && now - prefs.getLong("lastSample", 0) < config.diagnosticsIntervalSeconds * 1000L) return@synchronized
        val battery = battery(context)
        val item = JSONObject().put("atMs", now).put("processCpuMs", android.os.Process.getElapsedCpuTime()).put("batteryPct", battery.first).put("charging", battery.second)
            .put("queueBytes", context.queue().diskBytes()).put("queueDepth", context.queue().depth())
            .put("modelBytes", bytes(File(context.noBackupFilesDir, "models"))).put("diagnosticsBytes", file.length())
        val counter = context.getSystemService(BatteryManager::class.java).getIntProperty(BatteryManager.BATTERY_PROPERTY_CHARGE_COUNTER)
        if (counter != Int.MIN_VALUE && counter >= 0) item.put("chargeCounterUAh", counter)
        if (prefs.contains("previousBattery")) item.put("deviceBatteryDeltaPct", battery.first - prefs.getInt("previousBattery", battery.first))
        (counters + timings.flatMap { listOf(it, it + "Count", it + "Total", it + "Max") }).forEach { item.put(it, prefs.getLong(it, 0)) }
        val old = read(); val next = JSONArray()
        for (index in maxOf(0, old.length() - 1439) until old.length()) next.put(old.getJSONObject(index))
        next.put(item)
        val temporary = File(context.noBackupFilesDir, "diagnostics.tmp")
        temporary.outputStream().use { out -> out.write(next.toString().toByteArray()); out.fd.sync() }
        check(temporary.renameTo(file))
        prefs.edit().putLong("lastSample", now).putInt("previousBattery", battery.first).commit()
    }
    fun export(): String = synchronized(lock) { JSONObject().put("version", 1).put("platform", "android")
        .put("startedAtMs", prefs.getLong("startedAtMs", 0)).put("exportedAtMs", System.currentTimeMillis())
        .put("totals", JSONObject().apply { (counters + timings.flatMap { listOf(it, it + "Count", it + "Total", it + "Max") }).forEach { put(it, prefs.getLong(it, 0)) } })
        .put("batteryAttribution", "device-wide, not attributable to Mote").put("samples", read()).toString(2) }
    private fun read(): JSONArray = if (file.exists()) JSONArray(file.readText()) else JSONArray()
    companion object {
        private val lock = Any()
        private val counters = setOf("capturedCount", "blockedCount", "failedCount", "uploadBytes", "captureRequests", "receivedFrames", "earlySkippedFrames", "modelCalls", "ocrCalls", "httpRequests", "uploadSessions", "heartbeatRequests", "notificationPublishes", "notificationCancels", "attentionPublishes")
        private val timings = setOf("inferenceMs", "ocrMs", "pipelineMs", "httpMs", "encodeMs", "queueMs")
        private fun bytes(file: File): Long = if (file.isDirectory) file.listFiles()?.sumOf { bytes(it) } ?: 0 else file.length()
        fun battery(context: Context): Pair<Int, Boolean> {
            val intent = context.registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
            val level = intent?.getIntExtra(BatteryManager.EXTRA_LEVEL, -1) ?: -1
            val scale = intent?.getIntExtra(BatteryManager.EXTRA_SCALE, 100) ?: 100
            val status = intent?.getIntExtra(BatteryManager.EXTRA_STATUS, -1)
            return (if (level >= 0 && scale > 0) level * 100 / scale else -1) to
                (status == BatteryManager.BATTERY_STATUS_CHARGING || status == BatteryManager.BATTERY_STATUS_FULL)
        }
    }
}
