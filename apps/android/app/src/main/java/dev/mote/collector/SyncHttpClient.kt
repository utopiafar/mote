package dev.mote.collector

import okhttp3.Call
import okhttp3.ConnectionPool
import okhttp3.Dns
import okhttp3.EventListener
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.Interceptor
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.Response
import okio.BufferedSink
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.net.InetAddress
import java.net.Proxy
import java.net.ProxySelector
import java.net.ProtocolException
import java.net.Socket
import java.net.SocketAddress
import java.net.URI
import java.net.UnknownHostException
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit

/** One pool for collector, Central and discovery. A call stays cancellable until its body closes. */
object SyncHttpClient {
    private data class Options(val sending: Boolean, val maxResponseBytes: Int?)
    private val active = ConcurrentHashMap.newKeySet<Call>()
    private val owner = ThreadLocal<CallScope>()

    /** Tag only calls created by this blocking worker, including source registration. */
    internal class CallScope {
        @Volatile var stopped = false
            private set

        fun <T> within(action: () -> T): T {
            val previous = owner.get()
            owner.set(this)
            try { return action() } finally {
                if (previous == null) owner.remove() else owner.set(previous)
            }
        }

        fun cancel() {
            stopped = true
            active.forEach { if (it.request().tag(CallScope::class.java) === this) it.cancel() }
        }
    }

    private val lanSockets = ConcurrentHashMap<Call, Socket>()
    private val listener = object : EventListener() {
        override fun connectionReleased(call: Call, connection: okhttp3.Connection) { lanSockets.remove(call) }
        override fun callStart(call: Call) {
            active.add(call)
            // Cover a stop between newCall and execute, before the call entered active.
            if (call.request().tag(CallScope::class.java)?.stopped == true) call.cancel()
        }
        override fun callEnd(call: Call) { active.remove(call) }
        override fun callFailed(call: Call, ioe: IOException) { active.remove(call) }
    }

    @Volatile var client: OkHttpClient = OkHttpClient.Builder()
        .connectionPool(ConnectionPool(8, 5, TimeUnit.MINUTES))
        .connectTimeout(10, TimeUnit.SECONDS)
        .writeTimeout(20, TimeUnit.SECONDS)
        .readTimeout(30, TimeUnit.SECONDS)
        .callTimeout(60, TimeUnit.SECONDS)
        .retryOnConnectionFailure(true)
        .followRedirects(false)
        .eventListener(listener)
        .dns(LanDns)
        .proxySelector(LanProxySelector(ProxySelector.getDefault()))
        .addInterceptor { chain ->
            val response = chain.proceed(chain.request())
            val bearer = chain.request().header("Authorization")
            if (response.code in setOf(401, 403) && bearer?.startsWith("Bearer ") == true) {
                val body = response.failureBody()
                if (response.code != 403 || chain.request().method != "HEAD") HttpJson.rejectUnauthorized(response.code, chain.request().url.toString(), bearer.removePrefix("Bearer "), centralResponseFailureCode(body))
            }
            response
        }
        .addInterceptor(::route)
        .addNetworkInterceptor { chain ->
            // Recheck after connection acquisition, including OkHttp's internal retries.
            chain.request().tag(EndpointRouter.LanRoute::class.java)?.let { route ->
                lanSockets[chain.call()] = checkNotNull(chain.connection()).socket()
                if (EndpointRouter.instance?.isCurrent(route) != true) throw ProtocolException("Wi-Fi network changed")
            }
            chain.proceed(chain.request())
        }
        .build()
        @androidx.annotation.VisibleForTesting internal set

    // A change of network must interrupt a stalled LAN read without cancelling
    // its logical call. The routing interceptor can still try the configured URL.
    internal fun closeLanConnections() {
        lanSockets.values.forEach { socket -> runCatching { socket.close() } }
    }

    internal fun cancelNotificationReads() = active.forEach {
        if (it.request().url.encodedPath == "/api/assistant-notifications") it.cancel()
    }
    fun cancelActive() = active.forEach { it.cancel() }
    fun cancelSending() = active.forEach { if (it.request().tag(Options::class.java)?.sending == true) it.cancel() }

