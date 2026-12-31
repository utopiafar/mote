package dev.mote.collector

import android.content.Context
import org.json.JSONObject
import java.util.concurrent.TimeUnit

object HttpJson {
    fun cancelActive() = SyncHttpClient.cancelActive()
    internal fun cancelSending() = SyncHttpClient.cancelSending()
    @Volatile var onRequest: (() -> Unit)? = null
    @Volatile var onUnauthorized: ((String, String) -> Unit)? = null
    @Volatile var onComplete: ((Long) -> Unit)? = null
    internal fun rejectUnauthorized(status: Int, url: String, token: String?, error: String?) {
        if (!token.isNullOrBlank() && credentialRejected(status, error.orEmpty()))
            runCatching { onUnauthorized?.invoke(url, token) }
    }
    fun post(url: String, body: JSONObject, token: String? = null): Pair<Int, JSONObject?> = request("POST", url, body, token)
    fun postBytes(url: String, body: ByteArray, token: String? = null, contentType: String): Pair<Int, JSONObject?> =
        requestBytes("POST", url, body, token, contentType)
    fun get(url: String, token: String? = null, headers: Map<String, String> = emptyMap()): Pair<Int, JSONObject?> = request("GET", url, null, token, headers = headers)
    fun request(method: String, url: String, body: JSONObject?, token: String? = null, maxResponseBytes: Int = 256 * 1024, headers: Map<String, String> = emptyMap()): Pair<Int, JSONObject?> =
        requestBytes(method, url, body?.toString()?.toByteArray(Charsets.UTF_8), token, "application/json", maxResponseBytes, headers)
    fun requestBytes(method: String, url: String, body: ByteArray?, token: String? = null, contentType: String = "application/json", maxResponseBytes: Int = 256 * 1024, headers: Map<String, String> = emptyMap(), sendingContext: Context? = null, media: Boolean = false, oneShot: Boolean = false): Pair<Int, JSONObject?> {
        val started = System.nanoTime()
        runCatching { onRequest?.invoke() }
        TransferRequestGuard.check()
        val meter = url.substringAfter("/api/", "").substringBefore('/') in setOf("captures", "capture-browser", "file-sync", "sources")
        val requestHeaders = buildMap {
            put("Accept-Language", MoteI18n.language())
            putAll(headers)
            if (IngressV2Protocol.uploadWrite(method, url)) put(IngressV2Protocol.HEADER, IngressV2Protocol.VERSION)
            token?.let { put("Authorization", "Bearer $it") }
        }
        try {
            val call = SyncHttpClient.newCall(method, url, requestHeaders, body, contentType, meterUpload = meter,
                collectorSending = sendingContext != null, maxResponseBytes = maxResponseBytes, oneShot = oneShot)
            val settings = sendingContext?.let(::Settings)
            val policy = settings?.read()
            return TransferRequestGuard.within({
                if (sendingContext != null && settings != null && policy != null) {
                    if (!settings.sameTransferPolicy(policy)) throw java.io.InterruptedIOException("Send policy changed")
                    SyncSchedule.requireConditions(sendingContext, policy, media)
                }
                if (ConnectionGuard.reconfiguring() && !ConnectionGuard.ownsConfiguration()) throw java.io.InterruptedIOException("Configuration changed")
            }) {
                call.execute().use { response ->
                    val bytes = response.body?.let { SyncHttpClient.readAllBounded(it.byteStream(), maxResponseBytes) }
                    val value = bytes?.let { runCatching { JSONObject(String(it, Charsets.UTF_8)) }.getOrNull() }
                    TransferRequestGuard.check()
                    response.code to value
                }
            }
        } finally { runCatching { onComplete?.invoke(TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - started)) } }
    }
}
