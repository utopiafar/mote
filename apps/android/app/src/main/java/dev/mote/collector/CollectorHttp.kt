package dev.mote.collector

import android.content.Context
import org.json.JSONObject

/** Sending traffic is cancellable independently from central reading, questions and pairing. */
internal class CollectorHttp(private val context: Context, private val requireCurrent: () -> Unit = {}) {
    fun post(url: String, body: JSONObject, token: String? = null, media: Boolean = false) = request("POST", url, body, token, media)
    fun postBytes(url: String, body: ByteArray, token: String? = null, contentType: String, media: Boolean = false) =
        TransferRequestGuard.within(requireCurrent) { HttpJson.requestBytes("POST", url, body, token, contentType, sendingContext = context, media = media) }
    fun get(url: String, token: String? = null) = request("GET", url, null, token)
    fun request(method: String, url: String, body: JSONObject?, token: String? = null, media: Boolean = false) =
        TransferRequestGuard.within(requireCurrent) { HttpJson.requestBytes(method, url, body?.toString()?.toByteArray(Charsets.UTF_8), token, sendingContext = context, media = media) }
}