    fun newCall(
        method: String,
        url: String,
        headers: Map<String, String> = emptyMap(),
        body: ByteArray? = null,
        contentType: String? = null,
        meterUpload: Boolean = false,
        connectTimeoutMs: Long? = null,
        readTimeoutMs: Long? = null,
        callTimeoutMs: Long? = null,
        collectorSending: Boolean = false,
        maxResponseBytes: Int? = null,
        bodyFile: File? = null,
        oneShot: Boolean = false,
        onUpload: ((Long) -> Unit)? = null,
    ): Call {
        require(bodyFile == null || body == null)
        val meter: ((Long) -> Unit)? = if (meterUpload) { count ->
            UploadMeter.add(count)
            onUpload?.invoke(count)
        } else null
        val requestBody = when {
            bodyFile != null -> MeteredFileBody(bodyFile, contentType, meter)
            body != null || method in setOf("POST", "PUT", "PATCH") ->
                MeteredRequestBody(body ?: ByteArray(0), contentType, meter, oneShot)
            else -> null
        }
        val request = Request.Builder().url(url)
            .method(method, requestBody)
            .tag(Options::class.java, Options(collectorSending, maxResponseBytes))
            .tag(CallScope::class.java, owner.get())
            .apply { headers.forEach { (name, value) -> header(name, value) } }
            .build()
        val executor = if (!oneShot && connectTimeoutMs == null && readTimeoutMs == null && callTimeoutMs == null) client
        else client.newBuilder().apply {
            if (oneShot) retryOnConnectionFailure(false)
            connectTimeoutMs?.let { connectTimeout(it, TimeUnit.MILLISECONDS) }
            readTimeoutMs?.let { readTimeout(it, TimeUnit.MILLISECONDS) }
            callTimeoutMs?.let { callTimeout(it, TimeUnit.MILLISECONDS) }
        }.build()
        return executor.newCall(request)
    }

    // Only replay reads and idempotent sync writes. Pairing, login and interactive
    // actions stay on the configured origin even when they share the pool.
    private fun route(chain: Interceptor.Chain): Response {
        val request = chain.request()
        val path = request.url.encodedPath
        TransferRequestGuard.check()
        if (request.body?.isOneShot() == true) return chain.proceed(request)
        val router = EndpointRouter.instance ?: return chain.proceed(request)
        val eligible = path.startsWith("/api/") && path != "/api/sync/endpoints" && path != "/api/health" &&
            !path.startsWith("/api/login/") && !path.startsWith("/api/connections/") &&
            (request.method in setOf("GET", "HEAD") || request.method == "PUT" && path.startsWith("/api/sync/blobs/") ||
                request.method == "POST" && path in setOf("/api/devices/heartbeat", "/api/sync/batch") ||
                IngressV2Protocol.uploadWrite(request.method, request.url.toString()))
        if (!eligible) return chain.proceed(request)
        val url = request.url.toString()
        val route = router.lanRoute(url)
        TransferRequestGuard.check()
        if (route == null) return chain.proceed(request)

        val lan = lanRequest(request, route.url.toHttpUrl()).newBuilder()
            .tag(EndpointRouter.LanRoute::class.java, route).build()
        try {
            val timeout = chain.connectTimeoutMillis().takeIf { it in 1..EndpointRouter.PROBE_MS } ?: EndpointRouter.PROBE_MS
            val response = chain.withConnectTimeout(timeout, TimeUnit.MILLISECONDS).proceed(lan)
            if (!response.isRedirect && response.code !in 500..599 && response.code !in setOf(401, 403, 408)) {
                // For bounded reads, catch a truncated LAN reply before exposing any
                // bytes. Never replay a download or SSE stream after delivery starts.
                try {
                    request.tag(Options::class.java)?.maxResponseBytes?.let {
                        response.body?.source()?.request(it.toLong() + 1)
                    }
                    return response
                } catch (error: Throwable) {
                    response.close()
                    throw error
                }
            }
            response.close()
        } catch (error: IOException) {
            if (chain.call().isCanceled()) throw error
        }
        if (router.isCurrent(route)) router.reportLanFailure(route.url)
        TransferRequestGuard.check()
        return chain.proceed(request)
    }

    internal fun probeCall(url: String): Call {
        val request = Request.Builder().url(url).build()
        val timeout = EndpointRouter.PROBE_MS.toLong()
        return client.newBuilder().connectTimeout(timeout, TimeUnit.MILLISECONDS)
            .readTimeout(timeout, TimeUnit.MILLISECONDS).callTimeout(timeout, TimeUnit.MILLISECONDS)
            .build().newCall(lanRequest(request, request.url))
    }

    // Android's cleartext allowlist matches domains, not subnets. Encode each
    // vetted address under a reserved suffix, keep the actual HTTP Host, and
    // resolve locally without a DNS query or a proxy, even on a managed Wi-Fi.
    private fun lanRequest(request: Request, url: HttpUrl): Request {
        require(url.scheme == "http" && EndpointRouter.privateIpv4(url.host))
        return request.newBuilder().url(url.newBuilder().host(url.host + LAN_SUFFIX).build())
            .header("Host", "${url.host}:${url.port}").build()
    }

    fun readAllBounded(input: InputStream, maxBytes: Int): ByteArray {
        val output = ByteArrayOutputStream()
        val buffer = ByteArray(8192)
        while (true) {
            TransferRequestGuard.check()
            val count = input.read(buffer)
            TransferRequestGuard.check()
            if (count < 0) break
            require(count <= maxBytes - output.size()) { MoteI18n.text("响应超过大小限制") }
            output.write(buffer, 0, count)
        }
        return output.toByteArray()
    }

    fun head(url: String, headers: Map<String, String> = emptyMap()): Pair<Int, Map<String, String>> =
        newCall("HEAD", url, headers, collectorSending = true).execute().use { response ->
            response.code to response.headers.toMultimap().mapValues { (_, values) -> values.joinToString(", ") }
        }

    fun putBytes(
        url: String, body: ByteArray, contentType: String, headers: Map<String, String> = emptyMap(),
        maxResponseBytes: Int = 256 * 1024,
    ): Pair<Int, ByteArray?> = newCall("PUT", url, headers, body, contentType, meterUpload = true,
        collectorSending = true, maxResponseBytes = maxResponseBytes).execute().use { response ->
        response.code to response.body?.let { readAllBounded(it.byteStream(), maxResponseBytes) }
    }
}

/** Reopen the immutable blob for each LAN/origin attempt. Never buffer an entire file. */
private class MeteredFileBody(
    private val file: File, contentType: String?, private val meter: ((Long) -> Unit)?,
) : RequestBody() {
    private val mediaType = contentType?.toMediaTypeOrNull()
    override fun contentType() = mediaType
    override fun contentLength(): Long = file.length()
    override fun writeTo(sink: BufferedSink) {
        file.inputStream().use { input ->
            val buffer = ByteArray(64 * 1024)
            while (true) {
                TransferRequestGuard.check()
                val count = input.read(buffer)
                if (count < 0) break
                sink.write(buffer, 0, count)
                meter?.invoke(count.toLong())
            }
        }
    }
}

private const val LAN_SUFFIX = ".mote-lan.invalid"
internal object LanDns : Dns {
    override fun lookup(hostname: String): List<InetAddress> {
        if (!hostname.endsWith(LAN_SUFFIX)) return Dns.SYSTEM.lookup(hostname)
        val ip = hostname.removeSuffix(LAN_SUFFIX)
        if (!EndpointRouter.privateIpv4(ip)) throw UnknownHostException(hostname)
        return listOf(InetAddress.getByAddress(ip.split('.').map { it.toInt().toByte() }.toByteArray()))
    }
}

private class LanProxySelector(private val system: ProxySelector?) : ProxySelector() {
    override fun select(uri: URI): List<Proxy> =
        if (uri.host?.endsWith(LAN_SUFFIX) == true) listOf(Proxy.NO_PROXY)
        else system?.select(uri) ?: listOf(Proxy.NO_PROXY)
    override fun connectFailed(uri: URI, sa: SocketAddress, ioe: IOException) { system?.connectFailed(uri, sa, ioe) }
}

private class MeteredRequestBody(
    private val bytes: ByteArray,
    contentType: String?,
    private val meter: ((Long) -> Unit)?,
    private val oneShot: Boolean,
) : RequestBody() {
    override fun isOneShot() = oneShot
    private val mediaType = contentType?.toMediaTypeOrNull()
    override fun contentType() = mediaType
    override fun contentLength(): Long = bytes.size.toLong()
    override fun writeTo(sink: BufferedSink) {
        var offset = 0
        while (offset < bytes.size) {
            TransferRequestGuard.check()
            val count = minOf(64 * 1024, bytes.size - offset)
            sink.write(bytes, offset, count)
            offset += count
            meter?.invoke(count.toLong())
        }
    }
}
